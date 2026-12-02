/**
 * The followed items: issues and pull requests outside the watch list that
 * the `repos` feed reads one by one, so what happens on them still emits.
 * An item is followed while it is one of these:
 *
 * - one of the user's own open pull requests, in any repository, so changes
 *   requested on it reach the user;
 * - an open pull request that asks the user or one of their teams for a
 *   review, in any repository, found by search, so the request reaches the
 *   user even when GitHub's notification inbox does not hold it;
 * - the thread of an open signal from this Connection, so the event that
 *   ends the signal is seen, such as the user's review or a merge;
 * - an item the `notifications` feed saw news on since the last poll, such
 *   as a review request or a mention in a repository nobody watches.
 *
 * An item in a watched repository is not followed: the watch list's own
 * poll covers it, and one fact is found by one poll.
 *
 * Each item is read in three steps:
 *
 * 1. `GET /repos/{o}/{r}/issues/{n}` with the last ETag. A 304 means nothing
 *    changed, costs no quota, and ends the read.
 *    A 403, 404 or 410 means the item is gone for the token: the read ends,
 *    and the hint that named it is used up.
 * 2. Otherwise, everything at or after the item's `since` is emitted: its
 *    comments (`.../issues/{n}/comments?since=`), for a pull request its
 *    reviews, the review requests and the assignments in its history, for an
 *    issue its assignments, as the watched repositories emit them
 *    (`activity.ts`), and a close or merge. Each
 *    listing is read newest first and stops at a page limit; a listing that
 *    has more since `since` than the limit allows logs a warning, because
 *    what it did not read is never emitted.
 * 3. `since` moves forward to the item's `updated_at`, and never back: an
 *    item recorded one second after its `updated_at` stays recorded there.
 *
 * An item a search for pull requests found is not read at all when the
 * `updated_at` the search returned is at or before the item's settled time
 * and no notification hint waits on it: nothing happened on it since. It
 * sends no request and does not count toward the poll's limits, so a pull
 * request newly asking for a review is never queued behind many unchanged
 * ones. An item is settled at its `updated_at` when it is recorded, and at
 * the search's time for it when a read answers 304. A read that finds
 * changes unsettles it: GitHub counts whole seconds, so the next poll sends
 * one conditional request to see that nothing more happened in that second.
 *
 * Where `since` starts on an item's first read depends on why it is
 * followed:
 *
 * - for a notification, at the notifications feed's cursor before the news;
 * - for an open signal, when the signal was raised;
 * - for a pull request the search for review requests found, when it last
 *   asked the user or one of their teams, found in its history
 *   (`findLastReviewRequestTime`), so the request is emitted. When the history
 *   shows no such request, the item is recorded one second after its
 *   `updated_at`, emits nothing, and a warning is logged;
 * - for an own pull request, one second after its `updated_at`: it is
 *   recorded and emits nothing, as a newly watched repository baselines.
 *
 * The first poll that searches for review requests on a Connection records
 * every pull request it finds in the same way as an own pull request, so a
 * Connection's first sync emits no review request that was already waiting.
 * When an item is followed for several reasons, a notification or an open
 * signal wins over the search for review requests, which wins over the
 * search for own pull requests.
 * A notification's hint from before an item's stored `since` moves `since`
 * back to the hint and drops the ETag, so the news it names is read.
 *
 * One poll reads at most `MAX_FOLLOWED_ITEMS_PER_POLL` items, in turn, and
 * starts none once it has sent `MAX_FOLLOWED_REQUESTS_PER_POLL` requests. It
 * logs a warning naming how many it left for the next poll.
 */
import { Effect, Option, Schema } from "effect";
import type * as HttpClient from "effect/http/HttpClient";
import { PluginError, type IngestContext, type KeyValueStore } from "@hercule/plugin-host";
import { isUserAccount, type GithubIdentity } from "../identity";
import {
  buildItemEvent,
  buildItemPlace,
  buildItemRef,
  parseItemRef,
  type GithubItem,
} from "../subject";
import {
  emitCommentEvents,
  emitNewReviews,
  emitHistoryEvents,
  emitInTimeOrder,
  fetchPull,
  findLastReviewRequestTime,
  isAtOrAfter,
  type ActivityPoll,
} from "./activity";
import { ListedComment, ListedIssue } from "./feed-objects";
import {
  fetchOwnOpenPullRequests,
  fetchOpenPullRequestsAskingForUserReview,
} from "./pull-searches";
import { decodeGithubValue, fetchFeedResponse, type FeedError } from "../github-client";
import { countRequests, fetchNewestItems, readGithubObject, truncateRaw } from "./requests";
import { orderFromLastPolled, readFeedState } from "./state";

/** The prefix of each followed item's state key, such as `followed/github:pr:acme/webshop#1293`. */
const ITEM_PREFIX = "followed/";

/** The key of the items the notifications feed saw news on, which the next poll reads. */
const HINTS_KEY = "followed-hints";

/** The key of the last item read, where the next poll's turn starts after. */
const LAST_READ_KEY = "followed-last-read";

/** The key set once the pull requests found by the search for review requests have been recorded without emitting. */
const REVIEW_REQUESTS_BASELINED_KEY = "review-requests-baselined";

/**
 * How many followed items one poll reads. An item that did not change costs
 * one free 304. A changed one costs about four requests: the item, its
 * comments, its history, and for a pull request its reviews, each one page
 * when nothing much happened.
 */
export const MAX_FOLLOWED_ITEMS_PER_POLL = 20;

/**
 * How many requests the followed items may send in one poll before no
 * further item is started. The item being read when the count is reached
 * still finishes, at most 21 more requests: 3 pages of history to find a
 * review request, the item, 3 pages of comments, 3 of reviews, 10 of history
 * and the pull request. With the two searches counted, a poll sends at most
 * 100 requests here, about 50 seconds.
 * Exported for the tests.
 */
export const MAX_FOLLOWED_REQUESTS_PER_POLL = 80;

/** The most requests one read of an item sends for its comments, 100 a page, read newest first. */
const MAX_COMMENT_PAGES = 3;

/** What is kept between polls for one followed item. */
const FollowedItemState = Schema.Struct({
  /** Activity at or after this ISO 8601 time is new. */
  since: Schema.String,
  /** The ETag of the last read of the item, sent back as `If-None-Match`. */
  etag: Schema.optionalKey(Schema.String),
  /**
   * An `updated_at` the item is known to hold nothing unread at, as ISO 8601:
   * the time it was recorded at, or the search's time for it when a read
   * answered 304. A search that finds the item at or before it is not read
   * again. Absent after a read that found changes: GitHub counts whole
   * seconds, so a second change in the same second would not move
   * `updated_at`, and the next read's ETag must show there was none.
   */
  settledUpdatedAt: Schema.optionalKey(Schema.String),
});

type FollowedItemState = Schema.Schema.Type<typeof FollowedItemState>;

/** The items the notifications feed saw news on: each item's ref, and the time its news is new from. */
const FollowedHints = Schema.Record(Schema.String, Schema.String);

/** Returns the earlier of two ISO 8601 timestamps. */
const pickEarlier = (left: string, right: string): string =>
  Date.parse(right) < Date.parse(left) ? right : left;

/** Returns the later of two ISO 8601 timestamps. */
const pickLater = (left: string, right: string): string =>
  Date.parse(right) > Date.parse(left) ? right : left;

/**
 * Records that the notifications feed saw news on an issue or a pull
 * request, new from `since`, so the next `repos` poll reads it. An item that
 * already has a hint keeps the earlier time.
 */
export const recordFollowedHints = (
  store: KeyValueStore,
  hints: ReadonlyArray<{ readonly ref: string; readonly since: string }>,
): Effect.Effect<void, PluginError> =>
  Effect.gen(function* () {
    if (hints.length === 0) return;
    const stored = Option.getOrElse(
      yield* readFeedState(store, HINTS_KEY, FollowedHints),
      () => ({}),
    );
    const next: Record<string, string> = { ...stored };
    for (const { ref, since } of hints) {
      const known = next[ref];
      next[ref] = known === undefined ? since : pickEarlier(known, since);
    }
    yield* store.set(HINTS_KEY, next);
  });

/**
 * What the first read of a followed item does, from the reason that knows
 * the most to the one that knows the least:
 *
 * - `emit`: emits what happened at or after `start`, as for a notification
 *   or an open signal;
 * - `find-review-request`: emits from the newest review request to the user in the
 *   item's history, or records the item at `start` when there is none, as
 *   for a pull request the search for review requests found;
 * - `baseline`: records the item at `start` and emits nothing, as for an own
 *   pull request.
 */
const FIRST_READS = ["emit", "find-review-request", "baseline"] as const;

type FirstRead = (typeof FIRST_READS)[number];

/** Why one item is followed: what its first read does, and from when. */
interface FollowedItem {
  readonly item: Pick<GithubItem, "repo" | "kind" | "number">;
  readonly firstRead: FirstRead;
  /** The time activity is new from, or the item is recorded at, on its first read. */
  readonly start: string;
  /**
   * The item's `updated_at` as a search for pull requests returned it, when
   * one did. An item whose stored `since` is at or after it has not changed
   * since its last read, so it is not read.
   */
  readonly knownUpdatedAt?: string;
}

/**
 * Adds one item to the followed set. When it is already there for another
 * reason, the reason earlier in `FIRST_READS` wins. Of two `emit` reasons
 * the earlier start wins, so nothing either reason would emit is skipped. Of
 * two `baseline` reasons the later start wins, so nothing that happened
 * before either baseline is emitted.
 */
const addFollowedItem = (followed: Map<string, FollowedItem>, next: FollowedItem): void => {
  const ref = buildItemRef(next.item);
  const known = followed.get(ref);
  let merged = next;
  if (known !== undefined) {
    if (FIRST_READS.indexOf(next.firstRead) >= FIRST_READS.indexOf(known.firstRead)) {
      merged = known;
      if (known.firstRead === "emit" && next.firstRead === "emit") {
        merged = { ...known, start: pickEarlier(known.start, next.start) };
      } else if (known.firstRead === "baseline" && next.firstRead === "baseline") {
        merged = { ...known, start: pickLater(known.start, next.start) };
      }
    }
    const knownUpdatedAt =
      known.knownUpdatedAt === undefined
        ? next.knownUpdatedAt
        : next.knownUpdatedAt === undefined
          ? known.knownUpdatedAt
          : pickLater(known.knownUpdatedAt, next.knownUpdatedAt);
    if (knownUpdatedAt !== undefined) merged = { ...merged, knownUpdatedAt };
  }
  followed.set(ref, merged);
};

/** Returns one second after an ISO 8601 time: what GitHub, counting whole seconds, has strictly after it. */
const addOneSecond = (time: string): string => new Date(Date.parse(time) + 1000).toISOString();

/**
 * The statuses that say a followed item is gone for the token: deleted, moved
 * out of reach, or in a repository the token may no longer read. A rate
 * limit's 403 is told apart before these are looked at.
 */
const GONE_STATUSES = [403, 404, 410];

/**
 * Reads one followed item and emits what happened on it at or after
 * `stored.since`, as the header comment describes. Returns the item's new
 * state, or `Option.none()` when GitHub answers that the item is gone
 * (`GONE_STATUSES`), which is logged. Fails as `fetchFeedResponse` fails,
 * and with a `PluginError` when GitHub returns an object without the fields
 * read.
 */
const readFollowedItem = (
  poll: ActivityPoll,
  number: number,
  stored: FollowedItemState,
  knownUpdatedAt: string | undefined,
): Effect.Effect<Option.Option<FollowedItemState>, FeedError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const path = `/repos/${poll.repo}/issues/${String(number)}`;
    const response = yield* fetchFeedResponse(
      {
        method: "GET",
        path,
        token: poll.token,
        ...(stored.etag === undefined ? {} : { etag: stored.etag }),
      },
      GONE_STATUSES,
    );
    if (GONE_STATUSES.includes(response.status)) {
      yield* Effect.logWarning(
        `GitHub answered ${String(response.status)} for ${buildItemPlace({ repo: poll.repo, number })}, which the GitHub repos feed followed outside the watch list. The item is deleted or hidden from the Connection's account, so the feed stops reading it for the notification that named it.`,
      );
      return Option.none();
    }
    // Unchanged since the last read, so nothing up to the search's time for it is unread.
    if (response.status === 304) {
      return Option.some(
        knownUpdatedAt === undefined ? stored : { ...stored, settledUpdatedAt: knownUpdatedAt },
      );
    }
    const body = yield* readGithubObject(response.body, "an issue");
    const issue = yield* decodeGithubValue(ListedIssue, body, "an issue");
    const item: GithubItem = {
      repo: poll.repo,
      kind: issue.pull_request === undefined ? "issue" : "pr",
      number,
      title: issue.title,
      ...(issue.user === null ? {} : { author: issue.user.login }),
      state: issue.state,
    };
    const since = stored.since;

    const comments = yield* fetchNewestItems(
      {
        method: "GET",
        path: `${path}/comments`,
        token: poll.token,
        query: { since, per_page: "100" },
      },
      MAX_COMMENT_PAGES,
      (items) => {
        const oldest = items[0]?.["created_at"];
        return typeof oldest !== "string" || isAtOrAfter(oldest, since);
      },
    );
    if (comments.truncated) {
      yield* Effect.logWarning(
        `The GitHub plugin read only the newest comments of ${buildItemPlace(item)}: older ones since the last poll were not emitted.`,
      );
    }
    for (const raw of comments.items) {
      const comment = yield* decodeGithubValue(ListedComment, raw, "a comment");
      if (isAtOrAfter(comment.created_at, since)) {
        yield* emitCommentEvents(poll, item, comment, raw);
      }
    }

    if (item.kind === "pr") {
      yield* emitNewReviews(poll, item, since, isUserAccount(poll.identity, issue.user));
    }
    // An issue's history is read too, for an assignment or an unassignment:
    // an open `github/assigned` signal on an issue ends with one.
    yield* emitHistoryEvents(poll, item, since, fetchPull(poll, number));

    if (
      issue.state === "closed" &&
      issue.closed_at !== null &&
      isAtOrAfter(issue.closed_at, since)
    ) {
      // The same keys as the watched repositories' diff, so a fact both
      // find is written once.
      const place = buildItemPlace(item);
      const closer = issue.closed_by?.login ?? null;
      const mergedAt = issue.pull_request?.merged_at ?? null;
      yield* poll.emit(
        buildItemEvent(
          item,
          mergedAt === null
            ? {
                kind: `github.${item.kind}.closed`,
                dedupKey: `${item.kind}.closed:${place}:${issue.closed_at}`,
                occurredAt: issue.closed_at,
                title:
                  closer === null
                    ? `${item.kind === "pr" ? "Pull request" : "Issue"} ${place} was closed`
                    : `${closer} closed ${place}`,
                author: closer,
                raw: truncateRaw(body),
              }
            : {
                kind: "github.pr.merged",
                dedupKey: `pr.merged:${place}`,
                occurredAt: mergedAt,
                title:
                  closer === null
                    ? `Pull request ${place} was merged`
                    : `${closer} merged ${place}`,
                author: closer,
                raw: truncateRaw(body),
              },
        ),
      );
    }

    return Option.some({
      since: pickLater(since, issue.updated_at),
      ...(response.etag === undefined ? {} : { etag: response.etag }),
    });
  });

/**
 * Removes the hints a poll used up from the stored hints. `hintsAtStart` are
 * the hints the poll started with, and `used` the refs of those it used up.
 * A hint the notifications feed recorded or moved to an earlier time while
 * the poll ran is news the poll did not read, so it stays. Writes nothing
 * when no hint was used up.
 */
const removeUsedHints = (
  store: KeyValueStore,
  hintsAtStart: Readonly<Record<string, string>>,
  used: ReadonlySet<string>,
): Effect.Effect<void, PluginError> =>
  Effect.gen(function* () {
    if (used.size === 0) return;
    const stored = yield* readFeedState(store, HINTS_KEY, FollowedHints);
    if (Option.isNone(stored)) return;
    const remaining = Object.fromEntries(
      Object.entries(stored.value).filter(
        ([ref, since]) => !(used.has(ref) && hintsAtStart[ref] === since),
      ),
    );
    if (Object.keys(remaining).length === 0) yield* store.delete(HINTS_KEY);
    else yield* store.set(HINTS_KEY, remaining);
  });

/** Checks whether two states of a followed item are the same, so the stored one need not be written again. */
const isSameItemState = (left: FollowedItemState, right: FollowedItemState): boolean =>
  left.since === right.since &&
  left.etag === right.etag &&
  left.settledUpdatedAt === right.settledUpdatedAt;

/**
 * Reads the followed items in turn and emits what happened on them. One
 * poll reads at most `MAX_FOLLOWED_ITEMS_PER_POLL` items, and starts no
 * further item once it has sent `MAX_FOLLOWED_REQUESTS_PER_POLL` requests;
 * the next poll starts with the item after the last one read. The events of
 * one item are emitted oldest first (`emitInTimeOrder`). The state of an
 * item no longer followed is deleted.
 *
 * A hint from the notifications feed is used up when its item is read, when
 * GitHub answers that the item is gone, or when the item is not followed
 * after all because its repository is watched. It stays for the next poll
 * when the item was not reached. An item whose read fails, for any reason,
 * gets a hint at the `since` it was read from: the failed read emitted
 * nothing (`emitInTimeOrder`), so the next poll reads it again, followed or
 * not. A failed look in a pull request's history for when it asked the user
 * for a review (`findLastReviewRequestTime`) records neither a hint nor a
 * state, so the next poll's search finds the pull request and looks again.
 *
 * One item failing with a `PluginError` is logged as a warning and does not
 * stop the others: an item outside the watch list is not something the user
 * set up, so it must not set the Connection to `error`. Fails with an
 * `AuthError` when GitHub rejects the token, and with `GithubRateLimited` on
 * a rate limit. The items read before it keep their new state, and the turn
 * and the used-up hints are saved all the same.
 */
export const pollFollowedItems = (
  token: string,
  context: Pick<IngestContext, "emit" | "state" | "openSignals">,
  watchList: ReadonlyArray<string>,
  identity: GithubIdentity,
  teams: ReadonlySet<string>,
): Effect.Effect<void, FeedError, HttpClient.HttpClient> =>
  countRequests((sent) =>
    Effect.gen(function* () {
      const store = context.state;
      const followed = new Map<string, FollowedItem>();
      for (const own of yield* fetchOwnOpenPullRequests(token)) {
        addFollowedItem(followed, {
          item: { repo: own.repo, kind: "pr", number: own.number },
          firstRead: "baseline",
          start: addOneSecond(own.updatedAt),
          knownUpdatedAt: own.updatedAt,
        });
      }
      const reviewRequestsBaselined = Option.isSome(
        yield* readFeedState(store, REVIEW_REQUESTS_BASELINED_KEY, Schema.Literal(true)),
      );
      for (const found of yield* fetchOpenPullRequestsAskingForUserReview(token)) {
        addFollowedItem(followed, {
          item: { repo: found.repo, kind: "pr", number: found.number },
          firstRead: reviewRequestsBaselined ? "find-review-request" : "baseline",
          start: addOneSecond(found.updatedAt),
          knownUpdatedAt: found.updatedAt,
        });
      }
      for (const signal of yield* context.openSignals()) {
        const item = parseItemRef(signal.threadRef);
        if (item !== undefined)
          addFollowedItem(followed, { item, firstRead: "emit", start: signal.raisedAt });
      }
      const hints: Readonly<Record<string, string>> = Option.getOrElse(
        yield* readFeedState(store, HINTS_KEY, FollowedHints),
        () => ({}),
      );
      const watched = new Set(watchList);
      // The refs of the hints used up. A hint is used up only by what this
      // poll did with it, so a poll stopped by a rate limit keeps the rest.
      const usedHints = new Set<string>();
      for (const [ref, since] of Object.entries(hints)) {
        const item = parseItemRef(ref);
        // A hint the plugin cannot parse, or one in a repository the watch list's poll covers, is not read here.
        if (item === undefined || watched.has(item.repo)) usedHints.add(ref);
        else addFollowedItem(followed, { item, firstRead: "emit", start: since });
      }
      for (const [ref, { item }] of followed) {
        if (watched.has(item.repo)) followed.delete(ref);
      }

      const keys = yield* store.list();
      for (const key of keys) {
        if (key.startsWith(ITEM_PREFIX) && !followed.has(key.slice(ITEM_PREFIX.length))) {
          yield* store.delete(key);
        }
      }

      // The items to record are recorded before any item is read, and only
      // then is the search for review requests marked as baselined. A read
      // that fails with a rate limit then cannot leave a search result
      // unrecorded, which the next poll would emit the waiting request of.
      const storedKeys = new Set(keys);
      const recorded = new Set<string>();
      for (const [ref, { firstRead, start, knownUpdatedAt }] of followed) {
        const key = `${ITEM_PREFIX}${ref}`;
        if (firstRead !== "baseline" || storedKeys.has(key)) continue;
        yield* store.set(key, {
          since: start,
          ...(knownUpdatedAt === undefined ? {} : { settledUpdatedAt: knownUpdatedAt }),
        });
        recorded.add(ref);
      }
      if (!reviewRequestsBaselined) yield* store.set(REVIEW_REQUESTS_BASELINED_KEY, true);

      let lastRead: string | undefined;
      // Saved after the loop even when a rate limit stops it, so the turn
      // moves on and the hints used so far are not read again. The hints
      // key decoded when the poll started, so reading it again here fails
      // only by a defect.
      const saveProgress = Effect.gen(function* () {
        if (lastRead !== undefined) yield* store.set(LAST_READ_KEY, lastRead);
        yield* removeUsedHints(store, hints, usedHints);
      });

      const order = orderFromLastPolled(
        [...followed.keys()].filter((ref) => !recorded.has(ref)),
        Option.getOrUndefined(yield* readFeedState(store, LAST_READ_KEY, Schema.String)),
      );
      let read = 0;
      let waiting = 0;
      yield* Effect.gen(function* () {
        for (const ref of order) {
          const { item, firstRead, start, knownUpdatedAt } = followed.get(ref)!;
          const key = `${ITEM_PREFIX}${ref}`;
          const stored = yield* readFeedState(store, key, FollowedItemState);
          // The search finds it where it was settled: reading it would send
          // a request and find nothing new.
          const settled = Option.getOrUndefined(stored)?.settledUpdatedAt;
          if (
            settled !== undefined &&
            hints[ref] === undefined &&
            knownUpdatedAt !== undefined &&
            Date.parse(knownUpdatedAt) <= Date.parse(settled)
          ) {
            continue;
          }
          const spent = read > 0 && sent() >= MAX_FOLLOWED_REQUESTS_PER_POLL;
          if (read === MAX_FOLLOWED_ITEMS_PER_POLL || spent) {
            waiting += 1;
            continue;
          }
          read += 1;
          const poll: ActivityPoll = {
            repo: item.repo,
            token,
            emit: context.emit,
            identity,
            teams,
          };
          const next = yield* Effect.gen(function* () {
            let state: FollowedItemState;
            if (Option.isSome(stored)) {
              // A hint from before the stored `since` is news the item's
              // last read did not cover, such as a mention on an own pull
              // request that was recorded after it. The read goes back to
              // the hint, without the ETag, whose 304 would hide that news.
              // An open signal's start does not do this: it is earlier than
              // `since` after every first read.
              const hint = hints[ref];
              state =
                hint !== undefined && Date.parse(hint) < Date.parse(stored.value.since)
                  ? { since: hint }
                  : stored.value;
            } else if (firstRead === "emit") {
              state = { since: start };
            } else {
              // Only a `find-review-request` item gets here: a `baseline`
              // item without state was recorded before the loop. A failed
              // lookup records nothing, so the next poll's search finds the
              // item and looks again.
              const requestedAt = yield* findLastReviewRequestTime(poll, item.number);
              if (requestedAt === undefined) {
                yield* Effect.logWarning(
                  `The GitHub repos feed found ${buildItemPlace(item)} by searching for review requests to the Connection's account, but the newest entries of its history hold no review request to the account or one of its teams. Its request is not emitted; what happens on it from now on is.`,
                );
                return Option.some({ since: start });
              }
              state = { since: requestedAt };
            }
            return yield* emitInTimeOrder(poll, (held) =>
              readFollowedItem(held, item.number, state, knownUpdatedAt),
            ).pipe(
              // A failed read emits nothing, so the next poll must read the
              // item again from the same `since`. A hint makes sure of that
              // even for an item followed for another reason, such as an
              // own pull request that is closed before the next poll and so
              // drops out of the search.
              Effect.tapError(() => recordFollowedHints(store, [{ ref, since: state.since }])),
            );
          }).pipe(
            Effect.catchIf(
              (error): error is PluginError => error instanceof PluginError,
              (error) =>
                Effect.as(
                  Effect.logWarning(
                    `The GitHub repos feed could not read ${buildItemPlace(item)}, which it follows outside the watch list, and tries again at the next poll: ${error.message}`,
                  ),
                  undefined,
                ),
            ),
          );
          lastRead = ref;
          if (next === undefined) continue;
          usedHints.add(ref);
          const unchanged =
            Option.isNone(next) ||
            (Option.isSome(stored) && isSameItemState(stored.value, next.value));
          if (!unchanged) yield* store.set(key, next.value);
        }
      }).pipe(Effect.ensuring(Effect.orDie(saveProgress)));

      if (waiting > 0) {
        yield* Effect.logWarning(
          `The GitHub repos feed follows ${String(followed.size)} issues and pull requests outside the watch list and reads at most ${String(MAX_FOLLOWED_ITEMS_PER_POLL)}, or ${String(MAX_FOLLOWED_REQUESTS_PER_POLL)} requests' worth, per poll, so ${String(waiting)} wait for the next poll. Their events arrive late, not never.`,
        );
      }
    }),
  );
