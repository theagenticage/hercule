/**
 * The `checks` feed: one `github.pr.checks-completed` each time every check
 * on a pull request's head commit has finished with a verdict the feed has
 * not reported yet. A commit's first verdict emits, and so does a different
 * one after a check is run again, such as a failure that turns into a
 * success.
 *
 * Per repository and poll, the requests are:
 *
 * 1. `GET /repos/{o}/{r}/pulls?state=open&sort=updated&direction=desc`, with
 *    the last ETag, up to ten pages of 100. A 304 reuses the pull requests
 *    from the last poll. A repository with more open pull requests than that
 *    has only the most recently updated thousand followed.
 * 2. For the head commits of the open pull requests updated in the last
 *    `checksWindowDays`, one GraphQL request per `MAX_ROLLUP_BATCH` commits
 *    for each commit's `statusCheckRollup`: how many check runs and commit
 *    statuses it has in each state. The counts cover every check, however
 *    many suites the commit has. A commit whose checks finished is still
 *    asked, because a check can be run again.
 * 3. When a commit's verdict is a failure that is about to be emitted:
 *    `GET /repos/{o}/{r}/commits/{sha}/check-runs?filter=latest&per_page=100`,
 *    one page, for the names of the check runs that failed. A passing
 *    verdict sends no such request. When this request fails, the repository's
 *    whole checks poll fails with it and stores nothing, and the next poll
 *    reads the repository again.
 *
 * So a quiet repository costs one free 304 plus one GraphQL request per
 * `MAX_ROLLUP_BATCH` pull requests in the window.
 *
 * After the watch list, the feed checks the user's own open pull requests in
 * the repositories outside it, so their failed checks reach the user too.
 * That costs one search, and one GraphQL request per `MAX_ROLLUP_BATCH` pull
 * requests in the window, which reads each one's state, head commit and
 * rollup together. Their state is kept under `checks-own`, outside the
 * per-repository keys.
 *
 * The first poll of a repository, and of the user's own pull requests,
 * records the verdict of every head commit whose checks already finished and
 * emits nothing, so a newly watched repository does not report what it
 * already had. A first poll that fails stores nothing, and the next poll is a
 * first poll again.
 *
 * An older version of the feed stored verdicts that were digests of check
 * suites. Each such head moves to a rollup verdict on its own, the first time
 * its checks are found finished: silently, so an upgrade emits no burst of
 * old verdicts, unless its pull request has an open `github/checks-failed`
 * signal and the checks no longer fail. That verdict is emitted, so the
 * signal is withdrawn. A head with no verdict yet emits as any new one does.
 */
import { Clock, Effect, Option, Schema } from "effect";
import type * as HttpClient from "effect/http/HttpClient";
import { PluginError, type IngestContext, type PollResult } from "@hercule/plugin-host";
import { isFailedConclusion, ListedCheckRun } from "../github-objects";
import { isUserAccount, type GithubIdentity } from "../identity";
import {
  buildItemEvent,
  buildItemPlace,
  buildItemRef,
  splitRepoName,
  type GithubItem,
} from "../subject";
import { computeDigest } from "./digest";
import { ListedPull } from "./feed-objects";
import { fetchOwnOpenPullRequests } from "./pull-searches";
import { decodeGithubValue, fetchGraphql, type FeedError } from "../github-client";
import { fetchListing, truncateRaw } from "./requests";
import { pollWatchedRepos, readFeedState, type RepoPoll } from "./state";

/** What the feed keeps of one open pull request, to reuse when the listing answers 304. */
const PullRequestSnapshot = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  author: Schema.optionalKey(Schema.String),
  /**
   * True when the user wrote the pull request. Absent in state an older
   * version wrote: `fetchOpenPullRequests` works it out from `author` then.
   */
  onYourPullRequest: Schema.optionalKey(Schema.Boolean),
  headSha: Schema.String,
  updatedAt: Schema.String,
});

type PullRequestSnapshot = Schema.Schema.Type<typeof PullRequestSnapshot>;

/** What the feed keeps of one head commit. */
const HeadState = Schema.Struct({
  /**
   * The digest of the last verdict seen, as `rollUpVerdict` returns it,
   * starting `rollup:`. One without that prefix is a digest of check suites
   * an older version stored. Absent until every check has finished once.
   */
  verdict: Schema.optionalKey(Schema.String),
  /**
   * How many events the feed has emitted for this commit. Part of the dedup
   * key, because the log drops an event whose key it holds: a verdict that
   * comes back after a re-run (pass, fail, pass) would otherwise repeat the
   * first pass's key, and the failure's signal would stay open. Absent until
   * an event is emitted, and in state an older version wrote. Kept for as long
   * as the commit is the head of an open pull request.
   */
  eventCount: Schema.optionalKey(Schema.Int),
});

type HeadState = Schema.Schema.Type<typeof HeadState>;

/** What the feed keeps between polls for one repository. */
const ChecksState = Schema.Struct({
  /** The ETag of the last pull request listing, sent back as `If-None-Match`. */
  etag: Schema.optionalKey(Schema.String),
  /** The open pull requests of the last listing that were updated within the window. */
  pullRequests: Schema.Array(PullRequestSnapshot),
  /** The head commits of those pull requests, keyed by SHA. */
  heads: Schema.Record(Schema.String, HeadState),
});

type ChecksState = Schema.Schema.Type<typeof ChecksState>;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The most pages of open pull requests one poll reads, 100 each. */
const MAX_PULL_PAGES = 10;

/** The most commits, or pull requests, one GraphQL request asks the rollup of. */
const MAX_ROLLUP_BATCH = 10;

/**
 * Reads how many check runs and commit statuses a commit has in each state.
 * `contexts` is a connection, so it takes `first`, but no context is read:
 * the counts cover all of them.
 */
const ROLLUP_SELECTION = `statusCheckRollup { state contexts(first: 1) {
  checkRunCount checkRunCountsByState { state count }
  statusContextCount statusContextCountsByState { state count }
} }`;

const StateCount = Schema.Struct({ state: Schema.String, count: Schema.Int });

/** A commit's `statusCheckRollup`, null when the commit has no checks at all. */
const CheckRollup = Schema.NullOr(
  Schema.Struct({
    state: Schema.String,
    contexts: Schema.Struct({
      checkRunCount: Schema.Int,
      checkRunCountsByState: Schema.NullOr(Schema.Array(StateCount)),
      statusContextCount: Schema.Int,
      statusContextCountsByState: Schema.NullOr(Schema.Array(StateCount)),
    }),
  }),
);

type CheckRollup = Schema.Schema.Type<typeof CheckRollup>;

/** The states of a check run (`CheckRunState`) that are not finished. */
const ACTIVE_CHECK_RUN_STATES: ReadonlySet<string> = new Set([
  "QUEUED",
  "IN_PROGRESS",
  "WAITING",
  "PENDING",
]);

/** The states of a commit status (`StatusState`) that are not finished. */
const ACTIVE_STATUS_STATES: ReadonlySet<string> = new Set(["PENDING", "EXPECTED"]);

/** The states of a finished check run that need a person's attention. */
const FAILED_CHECK_RUN_STATES: ReadonlySet<string> = new Set([
  "FAILURE",
  "TIMED_OUT",
  "CANCELLED",
  "ACTION_REQUIRED",
  "STALE",
  "STARTUP_FAILURE",
]);

/** The states of a commit status that need a person's attention. */
const FAILED_STATUS_STATES: ReadonlySet<string> = new Set(["FAILURE", "ERROR"]);

/** A commit's finished checks, rolled up: the one conclusion, and a digest of the counts. */
interface Verdict {
  /** `failure`, `success` or `neutral`. */
  readonly conclusion: string;
  readonly digest: string;
}

/** The prefix of a verdict digest of a rollup, which tells it from a digest an older version stored. */
const ROLLUP_PREFIX = "rollup:";

/** Returns the sum of the counts of a breakdown by state. */
const sumCounts = (counts: ReadonlyArray<{ readonly count: number }>): number =>
  counts.reduce((total, { count }) => total + count, 0);

/**
 * Returns the verdict of a commit's checks; `running` while its breakdown by
 * state accounts for every check and some check run or commit status has not
 * finished; or undefined when the commit has no checks or the breakdown does
 * not account for every check GitHub counts. The breakdowns are the
 * verdict's only source, so one that is missing or short could hide a
 * failure or a running check. The conclusion is:
 *
 * - `failure` when any check run or status ended in a state that needs a
 *   person's attention, such as `FAILURE`, `TIMED_OUT`, `CANCELLED` or
 *   `ERROR`;
 * - `success` otherwise, when any succeeded;
 * - `neutral` when every one was neutral or skipped.
 *
 * The digest covers how many checks ended in each state, so a check run
 * again that turns a failure into a success, or fails a different number of
 * checks, gives a new digest, and a commit whose checks did not change keeps
 * its digest.
 */
export const rollUpVerdict = (rollup: CheckRollup): Verdict | "running" | undefined => {
  if (rollup === null) return undefined;
  const { contexts } = rollup;
  if (contexts.checkRunCount + contexts.statusContextCount === 0) return undefined;
  const runs = (contexts.checkRunCountsByState ?? []).filter(({ count }) => count > 0);
  const statuses = (contexts.statusContextCountsByState ?? []).filter(({ count }) => count > 0);
  if (
    sumCounts(runs) < contexts.checkRunCount ||
    sumCounts(statuses) < contexts.statusContextCount
  ) {
    return undefined;
  }
  if (
    runs.some(({ state }) => ACTIVE_CHECK_RUN_STATES.has(state)) ||
    statuses.some(({ state }) => ACTIVE_STATUS_STATES.has(state))
  ) {
    return "running";
  }
  const failed =
    runs.some(({ state }) => FAILED_CHECK_RUN_STATES.has(state)) ||
    statuses.some(({ state }) => FAILED_STATUS_STATES.has(state));
  const succeeded = [...runs, ...statuses].some(({ state }) => state === "SUCCESS");
  const entries = [
    `rollup:${rollup.state}`,
    ...runs.map(({ state, count }) => `check:${state}:${String(count)}`),
    ...statuses.map(({ state, count }) => `status:${state}:${String(count)}`),
  ].sort();
  return {
    conclusion: failed ? "failure" : succeeded ? "success" : "neutral",
    digest: `${ROLLUP_PREFIX}${computeDigest(entries)}`,
  };
};

/** Returns how an event title says a rolled-up conclusion: "failed", "passed" or "finished". */
const describeConclusion = (conclusion: string): string => {
  if (conclusion === "failure") return "failed";
  if (conclusion === "success") return "passed";
  return "finished";
};

/** Splits `items` into lists of at most `MAX_ROLLUP_BATCH`. */
const splitIntoBatches = <A>(items: ReadonlyArray<A>): Array<ReadonlyArray<A>> =>
  Array.from({ length: Math.ceil(items.length / MAX_ROLLUP_BATCH) }, (_, index) =>
    items.slice(index * MAX_ROLLUP_BATCH, (index + 1) * MAX_ROLLUP_BATCH),
  );

/** One commit's answer: `statusCheckRollup` is absent when the object is not a commit. */
const CommitNode = Schema.NullOr(
  Schema.Struct({ statusCheckRollup: Schema.optionalKey(CheckRollup) }),
);

/**
 * Fetches the rollup of each of `shas` in `repo`, `MAX_ROLLUP_BATCH` commits
 * a request. A commit GitHub cannot find has a null rollup. Fails as
 * `fetchGraphql` fails, and with a `PluginError` when GitHub cannot find the
 * repository or returns an answer without the fields read.
 */
const fetchCommitRollups = (
  token: string,
  repo: string,
  shas: ReadonlyArray<string>,
): Effect.Effect<ReadonlyMap<string, CheckRollup>, FeedError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const { owner, name } = splitRepoName(repo);
    const rollups = new Map<string, CheckRollup>();
    for (const batch of splitIntoBatches(shas)) {
      const declarations = batch.map((_, index) => `$s${String(index)}: GitObjectID!`).join(", ");
      const fields = batch
        .map(
          (_, index) =>
            `c${String(index)}: object(oid: $s${String(index)}) { ... on Commit { ${ROLLUP_SELECTION} } }`,
        )
        .join("\n");
      const query = `query ($owner: String!, $name: String!, ${declarations}) {
  repository(owner: $owner, name: $name) { ${fields} }
}`;
      const variables = Object.fromEntries(
        batch.map((sha, index) => [`s${String(index)}`, sha] as const),
      );
      const data = yield* fetchGraphql(
        token,
        query,
        { owner, name, ...variables },
        { tolerateMissing: true },
      );
      const answer = yield* decodeGithubValue(
        Schema.Struct({ repository: Schema.NullOr(Schema.Record(Schema.String, CommitNode)) }),
        data,
        "check rollups",
      );
      if (answer.repository === null) {
        return yield* new PluginError({
          message: `GitHub could not find ${repo}, or the Connection's token cannot read it.`,
        });
      }
      for (const [index, sha] of batch.entries()) {
        rollups.set(sha, answer.repository[`c${String(index)}`]?.statusCheckRollup ?? null);
      }
    }
    return rollups;
  });

/**
 * Fetches the repository's open pull requests the feed `follows`, or returns the stored ones with their
 * ETag when GitHub answers 304.
 */
const fetchOpenPullRequests = (
  poll: RepoPoll,
  stored: ChecksState,
  follows: (pullRequest: { readonly number: number; readonly updatedAt: string }) => boolean,
  identity: GithubIdentity,
): Effect.Effect<
  {
    readonly etag?: string;
    readonly pullRequests: ReadonlyArray<PullRequestSnapshot>;
    /** The head commit of every open pull request listed, or undefined when the listing answered 304. */
    readonly openHeadShas?: ReadonlySet<string>;
  },
  FeedError,
  HttpClient.HttpClient
> =>
  Effect.gen(function* () {
    const listing = yield* fetchListing(
      {
        method: "GET",
        path: `/repos/${poll.repo}/pulls`,
        token: poll.token,
        query: { state: "open", sort: "updated", direction: "desc", per_page: "100" },
        ...(stored.etag === undefined ? {} : { etag: stored.etag }),
      },
      MAX_PULL_PAGES,
    );
    if (listing.unchanged) {
      return {
        ...(stored.etag === undefined ? {} : { etag: stored.etag }),
        // State an older version wrote has no `onYourPullRequest`, and a 304
        // keeps returning that state until a pull request changes.
        pullRequests: stored.pullRequests.map((pullRequest) => ({
          ...pullRequest,
          onYourPullRequest:
            pullRequest.onYourPullRequest ??
            (pullRequest.author !== undefined &&
              isUserAccount(identity, { login: pullRequest.author })),
        })),
      };
    }
    const pulls = yield* decodeGithubValue(
      Schema.Array(ListedPull),
      listing.items,
      "open pull requests",
    );
    return {
      ...(listing.firstPage.etag === undefined ? {} : { etag: listing.firstPage.etag }),
      openHeadShas: new Set(pulls.map((pull) => pull.head.sha)),
      pullRequests: pulls
        .filter((pull) => follows({ number: pull.number, updatedAt: pull.updated_at }))
        .map((pull) => ({
          number: pull.number,
          title: pull.title,
          ...(pull.user === null ? {} : { author: pull.user.login }),
          onYourPullRequest: isUserAccount(identity, pull.user),
          headSha: pull.head.sha,
          updatedAt: pull.updated_at,
        })),
    };
  });

/**
 * Fetches the latest check runs of a commit, following at most `maxPages`
 * pages of 100. A commit with more runs lists only those. Fails as
 * `fetchListing` fails, and with a `PluginError` when a run lacks the fields
 * read.
 */
export const fetchLatestCheckRuns = (
  repo: string,
  sha: string,
  token: string,
  maxPages: number,
): Effect.Effect<ReadonlyArray<ListedCheckRun>, FeedError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const listing = yield* fetchListing(
      {
        method: "GET",
        path: `/repos/${repo}/commits/${encodeURIComponent(sha)}/check-runs`,
        token,
        query: { filter: "latest", per_page: "100" },
      },
      maxPages,
      { itemsField: "check_runs" },
    );
    return yield* decodeGithubValue(Schema.Array(ListedCheckRun), listing.items, "check runs");
  });

/**
 * Fetches the names of the check runs on a commit that failed, sorted and
 * without duplicates. A run failed when it concluded with anything but
 * `success`, `neutral` or `skipped`; one still running has no conclusion and
 * did not fail. Reads one page of the commit's latest runs, 100 at most, so
 * a commit with more runs lists only those. Fails as `fetchLatestCheckRuns`
 * fails.
 */
const fetchFailedCheckNames = (
  poll: RepoPoll,
  headSha: string,
): Effect.Effect<Array<string>, FeedError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const runs = yield* fetchLatestCheckRuns(poll.repo, headSha, poll.token, 1);
    const failed = runs.filter((run) => isFailedConclusion(run.conclusion)).map((run) => run.name);
    return [...new Set(failed)].sort();
  });

/**
 * How a poll settles new verdicts: on a first poll (`baseline`) it records
 * them and emits nothing. Otherwise `failingRefs` are the pull requests with
 * an open `github/checks-failed` signal, whose head an older version stored
 * emits a verdict that is not a failure.
 */
type Settling =
  | { readonly baseline: true }
  | { readonly baseline: false; readonly failingRefs: ReadonlySet<string> };

/** Whether a pull request has an open `github/checks-failed` signal. */
const hasOpenFailure = (settling: Settling, repo: string, number: number): boolean =>
  !settling.baseline && settling.failingRefs.has(buildItemRef({ repo, kind: "pr", number }));

/**
 * Whether the feed follows a pull request: it was updated at or after
 * `oldest`, in milliseconds since the epoch, or it has an open
 * `github/checks-failed` signal. Re-running checks does not update a pull
 * request, so one that went quiet past the window could otherwise pass with
 * nothing to end its signal.
 */
const isFollowed = (
  oldest: number,
  settling: Settling,
  repo: string,
  number: number,
  updatedAt: string,
): boolean => Date.parse(updatedAt) >= oldest || hasOpenFailure(settling, repo, number);

/**
 * Settles one pull request's head commit against its rollup: emits
 * `github.pr.checks-completed` when every check has finished with a verdict
 * other than the one in `head`, and returns the commit's new state. While a
 * check runs again, the state keeps the last verdict, so a re-run that ends
 * the same way emits nothing. `settling` says when a new verdict is only
 * recorded: on a first poll, and for a head an older version stored, as the
 * header comment describes.
 *
 * A failure verdict also reads the commit's check runs, for the names of
 * those that failed. When that read fails, so does this, with no event
 * emitted for the commit. That fails the whole checks poll of the repository,
 * which stores nothing, and the next poll reads the repository again. Events
 * already emitted in the failed poll repeat then, and the dedup keys drop
 * them.
 */
const settleHead = (
  poll: RepoPoll,
  pullRequest: PullRequestSnapshot,
  rollup: CheckRollup,
  head: HeadState | undefined,
  settling: Settling,
): Effect.Effect<HeadState, FeedError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const verdict = rollUpVerdict(rollup);
    // A head an older version stored that is seen running again loses its
    // old digest, so the verdict the run ends with emits as a new one.
    if (verdict === "running" && head?.verdict?.startsWith(ROLLUP_PREFIX) === false) return {};
    if (verdict === undefined || verdict === "running") return head ?? {};
    if (verdict.digest === head?.verdict) return head;
    const emits =
      !settling.baseline &&
      (head?.verdict === undefined ||
        head.verdict.startsWith(ROLLUP_PREFIX) ||
        (verdict.conclusion !== "failure" &&
          settling.failingRefs.has(
            buildItemRef({ repo: poll.repo, kind: "pr", number: pullRequest.number }),
          )));
    if (!emits) return { ...head, verdict: verdict.digest };
    const eventCount = (head?.eventCount ?? 0) + 1;
    const item: GithubItem = {
      repo: poll.repo,
      kind: "pr",
      number: pullRequest.number,
      title: pullRequest.title,
      ...(pullRequest.author === undefined ? {} : { author: pullRequest.author }),
      state: "open",
    };
    const failedChecks =
      verdict.conclusion === "failure"
        ? yield* fetchFailedCheckNames(poll, pullRequest.headSha)
        : [];
    yield* poll.emit(
      buildItemEvent(item, {
        kind: "github.pr.checks-completed",
        // Seven characters of a commit SHA name it within one pull request,
        // and the digest drops its prefix: with the longest repository
        // name, a ten-digit number and a six-digit count, the key is 195
        // characters, under the host's 200.
        dedupKey: `pr.checks-completed:${poll.repo}#${String(pullRequest.number)}:${pullRequest.headSha.slice(0, 7)}:${verdict.digest.slice(ROLLUP_PREFIX.length)}:${String(eventCount)}`,
        // The rollup says when no check finished, so the time is when the feed saw it.
        occurredAt: new Date(yield* Clock.currentTimeMillis).toISOString(),
        title: `Checks ${describeConclusion(verdict.conclusion)} on ${buildItemPlace(item)}`,
        author: null,
        fields: {
          conclusion: verdict.conclusion,
          // The rollup has no suites; `conclusion` and `failedChecks` say it all.
          suites: [],
          headSha: pullRequest.headSha,
          failedChecks,
          onYourPullRequest: pullRequest.onYourPullRequest === true,
        },
        raw: truncateRaw(rollup ?? {}),
      }),
    );
    return { eventCount, verdict: verdict.digest };
  });

/**
 * Polls one watched repository: settles the head commit of every open pull
 * request updated within the window, and returns the new state. Commits no
 * longer at the head of an open pull request are dropped from the state;
 * the others, outside the window, keep what they had.
 * `settling` says which new verdicts emit.
 */
const pollRepo = (
  poll: RepoPoll,
  stored: ChecksState,
  windowDays: number,
  identity: GithubIdentity,
  settling: Settling,
): Effect.Effect<ChecksState, FeedError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const oldest = (yield* Clock.currentTimeMillis) - windowDays * DAY_MS;
    const follows = (pullRequest: { readonly number: number; readonly updatedAt: string }) =>
      isFollowed(oldest, settling, poll.repo, pullRequest.number, pullRequest.updatedAt);
    const listing = yield* fetchOpenPullRequests(poll, stored, follows, identity);
    // A 304 returns the stored pull requests, some of which may have left the window since.
    const recent = listing.pullRequests.filter(follows);
    const rollups = yield* fetchCommitRollups(poll.token, poll.repo, [
      ...new Set(recent.map((pullRequest) => pullRequest.headSha)),
    ]);
    const heads: Record<string, HeadState> = {};
    for (const pullRequest of recent) {
      heads[pullRequest.headSha] = yield* settleHead(
        poll,
        pullRequest,
        rollups.get(pullRequest.headSha) ?? null,
        stored.heads[pullRequest.headSha],
        settling,
      );
    }
    // A head outside the window keeps its state, with its event count, for as
    // long as it is the head of an open pull request: dropped, it would come
    // back with no count and send an event the log has never seen, such as a
    // failure the user already dismissed. A 304 changes no head.
    for (const [sha, head] of Object.entries(stored.heads)) {
      if (!(sha in heads) && (listing.openHeadShas?.has(sha) ?? true)) heads[sha] = head;
    }
    return {
      ...(listing.etag === undefined ? {} : { etag: listing.etag }),
      pullRequests: recent,
      heads,
    };
  });

/** What the feed keeps of one of the user's own open pull requests outside the watch list. */
const OwnPullRequestSnapshot = Schema.Struct({
  repo: Schema.String,
  number: Schema.Int,
  title: Schema.String,
  headSha: Schema.String,
  updatedAt: Schema.String,
});

type OwnPullRequestSnapshot = Schema.Schema.Type<typeof OwnPullRequestSnapshot>;

/** What the feed keeps between polls for the user's own open pull requests outside the watch list. */
const OwnChecksState = Schema.Struct({
  pullRequests: Schema.Array(OwnPullRequestSnapshot),
  /** The head commits, keyed by `<owner>/<repo>@<sha>`. */
  heads: Schema.Record(Schema.String, HeadState),
});

type OwnChecksState = Schema.Schema.Type<typeof OwnChecksState>;

/**
 * How many of the user's own open pull requests outside the watch list one
 * poll checks: two GraphQL requests, however many the user has open.
 */
const MAX_OWN_PULL_REQUESTS_PER_POLL = 20;

/** The key of `OwnChecksState`. It is outside `checks/`, where each watched repository's state is. */
const OWN_CHECKS_KEY = "checks-own";

/** One pull request's answer: its state, its head commit and that commit's rollup. */
const OwnPullRequestNode = Schema.NullOr(
  Schema.Struct({
    pullRequest: Schema.NullOr(
      Schema.Struct({
        state: Schema.String,
        title: Schema.String,
        updatedAt: Schema.String,
        headRefOid: Schema.String,
        commits: Schema.Struct({
          nodes: Schema.NullOr(
            Schema.Array(
              Schema.NullOr(
                Schema.Struct({
                  commit: Schema.Struct({ oid: Schema.String, statusCheckRollup: CheckRollup }),
                }),
              ),
            ),
          ),
        }),
      }),
    ),
  }),
);

/** One own pull request as read: its snapshot, and its head commit's rollup. */
interface OwnPullRequestRead {
  readonly snapshot: OwnPullRequestSnapshot;
  readonly rollup: CheckRollup;
}

/**
 * Fetches the state, head commit and rollup of each of `pullRequests`, all
 * in one GraphQL request. A pull request GitHub cannot find, or that is no
 * longer open, is left out: the search index can lag behind GitHub, so a
 * pull request it lists as open may be closed already, and a failure on it
 * would raise a signal its close, already written, cannot end. Fails as
 * `fetchGraphql` fails, and a pull request GitHub cannot find is logged.
 */
const fetchOwnPullRequestRollups = (
  token: string,
  pullRequests: ReadonlyArray<Pick<GithubItem, "repo" | "number">>,
): Effect.Effect<ReadonlyArray<OwnPullRequestRead>, FeedError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const declarations = pullRequests
      .map(
        (_, index) =>
          `$o${String(index)}: String!, $n${String(index)}: String!, $i${String(index)}: Int!`,
      )
      .join(", ");
    const fields = pullRequests
      .map(
        (_, index) =>
          `p${String(index)}: repository(owner: $o${String(index)}, name: $n${String(index)}) { pullRequest(number: $i${String(index)}) {
    state title updatedAt headRefOid
    commits(last: 1) { nodes { commit { oid ${ROLLUP_SELECTION} } } }
  } }`,
      )
      .join("\n");
    const variables = Object.fromEntries(
      pullRequests.flatMap(({ repo, number }, index): Array<[string, string | number]> => {
        const { owner, name } = splitRepoName(repo);
        return [
          [`o${String(index)}`, owner],
          [`n${String(index)}`, name],
          [`i${String(index)}`, number],
        ];
      }),
    );
    const data = yield* fetchGraphql(
      token,
      `query (${declarations}) {
${fields}
}`,
      variables,
      {
        tolerateMissing: true,
      },
    );
    const answer = yield* decodeGithubValue(
      Schema.Record(Schema.String, OwnPullRequestNode),
      data,
      "pull request rollups",
    );
    const reads: Array<OwnPullRequestRead> = [];
    for (const [index, found] of pullRequests.entries()) {
      const pull = answer[`p${String(index)}`]?.pullRequest;
      if (pull === null || pull === undefined) {
        yield* Effect.logWarning(
          `The GitHub checks feed could not find ${buildItemPlace(found)}, one of the user's own pull requests, so it does not check it. It may be deleted, or the Connection's token may not see it.`,
        );
        continue;
      }
      if (pull.state !== "OPEN") continue;
      const commit = pull.commits.nodes?.[0]?.commit;
      reads.push({
        snapshot: {
          repo: found.repo,
          number: found.number,
          title: pull.title,
          headSha: pull.headRefOid,
          updatedAt: pull.updatedAt,
        },
        // A push between the two fields leaves the rollup for the next poll.
        rollup: commit?.oid === pull.headRefOid ? commit.statusCheckRollup : null,
      });
    }
    return reads;
  });

/**
 * Checks the head commit of each of the user's own open pull requests
 * outside the watch list, updated within the window, and returns the new
 * state. `settling` says which new verdicts emit.
 *
 * A pull request not checked keeps its state, so its checks are not treated
 * as new when it is checked again: one past `MAX_OWN_PULL_REQUESTS_PER_POLL`,
 * one in a batch whose read fails with a `PluginError`, and one whose own
 * settling fails so, such as when its failed check runs cannot be read; the
 * others in its batch are still settled. Each failure is logged as a
 * warning, so it cannot set the Connection to `error`: these pull requests
 * are not on the watch list the user set up. On a first poll a failed batch
 * read returns `undefined` instead, so nothing is stored and the next poll is
 * a first poll again: a pull request left unrecorded would otherwise emit
 * every verdict it already had.
 */
const checkOwnPullRequests = (
  token: string,
  emit: IngestContext["emit"],
  stored: OwnChecksState,
  watchList: ReadonlyArray<string>,
  windowDays: number,
  identity: GithubIdentity,
  settling: Settling,
): Effect.Effect<OwnChecksState | undefined, FeedError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const oldest = (yield* Clock.currentTimeMillis) - windowDays * DAY_MS;
    const watched = new Set(watchList);
    const open = (yield* fetchOwnOpenPullRequests(token)).filter(
      (pullRequest) => !watched.has(pullRequest.repo),
    );
    const isFollowedNow = (
      pullRequest: Pick<GithubItem, "repo" | "number"> & { updatedAt: string },
    ) => isFollowed(oldest, settling, pullRequest.repo, pullRequest.number, pullRequest.updatedAt);
    // Those with an open failed-checks signal come first, so the cap below
    // never leaves one unchecked behind newer pull requests; the sort is stable.
    const own = open
      .filter(isFollowedNow)
      .sort(
        (a, b) =>
          Number(hasOpenFailure(settling, b.repo, b.number)) -
          Number(hasOpenFailure(settling, a.repo, a.number)),
      );
    const pullRequests: Array<OwnPullRequestSnapshot> = [];
    const heads: Record<string, HeadState> = {};
    let failed = false;
    const keepStored = (unchecked: ReadonlyArray<Pick<GithubItem, "repo" | "number">>) => {
      for (const found of unchecked) {
        const previous = stored.pullRequests.find(
          (snapshot) => snapshot.repo === found.repo && snapshot.number === found.number,
        );
        if (previous === undefined) continue;
        pullRequests.push(previous);
        const headKey = `${previous.repo}@${previous.headSha}`;
        const head = stored.heads[headKey];
        if (head !== undefined) heads[headKey] = head;
      }
    };
    // The search lists the most recently updated first, so the ones left
    // over are the quietest.
    keepStored(own.slice(MAX_OWN_PULL_REQUESTS_PER_POLL));
    // A pull request outside the window is not checked, and keeps its state.
    keepStored(open.filter((pullRequest) => !isFollowedNow(pullRequest)));
    if (own.length > MAX_OWN_PULL_REQUESTS_PER_POLL) {
      yield* Effect.logWarning(
        `The GitHub checks feed found ${String(own.length)} of the user's own open pull requests outside the watch list and checks the ${String(MAX_OWN_PULL_REQUESTS_PER_POLL)} most recently updated each poll. The others are checked once they are updated again.`,
      );
    }
    const isPluginError = (error: unknown): error is PluginError => error instanceof PluginError;
    for (const batch of splitIntoBatches(own.slice(0, MAX_OWN_PULL_REQUESTS_PER_POLL))) {
      const reads = yield* fetchOwnPullRequestRollups(token, batch).pipe(
        Effect.catchIf(isPluginError, (error) =>
          Effect.as(
            Effect.andThen(
              Effect.logWarning(
                `The GitHub checks feed could not check ${batch.map(buildItemPlace).join(", ")}, the user's own pull requests: ${error.message}`,
              ),
              Effect.sync(() => {
                failed = true;
                keepStored(batch);
              }),
            ),
            [],
          ),
        ),
      );
      // Each pull request is settled on its own, so one whose failed check
      // runs cannot be read does not hold back the others.
      for (const { snapshot, rollup } of reads) {
        const headKey = `${snapshot.repo}@${snapshot.headSha}`;
        yield* settleHead(
          { repo: snapshot.repo, token, emit },
          { ...snapshot, author: identity.login, onYourPullRequest: true },
          rollup,
          stored.heads[headKey],
          settling,
        ).pipe(
          Effect.map((head) => {
            heads[headKey] = head;
            pullRequests.push(snapshot);
          }),
          Effect.catchIf(isPluginError, (error) =>
            Effect.andThen(
              Effect.logWarning(
                `The GitHub checks feed could not check ${buildItemPlace(snapshot)}, one of the user's own pull requests: ${error.message}`,
              ),
              Effect.sync(() => keepStored([snapshot])),
            ),
          ),
        );
      }
    }
    return failed && settling.baseline ? undefined : { pullRequests, heads };
  });

/** The state of a repository, or of the own pull requests, before their first poll. */
const EMPTY_STATE = { pullRequests: [], heads: {} } as const;

/** The kind of the signal a failed verdict raises, whose open ones a verdict of an older version's head may end. */
const CHECKS_FAILED_SIGNAL = "github/checks-failed";

/**
 * Polls the checks feed once: every repository on the watch list, in turn,
 * then the user's own open pull requests outside it. A repository with no
 * state yet records its verdicts and emits nothing, and so do the user's own
 * pull requests on the first poll. Fails as `pollWatchedRepos` fails.
 */
export const pollChecks = (
  token: string,
  context: Pick<IngestContext, "emit" | "state" | "openSignals">,
  watchList: ReadonlyArray<string>,
  windowDays: number,
  identity: GithubIdentity,
): Effect.Effect<PollResult, FeedError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const failingRefs = new Set(
      (yield* context.openSignals())
        .filter((signal) => signal.kind === CHECKS_FAILED_SIGNAL)
        .map((signal) => signal.threadRef),
    );
    const settle = (stored: Option.Option<unknown>): Settling =>
      Option.isNone(stored) ? { baseline: true } : { baseline: false, failingRefs };
    yield* pollWatchedRepos("checks", context.state, watchList, ChecksState, (repo, stored) =>
      pollRepo(
        { repo, token, emit: context.emit },
        Option.getOrElse(stored, (): ChecksState => EMPTY_STATE),
        windowDays,
        identity,
        settle(stored),
      ),
    );
    const stored = yield* readFeedState(context.state, OWN_CHECKS_KEY, OwnChecksState);
    const next = yield* checkOwnPullRequests(
      token,
      context.emit,
      Option.getOrElse(stored, (): OwnChecksState => EMPTY_STATE),
      watchList,
      windowDays,
      identity,
      settle(stored),
    );
    if (next !== undefined) yield* context.state.set(OWN_CHECKS_KEY, next);
    return {};
  });
