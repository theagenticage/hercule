/**
 * The `entities` feed: reads the pull requests and issues that concern the
 * user, and the repositories they belong to, and reports them to the host as
 * External Entity observations.
 *
 * A poll has four steps:
 *
 * 1. The inventory search. One light GraphQL search per concern, paged to
 *    the end (`searchAllPages`), that lists each item with only its kind,
 *    number, repository and last update. A failed page, a rate limit or a
 *    restart reports nothing and takes nothing away.
 * 2. The details. The feed keeps the details it read last for each item, in
 *    memory on the ingest handle (`EntityDetailCache`). It reads, in small
 *    batches, the items that are new or whose last update moved, and then
 *    the open pull requests it read longest ago, a few per poll, because a
 *    check result or a review can change without moving the update time
 *    GitHub's search sorts by. Then it reports the inventory, one call per
 *    kind.
 * 3. The refresh. The host names the pull requests, issues and repositories
 *    it wants read although they are not in the inventory, such as a pull
 *    request that was merged since and so left the `is:open` searches. They
 *    are read in small batches (`readTargetsInBatches`).
 * 4. The tracked branches. The host names the branches that Tasks work on.
 *    A pull request opened and merged between two polls never shows in the
 *    `is:open` searches, so the feed reads the pull requests of those
 *    branches (`readPullRequestsByBranch`) and refreshes them.
 *
 * Steps 2 to 4 share one `ReadBudget`, so a poll sends a bounded number of
 * detail requests however many fail. What it could not read is left for a
 * later poll and never reported missing.
 *
 * `../entity-reads.ts` does the reading and builds the observations.
 */
import { Clock, Effect } from "effect";
import type * as HttpClient from "effect/http/HttpClient";
import {
  MAX_ENTITY_OBSERVATIONS,
  PluginError,
  type EntityObservation,
  type IngestEntities,
  type PollResult,
} from "@hercule/plugin-host";
import { ISSUE_KIND, PULL_REQUEST_KIND, REPOSITORY_KIND } from "../entity-kinds";
import {
  GITHUB_REMOTE_PREFIX,
  ReadBudget,
  buildFoundObservation,
  buildItemObservation,
  buildRepositoryObservation,
  parseRefTarget,
  readInventoryPage,
  readPullRequestsByBranch,
  readTargetsInBatches,
  type EntityConcern,
  type IndexedItemNode,
  type InventoryPage,
  type ItemNode,
  type ReadTarget,
  type RepositoryNode,
} from "../entity-reads";
import { buildItemRef } from "../subject";
import type { GithubHttpError, GraphqlError } from "./requests";

/** How many refs of one kind the poll asks the host for, and reads, each time. */
const WANTED_REFS_PER_KIND = 25;

/** How many tracked branches the poll asks the host for, and reads, each time. */
const TRACKED_BRANCHES_PER_POLL = 15;

/**
 * How many results one page of the inventory search lists. The search reads
 * few fields, so a page is quick, but GitHub still bounds a page's cost by
 * its size.
 */
const SEARCH_PAGE_SIZE = 50;

/**
 * How many open pull requests whose update time did not move the poll reads
 * again, those read longest ago first. With 120 open pull requests, each is
 * read again about every eight polls.
 */
const PULL_REQUESTS_REREAD_PER_POLL = 15;

/** How many detail requests one poll may send, as `ReadBudget` describes. */
const DETAIL_REQUESTS_PER_POLL = 24;

/** How many detail requests of one poll may fail at GitHub's gateway before the poll stops reading. */
const GATEWAY_FAILURES_PER_POLL = 6;

/**
 * How long an item whose read failed at GitHub's gateway, even alone, waits
 * before it is read again, in milliseconds. Without the wait, one item that
 * always fails would take its share of every poll's budget.
 */
const FAILED_READ_WAIT_MILLIS = 5 * 60 * 1000;

/**
 * How long a pull request that could only be read without its check result
 * is read without it, in milliseconds. Its check result is what made GitHub
 * give up, so asking again every poll would only fail again.
 */
const CHECKS_OMITTED_WAIT_MILLIS = 30 * 60 * 1000;

// ---------------------------------------------------------------------------
// The details kept between polls
// ---------------------------------------------------------------------------

/** What the feed keeps about one pull request or issue of the inventory between polls. */
interface CachedDetail {
  /** The details read last, or undefined when no read has succeeded yet. */
  readonly node: ItemNode | undefined;
  /** When `node` was read, in milliseconds since the epoch; 0 when it never was. */
  readonly readAt: number;
  /** Until when the pull request is read without its check result, in milliseconds since the epoch. */
  readonly checksOmittedUntil: number;
  /** Until when the item is not read, after a read that failed at GitHub's gateway. */
  readonly failedUntil: number;
}

/**
 * The details the `entities` feed read last, by ref. It lives on one ingest
 * handle, so a restart or a reopened Connection starts empty and reads every
 * item again. Only what GitHub returned is kept: the concerns and the
 * viewer's login are worked out again each poll, from that poll's search.
 */
export type EntityDetailCache = Map<string, CachedDetail>;

/** Creates an empty `EntityDetailCache`, for a newly opened ingest handle. */
export const makeEntityDetailCache = (): EntityDetailCache => new Map();

/** What an entry starts as before its first read. */
const EMPTY_DETAIL: CachedDetail = {
  node: undefined,
  readAt: 0,
  checksOmittedUntil: 0,
  failedUntil: 0,
};

/** Checks whether an update time is later than another. GitHub writes both the same way, in UTC. */
const isLater = (updatedAt: string, than: string): boolean =>
  Date.parse(updatedAt) > Date.parse(than);

/**
 * Stores a newer read of an item that is already in the cache. A read older
 * than the one kept is ignored, so a lagging answer never replaces a fresher
 * one. An item not in the cache is left out: only the inventory adds items.
 */
const storeNewerDetail = (
  cache: EntityDetailCache,
  ref: string,
  node: ItemNode,
  checksOmitted: boolean,
  now: number,
): void => {
  const cached = cache.get(ref);
  if (cached === undefined) return;
  if (cached.node !== undefined && isLater(cached.node.updatedAt, node.updatedAt)) return;
  cache.set(ref, {
    node,
    readAt: now,
    checksOmittedUntil: checksOmitted
      ? Math.max(cached.checksOmittedUntil, now + CHECKS_OMITTED_WAIT_MILLIS)
      : cached.checksOmittedUntil,
    failedUntil: 0,
  });
};

/** Returns the ref of an item as the signals build it. */
const buildNodeRef = (node: Pick<ItemNode, "__typename" | "number" | "repository">): string =>
  buildItemRef({
    repo: node.repository.nameWithOwner,
    kind: node.__typename === "PullRequest" ? "pr" : "issue",
    number: node.number,
  });

// ---------------------------------------------------------------------------
// Step 1: the inventory search
// ---------------------------------------------------------------------------

/** One search per concern, by GitHub's search words. `@me` is the token's account. */
const CONCERN_SEARCHES: ReadonlyArray<{
  readonly qualifier: string;
  readonly concern: EntityConcern;
}> = [
  { qualifier: "is:pr is:open archived:false author:@me", concern: "opened" },
  { qualifier: "is:pr is:open archived:false review-requested:@me", concern: "review-requested" },
  { qualifier: "is:issue is:open archived:false assignee:@me", concern: "assigned" },
];

/** Everything one search found. */
interface SearchResult {
  readonly viewerLogin: string;
  readonly items: ReadonlyArray<IndexedItemNode>;
  /**
   * False when the search may have left items out: GitHub counted more
   * results than it let the search read (it stops at 1,000), or it gave a
   * cursor it had given before.
   */
  readonly complete: boolean;
}

/**
 * Runs one search and reads every page of it, one request per page. Stops,
 * and marks the result incomplete, when GitHub gives a cursor it gave
 * before, because following it would read the same pages forever. Fails as
 * `readInventoryPage` fails, and with a `PluginError` when GitHub says there
 * is another page but gives no cursor for it.
 */
const searchAllPages = (
  token: string,
  qualifier: string,
): Effect.Effect<SearchResult, GraphqlError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const pages: Array<InventoryPage> = [];
    const cursors = new Set<string>();
    let after: string | null | undefined = null;
    let repeated = false;
    while (after !== undefined) {
      const page: InventoryPage = yield* readInventoryPage(token, {
        query: qualifier,
        first: SEARCH_PAGE_SIZE,
        after,
      });
      pages.push(page);
      const { hasNextPage, endCursor } = page.search.pageInfo;
      if (!hasNextPage) break;
      if (endCursor === null) {
        return yield* new PluginError({
          message: "GitHub has another page of search results but gave no cursor for it.",
        });
      }
      if (cursors.has(endCursor)) {
        repeated = true;
        break;
      }
      cursors.add(endCursor);
      after = endCursor;
    }
    const items = pages.flatMap((page) =>
      (page.search.nodes ?? []).flatMap((node) => (node === null ? [] : [node])),
    );
    // Counted by ref, so an item a page repeated is not counted twice.
    const distinct = new Set(items.map(buildNodeRef)).size;
    return {
      viewerLogin: pages[0]?.viewer.login ?? "",
      items,
      complete: !repeated && (pages.at(-1)?.search.issueCount ?? 0) <= distinct,
    };
  });

/** One pull request or issue the searches found. */
interface ListedItem {
  readonly ref: string;
  readonly node: IndexedItemNode;
  readonly concerns: Array<EntityConcern>;
}

/** What every search found together. */
interface Inventory {
  readonly viewerLogin: string;
  /** Each item once, with every concern of the searches that found it. */
  readonly items: ReadonlyArray<ListedItem>;
  readonly pullRequestsComplete: boolean;
  readonly issuesComplete: boolean;
}

/**
 * Runs every search. A pull request found by two searches is one item with
 * both concerns, and the later of the two update times. A kind's searches
 * are complete only when each search that feeds it was. Fails as
 * `searchAllPages` fails.
 */
const searchInventory = (
  token: string,
): Effect.Effect<Inventory, GraphqlError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const found = new Map<string, ListedItem>();
    let viewerLogin = "";
    let pullRequestsComplete = true;
    let issuesComplete = true;
    for (const { qualifier, concern } of CONCERN_SEARCHES) {
      const result = yield* searchAllPages(token, qualifier);
      viewerLogin = result.viewerLogin;
      for (const node of result.items) {
        const ref = buildNodeRef(node);
        const listed = found.get(ref);
        if (listed === undefined) {
          found.set(ref, { ref, node, concerns: [concern] });
          continue;
        }
        if (!listed.concerns.includes(concern)) listed.concerns.push(concern);
        if (isLater(node.updatedAt, listed.node.updatedAt)) {
          found.set(ref, { ...listed, node });
        }
      }
      if (concern === "assigned") issuesComplete = result.complete;
      else pullRequestsComplete = pullRequestsComplete && result.complete;
    }
    return { viewerLogin, items: [...found.values()], pullRequestsComplete, issuesComplete };
  });

// ---------------------------------------------------------------------------
// Step 2: the details, and the inventory
// ---------------------------------------------------------------------------

/** Checks whether the cache holds the details of a listed item as of its listed update time, or later. */
const isUpToDate = (cached: CachedDetail | undefined, listed: ListedItem): boolean =>
  cached?.node !== undefined && !isLater(listed.node.updatedAt, cached.node.updatedAt);

/** Returns the target that reads a listed item's details. */
const buildDetailTarget = (listed: ListedItem, cached: CachedDetail, now: number): ReadTarget =>
  listed.node.__typename === "PullRequest"
    ? {
        kind: "pr",
        repo: listed.node.repository.nameWithOwner.toLowerCase(),
        number: listed.node.number,
        withoutChecks: cached.checksOmittedUntil > now,
      }
    : {
        kind: "issue",
        repo: listed.node.repository.nameWithOwner.toLowerCase(),
        number: listed.node.number,
      };

/**
 * Chooses the items whose details the poll reads, in order:
 *
 * 1. the items with no details yet, or whose listed update time is later than
 *    the details', so a new or changed item is read in the poll that lists it;
 * 2. the open pull requests read longest ago, at most
 *    `PULL_REQUESTS_REREAD_PER_POLL`, so a check result that changed without
 *    moving the update time still shows. A pull request read without its
 *    check result waits instead, because its check result is what fails.
 *
 * An item whose last read failed at GitHub's gateway waits
 * `FAILED_READ_WAIT_MILLIS` before either, so it cannot take every poll's
 * budget.
 */
const chooseItemsToRead = (
  items: ReadonlyArray<ListedItem>,
  cache: EntityDetailCache,
  now: number,
): ReadonlyArray<ListedItem> => {
  const ready = items.filter((listed) => (cache.get(listed.ref)?.failedUntil ?? 0) <= now);
  const changed = ready.filter((listed) => !isUpToDate(cache.get(listed.ref), listed));
  const reread = ready
    .filter(
      (listed) =>
        listed.node.__typename === "PullRequest" &&
        isUpToDate(cache.get(listed.ref), listed) &&
        cache.get(listed.ref)!.checksOmittedUntil <= now,
    )
    .sort((a, b) => cache.get(a.ref)!.readAt - cache.get(b.ref)!.readAt)
    .slice(0, PULL_REQUESTS_REREAD_PER_POLL);
  return [...changed, ...reread];
};

/**
 * Reads the details the poll needs (`chooseItemsToRead`) into the cache, and
 * returns the refs whose read this poll did not settle: GitHub answered
 * `null` for an item its own search just listed, or the read failed at
 * GitHub's gateway even alone.
 *
 * Fails with the gateway's error when no read succeeded and at least one
 * failed at the gateway: GitHub is failing as a whole, and the poll should
 * count as failed. Fails as `readTargetsInBatches` fails otherwise.
 */
const readDetails = (
  token: string,
  inventory: Inventory,
  cache: EntityDetailCache,
  budget: ReadBudget,
): Effect.Effect<ReadonlySet<string>, GraphqlError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    for (const { ref } of inventory.items) {
      if (!cache.has(ref)) cache.set(ref, EMPTY_DETAIL);
    }
    const chosen = chooseItemsToRead(inventory.items, cache, now);
    const reads = yield* readTargetsInBatches(
      token,
      chosen.map((listed) => buildDetailTarget(listed, cache.get(listed.ref)!, now)),
      budget,
    );
    const unsettled = new Set<string>();
    let gatewayFailure: GithubHttpError | undefined;
    let settled = 0;
    for (const [index, read] of reads.entries()) {
      const { ref } = chosen[index]!;
      if (read.status === "deferred") {
        if (read.error === undefined) continue;
        gatewayFailure = read.error;
        unsettled.add(ref);
        cache.set(ref, { ...cache.get(ref)!, failedUntil: now + FAILED_READ_WAIT_MILLIS });
        continue;
      }
      settled += 1;
      const { found, checksOmitted } = read.value;
      if (found === null || found.kind !== "item") {
        unsettled.add(ref);
        continue;
      }
      storeNewerDetail(cache, ref, found.item, checksOmitted, now);
    }
    if (settled === 0 && gatewayFailure !== undefined) return yield* Effect.fail(gatewayFailure);
    return unsettled;
  });

/**
 * Reports the inventory to the host: the repositories first, because the
 * pull requests and issues are part of them, then the pull requests, then
 * the issues. Each item is reported with the details the cache holds, and
 * an item with none yet is left out. A kind is `complete` only when its
 * searches were, and every item of it was reported with details this poll
 * settled.
 */
const reportInventory = (
  inventory: Inventory,
  cache: EntityDetailCache,
  unsettled: ReadonlySet<string>,
  entities: IngestEntities,
): Effect.Effect<void, PluginError> =>
  Effect.gen(function* () {
    const repositories = new Map<string, RepositoryNode>();
    const pullRequests: Array<EntityObservation> = [];
    const issues: Array<EntityObservation> = [];
    let pullRequestsComplete = inventory.pullRequestsComplete;
    let issuesComplete = inventory.issuesComplete;
    for (const listed of inventory.items) {
      repositories.set(listed.node.repository.nameWithOwner.toLowerCase(), listed.node.repository);
      const isPullRequest = listed.node.__typename === "PullRequest";
      const cached = cache.get(listed.ref);
      if (!isUpToDate(cached, listed) || unsettled.has(listed.ref)) {
        if (isPullRequest) pullRequestsComplete = false;
        else issuesComplete = false;
      }
      if (cached?.node === undefined) continue;
      (isPullRequest ? pullRequests : issues).push(
        buildItemObservation(cached.node, inventory.viewerLogin, listed.concerns),
      );
    }

    // A complete call empties what the Connection listed before and leaves
    // out now. That holds for the concerns and for the listing itself (a
    // listed record is not asked for again by the refresh). So each kind is
    // reported whole in one call, and a second complete call would unlist
    // what the first one listed.
    //
    // Each search reads at most 1,000 items, so the repositories of three
    // searches can pass the host's limit of one call. The call lists the
    // first ones by name: the same ones every poll, so a repository does not
    // move in and out of the listing. The rest are not listed, so the host
    // wants them read, and the refresh reads them.
    const repositoryObservations = [...repositories.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .slice(0, MAX_ENTITY_OBSERVATIONS)
      .map(([, node]) => buildRepositoryObservation(node));
    yield* entities.reconcile({
      kind: REPOSITORY_KIND,
      complete: true,
      observations: repositoryObservations,
    });
    // Pull requests and issues fit in one call each: a search reads at most 1,000
    // items, so the two pull request searches give at most 2,000 (exactly the
    // host's limit) and the issue search at most 1,000.
    yield* entities.reconcile({
      kind: PULL_REQUEST_KIND,
      complete: pullRequestsComplete,
      observations: pullRequests,
    });
    yield* entities.reconcile({ kind: ISSUE_KIND, complete: issuesComplete, observations: issues });
  });

/**
 * Removes from the cache the items a complete search no longer lists. A kind
 * whose searches were incomplete keeps its items: they may only have been
 * left out of this poll's pages.
 */
const forgetUnlistedItems = (inventory: Inventory, cache: EntityDetailCache): void => {
  const listed = new Set(inventory.items.map(({ ref }) => ref));
  for (const ref of cache.keys()) {
    if (listed.has(ref)) continue;
    const complete = ref.startsWith("github:pr:")
      ? inventory.pullRequestsComplete
      : inventory.issuesComplete;
    if (complete) cache.delete(ref);
  }
};

/**
 * Searches, reads the details the poll needs, and reports the inventory.
 * Nothing is reported unless every page of every search was read, and
 * unless at least one detail read succeeded when any was tried.
 */
const reconcileInventory = (
  token: string,
  entities: IngestEntities,
  cache: EntityDetailCache,
  budget: ReadBudget,
): Effect.Effect<void, GraphqlError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const inventory = yield* searchInventory(token);
    const unsettled = yield* readDetails(token, inventory, cache, budget);
    yield* reportInventory(inventory, cache, unsettled, entities);
    forgetUnlistedItems(inventory, cache);
  });

// ---------------------------------------------------------------------------
// Steps 3 and 4: the refresh and the tracked branches
// ---------------------------------------------------------------------------

/**
 * Logs a warning that some things were left unread this poll, naming the
 * last gateway failure among them, or the budget when none failed.
 */
const warnUnread = (
  count: number,
  what: string,
  lastFailure: GithubHttpError | undefined,
  budget: ReadBudget,
): Effect.Effect<void> =>
  count === 0
    ? Effect.void
    : Effect.logWarning(
        `The GitHub entities feed left ${String(count)} ${what} for a later poll: ${
          lastFailure?.message ?? budget.readStopReason() ?? "they were not read"
        }`,
      );

/**
 * Asks the host which pull requests, issues and repositories it wants read
 * now, reads them, and hands over what was found. A ref GitHub answers with
 * `null` for, or that this plugin cannot read, is reported `inaccessible`,
 * never `deleted`, because GitHub answers the same for a thing that is gone
 * and for one the token lost access to. A ref left unread, because its read
 * failed at GitHub's gateway or the budget was spent, is not reported: the
 * host offers it again in its turn.
 */
const refreshWantedEntities = (
  token: string,
  entities: IngestEntities,
  cache: EntityDetailCache,
  budget: ReadBudget,
): Effect.Effect<void, GraphqlError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const refs: Array<string> = [];
    for (const kind of [PULL_REQUEST_KIND, ISSUE_KIND, REPOSITORY_KIND]) {
      refs.push(...(yield* entities.listWanted(kind, WANTED_REFS_PER_KIND)));
    }
    const missing: Array<string> = [];
    const readable: Array<{ readonly ref: string; readonly target: ReadTarget }> = [];
    for (const ref of refs) {
      const target = parseRefTarget(ref);
      if (target === undefined) missing.push(ref);
      else readable.push({ ref, target });
    }
    const reads = yield* readTargetsInBatches(
      token,
      readable.map(({ target }) => target),
      budget,
    );
    const now = yield* Clock.currentTimeMillis;
    const observations: Array<EntityObservation> = [];
    let unread = 0;
    let lastFailure: GithubHttpError | undefined;
    for (const [index, read] of reads.entries()) {
      const { ref } = readable[index]!;
      if (read.status === "deferred") {
        unread += 1;
        lastFailure = read.error ?? lastFailure;
        continue;
      }
      const { found, viewerLogin, checksOmitted } = read.value;
      if (found === null) {
        missing.push(ref);
        continue;
      }
      if (found.kind === "item") storeNewerDetail(cache, ref, found.item, checksOmitted, now);
      observations.push(buildFoundObservation(found, viewerLogin, []));
    }
    if (observations.length > 0) yield* entities.refresh(observations);
    for (const ref of missing) yield* entities.reportMissing(ref, "inaccessible");
    yield* warnUnread(unread, "wanted things", lastFailure, budget);
  });

/**
 * Asks the host which branches Tasks work on, reads the pull requests whose
 * head is one of them, and hands over what was found, so a pull request that
 * was opened and merged between two polls is still known. Sends no request
 * when the host tracks no branch. A branch left unread is tried again when
 * the host offers it next.
 */
const refreshTrackedBranches = (
  token: string,
  entities: IngestEntities,
  cache: EntityDetailCache,
  budget: ReadBudget,
): Effect.Effect<void, GraphqlError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const branches = yield* entities.listTrackedBranches(
      GITHUB_REMOTE_PREFIX,
      TRACKED_BRANCHES_PER_POLL,
    );
    const { found, deferred, lastGatewayFailure } = yield* readPullRequestsByBranch(
      token,
      branches,
      budget,
    );
    const now = yield* Clock.currentTimeMillis;
    for (const { pullRequest, checksOmitted } of found) {
      storeNewerDetail(cache, buildNodeRef(pullRequest), pullRequest, checksOmitted, now);
    }
    if (found.length > 0) {
      yield* entities.refresh(
        found.map(({ pullRequest, viewerLogin }) =>
          buildItemObservation(pullRequest, viewerLogin, []),
        ),
      );
    }
    yield* warnUnread(deferred, "tracked branches", lastGatewayFailure, budget);
  });

/**
 * Polls the `entities` feed once: reports the inventory, then refreshes what
 * the host wants read, then the pull requests of the branches Tasks work on.
 * `cache` holds the details read by earlier polls of the same ingest handle.
 *
 * Costs one request per page of each of the three searches, and at most
 * `DETAIL_REQUESTS_PER_POLL` more for the details, the refresh and the
 * branches. Fails as `fetchGraphql` fails, and with the host's `PluginError`
 * when it refuses what was reported. The inventory is stored before the
 * refresh starts, so a refresh that fails leaves it in place.
 */
export const pollEntities = (
  token: string,
  entities: IngestEntities,
  cache: EntityDetailCache,
): Effect.Effect<PollResult, GraphqlError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const budget = new ReadBudget(DETAIL_REQUESTS_PER_POLL, GATEWAY_FAILURES_PER_POLL);
    yield* reconcileInventory(token, entities, cache, budget);
    yield* refreshWantedEntities(token, entities, cache, budget);
    yield* refreshTrackedBranches(token, entities, cache, budget);
    return {};
  });
