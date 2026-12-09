/**
 * Tests the `entities` feed against a stub of GitHub's GraphQL API: what a
 * poll reports to the host for each outcome of the searches, what it asks
 * GitHub, and how many requests it costs.
 */
import { describe, expect, it } from "vitest";
import { Clock, Effect, Logger, Result, Schema } from "effect";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { EntityFact } from "@hercule/contract";
import {
  AuthError,
  MAX_ENTITY_OBSERVATIONS,
  PluginError,
  type EntityInventory,
  type EntityObservation,
  type IngestEntities,
  type PollResult,
  type TrackedBranch,
} from "@hercule/plugin-host";
import { readJsonBody } from "../actions/testing";
import {
  buildFixedClock,
  buildIngestHarness,
  expectValidGraphqlFragments,
  recordGithubAnswer,
  runAgainstStub,
  stubGithub,
  TEST_IDENTITY,
  type GithubStub,
  type StubResponse,
} from "../testing";
import { GITHUB_ENTITY_KINDS } from "../entity-kinds";
import { buildItemRef, buildRepoRef } from "../subject";
import { makeGithubIngestMemory, pollGithubFeed, type GithubIngestMemory } from "./index";
import { pollNotifications } from "./notifications";

const OPENED = "is:pr is:open archived:false author:@me";
const REVIEW_REQUESTED = "is:pr is:open archived:false review-requested:@me";
const ASSIGNED = "is:issue is:open archived:false assignee:@me";

const VIEWER = { login: "octocat" };

/** A pull request as GitHub's GraphQL returns it. Invented data. */
const pullRequestNode = (number: number, overrides: Record<string, unknown> = {}) => ({
  __typename: "PullRequest",
  number,
  title: `Pull request ${String(number)}`,
  url: `https://github.com/acme/storefront-web/pull/${String(number)}`,
  bodyText: "",
  isDraft: false,
  state: "OPEN",
  createdAt: "2026-10-30T08:00:00Z",
  updatedAt: "2026-11-01T10:00:00Z",
  author: { login: "octocat" },
  repository: { nameWithOwner: "Acme/storefront-web", createdAt: "2024-01-05T08:00:00Z" },
  headRefName: "feature/slots",
  headRepository: { nameWithOwner: "Acme/storefront-web" },
  reviewDecision: null,
  additions: 120,
  deletions: 30,
  changedFiles: 4,
  commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
  ...overrides,
});

/** An issue as GitHub's GraphQL returns it. Invented data. */
const issueNode = (number: number, overrides: Record<string, unknown> = {}) => ({
  __typename: "Issue",
  number,
  title: `Issue ${String(number)}`,
  url: `https://github.com/acme/storefront-web/issues/${String(number)}`,
  bodyText: "",
  state: "OPEN",
  stateReason: null,
  updatedAt: "2026-11-01T10:00:00Z",
  repository: { nameWithOwner: "Acme/storefront-web", createdAt: "2024-01-05T08:00:00Z" },
  assignees: { totalCount: 1, nodes: [{ login: "octocat" }] },
  labels: { nodes: [{ name: "bug" }, { name: "checkout" }] },
  ...overrides,
});

/** One page of a search. */
interface Page {
  readonly nodes: ReadonlyArray<unknown>;
  /** What GitHub counted for the whole search; defaults to the nodes of this page. */
  readonly issueCount?: number;
}

/**
 * Builds the pages of one search as GitHub sends them. Page `n` is asked for
 * with the cursor `cursor-n`, and every page but the last says another follows.
 */
const searchPages = (pages: ReadonlyArray<Page>): Array<unknown> =>
  pages.map((page, index) => ({
    data: {
      viewer: VIEWER,
      search: {
        issueCount: page.issueCount ?? page.nodes.length,
        pageInfo: {
          hasNextPage: index < pages.length - 1,
          endCursor: `cursor-${String(index + 1)}`,
        },
        nodes: page.nodes,
      },
    },
  }));

interface GraphqlBody {
  readonly query: string;
  readonly variables: Record<string, string | number | null>;
}

/** Returns the GraphQL query and variables a request carried. */
const readGraphqlBody = (request: HttpClientRequest.HttpClientRequest): GraphqlBody =>
  readJsonBody(request) as GraphqlBody;

/** Checks whether a request reads the pull requests of branches. */
const isBranchRead = (request: HttpClientRequest.HttpClientRequest): boolean =>
  readGraphqlBody(request).query.includes("pullRequests(headRefName:");

/** Checks whether a request reads named things by alias: the details, or the wanted refs. */
const isTargetRead = (request: HttpClientRequest.HttpClientRequest): boolean =>
  !isBranchRead(request) && readGraphqlBody(request).query.includes("repository(owner:");

/** One named thing an alias read asked for. */
interface AskedTarget {
  readonly alias: string;
  /** `owner/name#number` in lowercase, or `owner/name` for a repository. */
  readonly key: string;
  /** `pullRequest`, `issue`, `issueOrPullRequest`, or undefined for a repository. */
  readonly field: string | undefined;
  readonly withoutChecks: boolean;
}

/** Returns the things an alias read asked for, in alias order. */
const readAskedTargets = (body: GraphqlBody): ReadonlyArray<AskedTarget> =>
  [
    ...body.query.matchAll(
      /t(\d+): repository\(owner: \$o\d+, name: \$n\d+\) \{ (?:(\w+)\(number: \$i\d+\) \{ ([^}]*)\}|\.\.\.RepositoryFields)/g,
    ),
  ].map(([, index, field, spreads]) => {
    const repo = `${String(body.variables[`o${index!}`])}/${String(body.variables[`n${index!}`])}`;
    return {
      alias: `t${index!}`,
      key: (field === undefined
        ? repo
        : `${repo}#${String(body.variables[`i${index!}`])}`
      ).toLowerCase(),
      field,
      withoutChecks: spreads?.includes("PullRequestFieldsWithoutChecks") ?? false,
    };
  });

/** Returns the `owner/name#number` keys an alias read asked for, in order. */
const readAskedKeys = (request: HttpClientRequest.HttpClientRequest): ReadonlyArray<string> =>
  readAskedTargets(readGraphqlBody(request)).map(({ key }) => key);

/** A pull request or issue node as the tests build it. */
type TestNode = Record<string, unknown> & {
  readonly __typename: string;
  readonly number: number;
  readonly repository: { readonly nameWithOwner: string; readonly createdAt: string };
};

/** Returns the key a node is read by: `owner/name#number`, in lowercase. */
const keyNode = (node: TestNode): string =>
  `${node.repository.nameWithOwner}#${String(node.number)}`.toLowerCase();

/**
 * Answers an alias read as GitHub would from `details`: each pull request or
 * issue by its key, null with a `NOT_FOUND` error for one it does not hold,
 * and without `commits` when it is read without its check result.
 */
const answerTargets = (body: GraphqlBody, details: ReadonlyMap<string, TestNode>): StubResponse => {
  const data: Record<string, unknown> = { viewer: VIEWER };
  const errors: Array<unknown> = [];
  for (const { alias, key, field, withoutChecks } of readAskedTargets(body)) {
    if (field === undefined) {
      const repository = [...details.values()].find(
        (node) => node.repository.nameWithOwner.toLowerCase() === key,
      )?.repository;
      data[alias] = repository ?? null;
      if (repository === undefined) errors.push({ type: "NOT_FOUND", message: "No repository" });
      continue;
    }
    const node = details.get(key);
    const fits =
      node !== undefined &&
      (field === "issueOrPullRequest" ||
        (field === "pullRequest") === (node.__typename === "PullRequest"));
    if (!fits) {
      data[alias] = { [field]: null };
      errors.push({ type: "NOT_FOUND", message: "Could not resolve to an item" });
      continue;
    }
    data[alias] = {
      [field]: withoutChecks
        ? Object.fromEntries(Object.entries(node).filter(([name]) => name !== "commits"))
        : node,
    };
  }
  return { status: 200, body: { data, ...(errors.length === 0 ? {} : { errors }) } };
};

/** How `stubGraphql` answers what is not a search. */
interface GraphqlStubOptions {
  /**
   * The details an alias read answers with, besides the nodes of the
   * searches. A node here wins over a search's node with the same key. A
   * test may change the list between polls.
   */
  readonly details?: Array<TestNode>;
  /** Answers a request in place of the stub, when it returns a response. */
  readonly answer?: (request: HttpClientRequest.HttpClientRequest) => StubResponse | undefined;
  /** The answer to a read of branches. */
  readonly branches?: StubResponse;
  /** Headers added to every answer, such as GitHub's rate-limit headers, when it returns some. */
  readonly headers?: (
    request: HttpClientRequest.HttpClientRequest,
  ) => Readonly<Record<string, string>> | undefined;
}

/**
 * Builds a stub of GitHub's GraphQL API. It answers each search by its
 * qualifier and cursor from `searches`, and an unlisted search with an empty
 * result. It answers an alias read as `answerTargets` does, from the nodes of
 * every search and `options.details`. A test may change `searches` between
 * polls.
 */
const stubGraphql = (
  searches: Record<string, ReadonlyArray<unknown>>,
  options: GraphqlStubOptions = {},
): GithubStub =>
  stubGithub((request) => {
    const response = answerGraphql(searches, options, request);
    const headers = options.headers?.(request);
    return headers === undefined
      ? response
      : { ...response, headers: { ...response.headers, ...headers } };
  });

/** Answers one request as `stubGraphql` does, before any added headers. */
const answerGraphql = (
  searches: Record<string, ReadonlyArray<unknown>>,
  options: GraphqlStubOptions,
  request: HttpClientRequest.HttpClientRequest,
): StubResponse => {
  const answered = options.answer?.(request);
  if (answered !== undefined) return answered;
  const body = readGraphqlBody(request);
  if (isBranchRead(request)) {
    return options.branches ?? { status: 200, body: { data: { viewer: VIEWER } } };
  }
  if (isTargetRead(request)) {
    const details = new Map<string, TestNode>();
    for (const pages of Object.values(searches)) {
      for (const page of pages as ReadonlyArray<{
        data: { search: { nodes: Array<TestNode> } };
      }>) {
        for (const node of page.data.search.nodes) details.set(keyNode(node), node);
      }
    }
    for (const node of options.details ?? []) details.set(keyNode(node), node);
    return answerTargets(body, details);
  }
  const pages = searches[String(body.variables["query"])] ?? searchPages([{ nodes: [] }]);
  const cursor = body.variables["after"];
  const index = cursor === null ? 0 : Number(String(cursor).replace("cursor-", ""));
  const page = pages[index] as { data: { search: { nodes: ReadonlyArray<unknown> } } };
  // GitHub never answers with more than a page holds.
  if (page.data.search.nodes.length > Number(body.variables["first"])) {
    throw new Error(
      `a page of ${String(page.data.search.nodes.length)} answers first: ${String(body.variables["first"])}`,
    );
  }
  return { status: 200, body: page };
};

/** What a fake host was told. */
interface Reported {
  readonly reconciled: Array<EntityInventory>;
  readonly refreshed: Array<ReadonlyArray<EntityObservation>>;
  readonly missing: Array<{ readonly ref: string; readonly reason: string }>;
  readonly listed: Array<{ readonly kind: string; readonly limit: number }>;
  readonly listedBranches: Array<{ readonly remotePrefix: string; readonly limit: number }>;
}

/**
 * The refs `listWanted` returns, by kind: fixed, or worked out when the
 * feed asks, as the host does from what is listed then.
 */
type Wanted =
  | Readonly<Record<string, ReadonlyArray<string>>>
  | ((kind: string) => ReadonlyArray<string>);

/**
 * What a fake host lists for the Connection, by kind, across the polls of a
 * test, the way the real host keeps its `listed` flag: a complete inventory
 * lists exactly what it observed or retained, an incomplete one adds to it
 * and, with `listedRefs`, unlists what is in none of them.
 */
class HostListing {
  readonly listed = new Map<string, Set<string>>();
  /** Every ref a complete inventory unlisted, in order. */
  readonly unlisted: Array<string> = [];

  record(inventory: EntityInventory): void {
    const refs = [
      ...inventory.observations.map(({ ref }) => ref),
      ...(inventory.retained ?? []).map(({ ref }) => ref),
    ];
    const before = this.listed.get(inventory.kind) ?? new Set<string>();
    if (!inventory.complete) {
      const kept = new Set([...refs, ...(inventory.listedRefs ?? [...before])]);
      this.unlisted.push(...[...before].filter((ref) => !kept.has(ref)));
      this.listed.set(
        inventory.kind,
        new Set([...[...before].filter((ref) => kept.has(ref)), ...refs]),
      );
      return;
    }
    this.unlisted.push(...[...before].filter((ref) => !refs.includes(ref)));
    this.listed.set(inventory.kind, new Set(refs));
  }
}

/**
 * Builds the `entities` member of an ingest context, which records every call.
 * `wanted` holds the refs `listWanted` returns by kind, and `tracked` the
 * branches `listTrackedBranches` returns. `listing` follows what the host
 * would list.
 */
const fakeEntities = (
  wanted: Wanted = {},
  tracked: ReadonlyArray<TrackedBranch> = [],
  listing: HostListing = new HostListing(),
  refusedKind?: string,
): { readonly entities: IngestEntities; readonly reported: Reported } => {
  const reported: Reported = {
    reconciled: [],
    refreshed: [],
    missing: [],
    listed: [],
    listedBranches: [],
  };
  return {
    reported,
    entities: {
      // Like the host, refuses a call with more things than it takes, and a
      // call that names one ref twice.
      reconcile: (inventory) => {
        const refs = [
          ...inventory.observations.map(({ ref }) => ref),
          ...(inventory.retained ?? []).map(({ ref }) => ref),
        ];
        if (refs.length > MAX_ENTITY_OBSERVATIONS) {
          return Effect.fail(new PluginError({ message: "too many things in one call" }));
        }
        if (new Set(refs).size < refs.length) {
          return Effect.fail(new PluginError({ message: "one ref twice in one call" }));
        }
        if (inventory.kind === refusedKind) {
          return Effect.fail(new PluginError({ message: "the host refused the call" }));
        }
        return Effect.sync(() => {
          reported.reconciled.push(inventory);
          listing.record(inventory);
        });
      },
      refresh: (observations) =>
        new Set(observations.map(({ ref }) => ref)).size < observations.length
          ? Effect.fail(new PluginError({ message: "one ref twice in one refresh" }))
          : Effect.sync(() => void reported.refreshed.push(observations)),
      listWanted: (kind, limit) =>
        Effect.sync(() => {
          reported.listed.push({ kind, limit });
          const refs = typeof wanted === "function" ? wanted(kind) : (wanted[kind] ?? []);
          return refs.slice(0, limit);
        }),
      // Like the host, returns at most `limit` branches.
      listTrackedBranches: (remotePrefix, limit) =>
        Effect.sync(() => {
          reported.listedBranches.push({ remotePrefix, limit });
          return tracked.filter(({ remote }) => remote.startsWith(remotePrefix)).slice(0, limit);
        }),
      reportMissing: (ref, reason) =>
        Effect.sync(() => void reported.missing.push({ ref, reason })),
    },
  };
};

/** The time the first poll of a test runs at, in milliseconds since the epoch. */
const START = Date.parse("2026-11-02T09:00:00Z");

/** How one test poll runs. */
interface PollOptions {
  readonly wanted?: Wanted;
  readonly tracked?: ReadonlyArray<TrackedBranch>;
  /** The memory of the ingest handle; a new handle's when absent. Pass one memory to poll the same handle twice. */
  readonly memory?: GithubIngestMemory;
  /** When the poll runs; `START` when absent. */
  readonly at?: number;
  /** What the host lists; pass one listing to follow it over several polls. */
  readonly listing?: HostListing;
  /** A kind whose `reconcile` the host refuses. */
  readonly refusedKind?: string;
}

/** Polls the entities feed once against `stub`, with a fake host, and returns what it reported and logged. */
const pollEntitiesFeed = async (
  stub: GithubStub,
  options: PollOptions = {},
): Promise<{
  readonly result: Result.Result<PollResult, AuthError | PluginError>;
  readonly reported: Reported;
  readonly warnings: ReadonlyArray<string>;
}> => {
  const { entities, reported } = fakeEntities(
    options.wanted,
    options.tracked,
    options.listing,
    options.refusedKind,
  );
  const context = { ...buildIngestHarness().context, entities };
  const warnings: Array<string> = [];
  const logger = Logger.make<unknown, void>(({ logLevel, message }) => {
    if (logLevel === "Warn") warnings.push(String(message));
  });
  const result = await runAgainstStub(
    pollGithubFeed(
      "entities",
      {},
      context,
      TEST_IDENTITY,
      options.memory ?? makeGithubIngestMemory(),
    ).pipe(
      Effect.provideService(Clock.Clock, buildFixedClock(options.at ?? START)),
      Effect.provide(Logger.layer([logger])),
    ),
    stub,
  );
  return { result, reported, warnings };
};

/** Returns what the poll reported for one kind of entity. */
const reconciledKind = (reported: Reported, kind: string): EntityInventory => {
  const inventory = reported.reconciled.find((candidate) => candidate.kind === kind);
  if (inventory === undefined) throw new Error(`nothing was reconciled for ${kind}`);
  return inventory;
};

/** Counts what an inventory lists: what it observed and what it retained. */
const countReported = (inventory: EntityInventory): number =>
  inventory.observations.length + (inventory.retained ?? []).length;

/** Narrows an observation to the full variant, which has concerns. */
const full = (observation: EntityObservation | undefined) => {
  if (observation === undefined || observation.partial === true) {
    throw new Error("expected a full observation");
  }
  return observation;
};

describe("the entities feed's inventory", () => {
  it("pages a search to its end and reports every result", async () => {
    const nodes = Array.from({ length: 130 }, (_, index) => pullRequestNode(index + 1));
    const stub = stubGraphql({
      [OPENED]: searchPages([
        { nodes: nodes.slice(0, 50), issueCount: 130 },
        { nodes: nodes.slice(50, 100), issueCount: 130 },
        { nodes: nodes.slice(100), issueCount: 130 },
      ]),
    });

    const { result, reported } = await pollEntitiesFeed(stub);

    expect(result).toEqual(Result.succeed({}));
    const inventory = reconciledKind(reported, "pull-request");
    expect(inventory.observations).toHaveLength(130);
    expect(inventory.complete).toBe(true);
  });

  it("reports nothing when the last page fails", async () => {
    const [firstPage] = searchPages([{ nodes: [pullRequestNode(1)] }, { nodes: [] }]);
    const stub = stubGithub((request) => {
      const body = readJsonBody(request) as GraphqlBody;
      return body.variables["after"] === "cursor-1"
        ? { status: 502, body: { message: "Bad Gateway" } }
        : { status: 200, body: firstPage };
    });

    const { result, reported } = await pollEntitiesFeed(stub);

    expect(Result.isFailure(result) && result.failure).toBeInstanceOf(PluginError);
    expect(Result.isFailure(result) && result.failure.message).toBe(
      "GitHub returned status 502 for POST /graphql: Bad Gateway",
    );
    expect(reported.reconciled).toEqual([]);
    expect(reported.listed).toEqual([]);
  });

  it("stops at a cursor GitHub gave before, and marks the kind incomplete", async () => {
    const page = searchPages([{ nodes: [pullRequestNode(1)] }, { nodes: [] }])[0];
    const stub = stubGraphql(
      {},
      {
        answer: (request) =>
          isTargetRead(request) || readGraphqlBody(request).variables["query"] !== OPENED
            ? undefined
            : { status: 200, body: page },
        details: [pullRequestNode(1)],
      },
    );

    const { result, reported } = await pollEntitiesFeed(stub);

    expect(Result.isSuccess(result)).toBe(true);
    expect(
      stub.requests.filter((request) => readGraphqlBody(request).variables["query"] === OPENED),
    ).toHaveLength(2);
    expect(reconciledKind(reported, "pull-request")).toMatchObject({ complete: false });
  });

  it("reports nothing and asks for a wait when GitHub rate limits a search", async () => {
    const stub = stubGithub(() => ({
      status: 429,
      body: { message: "rate limit" },
      headers: { "retry-after": "90" },
    }));

    const { result, reported } = await pollEntitiesFeed(stub);

    expect(Result.getOrThrow(result)).toEqual({ nextAfterSeconds: 90 });
    expect(reported.reconciled).toEqual([]);
  });

  it("treats a GraphQL rate limit inside a 200 as a wait too", async () => {
    const stub = stubGithub(() => ({
      status: 200,
      body: { errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] },
      headers: { "retry-after": "45" },
    }));

    const { result, reported } = await pollEntitiesFeed(stub);

    expect(Result.getOrThrow(result)).toEqual({ nextAfterSeconds: 45 });
    expect(reported.reconciled).toEqual([]);
  });

  it("fails the poll and reports nothing when an answer carries errors", async () => {
    const stub = stubGithub(() => ({
      status: 200,
      body: {
        data: { viewer: VIEWER },
        errors: [{ type: "FORBIDDEN", message: "Resource protected by SAML enforcement" }],
      },
    }));

    const { result, reported } = await pollEntitiesFeed(stub);

    expect(Result.isFailure(result) && result.failure).toBeInstanceOf(PluginError);
    expect(Result.isFailure(result) && result.failure.message).toContain("SAML");
    expect(reported.reconciled).toEqual([]);
  });

  it("fails with an AuthError when GitHub rejects the token", async () => {
    const stub = stubGithub(() => ({ status: 401, body: { message: "Bad credentials" } }));

    const { result, reported } = await pollEntitiesFeed(stub);

    expect(Result.isFailure(result) && result.failure).toBeInstanceOf(AuthError);
    expect(reported.reconciled).toEqual([]);
  });

  it("marks a kind incomplete when GitHub counts more results than it let the search read", async () => {
    const stub = stubGraphql({
      [OPENED]: searchPages([{ nodes: [pullRequestNode(1)], issueCount: 1500 }]),
      [ASSIGNED]: searchPages([{ nodes: [issueNode(7)] }]),
    });

    const { reported } = await pollEntitiesFeed(stub);

    expect(reconciledKind(reported, "pull-request").complete).toBe(false);
    expect(reconciledKind(reported, "issue").complete).toBe(true);
  });

  it("reports one pull request found by two searches once, with both concerns", async () => {
    const stub = stubGraphql({
      [OPENED]: searchPages([{ nodes: [pullRequestNode(5)] }]),
      [REVIEW_REQUESTED]: searchPages([{ nodes: [pullRequestNode(5), pullRequestNode(6)] }]),
    });

    const { reported } = await pollEntitiesFeed(stub);

    const observations = reconciledKind(reported, "pull-request").observations.map(full);
    expect(observations.map((observation) => [observation.title, observation.concerns])).toEqual([
      ["Pull request 5", ["opened", "review-requested"]],
      ["Pull request 6", ["review-requested"]],
    ]);
  });

  it("reports each ref exactly as the signals build it, and each item as part of its repository", async () => {
    const stub = stubGraphql({
      [OPENED]: searchPages([{ nodes: [pullRequestNode(87)] }]),
      [ASSIGNED]: searchPages([{ nodes: [issueNode(42)] }]),
    });

    const { reported } = await pollEntitiesFeed(stub);

    const pullRequest = full(reconciledKind(reported, "pull-request").observations[0]);
    const issue = full(reconciledKind(reported, "issue").observations[0]);
    expect(pullRequest.ref).toBe(
      buildItemRef({ repo: "Acme/storefront-web", kind: "pr", number: 87 }),
    );
    expect(issue.ref).toBe(
      buildItemRef({ repo: "Acme/storefront-web", kind: "issue", number: 42 }),
    );
    for (const observation of [pullRequest, issue]) {
      expect(observation.relations).toEqual({
        complete: true,
        partOf: [buildRepoRef("acme/storefront-web")],
        linked: [],
      });
    }
  });

  it("reports an item's description as a text for the host to search, and an empty text for an empty one", async () => {
    const stub = stubGraphql({
      [OPENED]: searchPages([
        {
          nodes: [
            pullRequestNode(1, { bodyText: "Part of SHOP-123, see the ticket." }),
            pullRequestNode(2, { bodyText: "   " }),
          ],
        },
      ]),
      [ASSIGNED]: searchPages([{ nodes: [issueNode(3, { bodyText: "Blocked by SHOP-9" })] }]),
    });

    const { reported } = await pollEntitiesFeed(stub);

    const [described, empty] = reconciledKind(reported, "pull-request").observations.map(full);
    expect(described?.texts).toEqual([
      {
        evidenceKey: "description",
        text: "Part of SHOP-123, see the ticket.",
        revision: "2026-11-01T10:00:00Z",
      },
    ]);
    expect(empty?.texts).toEqual([
      { evidenceKey: "description", text: "", revision: "2026-11-01T10:00:00Z" },
    ]);
    expect(full(reconciledKind(reported, "issue").observations[0]).texts).toMatchObject([
      { evidenceKey: "description", text: "Blocked by SHOP-9" },
    ]);
    expect(reconciledKind(reported, "repository").observations[0]).not.toHaveProperty("texts");
    expectValidGraphqlFragments(stub);
  });

  it("reports each repository seen once, as a context record with no concerns", async () => {
    const stub = stubGraphql({
      [OPENED]: searchPages([{ nodes: [pullRequestNode(1), pullRequestNode(2)] }]),
      [ASSIGNED]: searchPages([{ nodes: [issueNode(3)] }]),
    });

    const { reported } = await pollEntitiesFeed(stub);

    expect(reported.reconciled.map((inventory) => inventory.kind)).toEqual([
      "repository",
      "pull-request",
      "issue",
    ]);
    expect(reconciledKind(reported, "repository")).toMatchObject({
      complete: true,
      observations: [
        {
          kind: "repository",
          ref: "github:repo:acme/storefront-web",
          title: "Acme/storefront-web",
          url: "https://github.com/acme/storefront-web",
          concerns: [],
        },
      ],
    });
  });

  it("reports a pull request's facts, its target and its head, and a fork whose head is gone", async () => {
    const stub = stubGraphql({
      [OPENED]: searchPages([
        {
          nodes: [
            pullRequestNode(1, { headRepository: { nameWithOwner: "Octocat/Storefront-Web" } }),
            pullRequestNode(2, { headRepository: null }),
          ],
        },
      ]),
    });

    const { reported } = await pollEntitiesFeed(stub);

    const [fork, deleted] = reconciledKind(reported, "pull-request").observations.map(full);
    expect(fork).toMatchObject({
      lifecycle: "open",
      status: "open",
      ownedByYou: true,
      fields: {
        number: 1,
        repo: "github:repo:acme/storefront-web",
        author: "octocat",
        checks: "passing",
        review: null,
        diff: "+120 -30",
        files: 4,
      },
      repository: {
        target: { remote: "github.com/acme/storefront-web" },
        head: { remote: "github.com/octocat/storefront-web", branch: "feature/slots" },
      },
    });
    expect(deleted?.repository).toEqual({ target: { remote: "github.com/acme/storefront-web" } });
  });

  it("maps pull request draft, checks, and review states to status, checks, and review fields", async () => {
    const statusCases: ReadonlyArray<readonly [string, Record<string, unknown>, string]> = [
      ["a draft", { isDraft: true }, "draft"],
      [
        "failed checks",
        { commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE" } } }] } },
        "failing",
      ],
      ["changes requested", { reviewDecision: "CHANGES_REQUESTED" }, "changes"],
      ["an approval", { reviewDecision: "APPROVED" }, "approved"],
      [
        "failed checks and an approval",
        {
          reviewDecision: "APPROVED",
          commits: { nodes: [{ commit: { statusCheckRollup: { state: "ERROR" } } }] },
        },
        "failing",
      ],
      ["no checks at all", { commits: { nodes: [] } }, "open"],
    ];
    for (const [label, overrides, status] of statusCases) {
      const stub = stubGraphql({
        [OPENED]: searchPages([{ nodes: [pullRequestNode(1, overrides)] }]),
      });
      const { reported } = await pollEntitiesFeed(stub);
      expect(full(reconciledKind(reported, "pull-request").observations[0]).status, label).toBe(
        status,
      );
    }

    const checksCases: ReadonlyArray<readonly [string, Record<string, unknown>, string | null]> = [
      ["no checks", { commits: { nodes: [] } }, null],
      [
        "passing checks",
        { commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] } },
        "passing",
      ],
      [
        "errored checks",
        { commits: { nodes: [{ commit: { statusCheckRollup: { state: "ERROR" } } }] } },
        "failing",
      ],
      [
        "running checks",
        { commits: { nodes: [{ commit: { statusCheckRollup: { state: "PENDING" } } }] } },
        "pending",
      ],
    ];
    for (const [label, overrides, checks] of checksCases) {
      const stub = stubGraphql({
        [OPENED]: searchPages([{ nodes: [pullRequestNode(1, overrides)] }]),
      });
      const { reported } = await pollEntitiesFeed(stub);
      expect(
        full(reconciledKind(reported, "pull-request").observations[0]).fields["checks"],
        label,
      ).toBe(checks);
    }

    const reviewCases: ReadonlyArray<readonly [string, string | null, string | null]> = [
      ["no review required", null, null],
      ["an approval", "APPROVED", "approved"],
      ["changes requested", "CHANGES_REQUESTED", "changes"],
      ["a review still needed", "REVIEW_REQUIRED", "required"],
    ];
    for (const [label, reviewDecision, review] of reviewCases) {
      const stub = stubGraphql({
        [OPENED]: searchPages([{ nodes: [pullRequestNode(1, { reviewDecision })] }]),
      });
      const { reported } = await pollEntitiesFeed(stub);
      expect(
        full(reconciledKind(reported, "pull-request").observations[0]).fields["review"],
        label,
      ).toBe(review);
    }
  });

  it("reports the repository field as the ref of the repository record, in the case the record uses", async () => {
    const stub = stubGraphql({
      [OPENED]: searchPages([{ nodes: [pullRequestNode(1)] }]),
    });

    const { reported } = await pollEntitiesFeed(stub);

    const [pullRequest] = reconciledKind(reported, "pull-request").observations.map(full);
    const repositories = reconciledKind(reported, "repository").observations;
    expect(repositories.map((repository) => repository.ref)).toEqual([pullRequest!.fields["repo"]]);
  });

  it("owns every issue the assigned search finds, even when the user is past the assignees read", async () => {
    const stub = stubGraphql({
      [ASSIGNED]: searchPages([
        {
          nodes: [
            issueNode(1),
            issueNode(2, {
              assignees: {
                totalCount: 7,
                nodes: ["a", "b", "c", "d", "e"].map((login) => ({ login })),
              },
            }),
          ],
        },
      ]),
    });

    const { reported } = await pollEntitiesFeed(stub);

    const issues = reconciledKind(reported, "issue").observations.map(full);
    expect(issues.map((issue) => issue.ownedByYou)).toEqual([true, true]);
    expect(issues[0]).toMatchObject({
      fields: {
        number: 1,
        repo: "github:repo:acme/storefront-web",
        assignee: "octocat",
        labels: "bug, checkout",
      },
      concerns: ["assigned"],
    });
    expectValidGraphqlFragments(stub);
  });

  it("never reports more than the host takes in one call, and keeps each work kind whole", async () => {
    // The most the searches can find: 1,000 per search, each item in its own repository.
    const searchOf = (build: (number: number) => unknown, first: number) =>
      searchPages(
        Array.from({ length: 20 }, (_, page) => ({
          nodes: Array.from({ length: 50 }, (__, index) => build(first + page * 50 + index)),
          issueCount: 1000,
        })),
      );
    const inRepository = (number: number) => ({
      nameWithOwner: `Acme/repo-${String(number)}`,
      createdAt: "2024-01-05T08:00:00Z",
    });
    const stub = stubGraphql({
      [OPENED]: searchOf((n) => pullRequestNode(n, { repository: inRepository(n) }), 0),
      [REVIEW_REQUESTED]: searchOf(
        (n) => pullRequestNode(n, { repository: inRepository(n) }),
        1000,
      ),
      [ASSIGNED]: searchOf((n) => issueNode(n, { repository: inRepository(n) }), 2000),
    });

    // The inventory reads at most 150 items a poll, so the 3,000 take twenty polls.
    const memory = makeGithubIngestMemory();
    const listing = new HostListing();
    const polls = [];
    for (let minute = 0; minute < 20; minute++) {
      polls.push(await pollEntitiesFeed(stub, { memory, listing, at: START + minute * 60_000 }));
    }
    expect(polls.map((poll) => reconciledKind(poll.reported, "issue").complete)).toEqual([
      ...Array.from({ length: 19 }, () => false),
      true,
    ]);
    expect(listing.unlisted).toEqual([]);
    const { result, reported } = polls.at(-1)!;

    expect(Result.isSuccess(result)).toBe(true);
    // The repositories go in one complete call, because a second complete call
    // would unlist what the first one listed. The first 2,000 by name are
    // listed; the other 1,000 are left to the host's refresh of wanted refs.
    const repositories = reported.reconciled.filter(({ kind }) => kind === "repository");
    expect(repositories.map(({ complete }) => complete)).toEqual([true]);
    const listed = repositories[0]!.observations.map(({ ref }) => ref);
    expect(listed).toHaveLength(2000);
    expect(listed).toEqual([...listed].sort());
    expect(reconciledKind(reported, "pull-request")).toMatchObject({ complete: true });
    expect(countReported(reconciledKind(reported, "pull-request"))).toBe(2000);
    expect(countReported(reconciledKind(reported, "issue"))).toBe(1000);
  });

  it("keeps an issue's labels within the public bound of a word fact", async () => {
    const names = ["a".repeat(50), "b".repeat(50), "c", "d"];
    const stub = stubGraphql({
      [ASSIGNED]: searchPages([
        {
          nodes: [
            issueNode(1, { labels: { nodes: names.map((name) => ({ name })) } }),
            issueNode(2, { labels: { nodes: [{ name: "bug" }, { name: "checkout" }] } }),
            issueNode(3, { labels: { nodes: [] } }),
          ],
        },
      ]),
    });

    const { reported } = await pollEntitiesFeed(stub);

    const [crowded, short, none] = reconciledKind(reported, "issue").observations.map(full);
    expect(crowded?.fields["labels"]).toBe(`${"a".repeat(50)} +3`);
    expect(short?.fields["labels"]).toBe("bug, checkout");
    expect(none?.fields["labels"]).toBeNull();
    // The real declaration shows the field as a word fact, and the contract bounds that text.
    const issueKind = GITHUB_ENTITY_KINDS.find((kind) => kind.word === "issue");
    expect(issueKind?.facts).toContainEqual({ field: "labels", form: "word" });
    const decodeFact = Schema.decodeUnknownSync(EntityFact);
    expect(() => decodeFact({ form: "word", text: crowded?.fields["labels"] })).not.toThrow();
  });
});

describe("the fragment check of the tests", () => {
  const check = (query: string) => {
    const stub = stubGithub(() => ({ status: 200, body: {} }));
    stub.requests.push(
      HttpClientRequest.post("https://api.github.com/graphql").pipe(
        HttpClientRequest.bodyJsonUnsafe({ query }),
      ),
    );
    return () => expectValidGraphqlFragments(stub);
  };

  it("refuses a fragment that is defined and never spread, and one spread and never defined", () => {
    const spread = "query { a { ...One } }\nfragment One on A { x }";
    expect(check(spread)).not.toThrow();
    expect(check(`${spread}\nfragment Two on B { y }`)).toThrow("Two is defined but never used");
    expect(check("query { a { ...One } }")).toThrow("One is spread but not defined");
  });

  it("refuses a fragment only another unused fragment spreads", () => {
    expect(
      check(
        "query { a { ...One } }\nfragment One on A { x }\nfragment Two on B { ...Three }\nfragment Three on C { z }",
      ),
    ).toThrow("never used");
  });
});

describe("the entities feed's request count", () => {
  it("sends one request per page of each concern, one for the details and one for the refresh", async () => {
    const stub = stubGraphql(
      {
        [OPENED]: searchPages([
          { nodes: [pullRequestNode(1)], issueCount: 2 },
          { nodes: [pullRequestNode(2)], issueCount: 2 },
        ]),
      },
      { details: [pullRequestNode(9, { state: "MERGED" })] },
    );

    await pollEntitiesFeed(stub, {
      wanted: { "pull-request": ["github:pr:acme/storefront-web#9"] },
    });

    // Two pages of the first search, one page each of the others, the details, the refresh.
    expect(stub.requests).toHaveLength(2 + 1 + 1 + 1 + 1);
    expectValidGraphqlFragments(stub);
  });

  it("asks the searches for light pages of 50, with no check result or description", async () => {
    const stub = stubGraphql({});

    await pollEntitiesFeed(stub);

    const search = readGraphqlBody(stub.requests[0]!);
    expect(search.variables["first"]).toBe(50);
    expect(search.query).not.toContain("statusCheckRollup");
    expect(search.query).not.toContain("bodyText");
    expectValidGraphqlFragments(stub);
  });

  it("sends no detail or refresh request when nothing needs reading", async () => {
    const stub = stubGraphql({});

    const { reported } = await pollEntitiesFeed(stub);

    expect(stub.requests).toHaveLength(3);
    expect(reported.listed).toEqual([
      { kind: "pull-request", limit: 20 },
      { kind: "issue", limit: 20 },
      { kind: "repository", limit: 20 },
    ]);
  });
});

describe("the entities feed's details between polls", () => {
  const MINUTE = 60 * 1000;

  /** The pages of the `opened` search for these pull requests, 50 a page. */
  const openedPages = (nodes: ReadonlyArray<TestNode>) =>
    searchPages(
      Array.from({ length: Math.max(1, Math.ceil(nodes.length / 50)) }, (_, page) => ({
        nodes: nodes.slice(page * 50, page * 50 + 50),
        issueCount: nodes.length,
      })),
    );

  it("reads 120 unchanged pull requests once, then retains them and reads 10 again once five minutes passed", async () => {
    const nodes = Array.from({ length: 120 }, (_, index) => pullRequestNode(index + 1));
    const stub = stubGraphql({ [OPENED]: openedPages(nodes) });
    const memory = makeGithubIngestMemory();

    const first = await pollEntitiesFeed(stub, { memory });
    const firstReads = stub.requests.filter(isTargetRead).map(readAskedKeys);
    stub.requests.length = 0;
    const soon = await pollEntitiesFeed(stub, { memory, at: START + 5 * MINUTE - 1 });
    const soonReads = stub.requests.filter(isTargetRead);
    stub.requests.length = 0;
    const second = await pollEntitiesFeed(stub, { memory, at: START + 5 * MINUTE });

    expect(firstReads).toHaveLength(12);
    // Read less than five minutes ago, so none is read again.
    expect(soonReads).toEqual([]);
    expect(reconciledKind(soon.reported, "pull-request").retained).toHaveLength(120);
    expect(firstReads.every((keys) => keys.length === 10)).toBe(true);
    expect(reconciledKind(first.reported, "pull-request").observations).toHaveLength(120);
    // The search pages, and one request for the 10 read longest ago.
    expect(stub.requests).toHaveLength(3 + 2 + 1);
    const inventory = reconciledKind(second.reported, "pull-request");
    expect(inventory.complete).toBe(true);
    expect(inventory.observations).toHaveLength(10);
    expect(inventory.retained).toHaveLength(110);
    expect(inventory.retained?.[0]).toMatchObject({ concerns: ["opened"], ownedByYou: true });
  });

  it("sends at most 15 detail requests when 141 new pull requests leave a part-filled batch", async () => {
    const cached = Array.from({ length: 9 }, (_, index) => pullRequestNode(index + 1));
    const searches: Record<string, ReadonlyArray<unknown>> = { [OPENED]: openedPages(cached) };
    const stub = stubGraphql(searches);
    const memory = makeGithubIngestMemory();
    await pollEntitiesFeed(stub, { memory });

    const added = Array.from({ length: 141 }, (_, index) => pullRequestNode(index + 100));
    searches[OPENED] = openedPages([...cached, ...added]);
    stub.requests.length = 0;
    await pollEntitiesFeed(stub, { memory, at: START + 5 * MINUTE });

    const reads = stub.requests.filter(isTargetRead).map(readAskedKeys);
    expect(reads).toHaveLength(15);
    expect(new Set(reads.flat())).toEqual(new Set(added.map(keyNode)));
  });

  it("lists 400 pull requests over three polls on a cold start, and never unlists one", async () => {
    const nodes = Array.from({ length: 400 }, (_, index) => pullRequestNode(index + 1));
    const stub = stubGraphql({ [OPENED]: openedPages(nodes) });
    const memory = makeGithubIngestMemory();
    const listing = new HostListing();

    const polls = [];
    for (let minute = 0; minute < 3; minute++) {
      polls.push(await pollEntitiesFeed(stub, { memory, listing, at: START + minute * MINUTE }));
    }

    expect(
      polls.map(({ reported }) => countReported(reconciledKind(reported, "pull-request"))),
    ).toEqual([150, 300, 400]);
    expect(polls.map(({ reported }) => reconciledKind(reported, "pull-request").complete)).toEqual([
      false,
      false,
      true,
    ]);
    expect(reconciledKind(polls[0]!.reported, "pull-request").listedRefs).toHaveLength(400);
    expect(listing.unlisted).toEqual([]);
  });

  it("reads a changed pull request in the poll that lists the change", async () => {
    const searches: Record<string, ReadonlyArray<unknown>> = {
      [OPENED]: searchPages([{ nodes: [pullRequestNode(1), pullRequestNode(2)] }]),
    };
    const stub = stubGraphql(searches);
    const memory = makeGithubIngestMemory();
    await pollEntitiesFeed(stub, { memory });

    const changed = pullRequestNode(2, { updatedAt: "2026-11-02T09:00:30Z", title: "Renamed" });
    searches[OPENED] = searchPages([{ nodes: [pullRequestNode(1), changed] }]);
    stub.requests.length = 0;
    const { reported } = await pollEntitiesFeed(stub, { memory, at: START + MINUTE });

    expect(stub.requests.filter(isTargetRead).map(readAskedKeys)[0]?.[0]).toBe(keyNode(changed));
    expect(reconciledKind(reported, "pull-request").observations.map(full)).toContainEqual(
      expect.objectContaining({ title: "Renamed" }),
    );
  });

  it("reports a changed check result and changed concerns when the update time did not move", async () => {
    const searches: Record<string, ReadonlyArray<unknown>> = {
      [OPENED]: searchPages([{ nodes: [pullRequestNode(1)] }]),
    };
    const details: Array<TestNode> = [];
    const stub = stubGraphql(searches, { details });
    const memory = makeGithubIngestMemory();
    await pollEntitiesFeed(stub, { memory });

    details.push(
      pullRequestNode(1, {
        commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE" } } }] },
      }),
    );
    searches[REVIEW_REQUESTED] = searchPages([{ nodes: [pullRequestNode(1)] }]);
    const { reported } = await pollEntitiesFeed(stub, { memory, at: START + 5 * MINUTE });

    expect(full(reconciledKind(reported, "pull-request").observations[0])).toMatchObject({
      status: "failing",
      fields: { checks: "failing" },
      concerns: ["opened", "review-requested"],
    });
  });

  it("reads no unchanged pull request again while the GraphQL budget is tight, but still reads a changed one", async () => {
    const searches: Record<string, ReadonlyArray<unknown>> = {
      [OPENED]: searchPages([{ nodes: [pullRequestNode(1), pullRequestNode(2)] }]),
    };
    const stub = stubGraphql(searches);
    const memory = makeGithubIngestMemory();
    await pollEntitiesFeed(stub, { memory });
    // GitHub said 30% of the GraphQL points are left in this hour.
    await recordGithubAnswer(
      memory.connectionId,
      "/graphql",
      {
        status: 200,
        body: null,
        headers: {
          "x-ratelimit-limit": "5000",
          "x-ratelimit-remaining": "1500",
          "x-ratelimit-reset": String(Math.floor(START / 1000) + 3600),
        },
      },
      START,
    );

    const changed = pullRequestNode(2, { updatedAt: "2026-11-02T09:00:30Z" });
    searches[OPENED] = searchPages([{ nodes: [pullRequestNode(1), changed] }]);
    stub.requests.length = 0;
    await pollEntitiesFeed(stub, { memory, at: START + 10 * MINUTE });

    expect(stub.requests.filter(isTargetRead).map(readAskedKeys)).toEqual([[keyNode(changed)]]);
  });

  it("reads the changed pull requests, then no unchanged one once those reads made the GraphQL budget tight", async () => {
    const nodes = Array.from({ length: 20 }, (_, index) => pullRequestNode(index + 1));
    const searches: Record<string, ReadonlyArray<unknown>> = { [OPENED]: openedPages(nodes) };
    const resetAt = String(Math.floor(START / 1000) + 3600);
    let counted = false;
    const stub = stubGraphql(searches, {
      headers: (request) =>
        counted
          ? {
              "x-ratelimit-limit": "5000",
              // 31% left after the searches; the read of the changed ones leaves 30%.
              "x-ratelimit-remaining": isTargetRead(request) ? "1500" : "1550",
              "x-ratelimit-reset": resetAt,
            }
          : undefined,
    });
    const memory = makeGithubIngestMemory();
    await pollEntitiesFeed(stub, { memory });

    const changed = nodes
      .slice(0, 10)
      .map((node) => ({ ...node, updatedAt: "2026-11-02T09:00:30Z" }));
    searches[OPENED] = openedPages([...changed, ...nodes.slice(10)]);
    counted = true;
    stub.requests.length = 0;
    await pollEntitiesFeed(stub, { memory, at: START + 5 * MINUTE });

    expect(stub.requests.filter(isTargetRead).map(readAskedKeys)).toEqual([changed.map(keyNode)]);
  });

  it("asks the host for no wanted ref or branch when the GraphQL budget is down to the reserve", async () => {
    const stub = stubGraphql(
      { [OPENED]: searchPages([{ nodes: [] }]) },
      {
        headers: () => ({
          "x-ratelimit-limit": "5000",
          "x-ratelimit-remaining": "750",
          "x-ratelimit-reset": String(Math.floor(START / 1000) + 90),
        }),
      },
    );

    const { result, reported } = await pollEntitiesFeed(stub, {
      wanted: { "pull-request": ["github:pr:acme/storefront-web#9"] },
      tracked: [{ remote: "github.com/acme/storefront-web", branch: "fix" }],
    });

    expect(result).toEqual(Result.succeed({ nextAfterSeconds: 90 }));
    expect(reported.listed).toEqual([]);
    expect(reported.listedBranches).toEqual([]);
  });

  it("retains an unchanged issue with the concerns of this poll, and reads nothing", async () => {
    const stub = stubGraphql({ [ASSIGNED]: searchPages([{ nodes: [issueNode(4)] }]) });
    const memory = makeGithubIngestMemory();
    await pollEntitiesFeed(stub, { memory });
    stub.requests.length = 0;

    const { reported } = await pollEntitiesFeed(stub, { memory, at: START + MINUTE });

    expect(stub.requests.filter(isTargetRead)).toEqual([]);
    expect(reconciledKind(reported, "issue")).toEqual({
      kind: "issue",
      complete: true,
      observations: [],
      retained: [
        { ref: "github:issue:acme/storefront-web#4", concerns: ["assigned"], ownedByYou: true },
      ],
    });
  });

  it("retains an item by the ref its details were read under, when GitHub followed a repository's rename", async () => {
    const repository = { createdAt: "2024-01-05T08:00:00Z" };
    const listed = pullRequestNode(87, {
      repository: { ...repository, nameWithOwner: "Acme/old-name" },
    });
    const renamed = pullRequestNode(87, {
      repository: { ...repository, nameWithOwner: "Acme/new-name" },
    });
    // The detail read of the old name answers with the repository's new name.
    const stub = stubGraphql(
      { [OPENED]: searchPages([{ nodes: [listed] }]) },
      {
        answer: (request) =>
          isTargetRead(request)
            ? answerTargets(readGraphqlBody(request), new Map([[keyNode(listed), renamed]]))
            : undefined,
      },
    );
    const memory = makeGithubIngestMemory();
    await pollEntitiesFeed(stub, { memory });

    const { reported } = await pollEntitiesFeed(stub, { memory, at: START + MINUTE });

    expect(reconciledKind(reported, "pull-request").retained?.map(({ ref }) => ref)).toEqual([
      "github:pr:acme/new-name#87",
    ]);
  });

  it("never reports details older than the search listed, and reads them again next poll", async () => {
    const searches: Record<string, ReadonlyArray<unknown>> = {
      [ASSIGNED]: searchPages([{ nodes: [issueNode(1, { updatedAt: "2026-11-02T09:00:00Z" })] }]),
    };
    // GitHub's detail read lags behind its search.
    const details: Array<TestNode> = [
      issueNode(1, { updatedAt: "2026-11-01T10:00:00Z", title: "Lagging" }),
    ];
    const stub = stubGraphql(searches, { details });
    const memory = makeGithubIngestMemory();

    const first = await pollEntitiesFeed(stub, { memory });
    details.length = 0;
    const second = await pollEntitiesFeed(stub, { memory, at: START + MINUTE });

    expect(reconciledKind(first.reported, "issue")).toEqual({
      kind: "issue",
      complete: false,
      observations: [],
      listedRefs: ["github:issue:acme/storefront-web#1"],
    });
    expect(reconciledKind(second.reported, "issue")).toMatchObject({ complete: true });
    expect(reconciledKind(second.reported, "issue").observations[0]?.title).toBe("Issue 1");
  });

  it("observes an item again when the host refused the call that first reported it", async () => {
    const stub = stubGraphql({ [ASSIGNED]: searchPages([{ nodes: [issueNode(4)] }]) });
    const memory = makeGithubIngestMemory();

    const refused = await pollEntitiesFeed(stub, { memory, refusedKind: "issue" });
    const { result, reported } = await pollEntitiesFeed(stub, { memory, at: START + MINUTE });

    expect(Result.isFailure(refused.result)).toBe(true);
    expect(Result.isSuccess(result)).toBe(true);
    const inventory = reconciledKind(reported, "issue");
    expect(inventory.observations.map(({ ref }) => ref)).toEqual([
      "github:issue:acme/storefront-web#4",
    ]);
    expect(inventory.retained).toBeUndefined();
  });

  it("reports the kind incomplete, and nothing missing, when GitHub answers null for an item its search listed", async () => {
    const stub = stubGraphql(
      { [OPENED]: searchPages([{ nodes: [pullRequestNode(1), pullRequestNode(2)] }]) },
      {
        answer: (request) =>
          isTargetRead(request)
            ? answerTargets(
                readGraphqlBody(request),
                new Map([[keyNode(pullRequestNode(1)), pullRequestNode(1)]]),
              )
            : undefined,
      },
    );

    const { result, reported } = await pollEntitiesFeed(stub);

    expect(Result.isSuccess(result)).toBe(true);
    expect(reconciledKind(reported, "pull-request")).toMatchObject({ complete: false });
    expect(reconciledKind(reported, "pull-request").observations).toHaveLength(1);
    expect(reported.missing).toEqual([]);
  });

  it("reads an item a complete search dropped as new when it comes back, but not one an incomplete search dropped", async () => {
    const searches: Record<string, ReadonlyArray<unknown>> = {
      [ASSIGNED]: searchPages([{ nodes: [issueNode(1), issueNode(2)] }]),
    };
    const stub = stubGraphql(searches);
    const memory = makeGithubIngestMemory();
    const readKeysAt = async (minute: number) => {
      stub.requests.length = 0;
      await pollEntitiesFeed(stub, { memory, at: START + minute * MINUTE });
      return stub.requests.filter(isTargetRead).flatMap(readAskedKeys);
    };
    await readKeysAt(0);

    searches[ASSIGNED] = searchPages([{ nodes: [issueNode(1)], issueCount: 2 }]);
    await readKeysAt(1);
    searches[ASSIGNED] = searchPages([{ nodes: [issueNode(1), issueNode(2)] }]);
    const afterIncomplete = await readKeysAt(2);
    searches[ASSIGNED] = searchPages([{ nodes: [issueNode(1)] }]);
    await readKeysAt(3);
    searches[ASSIGNED] = searchPages([{ nodes: [issueNode(1), issueNode(2)] }]);
    const afterComplete = await readKeysAt(4);

    expect(afterIncomplete).toEqual([]);
    expect(afterComplete).toEqual(["acme/storefront-web#2"]);
  });

  it("unlists a pull request that left a complete search while its kind stays incomplete, with or without restart", async () => {
    for (const [label, restarted] of [
      ["the same handle", false],
      ["a handle opened after a restart", true],
    ] as const) {
      const MERGED = "github:pr:acme/storefront-web#5";
      const searches: Record<string, ReadonlyArray<unknown>> = {
        [OPENED]: searchPages([{ nodes: [pullRequestNode(3), pullRequestNode(5)] }]),
      };
      const details: Array<TestNode> = [pullRequestNode(5)];
      // GitHub never answers for #3, so the kind stays incomplete.
      const stub = stubGraphql(searches, {
        answer: (request) =>
          isTargetRead(request)
            ? answerTargets(
                readGraphqlBody(request),
                new Map(details.map((node) => [keyNode(node), node])),
              )
            : undefined,
      });
      const listing = new HostListing();
      // Like the host for a pull request a Task links: wanted once it is no longer listed.
      const wanted = (kind: string) =>
        kind === "pull-request" && listing.unlisted.includes(MERGED) ? [MERGED] : [];
      const memory = makeGithubIngestMemory();
      await pollEntitiesFeed(stub, { memory, listing, wanted });

      details.splice(
        0,
        1,
        pullRequestNode(5, { state: "MERGED", updatedAt: "2026-11-02T08:30:00Z" }),
      );
      searches[OPENED] = searchPages([{ nodes: [pullRequestNode(3)] }]);
      const second = await pollEntitiesFeed(stub, {
        memory: restarted ? makeGithubIngestMemory() : memory,
        listing,
        wanted,
        at: START + MINUTE,
      });

      expect(reconciledKind(second.reported, "pull-request"), label).toMatchObject({
        complete: false,
        listedRefs: ["github:pr:acme/storefront-web#3"],
      });
      expect(listing.unlisted, label).toEqual([MERGED]);
      expect(second.reported.refreshed.flat().map(full), label).toMatchObject([
        { ref: MERGED, lifecycle: "completed", status: "merged" },
      ]);
    }
  });
});

describe("the entities feed when GitHub's gateway fails", () => {
  /** A 502 as GitHub's gateway sends it: an HTML page, with a request id. */
  const GATEWAY_FAILURE: StubResponse = {
    status: 502,
    text: "<html><body><h1>502 Bad Gateway</h1></body></html>",
    headers: { "x-github-request-id": "0400:1A2B:3C4D" },
  };

  /** Checks whether an alias read asks for the check result of any pull request. */
  const asksForChecks = (request: HttpClientRequest.HttpClientRequest): boolean =>
    readAskedTargets(readGraphqlBody(request)).some(
      ({ field, withoutChecks }) => field === "pullRequest" && !withoutChecks,
    );

  it("fails a search with the status and request id, not with a complaint about the body", async () => {
    const stub = stubGraphql({}, { answer: () => GATEWAY_FAILURE });

    const { result, reported } = await pollEntitiesFeed(stub);

    if (!Result.isFailure(result)) throw new Error("the poll was expected to fail");
    expect(result.failure).toBeInstanceOf(PluginError);
    expect(result.failure.message).toBe(
      "GitHub returned status 502 for POST /graphql (request id 0400:1A2B:3C4D)",
    );
    expect(reported.reconciled).toEqual([]);
  });

  it("reads a batch once more without its check results, and never reports a passing check", async () => {
    const nodes = Array.from({ length: 10 }, (_, index) => pullRequestNode(index + 1));
    const stub = stubGraphql(
      { [OPENED]: searchPages([{ nodes }]) },
      {
        answer: (request) =>
          isTargetRead(request) && asksForChecks(request) ? GATEWAY_FAILURE : undefined,
      },
    );

    const { result, reported, warnings } = await pollEntitiesFeed(stub);

    expect(Result.isSuccess(result)).toBe(true);
    expect(
      stub.requests
        .filter(isTargetRead)
        .map(readAskedKeys)
        .map((keys) => keys.length),
    ).toEqual([10, 10]);
    const observations = reconciledKind(reported, "pull-request").observations.map(full);
    expect(observations).toHaveLength(10);
    expect(observations.every(({ fields }) => fields["checks"] === null)).toBe(true);
    expect(warnings).toEqual([
      "GitHub's gateway failed to read a batch of 10 things (status 502 (request id 0400:1A2B:3C4D)), so it is read again without the check results of its pull requests.",
    ]);
    expectValidGraphqlFragments(stub);
  });

  it("fails the poll, and reports nothing missing, when the lighter read fails too", async () => {
    const stub = stubGraphql(
      { [ASSIGNED]: searchPages([{ nodes: [issueNode(4)] }]) },
      {
        answer: (request) =>
          isTargetRead(request) && readAskedKeys(request).includes("acme/storefront-web#9")
            ? GATEWAY_FAILURE
            : undefined,
      },
    );

    const { result, reported } = await pollEntitiesFeed(stub, {
      wanted: { "pull-request": ["github:pr:acme/storefront-web#9"] },
    });

    if (!Result.isFailure(result)) throw new Error("the poll was expected to fail");
    expect(result.failure.message).toBe(
      "GitHub returned status 502 for POST /graphql (request id 0400:1A2B:3C4D)",
    );
    // The inventory was stored before the refresh failed.
    expect(reported.reconciled).toHaveLength(3);
    expect(reported.missing).toEqual([]);
    const wantedReads = stub.requests
      .filter(isTargetRead)
      .filter((request) => readAskedKeys(request).includes("acme/storefront-web#9"));
    expect(wantedReads).toHaveLength(2);
  });

  it("never reads a batch of issues and repositories again", async () => {
    const stub = stubGraphql(
      { [ASSIGNED]: searchPages([{ nodes: [issueNode(4)] }]) },
      { answer: (request) => (isTargetRead(request) ? GATEWAY_FAILURE : undefined) },
    );

    const { result } = await pollEntitiesFeed(stub);

    expect(Result.isFailure(result)).toBe(true);
    expect(stub.requests.filter(isTargetRead)).toHaveLength(1);
  });

  it("waits as long as GitHub's gateway asks in seconds or as a date, sending the request only once", async () => {
    for (const [label, retryAfter] of [
      ["in seconds", "90"],
      ["as a date", new Date(START + 90_000).toUTCString()],
    ] as const) {
      const stub = stubGraphql(
        { [OPENED]: searchPages([{ nodes: [pullRequestNode(1)] }]) },
        {
          answer: (request) =>
            isTargetRead(request)
              ? { ...GATEWAY_FAILURE, status: 503, headers: { "retry-after": retryAfter } }
              : undefined,
        },
      );
      const { result } = await pollEntitiesFeed(stub);
      expect(result, label).toEqual(Result.succeed({ nextAfterSeconds: 90 }));
      expect(stub.requests.filter(isTargetRead), label).toHaveLength(1);
    }
  });

  it("never splits a batch on a malformed answer", async () => {
    const nodes = [1, 2, 3].map((number) => pullRequestNode(number));
    const stub = stubGraphql(
      { [OPENED]: searchPages([{ nodes }]) },
      {
        answer: (request) =>
          isTargetRead(request) ? { status: 200, body: { data: { viewer: VIEWER } } } : undefined,
      },
    );

    const { result, reported } = await pollEntitiesFeed(stub);

    if (!Result.isFailure(result)) throw new Error("the poll was expected to fail");
    expect(result.failure.message).toContain("without the expected fields");
    expect(stub.requests.filter(isTargetRead)).toHaveLength(1);
    expect(reported.reconciled).toEqual([]);
  });
});

describe("the entities feed's tracked branches", () => {
  const BRANCH: TrackedBranch = {
    remote: "github.com/acme/storefront-web",
    branch: "feature/slots",
  };

  /** The answer to the aliased branch read: the pull requests of each branch, in order. */
  const answerBranches = (...branches: ReadonlyArray<ReadonlyArray<unknown>>): StubResponse => ({
    status: 200,
    body: {
      data: {
        viewer: VIEWER,
        ...Object.fromEntries(
          branches.map((nodes, index) => [`b${String(index)}`, { pullRequests: { nodes } }]),
        ),
      },
    },
  });

  it("sends one more request when a branch is tracked, and asks the host for at most 10", async () => {
    const stub = stubGraphql({}, { branches: answerBranches([]) });

    const { reported } = await pollEntitiesFeed(stub, { tracked: [BRANCH] });

    expect(stub.requests).toHaveLength(3 + 1);
    expect(reported.listedBranches).toEqual([{ remotePrefix: "github.com/", limit: 10 }]);
    expectValidGraphqlFragments(stub);
  });

  it("reads at most two branches per request", async () => {
    const stub = stubGraphql({}, { branches: answerBranches([], []) });
    const many = Array.from({ length: 20 }, (_, index) => ({
      remote: "github.com/acme/storefront-web",
      branch: `feature/slots-${String(index)}`,
    }));

    await pollEntitiesFeed(stub, { tracked: many });

    const reads = stub.requests.filter(isBranchRead).map(readGraphqlBody);
    expect(reads.map((body) => body.query.match(/pullRequests\(headRefName:/g)?.length)).toEqual([
      2, 2, 2, 2, 2,
    ]);
  });

  it("sends no request when no branch is tracked", async () => {
    const stub = stubGraphql({});

    const { reported } = await pollEntitiesFeed(stub);

    expect(stub.requests).toHaveLength(3);
    expect(reported.listedBranches).toHaveLength(1);
    expect(reported.refreshed).toEqual([]);
  });

  it("asks for the pull requests of each branch, whatever their state", async () => {
    const stub = stubGraphql({}, { branches: answerBranches([], []) });

    await pollEntitiesFeed(stub, {
      tracked: [BRANCH, { remote: "github.com/acme/storefront-api", branch: "fix/totals" }],
    });

    const request = readGraphqlBody(stub.requests[3]!);
    expect(stub.requests).toHaveLength(4);
    expect(request.variables).toEqual({
      o0: "acme",
      n0: "storefront-web",
      b0: "feature/slots",
      o1: "acme",
      n1: "storefront-api",
      b1: "fix/totals",
    });
    expect(request.query).toContain("states: [OPEN, MERGED, CLOSED]");
    expect(request.query).toContain("orderBy: { field: CREATED_AT, direction: DESC }");
    expectValidGraphqlFragments(stub);
  });

  it("refreshes a pull request that was already merged when first seen, with no concern", async () => {
    const stub = stubGraphql(
      {},
      { branches: answerBranches([pullRequestNode(12, { state: "MERGED" })]) },
    );

    const { reported } = await pollEntitiesFeed(stub, { tracked: [BRANCH] });

    expect(reported.refreshed).toHaveLength(1);
    expect(full(reported.refreshed[0]?.[0])).toMatchObject({
      ref: "github:pr:acme/storefront-web#12",
      lifecycle: "completed",
      status: "merged",
      concerns: [],
      repository: { head: { remote: BRANCH.remote, branch: BRANCH.branch } },
      // The creation time never moves, so the core can tell an old pull request
      // on a reused branch name from a new one, whatever happened to it since.
      sourceCreatedAt: "2026-10-30T08:00:00Z",
      sourceUpdatedAt: "2026-11-01T10:00:00Z",
    });
  });

  it("refreshes a pull request two branches found once", async () => {
    const stub = stubGraphql(
      {},
      { branches: answerBranches([pullRequestNode(12)], [pullRequestNode(12)]) },
    );

    const { result, reported } = await pollEntitiesFeed(stub, {
      tracked: [BRANCH, { ...BRANCH, branch: "feature/slots-2" }],
    });

    expect(Result.isSuccess(result)).toBe(true);
    expect(reported.refreshed.flat().map(({ ref }) => ref)).toEqual([
      "github:pr:acme/storefront-web#12",
    ]);
  });

  it("leaves out a pull request whose head is a fork, or a deleted fork", async () => {
    const stub = stubGraphql(
      {},
      {
        branches: answerBranches([
          pullRequestNode(12, { headRepository: { nameWithOwner: "marta-vos/storefront-web" } }),
          pullRequestNode(13, { headRepository: null }),
          pullRequestNode(14),
        ]),
      },
    );

    const { reported } = await pollEntitiesFeed(stub, { tracked: [BRANCH] });

    expect(reported.refreshed.flat().map(({ ref }) => ref)).toEqual([
      "github:pr:acme/storefront-web#14",
    ]);
  });

  it("matches the head remote whatever case GitHub spells the repository in", async () => {
    const stub = stubGraphql({}, { branches: answerBranches([pullRequestNode(12)]) });

    const { reported } = await pollEntitiesFeed(stub, { tracked: [BRANCH] });

    expect(reported.refreshed).toHaveLength(1);
  });

  it("refreshes nothing when a branch has no pull request, or its repository is not visible", async () => {
    const stub = stubGraphql(
      {},
      {
        branches: {
          status: 200,
          body: {
            data: { viewer: VIEWER, b0: null },
            errors: [{ type: "NOT_FOUND", message: "Could not resolve to a Repository" }],
          },
        },
      },
    );

    const { result, reported } = await pollEntitiesFeed(stub, { tracked: [BRANCH] });

    expect(Result.isSuccess(result)).toBe(true);
    expect(reported.refreshed).toEqual([]);
  });

  it("sends no request for a remote that is not a GitHub repository", async () => {
    const stub = stubGraphql({});

    await pollEntitiesFeed(stub, {
      tracked: [
        { remote: "github.com/acme", branch: "main" },
        { remote: "github.com/acme/../evil", branch: "main" },
      ],
    });

    expect(stub.requests).toHaveLength(3);
  });

  it("reads the wanted refs and the tracked branches in separate requests", async () => {
    const stub = stubGraphql(
      {},
      {
        details: [pullRequestNode(9, { state: "MERGED" })],
        branches: answerBranches([pullRequestNode(12, { state: "MERGED" })]),
      },
    );

    const { reported } = await pollEntitiesFeed(stub, {
      wanted: { "pull-request": ["github:pr:acme/storefront-web#9"] },
      tracked: [BRANCH],
    });

    expect(stub.requests).toHaveLength(3 + 1 + 1);
    expect(reported.refreshed.map((batch) => batch.map(({ ref }) => ref))).toEqual([
      ["github:pr:acme/storefront-web#9"],
      ["github:pr:acme/storefront-web#12"],
    ]);
    expectValidGraphqlFragments(stub);
  });

  it("reads a branch that fails at the gateway again without the check result", async () => {
    const stub = stubGraphql(
      {},
      {
        details: [pullRequestNode(9, { state: "MERGED" })],
        answer: (request) => {
          if (!isBranchRead(request)) return undefined;
          return readGraphqlBody(request).query.includes("...PullRequestFieldsWithoutChecks }")
            ? answerBranches([pullRequestNode(12)])
            : { status: 504, body: { message: "Gateway Timeout" } };
        },
      },
    );

    const { result, reported, warnings } = await pollEntitiesFeed(stub, {
      wanted: { "pull-request": ["github:pr:acme/storefront-web#9"] },
      tracked: [BRANCH],
    });

    expect(Result.isSuccess(result)).toBe(true);
    expect(reported.refreshed).toHaveLength(2);
    expect(full(reported.refreshed[1]?.[0]).fields["checks"]).toBeNull();
    expect(warnings).toHaveLength(1);
    expectValidGraphqlFragments(stub);
  });

  it("keeps the refresh, and fails the poll, when a branch read fails at the gateway twice", async () => {
    const stub = stubGraphql(
      {},
      {
        details: [pullRequestNode(9, { state: "MERGED" })],
        branches: { status: 502, body: { message: "Bad Gateway" } },
      },
    );

    const { result, reported, warnings } = await pollEntitiesFeed(stub, {
      wanted: { "pull-request": ["github:pr:acme/storefront-web#9"] },
      tracked: [BRANCH],
    });

    if (!Result.isFailure(result)) throw new Error("the poll was expected to fail");
    expect(result.failure.message).toBe(
      "GitHub returned status 502 for POST /graphql: Bad Gateway",
    );
    expect(reported.refreshed).toHaveLength(1);
    expect(warnings).toEqual([
      "GitHub's gateway failed to read the pull requests of 1 branches (status 502), so it is read again without the check results of its pull requests.",
    ]);
  });
});

describe("the entities feed's refresh", () => {
  const MERGED_REF = "github:pr:acme/storefront-web#9";

  it("reads a pull request that left the open searches and reports it merged", async () => {
    const stub = stubGraphql({}, { details: [pullRequestNode(9, { state: "MERGED" })] });

    const { reported } = await pollEntitiesFeed(stub, { wanted: { "pull-request": [MERGED_REF] } });
    expectValidGraphqlFragments(stub);

    expect(reported.refreshed).toHaveLength(1);
    expect(full(reported.refreshed[0]?.[0])).toMatchObject({
      ref: MERGED_REF,
      lifecycle: "completed",
      status: "merged",
      reason: "merged",
      concerns: [],
    });
  });

  it("reads a pull request closed without a merge as abandoned", async () => {
    const stub = stubGraphql({}, { details: [pullRequestNode(9, { state: "CLOSED" })] });

    const { reported } = await pollEntitiesFeed(stub, { wanted: { "pull-request": [MERGED_REF] } });
    expectValidGraphqlFragments(stub);

    expect(full(reported.refreshed[0]?.[0])).toMatchObject({
      lifecycle: "abandoned",
      status: "closed",
    });
  });

  it("maps every issue state and stateReason to its lifecycle and status", async () => {
    const cases = [
      ["OPEN", null, "open", "open"],
      ["CLOSED", "COMPLETED", "completed", "closed"],
      ["CLOSED", "NOT_PLANNED", "abandoned", "closed"],
      ["CLOSED", "DUPLICATE", "abandoned", "closed"],
      ["CLOSED", null, "completed", "closed"],
    ] as const;
    for (const [state, stateReason, lifecycle, status] of cases) {
      const stub = stubGraphql({}, { details: [issueNode(4, { state, stateReason })] });
      const { reported } = await pollEntitiesFeed(stub, {
        wanted: { issue: ["github:issue:acme/storefront-web#4"] },
      });
      expectValidGraphqlFragments(stub);
      expect(full(reported.refreshed[0]?.[0]), `${state}/${String(stateReason)}`).toMatchObject({
        lifecycle,
        status,
      });
    }
  });

  it("reads a repository that is wanted", async () => {
    const stub = stubGraphql({}, { details: [issueNode(4)] });

    const { reported } = await pollEntitiesFeed(stub, {
      wanted: { repository: ["github:repo:acme/storefront-web"] },
    });
    expectValidGraphqlFragments(stub);

    expect(reported.refreshed[0]?.[0]).toMatchObject({ kind: "repository", concerns: [] });
  });

  it("reports a ref GitHub answers with null as inaccessible, never deleted, and still refreshes the rest", async () => {
    const stub = stubGraphql({}, { details: [issueNode(4)] });

    const { result, reported } = await pollEntitiesFeed(stub, {
      wanted: { "pull-request": [MERGED_REF], issue: ["github:issue:acme/storefront-web#4"] },
    });
    expectValidGraphqlFragments(stub);

    expect(Result.isSuccess(result)).toBe(true);
    expect(reported.missing).toEqual([{ ref: MERGED_REF, reason: "inaccessible" }]);
    expect(reported.refreshed[0]).toHaveLength(1);
  });

  it("asks for at most 20 wanted refs of a kind, and reads them 10 per request", async () => {
    const wanted = Array.from(
      { length: 25 },
      (_, index) => `github:pr:acme/storefront-web#${String(index + 1)}`,
    );
    const stub = stubGraphql({});

    await pollEntitiesFeed(stub, {
      wanted: {
        "pull-request": wanted,
        issue: wanted.map((ref) => ref.replace(":pr:", ":issue:")),
      },
    });

    expect(
      stub.requests.filter(isTargetRead).map((request) => readAskedKeys(request).length),
    ).toEqual([10, 10, 10, 10]);
  });

  describe("who an issue is owned by", () => {
    const readIssue = async (assignees: {
      totalCount: number;
      nodes: Array<{ login: string }>;
    }) => {
      const stub = stubGraphql({}, { details: [issueNode(4, { assignees })] });
      const { reported } = await pollEntitiesFeed(stub, {
        wanted: { issue: ["github:issue:acme/storefront-web#4"] },
      });
      return full(reported.refreshed[0]?.[0]);
    };

    it("is the user when the user is among the assignees", async () => {
      const issue = await readIssue({
        totalCount: 2,
        nodes: [{ login: "marta-vos" }, { login: "OctoCat" }],
      });

      expect(issue.ownedByYou).toBe(true);
    });

    it("is not the user when every assignee was read and the user is not one", async () => {
      const issue = await readIssue({ totalCount: 1, nodes: [{ login: "marta-vos" }] });

      expect(issue.ownedByYou).toBe(false);
    });

    it("says nothing when the assignees were cut and the user is not among those read", async () => {
      const issue = await readIssue({
        totalCount: 6,
        nodes: ["a", "b", "c", "d", "e"].map((login) => ({ login })),
      });

      expect("ownedByYou" in issue).toBe(false);
    });
  });

  it("keeps the stored inventory when the refresh fails", async () => {
    const stub = stubGraphql(
      { [OPENED]: searchPages([{ nodes: [pullRequestNode(1)] }]) },
      {
        answer: (request) =>
          isTargetRead(request) && readAskedKeys(request).includes("acme/storefront-web#9")
            ? { status: 403, body: { message: "Resource not accessible" } }
            : undefined,
      },
    );

    const { result, reported } = await pollEntitiesFeed(stub, {
      wanted: { "pull-request": [MERGED_REF] },
    });

    expect(Result.isFailure(result)).toBe(true);
    expect(reported.reconciled).toHaveLength(3);
    expect(reported.refreshed).toEqual([]);
  });
});

describe("the entities feed and the notifications feed", () => {
  it("name a pull request and an issue by the same ref, whatever case GitHub spells the repository in", async () => {
    const harness = buildIngestHarness();
    const notified = (id: string, updatedAt: string, subject: string, type: string) => ({
      id,
      reason: "mention",
      updated_at: updatedAt,
      subject: {
        title: `Thread ${id}`,
        url: `https://api.github.com/repos/acme/storefront-web/${subject}`,
        type,
      },
      repository: { full_name: "acme/storefront-web" },
    });
    // The first poll only records where the feed stands, so the threads come with the second.
    const notifications = [
      { status: 200, body: [], headers: { "last-modified": "Sun, 01 Nov 2026 09:00:00 GMT" } },
      {
        status: 200,
        body: [
          notified("1", "2026-11-01T10:00:00Z", "pulls/87", "PullRequest"),
          notified("2", "2026-11-01T10:01:00Z", "issues/42", "Issue"),
        ],
        headers: { "last-modified": "Sun, 01 Nov 2026 10:02:00 GMT" },
      },
    ];
    for (const answer of notifications) {
      await Effect.runPromise(
        pollNotifications("token", harness.context).pipe(
          Effect.provide(stubGithub(() => answer).layer),
        ),
      );
    }
    const stub = stubGraphql({
      [OPENED]: searchPages([{ nodes: [pullRequestNode(87)] }]),
      [ASSIGNED]: searchPages([{ nodes: [issueNode(42)] }]),
    });

    const { reported } = await pollEntitiesFeed(stub);

    const events = harness.events.filter((event) => event.kind === "github.notification");
    const eventRefs = events.map((event) => event.refs[0]);
    expect(eventRefs).toEqual([
      "github:pr:acme/storefront-web#87",
      "github:issue:acme/storefront-web#42",
    ]);
    expect(reconciledKind(reported, "pull-request").observations[0]?.ref).toBe(eventRefs[0]);
    expect(reconciledKind(reported, "issue").observations[0]?.ref).toBe(eventRefs[1]);
  });
});
