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
 * 2. The details. The feed keeps the details it reported last for each item,
 *    in memory on the ingest handle (`EntityDetailCache`). It reads, in
 *    batches of 10, the items that are new or whose last update moved, and
 *    then the open pull requests it read longest ago, a few per poll,
 *    because a check result or a review can change without moving the update
 *    time. Such a pull request is read again at most every five minutes, and
 *    not at all while the GraphQL budget is tight. It reports what it read
 *    as observations, and lists again what did not change as `retained`, so
 *    the host keeps its facts. When the
 *    searches were complete but the kind cannot be reported complete, it
 *    names every listed ref (`listedRefs`), so the host unlists an item that
 *    left them, such as a merged pull request.
 * 3. The refresh. The host names the pull requests, issues and repositories
 *    it wants read although they are not in the inventory, such as a pull
 *    request that was merged since and so left the `is:open` searches.
 * 4. The tracked branches. The host names the branches that Tasks work on.
 *    A pull request opened and merged between two polls never shows in the
 *    `is:open` searches, so the feed reads the pull requests of those
 *    branches and refreshes them.
 *
 * The memory keeps details only once the host took the call that reported
 * them. Any failure fails the poll, and the host backs it off.
 *
 * `../entity-reads.ts` does the reading and builds the observations.
 */
import { Clock, Effect, Option } from "effect";
import type * as HttpClient from "effect/http/HttpClient";
import {
  MAX_ENTITY_OBSERVATIONS,
  PluginError,
  type EntityObservation,
  type IngestEntities,
  type PollResult,
  type RetainedEntity,
} from "@hercule/plugin-host";
import { ISSUE_KIND, PULL_REQUEST_KIND, REPOSITORY_KIND } from "../entity-kinds";
import {
  GITHUB_REMOTE_PREFIX,
  MAX_TARGET_BATCH,
  buildFoundObservation,
  buildItemObservation,
  buildRepositoryObservation,
  buildRetainedItem,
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
import { GithubRateLimiter } from "../rate-limit";
import { buildItemRef } from "../subject";
import { checkBackgroundBudget, type GraphqlError } from "./requests";

/**
 * How many results one page of the inventory search lists. The search reads
 * few fields, so a page is quick, but GitHub still bounds a page's cost by
 * its size.
 */
const SEARCH_PAGE_SIZE = 50;

/**
 * The most items whose details one poll reads. A cold start with 400 open
 * pull requests reports them over three polls.
 */
const DETAILS_READ_PER_POLL = 150;

/**
 * How many open pull requests whose update time did not move the poll reads
 * again, those read longest ago first. With 120 open pull requests, each is
 * read again about every twelve polls.
 */
const PULL_REQUESTS_REREAD_PER_POLL = 10;

/**
 * How long ago an open pull request whose update time did not move must have
 * been read before the poll reads it again, in milliseconds. With few open
 * pull requests, each would otherwise be read again every minute.
 */
const PASSIVE_PR_REREAD_MIN_AGE_MS = 5 * 60 * 1000;

/** How many refs of one kind the poll asks the host for, and reads, each time. */
const WANTED_REFS_PER_KIND = 20;

/** How many tracked branches the poll asks the host for, and reads, each time. */
const TRACKED_BRANCHES_PER_POLL = 10;

// ---------------------------------------------------------------------------
// What the feed keeps between polls
// ---------------------------------------------------------------------------

/** The details of one pull request or issue that the host took last, and when they were read. */
interface CachedDetail {
  readonly node: ItemNode;
  /** In milliseconds since the epoch. */
  readonly readAt: number;
}

/**
 * The details of each item of the inventory that the host took last, by
 * ref. It lives on one ingest handle, so a restart or a reopened Connection
 * starts empty and reads every item again. Only what GitHub returned is
 * kept; the concerns and the viewer's login come from each poll's search.
 */
export type EntityDetailCache = Map<string, CachedDetail>;

/** Creates the empty cache of a newly opened ingest handle. */
export const makeEntityDetailCache = (): EntityDetailCache => new Map();

/** Checks whether an update time is later than another. GitHub writes both the same way, in UTC. */
const isLater = (updatedAt: string, than: string): boolean =>
  Date.parse(updatedAt) > Date.parse(than);

/**
 * Keeps details the host took, read at `now`, unless the cache already
 * holds newer ones. With `onlyKnown`, an item not in the cache is left out:
 * only the inventory adds items.
 */
const keepDetails = (
  cache: EntityDetailCache,
  reported: ReadonlyMap<string, ItemNode>,
  now: number,
  onlyKnown: boolean,
): void => {
  for (const [ref, node] of reported) {
    const kept = cache.get(ref);
    if (kept === undefined ? onlyKnown : isLater(kept.node.updatedAt, node.updatedAt)) continue;
    cache.set(ref, { node, readAt: now });
  }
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
  cached !== undefined && !isLater(listed.node.updatedAt, cached.node.updatedAt);

/**
 * Chooses the items whose details the poll reads, at most
 * `DETAILS_READ_PER_POLL` together:
 *
 * - `changed`: the items with no details yet, or whose listed update time is
 *   later than the details', so a new or changed item is read in the poll
 *   that lists it;
 * - `reread`: in the whole batches left, at most `PULL_REQUESTS_REREAD_PER_POLL` open
 *   pull requests read longest ago, and at least
 *   `PASSIVE_PR_REREAD_MIN_AGE_MS` before `now`, so a check result that
 *   changed without moving the update time still shows. Reading them is
 *   optional.
 */
const chooseItemsToRead = (
  items: ReadonlyArray<ListedItem>,
  cache: EntityDetailCache,
  now: number,
): { readonly changed: ReadonlyArray<ListedItem>; readonly reread: ReadonlyArray<ListedItem> } => {
  const changed = items
    .filter((listed) => !isUpToDate(cache.get(listed.ref), listed))
    .slice(0, DETAILS_READ_PER_POLL);
  // The two lists are read in separate batches, so a part-filled last batch
  // of changed items leaves no room: together they stay within
  // `DETAILS_READ_PER_POLL / MAX_TARGET_BATCH` requests.
  const roomInWholeBatches =
    DETAILS_READ_PER_POLL - Math.ceil(changed.length / MAX_TARGET_BATCH) * MAX_TARGET_BATCH;
  const reread = items
    .filter((listed) => {
      const cached = cache.get(listed.ref);
      return (
        listed.node.__typename === "PullRequest" &&
        isUpToDate(cached, listed) &&
        now - cached!.readAt >= PASSIVE_PR_REREAD_MIN_AGE_MS
      );
    })
    .sort((a, b) => cache.get(a.ref)!.readAt - cache.get(b.ref)!.readAt)
    .slice(0, Math.min(PULL_REQUESTS_REREAD_PER_POLL, roomInWholeBatches));
  return { changed, reread };
};

/** What the poll read of the inventory's details, not yet kept. */
interface DetailReads {
  /** The details read this poll, as new as the listing, by ref. They are reported as observations. */
  readonly fresh: ReadonlyMap<string, ItemNode>;
  /** The items GitHub answered `null` for, or whose read was older than the listing. */
  readonly unsettled: ReadonlySet<string>;
}

/**
 * Reads the details the poll needs (`chooseItemsToRead`). Keeps none of
 * them: they are kept once the host took them. Fails as
 * `readTargetsInBatches` fails.
 *
 * Reads the changed items first. Then it reads the unchanged pull requests
 * only when the Connection's GraphQL budget is not tight
 * (`GithubRateLimiter.isTight`), checked after the changed items were read,
 * so what is left goes to new and changed items, wanted refs and tracked
 * branches.
 */
const readDetails = (
  token: string,
  inventory: Inventory,
  cache: EntityDetailCache,
): Effect.Effect<DetailReads, GraphqlError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const { changed, reread } = chooseItemsToRead(
      inventory.items,
      cache,
      yield* Clock.currentTimeMillis,
    );
    /** Reads the details of `items`, in the same order. */
    const readItems = (items: ReadonlyArray<ListedItem>) =>
      readTargetsInBatches(
        token,
        items.map((listed): ReadTarget => ({
          kind: listed.node.__typename === "PullRequest" ? "pr" : "issue",
          repo: listed.node.repository.nameWithOwner.toLowerCase(),
          number: listed.node.number,
        })),
      );
    const changedAnswers = yield* readItems(changed);
    const limiter = Option.getOrUndefined(yield* Effect.serviceOption(GithubRateLimiter));
    const tight = limiter?.isTight("graphql", yield* Clock.currentTimeMillis) === true;
    const chosen = tight ? changed : [...changed, ...reread];
    const answers = tight ? changedAnswers : [...changedAnswers, ...(yield* readItems(reread))];
    const fresh = new Map<string, ItemNode>();
    const unsettled = new Set<string>();
    for (const [index, { found }] of answers.entries()) {
      const listed = chosen[index]!;
      // A read older than the listing is left for the next poll, which reads it again.
      if (
        found === null ||
        found.kind !== "item" ||
        isLater(listed.node.updatedAt, found.item.updatedAt)
      ) {
        unsettled.add(listed.ref);
      } else {
        fresh.set(listed.ref, found.item);
      }
    }
    return { fresh, unsettled };
  });

/** What the poll reports of one kind of item. */
interface KindReport {
  readonly complete: boolean;
  readonly observations: ReadonlyArray<EntityObservation>;
  readonly retained: ReadonlyArray<RetainedEntity>;
  /** Every ref the kind's searches listed, sent when they were complete and the report is not. */
  readonly listedRefs: ReadonlyArray<string> | undefined;
  /** The details reported as observations, by ref, to keep once the host took them. */
  readonly reported: ReadonlyMap<string, ItemNode>;
}

/**
 * Builds what the poll reports of one kind of item:
 *
 * - an item read this poll is an observation;
 * - an item whose kept details are as new as its listing is retained: it is
 *   listed with its concerns now, and its facts stay as the host has them;
 * - an item with no details, or details older than its listing, is left out.
 *
 * The kind is `complete` only when its searches were, and every item of it
 * was reported up to date. When its searches were complete but the report
 * is not, the report names every listed ref (`listedRefs`).
 */
const buildKindReport = (
  inventory: Inventory,
  cache: EntityDetailCache,
  reads: DetailReads,
  isPullRequest: boolean,
): KindReport => {
  const searchesComplete = isPullRequest
    ? inventory.pullRequestsComplete
    : inventory.issuesComplete;
  let complete = searchesComplete;
  const observations: Array<EntityObservation> = [];
  const retained: Array<RetainedEntity> = [];
  const reported = new Map<string, ItemNode>();
  const refs: Array<string> = [];
  for (const listed of inventory.items) {
    if ((listed.node.__typename === "PullRequest") !== isPullRequest) continue;
    refs.push(listed.ref);
    const fresh = reads.fresh.get(listed.ref);
    const cached = cache.get(listed.ref);
    if (fresh !== undefined) {
      observations.push(buildItemObservation(fresh, inventory.viewerLogin, listed.concerns));
      reported.set(listed.ref, fresh);
    } else if (cached !== undefined && isUpToDate(cached, listed)) {
      retained.push(buildRetainedItem(cached.node, inventory.viewerLogin, listed.concerns));
    } else {
      complete = false;
    }
    if (reads.unsettled.has(listed.ref)) complete = false;
  }
  return {
    complete,
    observations,
    retained,
    listedRefs: searchesComplete && !complete ? refs : undefined,
    reported,
  };
};

/**
 * Searches, reads the details the poll needs, and reports the inventory to
 * the host: the repositories first, because the pull requests and issues
 * are part of them, then the pull requests, then the issues, each kind in
 * one call. Nothing is reported unless every page of every search was read.
 *
 * The details of a kind are kept once its call succeeded. Then the cache
 * forgets the items of each kind whose searches were complete and no longer
 * list them: the host unlisted them, by a complete call or by `listedRefs`.
 */
const reconcileInventory = (
  token: string,
  entities: IngestEntities,
  cache: EntityDetailCache,
): Effect.Effect<void, GraphqlError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const inventory = yield* searchInventory(token);
    const reads = yield* readDetails(token, inventory, cache);
    const now = yield* Clock.currentTimeMillis;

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
    const repositories = new Map<string, RepositoryNode>();
    for (const listed of inventory.items) {
      repositories.set(listed.node.repository.nameWithOwner.toLowerCase(), listed.node.repository);
    }
    yield* entities.reconcile({
      kind: REPOSITORY_KIND,
      complete: true,
      observations: [...repositories.entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .slice(0, MAX_ENTITY_OBSERVATIONS)
        .map(([, node]) => buildRepositoryObservation(node)),
    });
    // Pull requests and issues fit in one call each: a search reads at most 1,000
    // items, so the two pull request searches give at most 2,000 (exactly the
    // host's limit) and the issue search at most 1,000.
    for (const [kind, isPullRequest] of [
      [PULL_REQUEST_KIND, true],
      [ISSUE_KIND, false],
    ] as const) {
      const report = buildKindReport(inventory, cache, reads, isPullRequest);
      yield* entities.reconcile({
        kind,
        complete: report.complete,
        observations: report.observations,
        ...(report.retained.length === 0 ? {} : { retained: report.retained }),
        ...(report.listedRefs === undefined ? {} : { listedRefs: report.listedRefs }),
      });
      keepDetails(cache, report.reported, now, false);
    }

    const listed = new Set(inventory.items.map(({ ref }) => ref));
    for (const ref of [...cache.keys()]) {
      const searchesComplete = ref.startsWith("github:pr:")
        ? inventory.pullRequestsComplete
        : inventory.issuesComplete;
      if (!listed.has(ref) && searchesComplete) cache.delete(ref);
    }
  });

// ---------------------------------------------------------------------------
// Steps 3 and 4: the refresh and the tracked branches
// ---------------------------------------------------------------------------

/**
 * Asks the host which pull requests, issues and repositories it wants read
 * now, reads them, and hands over what was found. A ref GitHub answers with
 * `null` for, or that this plugin cannot read, is reported `inaccessible`,
 * never `deleted`, because GitHub answers the same for a thing that is gone
 * and for one the token lost access to. A failed read reports nothing
 * missing: it fails the poll.
 */
const refreshWantedEntities = (
  token: string,
  entities: IngestEntities,
  cache: EntityDetailCache,
): Effect.Effect<void, GraphqlError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    // Refs the host hands out count as tried, so none are taken that would not be read.
    yield* checkBackgroundBudget("/graphql");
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
    const answers = yield* readTargetsInBatches(
      token,
      readable.map(({ target }) => target),
    );
    const now = yield* Clock.currentTimeMillis;
    const observations: Array<EntityObservation> = [];
    const reported = new Map<string, ItemNode>();
    for (const [index, { found, viewerLogin }] of answers.entries()) {
      const { ref } = readable[index]!;
      if (found === null) {
        missing.push(ref);
        continue;
      }
      if (found.kind === "item") reported.set(ref, found.item);
      observations.push(buildFoundObservation(found, viewerLogin, []));
    }
    if (observations.length > 0) yield* entities.refresh(observations);
    keepDetails(cache, reported, now, true);
    for (const ref of missing) yield* entities.reportMissing(ref, "inaccessible");
  });

/**
 * Asks the host which branches Tasks work on, reads the pull requests whose
 * head is one of them, and hands over what was found, so a pull request that
 * was opened and merged between two polls is still known. Sends no request
 * when the host tracks no branch.
 */
const refreshTrackedBranches = (
  token: string,
  entities: IngestEntities,
  cache: EntityDetailCache,
): Effect.Effect<void, GraphqlError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    // Branches the host hands out count as tried, so none are taken that would not be read.
    yield* checkBackgroundBudget("/graphql");
    const branches = yield* entities.listTrackedBranches(
      GITHUB_REMOTE_PREFIX,
      TRACKED_BRANCHES_PER_POLL,
    );
    const found = yield* readPullRequestsByBranch(token, branches);
    if (found.length === 0) return;
    const now = yield* Clock.currentTimeMillis;
    yield* entities.refresh(
      found.map(({ pullRequest, viewerLogin }) =>
        buildItemObservation(pullRequest, viewerLogin, []),
      ),
    );
    keepDetails(
      cache,
      new Map(found.map(({ pullRequest }) => [buildNodeRef(pullRequest), pullRequest])),
      now,
      true,
    );
  });

/**
 * Polls the `entities` feed once: reports the inventory, then refreshes what
 * the host wants read, then the pull requests of the branches Tasks work on.
 * `cache` holds what earlier polls of the same ingest handle reported.
 *
 * Costs one request per page of each of the three searches, one per batch of
 * 10 details (at most 15), one per batch of 10 wanted refs, and one per 2
 * tracked branches. Fails as `fetchGraphql` fails, and with the host's
 * `PluginError` when it refuses what was reported. The inventory is stored
 * before the refresh starts, so a refresh that fails leaves it in place.
 */
export const pollEntities = (
  token: string,
  entities: IngestEntities,
  cache: EntityDetailCache,
): Effect.Effect<PollResult, GraphqlError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    yield* reconcileInventory(token, entities, cache);
    yield* refreshWantedEntities(token, entities, cache);
    yield* refreshTrackedBranches(token, entities, cache);
    return {};
  });
