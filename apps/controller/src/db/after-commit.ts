/**
 * Collects the changes a transaction makes and announces them once it has
 * committed.
 *
 * A change is worth announcing only once it is durable, so nothing announces
 * from inside a write. Instead:
 *
 * - a caller records what it changed while the transaction runs;
 * - `withTransaction` publishes the list after the commit;
 * - a transaction that rolls back throws its list away with everything else.
 *
 * This is one mechanism rather than one call per service method, and it can
 * never announce a change that did not happen.
 *
 * Each transaction has its own list, provided into the effect the transaction
 * wraps, so two transactions running at once cannot see each other's changes.
 * A nested transaction adds to the outer list, because releasing a savepoint is
 * not a commit.
 *
 * A change recorded outside any transaction is announced at once. Every write
 * to the database happens inside a transaction, so such a change is not a
 * database change: it is a `tap`, which is never written to the database.
 *
 * The listener is optional. The controller provides one `AfterCommit` that
 * hands every committed change to everything that follows changes: the live
 * topics and the in-process followers of `RecordChanges` (see
 * `LiveTopicsLayer`). It is one service so that no code path, such as the
 * fiber of a run, can reach one follower and miss the other. A controller
 * with no live socket, such as a migration run or a repository test, provides
 * none, and then nothing is published.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import type { InvalidateKind, MutableLiveTopic, TapItem } from "@hercule/contract";
import type { SubagentId } from "@hercule/protocol";

/**
 * One thing a committed transaction changed. The exception is `tap`: a token
 * delta is never written to the database, so it is announced as soon as it is
 * reported, with no transaction involved.
 *
 * - A `record` change on the `session` topic with `countsOnly` changed
 *   nothing about the session but its counts, its Token Usage and its tool
 *   calls, and its last activity, which it carries. These can change with
 *   almost every event, so the change is sent at a slower pace than other
 *   changes.
 * - A `record` change on the `workflow` topic with `derived` says that a
 *   trigger changed in a way no definition edit causes: how many runs it used
 *   of its spawn bound, how many events it holds, when it fires next, or its
 *   health. A busy trigger causes these changes with almost every event, so
 *   they are sent at the slower pace too. A client that draws offers from the
 *   workflows' definitions reads nothing for them. A definition change, an
 *   enable or disable, a validity change and a trigger pause or resume are not
 *   `derived`.
 * - A `record` change on the `task` topic with `derived` says that a fact a
 *   Task's card shows changed (a session of the Task started or stopped
 *   working, a question opened or closed, a run ended), not a field of the
 *   Task itself. A working agent causes these changes in bursts, so they are
 *   sent at the slower pace. A change a person makes to a Task is not
 *   `derived` and keeps the short window. The two paces collect independently,
 *   so one Task can be named by one push of each in the same moment.
 * - A `record` change on the `task` topic with `linksNothing` says that the
 *   Task linked no outside thing when the change was announced, after the
 *   change's own link writes. The push then says so (see `Invalidate`).
 *   Leave it out whenever the announcing code cannot tell.
 * - A `record` change on the `session` topic names the conversation the
 *   session answers, or `null` for a session in none, so the push can tell a
 *   client which conversations it touches. A session's conversation is set
 *   when the session is created and never changes, so two changes to one
 *   session can never disagree about it.
 * - A `transcript` change names the agent whose transcript grew: the
 *   session's own when `subagentId` is absent, otherwise that subagent's.
 */
export type Change =
  | {
      readonly _tag: "record";
      readonly topic: Exclude<MutableLiveTopic, "session" | "task" | "workflow">;
      readonly id: string;
      readonly kind: InvalidateKind;
    }
  | {
      readonly _tag: "record";
      readonly topic: "workflow";
      readonly id: string;
      readonly kind: InvalidateKind;
      readonly derived?: true;
    }
  | {
      readonly _tag: "record";
      readonly topic: "task";
      readonly id: string;
      readonly kind: InvalidateKind;
      readonly derived?: true;
      readonly linksNothing?: true;
    }
  | {
      readonly _tag: "record";
      readonly topic: "session";
      readonly id: string;
      readonly conversationId: string | null;
      readonly kind: InvalidateKind;
      readonly countsOnly?: undefined;
    }
  | {
      readonly _tag: "record";
      readonly topic: "session";
      readonly id: string;
      readonly conversationId: string | null;
      readonly kind: InvalidateKind;
      readonly countsOnly: true;
      /** The session's last activity once the change was written. */
      readonly lastActivityAt: string;
    }
  | { readonly _tag: "event" }
  /**
   * The grants of a permission profile changed. No live topic carries it:
   * only in-process followers of `RecordChanges` hear it, such as the MCP
   * Gateway, whose answer depends on the profile's `mcp.use`.
   */
  | { readonly _tag: "profileGrants"; readonly profileId: string }
  | { readonly _tag: "transcript"; readonly sessionId: string; readonly subagentId?: SubagentId }
  | { readonly _tag: "tap"; readonly sessionId: string; readonly item: TapItem };

/**
 * Receives the changes of each committed transaction.
 *
 * `publish` must never wait on a write. `withTransaction` runs it after it has
 * given the writer back, but `withFinalTransaction` (`./writes.ts`) runs it
 * while the writer is still held, so a `publish` that waited for a write would
 * wait for itself.
 */
export interface AfterCommitListener {
  readonly publish: (changes: ReadonlyArray<Change>) => Effect.Effect<void>;
}

export class AfterCommit extends Context.Service<AfterCommit, AfterCommitListener>()(
  "hercule/controller/db/AfterCommit",
) {}

/** What the transaction in progress collected to run once it commits. */
class Pending extends Context.Service<
  Pending,
  {
    readonly changes: Array<Change>;
    readonly settles: Array<() => void>;
    readonly works: Array<Effect.Effect<void>>;
  }
>()("hercule/controller/db/Pending") {}

const publishNow = (changes: ReadonlyArray<Change>): Effect.Effect<void> =>
  changes.length === 0
    ? Effect.void
    : Effect.flatMap(
        Effect.serviceOption(AfterCommit),
        Option.match({
          onNone: () => Effect.void,
          onSome: (listener) => listener.publish(changes),
        }),
      );

/**
 * Records a change to announce once the transaction it is part of commits.
 * Outside a transaction it publishes the change at once, which only suits a
 * change that is not stored in the database, such as a `tap`.
 */
export const announce = (change: Change): Effect.Effect<void> =>
  Effect.flatMap(
    Effect.serviceOption(Pending),
    Option.match({
      onNone: () => publishNow([change]),
      onSome: (pending) =>
        Effect.sync(() => {
          pending.changes.push(change);
        }),
    }),
  );

/**
 * Runs `settle` once the transaction it is part of commits, and not at all if
 * that transaction rolls back.
 *
 * Use it for in-process state that a write makes stale, such as a cache of a
 * row's old value. Clearing the cache inside the transaction would leave a gap
 * in which a concurrent reader still sees the old row and caches it again, and
 * nothing would clear it a second time.
 *
 * A settle recorded outside any transaction runs at once. No database write
 * is pending then, because every write happens inside a transaction, so there
 * is no commit to wait for.
 */
export const afterCommit = (settle: () => void): Effect.Effect<void> =>
  Effect.flatMap(
    Effect.serviceOption(Pending),
    Option.match({
      onNone: () => Effect.sync(settle),
      onSome: (pending) =>
        Effect.sync(() => {
          pending.settles.push(settle);
        }),
    }),
  );

/**
 * Runs `work` once the transaction it is part of commits, and not at all if
 * that transaction rolls back. `work` runs after the settle callbacks and the
 * published changes, once the writer is free, so it may write. The caller
 * stays inside the transaction's call until `work` is done, so the operation
 * answers only after it.
 *
 * Use it for a follow-up that must not be lost when the caller is interrupted
 * at the commit, such as a client that hangs up. The write set stays
 * interruptible and rolls back as usual, and so does the wait for the writer.
 * Only once the commit has started does an interrupt wait until `work` has
 * finished. So `work` must be short, and must never wait for the caller.
 *
 * Every registered work runs, in order, even when an earlier one dies: the
 * commit cannot be taken back, so a later follow-up must not be lost with it.
 * When any work died, the transaction's call then fails with the first
 * defect, which tells the caller that something went wrong after the commit.
 * Work that must not fail the call handles its own failures, as the
 * observer ports do.
 *
 * Never use it in a `withFinalTransaction`: that holds the writer while the
 * work runs, so `work` could not write. `work` outside any transaction runs
 * at once.
 */
export const runAfterCommitUninterruptibly = (work: Effect.Effect<void>): Effect.Effect<void> =>
  Effect.flatMap(
    Effect.serviceOption(Pending),
    Option.match({
      onNone: () => work,
      onSome: (pending) =>
        Effect.sync(() => {
          pending.works.push(work);
        }),
    }),
  );

/**
 * Runs an effect with its own list of changes, then runs the settle callbacks,
 * publishes the changes and runs the work of {@link runAfterCommitUninterruptibly}. An effect that already runs inside such a list
 * adds to the outer list instead, so only the outermost transaction, the one
 * that commits, publishes.
 *
 * The caller runs it uninterruptibly (`withTransaction` does), so an interrupt
 * cannot land between the commit and the settle callbacks. Whether the writer
 * is still held while they run depends on the caller; see
 * {@link AfterCommitListener}.
 */
export const withAnnouncements = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.flatMap(
    Effect.serviceOption(Pending),
    Option.match({
      onNone: () =>
        Effect.gen(function* () {
          const changes: Array<Change> = [];
          const settles: Array<() => void> = [];
          const works: Array<Effect.Effect<void>> = [];
          const value = yield* Effect.provideService(effect, Pending, {
            changes,
            settles,
            works,
          });
          // The settle callbacks run first, so a listener can never read state
          // the commit has made stale.
          for (const settle of settles) settle();
          yield* publishNow(changes);
          // Every work runs; the first one that died fails the call afterwards.
          const exits: Array<Exit.Exit<void>> = [];
          for (const work of works) exits.push(yield* Effect.exit(work));
          const died = exits.find(Exit.isFailure);
          if (died !== undefined) return yield* Effect.failCause(died.cause);
          return value;
        }),
      onSome: (outer) =>
        // A savepoint that rolls back has changed nothing, so remove whatever
        // it added to the outer lists.
        Effect.suspend(() => {
          const changes = outer.changes.length;
          const settles = outer.settles.length;
          const works = outer.works.length;
          return Effect.onError(effect, () =>
            Effect.sync(() => {
              outer.changes.length = changes;
              outer.settles.length = settles;
              outer.works.length = works;
            }),
          );
        }),
    }),
  );

/**
 * Records that a fact shown on the card of the Task `taskId` changed, to
 * announce once the transaction commits: one of its sessions started or
 * stopped working, a question opened or closed, or a run ended. It writes no
 * platform event, because the Task's own fields did not change and a
 * `task.updated` event would start workflows.
 */
export const announceTaskCardChange = (taskId: string): Effect.Effect<void> =>
  announce({ _tag: "record", topic: "task", id: taskId, kind: "updated", derived: true });
