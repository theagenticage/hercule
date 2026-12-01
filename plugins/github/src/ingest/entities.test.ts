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
  buildIngestHarness,
  expectValidGraphqlFragments,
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
    return { status: 200, body: pages[index] };
  });

/** What a fake host was told. */
interface Reported {
  readonly reconciled: Array<EntityInventory>;
  readonly refreshed: Array<ReadonlyArray<EntityObservation>>;
  readonly missing: Array<{ readonly ref: string; readonly reason: string }>;
  readonly listed: Array<{ readonly kind: string; readonly limit: number }>;
  readonly listedBranches: Array<{ readonly remotePrefix: string; readonly limit: number }>;
}

/**
 * Builds the `entities` member of an ingest context, which records every call.
 * `wanted` holds the refs `listWanted` returns by kind, and `tracked` the
 * branches `listTrackedBranches` returns.
 */
const fakeEntities = (
  wanted: Readonly<Record<string, ReadonlyArray<string>>> = {},
  tracked: ReadonlyArray<TrackedBranch> = [],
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
      // Like the host, refuses a call with more observations than it takes,
      // and a refresh that names one ref twice.
      reconcile: (inventory) =>
        inventory.observations.length > MAX_ENTITY_OBSERVATIONS
          ? Effect.fail(new PluginError({ message: "too many observations in one call" }))
          : Effect.sync(() => void reported.reconciled.push(inventory)),
      refresh: (observations) =>
        new Set(observations.map(({ ref }) => ref)).size < observations.length
          ? Effect.fail(new PluginError({ message: "one ref twice in one refresh" }))
          : Effect.sync(() => void reported.refreshed.push(observations)),
      listWanted: (kind, limit) =>
        Effect.sync(() => {
          reported.listed.push({ kind, limit });
          return (wanted[kind] ?? []).slice(0, limit);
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

/** Returns a clock that always reads `millis`, so a test decides how much time passes between polls. */
const buildFixedClock = (millis: number): Clock.Clock => ({
  currentTimeMillisUnsafe: () => millis,
  currentTimeMillis: Effect.succeed(millis),
  currentTimeNanosUnsafe: () => BigInt(millis) * 1_000_000n,
  currentTimeNanos: Effect.succeed(BigInt(millis) * 1_000_000n),
  monotonicTimeNanosUnsafe: () => BigInt(millis) * 1_000_000n,
  monotonicTimeNanos: Effect.succeed(BigInt(millis) * 1_000_000n),
  // Time never passes, so a request never times out.
  sleep: () => Effect.never,
});

/** How one test poll runs. */
interface PollOptions {
  readonly wanted?: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly tracked?: ReadonlyArray<TrackedBranch>;
  /** The memory of the ingest handle; a new handle's when absent. Pass one memory to poll the same handle twice. */
  readonly memory?: GithubIngestMemory;
  /** When the poll runs; `START` when absent. */
  readonly at?: number;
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
  const { entities, reported } = fakeEntities(options.wanted, options.tracked);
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

/** Narrows an observation to the full variant, which has concerns. */
const full = (observation: EntityObservation | undefined) => {
  if (observation === undefined || observation.partial === true) {
    throw new Error("expected a full observation");
  }
  return observation;
};

describe("the entities feed's inventory", () => {
  it("pages a search to its end and reports every result", async () => {
    const first = Array.from({ length: 100 }, (_, index) => pullRequestNode(index + 1));
    const second = Array.from({ length: 30 }, (_, index) => pullRequestNode(index + 101));
    const stub = stubGraphql({
      [OPENED]: searchPages([
        { nodes: first, issueCount: 130 },
        { nodes: second, issueCount: 130 },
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

  it.each([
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
  ])("gives %s the status %s", async (_, overrides, status) => {
    const stub = stubGraphql({
      [OPENED]: searchPages([{ nodes: [pullRequestNode(1, overrides)] }]),
    });

    const { reported } = await pollEntitiesFeed(stub);

    expect(full(reconciledKind(reported, "pull-request").observations[0]).status).toBe(status);
  });

  it.each([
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
  ])("reports %s as the checks field %s", async (_, overrides, checks) => {
    const stub = stubGraphql({
      [OPENED]: searchPages([{ nodes: [pullRequestNode(1, overrides)] }]),
    });

    const { reported } = await pollEntitiesFeed(stub);

    expect(full(reconciledKind(reported, "pull-request").observations[0]).fields["checks"]).toBe(
      checks,
    );
  });

  it.each([
    ["no review required", null, null],
    ["an approval", "APPROVED", "approved"],
    ["changes requested", "CHANGES_REQUESTED", "changes"],
    ["a review still needed", "REVIEW_REQUIRED", "required"],
  ])("reports %s as the review field %s", async (_, reviewDecision, review) => {
    const stub = stubGraphql({
      [OPENED]: searchPages([{ nodes: [pullRequestNode(1, { reviewDecision })] }]),
    });

    const { reported } = await pollEntitiesFeed(stub);

    expect(full(reconciledKind(reported, "pull-request").observations[0]).fields["review"]).toBe(
      review,
    );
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
        Array.from({ length: 10 }, (_, page) => ({
          nodes: Array.from({ length: 100 }, (__, index) => build(first + page * 100 + index)),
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

    // The details are read 360 a poll at most, so it takes nine polls to read them all.
    const memory = makeGithubIngestMemory();
    const polls = [];
    for (let minute = 0; minute < 9; minute++) {
      polls.push(await pollEntitiesFeed(stub, { memory, at: START + minute * 60_000 }));
    }
    expect(polls.map((poll) => reconciledKind(poll.reported, "issue").complete)).toEqual([
      ...Array.from({ length: 8 }, () => false),
      true,
    ]);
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
    expect(reconciledKind(reported, "pull-request").observations).toHaveLength(2000);
    expect(reconciledKind(reported, "issue").observations).toHaveLength(1000);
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
      { kind: "pull-request", limit: 25 },
      { kind: "issue", limit: 25 },
      { kind: "repository", limit: 25 },
    ]);
  });
});

describe("the entities feed's details between polls", () => {
  /** 120 open pull requests, in three pages of the `opened` search. */
  const manyPullRequests = Array.from({ length: 120 }, (_, index) => pullRequestNode(index + 1));
  const manySearches = () => ({
    [OPENED]: searchPages([
      { nodes: manyPullRequests.slice(0, 50), issueCount: 120 },
      { nodes: manyPullRequests.slice(50, 100), issueCount: 120 },
      { nodes: manyPullRequests.slice(100), issueCount: 120 },
    ]),
  });
  const MINUTE = 60 * 1000;

  it("reads 120 unchanged pull requests once, then only the 15 read longest ago each poll", async () => {
    const stub = stubGraphql(manySearches());
    const memory = makeGithubIngestMemory();

    const first = await pollEntitiesFeed(stub, { memory });
    const firstReads = stub.requests.filter(isTargetRead);
    stub.requests.length = 0;
    const second = await pollEntitiesFeed(stub, { memory, at: START + MINUTE });
    const secondReads = stub.requests.filter(isTargetRead);
    stub.requests.length = 0;
    const third = await pollEntitiesFeed(stub, { memory, at: START + 2 * MINUTE });
    const thirdReads = stub.requests.filter(isTargetRead);

    // The first poll reads every pull request, 15 per request.
    expect(firstReads).toHaveLength(8);
    expect(firstReads.every((request) => readAskedKeys(request).length <= 15)).toBe(true);
    // Later polls send the five search pages and one request of 15.
    expect(stub.requests).toHaveLength(5 + 1);
    expect(secondReads.map(readAskedKeys)).toEqual([
      manyPullRequests.slice(0, 15).map((node) => keyNode(node)),
    ]);
    expect(thirdReads.map(readAskedKeys)).toEqual([
      manyPullRequests.slice(15, 30).map((node) => keyNode(node)),
    ]);
    for (const poll of [first, second, third]) {
      expect(reconciledKind(poll.reported, "pull-request")).toMatchObject({ complete: true });
      expect(reconciledKind(poll.reported, "pull-request").observations).toHaveLength(120);
    }
  });

  it("reads a changed pull request in the poll that lists the change, before the ones read again", async () => {
    const searches = manySearches();
    const stub = stubGraphql(searches);
    const memory = makeGithubIngestMemory();
    await pollEntitiesFeed(stub, { memory });
    stub.requests.length = 0;

    const changed = pullRequestNode(77, { updatedAt: "2026-11-02T09:00:30Z", title: "Renamed" });
    const added = pullRequestNode(500);
    searches[OPENED] = searchPages([
      { nodes: [...manyPullRequests.slice(0, 50)], issueCount: 122 },
      {
        nodes: [...manyPullRequests.slice(50, 76), changed, ...manyPullRequests.slice(77, 100)],
        issueCount: 122,
      },
      { nodes: [...manyPullRequests.slice(100), added], issueCount: 122 },
    ]);
    const { reported } = await pollEntitiesFeed(stub, { memory, at: START + MINUTE });

    const reads = stub.requests.filter(isTargetRead).map(readAskedKeys);
    expect(reads[0]?.slice(0, 2)).toEqual([keyNode(changed), keyNode(added)]);
    const observations = reconciledKind(reported, "pull-request").observations.map(full);
    expect(observations).toHaveLength(121);
    expect(observations.find(({ ref }) => ref.endsWith("#77"))?.title).toBe("Renamed");
  });

  it("reports a changed check result and changed concerns when the update time did not move", async () => {
    const searches: Record<string, ReadonlyArray<unknown>> = {
      [OPENED]: searchPages([{ nodes: [pullRequestNode(1)] }]),
    };
    const details: Array<TestNode> = [];
    const stub = stubGraphql(searches, { details });
    const memory = makeGithubIngestMemory();
    await pollEntitiesFeed(stub, { memory });

    // The same update time, but the checks failed and a review was asked of the user.
    details.push(
      pullRequestNode(1, {
        commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE" } } }] },
      }),
    );
    searches[REVIEW_REQUESTED] = searchPages([{ nodes: [pullRequestNode(1)] }]);
    const { reported } = await pollEntitiesFeed(stub, { memory, at: START + 60_000 });

    expect(full(reconciledKind(reported, "pull-request").observations[0])).toMatchObject({
      status: "failing",
      fields: { checks: "failing" },
      concerns: ["opened", "review-requested"],
    });
  });

  it("reads an item again next poll when its details are older than the search listed", async () => {
    const searches: Record<string, ReadonlyArray<unknown>> = {
      [OPENED]: searchPages([
        { nodes: [pullRequestNode(1, { updatedAt: "2026-11-02T09:00:00Z" })] },
      ]),
    };
    // GitHub's detail read lags behind its search.
    const details: Array<TestNode> = [pullRequestNode(1, { updatedAt: "2026-11-01T10:00:00Z" })];
    const stub = stubGraphql(searches, { details });
    const memory = makeGithubIngestMemory();

    const first = await pollEntitiesFeed(stub, { memory });
    details.length = 0;
    stub.requests.length = 0;
    const second = await pollEntitiesFeed(stub, { memory, at: START + 60_000 });

    expect(reconciledKind(first.reported, "pull-request")).toMatchObject({ complete: false });
    expect(reconciledKind(first.reported, "pull-request").observations).toHaveLength(1);
    expect(stub.requests.filter(isTargetRead).map(readAskedKeys)).toEqual([
      [keyNode(pullRequestNode(1))],
    ]);
    expect(reconciledKind(second.reported, "pull-request")).toMatchObject({ complete: true });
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

  it("forgets an item only once a complete search no longer lists it", async () => {
    const searches: Record<string, ReadonlyArray<unknown>> = {
      [OPENED]: searchPages([{ nodes: [pullRequestNode(1), pullRequestNode(2)] }]),
    };
    const stub = stubGraphql(searches);
    const memory = makeGithubIngestMemory();
    await pollEntitiesFeed(stub, { memory });

    // An incomplete search leaves #2 out: it is kept.
    searches[OPENED] = searchPages([{ nodes: [pullRequestNode(1)], issueCount: 2 }]);
    await pollEntitiesFeed(stub, { memory, at: START + 60_000 });
    expect([...memory.entityDetails.keys()]).toContain("github:pr:acme/storefront-web#2");

    // A complete search leaves it out: it is forgotten.
    searches[OPENED] = searchPages([{ nodes: [pullRequestNode(1)] }]);
    await pollEntitiesFeed(stub, { memory, at: START + 120_000 });
    expect([...memory.entityDetails.keys()]).toEqual(["github:pr:acme/storefront-web#1"]);
  });
});

describe("the entities feed when GitHub's gateway fails", () => {
  /** A 502 as GitHub's gateway sends it: an HTML page, with a request id. */
  const GATEWAY_FAILURE: StubResponse = {
    status: 502,
    text: "<html><body><h1>502 Bad Gateway</h1></body></html>",
    headers: { "x-github-request-id": "0400:1A2B:3C4D" },
  };

  /** Answers with a gateway failure every alias read that asks for `key` with its check result. */
  const failWithChecks =
    (key: string) =>
    (request: HttpClientRequest.HttpClientRequest): StubResponse | undefined =>
      isTargetRead(request) &&
      readAskedTargets(readGraphqlBody(request)).some(
        (target) => target.key === key && !target.withoutChecks,
      )
        ? GATEWAY_FAILURE
        : undefined;

  /** Answers with a gateway failure every alias read that asks for `key` at all. */
  const failAlways =
    (key: string) =>
    (request: HttpClientRequest.HttpClientRequest): StubResponse | undefined =>
      isTargetRead(request) && readAskedKeys(request).includes(key) ? GATEWAY_FAILURE : undefined;

  const SLOW = pullRequestNode(3);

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

  it("splits a failing batch, and reads the one slow pull request without its check result", async () => {
    const nodes = [1, 2, 3, 4, 5].map((number) => pullRequestNode(number));
    const stub = stubGraphql(
      { [OPENED]: searchPages([{ nodes }]) },
      { answer: failWithChecks(keyNode(SLOW)) },
    );
    const memory = makeGithubIngestMemory();

    const { result, reported, warnings } = await pollEntitiesFeed(stub, { memory });

    expect(Result.isSuccess(result)).toBe(true);
    // 1-5 fails, 1-3 fails, 1-2 reads, 3 fails, 3 without checks reads, 4-5 reads.
    expect(
      stub.requests
        .filter(isTargetRead)
        .map(readAskedKeys)
        .map((keys) => keys.length),
    ).toEqual([5, 3, 2, 1, 1, 2]);
    const observations = reconciledKind(reported, "pull-request").observations.map(full);
    expect(reconciledKind(reported, "pull-request").complete).toBe(true);
    expect(observations).toHaveLength(5);
    expect(observations.find(({ ref }) => ref.endsWith("#3"))?.fields["checks"]).toBeNull();
    expect(observations.find(({ ref }) => ref.endsWith("#4"))?.fields["checks"]).toBe("passing");
    expect(warnings).toEqual([
      "GitHub's gateway failed to read acme/storefront-web#3 (status 502 (request id 0400:1A2B:3C4D)), so it was read without its check result.",
    ]);
    expectValidGraphqlFragments(stub);
    expect(memory.entityDetails.get("github:pr:acme/storefront-web#3")?.checksOmittedUntil).toBe(
      START + 30 * 60_000,
    );
  });

  it("reads a pull request without its check result for a while after it needed that", async () => {
    const searches: Record<string, ReadonlyArray<unknown>> = {
      [OPENED]: searchPages([{ nodes: [SLOW] }]),
    };
    const stub = stubGraphql(searches, { answer: failWithChecks(keyNode(SLOW)) });
    const memory = makeGithubIngestMemory();
    await pollEntitiesFeed(stub, { memory });
    stub.requests.length = 0;

    searches[OPENED] = searchPages([
      { nodes: [pullRequestNode(3, { updatedAt: "2026-11-02T09:00:30Z" })] },
    ]);
    const { warnings } = await pollEntitiesFeed(stub, { memory, at: START + 60_000 });

    const reads = stub.requests
      .filter(isTargetRead)
      .map((request) => readAskedTargets(readGraphqlBody(request)));
    expect(reads).toEqual([[expect.objectContaining({ key: keyNode(SLOW), withoutChecks: true })]]);
    expect(warnings).toEqual([]);
  });

  it("keeps an item that fails even alone listed, reports the kind incomplete, and still reports a new peer", async () => {
    const searches: Record<string, ReadonlyArray<unknown>> = {
      [OPENED]: searchPages([{ nodes: [SLOW] }]),
    };
    const failing = { current: false };
    const stub = stubGraphql(searches, {
      answer: (request) => (failing.current ? failAlways(keyNode(SLOW))(request) : undefined),
    });
    const memory = makeGithubIngestMemory();
    await pollEntitiesFeed(stub, { memory });

    failing.current = true;
    stub.requests.length = 0;
    searches[OPENED] = searchPages([
      { nodes: [pullRequestNode(3, { updatedAt: "2026-11-02T09:00:30Z" }), pullRequestNode(8)] },
    ]);
    const { result, reported, warnings } = await pollEntitiesFeed(stub, {
      memory,
      at: START + 60_000,
    });

    expect(Result.isSuccess(result)).toBe(true);
    const inventory = reconciledKind(reported, "pull-request");
    expect(inventory.complete).toBe(false);
    expect(inventory.observations.map(({ ref }) => ref)).toEqual([
      "github:pr:acme/storefront-web#3",
      "github:pr:acme/storefront-web#8",
    ]);
    expect(reported.missing).toEqual([]);
    expect(warnings).toEqual([
      "GitHub's gateway failed to read acme/storefront-web#3 even without its check result (status 502 (request id 0400:1A2B:3C4D)), so it is left for a later poll.",
    ]);
  });

  it("fails the poll and reports nothing when every detail read fails", async () => {
    const stub = stubGraphql(
      { [OPENED]: searchPages([{ nodes: [SLOW] }]) },
      { answer: failAlways(keyNode(SLOW)) },
    );

    const { result, reported } = await pollEntitiesFeed(stub);

    if (!Result.isFailure(result)) throw new Error("the poll was expected to fail");
    expect(result.failure.message).toBe(
      "GitHub returned status 502 for POST /graphql (request id 0400:1A2B:3C4D)",
    );
    expect(reported.reconciled).toEqual([]);
  });

  it("waits before reading an item that failed even alone again", async () => {
    const searches: Record<string, ReadonlyArray<unknown>> = {
      [OPENED]: searchPages([{ nodes: [SLOW, pullRequestNode(4)] }]),
    };
    const stub = stubGraphql(searches, { answer: failAlways(keyNode(SLOW)) });
    const memory = makeGithubIngestMemory();
    await pollEntitiesFeed(stub, { memory });

    stub.requests.length = 0;
    await pollEntitiesFeed(stub, { memory, at: START + 60_000 });
    const soon = stub.requests.filter(isTargetRead).flatMap(readAskedKeys);
    stub.requests.length = 0;
    await pollEntitiesFeed(stub, { memory, at: START + 6 * 60_000 });
    const later = stub.requests.filter(isTargetRead).flatMap(readAskedKeys);

    expect(soon).not.toContain(keyNode(SLOW));
    expect(later).toContain(keyNode(SLOW));
  });

  it("bounds the requests of a poll whose every detail read fails", async () => {
    const nodes = Array.from({ length: 45 }, (_, index) => pullRequestNode(index + 1));
    const stub = stubGraphql(
      { [OPENED]: searchPages([{ nodes }]) },
      { answer: (request) => (isTargetRead(request) ? GATEWAY_FAILURE : undefined) },
    );

    const { result } = await pollEntitiesFeed(stub);

    expect(Result.isFailure(result)).toBe(true);
    // Three searches, then the six gateway failures one poll allows.
    expect(stub.requests.filter(isTargetRead)).toHaveLength(6);
  });

  it("stops reading for the poll when the gateway asks for a wait", async () => {
    const nodes = Array.from({ length: 30 }, (_, index) => pullRequestNode(index + 1));
    const stub = stubGraphql(
      { [OPENED]: searchPages([{ nodes }]) },
      {
        answer: (request) =>
          isTargetRead(request) && readAskedKeys(request).includes(keyNode(nodes[0]!))
            ? { ...GATEWAY_FAILURE, headers: { ...GATEWAY_FAILURE.headers, "retry-after": "30" } }
            : undefined,
      },
    );

    const { result } = await pollEntitiesFeed(stub);

    expect(Result.isFailure(result)).toBe(true);
    expect(stub.requests.filter(isTargetRead)).toHaveLength(1);
  });

  it("never splits a batch on a refusal or a malformed answer", async () => {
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

  it("sends one more request when a branch is tracked, and asks the host for at most 15", async () => {
    const stub = stubGraphql({}, { branches: answerBranches([]) });

    const { reported } = await pollEntitiesFeed(stub, { tracked: [BRANCH] });

    expect(stub.requests).toHaveLength(3 + 1);
    expect(reported.listedBranches).toEqual([{ remotePrefix: "github.com/", limit: 15 }]);
    expectValidGraphqlFragments(stub);
  });

  it("reads at most three branches per request", async () => {
    const stub = stubGraphql({}, { branches: answerBranches([], [], []) });
    const many = Array.from({ length: 20 }, (_, index) => ({
      remote: "github.com/acme/storefront-web",
      branch: `feature/slots-${String(index)}`,
    }));

    await pollEntitiesFeed(stub, { tracked: many });

    const reads = stub.requests.filter(isBranchRead).map(readGraphqlBody);
    expect(reads.map((body) => body.query.match(/pullRequests\(headRefName:/g)?.length)).toEqual([
      3, 3, 3, 3, 3,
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

  it("keeps the refresh and logs a warning when a branch read fails at the gateway even alone", async () => {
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

    expect(Result.isSuccess(result)).toBe(true);
    expect(reported.refreshed).toHaveLength(1);
    expect(warnings.at(-1)).toBe(
      "The GitHub entities feed left 1 tracked branches for a later poll: GitHub returned status 502 for POST /graphql: Bad Gateway",
    );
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

  it.each([
    ["OPEN", null, "open", "open"],
    ["CLOSED", "COMPLETED", "completed", "closed"],
    ["CLOSED", "NOT_PLANNED", "abandoned", "closed"],
    ["CLOSED", "DUPLICATE", "abandoned", "closed"],
    ["CLOSED", null, "completed", "closed"],
  ])(
    "reads an issue that is %s with the reason %s as %s",
    async (state, stateReason, lifecycle, status) => {
      const stub = stubGraphql({}, { details: [issueNode(4, { state, stateReason })] });

      const { reported } = await pollEntitiesFeed(stub, {
        wanted: { issue: ["github:issue:acme/storefront-web#4"] },
      });
      expectValidGraphqlFragments(stub);

      expect(full(reported.refreshed[0]?.[0])).toMatchObject({ lifecycle, status });
    },
  );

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

  it("never reports a ref missing when its read failed at the gateway, and refreshes the rest", async () => {
    const stub = stubGraphql(
      {},
      {
        details: [issueNode(4), pullRequestNode(9, { state: "MERGED" })],
        answer: (request) =>
          isTargetRead(request) && readAskedKeys(request).includes("acme/storefront-web#9")
            ? { status: 502, text: "<html>Bad Gateway</html>" }
            : undefined,
      },
    );

    const { result, reported, warnings } = await pollEntitiesFeed(stub, {
      wanted: { "pull-request": [MERGED_REF], issue: ["github:issue:acme/storefront-web#4"] },
    });

    expect(Result.isSuccess(result)).toBe(true);
    expect(reported.missing).toEqual([]);
    expect(reported.refreshed.flat().map(({ ref }) => ref)).toEqual([
      "github:issue:acme/storefront-web#4",
    ]);
    expect(warnings.at(-1)).toBe(
      "The GitHub entities feed left 1 wanted things for a later poll: GitHub returned status 502 for POST /graphql",
    );
  });

  it("reads the wanted refs at most 15 per request", async () => {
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
    ).toEqual([15, 15, 15, 5]);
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

  it("keeps a newer read of an inventory item in the details", async () => {
    const memory = makeGithubIngestMemory();
    const searches: Record<string, ReadonlyArray<unknown>> = {
      [OPENED]: searchPages([{ nodes: [pullRequestNode(12)] }]),
    };
    const later = pullRequestNode(12, { updatedAt: "2026-11-02T08:00:00Z", title: "Later" });
    const stub = stubGraphql(searches, {
      branches: {
        status: 200,
        body: { data: { viewer: VIEWER, b0: { pullRequests: { nodes: [later] } } } },
      },
    });

    await pollEntitiesFeed(stub, {
      memory,
      tracked: [{ remote: "github.com/acme/storefront-web", branch: "feature/slots" }],
    });

    expect(memory.entityDetails.get("github:pr:acme/storefront-web#12")?.node?.title).toBe("Later");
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
