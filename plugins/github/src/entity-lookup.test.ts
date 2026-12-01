/**
 * Tests how the Add button on Work finds GitHub things: recognizing pasted
 * text, searching, and reading one item, the last two against a stub of
 * GitHub's GraphQL API. Also tests the refresh of the things on a screen the
 * user looks at, and that every lookup call is interactive work under the
 * Connection's shared rate-limit governor.
 */
import { describe, expect, it } from "vitest";
import { Effect, Result } from "effect";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import {
  AuthError,
  PluginError,
  type EntityLookupContext,
  type IngestConnection,
} from "@hercule/plugin-host";
import { readJsonBody } from "./actions/testing";
import { TEST_TOKEN } from "./actions/testing";
import {
  buildGithubEntityLookup,
  recognizeGithubItems,
  resolveItem,
  searchItems,
} from "./entity-lookup";
import { readConnectionRateLimiter } from "./rate-limit";
import {
  expectValidGraphqlFragments,
  runAgainstStub,
  TEST_IDENTITY,
  stubGithub,
  type StubResponse,
} from "./testing";

const REPOSITORY = { nameWithOwner: "Acme/storefront-web", createdAt: "2024-01-05T08:00:00Z" };

const pullRequest = (number: number) => ({
  __typename: "PullRequest",
  number,
  title: `Pull request ${String(number)}`,
  url: `https://github.com/acme/storefront-web/pull/${String(number)}`,
  bodyText: "",
  isDraft: false,
  state: "OPEN",
  createdAt: "2026-10-30T08:00:00Z",
  updatedAt: "2026-11-01T10:00:00Z",
  author: { login: "marta-vos" },
  repository: REPOSITORY,
  headRefName: "feature/slots",
  headRepository: { nameWithOwner: "Acme/storefront-web" },
  reviewDecision: null,
  additions: 3,
  deletions: 1,
  changedFiles: 1,
  commits: { nodes: [] },
});

const issue = (number: number) => ({
  __typename: "Issue",
  number,
  title: `Issue ${String(number)}`,
  url: `https://github.com/acme/storefront-web/issues/${String(number)}`,
  bodyText: "",
  state: "OPEN",
  stateReason: null,
  updatedAt: "2026-11-01T10:00:00Z",
  repository: REPOSITORY,
  assignees: { totalCount: 0, nodes: [] },
  labels: { nodes: [] },
});

const answer = (data: unknown): StubResponse => ({
  status: 200,
  body: { data: { viewer: { login: "octocat" }, ...(data as object) } },
});

/** GitHub's answer to a search that found `nodes`. */
const searchAnswer = (nodes: ReadonlyArray<unknown>): StubResponse =>
  answer({
    search: {
      issueCount: nodes.length,
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes,
    },
  });

/** GitHub's answer to a read of one item by number, under the alias the read gives it. */
const itemAnswer = (item: unknown): StubResponse => answer({ t0: { issueOrPullRequest: item } });

describe("recognizing GitHub text", () => {
  it("recognizes the address of a pull request and of an issue, with the same ref the signals use", () => {
    expect(
      recognizeGithubItems(
        "see https://github.com/Acme/storefront-web/pull/87/files and https://github.com/acme/storefront-web/issues/42.",
      ),
    ).toEqual([
      {
        recognized: "ref",
        form: "url",
        ref: "github:pr:acme/storefront-web#87",
        kind: "pull-request",
      },
      {
        recognized: "ref",
        form: "url",
        ref: "github:issue:acme/storefront-web#42",
        kind: "issue",
      },
    ]);
  });

  it("recognizes owner/repo#number as scoped, with no kind, because it names an issue or a pull request", () => {
    expect(recognizeGithubItems("fixes Acme/storefront-web#87")).toEqual([
      { recognized: "scoped", form: "identifier", identifier: "acme/storefront-web#87" },
    ]);
  });

  it("recognizes nothing in a bare #87, in other text or in other addresses", () => {
    expect(recognizeGithubItems("#87")).toEqual([]);
    expect(recognizeGithubItems("no reference here, ticket SHOP-123")).toEqual([]);
    expect(recognizeGithubItems("https://example.com/acme/storefront-web/pull/87")).toEqual([]);
    expect(recognizeGithubItems("https://github.com/acme/storefront-web")).toEqual([]);
  });

  it("names an item once however often the text repeats it, and does not read an address twice", () => {
    expect(
      recognizeGithubItems(
        "https://github.com/acme/storefront-web/pull/87#issuecomment-5 acme/storefront-web#9 acme/storefront-web#9",
      ),
    ).toHaveLength(2);
  });

  it("returns at most 20 recognitions", () => {
    const text = Array.from(
      { length: 30 },
      (_, index) => `acme/storefront-web#${String(index + 1)}`,
    );

    expect(recognizeGithubItems(text.join(" "))).toHaveLength(20);
  });
});

describe("searching GitHub", () => {
  it("sends one search request and reads at most the limit", async () => {
    const stub = stubGithub(() => searchAnswer([pullRequest(1), issue(2), null, pullRequest(3)]));

    const result = await runAgainstStub(searchItems(TEST_TOKEN, { text: "slots", limit: 2 }), stub);

    expect(stub.requests).toHaveLength(1);
    expectValidGraphqlFragments(stub);
    expect(Result.getOrThrow(result).map((found) => found.ref)).toEqual([
      "github:pr:acme/storefront-web#1",
      "github:issue:acme/storefront-web#2",
    ]);
    expect(readJsonBody(stub.requests[0])).toMatchObject({
      variables: { query: "slots", first: 2 },
    });
  });

  it("narrows the search to the repository of a scope", async () => {
    const stub = stubGithub(() => searchAnswer([]));

    await runAgainstStub(
      searchItems(TEST_TOKEN, {
        text: "slots",
        scopeRef: "github:repo:Acme/storefront-web",
        limit: 20,
      }),
      stub,
    );

    expect(readJsonBody(stub.requests[0])).toMatchObject({
      variables: { query: "slots repo:acme/storefront-web" },
    });
  });

  it("drops results from other repositories when the user's own text widens the search", async () => {
    const elsewhere = {
      ...pullRequest(9),
      repository: { ...REPOSITORY, nameWithOwner: "other/tools" },
    };
    const stub = stubGithub(() => searchAnswer([pullRequest(1), elsewhere, issue(2)]));

    const result = await runAgainstStub(
      searchItems(TEST_TOKEN, {
        text: "slots repo:other/tools",
        scopeRef: "github:repo:acme/storefront-web",
        limit: 20,
      }),
      stub,
    );

    expect(Result.getOrThrow(result).map((found) => found.ref)).toEqual([
      "github:pr:acme/storefront-web#1",
      "github:issue:acme/storefront-web#2",
    ]);
  });

  it("reads the item itself when the text is a bare number and a scope is chosen", async () => {
    const stub = stubGithub(() => itemAnswer(pullRequest(87)));

    const result = await runAgainstStub(
      searchItems(TEST_TOKEN, {
        text: "#87",
        scopeRef: "github:repo:acme/storefront-web",
        limit: 20,
      }),
      stub,
    );

    expect(stub.requests).toHaveLength(1);
    expectValidGraphqlFragments(stub);
    expect(Result.getOrThrow(result).map((found) => found.ref)).toEqual([
      "github:pr:acme/storefront-web#87",
    ]);
    expect(readJsonBody(stub.requests[0])).toMatchObject({
      variables: { o0: "acme", n0: "storefront-web", i0: 87 },
    });
  });

  it("refuses a scope that is not a repository, saying why", async () => {
    const stub = stubGithub(() => searchAnswer([]));

    const result = await runAgainstStub(
      searchItems(TEST_TOKEN, { text: "slots", scopeRef: "linear:project:abc", limit: 20 }),
      stub,
    );

    expect(Result.isFailure(result) && result.failure).toBeInstanceOf(PluginError);
    expect(stub.requests).toEqual([]);
  });

  it("fails with an AuthError when GitHub rejects the token", async () => {
    const stub = stubGithub(() => ({ status: 401, body: { message: "Bad credentials" } }));

    const result = await runAgainstStub(
      searchItems(TEST_TOKEN, { text: "slots", limit: 20 }),
      stub,
    );

    expect(Result.isFailure(result) && result.failure).toBeInstanceOf(AuthError);
  });
});

describe("resolving a recognition", () => {
  it("reads an issue ref with a document that defines only the fragments it uses", async () => {
    const stub = stubGithub(() => answer({ t0: { issue: issue(42) } }));

    await runAgainstStub(
      resolveItem(TEST_TOKEN, {
        recognized: "ref",
        form: "url",
        ref: "github:issue:acme/storefront-web#42",
        kind: "issue",
      }),
      stub,
    );

    expectValidGraphqlFragments(stub);
  });

  it("reads the item a ref names", async () => {
    const stub = stubGithub(() => answer({ t0: { pullRequest: pullRequest(87) } }));

    const result = await runAgainstStub(
      resolveItem(TEST_TOKEN, {
        recognized: "ref",
        form: "url",
        ref: "github:pr:acme/storefront-web#87",
        kind: "pull-request",
      }),
      stub,
    );

    expectValidGraphqlFragments(stub);
    expect(Result.getOrThrow(result)).toMatchObject({
      found: { kind: "pull-request", ref: "github:pr:acme/storefront-web#87", concerns: [] },
    });
  });

  it("reads the item a scoped identifier names, whichever kind it is", async () => {
    const stub = stubGithub(() => itemAnswer(issue(42)));

    const result = await runAgainstStub(
      resolveItem(TEST_TOKEN, {
        recognized: "scoped",
        form: "identifier",
        identifier: "acme/storefront-web#42",
      }),
      stub,
    );

    expectValidGraphqlFragments(stub);
    expect(Result.getOrThrow(result)).toMatchObject({
      found: { kind: "issue", ref: "github:issue:acme/storefront-web#42" },
    });
  });

  it("says unknown, never not-found or inaccessible, when GitHub answers null", async () => {
    const stub = stubGithub(() => ({
      status: 200,
      body: {
        data: { viewer: { login: "octocat" }, t0: null },
        errors: [{ type: "NOT_FOUND", message: "Could not resolve to a Repository" }],
      },
    }));

    const result = await runAgainstStub(
      resolveItem(TEST_TOKEN, {
        recognized: "scoped",
        form: "identifier",
        identifier: "acme/storefront-web#42",
      }),
      stub,
    );

    expect(Result.getOrThrow(result)).toEqual({ missing: "unknown" });
  });
});

/** A Connection with an id of its own, so its rate-limit governor is its own too. */
const buildConnection = (id: string): IngestConnection => ({
  id,
  config: {},
  accountId: TEST_IDENTITY.accountId,
  displayName: TEST_IDENTITY.login,
});

const LOOKUP_CONTEXT: EntityLookupContext = {
  credentials: () => Effect.succeed({ pat: TEST_TOKEN }),
};

/** The query and variables of a GraphQL request the stub received. */
const readGraphqlBody = (
  request: HttpClientRequest.HttpClientRequest,
): { readonly query: string; readonly variables: Readonly<Record<string, string | number>> } =>
  readJsonBody(request) as never;

/**
 * Answers a batched read of items the way GitHub does: each alias `t<n>` gets
 * the pull request its number names, or null for number 404.
 */
const answerItemReads = (request: HttpClientRequest.HttpClientRequest): StubResponse => {
  const { query, variables } = readGraphqlBody(request);
  const data: Record<string, unknown> = {};
  for (const [, alias, field] of query.matchAll(/(t\d+): repository\([^)]*\) \{ (\w+)\(/g)) {
    const number = Number(variables[`i${alias!.slice(1)}`]);
    data[alias!] = { [field!]: number === 404 ? null : pullRequest(number) };
  }
  return answer(data);
};

/** Builds the ref of pull request `number` of the test repository. */
const prRef = (number: number): string => `github:pr:acme/storefront-web#${String(number)}`;

/** A 200 that says `remaining` of 5,000 GraphQL points are left in the hour. */
const withRemaining = (response: StubResponse, remaining: number): StubResponse => ({
  ...response,
  headers: {
    "x-ratelimit-limit": "5000",
    "x-ratelimit-remaining": String(remaining),
    "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 3600),
  },
});

describe("refreshing the things on a screen", () => {
  it("reads the refs ten to a request, and leaves out what GitHub cannot answer or the plugin cannot read", async () => {
    const stub = stubGithub(answerItemReads);
    const lookup = buildGithubEntityLookup(stub.layer);
    const refs = [
      ...Array.from({ length: 11 }, (_, index) => prRef(index + 1)),
      prRef(404),
      "github:pr:not a ref",
    ];

    const observations = await Effect.runPromise(
      lookup.refreshRefs!(buildConnection("refresh-batches"), LOOKUP_CONTEXT, refs),
    );

    expectValidGraphqlFragments(stub);
    expect(stub.requests).toHaveLength(2);
    expect(observations.map(({ ref }) => ref)).toEqual(
      Array.from({ length: 11 }, (_, index) => prRef(index + 1)),
    );
  });

  it("reads a batch again without check results when GitHub's gateway gives up on it", async () => {
    let calls = 0;
    const stub = stubGithub((request) => {
      calls += 1;
      return calls === 1
        ? { status: 502, text: "<html>Bad gateway</html>" }
        : answerItemReads(request);
    });
    const lookup = buildGithubEntityLookup(stub.layer);

    const observations = await Effect.runPromise(
      lookup.refreshRefs!(buildConnection("refresh-gateway"), LOOKUP_CONTEXT, [prRef(7)]),
    );

    expect(stub.requests).toHaveLength(2);
    expect(readGraphqlBody(stub.requests[1]!).query).toContain("PullRequestFieldsWithoutChecks");
    expect(observations.map(({ ref }) => ref)).toEqual([prRef(7)]);
  });

  it("reads the pull requests whose head is a branch", async () => {
    const stub = stubGithub(() => answer({ b0: { pullRequests: { nodes: [pullRequest(87)] } } }));
    const lookup = buildGithubEntityLookup(stub.layer);

    const observations = await Effect.runPromise(
      lookup.refreshBranches!(buildConnection("refresh-branches"), LOOKUP_CONTEXT, [
        { remote: "github.com/acme/storefront-web", branch: "feature/slots" },
      ]),
    );

    expectValidGraphqlFragments(stub);
    expect(readGraphqlBody(stub.requests[0]!).variables).toMatchObject({ b0: "feature/slots" });
    expect(observations.map(({ ref }) => ref)).toEqual([prRef(87)]);
  });
});

describe("the rate limit of a lookup", () => {
  it("spends the share background feeds leave free, and records what it learns for the feeds", async () => {
    const connection = buildConnection("interactive-reserve");
    const stub = stubGithub((request) => withRemaining(answerItemReads(request), 700));
    const lookup = buildGithubEntityLookup(stub.layer);
    const governor = readConnectionRateLimiter(connection.id, TEST_TOKEN);

    const first = await Effect.runPromise(
      lookup.refreshRefs!(connection, LOOKUP_CONTEXT, [prRef(1)]),
    );
    // 700 of 5,000 is below the 15% background work leaves alone.
    const second = await Effect.runPromise(
      lookup.refreshRefs!(connection, LOOKUP_CONTEXT, [prRef(2)]),
    );

    expect([...first, ...second].map(({ ref }) => ref)).toEqual([prRef(1), prRef(2)]);
    expect(stub.requests).toHaveLength(2);
    expect(governor.checkBudget("/graphql", "background", Date.now())).toBeGreaterThan(0);
  });

  it("sends one request, not two, when two calls at the same time race for the last unit", async () => {
    const connection = buildConnection("interactive-race");
    const stub = stubGithub(answerItemReads);
    const lookup = buildGithubEntityLookup(stub.layer);
    readConnectionRateLimiter(connection.id, TEST_TOKEN).recordResponse(
      "/graphql",
      {
        status: 200,
        body: null,
        rateLimitLimit: 5000,
        rateLimitRemaining: 1,
        rateLimitResetAt: Math.floor(Date.now() / 1000) + 3600,
      },
      Date.now(),
    );

    const results = await Effect.runPromise(
      Effect.all(
        [
          Effect.result(lookup.refreshRefs!(connection, LOOKUP_CONTEXT, [prRef(1)])),
          Effect.result(lookup.refreshRefs!(connection, LOOKUP_CONTEXT, [prRef(2)])),
        ],
        { concurrency: "unbounded" },
      ),
    );

    expect(stub.requests).toHaveLength(1);
    expect(results.map(Result.isSuccess).sort()).toEqual([false, true]);
  });

  it("holds the unit until the response is recorded, so no other request is admitted on the old count", async () => {
    const connection = buildConnection("interactive-hold");
    const stub = stubGithub((request) => withRemaining(answerItemReads(request), 0));
    const lookup = buildGithubEntityLookup(stub.layer);
    const governor = readConnectionRateLimiter(connection.id, TEST_TOKEN);
    governor.recordResponse(
      "/graphql",
      {
        status: 200,
        body: null,
        rateLimitLimit: 5000,
        rateLimitRemaining: 1,
        rateLimitResetAt: Math.floor(Date.now() / 1000) + 3600,
      },
      Date.now(),
    );
    const recordResponse = governor.recordResponse;
    // What a request arriving at the moment the response is recorded is told.
    const competing: Array<number | undefined> = [];
    Object.assign(governor, {
      recordResponse: (...args: Parameters<typeof recordResponse>) => {
        competing.push(governor.checkBudget("/graphql", "interactive", Date.now()));
        recordResponse(...args);
      },
    });

    await Effect.runPromise(lookup.refreshRefs!(connection, LOOKUP_CONTEXT, [prRef(1)]));

    expect(competing).toHaveLength(1);
    expect(competing[0]).toBeGreaterThan(0);
  });

  it("gives the unit back when a call fails, so the next call may still be sent", async () => {
    const connection = buildConnection("interactive-release");
    let calls = 0;
    const stub = stubGithub((request) => {
      calls += 1;
      return calls === 1
        ? { status: 401, body: { message: "Bad credentials" } }
        : answerItemReads(request);
    });
    const lookup = buildGithubEntityLookup(stub.layer);
    readConnectionRateLimiter(connection.id, TEST_TOKEN).recordResponse(
      "/graphql",
      {
        status: 200,
        body: null,
        rateLimitLimit: 5000,
        rateLimitRemaining: 1,
        rateLimitResetAt: Math.floor(Date.now() / 1000) + 3600,
      },
      Date.now(),
    );

    const failed = await Effect.runPromise(
      Effect.result(lookup.refreshRefs!(connection, LOOKUP_CONTEXT, [prRef(1)])),
    );
    const read = await Effect.runPromise(
      lookup.refreshRefs!(connection, LOOKUP_CONTEXT, [prRef(2)]),
    );

    expect(Result.isFailure(failed) && failed.failure).toBeInstanceOf(AuthError);
    expect(read.map(({ ref }) => ref)).toEqual([prRef(2)]);
  });

  it("sends nothing while the bucket is empty, and says when to try again", async () => {
    const connection = buildConnection("interactive-empty");
    const stub = stubGithub(answerItemReads);
    const lookup = buildGithubEntityLookup(stub.layer);
    readConnectionRateLimiter(connection.id, TEST_TOKEN).recordResponse(
      "/graphql",
      {
        status: 200,
        body: null,
        rateLimitLimit: 5000,
        rateLimitRemaining: 0,
        rateLimitResetAt: Math.floor(Date.now() / 1000) + 3600,
      },
      Date.now(),
    );

    const result = await Effect.runPromise(
      Effect.result(lookup.refreshRefs!(connection, LOOKUP_CONTEXT, [prRef(1)])),
    );

    expect(stub.requests).toHaveLength(0);
    expect(Result.isFailure(result) && result.failure).toBeInstanceOf(PluginError);
  });

  it("sends nothing during a wait GitHub asked for on another request of the Connection", async () => {
    const connection = buildConnection("interactive-secondary");
    const stub = stubGithub(answerItemReads);
    const lookup = buildGithubEntityLookup(stub.layer);
    readConnectionRateLimiter(connection.id, TEST_TOKEN).recordResponse(
      "/repos/acme/storefront-web/pulls",
      { status: 403, body: null, retryAfterSeconds: 60 },
      Date.now(),
    );

    const result = await Effect.runPromise(
      Effect.result(
        lookup.refreshBranches!(connection, LOOKUP_CONTEXT, [
          { remote: "github.com/acme/storefront-web", branch: "feature/slots" },
        ]),
      ),
    );

    expect(stub.requests).toHaveLength(0);
    expect(Result.isFailure(result) && result.failure.message).toContain("Try again in 60 seconds");
  });
});
