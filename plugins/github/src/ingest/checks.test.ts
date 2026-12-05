/**
 * Tests the checks feed against a stub GitHub that serves one repository's
 * open pull requests over REST, the rollups of their head commits over
 * GraphQL, and the check runs of a commit over REST. The feed compares
 * GitHub's times with the clock, so the stub's times are set relative to now.
 */
import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import { readJsonBody } from "../actions/testing";
import {
  buildIngestHarness,
  readStubRequestTarget,
  stubGithub,
  type IngestHarness,
  type StubResponse,
  TEST_IDENTITY,
  answerUserRequests,
  isUserRequest,
} from "../testing";
import { pollChecks, rollUpVerdict } from "./checks";

const REPO = "octocat/hello-world";
const OTHER_REPO = "other/repo";
const DAY_MS = 24 * 60 * 60 * 1000;

/** Returns the ISO 8601 time `offsetMs` from now. */
const fromNow = (offsetMs: number): string => new Date(Date.now() + offsetMs).toISOString();

/** How many check runs, or commit statuses, are in each state, such as `{ SUCCESS: 3 }`. */
type Counts = Readonly<Record<string, number>>;

/** A commit's `statusCheckRollup`, as GitHub's GraphQL API returns it. */
type Rollup = NonNullable<Parameters<typeof rollUpVerdict>[0]>;

/** The check run states that are not finished, and the failed ones, as GitHub names them. */
const ACTIVE = new Set(["QUEUED", "IN_PROGRESS", "WAITING", "PENDING", "EXPECTED"]);
const FAILED = new Set(["FAILURE", "TIMED_OUT", "CANCELLED", "ERROR"]);

/** Builds a rollup with these check runs and commit statuses, its state worked out as GitHub does. */
const buildRollup = (runs: Counts, statuses: Counts = {}) => {
  const states = [...Object.keys(runs), ...Object.keys(statuses)];
  const toList = (counts: Counts) =>
    Object.entries(counts).map(([state, count]) => ({ state, count }));
  const sum = (counts: Counts) => Object.values(counts).reduce((total, count) => total + count, 0);
  return {
    state: states.some((state) => ACTIVE.has(state))
      ? "PENDING"
      : states.some((state) => FAILED.has(state))
        ? "FAILURE"
        : "SUCCESS",
    contexts: {
      checkRunCount: sum(runs),
      checkRunCountsByState: toList(runs),
      statusContextCount: sum(statuses),
      statusContextCountsByState: toList(statuses),
    },
  };
};

/** One open pull request in the stub repository. */
interface StubPull {
  number: number;
  title: string;
  sha: string;
  updatedAt: string;
  /** The login of the pull request's author; "mona" when absent. */
  author?: string;
  /** The state GitHub's GraphQL API gives it; "OPEN" when absent. */
  state?: string;
}

/** Builds a check run named `name` in the shape `GET .../check-runs` lists it. */
const buildCheckRun = (name: string, conclusion: string | null, id = 1) => ({
  id,
  name,
  status: conclusion === null ? "in_progress" : "completed",
  conclusion,
  html_url: null,
  app: { name: "GitHub Actions", slug: "github-actions" },
  output: { title: null, summary: null, text: null, annotations_count: 0 },
});

/** The stub repository: its open pull requests and the checks on each commit. */
interface StubRepository {
  /** The open pull requests, most recently updated first, as GitHub sorts them. */
  pulls: Array<StubPull>;
  /** How many pull requests one page of the listing holds; GitHub's is 100. */
  pullsPerPage: number;
  /** The ETag of the pull request listing; a test changes it whenever it changes the pull requests. */
  pullsEtag: string;
  /** The rollup of each commit; a commit not here has none. */
  rollups: Record<string, Rollup | null>;
  /** The latest check runs of each commit, as `GET .../check-runs?filter=latest` lists them. */
  checkRuns: Record<string, Array<ReturnType<typeof buildCheckRun>>>;
  /** When set, the check-runs request fails with this status. */
  checkRunsFailure?: number;
  /** When set, every GraphQL request fails with this status. */
  graphqlFailure?: number;
}

interface GraphqlBody {
  readonly query: string;
  readonly variables: Record<string, string | number | null>;
}

/** Returns the GraphQL query and variables a request carried. */
const readGraphqlBody = (request: HttpClientRequest.HttpClientRequest): GraphqlBody =>
  readJsonBody(request) as GraphqlBody;

/** Returns how many aliased commits or pull requests a GraphQL request asked about. */
const countAliases = (request: HttpClientRequest.HttpClientRequest): number =>
  Object.keys(readGraphqlBody(request).variables).filter((name) => /^(s|i)\d+$/.test(name)).length;

/**
 * Answers a GraphQL request the way GitHub would for `repository`, named
 * `repo`: the rollups of commits by SHA, or pull requests by number with
 * their head commit's rollup.
 */
const answerGraphql = (
  repository: StubRepository,
  repo: string,
  { variables }: GraphqlBody,
): StubResponse => {
  if (variables["owner"] !== undefined) {
    const commits = Object.entries(variables)
      .filter(([name]) => /^s\d+$/.test(name))
      .map(([name, sha]): [string, object] => [
        `c${name.slice(1)}`,
        { statusCheckRollup: repository.rollups[String(sha)] ?? null },
      ]);
    return { status: 200, body: { data: { repository: Object.fromEntries(commits) } } };
  }
  const pulls = Object.entries(variables)
    .filter(([name]) => /^i\d+$/.test(name))
    .map(([name, number]): [string, object | null] => {
      const index = name.slice(1);
      const named = `${String(variables[`o${index}`])}/${String(variables[`n${index}`])}`;
      const pull = repository.pulls.find((candidate) => candidate.number === number);
      if (named !== repo || pull === undefined) return [`p${index}`, null];
      return [
        `p${index}`,
        {
          pullRequest: {
            state: pull.state ?? "OPEN",
            title: pull.title,
            updatedAt: pull.updatedAt,
            headRefOid: pull.sha,
            commits: {
              nodes: [
                {
                  commit: {
                    oid: pull.sha,
                    statusCheckRollup: repository.rollups[pull.sha] ?? null,
                  },
                },
              ],
            },
          },
        },
      ];
    });
  return { status: 200, body: { data: Object.fromEntries(pulls) } };
};

/** Answers a request the way GitHub would for `repository`, named `repo`. */
const answerFrom =
  (repository: StubRepository, repo: string = REPO) =>
  (request: HttpClientRequest.HttpClientRequest): StubResponse => {
    const { path, query } = readStubRequestTarget(request);
    if (path === "/graphql") {
      return repository.graphqlFailure === undefined
        ? answerGraphql(repository, repo, readGraphqlBody(request))
        : { status: repository.graphqlFailure, text: "Bad Gateway" };
    }
    if (path === `/repos/${repo}/pulls`) {
      if (request.headers["if-none-match"] === repository.pullsEtag) return { status: 304 };
      const page = Number(query["page"] ?? "1");
      const size = repository.pullsPerPage;
      const next = `https://api.github.com${path}?page=${String(page + 1)}`;
      return {
        status: 200,
        headers: {
          etag: repository.pullsEtag,
          ...(repository.pulls.length > page * size ? { link: `<${next}>; rel="next"` } : {}),
        },
        body: repository.pulls.slice((page - 1) * size, page * size).map((pull) => ({
          number: pull.number,
          title: pull.title,
          state: "open",
          user: { login: pull.author ?? "mona" },
          head: { sha: pull.sha },
          updated_at: pull.updatedAt,
        })),
      };
    }
    const runs = /\/commits\/([^/]+)\/check-runs$/.exec(path);
    if (runs) {
      if (repository.checkRunsFailure !== undefined) {
        return { status: repository.checkRunsFailure, body: { message: "Server Error" } };
      }
      const listed = repository.checkRuns[runs[1]!] ?? [];
      return { status: 200, body: { total_count: listed.length, check_runs: listed } };
    }
    return { status: 404, body: { message: "Not Found" } };
  };

/** Returns a repository with one pull request, updated an hour ago, whose checks are still running. */
const buildRepository = (): StubRepository => ({
  pulls: [{ number: 7, title: "Add a feature", sha: "sha-a", updatedAt: fromNow(-3_600_000) }],
  pullsPerPage: 100,
  pullsEtag: '"p1"',
  rollups: { "sha-a": buildRollup({ IN_PROGRESS: 1 }) },
  checkRuns: {},
});

/** Polls the feed once, with `repo` on the watch list, and returns the requests sent about repositories. */
const poll = async (
  harness: IngestHarness,
  repository: StubRepository,
  windowDays = 7,
  repo = REPO,
) => {
  const stub = stubGithub(answerUserRequests(answerFrom(repository, repo)));
  await Effect.runPromise(
    pollChecks("token", harness.context, [repo], windowDays, TEST_IDENTITY).pipe(
      Effect.provide(stub.layer),
    ),
  );
  return stub.requests.filter((request) => !isUserRequest(request));
};

/** Polls the feed once and returns the paths of the requests sent about repositories. */
const pollPaths = async (
  harness: IngestHarness,
  repository: StubRepository,
  windowDays = 7,
  repo = REPO,
) =>
  (await poll(harness, repository, windowDays, repo)).map(
    (request) => readStubRequestTarget(request).path,
  );

/** Returns a harness whose feed has baselined the repository. */
const baseline = async (repository: StubRepository, repo = REPO): Promise<IngestHarness> => {
  const harness = buildIngestHarness();
  await poll(harness, repository, 7, repo);
  return harness;
};

/** Returns the conclusion of each recorded event, in order. */
const listConclusions = (harness: IngestHarness) =>
  harness.events.map((event) => (event.payload as { conclusion: string }).conclusion);

/**
 * Polls the user's own open pull requests outside an empty watch list: the
 * search finds every pull request of `repository`, which is `other/repo`.
 * Returns the requests sent, the search's aside.
 */
const pollOwn = async (harness: IngestHarness, repository: StubRepository, windowDays = 7) => {
  const stub = stubGithub((request) => {
    if (readStubRequestTarget(request).path !== "/search/issues") {
      return answerFrom(repository, OTHER_REPO)(request);
    }
    const items = repository.pulls.map((pull) => ({
      number: pull.number,
      title: pull.title,
      repository_url: `https://api.github.com/repos/${OTHER_REPO}`,
      updated_at: pull.updatedAt,
    }));
    return { status: 200, body: { total_count: items.length, items } };
  });
  await Effect.runPromise(
    pollChecks("token", harness.context, [], windowDays, TEST_IDENTITY).pipe(
      Effect.provide(stub.layer),
    ),
  );
  return stub.requests.filter((request) => !isUserRequest(request));
};

describe("the checks feed", () => {
  it("records the verdicts it finds on a repository's first poll, and emits nothing", async () => {
    const repository = buildRepository();
    repository.rollups["sha-a"] = buildRollup({ FAILURE: 1 });
    const harness = buildIngestHarness();

    const paths = await pollPaths(harness, repository);

    // A failure that is not emitted needs no check-run names.
    expect(paths).toEqual([`/repos/${REPO}/pulls`, "/graphql"]);
    expect(harness.events).toEqual([]);
    expect(harness.state.get(`checks/${REPO}`)).toMatchObject({
      heads: { "sha-a": { verdict: expect.stringMatching(/^rollup:[0-9a-f]{8}$/) as unknown } },
    });

    await poll(harness, repository);

    expect(harness.events).toEqual([]);
  });

  it("emits one rolled-up event when every check on the head commit has finished", async () => {
    const repository = buildRepository();
    const harness = await baseline(repository);
    repository.rollups["sha-a"] = buildRollup(
      { SUCCESS: 3, NEUTRAL: 1, SKIPPED: 2 },
      { SUCCESS: 1 },
    );

    const paths = await pollPaths(harness, repository);

    expect(harness.events).toHaveLength(1);
    const event = harness.events[0]!;
    expect(event.kind).toBe("github.pr.checks-completed");
    expect(event.dedupKey).toMatch(
      /^pr\.checks-completed:octocat\/hello-world#7:sha-a:[0-9a-f]{8}:1$/,
    );
    expect(Date.parse(event.occurredAt)).toBeGreaterThan(Date.now() - 60_000);
    expect(event.refs).toEqual([`github:pr:${REPO}#7`, `github:repo:${REPO}`]);
    expect(event.payload).toEqual({
      subject: {
        repo: REPO,
        number: 7,
        title: "Add a feature",
        author: "mona",
        state: "open",
        url: `https://github.com/${REPO}/pull/7`,
      },
      conclusion: "success",
      suites: [],
      headSha: "sha-a",
      failedChecks: [],
      onYourPullRequest: false,
    });
    // A passing verdict needs no check-run names, so none are requested.
    expect(paths).toEqual([`/repos/${REPO}/pulls`, "/graphql"]);
  });

  it.each([
    { what: "a queued check run", runs: { QUEUED: 1 }, statuses: {} },
    { what: "a check run in progress", runs: { IN_PROGRESS: 1 }, statuses: {} },
    { what: "a waiting check run", runs: { WAITING: 1 }, statuses: {} },
    { what: "a pending check run", runs: { PENDING: 1 }, statuses: {} },
    { what: "a pending commit status", runs: {}, statuses: { PENDING: 1 } },
    { what: "an expected commit status", runs: {}, statuses: { EXPECTED: 1 } },
  ])("waits while $what has not finished", async ({ runs, statuses }) => {
    const repository = buildRepository();
    const harness = await baseline(repository);
    repository.rollups["sha-a"] = buildRollup({ SUCCESS: 5, FAILURE: 1, ...runs }, statuses);
    repository.checkRuns["sha-a"] = [buildCheckRun("test", "failure")];

    const paths = await pollPaths(harness, repository);

    expect(harness.events).toEqual([]);
    expect(paths.some((path) => path.endsWith("/check-runs"))).toBe(false);
  });

  it("emits nothing for a commit with no checks", async () => {
    const repository = buildRepository();
    repository.rollups = {};
    const harness = await baseline(repository);
    repository.rollups["sha-a"] = buildRollup({});

    await poll(harness, repository);

    expect(harness.events).toEqual([]);
  });

  it("reports a commit with hundreds of check runs from every one of them", async () => {
    const repository = buildRepository();
    const harness = await baseline(repository);
    repository.rollups["sha-a"] = buildRollup({ SUCCESS: 450 });
    await poll(harness, repository);
    // One of 451 runs fails, far past the 300 suites the REST listing read.
    repository.rollups["sha-a"] = buildRollup({ SUCCESS: 450, FAILURE: 1 });
    repository.checkRuns["sha-a"] = [buildCheckRun("slow-test", "failure")];

    await poll(harness, repository);

    expect(listConclusions(harness)).toEqual(["success", "failure"]);
    expect(harness.events[1]!.payload).toMatchObject({ failedChecks: ["slow-test"] });
  });

  it("emits one event, within the host's size limits, when a commit has many check states", async () => {
    const repository = buildRepository();
    const harness = await baseline(repository);
    repository.rollups["sha-a"] = buildRollup(
      { SUCCESS: 900, NEUTRAL: 40, SKIPPED: 300 },
      { SUCCESS: 60 },
    );

    // The harness fails an emit over the host's limit, as the host does.
    await poll(harness, repository);

    expect(harness.events).toHaveLength(1);
  });

  it("names the failed check runs, sorted and without duplicates, only on a failure it emits", async () => {
    const repository = buildRepository();
    const harness = await baseline(repository);
    repository.rollups["sha-a"] = buildRollup({ FAILURE: 2, SUCCESS: 1, TIMED_OUT: 1 });
    repository.checkRuns["sha-a"] = [
      buildCheckRun("test", "failure", 1),
      buildCheckRun("build", "success", 2),
      buildCheckRun("lint", "timed_out", 3),
      buildCheckRun("deploy", null, 4),
      buildCheckRun("test", "failure", 5),
      buildCheckRun("docs", "skipped", 6),
      buildCheckRun("e2e", "neutral", 7),
    ];

    const requests = await poll(harness, repository);

    expect(harness.events).toHaveLength(1);
    expect(harness.events[0]!.payload).toMatchObject({
      conclusion: "failure",
      headSha: "sha-a",
      failedChecks: ["lint", "test"],
    });
    const runRequests = requests
      .map(readStubRequestTarget)
      .filter((target) => target.path.endsWith("/check-runs"));
    expect(runRequests).toEqual([
      {
        path: `/repos/${REPO}/commits/sha-a/check-runs`,
        query: { filter: "latest", per_page: "100" },
      },
    ]);

    // The same failure again emits nothing, and reads no names.
    const quiet = await pollPaths(harness, repository);

    expect(quiet).toEqual([`/repos/${REPO}/pulls`, "/graphql"]);
    expect(harness.events).toHaveLength(1);
  });

  it("is failure when a commit status errs", async () => {
    const repository = buildRepository();
    const harness = await baseline(repository);
    repository.rollups["sha-a"] = buildRollup({ SUCCESS: 2 }, { ERROR: 1 });

    await poll(harness, repository);

    expect(listConclusions(harness)).toEqual(["failure"]);
    expect(harness.events[0]!.payload).toMatchObject({ failedChecks: [] });
  });

  it("asks for at most ten commits in one request, and the listing's 304 keeps a quiet repository cheap", async () => {
    const repository = buildRepository();
    repository.pulls = Array.from({ length: 25 }, (_, index) => ({
      number: index + 1,
      title: `Pull ${String(index + 1)}`,
      sha: `sha-${String(index + 1)}`,
      updatedAt: fromNow(-3_600_000),
    }));
    // Two pull requests on one commit ask for it once.
    repository.pulls.push({ ...repository.pulls[0]!, number: 26 });
    const harness = await baseline(repository);

    const requests = await poll(harness, repository);

    expect(requests.map((request) => request.headers["if-none-match"])[0]).toBe('"p1"');
    const graphql = requests.filter(
      (request) => readStubRequestTarget(request).path === "/graphql",
    );
    expect(graphql.map(countAliases)).toEqual([10, 10, 5]);
  });

  it("sets onYourPullRequest when the user wrote the pull request", async () => {
    const repository = buildRepository();
    repository.pulls[0] = { ...repository.pulls[0]!, author: TEST_IDENTITY.login };
    const harness = await baseline(repository);
    repository.rollups["sha-a"] = buildRollup({ SUCCESS: 1 });

    await poll(harness, repository);

    expect(harness.events[0]!.payload).toMatchObject({ onYourPullRequest: true });
  });

  it("knows a pull request is the user's from state stored before onYourPullRequest, on a 304 listing", async () => {
    const repository = buildRepository();
    repository.pulls[0] = { ...repository.pulls[0]!, author: TEST_IDENTITY.login };
    const harness = await baseline(repository);
    // The state an older version stored: the same snapshot, without the field.
    const stored = harness.state.get(`checks/${REPO}`) as {
      pullRequests: Array<Record<string, unknown>>;
    };
    for (const snapshot of stored.pullRequests) delete snapshot["onYourPullRequest"];
    repository.rollups["sha-a"] = buildRollup({ FAILURE: 1 });
    repository.checkRuns["sha-a"] = [buildCheckRun("test", "failure")];

    // The pull request listing is unchanged, so GitHub answers 304.
    await poll(harness, repository);

    expect(harness.events).toHaveLength(1);
    expect(harness.events[0]!.payload).toMatchObject({ onYourPullRequest: true });
  });

  it("emits nothing when the check runs cannot be read, and tries again at the next poll", async () => {
    const repository = buildRepository();
    const harness = await baseline(repository);
    repository.rollups["sha-a"] = buildRollup({ FAILURE: 1 });
    repository.checkRuns["sha-a"] = [buildCheckRun("test", "failure")];
    repository.checkRunsFailure = 500;

    await poll(harness, repository).catch(() => undefined);

    expect(harness.events).toEqual([]);

    delete repository.checkRunsFailure;
    await poll(harness, repository);

    expect(harness.events).toHaveLength(1);
    expect(harness.events[0]!.payload).toMatchObject({ failedChecks: ["test"] });
  });

  it("emits once per verdict and head commit", async () => {
    const repository = buildRepository();
    const harness = await baseline(repository);
    repository.rollups["sha-a"] = buildRollup({ FAILURE: 1 });
    await poll(harness, repository);
    await poll(harness, repository);
    expect(harness.events).toHaveLength(1);

    repository.pulls[0] = { ...repository.pulls[0]!, sha: "sha-b", updatedAt: fromNow(0) };
    repository.rollups["sha-b"] = buildRollup({ SUCCESS: 1 });
    repository.pullsEtag = '"p2"';
    await poll(harness, repository);

    expect(harness.events.map((event) => event.dedupKey.split(":")[2])).toEqual(["sha-a", "sha-b"]);
    expect(Object.keys((harness.state.get(`checks/${REPO}`) as { heads: object }).heads)).toEqual([
      "sha-b",
    ]);
  });

  it("emits again when a check run again turns a failure into a success", async () => {
    const repository = buildRepository();
    const harness = await baseline(repository);
    repository.rollups["sha-a"] = buildRollup({ FAILURE: 1, SUCCESS: 2 });
    await poll(harness, repository);
    repository.rollups["sha-a"] = buildRollup({ IN_PROGRESS: 1, SUCCESS: 2 });
    await poll(harness, repository);
    repository.rollups["sha-a"] = buildRollup({ SUCCESS: 3 });

    await poll(harness, repository);

    expect(listConclusions(harness)).toEqual(["failure", "success"]);
    const [first, second] = harness.events;
    expect(second!.dedupKey).not.toBe(first!.dedupKey);
  });

  it("emits again when a check run again fails a different number of checks", async () => {
    const repository = buildRepository();
    const harness = await baseline(repository);
    repository.rollups["sha-a"] = buildRollup({ FAILURE: 2, SUCCESS: 1 });
    await poll(harness, repository);
    repository.rollups["sha-a"] = buildRollup({ FAILURE: 1, SUCCESS: 2 });

    await poll(harness, repository);

    expect(listConclusions(harness)).toEqual(["failure", "failure"]);
  });

  it("emits nothing more when a check run again fails again", async () => {
    const repository = buildRepository();
    const harness = await baseline(repository);
    repository.rollups["sha-a"] = buildRollup({ FAILURE: 1 });
    await poll(harness, repository);
    repository.rollups["sha-a"] = buildRollup({ IN_PROGRESS: 1 });
    await poll(harness, repository);
    repository.rollups["sha-a"] = buildRollup({ FAILURE: 1 });

    await poll(harness, repository);

    expect(listConclusions(harness)).toEqual(["failure"]);
  });

  it("gives a verdict that comes back on the same commit a dedup key the log has not seen, or the event log drops it", async () => {
    // The log drops an event whose dedup key it already holds, so a verdict
    // that returns (pass, fail, pass) with the same key would leave the
    // failure's signal open after the checks pass.
    const repository = buildRepository();
    const harness = await baseline(repository);
    // A re-run passes through a running state, and a poll can see a verdict twice.
    for (const counts of [
      { SUCCESS: 2 },
      { SUCCESS: 2 },
      { FAILURE: 1, SUCCESS: 1 },
      { IN_PROGRESS: 1, SUCCESS: 1 },
      { SUCCESS: 2 },
    ]) {
      repository.rollups["sha-a"] = buildRollup(counts);
      await poll(harness, repository);
    }

    expect(listConclusions(harness)).toEqual(["success", "failure", "success"]);
    const keys = harness.events.map((event) => event.dedupKey);
    expect(new Set(keys).size).toBe(keys.length);
  });

  /** Stores state an older version wrote for the stub repository: `heads` hold digests of check suites. */
  const storeOlderState = (
    harness: IngestHarness,
    heads: Record<string, { etag?: string; verdict?: string }>,
  ) =>
    harness.state.set(`checks/${REPO}`, {
      watchedSince: fromNow(-DAY_MS),
      etag: '"p1"',
      pullRequests: [
        {
          number: 7,
          title: "Add a feature",
          author: TEST_IDENTITY.login,
          onYourPullRequest: true,
          headSha: "sha-a",
          updatedAt: fromNow(-3_600_000),
        },
      ],
      heads,
    });

  /** An open `github/checks-failed` signal on pull request 7 of `repo`. */
  const checksFailedSignal = (repo = REPO) => ({
    kind: "github/checks-failed",
    threadRef: `github:pr:${repo}#7`,
    event: { dedupKey: "checks-failed-7", occurredAt: fromNow(-DAY_MS) },
    raisedAt: fromNow(-DAY_MS),
  });

  it("moves a head an older version stored to a rollup verdict without an event, then emits as usual", async () => {
    const repository = buildRepository();
    repository.rollups["sha-a"] = buildRollup({ FAILURE: 1 });
    const harness = buildIngestHarness();
    storeOlderState(harness, { "sha-a": { etag: '"s1"', verdict: "0a1b2c3d" } });

    await poll(harness, repository);

    expect(harness.events).toEqual([]);
    expect(harness.state.get(`checks/${REPO}`)).toMatchObject({
      heads: { "sha-a": { verdict: expect.stringMatching(/^rollup:/) as unknown } },
    });

    repository.rollups["sha-a"] = buildRollup({ SUCCESS: 1 });
    await poll(harness, repository);

    expect(listConclusions(harness)).toEqual(["success"]);
  });

  it("emits a passing verdict on a head an older version stored, to end its open checks-failed signal", async () => {
    const repository = buildRepository();
    repository.rollups["sha-a"] = buildRollup({ SUCCESS: 1 });
    const harness = buildIngestHarness();
    harness.openSignals.push(checksFailedSignal());
    storeOlderState(harness, { "sha-a": { verdict: "0a1b2c3d" } });

    await poll(harness, repository);

    expect(listConclusions(harness)).toEqual(["success"]);
  });

  it("emits no failure on a head an older version stored, even with an open checks-failed signal", async () => {
    const repository = buildRepository();
    repository.rollups["sha-a"] = buildRollup({ FAILURE: 1 });
    const harness = buildIngestHarness();
    harness.openSignals.push(checksFailedSignal());
    storeOlderState(harness, { "sha-a": { verdict: "0a1b2c3d" } });

    await poll(harness, repository);

    expect(harness.events).toEqual([]);
  });

  it("emits the verdict of a head an older version stored that is seen running again", async () => {
    const repository = buildRepository();
    repository.rollups["sha-a"] = buildRollup({ IN_PROGRESS: 1 });
    repository.checkRuns["sha-a"] = [buildCheckRun("test", "failure")];
    const harness = buildIngestHarness();
    storeOlderState(harness, { "sha-a": { verdict: "0a1b2c3d" } });
    await poll(harness, repository);
    repository.rollups["sha-a"] = buildRollup({ FAILURE: 1 });

    await poll(harness, repository);

    expect(listConclusions(harness)).toEqual(["failure"]);
  });

  it("keeps the digest an older version stored while a rollup does not account for every check", async () => {
    const repository = buildRepository();
    const incomplete = buildRollup({ IN_PROGRESS: 1 });
    repository.rollups["sha-a"] = {
      ...incomplete,
      contexts: { ...incomplete.contexts, checkRunCountsByState: null },
    };
    const harness = buildIngestHarness();
    storeOlderState(harness, { "sha-a": { verdict: "0a1b2c3d" } });

    await poll(harness, repository);

    expect(harness.state.get(`checks/${REPO}`)).toMatchObject({
      heads: { "sha-a": { verdict: "0a1b2c3d" } },
    });
  });

  it("emits the first verdict of a head an older version stored while its checks ran", async () => {
    const repository = buildRepository();
    repository.rollups["sha-a"] = buildRollup({ FAILURE: 1 });
    repository.checkRuns["sha-a"] = [buildCheckRun("test", "failure")];
    const harness = buildIngestHarness();
    storeOlderState(harness, { "sha-a": { etag: '"s1"' } });

    await poll(harness, repository);

    expect(listConclusions(harness)).toEqual(["failure"]);
  });

  it("asks nothing about a pull request not updated within the window", async () => {
    const repository = buildRepository();
    repository.pulls[0] = { ...repository.pulls[0]!, updatedAt: fromNow(-3 * DAY_MS) };
    const harness = await baseline(repository);

    const paths = await pollPaths(harness, repository, 2);

    expect(paths).toEqual([`/repos/${REPO}/pulls`]);
    expect(harness.state.get(`checks/${REPO}`)).toMatchObject({ pullRequests: [] });
  });

  it("sends no old event again when a pull request leaves the window and a comment brings it back", async () => {
    const repository = buildRepository();
    const harness = await baseline(repository);
    for (const counts of [{ SUCCESS: 2 }, { FAILURE: 1, SUCCESS: 1 }]) {
      repository.rollups["sha-a"] = buildRollup(counts);
      await poll(harness, repository);
    }
    // The pull request is an hour old: outside a window of a quarter of an hour.
    await poll(harness, repository, 0.01);
    expect(harness.state.get(`checks/${REPO}`)).toMatchObject({
      pullRequests: [],
      heads: { "sha-a": { eventCount: 2 } },
    });

    // A comment updates the pull request and so the listing, and brings it
    // back, with the checks as they were.
    repository.pulls[0] = { ...repository.pulls[0]!, updatedAt: fromNow(0) };
    repository.pullsEtag = '"p2"';
    await poll(harness, repository);
    expect(harness.state.get(`checks/${REPO}`)).toMatchObject({
      pullRequests: [{ number: 7 }],
      heads: { "sha-a": { eventCount: 2 } },
    });

    expect(listConclusions(harness)).toEqual(["success", "failure"]);
  });

  it("drops the state of a head that is no longer the head of an open pull request", async () => {
    const repository = buildRepository();
    const harness = await baseline(repository);
    repository.rollups["sha-a"] = buildRollup({ SUCCESS: 2 });
    await poll(harness, repository);
    repository.pulls = [];
    repository.pullsEtag = '"p2"';

    await poll(harness, repository);

    expect(harness.state.get(`checks/${REPO}`)).toMatchObject({ heads: {} });
  });

  it("keeps following a pull request that left the window while it has an open checks-failed signal, so a re-run that passes ends it", async () => {
    const repository = buildRepository();
    const harness = await baseline(repository);
    repository.rollups["sha-a"] = buildRollup({ FAILURE: 1, SUCCESS: 1 });
    await poll(harness, repository);
    harness.openSignals.push(checksFailedSignal());
    // Re-running checks does not update the pull request, which is an hour old
    // and so outside a window of a quarter of an hour: the listing answers 304.
    repository.rollups["sha-a"] = buildRollup({ SUCCESS: 2 });

    await poll(harness, repository, 0.01);

    expect(listConclusions(harness)).toEqual(["failure", "success"]);
  });

  it("reads every page of open pull requests", async () => {
    const repository = buildRepository();
    repository.pulls.push({
      number: 8,
      title: "Fix a bug",
      sha: "sha-c",
      updatedAt: fromNow(-7_200_000),
    });
    repository.pullsPerPage = 1;
    const harness = await baseline(repository);
    repository.rollups["sha-c"] = buildRollup({ SUCCESS: 1 });

    await poll(harness, repository);

    expect(listConclusions(harness)).toEqual(["success"]);
  });

  it("keeps the dedup key within the host's limit, for the longest names GitHub allows", async () => {
    // GitHub allows 39 characters for an owner and 100 for a repository.
    const repo = `${"o".repeat(39)}/${"r".repeat(100)}`;
    const sha = "a".repeat(40);
    const repository = buildRepository();
    repository.pulls[0] = { ...repository.pulls[0]!, number: 9_999_999_999, sha };
    const harness = await baseline(repository, repo);
    // A head that already has 999,998 events: the next is the six-digit 999,999.
    harness.state.set(`checks/${repo}`, {
      ...(harness.state.get(`checks/${repo}`) as object),
      heads: { [sha]: { verdict: "rollup:00000000", eventCount: 999_998 } },
    });
    repository.rollups[sha] = buildRollup({ SUCCESS: 1 });

    // The harness refuses a key longer than 200 characters, as the host does.
    await poll(harness, repository, 7, repo);

    expect(harness.events).toHaveLength(1);
    expect(harness.events[0]!.dedupKey).toHaveLength(195);
  });
});

describe("the checks feed, for the user's own pull requests outside the watch list", () => {
  it("reads them, their head commits and rollups in batches of ten, and emits with onYourPullRequest", async () => {
    const repository = buildRepository();
    repository.pulls = Array.from({ length: 12 }, (_, index) => ({
      number: index + 1,
      title: `Pull ${String(index + 1)}`,
      sha: `sha-${String(index + 1)}`,
      updatedAt: fromNow(-3_600_000),
    }));
    const harness = buildIngestHarness();
    await pollOwn(harness, repository);
    expect(harness.events).toEqual([]);
    repository.rollups["sha-1"] = buildRollup({ SUCCESS: 1 });

    const requests = await pollOwn(harness, repository);

    expect(requests.map((request) => readStubRequestTarget(request).path)).toEqual([
      "/graphql",
      "/graphql",
    ]);
    expect(requests.map(countAliases)).toEqual([10, 2]);
    expect(harness.events).toHaveLength(1);
    expect(harness.events[0]!.payload).toMatchObject({
      subject: { repo: OTHER_REPO, number: 1, author: TEST_IDENTITY.login },
      onYourPullRequest: true,
    });
  });

  it("checks at most 20 a poll", async () => {
    const repository = buildRepository();
    repository.pulls = Array.from({ length: 25 }, (_, index) => ({
      number: index + 1,
      title: `Pull ${String(index + 1)}`,
      sha: `sha-${String(index + 1)}`,
      updatedAt: fromNow(-3_600_000),
    }));
    const harness = buildIngestHarness();

    const requests = await pollOwn(harness, repository);

    expect(requests.map(countAliases)).toEqual([10, 10]);
  });

  it("checks a pull request with an open checks-failed signal first, even one outside the window", async () => {
    const repository = buildRepository();
    repository.pulls = Array.from({ length: 25 }, (_, index) => ({
      number: index + 1,
      title: `Pull ${String(index + 1)}`,
      sha: `sha-${String(index + 1)}`,
      updatedAt: fromNow(index === 24 ? -10 * DAY_MS : -3_600_000),
    }));
    repository.rollups["sha-25"] = buildRollup({ SUCCESS: 1 });
    const harness = buildIngestHarness();
    await pollOwn(harness, repository);
    harness.openSignals.push({
      kind: "github/checks-failed",
      threadRef: `github:pr:${OTHER_REPO}#25`,
      event: { dedupKey: "checks-failed-25", occurredAt: fromNow(-DAY_MS) },
      raisedAt: fromNow(-DAY_MS),
    });

    await pollOwn(harness, repository);

    expect(listConclusions(harness)).toEqual(["success"]);
    expect(harness.events[0]!.payload).toMatchObject({ subject: { number: 25 } });
  });

  it("keeps the state of a pull request that left the window", async () => {
    const repository = buildRepository();
    repository.rollups["sha-a"] = buildRollup({ SUCCESS: 1 });
    const harness = buildIngestHarness();
    await pollOwn(harness, repository);

    // The pull request is an hour old: outside a window of a quarter of an hour.
    await pollOwn(harness, repository, 0.01);

    expect(harness.state.get("checks-own")).toMatchObject({
      heads: { [`${OTHER_REPO}@sha-a`]: { verdict: expect.stringMatching(/^rollup:/) as unknown } },
    });
  });

  it("records the verdicts of its first poll without an event", async () => {
    const repository = buildRepository();
    repository.rollups["sha-a"] = buildRollup({ FAILURE: 1 });
    const harness = buildIngestHarness();

    const requests = await pollOwn(harness, repository);

    expect(requests.map((request) => readStubRequestTarget(request).path)).toEqual(["/graphql"]);
    expect(harness.events).toEqual([]);

    await pollOwn(harness, repository);

    expect(harness.events).toEqual([]);
  });

  it("stores nothing when its first poll cannot read them, and records them at the next", async () => {
    const repository = buildRepository();
    repository.rollups["sha-a"] = buildRollup({ FAILURE: 1 });
    repository.graphqlFailure = 502;
    const harness = buildIngestHarness();

    await pollOwn(harness, repository);

    expect(harness.state.has("checks-own")).toBe(false);

    delete repository.graphqlFailure;
    await pollOwn(harness, repository);
    await pollOwn(harness, repository);

    expect(harness.events).toEqual([]);
  });

  it("keeps a head an older version stored through a failed read, and moves it without an event later", async () => {
    const repository = buildRepository();
    repository.rollups["sha-a"] = buildRollup({ FAILURE: 1 });
    const harness = buildIngestHarness();
    const olderHead = { etag: '"s1"', verdict: "0a1b2c3d" };
    // What the feed stored when it digested check suites.
    harness.state.set("checks-own", {
      watchedSince: fromNow(-DAY_MS),
      pullRequests: [
        {
          repo: OTHER_REPO,
          number: 7,
          title: "Add a feature",
          headSha: "sha-a",
          updatedAt: fromNow(-3_600_000),
          etag: '"e1"',
        },
      ],
      heads: { [`${OTHER_REPO}@sha-a`]: olderHead },
    });
    repository.graphqlFailure = 502;

    await pollOwn(harness, repository);

    expect(harness.state.get("checks-own")).toMatchObject({
      heads: { [`${OTHER_REPO}@sha-a`]: { verdict: "0a1b2c3d" } },
    });

    delete repository.graphqlFailure;
    await pollOwn(harness, repository);

    expect(harness.events).toEqual([]);
    expect(harness.state.get("checks-own")).toMatchObject({
      heads: { [`${OTHER_REPO}@sha-a`]: { verdict: expect.stringMatching(/^rollup:/) as unknown } },
    });

    repository.rollups["sha-a"] = buildRollup({ SUCCESS: 1 });
    await pollOwn(harness, repository);

    expect(listConclusions(harness)).toEqual(["success"]);
  });

  it("settles the others in a batch when one's failed check runs cannot be read", async () => {
    const repository = buildRepository();
    repository.pulls.push({
      number: 8,
      title: "Fix a bug",
      sha: "sha-b",
      updatedAt: fromNow(-3_600_000),
    });
    repository.rollups["sha-b"] = buildRollup({ IN_PROGRESS: 1 });
    const harness = buildIngestHarness();
    await pollOwn(harness, repository);
    repository.rollups["sha-a"] = buildRollup({ FAILURE: 1 });
    repository.rollups["sha-b"] = buildRollup({ SUCCESS: 1 });
    repository.checkRuns["sha-a"] = [buildCheckRun("test", "failure")];
    repository.checkRunsFailure = 500;

    await pollOwn(harness, repository);

    expect(harness.events.map((event) => event.dedupKey.split(":")[1])).toEqual([
      `${OTHER_REPO}#8`,
    ]);
    expect(harness.state.get("checks-own")).toMatchObject({
      heads: {
        [`${OTHER_REPO}@sha-a`]: {},
        [`${OTHER_REPO}@sha-b`]: { verdict: expect.stringMatching(/^rollup:/) as unknown },
      },
    });

    delete repository.checkRunsFailure;
    await pollOwn(harness, repository);

    expect(listConclusions(harness)).toEqual(["success", "failure"]);
  });

  it("checks nothing on one the search lists as open that GitHub says is closed", async () => {
    const repository = buildRepository();
    const harness = buildIngestHarness();
    await pollOwn(harness, repository);
    repository.pulls[0] = { ...repository.pulls[0]!, state: "CLOSED" };
    repository.rollups["sha-a"] = buildRollup({ FAILURE: 1 });

    const requests = await pollOwn(harness, repository);

    expect(requests.map((request) => readStubRequestTarget(request).path)).toEqual(["/graphql"]);
    expect(harness.events).toEqual([]);
  });
});

describe("rollUpVerdict", () => {
  /** Returns the finished verdict of these counts, or undefined when there is none. */
  const finish = (runs: Counts, statuses: Counts = {}) => {
    const verdict = rollUpVerdict(buildRollup(runs, statuses));
    return typeof verdict === "object" ? verdict : undefined;
  };
  const conclude = (runs: Counts, statuses: Counts = {}) => finish(runs, statuses)?.conclusion;

  it("is success when one check succeeded and the rest were neutral or skipped", () => {
    expect(conclude({ SUCCESS: 1, NEUTRAL: 1, SKIPPED: 1 })).toBe("success");
    expect(conclude({}, { SUCCESS: 1 })).toBe("success");
  });

  it("is failure when any check needs attention", () => {
    for (const state of [
      "FAILURE",
      "TIMED_OUT",
      "CANCELLED",
      "ACTION_REQUIRED",
      "STALE",
      "STARTUP_FAILURE",
    ]) {
      expect(conclude({ SUCCESS: 1, [state]: 1 })).toBe("failure");
    }
    expect(conclude({ SUCCESS: 1 }, { FAILURE: 1 })).toBe("failure");
  });

  it("is neutral when every check was neutral or skipped", () => {
    expect(conclude({ NEUTRAL: 1, SKIPPED: 1 })).toBe("neutral");
  });

  it("has none while a status is pending with no counts, or for a commit with no checks", () => {
    expect(rollUpVerdict(null)).toBeUndefined();
    const pending = buildRollup({}, { PENDING: 1 });
    expect(
      rollUpVerdict({
        ...pending,
        contexts: { ...pending.contexts, statusContextCountsByState: null },
      }),
    ).toBeUndefined();
  });

  it("has none while the breakdown by state does not account for every check", () => {
    const failing = buildRollup({ FAILURE: 2 });
    expect(
      rollUpVerdict({
        ...failing,
        contexts: { ...failing.contexts, checkRunCountsByState: null },
      }),
    ).toBeUndefined();
    const passingStatus = buildRollup({}, { SUCCESS: 1 });
    expect(
      rollUpVerdict({
        state: "PENDING",
        contexts: { ...passingStatus.contexts, checkRunCount: 2, checkRunCountsByState: null },
      }),
    ).toBeUndefined();
    const short = buildRollup({ SUCCESS: 3 });
    expect(
      rollUpVerdict({ ...short, contexts: { ...short.contexts, checkRunCount: 4 } }),
    ).toBeUndefined();
  });

  it("is running while a counted check run or status has not finished", () => {
    expect(rollUpVerdict(buildRollup({ SUCCESS: 1, IN_PROGRESS: 1 }))).toBe("running");
    expect(rollUpVerdict(buildRollup({ SUCCESS: 1 }, { EXPECTED: 1 }))).toBe("running");
  });

  it("keeps its digest for the same counts in any order", () => {
    expect(finish({ SUCCESS: 2, FAILURE: 1 })?.digest).toBe(
      finish({ FAILURE: 1, SUCCESS: 2 })?.digest,
    );
  });
});
