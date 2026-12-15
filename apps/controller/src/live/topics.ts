/**
 * Live Topics: the subscriptions of the clients watching each topic, and the
 * messages pushed to them after a transaction commits.
 *
 * Each subscription has one queue, grouped by topic. A subscription lasts as
 * long as the caller's scope, and is removed when that scope closes. That
 * happens both when the client ends its stream and when the socket drops, so
 * a closed connection leaves nothing behind.
 *
 * The two kinds of topic are pushed differently:
 *
 * - A mutable topic carries no records, only the news that some records
 *   changed. A burst of changes is collected for a short window and sent as
 *   one message per kind of change. So a screen refetches once for three
 *   creates instead of three times, and the window is too short for anyone
 *   to notice. Changes that come in a steady stream while an agent works, a
 *   subagent's progress and a session's Token Usage, are collected for a
 *   longer window instead, so a busy session costs each client at most one
 *   refetch per record per second. So are the changes to a Task's card that
 *   a working agent causes. A subscription's first message is sent
 *   at once, with no window: it says that every record may have changed.
 * - A log topic carries the records themselves. A commit only signals that
 *   the log grew, never which rows. Each follower then reads forward from its
 *   own position, so records arrive in log order, never twice, and the replay
 *   at the start is the same read as every push after it. The first message
 *   sets the client's position, even when it missed nothing; after that it
 *   gets one delta per entry.
 *
 * A subscriber that stops reading is ended instead of queued for without
 * limit. It can subscribe again, and a log subscriber can pass the last
 * cursor it received to continue where it stopped.
 */
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import {
  createCapExceededError,
  createInternalError,
  createNotFoundError,
  createValidationError,
  buildSessionStreamTopic,
  buildSessionTapTopic,
  buildSubagentStreamTopic,
  buildSubagentTapTopic,
  type CapExceeded,
  type Delta,
  type Event,
  type Internal,
  type InvalidateKind,
  type LiveMessage,
  type LiveTopic,
  type MutableLiveTopic,
  type NotFound,
  type TapItem,
  type TranscriptRow,
  type Unauthenticated,
  type Validation,
} from "@hercule/contract";
import type { SubagentId } from "@hercule/protocol";
import { AfterCommit, RecordChanges, RecordChangesLayer, type Change } from "../db";
import { readEventsAfter, readLogHead } from "../events";
import { agentExists, readTranscriptHead, readTranscriptRowsAfter } from "../sessions";

/**
 * How long a burst of record changes is collected before it is sent, in
 * milliseconds. Long enough that a workflow touching a dozen tasks causes one
 * refetch, short enough that a person clicking a button sees the result as
 * immediate. Exported because tests that watch a push have to wait longer than
 * this, and a copy of the number would make them flaky when this one changes.
 */
export const COALESCE_WINDOW_MS = 50;

/**
 * How long the changes of a slow-paced record are collected before they are
 * sent, in milliseconds: the `subagent` topic, a session whose only change is
 * its Token Usage, and a Task whose card an agent changed. All three change
 * with almost every event a working agent reports, and a client that refetched each time would read the same
 * record many times a second. Exported for the same reason as
 * `COALESCE_WINDOW_MS`.
 */
export const SLOW_COALESCE_WINDOW_MS = 1000;

/**
 * How many messages may wait for one subscriber before the controller ends
 * the subscription. A client that stops reading is either gone or too slow to
 * catch up, and either way buffering for it costs memory the controller cannot
 * reclaim. The subscription ends, and the client can subscribe again. For a
 * log topic it passes the last cursor it received, so it misses nothing.
 */
const SUBSCRIPTION_CAP = 1000;

/**
 * How many bytes may wait for one subscriber before the controller ends the
 * subscription, 8 MiB. It bounds the memory a stalled client can hold on a
 * busy session, which the message count alone does not: a message has no size
 * limit. The size of a message is a number of bytes, counted like this:
 *
 * - a log entry weighs the size of its stored JSON text, which the database
 *   reports, so the entry is not encoded again;
 * - a tap weighs the UTF-8 size of its delta text, because the runner splits
 *   large output into deltas of about 2 MiB and a thousand of them waiting
 *   would hold gigabytes;
 * - an invalidate weighs nothing: it is small, and a burst of changes is
 *   collected into one.
 *
 * For scale, the runner's own frame limit is 2 MiB, and t3code uses the same
 * 8 MiB. A message offered to an empty queue is always accepted, however
 * large, so one big event can never block a subscription for good.
 */
const SUBSCRIPTION_BYTE_CAP = 8 * 1024 * 1024;

/** How many entries one read of the log returns at most. */
const REPLAY_PAGE = 500;

/**
 * How many bytes the first message of a log subscription carries, about 1 MiB.
 * A page of 500 large rows would otherwise be one huge message, sent to a
 * client that has only just reconnected. The rows left over from that page are
 * sent right after it, one message per row, like every later row. A page
 * always carries at least one row, however large.
 */
const REPLAY_PAGE_BYTES = 1024 * 1024;

/** The errors a subscription can end with, other than the client closing it. */
export type LiveFailure = CapExceeded | Unauthenticated | Internal;

/** One subscription's queue. Failing the queue ends the subscription. */
export type LiveQueue = Queue.Queue<LiveMessage, LiveFailure>;

interface Watcher {
  readonly topic: LiveTopic;
  readonly queue: LiveQueue;
  /** Receives a signal when the log has grown. Log subscriptions only. */
  readonly doorbell: Queue.Queue<void> | undefined;
  /** The last log position this subscription has read. Log subscriptions only. */
  cursor: number;
  /**
   * The sizes in bytes of the messages offered to the queue and not yet known
   * to be taken, oldest first: one size per queued message. The consumer takes
   * messages without telling us, so `offerTo` drops the sizes of the taken
   * ones the next time it runs. Holds at most `SUBSCRIPTION_CAP` entries.
   */
  readonly sizes: Array<number>;
  /** The sum of `sizes`. */
  waitingBytes: number;
}

/** The event log's topic, which carries records rather than news of changes. */
const LOG_TOPIC: LiveTopic = "event";

const TOO_SLOW =
  "this subscription fell too far behind because it was not being read; subscribe again, and for a log topic pass the last cursor you received";

const LOG_UNREADABLE = "the event log could not be read";

const SESSION_UNREADABLE = "the session could not be read";

const NO_SUCH_SESSION = "no such session";

const NO_SUCH_SUBAGENT = "no such subagent on that session";

/**
 * Builds the topic of one agent's transcript: the session's own agent's when
 * `subagentId` is `undefined`, otherwise that subagent's.
 */
const buildAgentStreamTopic = (sessionId: string, subagentId: SubagentId | undefined): LiveTopic =>
  subagentId === undefined
    ? buildSessionStreamTopic(sessionId)
    : buildSubagentStreamTopic(sessionId, subagentId);

/** Builds the topic of one agent's token taps, the same way as `buildAgentStreamTopic`. */
const buildAgentTapTopic = (sessionId: string, subagentId: SubagentId | undefined): LiveTopic =>
  subagentId === undefined
    ? buildSessionTapTopic(sessionId)
    : buildSubagentTapTopic(sessionId, subagentId);

/**
 * Builds the push that says every record of a mutable topic may have changed:
 * an invalidate with no ids. A `session` push always carries
 * `conversationIds`, so this one carries an empty map.
 */
const buildEverythingChanged = (topic: MutableLiveTopic): LiveMessage =>
  topic === "session"
    ? { _tag: "invalidate", ids: [], kind: "updated", conversationIds: {} }
    : { _tag: "invalidate", ids: [], kind: "updated" };

/** A change to one record of a mutable topic. */
type RecordChange = Extract<Change, { readonly _tag: "record" }>;

/**
 * Checks whether a record change is collected for the slow window rather than
 * the short one: the `subagent` topic, a session change of counts only, and a
 * `derived` change to a Task's card (that a working agent caused) or to a
 * workflow's triggers (counts, next fire time, health).
 *
 * The two windows collect independently. A Task changed by a person and by an
 * agent in the same moment is named by one push on each window, not by one in
 * all, and that is accepted: each push is a read, and a read is cheap.
 */
const isSlowPaced = (change: RecordChange): boolean => {
  if (change.topic === "subagent") return true;
  if (change.topic === "task" || change.topic === "workflow") return change.derived === true;
  return change.topic === "session" && change.countsOnly === true;
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const watchers = new Map<LiveTopic, Set<Watcher>>();

  const listWatchers = (topic: LiveTopic): ReadonlySet<Watcher> => watchers.get(topic) ?? new Set();

  const dropWatcher = (watcher: Watcher): void => {
    const set = watchers.get(watcher.topic);
    if (set === undefined) return;
    set.delete(watcher);
    if (set.size === 0) watchers.delete(watcher.topic);
  };

  /**
   * Offers one message of `bytes` bytes to one subscriber. Returns false when
   * the subscription has ended. A subscriber whose queue is full, by count or
   * by bytes, is ended instead of queued for, because otherwise the queue
   * would grow for a client that may never read it.
   *
   * The caller weighs the message, as `SUBSCRIPTION_BYTE_CAP` describes. An
   * invalidate passes 0.
   *
   * Everything up to the offer runs in one synchronous step. The consumer
   * takes from the queue between any two effects, and a size read before such
   * a gap could be stale by the time the message is offered.
   */
  const offerTo = (watcher: Watcher, message: LiveMessage, bytes: number): Effect.Effect<boolean> =>
    Effect.suspend(() => {
      const waiting = Queue.sizeUnsafe(watcher.queue);
      // The queue is first in, first out and nothing else removes from it, so
      // the messages that are gone are the oldest ones.
      while (watcher.sizes.length > waiting) {
        watcher.waitingBytes -= watcher.sizes.shift() ?? 0;
      }
      if (waiting >= SUBSCRIPTION_CAP) {
        return endAsTooSlow(watcher, waiting, SUBSCRIPTION_CAP);
      }
      if (waiting > 0 && watcher.waitingBytes + bytes > SUBSCRIPTION_BYTE_CAP) {
        return endAsTooSlow(watcher, watcher.waitingBytes + bytes, SUBSCRIPTION_BYTE_CAP);
      }
      const accepted = Queue.offerUnsafe(watcher.queue, message);
      if (accepted) {
        watcher.sizes.push(bytes);
        watcher.waitingBytes += bytes;
      }
      return Effect.succeed(accepted);
    });

  /**
   * Ends a subscription whose queue is over a limit with cap_exceeded, where
   * `count` is what was waiting in the unit of the limit and `cap` the limit.
   * Returns false, like `offerTo`.
   */
  const endAsTooSlow = (watcher: Watcher, count: number, cap: number): Effect.Effect<boolean> => {
    dropWatcher(watcher);
    return Effect.as(
      Queue.fail(watcher.queue, createCapExceededError({ count, cap }, TOO_SLOW)),
      false,
    );
  };

  /**
   * Starts collecting record changes for a window of `windowMs` and sending
   * them when it closes, one message per topic and kind. Returns the function
   * that adds a change. The first change after a send opens the next window,
   * so an id is sent at most once per window however often it changes.
   *
   * A `session` message also maps each id to its session's conversation. The
   * map is kept by id from the moment a change is collected, so batching can
   * never pair an id with another session's conversation.
   *
   * With `slowPaced`, a `task` or `workflow` message carries `derived: true`
   * and a `session` message carries `countsOnly: true`, with each session's
   * last activity from the latest change collected for it. Only the slow
   * window sets them, because only those changes are collected there (see
   * `isSlowPaced`).
   *
   * A `task` message of the short window carries `linksNothing: true` only
   * when every change collected for every one of its ids said so. One change
   * without it, for any of the ids, leaves it out of the whole message.
   */
  const startCoalescing = (windowMs: number, slowPaced: boolean) =>
    Effect.gen(function* () {
      /**
       * The records changed since the last send, by topic and by kind: each
       * id, with the latest change collected for it.
       */
      const pending = new Map<MutableLiveTopic, Map<InvalidateKind, Map<string, RecordChange>>>();
      /** The `task` ids of `pending`, by kind, that a change without `linksNothing` named. */
      const linking = new Map<InvalidateKind, Set<string>>();
      /** Receives a signal when changes are pending. Holds at most one signal. */
      const wake = yield* Queue.dropping<void>(1);

      const flush = Effect.gen(function* () {
        const collected = [...pending];
        const linked = new Map(linking);
        pending.clear();
        linking.clear();
        for (const [topic, kinds] of collected) {
          const subscribers = watchers.get(topic);
          if (subscribers === undefined) continue;
          for (const [kind, changed] of kinds) {
            const ids = [...changed.keys()];
            const sessionChanges = [...changed.values()].filter(
              (change) => change.topic === "session",
            );
            const message: LiveMessage =
              topic === "session"
                ? {
                    _tag: "invalidate",
                    ids,
                    kind,
                    conversationIds: Object.fromEntries(
                      sessionChanges.map((change) => [change.id, change.conversationId]),
                    ),
                    ...(slowPaced
                      ? {
                          countsOnly: true as const,
                          lastActivityAt: Object.fromEntries(
                            sessionChanges.flatMap((change) =>
                              change.countsOnly === true
                                ? [[change.id, change.lastActivityAt]]
                                : [],
                            ),
                          ),
                        }
                      : {}),
                  }
                : (topic === "task" || topic === "workflow") && slowPaced
                  ? { _tag: "invalidate", ids, kind, derived: true }
                  : topic === "task" && !ids.some((id) => linked.get(kind)?.has(id) === true)
                    ? { _tag: "invalidate", ids, kind, linksNothing: true }
                    : { _tag: "invalidate", ids, kind };
            yield* Effect.forEach(subscribers, (watcher) => offerTo(watcher, message, 0), {
              discard: true,
            });
          }
        }
      });

      yield* Effect.forkScoped(
        Effect.forever(
          Effect.gen(function* () {
            yield* Queue.take(wake);
            yield* Effect.sleep(Duration.millis(windowMs));
            // Clear the signal before reading the collected changes, so a change
            // recorded during the flush signals again and is not lost.
            yield* Queue.clear(wake);
            yield* flush;
            // This loop is the only thing that sends these record changes, so
            // it must survive a failed flush, and log what went wrong.
          }).pipe(
            Effect.catchCause((cause) => Effect.logError("a live announcement failed", cause)),
          ),
        ),
      );

      return (change: RecordChange): Effect.Effect<void> =>
        Effect.suspend(() => {
          const kinds =
            pending.get(change.topic) ?? new Map<InvalidateKind, Map<string, RecordChange>>();
          pending.set(change.topic, kinds);
          const changed = kinds.get(change.kind) ?? new Map<string, RecordChange>();
          kinds.set(change.kind, changed);
          changed.set(change.id, change);
          if (change.topic === "task" && change.linksNothing !== true) {
            const ids = linking.get(change.kind) ?? new Set<string>();
            linking.set(change.kind, ids);
            ids.add(change.id);
          }
          return Effect.asVoid(Queue.offer(wake, undefined));
        });
    });

  const collectChange = yield* startCoalescing(COALESCE_WINDOW_MS, false);
  const collectSlowChange = yield* startCoalescing(SLOW_COALESCE_WINDOW_MS, true);

  /**
   * A log a subscription can read from: the event log for `event`, or one
   * session's transcript for `session:<id>:stream`. Each has its own table and
   * position column, so a follower is built from one of these rather than
   * from a table name. With it, both logs are followed the same way, and both
   * reject a cursor past their end the same way.
   */
  interface LogSource<A> {
    /**
     * Reads up to `limit` entries after `position`, each with its size in
     * bytes in the database.
     */
    readonly after: (
      position: number,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<{ readonly row: A; readonly bytes: number }>, SqlError>;
    readonly readPosition: (row: A) => number;
    readonly head: Effect.Effect<number, SqlError>;
    /** The log's name in the error message for an invalid cursor: "log" or "transcript". */
    readonly noun: string;
    readonly unreadable: string;
  }

  /**
   * Reads a log forward for one follower, for as long as it is subscribed. The
   * first message carries the client's replay: the first rows of the first
   * read, up to about `REPLAY_PAGE_BYTES`. Every other row is sent as its own
   * message with its own position, because that position is the cursor the
   * client resubscribes from. So the queue limit for a client that stops
   * reading counts rows, not pages.
   */
  const pump = <A extends Delta["items"][number]>(
    source: LogSource<A>,
    watcher: Watcher,
    doorbell: Queue.Queue<void>,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      let positioning = true;
      while (true) {
        let page: ReadonlyArray<{ readonly row: A; readonly bytes: number }>;
        do {
          page = yield* source.after(watcher.cursor, REPLAY_PAGE);
          let rest = page;
          if (positioning) {
            // The prefix of the page that fits in the byte limit, and at least
            // one row so that a single large row still goes out.
            let sentBytes = 0;
            let sent = 0;
            for (const { bytes } of page) {
              if (sent > 0 && sentBytes + bytes > REPLAY_PAGE_BYTES) break;
              sentBytes += bytes;
              sent += 1;
            }
            const items = page.slice(0, sent).map(({ row }) => row);
            const lastSent = items[items.length - 1];
            if (lastSent !== undefined) watcher.cursor = source.readPosition(lastSent);
            const positioned: LiveMessage = {
              _tag: "delta",
              cursor: String(watcher.cursor),
              items,
            };
            if (!(yield* offerTo(watcher, positioned, sentBytes))) return;
            positioning = false;
            rest = page.slice(sent);
          }
          for (const { row, bytes } of rest) {
            watcher.cursor = source.readPosition(row);
            const delta: LiveMessage = {
              _tag: "delta",
              cursor: String(watcher.cursor),
              items: [row],
            };
            if (!(yield* offerTo(watcher, delta, bytes))) return;
          }
        } while (page.length === REPLAY_PAGE);
        yield* Queue.take(doorbell);
      }
    }).pipe(
      // Whatever stopped this fiber, such as a database error or a row that
      // fails to decode, it is the only thing feeding the subscription. So the
      // client gets an error instead of a stream that silently stops.
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          yield* Effect.logError("a live subscription could not read its log", cause);
          dropWatcher(watcher);
          yield* Queue.fail(watcher.queue, createInternalError(source.unreadable));
        }),
      ),
    );

  const eventSource: LogSource<Event> = {
    after: (position, limit) => readEventsAfter(sql, position, limit),
    readPosition: (row) => row.id,
    head: readLogHead(sql),
    noun: "log",
    unreadable: LOG_UNREADABLE,
  };

  const buildTranscriptSource = (
    sessionId: string,
    subagentId: SubagentId | undefined,
  ): LogSource<TranscriptRow> => ({
    after: (position, limit) =>
      readTranscriptRowsAfter(sql, sessionId, subagentId, position, limit),
    readPosition: (row) => row.position,
    head: readTranscriptHead(sql, sessionId, subagentId),
    noun: "transcript",
    unreadable: SESSION_UNREADABLE,
  });

  /**
   * Opens a subscription to a log that replays from `after` and then follows
   * new entries. Without `after`, it starts at the end of the log, because
   * the client wants only what happens next.
   *
   * Fails with a validation error when `after` is past the end of the log.
   * Such a cursor belongs to a different log, and accepting it would leave
   * the client subscribed to nothing. Used by `follow` and `followSession`.
   */
  const followLog = <A extends Delta["items"][number]>(
    topic: LiveTopic,
    source: LogSource<A>,
    after: number | undefined,
  ): Effect.Effect<LiveQueue, Validation | Internal, Scope.Scope> =>
    Effect.gen(function* () {
      const head = yield* Effect.mapError(source.head, () =>
        createInternalError(source.unreadable),
      );
      if (after !== undefined && after > head) {
        return yield* Effect.fail(
          createValidationError([
            {
              path: ["cursor"],
              message: `the cursor is past the end of this ${source.noun}, which is at ${String(head)}`,
            },
          ]),
        );
      }
      const doorbell = yield* Queue.dropping<void>(1);
      const watcher = yield* registerWatcher(topic, after ?? head, doorbell);
      // Forked, so the client gets its queue before the replay runs, and can
      // read the first entries while the rest are still being read.
      yield* Effect.forkScoped(pump(source, watcher, doorbell));
      return watcher.queue;
    });

  /**
   * Registers a subscription for the life of the current scope, and returns
   * it. `first`, when given, is queued as the subscription's first message in
   * the same step that registers it, so no other message can come before it.
   */
  const registerWatcher = (
    topic: LiveTopic,
    cursor: number,
    doorbell: Queue.Queue<void> | undefined,
    first?: LiveMessage,
  ): Effect.Effect<Watcher, never, Scope.Scope> =>
    Effect.acquireRelease(
      Effect.map(Queue.make<LiveMessage, LiveFailure>(), (queue) => {
        const watcher: Watcher = { topic, queue, doorbell, cursor, sizes: [], waitingBytes: 0 };
        const set = watchers.get(topic) ?? new Set<Watcher>();
        watchers.set(topic, set);
        set.add(watcher);
        if (first !== undefined) {
          Queue.offerUnsafe(queue, first);
          // Keeps the invariant that `sizes` holds one size per queued message.
          watcher.sizes.push(0);
        }
        return watcher;
      }),
      (watcher) =>
        Effect.andThen(
          Effect.sync(() => {
            dropWatcher(watcher);
          }),
          Queue.shutdown(watcher.queue),
        ),
    );

  /**
   * Checks that a session exists and, for a subagent's topic, that the
   * session has that subagent. Fails with not_found otherwise, so a stale tab
   * cannot open a subscription to nothing.
   */
  const requireAgent = (
    sessionId: string,
    subagentId: SubagentId | undefined,
  ): Effect.Effect<void, NotFound | Internal> =>
    Effect.flatMap(
      Effect.mapError(agentExists(sql, sessionId, subagentId), () =>
        createInternalError(SESSION_UNREADABLE),
      ),
      (exists) =>
        exists
          ? Effect.void
          : Effect.fail(
              createNotFoundError(subagentId === undefined ? NO_SUCH_SESSION : NO_SUCH_SUBAGENT),
            ),
    );

  return {
    /**
     * Opens a subscription to a mutable topic, which carries news of changes
     * and no records.
     *
     * The subscription's first message says that every record of the topic
     * may have changed. The client usually read the records over HTTP before
     * it subscribed, and a change committed between that read and this
     * registration would otherwise never reach it. The first message is
     * queued only once the subscription is registered, so a re-read it causes
     * sees every change made before, and every change made after is pushed.
     */
    subscribe: (topic: MutableLiveTopic): Effect.Effect<LiveQueue, never, Scope.Scope> =>
      Effect.map(
        registerWatcher(topic, 0, undefined, buildEverythingChanged(topic)),
        (watcher) => watcher.queue,
      ),

    /** Opens a subscription to the event log, replayed from `after` and then followed. */
    follow: (
      after: number | undefined,
    ): Effect.Effect<LiveQueue, Validation | Internal, Scope.Scope> =>
      followLog(LOG_TOPIC, eventSource, after),

    /**
     * Opens a subscription to one agent's transcript, replayed from `after`
     * and then followed, like `follow` above. The agent is the session's own
     * when `subagentId` is `undefined`, otherwise that subagent. The topic is
     * built from the ids rather than passed in, so a caller cannot pass a
     * topic and ids that do not match. Fails with not_found for an unknown
     * session or subagent.
     */
    followSession: (
      sessionId: string,
      subagentId: SubagentId | undefined,
      after: number | undefined,
    ): Effect.Effect<LiveQueue, Validation | NotFound | Internal, Scope.Scope> =>
      Effect.gen(function* () {
        yield* requireAgent(sessionId, subagentId);
        return yield* followLog(
          buildAgentStreamTopic(sessionId, subagentId),
          buildTranscriptSource(sessionId, subagentId),
          after,
        );
      }),

    /**
     * Opens a subscription to one agent's token taps. It works like a
     * mutable topic, since there is nothing to replay, and fails with
     * not_found for an unknown session or subagent, like `followSession`.
     */
    tapSession: (
      sessionId: string,
      subagentId: SubagentId | undefined,
    ): Effect.Effect<LiveQueue, NotFound | Internal, Scope.Scope> =>
      Effect.gen(function* () {
        yield* requireAgent(sessionId, subagentId);
        return yield* Effect.map(
          registerWatcher(buildAgentTapTopic(sessionId, subagentId), 0, undefined),
          (watcher) => watcher.queue,
        );
      }),

    /** Returns the number of open subscriptions to a topic. */
    subscriberCount: (topic: LiveTopic): Effect.Effect<number> =>
      Effect.sync(() => watchers.get(topic)?.size ?? 0),

    /**
     * Ends one subscription with the given error. The subscription removes
     * itself when its scope closes on the error, so there is nothing else to
     * clean up here.
     */
    end: (queue: LiveQueue, reason: LiveFailure): Effect.Effect<void> =>
      Effect.asVoid(Queue.fail(queue, reason)),

    /**
     * Publishes the changes of a committed transaction to the subscribers,
     * plus any `tap` changes, which never go through a transaction.
     *
     * - Mutable topic changes are collected and sent after the coalescing
     *   window: the slow one for the `subagent` topic, for a change to a
     *   session's Token Usage alone and for a derived change to a Task's card,
     *   the short one for everything else.
     * - For a log topic, nothing here reads the database: each follower is
     *   signalled that the log grew, and reads the new entries itself.
     * - A `tap` item is sent directly to every current subscriber, with no
     *   window. Nothing is stored for a follower to read, and tokens only feel
     *   live when they arrive at once.
     *
     * A transcript change and a tap go to the topic of the agent that
     * produced them: the session's own, or one subagent's.
     */
    publish: (changes: ReadonlyArray<Change>): Effect.Effect<void> =>
      Effect.gen(function* () {
        const grown = new Set<LiveTopic>();
        const taps: Array<{ readonly sessionId: string; readonly item: TapItem }> = [];
        for (const change of changes) {
          if (change._tag === "event") {
            grown.add(LOG_TOPIC);
            continue;
          }
          if (change._tag === "transcript") {
            grown.add(buildAgentStreamTopic(change.sessionId, change.subagentId));
            continue;
          }
          if (change._tag === "tap") {
            taps.push(change);
            continue;
          }
          // No live topic carries a profile's grants.
          if (change._tag === "profileGrants") continue;
          const collect = isSlowPaced(change) ? collectSlowChange : collectChange;
          yield* collect(change);
        }
        for (const topic of grown) {
          yield* Effect.forEach(
            listWatchers(topic),
            (watcher) =>
              watcher.doorbell === undefined
                ? Effect.void
                : Effect.asVoid(Queue.offer(watcher.doorbell, undefined)),
            { discard: true },
          );
        }
        for (const tap of taps) {
          const message: LiveMessage = { _tag: "delta", items: [tap.item] };
          // Computed once: every subscriber of the tap shares the message.
          const bytes = Buffer.byteLength(tap.item.delta, "utf8");
          yield* Effect.forEach(
            listWatchers(buildAgentTapTopic(tap.sessionId, tap.item.subagentId)),
            (watcher) => offerTo(watcher, message, bytes),
            { discard: true },
          );
        }
      }),
  };
});

/** The Live Topics this controller is serving. */
export class LiveTopics extends Context.Service<LiveTopics, Effect.Success<typeof make>>()(
  "hercule/controller/live/LiveTopics",
) {}

/**
 * Provides the Live Topics, the `RecordChanges` of the in-process followers,
 * and the one `AfterCommit` hook that feeds both. They are one layer because
 * they are one object: what a commit publishes is what every subscriber
 * receives. Wired separately, a controller could hold subscriptions but never
 * hear about commits, the socket would never push, and a code path that gets
 * `AfterCommit` alone, such as the fiber of a run, could commit a change that
 * a follower never sees.
 */
export const LiveTopicsLayer: Layer.Layer<
  LiveTopics | RecordChanges | AfterCommit,
  never,
  SqlClient.SqlClient
> = Layer.effect(AfterCommit)(
  Effect.gen(function* () {
    const topics = yield* LiveTopics;
    const recordChanges = yield* RecordChanges;
    return {
      publish: (changes) => Effect.andThen(topics.publish(changes), recordChanges.publish(changes)),
    };
  }),
).pipe(Layer.provideMerge(Layer.mergeAll(Layer.effect(LiveTopics)(make), RecordChangesLayer)));
