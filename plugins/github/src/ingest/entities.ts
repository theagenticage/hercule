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
 *    memory on the ingest handle (`EntityFeedMemory`). It reads, in small
 *    batches, the items that are new or whose last update moved, and then
 *    the open pull requests it read longest ago, a few per poll, because a
 *    check result or a review can change without moving the update time.
 *    It reports what it read as observations, and lists again what did not
 *    change as `retained`, which never overwrites a newer read of the host.
 *    An item that left a complete search while the kind could not be
 *    reported complete is read once more, so its merge or close is seen.
 * 3. The refresh. The host names the pull requests, issues and repositories
 *    it wants read although they are not in the inventory, such as a pull
 *    request that was merged since and so left the `is:open` searches.
 * 4. The tracked branches. The host names the branches that Tasks work on.
 *    A pull request opened and merged between two polls never shows in the
 *    `is:open` searches, so the feed reads the pull requests of those
 *    branches and refreshes them.
 *
 * Steps 2 to 4 share one `ReadBudget`, of which step 2 leaves some for steps
 * 3 and 4. What a poll could not read is left for a later poll and never
 * reported missing. When a step sent requests and every one failed at
 * GitHub's gateway, the poll fails, so a GitHub that fails as a whole never
 * looks healthy.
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
  type RetainedEntity,
} from "@hercule/plugin-host";
import { ISSUE_KIND, PULL_REQUEST_KIND, REPOSITORY_KIND } from "../entity-kinds";
import {
  ChecksCooldowns,
  GITHUB_REMOTE_PREFIX,
  MAX_BRANCH_BATCH,
  MAX_TARGET_BATCH,
  ReadBudget,
  buildFoundObservation,
  buildItemObservation,
  buildRepositoryObservation,
  buildRetainedItem,
  parseRefTarget,
  readInventoryPage,
  readPullRequestsByBranch,
  readTargetsInBatches,
  requireSomeRead,
  type BatchOutcome,
  type EntityConcern,
  type IndexedItemNode,
  type InventoryPage,
  type ItemNode,
  type ReadTarget,
  type RepositoryNode,
} from "../entity-reads";
import { buildItemRef } from "../subject";
import type { GraphqlError } from "./requests";

/** The most refs of one kind the poll asks the host for, and reads, each time. */
const WANTED_REFS_PER_KIND = 25;

/** The most tracked branches the poll asks the host for, and reads, each time. */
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
 * How many of a poll's detail requests the inventory leaves for the refresh
 * and the tracked branches, so a large inventory cannot starve them.
 */
const REQUESTS_KEPT_FOR_REFRESH = 6;

/**
 * How long an item whose read failed at GitHub's gateway, even alone, waits
 * before it is read again, in milliseconds. Without the wait, one item that
 * always fails would take its share of every poll's budget.
 */
const FAILED_READ_WAIT_MILLIS = 5 * 60 * 1000;

// ---------------------------------------------------------------------------
// What the feed keeps between polls
// ---------------------------------------------------------------------------

/** What the feed keeps about one pull request or issue of the inventory between polls. */
interface CachedDetail {
  /** The details read last, or undefined when no read has succeeded yet. */
  readonly node: ItemNode | undefined;
  /** When `node` was read, in milliseconds since the epoch; 0 when it never was. */
  readonly readAt: number;
  /** Until when the item is not read, after a read that failed at GitHub's gateway even alone. */
  readonly failedUntil: number;
}

/**
 * What the `entities` feed keeps in memory on one ingest handle, so a
 * restart or a reopened Connection starts empty and reads every item again:
 *
 * - `details`: the details read last of each item of the inventory, by ref.
 *   Only what GitHub returned is kept; the concerns and the viewer's login
 *   are worked out again each poll, from that poll's search;
 * - `checksCooldowns`: the pull requests and branches read without their
 *   check result for now.
 */
export interface EntityFeedMemory {
  readonly details: Map<string, CachedDetail>;
  readonly checksCooldowns: ChecksCooldowns;
}

/** Creates the empty memory of a newly opened ingest handle. */
export const makeEntityFeedMemory = (): EntityFeedMemory => ({
  details: new Map(),
  checksCooldowns: new ChecksCooldowns(),
});

/** Checks whether an update time is later than another. GitHub writes both the same way, in UTC. */
const isLater = (updatedAt: string, than: string): boolean =>
  Date.parse(updatedAt) > Date.parse(than);

/** Checks whether a read of an item is older than the details kept of it, so it must not be reported. */
const isOlderThanKept = (memory: EntityFeedMemory, ref: string, node: ItemNode): boolean => {
  const kept = memory.details.get(ref)?.node;
  return kept !== undefined && isLater(kept.updatedAt, node.updatedAt);
};

/**
 * Keeps a read of an item that is already in the memory, unless it is older
 * than the details kept. An item not in the memory is left out: only the
 * inventory adds items.
 */
const keepRead = (memory: EntityFeedMemory, ref: string, node: ItemNode, now: number): void => {
  const cached = memory.details.get(ref);
  if (cached === undefined || isOlderThanKept(memory, ref, node)) return;
  memory.details.set(ref, { node, readAt: now, failedUntil: 0 });
};

/** Returns the ref of an item as the signals build it. */
const buildNodeRef = (node: Pick<ItemNode, "__typename" | "number" | "repository">): string =>
  buildItemRef({
    repo: node.repository.nameWithOwner,
    kind: node.__typename === "PullRequest" ? "pr" : "issue",
    number: node.number,
  });

/** Checks whether a ref names a pull request rather than an issue. */
const isPullRequestRef = (ref: string): boolean => ref.startsWith("github:pr:");

/**
 * Logs a warning that some things were left unread this poll, naming the
 * last gateway failure among them, or the budget when none failed.
 */
const warnUnread = <A>(outcome: BatchOutcome<A>, what: string): Effect.Effect<void> => {
  const unread = outcome.reads.filter((read) => read.status !== "read").length;
  return unread === 0
    ? Effect.void
    : Effect.logWarning(
        `The GitHub entities feed left ${String(unread)} ${what} for a later poll: ${
          outcome.lastGatewayFailure?.message ?? "the poll sent as many requests as it may"
        }`,
      );
};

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

/** Checks whether the memory holds the details of a listed item as of its listed update time, or later. */
const isUpToDate = (cached: CachedDetail | undefined, listed: ListedItem): boolean =>
  cached?.node !== undefined && !isLater(listed.node.updatedAt, cached.node.updatedAt);

/** Returns the target that reads a listed item's details. */
const buildDetailTarget = (listed: ListedItem): ReadTarget => ({
  kind: listed.node.__typename === "PullRequest" ? "pr" : "issue",
  repo: listed.node.repository.nameWithOwner.toLowerCase(),
  number: listed.node.number,
});

/**
 * Chooses the items whose details the poll reads, in order:
 *
 * 1. the items with no details yet, or whose listed update time is later than
 *    the details', so a new or changed item is read in the poll that lists it;
 * 2. the open pull requests read longest ago, at most
 *    `PULL_REQUESTS_REREAD_PER_POLL`, so a check result that changed without
 *    moving the update time still shows. A pull request read without its
 *    check result for now waits instead, because its check result is what
 *    fails.
 *
 * An item whose last read failed at GitHub's gateway waits
 * `FAILED_READ_WAIT_MILLIS` before either, so it cannot take every poll's
 * budget.
 */
const chooseItemsToRead = (
  items: ReadonlyArray<ListedItem>,
  memory: EntityFeedMemory,
  now: number,
): ReadonlyArray<ListedItem> => {
  const { details } = memory;
  const ready = items.filter((listed) => (details.get(listed.ref)?.failedUntil ?? 0) <= now);
  const changed = ready.filter((listed) => !isUpToDate(details.get(listed.ref), listed));
  const reread = ready
    .filter(
      (listed) =>
        listed.node.__typename === "PullRequest" &&
        isUpToDate(details.get(listed.ref), listed) &&
        !memory.checksCooldowns.isActive(listed.ref, now),
    )
    .sort((a, b) => details.get(a.ref)!.readAt - details.get(b.ref)!.readAt)
    .slice(0, PULL_REQUESTS_REREAD_PER_POLL);
  return [...changed, ...reread];
};

/** What the poll knows of the inventory's details once it read them. */
interface DetailReads {
  /** The items whose details this poll read and kept: they are reported as observations. */
  readonly fresh: ReadonlySet<string>;
  /** The items this poll could not settle: GitHub answered `null` for them, or their read failed alone. */
  readonly unsettled: ReadonlySet<string>;
}

/**
 * Reads the details the poll needs (`chooseItemsToRead`) into the memory.
 * Fails when every request failed at GitHub's gateway (`requireSomeRead`),
 * before any item is made to wait, and as `readTargetsInBatches` fails.
 */
const readDetails = (
  token: string,
  inventory: Inventory,
  memory: EntityFeedMemory,
  budget: ReadBudget,
): Effect.Effect<DetailReads, GraphqlError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    for (const { ref } of inventory.items) {
      if (!memory.details.has(ref)) {
        memory.details.set(ref, { node: undefined, readAt: 0, failedUntil: 0 });
      }
    }
    const chosen = chooseItemsToRead(inventory.items, memory, now);
    const outcome = yield* readTargetsInBatches(
      token,
      chosen.map(buildDetailTarget),
      budget,
      memory.checksCooldowns,
    );
    yield* requireSomeRead(outcome, "the inventory's details");
    const fresh = new Set<string>();
    const unsettled = new Set<string>();
    for (const [index, read] of outcome.reads.entries()) {
      const { ref } = chosen[index]!;
      if (read.status === "deferred") continue;
      if (read.status === "failed") {
        unsettled.add(ref);
        memory.details.set(ref, {
          ...memory.details.get(ref)!,
          failedUntil: now + FAILED_READ_WAIT_MILLIS,
        });
        continue;
      }
      const { found } = read.value;
      if (found === null || found.kind !== "item") {
        unsettled.add(ref);
        continue;
      }
      if (isOlderThanKept(memory, ref, found.item)) continue;
      keepRead(memory, ref, found.item, now);
      fresh.add(ref);
    }
    return { fresh, unsettled };
  });

/** What the poll reports of one kind of item. */
interface KindReport {
  readonly complete: boolean;
  readonly observations: ReadonlyArray<EntityObservation>;
  readonly retained: ReadonlyArray<RetainedEntity>;
}

/**
 * Builds what the poll reports of the pull requests and of the issues:
 *
 * - an item read this poll is an observation;
 * - an item whose kept details are as new as its listing is retained: it is
 *   listed with its concerns now, and its facts stay as the host has them;
 * - an item with no details, or details older than its listing, is left out.
 *
 * A kind is `complete` only when its searches were, and every item of it was
 * up to date and settled this poll.
 */
const buildKindReports = (
  inventory: Inventory,
  memory: EntityFeedMemory,
  reads: DetailReads,
): { readonly pullRequests: KindReport; readonly issues: KindReport } => {
  const build = (isPullRequest: boolean, searchesComplete: boolean): KindReport => {
    let complete = searchesComplete;
    const observations: Array<EntityObservation> = [];
    const retained: Array<RetainedEntity> = [];
    for (const listed of inventory.items) {
      if ((listed.node.__typename === "PullRequest") !== isPullRequest) continue;
      const cached = memory.details.get(listed.ref);
      const upToDate = isUpToDate(cached, listed);
      if (!upToDate || reads.unsettled.has(listed.ref)) complete = false;
      if (cached?.node === undefined) continue;
      if (reads.fresh.has(listed.ref)) {
        observations.push(
          buildItemObservation(cached.node, inventory.viewerLogin, listed.concerns),
        );
      } else if (upToDate) {
        retained.push(buildRetainedItem(cached.node, inventory.viewerLogin, listed.concerns));
      }
    }
    return { complete, observations, retained };
  };
  return {
    pullRequests: build(true, inventory.pullRequestsComplete),
    issues: build(false, inventory.issuesComplete),
  };
};

/**
 * Reports the inventory to the host: the repositories first, because the
 * pull requests and issues are part of them, then the pull requests, then
 * the issues, each kind in one call.
 */
const reportInventory = (
  inventory: Inventory,
  reports: { readonly pullRequests: KindReport; readonly issues: KindReport },
  entities: IngestEntities,
): Effect.Effect<void, PluginError> =>
  Effect.gen(function* () {
    const repositories = new Map<string, RepositoryNode>();
    for (const listed of inventory.items) {
      repositories.set(listed.node.repository.nameWithOwner.toLowerCase(), listed.node.repository);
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
    for (const [kind, report] of [
      [PULL_REQUEST_KIND, reports.pullRequests],
      [ISSUE_KIND, reports.issues],
    ] as const) {
      yield* entities.reconcile({
        kind,
        complete: report.complete,
        observations: report.observations,
        ...(report.retained.length === 0 ? {} : { retained: report.retained }),
      });
    }
  });

/**
 * Reads again the items the memory holds that a complete search no longer
 * lists, while their kind could not be reported complete. The host keeps
 * such an item listed until a complete report, so it would never ask for it,
 * and a merge or close would go unseen. Each read is refreshed. An item read
 * as closed or merged, or answered with `null`, is forgotten, so it is not
 * read again; one still open is read again next poll.
 */
const refreshDepartedItems = (
  token: string,
  refs: ReadonlyArray<string>,
  entities: IngestEntities,
  memory: EntityFeedMemory,
  budget: ReadBudget,
): Effect.Effect<void, GraphqlError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const due = refs.filter((ref) => (memory.details.get(ref)?.failedUntil ?? 0) <= now);
    const targets = due.flatMap((ref) => {
      const target = parseRefTarget(ref);
      return target === undefined ? [] : [{ ref, target }];
    });
    if (targets.length === 0) return;
    const outcome = yield* readTargetsInBatches(
      token,
      targets.map(({ target }) => target),
      budget,
      memory.checksCooldowns,
    );
    yield* requireSomeRead(outcome, "the items that left the inventory");
    const observations: Array<EntityObservation> = [];
    for (const [index, read] of outcome.reads.entries()) {
      const { ref } = targets[index]!;
      if (read.status === "deferred") continue;
      if (read.status === "failed") {
        memory.details.set(ref, {
          ...memory.details.get(ref)!,
          failedUntil: now + FAILED_READ_WAIT_MILLIS,
        });
        continue;
      }
      const { found, viewerLogin } = read.value;
      if (found === null || found.kind !== "item") {
        memory.details.delete(ref);
        continue;
      }
      if (isOlderThanKept(memory, ref, found.item)) continue;
      observations.push(buildFoundObservation(found, viewerLogin, []));
      if (found.item.state === "OPEN") keepRead(memory, ref, found.item, now);
      else memory.details.delete(ref);
    }
    if (observations.length > 0) yield* entities.refresh(observations);
    yield* warnUnread(outcome, "items that left the inventory");
  });

/**
 * Searches, reads the details the poll needs, and reports the inventory.
 * Nothing is reported unless every page of every search was read. Then, for
 * each kind:
 *
 * - reported complete: the memory forgets the items no longer listed;
 * - its searches complete, but not the report: the items that left the
 *   listing are read again (`refreshDepartedItems`);
 * - its searches incomplete: the memory keeps everything, since an item
 *   may only have been left out of this poll's pages.
 */
const reconcileInventory = (
  token: string,
  entities: IngestEntities,
  memory: EntityFeedMemory,
  budget: ReadBudget,
): Effect.Effect<void, GraphqlError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const inventory = yield* searchInventory(token);
    const reads = yield* readDetails(token, inventory, memory, budget);
    const reports = buildKindReports(inventory, memory, reads);
    yield* reportInventory(inventory, reports, entities);

    const listed = new Set(inventory.items.map(({ ref }) => ref));
    const departed: Array<string> = [];
    for (const ref of [...memory.details.keys()]) {
      if (listed.has(ref)) continue;
      const isPullRequest = isPullRequestRef(ref);
      const report = isPullRequest ? reports.pullRequests : reports.issues;
      const searchesComplete = isPullRequest
        ? inventory.pullRequestsComplete
        : inventory.issuesComplete;
      if (report.complete) memory.details.delete(ref);
      else if (searchesComplete) departed.push(ref);
    }
    yield* refreshDepartedItems(token, departed, entities, memory, budget);
  });

// ---------------------------------------------------------------------------
// Steps 3 and 4: the refresh and the tracked branches
// ---------------------------------------------------------------------------

/**
 * Asks the host which pull requests, issues and repositories it wants read
 * now, reads them, and hands over what was found. Asks for no more than the
 * budget left can read, and asks nothing when it can read nothing, because
 * the host moves its rotation on for whatever it hands out.
 *
 * - A ref GitHub answers with `null` for, or that this plugin cannot read,
 *   is reported `inaccessible`, never `deleted`, because GitHub answers the
 *   same for a thing that is gone and for one the token lost access to.
 * - A ref left unread, because its read failed at GitHub's gateway or the
 *   budget was spent, is not reported: the host offers it again in its turn.
 * - A read older than the details the memory keeps is not reported.
 */
const refreshWantedEntities = (
  token: string,
  entities: IngestEntities,
  memory: EntityFeedMemory,
  budget: ReadBudget,
): Effect.Effect<void, GraphqlError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const sendable = budget.countSendable();
    if (sendable === 0) return;
    // Half of what is left, shared by the three kinds; the rest is the branches'.
    const perKind = Math.min(
      WANTED_REFS_PER_KIND,
      Math.max(1, Math.floor((Math.ceil(sendable / 2) * MAX_TARGET_BATCH) / 3)),
    );
    const refs: Array<string> = [];
    for (const kind of [PULL_REQUEST_KIND, ISSUE_KIND, REPOSITORY_KIND]) {
      refs.push(...(yield* entities.listWanted(kind, perKind)));
    }
    const missing: Array<string> = [];
    const readable: Array<{ readonly ref: string; readonly target: ReadTarget }> = [];
    for (const ref of refs) {
      const target = parseRefTarget(ref);
      if (target === undefined) missing.push(ref);
      else readable.push({ ref, target });
    }
    const outcome = yield* readTargetsInBatches(
      token,
      readable.map(({ target }) => target),
      budget,
      memory.checksCooldowns,
    );
    yield* requireSomeRead(outcome, "the wanted things");
    const now = yield* Clock.currentTimeMillis;
    const observations: Array<EntityObservation> = [];
    for (const [index, read] of outcome.reads.entries()) {
      if (read.status !== "read") continue;
      const { ref } = readable[index]!;
      const { found, viewerLogin } = read.value;
      if (found === null) {
        missing.push(ref);
        continue;
      }
      if (found.kind === "item") {
        if (isOlderThanKept(memory, ref, found.item)) continue;
        keepRead(memory, ref, found.item, now);
      }
      observations.push(buildFoundObservation(found, viewerLogin, []));
    }
    if (observations.length > 0) yield* entities.refresh(observations);
    for (const ref of missing) yield* entities.reportMissing(ref, "inaccessible");
    yield* warnUnread(outcome, "wanted things");
  });

/**
 * Asks the host which branches Tasks work on, reads the pull requests whose
 * head is one of them, and hands over what was found, so a pull request that
 * was opened and merged between two polls is still known. Asks for no more
 * branches than the budget left can read, and asks nothing when it can read
 * nothing. A read older than the details the memory keeps is not reported.
 */
const refreshTrackedBranches = (
  token: string,
  entities: IngestEntities,
  memory: EntityFeedMemory,
  budget: ReadBudget,
): Effect.Effect<void, GraphqlError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const sendable = budget.countSendable();
    if (sendable === 0) return;
    const branches = yield* entities.listTrackedBranches(
      GITHUB_REMOTE_PREFIX,
      Math.min(TRACKED_BRANCHES_PER_POLL, sendable * MAX_BRANCH_BATCH),
    );
    const { found, outcome } = yield* readPullRequestsByBranch(
      token,
      branches,
      budget,
      memory.checksCooldowns,
    );
    yield* requireSomeRead(outcome, "the tracked branches");
    const now = yield* Clock.currentTimeMillis;
    const observations: Array<EntityObservation> = [];
    for (const { pullRequest, viewerLogin } of found) {
      const ref = buildNodeRef(pullRequest);
      if (isOlderThanKept(memory, ref, pullRequest)) continue;
      keepRead(memory, ref, pullRequest, now);
      observations.push(buildItemObservation(pullRequest, viewerLogin, []));
    }
    if (observations.length > 0) yield* entities.refresh(observations);
    yield* warnUnread(outcome, "tracked branches");
  });

/**
 * Polls the `entities` feed once: reports the inventory, then refreshes what
 * the host wants read, then the pull requests of the branches Tasks work on.
 * `memory` is what earlier polls of the same ingest handle kept.
 *
 * Costs one request per page of each of the three searches, and at most
 * `DETAIL_REQUESTS_PER_POLL` more for the details, the refresh and the
 * branches. Fails as `fetchGraphql` fails, when every request of a step
 * failed at GitHub's gateway, and with the host's `PluginError` when it
 * refuses what was reported. The inventory is stored before the refresh
 * starts, so a refresh that fails leaves it in place.
 */
export const pollEntities = (
  token: string,
  entities: IngestEntities,
  memory: EntityFeedMemory,
): Effect.Effect<PollResult, GraphqlError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const budget = ReadBudget.create(DETAIL_REQUESTS_PER_POLL, GATEWAY_FAILURES_PER_POLL);
    yield* reconcileInventory(token, entities, memory, budget.keeping(REQUESTS_KEPT_FOR_REFRESH));
    yield* refreshWantedEntities(token, entities, memory, budget);
    yield* refreshTrackedBranches(token, entities, memory, budget);
    return {};
  });
