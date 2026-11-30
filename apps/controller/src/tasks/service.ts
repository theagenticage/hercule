/**
 * The task operations: `task.query`, `read`, `create`, `update` and `delete`.
 *
 * Every mutation writes one event in the same transaction as the row it
 * describes, so the log never claims a change that was rolled back and never
 * misses one that happened. The actor is stamped here, on the event envelope
 * and on every provenance entry the call appends; no payload repeats it.
 *
 * Input is decoded against the contract's own schemas rather than trusted. A
 * request has already been decoded by the transport, but a built-in workflow
 * action calls these methods directly. The same rules apply whichever way the
 * call arrives: the title length cap, the External Ref syntax, and the rule
 * that a provenance entry must reference something. A method that takes only
 * an id does not decode it again: the transport has already decoded a
 * request's id against the contract, and a caller inside the controller
 * passes an id it read from a stored row.
 *
 * Delete is soft: `deletedAt` is set and everything that reads a task stops
 * seeing it. There is no include-deleted option.
 *
 * The service also decides which Task a new or reopened Thread belongs to
 * (`joinSession`, `rejoinThread`) and keeps the Task made for a Thread in step
 * with the Thread's generated title (`adoptGeneratedTitle`). It takes plain
 * values: the sessions and the workspaces are known to it only by the ids its
 * caller passes. The one thing it reads from them is the kind of a workspace,
 * in the repository, as it reads `projects`. A Task is
 * joinable when it is neither deleted nor finished (`isFinishedStage`).
 */
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type { Mutable } from "effect/Types";
import {
  createDecodeValidationError,
  createInvalidStateError,
  createNotFoundError,
  createValidationError,
  DEFAULT_PAGE_LIMIT,
  deriveTaskStatus,
  Id,
  isFinishedStage,
  MAX_TASK_DESCRIPTION_LENGTH,
  MAX_TASK_LABELS,
  TASK_SORT_FIELDS,
  TaskCreateInput,
  TaskEntityLinkInput,
  type TaskChangeResult,
  TaskFilter,
  TaskMoveInput,
  TaskStageReportInput,
  TaskUpdateCall,
  InvalidState,
  NotFound,
  Validation,
  prepareForQuoting,
  type ExternalRef,
  type Forbidden,
  type EntityUndoTakeOnResult,
  type HandOffUndo,
  type ProvenanceEntry,
  type Task,
  type TaskAttention,
  type TaskPriority,
  type StageReportOutcome,
  type TaskStageReport,
  type TaskStage,
  type TaskStatus,
  type TaskMergeCheck,
  type TaskMergeInput,
  type TaskUpdatedEventPayload,
  type TryAgainUndo,
  type Unauthenticated,
} from "@hercule/contract";
import { CurrentActor, currentStamp, requireGrant, requireUserActor, SYSTEM_ACTOR } from "../actor";
import {
  announce,
  nowIso,
  buildPageInputFields,
  refuseCursor,
  hasSortKeys,
  resolveSortKeys,
  withTransaction,
  type ResolvedSortKey,
} from "../db";
import { AuditLog, PlatformEvents } from "../events";
import { Notifier } from "../notifications";
import { chooseRankBetween } from "./board-rank";
import {
  blockerRepository,
  buildEdgeWrite,
  describeBlockerLoop,
  describeMergeLoop,
  type EdgeWrite,
} from "./blockers";
import { makeLeads, type SessionTaskMove } from "./lead";
import { handoffRecordRepository, type HandoffRecord } from "./handoff-records";
import { takeOnRecordRepository, type TakeOnRecord } from "./take-on-records";
import { entityFactRepository, type EntityLinkPair } from "./entity-facts";
import { LinkedEntities } from "./linked-entities";
import { makeLinkedFacts } from "./linked-facts";
import { makeStageDecisions, type StageDecision } from "./stage-decision";
import { describeStage, UNTITLED_THREAD_TITLE } from "./stage-cause";
import { TaskLinkOwners } from "./link-owners";
import { makeSummaryDirtyMarker } from "./summary-dirty";
import {
  taskRepository,
  type BoardCell,
  type NewTask,
  type ProvenanceInput,
  type TaskEdit,
  type LinkTimes,
  type TaskTraces,
  type TaskFailureState,
  type TaskOrder,
  type TaskSortField,
} from "./repository";

/** The input of `task.query`: the filter, plus the page size, cursor and sort. */
const QueryInput = Schema.Struct({
  ...TaskFilter.fields,
  ...buildPageInputFields(TASK_SORT_FIELDS),
});

export type QueryInput = Schema.Schema.Type<typeof QueryInput>;

/** The input of `task.move`: the Task's id and where it goes. */
const MoveInput = Schema.Struct({ id: Id, ...TaskMoveInput.fields });

export type MoveInput = Schema.Schema.Type<typeof MoveInput>;

/** The input of `task.linkEntity` and `task.unlinkEntity`: the Task's id and the outside thing's ref. */
const LinkEntityInput = Schema.Struct({ id: Id, ...TaskEntityLinkInput.fields });

export type LinkEntityInput = Schema.Schema.Type<typeof LinkEntityInput>;

const decodeQuery = Schema.decodeUnknownEffect(QueryInput);
const decodeCreate = Schema.decodeUnknownEffect(TaskCreateInput);
const decodeUpdate = Schema.decodeUnknownEffect(TaskUpdateCall);
const decodeMove = Schema.decodeUnknownEffect(MoveInput);
const decodeStageReport = Schema.decodeUnknownEffect(TaskStageReportInput);
const decodeEntityLink = Schema.decodeUnknownEffect(LinkEntityInput);

/** The fields `updateTask` changes: an update after decoding. */
interface TaskPatch {
  readonly title?: string;
  readonly description?: string;
  readonly status?: TaskStatus;
  readonly stage?: TaskStage;
  readonly priority?: TaskPriority;
  readonly projectId?: string | null;
  /**
   * The Initiative the Task belongs to after the patch; `null` takes it off.
   * `updateTask` does not check it: the caller has (`ensureInitiativeAcceptsTask`).
   */
  readonly initiativeId?: string | null;
  /**
   * The rank the Task takes in its cell, chosen by the caller (`task.move`).
   * When it is absent and the patch moves the Task to another cell, the Task
   * goes last in the new cell.
   */
  readonly boardRank?: string;
  readonly addLabels?: ReadonlyArray<string>;
  readonly removeLabels?: ReadonlyArray<string>;
  readonly provenance?: ReadonlyArray<ProvenanceInput>;
  /**
   * The blockers the Task gained and lost, which the caller has written
   * already (a merge moves the edges). `updateTask` writes nothing for it and
   * only reports it in the `task.updated` event, so the Task has one event.
   */
  readonly blockedBy?: {
    readonly added: ReadonlyArray<string>;
    readonly removed: ReadonlyArray<string>;
  };
  /** The fact this stage write comes from. See `updateTask`. */
  readonly stageFactId?: number;
  /** With `stageFactId`: write the stage only if the Task's linked work is finished now. */
  readonly onlyWhenLinkedWorkFinished?: boolean;
}

/** The provenance entry of a handoff of a signal: the signal handed off and the run it started. */
export interface SignalHandoffEntry {
  readonly signalId: string;
  readonly runId: string;
  /** The signal's thread ref, when it has one. */
  readonly ref?: string;
  /** The signal's origin event, when it has one. */
  readonly eventId?: number;
}

/** The provenance entry of a handoff from a card: the thing handed off and the run it started. */
export interface EntityHandoffEntry {
  readonly ref: ExternalRef;
  readonly runId: string;
}

/** The provenance entry of a handoff: of a signal (it names the signal), or of a card (it does not). */
export type HandoffEntry = SignalHandoffEntry | EntityHandoffEntry;

/**
 * What the Undo of a handoff from a card has to know of its record: the
 * thing and the Task to announce, and the first answer once there is one.
 */
export interface EntityHandoffUndoState {
  readonly ref: ExternalRef;
  /** The Task as the handoff left it, never followed to a survivor. */
  readonly taskId: string;
  /** The first answer of the Undo, or `undefined` while nobody has undone the handoff. */
  readonly undo: HandOffUndo | undefined;
}

/** The result of `reverseEntityHandoff`. */
export type EntityHandoffReversal =
  | {
      readonly reversed: true;
      /** The handoff made the Task, and it is deleted now. */
      readonly taskRemoved: boolean;
      /** The handoff continued the Task, and it is back at its earlier stage. */
      readonly stageRestored: boolean;
      /** The run's start had ended a failure, and the Task shows it again. */
      readonly failureRestored: boolean;
    }
  | {
      readonly reversed: false;
      /** Why the Task stays as it is, in words for the line that tells the user. */
      readonly reason: string;
    };

/**
 * Why `reverseEntityHandoff` leaves a Task as it is, in words for the user.
 * The keys it shares with `undoCreatedTask` are the same refusals.
 */
const HANDOFF_STAYS = {
  "task-gone": "The Task was deleted since.",
  "task-merged": "The Task was merged into another Task since.",
  finished: "The Task was finished since.",
  "not-linked": "The Task no longer links this.",
  "stage-decided": "The Task was moved or its stage was set since.",
  joined: "Another run or thread joined the Task since.",
  "has-other-link": "The Task links something else too.",
  edited: "The Task was edited since.",
} as const;

/**
 * Records that a failure of the Task `taskId` started or ended, to announce
 * once the transaction commits. It is a plain `task` push, not a derived one:
 * clients read the sidebar's failure dot on a plain push only, because a
 * derived push comes every second from a busy agent and reads the board
 * alone. A failure starts or ends rarely, so the plain push costs little.
 */
const announceTaskFailureChange = (taskId: string): Effect.Effect<void> =>
  announce({ _tag: "record", topic: "task", id: taskId, kind: "updated" });

/** Why `restoreRecoveredFailure` left the Task as it was. */
export type FailureRestoreRefusal =
  /** The run start ended no failure, so it left no row to restore from. */
  | "no-such-start"
  /** The failure was already restored once. */
  | "already-restored"
  | "task-deleted"
  /** The Task was merged into another, which now owns its failure. */
  | "task-merged"
  /** The Task is at `done` or `dropped`. */
  | "task-finished"
  /** Something changed who handles the failure since the start: a newer failure, run start, Done or Drop. */
  | "handled-since";

/** The result of `restoreRecoveredFailure`. */
export type FailureRestoration =
  | { readonly restored: true; readonly taskId: string }
  | { readonly restored: false; readonly reason: FailureRestoreRefusal };

/** The refusal of `reportStage` for a caller that is not a session. */
const ONLY_A_SESSION_REPORTS =
  "Only an agent session reports a stage. To move a card yourself, use `hercule task move`.";

/** The refusal of `reportStage` for a session that is on no Task. */
const REPORTER_IS_ON_NO_TASK =
  "This session is on no Task, so there is no stage to report. Tell the user what you found instead.";

/** The refusal of `reportStage` for a session whose Task was deleted. */
const REPORTERS_TASK_IS_DELETED =
  "The Task of this session was deleted, so there is no stage to report. Tell the user what you found instead.";

/** The refusal of `reportStage` for a Task that no Thread leads. */
const NO_THREAD_LEADS_THE_TASK =
  "No Thread leads this Task, so no session can report its stage. Tell the user what you found instead.";

/** Returns the refusal of `reportStage` for a session that does not lead its Task, naming the lead. */
const describeOnlyTheLeadReports = (leadTitle: string): string => {
  // The title is agent text, so it is cleaned before it goes between quotes.
  const quoted = prepareForQuoting(leadTitle, 80).trim();
  const title = quoted === "" ? UNTITLED_THREAD_TITLE : quoted;
  return `Only the Thread that leads this Task reports its stage: \u201c${title}\u201d. Tell it what you found instead.`;
};

/**
 * Returns the one line `reportStage` returns as its message: what became of
 * the report and why. `held` is the stage the Task has after the report.
 */
const describeStageReportOutcome = (
  outcome: StageReportOutcome,
  held: TaskStage,
  reported: TaskStage,
): string => {
  switch (outcome) {
    case "moved":
      return `Moved to ${describeStage(reported)}.`;
    case "already":
      return `Already at ${describeStage(held)}.`;
    case "finished":
      return `Kept at ${describeStage(held)}: the Task is finished.`;
    case "repeat":
      return `Kept at ${describeStage(held)}: ${describeStage(reported)} is already the last report that counted for this Task, so repeating it does not move the card. If the card should move, tell the user.`;
    case "fact":
      return `Kept at ${describeStage(held)}: something linked to this Task is still open, and facts outrank reports. Report ${describeStage(reported)} again once nothing linked is open. If the card should move now, tell the user.`;
    case "open-links":
      return `Kept at ${describeStage(held)}: something linked to this Task is still open. Report ${describeStage(reported)} again once nothing linked is open. If the card should move now, tell the user.`;
  }
};

/** The refusal of `merge` for a caller who is not the user. */
const ONLY_THE_USER_MERGES =
  "only the user may merge Tasks: merging is the user's correction of how work is grouped, so a session or a workflow step may not; ask the user instead";

/** The refusal of `clearInitiative` for a caller who is not the user. */
const ONLY_THE_USER_CLEARS_INITIATIVE =
  "only the user may take every Task off an Initiative: deleting an Initiative is the user's own act, so a session or a workflow step may not; ask the user instead";

/** The refusal of `recordHandoff` for a caller who is not the user. */
const ONLY_THE_USER_RECORDS_HANDOFF =
  "only the user may record a handoff: handing work off is the user's act, so a session or a workflow step may not; ask the user instead";

/** The refusal of `reverseEntityHandoff` for a caller who is not the user. */
const ONLY_THE_USER_REVERSES_HANDOFF =
  "only the user may take a handoff back: it is the user's own act, so a session or a workflow step may not; ask the user instead";

/**
 * The refusal of `createTaskLinkedToRefs`, `undoCreatedTask` and the Inbox
 * moves of External Entities for a caller who is not the user.
 */
export const ONLY_THE_USER_TAKES_ON_WORK =
  "only the user may take work on from an outside thing, take it back, or set it aside: those are the user's own acts, so a session or a workflow step may not; ask the user instead";

/** Why `undoCreatedTask` left a Task in place. */
export type TaskUndoRefusal =
  /** There is no such Task, or it is already deleted. */
  | "task-gone"
  /** The Task was merged into another Task, which now holds its work. */
  | "task-merged"
  /** The Task does not link every ref it was asked to be taken back for. */
  | "not-linked"
  /** A Thread belongs to the Task. */
  | "has-thread"
  /** A run works on the Task. */
  | "has-run"
  /** The Task links a ref other than the ones it was created with. */
  | "has-other-link"
  /** The Task was edited after it was created. */
  | "edited"
  /** The Task is at Done or Dropped, so it is no longer live work. */
  | "finished";

/** The result of `reverseTakeOn`: the Task was taken back, or why it stays. */
export type TakeOnUndo =
  | { readonly undone: true }
  | {
      readonly undone: false;
      /** `link-changed` is a link that is gone or holds a time the call did not write. */
      readonly reason: TaskUndoRefusal | "link-changed";
    };

/** The result of `undoCreatedTask`. */
export type CreatedTaskUndo =
  | { readonly undone: true }
  | { readonly undone: false; readonly reason: TaskUndoRefusal };

/** One page of tasks, in the contract's shape. */
export interface TaskPage {
  readonly items: ReadonlyArray<Task>;
  readonly nextCursor?: string;
}

/** Newest work first: a task list is read to see what is going on now. */
const DEFAULT_SORT: Arr.NonEmptyReadonlyArray<ResolvedSortKey<TaskSortField>> = [
  { field: "updatedAt", direction: "desc" },
];

const NO_SUCH_TASK = "no such task";

/** The refusal of a blocker that does not exist or is deleted. */
const NO_SUCH_BLOCKER = "no such task to wait on";
const NO_SUCH_PROJECT = "no such project";
const NO_SUCH_INITIATIVE = "no such initiative";

/** The refusal of a write that would put a Task on a closed Initiative. */
const INITIATIVE_IS_CLOSED =
  "the initiative is closed, so no Task can be put on it; " +
  "ask the user to reopen it, or name another initiative";

/**
 * The stage of every Task a Thread makes or starts on (spec 09, "Which Task a
 * session gets"). A Task made from things for a Thread starts here too.
 */
export const NEW_THREAD_TASK_STAGE: TaskStage = "exploring";

/** The message for a spawn that names a finished Task. */
const buildFinishedTaskRefusal = (stage: TaskStage): string =>
  `the task is at the stage ${stage}, and new work cannot join a finished task; ` +
  "reopen the task by moving it to another stage, or start without a taskId";

/** Returns true if an edit gives a field a value other than the one it holds. */
const isNewValue = <Value>(next: Value | undefined, held: Value): next is Value =>
  next !== undefined && next !== held;

/**
 * Returns the description a Task has after another Task is merged into it:
 * its own, then the other's under a line naming the other's title. A merged
 * Task with an empty description adds nothing.
 */
const joinMergedDescriptions = (
  target: Pick<Task, "description">,
  source: Pick<Task, "title" | "description">,
): string => {
  if (source.description.trim() === "") return target.description;
  const appended = `Merged from "${source.title}":\n${source.description}`;
  return target.description === "" ? appended : `${target.description}\n\n${appended}`;
};

/**
 * Returns how a listing is ordered: by relevance for a full-text search,
 * otherwise by the requested sort keys, or by the default when there are
 * none. A key with no direction is `asc`. Fails with `Validation` if the
 * request has both a search and a sort key.
 *
 * Relevance is not a column, so a search cannot also be sorted. Supporting
 * both would need two paging strategies chosen per request, and ignoring the
 * sort would silently return an order nobody asked for. An empty sort list is
 * no sort at all (see `hasSortKeys`), so a search may come with one.
 */
const chooseOrder = (
  text: QueryInput["text"],
  sort: QueryInput["sort"],
): Effect.Effect<TaskOrder, Validation> => {
  if (text !== undefined && hasSortKeys(sort)) {
    return Effect.fail(
      createValidationError([
        { path: ["sort"], message: "a full-text search is ordered by relevance" },
        { path: ["text"], message: "a search cannot also be sorted; drop one of the two" },
      ]),
    );
  }
  if (text !== undefined) return Effect.succeed({ _tag: "relevance", text });
  return Effect.succeed({ _tag: "column", sort: resolveSortKeys(sort, DEFAULT_SORT) });
};

/**
 * Returns why a Task that exists must stay in place when someone takes back
 * what made it, or `undefined` when none of these hold. It holds the checks
 * `undoCreatedTask` and `reverseEntityHandoff` share, in one order: the Task
 * was merged away, does not link the ref, or is at `done` or `dropped`.
 */
const findStandingRefusal = (
  traces: TaskTraces,
): Extract<TaskUndoRefusal, "task-merged" | "not-linked" | "finished"> | undefined => {
  if (traces.merged) return "task-merged";
  if (!traces.linksEveryRef) return "not-linked";
  if (isFinishedStage(traces.stage)) return "finished";
  return undefined;
};

/**
 * Returns why a Task that was made for refs must stay in place, or
 * `undefined` when it is still only what it was made as: it links no other
 * ref than those, and nobody has edited it since.
 */
const findMadeTaskRefusal = (
  traces: TaskTraces,
): Extract<TaskUndoRefusal, "has-other-link" | "edited"> | undefined => {
  if (traces.otherLinkCount > 0) return "has-other-link";
  if (traces.edited) return "edited";
  return undefined;
};

/**
 * Returns why the Task of a handoff must stay as it is, in words for the
 * user, or `undefined` when the handoff can be taken back. `traces` is what
 * happened to the Task since the handoff (`TaskRepository.readTraces`).
 */
const chooseWhyHandoffStays = (
  traces: Option.Option<TaskTraces>,
  handoff: HandoffRecord,
): string | undefined => {
  if (Option.isNone(traces)) return HANDOFF_STAYS["task-gone"];
  const since = traces.value;
  const standing = findStandingRefusal(since);
  if (standing !== undefined) return HANDOFF_STAYS[standing];
  // Work that joined is named before a stage decision, because a handoff of
  // another workflow is a stage decision too and the work is the cause.
  if (since.joinRevision !== handoff.joinRevision) return HANDOFF_STAYS.joined;
  if (since.stageRevision !== handoff.stageRevision) return HANDOFF_STAYS["stage-decided"];
  const made = handoff.taskCreated ? findMadeTaskRefusal(since) : undefined;
  return made === undefined ? undefined : HANDOFF_STAYS[made];
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tasks = yield* taskRepository;
  const handoffRecords = yield* handoffRecordRepository;
  const takeOnRecords = yield* takeOnRecordRepository;
  const audit = yield* AuditLog;
  const notifier = yield* Notifier;
  const platformEvents = yield* PlatformEvents;

  const linkOwners = yield* TaskLinkOwners;
  const linkedEntities = yield* LinkedEntities;
  const linked = yield* makeLinkedFacts;
  const stageDecisions = yield* makeStageDecisions(linked.countLinkedWork);
  const leads = yield* makeLeads;
  const facts = yield* entityFactRepository;
  const blockers = yield* blockerRepository;

  /**
   * Reads the live Task `id` stands for. When `id` was merged into another
   * Task (`resolveTaskId`), that is the survivor, whose `id` differs. Fails
   * with `NotFound`, carrying `notFoundMessage`, when the Task does not exist
   * or is deleted.
   */
  const readLiveTaskOrFail = (
    id: string,
    notFoundMessage = NO_SUCH_TASK,
  ): Effect.Effect<Task, NotFound | SqlError> =>
    Effect.gen(function* () {
      const found = yield* tasks.readLiveOrSurvivor(id);
      if (Option.isNone(found)) return yield* Effect.fail(createNotFoundError(notFoundMessage));
      return found.value;
    });

  /**
   * Reads the live Task `id`, taken as it is and never followed to a
   * survivor. Fails with `NotFound` when it does not exist, is deleted, or was
   * merged into another Task.
   */
  const readLiveTaskExactlyOrFail = (id: string): Effect.Effect<Task, NotFound | SqlError> =>
    Effect.flatMap(tasks.live(id), (found) =>
      Option.isNone(found)
        ? Effect.fail(createNotFoundError(NO_SUCH_TASK))
        : Effect.succeed(found.value),
    );

  /**
   * Records, for the transaction it runs in, what a write of blocker edges
   * changed: a `task.updated` event with `changes.blockedBy` for each Task
   * whose blockers changed, and a `task` announcement for every Task at
   * either end of a changed edge.
   *
   * The announcement is a derived push (it reads the board and the pane of
   * each Task named, not the Task lists). An edge is not a field of the Task
   * record, so no list of Tasks goes stale, and no edge changes a Task's
   * links or its liveness. The board draws the lock and the words of a card
   * from its edges, and the pane lists them.
   */
  const recordEdgeWrite = (
    write: EdgeWrite,
    actor: string,
    at: string,
  ): Effect.Effect<void, SqlError> =>
    Effect.gen(function* () {
      for (const change of write.changes) {
        yield* platformEvents.emit({
          kind: "task.updated",
          actor,
          payload: {
            taskId: change.taskId,
            changes: { blockedBy: { added: change.added, removed: change.removed } },
          },
          at,
        });
      }
      for (const taskId of write.touchedTaskIds) {
        yield* announce({
          _tag: "record",
          topic: "task",
          id: taskId,
          kind: "updated",
          derived: true,
        });
      }
    });

  /**
   * Checks that the Task `id`, taken as it is and never followed to a
   * survivor, can be merged, and returns its state. Fails with `NotFound` when
   * it does not exist or is deleted, with `Validation` when it was already
   * merged into another Task, and with `InvalidState` when it is at `done` or
   * `dropped`.
   */
  const requireMergeableTask = (
    id: string,
  ): Effect.Effect<TaskFailureState, NotFound | Validation | InvalidState | SqlError> =>
    Effect.gen(function* () {
      const state = yield* tasks.readFailureState(id);
      if (Option.isNone(state) || state.value.deleted) {
        return yield* Effect.fail(createNotFoundError(NO_SUCH_TASK));
      }
      if (state.value.merged) {
        return yield* Effect.fail(
          createValidationError([
            {
              path: ["id"],
              message:
                `the task ${id} was already merged into another task; ` +
                "read it to find that task, and merge that one instead",
            },
          ]),
        );
      }
      if (isFinishedStage(state.value.stage)) {
        return yield* Effect.fail(
          createInvalidStateError(
            `the task ${id} is at the stage ${state.value.stage}, and a finished task cannot be merged; ` +
              "reopen it by moving it to another stage first, then merge",
          ),
        );
      }
      return state.value;
    });

  /**
   * Runs every check that `merge` makes before it writes anything, and
   * returns what the merge builds on. `merge` and `checkMerge` both call it,
   * so the pre-check can never disagree with the merge. Both ids are taken as
   * they are, never followed to a survivor: merging into or from a merged
   * Task would hide the redirect.
   *
   * It fails with:
   * - `Validation` when the Tasks are the same, one is already merged, or the
   *   result would hold more labels or a longer description than a Task may;
   * - `NotFound` when either Task does not exist or is deleted;
   * - `InvalidState` when either Task is at `done` or `dropped`, and when the
   *   moved blocker edges would make a Task wait on itself, through other
   *   Tasks (`details.reason` is `blocker-cycle`; the message names the path).
   *   The edge between the two Tasks themselves is no loop: it is dropped.
   */
  const checkMergeable = (sourceId: string, targetId: string) =>
    Effect.gen(function* () {
      if (sourceId === targetId) {
        return yield* Effect.fail(
          createValidationError([
            {
              path: ["intoTaskId"],
              message: "a task cannot be merged into itself; name another task to merge it into",
            },
          ]),
        );
      }
      const sourceState = yield* requireMergeableTask(sourceId);
      const targetState = yield* requireMergeableTask(targetId);
      // The state reads above and these reads are separate statements, and a
      // caller that runs no transaction (`checkMerge`) can see a Task deleted
      // or merged in between: that is a refusal like any other.
      const source = yield* readLiveTaskExactlyOrFail(sourceId);
      const target = yield* readLiveTaskExactlyOrFail(targetId);

      const addedLabels = source.labels.filter((label) => !target.labels.includes(label));
      if (target.labels.length + addedLabels.length > MAX_TASK_LABELS) {
        return yield* Effect.fail(
          createValidationError([
            {
              path: ["intoTaskId"],
              message:
                `merging would give the task ${String(target.labels.length + addedLabels.length)} labels, ` +
                `and a task carries at most ${String(MAX_TASK_LABELS)}; ` +
                "remove some labels from either task, then merge again",
            },
          ]),
        );
      }
      const description = joinMergedDescriptions(target, source);
      if (description.length > MAX_TASK_DESCRIPTION_LENGTH) {
        return yield* Effect.fail(
          createValidationError([
            {
              path: ["intoTaskId"],
              message:
                `merging would make the description ${String(description.length)} characters long, ` +
                `and a task holds at most ${String(MAX_TASK_DESCRIPTION_LENGTH)}; ` +
                "shorten the description of either task, then merge again",
            },
          ]),
        );
      }

      const path = yield* blockers.findMergeLoop(sourceId, targetId);
      if (path.length > 0) {
        return yield* Effect.fail(
          createInvalidStateError(describeMergeLoop(target.title, path), {
            reason: "blocker-cycle",
          }),
        );
      }
      return { source, target, sourceState, targetState, addedLabels, description };
    });

  /**
   * Reads the two live Tasks of a blocker edge, each followed from a merged
   * id to its survivor: `waiting` for `taskId` and `blocker` for
   * `blockedByTaskId`. Fails with `NotFound` when either does not exist or is
   * deleted, and with `Validation` when both ids stand for one Task, which
   * cannot wait on itself.
   */
  const readTasksOfBlocker = (taskId: string, blockedByTaskId: string) =>
    Effect.gen(function* () {
      const waiting = yield* readLiveTaskOrFail(taskId);
      const blocker = yield* readLiveTaskOrFail(blockedByTaskId, NO_SUCH_BLOCKER);
      if (waiting.id === blocker.id) {
        return yield* Effect.fail(
          createValidationError([
            {
              path: ["blockedByTaskId"],
              message:
                "a task cannot wait on itself (these ids stand for the same task, " +
                "since a merged id stands for the task it was merged into); name another task",
            },
          ]),
        );
      }
      return { waiting, blocker };
    });

  const markSummaryDirty = yield* makeSummaryDirtyMarker;

  /**
   * Records, for the transaction it runs in, an `externalEntity` change when
   * the Task links an External Entity, so clients read the Inbox again. The
   * Inbox card of that entity names the workflows with a live run on the
   * Task, so a run starting or ending on the Task changes it. A Task that
   * links no entity changes no card, and announces nothing.
   *
   * It is not a `task` push: a plain one makes every client read its Task
   * lists again, and a derived one reads the Work board alone. A run
   * starts and ends rarely, but a workflow trigger can start many.
   */
  const announceRunChangeOnLinkedEntity = (taskId: string): Effect.Effect<void, SqlError> =>
    Effect.gen(function* () {
      const refs = (yield* tasks.listEntityLinks([taskId])).get(taskId) ?? [];
      const recordIds = yield* linkedEntities.readRecordIds(refs);
      const entityId = refs.map((ref) => recordIds.get(ref)).find((id) => id !== undefined);
      if (entityId !== undefined) {
        yield* announce({ _tag: "record", topic: "externalEntity", id: entityId, kind: "updated" });
      }
    });

  /**
   * Records, for the transaction it runs in, an `externalEntity` change for the
   * record of `ref`, so clients read its Inbox card again after a link or an
   * unlink. Does nothing when Hercule holds no record of the thing.
   */
  const announceEntityOfRef = (ref: string): Effect.Effect<void, SqlError> =>
    Effect.gen(function* () {
      const entityId = (yield* linkedEntities.readRecordIds([ref])).get(ref);
      if (entityId !== undefined) {
        yield* announce({ _tag: "record", topic: "externalEntity", id: entityId, kind: "updated" });
      }
    });

  /** Like `announceEntityOfRef` for several refs, with one read. */
  const announceEntitiesOfRefs = (refs: ReadonlyArray<string>): Effect.Effect<void, SqlError> =>
    Effect.gen(function* () {
      for (const entityId of (yield* linkedEntities.readRecordIds(refs)).values()) {
        yield* announce({ _tag: "record", topic: "externalEntity", id: entityId, kind: "updated" });
      }
    });

  /**
   * Checks that the project a task points at exists. Fails with `NotFound` if
   * it does not. Does nothing for an absent or null id.
   */
  const ensureProjectExists = (
    id: string | null | undefined,
  ): Effect.Effect<void, NotFound | SqlError> =>
    id === undefined || id === null
      ? Effect.void
      : Effect.flatMap(tasks.projectExists(id), (exists) =>
          exists ? Effect.void : Effect.fail(createNotFoundError(NO_SUCH_PROJECT)),
        );

  /**
   * Checks that a write may put a Task on the Initiative `next`. Does nothing
   * for an absent or null `next`. Fails with `NotFound` when the Initiative
   * does not exist or is deleted, and with `InvalidState` when it is closed
   * and the Task is not on it already (`held`). A Task that stays on its
   * closed Initiative is never refused, so an unrelated edit of it works.
   */
  const ensureInitiativeAcceptsTask = (
    next: string | null | undefined,
    held: string | undefined,
  ): Effect.Effect<void, NotFound | InvalidState | SqlError> =>
    Effect.gen(function* () {
      if (next === undefined || next === null) return;
      const initiative = yield* tasks.readInitiative(next);
      if (Option.isNone(initiative)) {
        return yield* Effect.fail(createNotFoundError(NO_SUCH_INITIATIVE));
      }
      if (initiative.value.closed && next !== held) {
        return yield* Effect.fail(createInvalidStateError(INITIATIVE_IS_CLOSED));
      }
    });

  /**
   * Applies `patch` to the task `id` (or to the Task it was merged into) in
   * the caller's transaction, and returns the task as stored. The `task.updated` event lists what changed. See
   * `update` for the rules; the patch is already decoded. The `actor` stamps
   * the event and the provenance entries the patch appends.
   *
   * The stage is the truth and the status is written only from it. A patch
   * that sets a `status` is turned into a stage first (`chooseStageForStatus`).
   * The event reports `changes.stage` whenever the stage changes, and
   * `changes.status` whenever the coarse status changes with it.
   *
   * The stage fields of the patch (`stage`, `status`, `stageFactId`) become one
   * stage decision (`decideStageOfPatch`), which settles the stage to write,
   * the fence, the cause and the revisions together. A patch that names a
   * `stage` always decides, even the one the Task has, which writes no event.
   * A refused `stageFactId` drops the stage of the patch.
   *
   * `reportDecision` is the decision of a `moved` Stage Report, already made by
   * `decideStageOfReport`. When it is given, it is written instead of deciding
   * from the patch, which must then name no stage. Only `reportStage` passes it.
   *
   * The other fields of a patch with a `stageFactId` are not guarded by the
   * fact: they apply whether the fact is accepted or refused. The workflows
   * that ship with the product send the stage alone.
   */
  const updateTask = (
    requestedId: string,
    patch: TaskPatch,
    actor: string,
    reportDecision?: StageDecision,
  ): Effect.Effect<Task, NotFound | Validation | SqlError> =>
    withTransaction(
      sql,
      Effect.gen(function* () {
        const at = yield* nowIso;
        const before = yield* readLiveTaskOrFail(requestedId);
        // A merged id lands on the survivor, and everything below is about it.
        const id = before.id;
        const decision =
          reportDecision ?? (yield* stageDecisions.decideStageOfPatch(before, patch, actor));
        yield* ensureProjectExists(patch.projectId);

        // Each field is compared on its own, rather than in a loop over
        // the field names, so each change keeps the type of its field.
        const changes: Mutable<TaskUpdatedEventPayload["changes"]> = {};
        const edit: Mutable<TaskEdit> = {};
        if (isNewValue(patch.title, before.title)) {
          changes.title = { old: before.title, new: patch.title };
          edit.title = patch.title;
        }
        if (isNewValue(patch.description, before.description)) {
          changes.description = { old: before.description, new: patch.description };
          edit.description = patch.description;
        }
        if (isNewValue(patch.priority, before.priority)) {
          changes.priority = { old: before.priority, new: patch.priority };
          edit.priority = patch.priority;
        }
        if (decision !== undefined) edit.stageDecision = decision;
        const stage = decision?.stage;
        if (stage !== undefined) {
          changes.stage = { old: before.stage, new: stage };
          const status = deriveTaskStatus(stage);
          if (status !== before.status) {
            changes.status = { old: before.status, new: status };
            edit.status = status;
          }
        }
        const project = before.projectId ?? null;
        if (isNewValue(patch.projectId, project)) {
          changes.projectId = { old: project, new: patch.projectId };
          edit.projectId = patch.projectId;
        }
        const initiative = before.initiativeId ?? null;
        if (isNewValue(patch.initiativeId, initiative)) {
          changes.initiativeId = { old: initiative, new: patch.initiativeId };
          edit.initiativeId = patch.initiativeId;
        }
        if (patch.boardRank !== undefined) {
          // The caller chose the rank, so it is kept even when the Task also
          // changes cell. It is a change of its own only when it differs.
          edit.boardRank = patch.boardRank;
          const held = Option.getOrThrow(yield* tasks.readBoardRank(id));
          if (patch.boardRank !== held) {
            changes.boardRank = { old: held, new: patch.boardRank };
          }
        } else if (stage !== undefined || edit.projectId !== undefined) {
          // A Task that changes cell by anything other than `task.move` goes
          // last in the new cell, so nothing the user is looking at moves. The
          // event reports the stage or the project, which is why the move to
          // the end is not listed as a change of its own.
          edit.boardRank = yield* tasks.chooseLastRankOfCell({
            projectId: (edit.projectId === undefined ? before.projectId : edit.projectId) ?? null,
            stage: stage ?? before.stage,
          });
        }

        // A label in both lists is added and removed in one call, so the
        // task keeps it. Reporting it as removed would trigger every
        // workflow that watches for that label being removed.
        const adding = Arr.dedupe(patch.addLabels ?? []);
        const removed = Arr.dedupe(patch.removeLabels ?? []).filter(
          (label) => !adding.includes(label) && before.labels.includes(label),
        );
        const kept = before.labels.filter((label) => !removed.includes(label));
        const added = adding.filter((label) => !kept.includes(label));
        if (added.length > 0 || removed.length > 0) {
          // The contract limits the labels in one call; the total is
          // checked here, because labels are added a few at a time and the
          // cap applies to the task's final labels, not to one edit.
          if (kept.length + added.length > MAX_TASK_LABELS) {
            return yield* Effect.fail(
              createValidationError([
                {
                  path: ["addLabels"],
                  message: `A task carries at most ${String(MAX_TASK_LABELS)} labels.`,
                },
              ]),
            );
          }
          changes.labels = { added, removed };
          edit.labels = [...kept, ...added];
        }

        if (patch.blockedBy !== undefined) changes.blockedBy = patch.blockedBy;

        const appended = patch.provenance ?? [];
        if (appended.length > 0) {
          const entries: ReadonlyArray<ProvenanceEntry> = appended.map((entry) => ({
            ...entry,
            at,
            actor,
          }));
          changes.provenance = { added: entries, removed: [] };
        }

        // If nothing changes, the task is returned as it is, with no row
        // written and no event recorded. The one exception is a stage decision
        // that kept the stage: it writes the decision and nothing else (an
        // Undo of a handoff has to see that someone decided, and the fence has
        // to move).
        if (Object.keys(changes).length === 0) {
          if (decision !== undefined) yield* tasks.writeStageDecision(id, decision);
          return before;
        }

        const newRefs = yield* tasks.update(id, edit, appended, at, actor);
        // Naming a ref is asking for the link, so an earlier unlink of it no longer holds.
        yield* facts.unsuppress(
          id,
          appended.flatMap((entry) => (entry.ref === undefined ? [] : [entry.ref])),
        );
        // A finished Task waits for no summary. Taking it back to a live stage,
        // changing the words a summary reads, or linking a new outside thing
        // makes the summary out of date.
        if (stage !== undefined && isFinishedStage(stage)) {
          yield* tasks.clearSummaryDirty(id);
        } else if (
          newRefs.length > 0 ||
          edit.title !== undefined ||
          edit.description !== undefined ||
          (stage !== undefined && isFinishedStage(before.stage))
        ) {
          yield* markSummaryDirty(id);
        }
        yield* platformEvents.emit({
          kind: "task.updated",
          actor,
          payload: { taskId: id, changes },
          at,
        });
        yield* announce({ _tag: "record", topic: "task", id, kind: "updated" });
        // The pane of a Task lists the title and the stage of the Tasks on the
        // other end of its blocker edges, and the card draws them, so those
        // Tasks have a stale read now. A derived push is enough: it re-reads
        // the board and the pane, and nothing else changed for them.
        if (changes.title !== undefined || changes.stage !== undefined) {
          for (const neighbourId of yield* blockers.readNeighbourIds(id)) {
            yield* announce({
              _tag: "record",
              topic: "task",
              id: neighbourId,
              kind: "updated",
              derived: true,
            });
          }
        }
        yield* linked.recordLinkFacts(id, newRefs);
        // Read back rather than merged in memory, so the caller gets the
        // row that was written, whatever the edit changed.
        return yield* readLiveTaskOrFail(id);
      }),
    );

  /**
   * Returns the rank that puts the Task `movingId` right after the card
   * `afterTaskId` in `cell`: first when `afterTaskId` is null, last when it is
   * absent. The moving Task is not one of the cards it is placed among, so a
   * Task is never its own neighbour. When the Task already stands in that place,
   * it keeps its rank, so a drop that changes nothing writes nothing. Fails
   * with `Validation` when `afterTaskId` is not a card of `cell`.
   *
   * When no rank fits between the neighbours, because ranks have grown to the
   * length limit or the neighbours share a rank, the ranks of the cell are
   * spread again and the rank is chosen once more. A respread is rank
   * maintenance: it keeps the order of the cards and writes only their rank,
   * so it is not a placement event. Only the moved Task gets a
   * `task.updated`, and the other cards stay where they are.
   */
  const chooseRankAfter = (
    cell: BoardCell,
    movingId: string,
    afterTaskId: string | null | undefined,
  ): Effect.Effect<string, Validation | SqlError> => {
    const attempt = Effect.gen(function* () {
      const inCell = yield* tasks.listCellRanks(cell);
      const others = inCell.filter((card) => card.id !== movingId);
      let next = 0;
      if (afterTaskId === undefined) next = others.length;
      else if (afterTaskId !== null) {
        const position = others.findIndex((card) => card.id === afterTaskId);
        if (position < 0) {
          return yield* Effect.fail(
            createValidationError([
              {
                path: ["afterTaskId"],
                message:
                  "afterTaskId is not a card of the cell the Task moves to; " +
                  "name a card at that stage and in that project, or null to put the Task first",
              },
            ]),
          );
        }
        next = position + 1;
      }
      const lower = others[next - 1]?.boardRank;
      const upper = others[next]?.boardRank;
      const held = inCell.find((card) => card.id === movingId)?.boardRank;
      if (
        held !== undefined &&
        (lower === undefined || lower < held) &&
        (upper === undefined || held < upper)
      ) {
        return held;
      }
      return chooseRankBetween(lower, upper);
    });
    return Effect.gen(function* () {
      const rank = yield* attempt;
      if (rank !== undefined) return rank;
      yield* tasks.respreadCell(cell);
      // A spread cell has room between every pair of cards and at both ends.
      return (yield* attempt)!;
    });
  };

  /**
   * Moves the Task `id` (or the Task it was merged into) as `task.move`
   * describes, in the caller's transaction. The write goes through `updateTask`, so one `task.updated`
   * reports what changed and the actor is stamped.
   */
  const moveTask = (
    requestedId: string,
    placement: Omit<MoveInput, "id">,
    actor: string,
  ): Effect.Effect<Task, NotFound | Validation | InvalidState | SqlError> =>
    withTransaction(
      sql,
      Effect.gen(function* () {
        const before = yield* readLiveTaskOrFail(requestedId);
        if (placement.refuseIfMerged === true && before.id !== requestedId) {
          return yield* Effect.fail(
            createNotFoundError(
              "the task was merged into another task, so it was not moved; move the other task if you meant to",
            ),
          );
        }
        // A merged id, for the Task or for the card it follows, stands for the
        // survivor, and the comparisons and the rank below are about it.
        const id = before.id;
        yield* ensureProjectExists(placement.projectId);
        yield* ensureInitiativeAcceptsTask(placement.initiativeId, before.initiativeId);
        const afterTaskId =
          placement.afterTaskId === undefined || placement.afterTaskId === null
            ? placement.afterTaskId
            : (yield* readLiveTaskOrFail(placement.afterTaskId)).id;
        if (afterTaskId === id) {
          return yield* Effect.fail(
            createValidationError([
              {
                path: ["afterTaskId"],
                message:
                  "a task cannot be placed after itself; name another card, or leave afterTaskId out to put it last",
              },
            ]),
          );
        }
        const stage = placement.stage ?? before.stage;
        if (stage === "done" || stage === "dropped") {
          return yield* Effect.fail(
            createValidationError([
              {
                path: ["stage"],
                message:
                  `the task is at the stage ${stage}, which the board does not show; ` +
                  "name one of exploring, planned, building, in-review or landed to move it to",
              },
            ]),
          );
        }
        // A project that was deleted is the "No project" cell, as in every client.
        const cell: BoardCell = yield* tasks.resolveCell({
          projectId:
            placement.projectId === undefined ? (before.projectId ?? null) : placement.projectId,
          stage,
        });
        const stays = (yield* tasks.listCellRanks(cell)).find((card) => card.id === id);
        // Without `afterTaskId`, a Task goes last in the cell it arrives in and
        // keeps its place in the cell it is already in.
        const boardRank =
          afterTaskId === undefined && stays !== undefined
            ? stays.boardRank
            : yield* chooseRankAfter(cell, id, afterTaskId);
        return yield* updateTask(
          id,
          {
            ...(placement.stage === undefined ? {} : { stage: placement.stage }),
            ...(placement.projectId === undefined ? {} : { projectId: placement.projectId }),
            ...(placement.initiativeId === undefined
              ? {}
              : { initiativeId: placement.initiativeId }),
            boardRank,
          },
          actor,
        );
      }),
    );

  /**
   * Writes a new task, with its first provenance entries and its
   * `task.created` event, in the caller's transaction, and returns it. The
   * task gets the `id` the caller chose, or a new one, and the status that
   * reads its `stage`. The `actor` stamps the row's provenance and the event.
   * The caller has checked that the project, if any, exists.
   */
  const insertTask = (
    fields: Pick<
      NewTask,
      | "id"
      | "title"
      | "description"
      | "stage"
      | "priority"
      | "labels"
      | "projectId"
      | "initiativeId"
      | "provenance"
      | "following"
      | "leadSessionId"
      | "takenOn"
    >,
    actor: string,
  ): Effect.Effect<Task, SqlError> =>
    withTransaction(
      sql,
      Effect.gen(function* () {
        // One clock read, inside the transaction: the row and the event
        // that records it carry the same instant.
        const at = yield* nowIso;
        const task = yield* tasks.insert({
          ...fields,
          status: deriveTaskStatus(fields.stage),
          at,
          actor,
        });
        yield* platformEvents.emit({ kind: "task.created", actor, payload: { task }, at });
        yield* announce({ _tag: "record", topic: "task", id: task.id, kind: "created" });
        // A new Task has no links yet, so every ref its provenance names is a new link.
        const linkedRefs = fields.provenance.flatMap((entry) =>
          entry.ref === undefined ? [] : [entry.ref],
        );
        if (linkedRefs.length > 0) yield* markSummaryDirty(task.id);
        yield* linked.recordLinkFacts(task.id, linkedRefs);
        return task;
      }),
    );

  /**
   * Returns the id of the Task, or `undefined` when there is no such Task or
   * it is deleted or finished (`isFinishedStage`).
   */
  const readJoinableTaskId = (
    id: string | undefined,
  ): Effect.Effect<string | undefined, SqlError> =>
    id === undefined
      ? Effect.succeed(undefined)
      : Effect.map(tasks.readStage(id), (stage) =>
          Option.isSome(stage) && !isFinishedStage(stage.value) ? id : undefined,
        );

  /**
   * Returns the id of the Task the caller named, for a join that may refuse
   * it. Fails with `NotFound` when there is no such Task or it is deleted, and
   * with `InvalidState` when the Task is finished.
   */
  const requireJoinableTask = (
    id: string,
  ): Effect.Effect<string, NotFound | InvalidState | SqlError> =>
    Effect.gen(function* () {
      const stage = yield* tasks.readStage(id);
      if (Option.isNone(stage)) return yield* Effect.fail(createNotFoundError(NO_SUCH_TASK));
      if (isFinishedStage(stage.value)) {
        return yield* Effect.fail(createInvalidStateError(buildFinishedTaskRefusal(stage.value)));
      }
      return id;
    });

  /**
   * Returns the Task a session joins when one exists, without making one, and
   * records the workspace's Task. The first of these that is a joinable Task
   * wins:
   *
   * 1. `joinableTaskId`, a Task the caller has already checked is joinable;
   * 2. the Task of the workspace, when the workspace is ephemeral. A main
   *    workspace has no row to read: sharing one says nothing about being the
   *    same work.
   *
   * Returns `undefined` when neither gives a Task. When a Task is returned and
   * the workspace had no joinable Task of its own, this records the Task as the
   * workspace's (`task_workspaces`), so the next Thread in the workspace joins
   * it too. That write does nothing for a main workspace.
   */
  const joinExistingTaskRecordingWorkspace = (input: {
    readonly joinableTaskId: string | undefined;
    readonly workspaceId: string | null;
  }): Effect.Effect<string | undefined, SqlError> =>
    Effect.gen(function* () {
      const workspaceTaskId =
        input.workspaceId === null
          ? undefined
          : Option.getOrUndefined(yield* tasks.readJoinableTaskIdOfWorkspace(input.workspaceId));
      const taskId = input.joinableTaskId ?? workspaceTaskId;
      if (taskId !== undefined && input.workspaceId !== null && workspaceTaskId === undefined) {
        yield* tasks.recordWorkspaceTask(input.workspaceId, taskId, yield* nowIso);
      }
      return taskId;
    });

  /**
   * Makes a new Task from a Thread and returns it, without recording any
   * workspace for it.
   *
   * The new Task is `exploring`, with priority `normal`, no description, no
   * labels and no provenance. It has the Thread's project only when that
   * project still exists: a fork can carry a deleted one, and a Task cannot
   * name it. The `task.created` event is stamped with `actor`. When
   * `leadSessionId` is set, the Task is born led by that Thread, so
   * `task.created` carries the lead and no later lead write is announced.
   */
  const makeTaskFromThread = (
    session: {
      readonly title: string;
      readonly projectId: string | undefined;
      readonly leadSessionId?: string;
    },
    actor: string,
  ): Effect.Effect<Task, SqlError> =>
    Effect.gen(function* () {
      const projectId =
        session.projectId !== undefined && (yield* tasks.projectExists(session.projectId))
          ? session.projectId
          : undefined;
      return yield* insertTask(
        {
          title: session.title.trim() === "" ? UNTITLED_THREAD_TITLE : session.title,
          description: "",
          stage: NEW_THREAD_TASK_STAGE,
          priority: "normal",
          labels: [],
          projectId,
          provenance: [],
          ...(session.leadSessionId === undefined ? {} : { leadSessionId: session.leadSessionId }),
        },
        actor,
      );
    });

  /**
   * Makes the Task of a Thread that found none to join, and returns it. It
   * also records the new Task as the workspace's Task, replacing a row that
   * names a Task that is deleted or finished. Nothing is recorded for a main
   * workspace or for a Thread with no workspace. See `makeTaskFromThread` for
   * the new Task.
   */
  const makeThreadTask = (
    session: {
      readonly title: string;
      readonly projectId: string | undefined;
      readonly leadSessionId?: string;
    },
    workspaceId: string | null,
    actor: string,
  ): Effect.Effect<Task, SqlError> =>
    Effect.gen(function* () {
      const task = yield* makeTaskFromThread(session, actor);
      if (workspaceId !== null) {
        yield* tasks.recordWorkspaceTask(workspaceId, task.id, yield* nowIso);
      }
      return task;
    });

  /**
   * Soft-deletes a task, removes its blocker edges in both directions
   * (reported in `changes.blockedBy` of the Tasks that waited), clears its
   * pending summary and withdraws the open decisions about it. The row stays,
   * so the log and the runs that reference the task still point at something. Fails with `NotFound` if the task does
   * not exist or is already deleted. It checks no grant and opens no
   * transaction: the caller does both.
   */
  const softDeleteTask = (id: string): Effect.Effect<void, NotFound | SqlError> =>
    Effect.gen(function* () {
      const at = yield* nowIso;
      const actor = yield* currentStamp;
      const task = yield* readLiveTaskOrFail(id);
      // A card is never held by a Task nobody can see, so the edges go with
      // the Task, and each Task that waited on it is told.
      yield* recordEdgeWrite(yield* blockers.deleteEdgesOf(id), actor, at);
      yield* tasks.softDelete(id, at);
      // A deleted Task waits for no summary.
      yield* tasks.clearSummaryDirty(id);
      // The event holds a final snapshot, because nothing can read the
      // row afterwards.
      yield* audit.append({
        kind: "task.deleted",
        actor,
        record: { topic: "task", id },
        payload: { taskId: id, snapshot: { ...task, deletedAt: at } },
        at,
      });
      yield* notifier.withdrawDecisionsAbout([{ kind: "task", id }], "task deleted");
    });

  /**
   * Puts back the failure that the start of the run `runId` ended, if nothing
   * has handled it since. The service's `restoreRecoveredFailure` is this
   * function and holds the rules in its docstring.
   */
  const restoreRecoveredFailure = (input: {
    readonly runId: string;
  }): Effect.Effect<FailureRestoration, SqlError> =>
    withTransaction(
      sql,
      Effect.gen(function* () {
        const at = yield* nowIso;
        const taskId = yield* tasks.restoreFailure(input.runId, at);
        if (Option.isSome(taskId)) {
          yield* audit.append({
            kind: "task.failureRestored",
            actor: yield* currentStamp,
            payload: { taskId: taskId.value, runId: input.runId },
            at,
          });
          yield* announceTaskFailureChange(taskId.value);
          return { restored: true, taskId: taskId.value } as const;
        }
        const recovery = yield* tasks.readFailureRecovery(input.runId);
        if (Option.isNone(recovery)) return { restored: false, reason: "no-such-start" } as const;
        if (recovery.value.restoredAt !== undefined) {
          return { restored: false, reason: "already-restored" } as const;
        }
        const state = yield* tasks.readFailureState(recovery.value.taskId);
        if (Option.isNone(state) || state.value.deleted) {
          return { restored: false, reason: "task-deleted" } as const;
        }
        if (state.value.merged) return { restored: false, reason: "task-merged" } as const;
        if (isFinishedStage(state.value.stage)) {
          return { restored: false, reason: "task-finished" } as const;
        }
        return { restored: false, reason: "handled-since" } as const;
      }),
    );

  /**
   * Takes back a Task that `createTaskLinkedToRefs` made, by soft-deleting
   * it, but only when it links every one of `refs` and nothing has been added to it
   * since: no Thread, no run, no link to another ref, no edit since it was
   * created, and a stage that is not Done or Dropped. Otherwise it changes
   * nothing and returns `{ undone: false, reason }`. The Task is read by its
   * own id and is never replaced by the Task it was merged into: a merged
   * Task is refused (`task-merged`), because the survivor now holds its
   * work. The check and the delete are one write, so a Thread cannot join
   * in between.
   *
   * Permission: the user only, with the grant `task.update`, as for
   * `createTaskLinkedToRefs`. It fails with `Forbidden` for any other caller.
   * It runs in the caller's transaction, or opens one.
   */
  const undoCreatedTask = (
    id: Id,
    refs: Arr.NonEmptyReadonlyArray<ExternalRef>,
  ): Effect.Effect<CreatedTaskUndo, Unauthenticated | Forbidden | SqlError> =>
    Effect.gen(function* () {
      yield* requireUserActor("task.update", ONLY_THE_USER_TAKES_ON_WORK);
      return yield* withTransaction(
        sql,
        Effect.gen(function* () {
          const found = yield* tasks.readTraces(id, refs);
          if (Option.isNone(found)) return { undone: false, reason: "task-gone" } as const;
          const traces = found.value;
          const reason: TaskUndoRefusal | undefined =
            findStandingRefusal(traces) ??
            (traces.hasSession ? "has-thread" : undefined) ??
            (traces.hasRun ? "has-run" : undefined) ??
            findMadeTaskRefusal(traces);
          if (reason !== undefined) return { undone: false, reason } as const;
          // The Task was read live a moment ago, in this transaction.
          yield* Effect.orDie(softDeleteTask(id));
          return { undone: true } as const;
        }),
      );
    });

  return {
    /**
     * Returns the Task an id stands for: the Task it was merged into, or the
     * id itself when the Task was not merged or does not exist. It follows one
     * hop, because a merge repoints everything merged into its source. It
     * checks no grant and reads one row.
     *
     * A writer that stores a Task id on a row of its own (a session, a run, a
     * workspace) calls this in the transaction that writes it, so a merge
     * cannot bring the old id back.
     */
    resolveTaskId: tasks.resolveTaskId,

    /** Returns one page of the tasks that match a filter. */
    query: (
      input: QueryInput,
    ): Effect.Effect<TaskPage, Unauthenticated | Forbidden | Validation | SqlError> =>
      Effect.gen(function* () {
        yield* requireGrant("task.query");
        const decoded = yield* Effect.mapError(decodeQuery(input), createDecodeValidationError);
        const { limit, cursor, sort, text, ...filter } = decoded;
        const order = yield* chooseOrder(text, sort);
        const listing = yield* refuseCursor(
          tasks.list(filter, { limit: limit ?? DEFAULT_PAGE_LIMIT, cursor, order }),
        );
        return {
          items: listing.items,
          ...(listing.nextCursor === undefined ? {} : { nextCursor: listing.nextCursor }),
        };
      }),

    /**
     * Returns one task by id, including its provenance. Fails with `NotFound`
     * if the task does not exist or has been deleted. The id of a Task that
     * was merged into another returns the survivor, whose `id` differs: the
     * caller should replace the id it holds.
     */
    read: (id: Id): Effect.Effect<Task, Unauthenticated | Forbidden | NotFound | SqlError> =>
      Effect.gen(function* () {
        yield* requireGrant("task.read");
        return yield* readLiveTaskOrFail(id);
      }),

    /**
     * Returns whether any Task the board lists shows a failed run
     * (`anyFailure`): the same rule as the card's `failure` on the Work board,
     * so a Task that raises it is one the Failed filter shows. It reads
     * `tasks.failed_run_id` alone, never a summary or a notification. Needs
     * the grants `task.read` and `run.query`.
     */
    readAttention: (): Effect.Effect<TaskAttention, Unauthenticated | Forbidden | SqlError> =>
      Effect.gen(function* () {
        yield* requireGrant("task.readAttention");
        yield* requireGrant("run.query");
        return { anyFailure: yield* tasks.existsFailedTaskOnBoard() };
      }),

    /**
     * Creates a task and returns it, at the stage the input names or at
     * `planned`. Fails with `NotFound` if the project or the Initiative does
     * not exist, and with `InvalidState` if the Initiative is closed.
     *
     * A task that a run's step creates gets one more provenance entry, `{
     * runId }`, after the ones the step's params give, unless one of those
     * already names the run. Provenance records what created the task, and
     * that was the run. The entry is the core's own, so it does not count
     * toward `MAX_PROVENANCE_APPEND`.
     */
    create: (
      input: TaskCreateInput,
    ): Effect.Effect<
      Task,
      Unauthenticated | Forbidden | Validation | NotFound | InvalidState | SqlError
    > =>
      Effect.gen(function* () {
        const caller = yield* requireGrant("task.create");
        const decoded = yield* Effect.mapError(decodeCreate(input), createDecodeValidationError);
        const given = decoded.provenance ?? [];
        const provenance =
          caller._tag === "run" && !given.some((entry) => entry.runId === caller.runId)
            ? [...given, { runId: caller.runId }]
            : given;
        const actor = yield* currentStamp;
        return yield* withTransaction(
          sql,
          Effect.gen(function* () {
            yield* ensureProjectExists(decoded.projectId);
            yield* ensureInitiativeAcceptsTask(decoded.initiativeId, undefined);
            return yield* insertTask(
              {
                title: decoded.title,
                description: decoded.description,
                stage: decoded.stage ?? "planned",
                priority: decoded.priority ?? "normal",
                labels: Arr.dedupe(decoded.labels ?? []),
                projectId: decoded.projectId,
                ...(decoded.initiativeId === undefined
                  ? {}
                  : { initiativeId: decoded.initiativeId }),
                provenance,
              },
              actor,
            );
          }),
        );
      }),

    /**
     * Writes the Task of a handoff and the handoff's provenance entry in one
     * write, and returns the Task as stored. This is the one way to record a
     * handoff: `create` and `update` refuse an entry that names a signal. The
     * entry is either a signal's (it names the signal) or a card's (it names
     * the ref and no signal).
     *
     * - With `newTask`, it creates the Task at `building`, with the id the
     *   handoff chose, the entry, and the title, priority and project in
     *   `newTask` (`projectId` absent is "No project"). One `task.created`
     *   event carries the entry, and no `task.updated` follows.
     * - Without it, it appends the entry to the Task `taskId`. For a signal's
     *   entry it also sets the status `in-progress`, as any legacy status
     *   write does: a Task that is `open` moves to `building`, and one that
     *   is already `in-progress` keeps its stage. For a card's entry it
     *   follows a merged id to the survivor, and a Task at `exploring` or
     *   `planned` moves to `building`; at any other stage the stage is decided
     *   again as itself. That is an explicit stage decision, so the stage
     *   revision rises, and `task.updated` lists the stage only when it
     *   moved. One `task.updated` event.
     *
     * For a card's entry it ends by writing the handoff's record, which the
     * Undo (`reverseEntityHandoff`) reads, with the Task's revisions as they
     * are after all of this write. Nothing written after the record may
     * change what the record holds, so the caller starts the run first: the
     * run's own start counts as a join, and is in the record.
     *
     * It runs in the caller's transaction, or opens one. Only the user hands
     * work off, so it fails with `Forbidden` for any other caller, whatever
     * grants they hold. It fails with `NotFound` if the Task to continue, or
     * the project, does not exist.
     */
    recordHandoff: (handoff: {
      readonly taskId: string;
      readonly entry: HandoffEntry;
      readonly newTask?: {
        readonly title: string;
        readonly priority: TaskPriority;
        readonly projectId?: string;
      };
    }): Effect.Effect<Task, Unauthenticated | Forbidden | NotFound | Validation | SqlError> =>
      Effect.gen(function* () {
        yield* requireUserActor(
          handoff.newTask === undefined ? "task.update" : "task.create",
          ONLY_THE_USER_RECORDS_HANDOFF,
        );
        const actor = yield* currentStamp;
        const { entry, newTask } = handoff;
        return yield* withTransaction(
          sql,
          Effect.gen(function* () {
            const isSignalEntry = "signalId" in entry;
            yield* ensureProjectExists(newTask?.projectId);
            // A card's entry follows a merged id to the survivor, and
            // everything below is about it.
            const before =
              newTask === undefined && !isSignalEntry
                ? yield* readLiveTaskOrFail(handoff.taskId)
                : undefined;
            const task =
              newTask !== undefined
                ? yield* insertTask(
                    {
                      id: handoff.taskId,
                      title: newTask.title,
                      description: "",
                      stage: "building",
                      priority: newTask.priority,
                      labels: [],
                      projectId: newTask.projectId,
                      provenance: [entry],
                    },
                    actor,
                  )
                : yield* updateTask(
                    before?.id ?? handoff.taskId,
                    before === undefined
                      ? { status: "in-progress", provenance: [entry] }
                      : {
                          stage:
                            before.stage === "exploring" || before.stage === "planned"
                              ? "building"
                              : before.stage,
                          provenance: [entry],
                        },
                    actor,
                  );
            if (isSignalEntry) return task;
            const revisions = yield* tasks.readRevisions(task.id);
            const { stageRevision, joinRevision } = Option.getOrThrow(revisions);
            yield* handoffRecords.insert({
              runId: entry.runId,
              ref: entry.ref,
              taskId: task.id,
              taskCreated: newTask !== undefined,
              stageBefore: before?.stage,
              stageRevision,
              joinRevision,
            });
            return task;
          }),
        );
      }),

    /**
     * Creates a Task for the refs the user took on or added to Work, linked to
     * each of them, and returns it. The Task has the given title and stage,
     * priority `normal`, and one provenance entry `{ ref }` per ref, which
     * writes the links. `following` is stored on every link: it says the user
     * added the refs from nothing that concerned them. The `task.created`
     * event carries the actor's stamp. `refs` has no repeats.
     *
     * Permission: the user only, with the grant `task.update`, and not the
     * grant `task.create` that `create` asks for. Taking work on is the
     * user's act on outside things. When `leadSessionId` is set, the Task is
     * born led by that Thread, so `task.created` carries the lead (the
     * Thread's row is written later in the same transaction). It fails with
     * `Forbidden` for any other
     * caller, whatever grants they hold, and with `NotFound` if the project
     * does not exist. It runs in the caller's transaction.
     */
    createTaskLinkedToRefs: (input: {
      readonly refs: Arr.NonEmptyReadonlyArray<ExternalRef>;
      readonly title: string;
      readonly stage: TaskStage;
      readonly projectId?: string;
      readonly following: boolean;
      readonly leadSessionId?: string;
    }): Effect.Effect<Task, Unauthenticated | Forbidden | NotFound | SqlError> =>
      Effect.gen(function* () {
        yield* requireUserActor("task.update", ONLY_THE_USER_TAKES_ON_WORK);
        yield* ensureProjectExists(input.projectId);
        return yield* insertTask(
          {
            title: input.title,
            description: "",
            stage: input.stage,
            priority: "normal",
            labels: [],
            projectId: input.projectId,
            provenance: input.refs.map((ref) => ({ ref })),
            following: input.following,
            takenOn: true,
            ...(input.leadSessionId === undefined ? {} : { leadSessionId: input.leadSessionId }),
          },
          yield* currentStamp,
        );
      }),

    undoCreatedTask,

    /**
     * Links the Task `taskId` to each of `refs` as the user taking them on
     * together, and marks every one of them taken on. Returns the Task, the
     * refs this call linked (`added`) and the refs whose link it marked taken
     * (`taken`, which holds `added` and every ref the Task linked already
     * that was not taken yet), both in the order of `refs`. `recordTakeOn`
     * stores them. A new link is written as `linkEntity` writes one
     * (provenance entry, `task.updated` event, Facts, summary marked out of
     * date). A link that was taken already keeps its first time and taker.
     * `refs` has no repeats.
     *
     * Permission: the user only, with the grant `task.update`, as for
     * `createTaskLinkedToRefs`. Fails with `NotFound` when the Task does not
     * exist or is deleted. It runs in the caller's transaction, or opens one.
     */
    joinTaskWithRefs: (input: {
      readonly taskId: Id;
      readonly refs: Arr.NonEmptyReadonlyArray<ExternalRef>;
    }): Effect.Effect<
      {
        readonly task: Task;
        readonly added: ReadonlyArray<ExternalRef>;
        readonly taken: ReadonlyArray<ExternalRef>;
      },
      Unauthenticated | Forbidden | NotFound | SqlError
    > =>
      Effect.gen(function* () {
        yield* requireUserActor("task.update", ONLY_THE_USER_TAKES_ON_WORK);
        const actor = yield* currentStamp;
        return yield* withTransaction(
          sql,
          Effect.gen(function* () {
            const task = yield* readLiveTaskOrFail(input.taskId);
            const linkedBefore = yield* tasks.listLinkedRefs(task.id, input.refs);
            const added = input.refs.filter((ref) => !linkedBefore.has(ref));
            const takenAt = yield* nowIso;
            // The refs are new here, so the write is not a no-op and cannot fail on the patch.
            const joined =
              added.length === 0
                ? task
                : yield* Effect.orDie(
                    updateTask(task.id, { provenance: added.map((ref) => ({ ref })) }, actor),
                  );
            const marked = yield* tasks.markLinksTaken(task.id, input.refs, takenAt, actor);
            const taken = input.refs.filter((ref) => marked.has(ref));
            yield* announceEntitiesOfRefs(input.refs);
            return { task: joined, added, taken };
          }),
        );
      }),

    /**
     * Writes the record of a `takeOnTogether` call on the Task `taskId` and
     * returns its id: whether the call made the Task, the links in `added`
     * with the `linked_at` they hold, and the links in `taken` with the
     * `taken_at` they hold. It reads those times from the links, so it must
     * run in the transaction that wrote them, after the write. `reverseTakeOn`
     * takes back exactly what the record holds.
     *
     * Permission: the user only, with the grant `task.update`.
     */
    recordTakeOn: (input: {
      readonly taskId: Id;
      readonly created: boolean;
      readonly added: ReadonlyArray<ExternalRef>;
      readonly taken: ReadonlyArray<ExternalRef>;
    }): Effect.Effect<string, Unauthenticated | Forbidden | SqlError> =>
      Effect.gen(function* () {
        yield* requireUserActor("task.update", ONLY_THE_USER_TAKES_ON_WORK);
        const refs = [...new Set([...input.added, ...input.taken])];
        const times = Arr.isReadonlyArrayNonEmpty(refs)
          ? yield* tasks.readLinkTimes(input.taskId, refs)
          : new Map<ExternalRef, LinkTimes>();
        // A link the call wrote is read back in this transaction, so it exists.
        return yield* takeOnRecords.insert(
          {
            taskId: input.taskId,
            taskCreated: input.created,
            linksAdded: input.added.map((ref) => ({ ref, at: times.get(ref)!.linkedAt })),
            marksTaken: input.taken.map((ref) => ({ ref, at: times.get(ref)!.takenAt! })),
          },
          yield* nowIso,
        );
      }),

    /** Returns the record of a `takeOnTogether` call, or none when no call has this id. */
    readTakeOnRecord: (id: string): Effect.Effect<Option.Option<TakeOnRecord>, SqlError> =>
      takeOnRecords.read(id),

    /**
     * Stores the answer of the Undo that took the `takeOnTogether` call
     * `recordId` back, so a repeat of the Undo returns it. Only the user
     * takes work back, so it fails with `Forbidden` for any other caller.
     */
    storeTakeOnUndo: (
      recordId: string,
      undo: EntityUndoTakeOnResult,
    ): Effect.Effect<void, Unauthenticated | Forbidden | SqlError> =>
      Effect.gen(function* () {
        yield* requireUserActor("task.update", ONLY_THE_USER_TAKES_ON_WORK);
        yield* takeOnRecords.storeUndo(recordId, undo, yield* nowIso);
      }),

    /**
     * Takes back exactly what the record of a `takeOnTogether` call holds.
     * All checks run before any write, and one failed check refuses
     * everything and changes nothing.
     *
     * - A Task the call made is deleted by the rules of `undoCreatedTask`:
     *   only while nothing was added to it since.
     * - For a Task the call joined, the links in `linksAdded` are removed and
     *   the taken mark of the other links in `marksTaken` is cleared. That
     *   happens only while every one of those links still holds the time the
     *   record has (`linked_at`, and `taken_at`), so a link removed and made
     *   again, or taken again by something else, is refused as
     *   `link-changed`. A Task that is gone is refused as `task-gone`.
     *
     * Removed links go as `unlinkEntity` removes them, with their Facts, but
     * the refs are not recorded as unlinked by hand: an undo is not the
     * user's decision to keep the thing away, so a scan may link it again.
     *
     * Permission: the user only, with the grant `task.update`. It runs in the
     * caller's transaction, or opens one.
     */
    reverseTakeOn: (
      record: TakeOnRecord,
    ): Effect.Effect<TakeOnUndo, Unauthenticated | Forbidden | SqlError> =>
      Effect.gen(function* () {
        yield* requireUserActor("task.update", ONLY_THE_USER_TAKES_ON_WORK);
        return yield* withTransaction(
          sql,
          Effect.gen(function* () {
            const addedRefs = record.linksAdded.map(({ ref }) => ref);
            const refs = [...new Set([...addedRefs, ...record.marksTaken.map(({ ref }) => ref)])];
            if (!Arr.isReadonlyArrayNonEmpty(refs)) return { undone: true } as const;
            if (record.taskCreated) {
              const outcome = yield* undoCreatedTask(record.taskId, refs);
              if (outcome.undone) yield* announceEntitiesOfRefs(refs);
              return outcome;
            }
            const stage = yield* tasks.readStage(record.taskId);
            if (Option.isNone(stage)) return { undone: false, reason: "task-gone" } as const;
            const times = yield* tasks.readLinkTimes(record.taskId, refs);
            const holdsAdded = record.linksAdded.every(
              ({ ref, at }) => times.get(ref)?.linkedAt === at,
            );
            const holdsTaken = record.marksTaken.every(
              ({ ref, at }) => times.get(ref)?.takenAt === at,
            );
            if (!holdsAdded || !holdsTaken)
              return { undone: false, reason: "link-changed" } as const;

            const at = yield* nowIso;
            const kept = record.marksTaken
              .map(({ ref }) => ref)
              .filter((ref) => !addedRefs.includes(ref));
            if (Arr.isReadonlyArrayNonEmpty(addedRefs)) {
              yield* tasks.removeLinks(record.taskId, addedRefs, at);
              yield* facts.voidFactsOfRefs(record.taskId, addedRefs, at);
              yield* linked.recordLandingFact(record.taskId);
              if (!isFinishedStage(stage.value)) yield* markSummaryDirty(record.taskId);
            }
            if (Arr.isReadonlyArrayNonEmpty(kept))
              yield* tasks.clearLinksTaken(record.taskId, kept);
            yield* announce({ _tag: "record", topic: "task", id: record.taskId, kind: "updated" });
            yield* announceEntitiesOfRefs(refs);
            return { undone: true } as const;
          }),
        );
      }),

    /**
     * Takes back what `recordHandoff` did to the Task of the handoff from a
     * card that started `runId`, when nothing has happened to the Task since
     * that the user would want to keep, and says what it took back. It reads
     * the handoff's record itself. Otherwise it changes nothing and returns
     * `{ reversed: false, reason }`, in words for the line that tells the
     * user. It does not cancel the run and does not look at the run's steps:
     * whether anything was dispatched is the caller's check. The caller may
     * cancel the run before or after, because nothing here reads the run's
     * state, only when it was created.
     *
     * The Task is read by its own id, never followed to a survivor, and it is
     * taken back only when all of these hold:
     *
     * - it exists, is not merged, is not at `done` or `dropped`, and still
     *   links the handoff's ref;
     * - its stage revision is still the record's, so no stage decision came
     *   after the handoff, not even one that kept the stage;
     * - its join revision is still the record's. So a second workflow, a
     *   Thread that joined or was moved onto it, or another Task merged into
     *   it, keeps the Task even when the stage stayed the same. A session of
     *   the handoff's own run counts too: whether the run dispatched anything
     *   is the caller's check, made first;
     * - for a Task the handoff made, it also links no other ref and was not
     *   edited since.
     *
     * When it holds, a Task the handoff made is deleted, and a Task the
     * handoff continued goes back to the stage it had. That write is a stage
     * decision too, so it raises the stage revision. If the run's start had
     * ended a failure, the failure is restored (`restoreRecoveredFailure`),
     * which does so only while nothing else has handled the failure since.
     *
     * Runs in the caller's transaction, or opens one. Only the user takes a
     * handoff back, so it fails with `Forbidden` for any other caller. The
     * caller has found the record (`readHandoffUndo`) in this transaction, so
     * a run without one is a defect.
     */
    reverseEntityHandoff: (
      runId: string,
    ): Effect.Effect<EntityHandoffReversal, Unauthenticated | Forbidden | SqlError> =>
      Effect.gen(function* () {
        yield* requireUserActor("task.update", ONLY_THE_USER_REVERSES_HANDOFF);
        const actor = yield* currentStamp;
        return yield* withTransaction(
          sql,
          Effect.gen(function* () {
            const handoff = Option.getOrThrow(yield* handoffRecords.read(runId));
            const traces = yield* tasks.readTraces(handoff.taskId, [handoff.ref]);
            const stays = chooseWhyHandoffStays(traces, handoff);
            if (stays !== undefined) return { reversed: false, reason: stays } as const;
            if (handoff.taskCreated) {
              // The Task was read live a moment ago, in this transaction.
              yield* Effect.orDie(softDeleteTask(handoff.taskId));
              return {
                reversed: true,
                taskRemoved: true,
                stageRestored: false,
                failureRestored: false,
              } as const;
            }
            // A Task the handoff continued always has the stage it had before.
            yield* Effect.orDie(updateTask(handoff.taskId, { stage: handoff.stageBefore! }, actor));
            const failure = yield* restoreRecoveredFailure({ runId: handoff.runId });
            return {
              reversed: true,
              taskRemoved: false,
              stageRestored: true,
              failureRestored: failure.restored,
            } as const;
          }),
        );
      }),

    /**
     * Returns what the Undo of the handoff from a card that started `runId`
     * has to know of its record, or none when no such handoff was recorded.
     */
    readHandoffUndo: (
      runId: string,
    ): Effect.Effect<Option.Option<EntityHandoffUndoState>, SqlError> =>
      Effect.map(
        handoffRecords.read(runId),
        Option.map(({ ref, taskId, undo }) => ({ ref, taskId, undo })),
      ),

    /**
     * Stores the first answer of the Undo of the handoff that started
     * `runId`, with the time it was given, so a repeat of the Undo can return
     * it. Only the user takes a handoff back, so it fails with `Forbidden`
     * for any other caller.
     */
    storeHandoffUndo: (
      runId: string,
      undo: HandOffUndo,
    ): Effect.Effect<void, Unauthenticated | Forbidden | SqlError> =>
      Effect.gen(function* () {
        yield* requireUserActor("task.update", ONLY_THE_USER_REVERSES_HANDOFF);
        yield* handoffRecords.storeUndo(runId, undo, yield* nowIso);
      }),

    /**
     * Updates a task and returns it as stored. The `task.updated` event lists
     * what changed.
     *
     * A patch that sets no field, or sets both `stage` and `status`, fails to
     * decode with a `Validation` error. A patch that asks for the values the
     * task already has writes nothing.
     * Otherwise either one would move `updatedAt` and write a `task.updated`
     * event that describes no change, and a workflow triggered by that event
     * would run for nothing. The one thing such a patch writes is the stage
     * revision, when it names a `stage`: naming a stage is a decision, and the
     * Undo of a handoff must be able to see it (it moves no timestamp and
     * writes no event).
     *
     * `stageFactId` says the stage comes from a fact (`task.entityChanged`),
     * and the Task's fence decides whether the fact still counts. A stage
     * written without one overrules every fact recorded so far. See
     * `updateTask` for the rules. It fails with `Validation` when the fact is
     * not a fact of this Task; every other refusal returns the Task as it is.
     *
     * `initiativeId` puts the Task on an Initiative, and `null` takes it off.
     * It fails with `NotFound` for an Initiative that does not exist or is
     * deleted, and with `InvalidState` when the write changes the Task to a
     * closed Initiative. A Task that stays on its closed Initiative is never
     * refused for it, whatever else the update changes. The event lists
     * `changes.initiativeId` as `{ old, new }`.
     */
    update: (
      input: TaskUpdateCall,
    ): Effect.Effect<
      Task,
      Unauthenticated | Forbidden | Validation | NotFound | InvalidState | SqlError
    > =>
      Effect.gen(function* () {
        yield* requireGrant("task.update");
        const { taskId, ...patch } = yield* Effect.mapError(
          decodeUpdate(input),
          createDecodeValidationError,
        );
        const stamp = yield* currentStamp;
        return yield* withTransaction(
          sql,
          Effect.gen(function* () {
            if (typeof patch.initiativeId === "string") {
              const held = (yield* readLiveTaskOrFail(taskId)).initiativeId;
              yield* ensureInitiativeAcceptsTask(patch.initiativeId, held);
            }
            return yield* updateTask(taskId, patch, stamp);
          }),
        );
      }),

    /**
     * Links the outside thing `input.ref` to the Task `input.id` (or to the
     * Task it was merged into) by hand, and returns the Task and whether the
     * call changed anything (`changed`). Through the same
     * write as a provenance `ref` on `update`: the Task gains a provenance
     * entry, a `task.updated` event, a Fact when the thing is a piece of work
     * with a lifecycle, and its summary is marked out of date. The link clears
     * an earlier unlink of the thing, so scans may link it again. Announces
     * `task`, and `externalEntity` when Hercule holds a record of the thing.
     *
     * A thing the Task links already changes nothing, and `changed` is false:
     * a client must not offer an Undo for a call that did nothing. A thing Hercule has no
     * record of is linked too: the ref is all a link needs. A Task at `done`
     * or `dropped` takes the link but no Fact, as Facts never move finished
     * work. Fails with `NotFound` when the Task does not exist or is deleted,
     * and with `Validation` when the ref is not a valid external ref.
     */
    linkEntity: (
      input: LinkEntityInput,
    ): Effect.Effect<
      TaskChangeResult,
      Unauthenticated | Forbidden | Validation | NotFound | SqlError
    > =>
      Effect.gen(function* () {
        yield* requireGrant("task.update");
        const { id, ref } = yield* Effect.mapError(
          decodeEntityLink(input),
          createDecodeValidationError,
        );
        const actor = yield* currentStamp;
        return yield* withTransaction(
          sql,
          Effect.gen(function* () {
            const task = yield* readLiveTaskOrFail(id);
            if (yield* tasks.hasLink(task.id, ref)) return { task, changed: false };
            const linkedTask = yield* updateTask(task.id, { provenance: [{ ref }] }, actor);
            yield* announceEntityOfRef(ref);
            return { task: linkedTask, changed: true };
          }),
        );
      }),

    /**
     * Takes the link to the outside thing `input.ref` away from the Task
     * `input.id` (or from the Task it was merged into) and keeps it away, and
     * returns the Task and whether the call changed anything (`changed`). In
     * one transaction it:
     *
     * - removes the link row, and never touches provenance, which stays the
     *   history;
     * - voids the Facts of the pair, so a Fact queued before the unlink does
     *   nothing, even if the thing is linked again before it runs;
     * - records the unlink (`task_entity_link_suppressions`), so no scan links
     *   the thing again until someone links it by hand;
     * - writes the Fact that lets the card land, when the unlink leaves none
     *   of the Task's links open and one completed (the landing fact);
     * - marks the summary out of date (a finished Task has none) and announces
     *   `task`, and
     *   `externalEntity` when Hercule holds a record of the thing.
     *
     * A thing the Task does not link changes nothing, and writes no unlink
     * record: the call is safe to repeat, and `changed` is false, so a client
     * must not offer an Undo for it. Fails with `NotFound` when the Task
     * does not exist or is deleted, and with `Validation` when the ref is not
     * a valid external ref.
     */
    unlinkEntity: (
      input: LinkEntityInput,
    ): Effect.Effect<
      TaskChangeResult,
      Unauthenticated | Forbidden | Validation | NotFound | SqlError
    > =>
      Effect.gen(function* () {
        yield* requireGrant("task.update");
        const { id, ref } = yield* Effect.mapError(
          decodeEntityLink(input),
          createDecodeValidationError,
        );
        const actor = yield* currentStamp;
        return yield* withTransaction(
          sql,
          Effect.gen(function* () {
            const at = yield* nowIso;
            const task = yield* readLiveTaskOrFail(id);
            if (!(yield* tasks.removeLink(task.id, ref, at))) return { task, changed: false };
            yield* facts.voidFacts(task.id, ref, at);
            yield* facts.suppress(task.id, ref, at, actor);
            yield* linked.recordLandingFact(task.id);
            // A finished Task waits for no summary.
            if (!isFinishedStage(task.stage)) yield* markSummaryDirty(task.id);
            yield* announce({ _tag: "record", topic: "task", id: task.id, kind: "updated" });
            yield* announceEntityOfRef(ref);
            return { task: yield* readLiveTaskOrFail(task.id), changed: true };
          }),
        );
      }),

    /**
     * Links each matched `(Task, ref)` pair that is still free to link, in one
     * transaction, as the system, and returns the pairs it linked. It is the
     * write of the branch link step (`daemon/tasks/branch-links.ts`), not an
     * operation: no grant is checked and no request carries it.
     *
     * The caller reads the match in the same transaction that calls this, so
     * the pairs are not stale when they are written: the writer is held from
     * the read to the commit. Each pair is checked again here for what the
     * match cannot know, and for a caller that did not do that. A pair is skipped when the Task is deleted, merged or
     * finished, when it links the ref already, or when the user unlinked the
     * ref and nobody linked it again. Skipping is how a suppression holds: the
     * owner of the suppressions decides, not the caller's read. A linked pair is
     * written as `linkEntity` writes it: a provenance entry stamped `system`, a
     * `task.updated` event, a Fact when the thing has a lifecycle, the summary
     * marked out of date, and a `task` and an `externalEntity` announcement.
     */
    linkMatchedEntities: (
      pairs: ReadonlyArray<EntityLinkPair>,
    ): Effect.Effect<ReadonlyArray<EntityLinkPair>, NotFound | Validation | SqlError> =>
      pairs.length === 0
        ? Effect.succeed([])
        : withTransaction(
            sql,
            Effect.gen(function* () {
              const linkedPairs: Array<EntityLinkPair> = [];
              for (const pair of pairs) {
                const found = yield* tasks.live(pair.taskId);
                if (Option.isNone(found) || isFinishedStage(found.value.stage)) continue;
                if (yield* tasks.hasLink(pair.taskId, pair.ref)) continue;
                if (yield* facts.isSuppressed(pair.taskId, pair.ref)) continue;
                yield* updateTask(pair.taskId, { provenance: [{ ref: pair.ref }] }, SYSTEM_ACTOR);
                yield* announceEntityOfRef(pair.ref);
                linkedPairs.push(pair);
              }
              return linkedPairs;
            }),
          ),

    /**
     * Moves a Task on the Work board and returns it as stored: to another
     * stage, to another project (`null` is "No project"), or to another place
     * in its cell. A cell is the Tasks of one project at one stage.
     *
     * - `afterTaskId` is the card the Task now follows in its cell, in stored
     *   rank order. `null` puts it first. Absent puts it last in a cell it
     *   arrives in, and leaves it where it is in the cell it is already in.
     * - It fails with `NotFound` for a Task, a project or an `afterTaskId` that
     *   does not exist, and with `Validation` when `afterTaskId` is the Task
     *   itself or is not a card of the cell the Task goes to. A move to
     *   `done` or `dropped` fails to decode: the board has no such stage.
     * - A Task whose project was deleted is in the "No project" cell, as every
     *   client shows it.
     * - `initiativeId` puts the Task on an Initiative in the same write
     *   (`null` takes it off), so one drop between Initiative lanes is one
     *   write. It fails as `update` does: `NotFound` for an Initiative that
     *   does not exist, `InvalidState` for a closed one the Task is not on.
     * - A move that changes nothing writes nothing, like `update`. Naming a
     *   `stage` is a stage decision, so it raises the stage revision even when
     *   the Task is at that stage already, and it overrules every fact
     *   recorded so far (the Task's fence). A move without a `stage` only
     *   reorders, and leaves the facts alone.
     *
     * One transaction reads the neighbours, chooses the rank and writes it. It
     * writes one `task.updated`, which lists `boardRank` beside whatever else
     * changed. Filters on `changes.stage` or `changes.status` do not see a
     * move inside a cell.
     */
    move: (
      input: MoveInput,
    ): Effect.Effect<
      Task,
      Unauthenticated | Forbidden | Validation | NotFound | InvalidState | SqlError
    > =>
      Effect.gen(function* () {
        yield* requireGrant("task.update");
        const { id, ...placement } = yield* Effect.mapError(
          decodeMove(input),
          createDecodeValidationError,
        );
        return yield* moveTask(id, placement, yield* currentStamp);
      }),

    /**
     * Reports the stage of the calling session's own Task, as its lead: the
     * weakest way to move a card (spec 09, "Stage reports"). Returns the
     * outcome and one line the caller can act on. A report that leaves the card
     * where it is is a normal result, not an error.
     *
     * Fails with `InvalidState`, and writes nothing, when the caller is not a
     * session, the session is on no Task, or the session is not the Task's
     * lead (the message names the lead). Needs the grant `task.update`.
     *
     * Otherwise one transaction decides the outcome (`decideStageOfReport`),
     * stores the stage as the Task's claim when the outcome is `moved` or
     * `already`, deletes the Task's claim when the report was refused (`fact`,
     * `open-links`, `finished`, so a report is judged afresh when sent again),
     * writes a `moved` decision through `updateTask` (so the
     * card goes last in its new cell and one `task.updated` is emitted, stamped
     * with the session) and appends the audit entry `task.stageReported`,
     * whatever the outcome.
     */
    reportStage: (
      input: TaskStageReportInput,
    ): Effect.Effect<
      TaskStageReport,
      Unauthenticated | Forbidden | Validation | InvalidState | SqlError
    > =>
      Effect.gen(function* () {
        const caller = yield* requireGrant("task.update");
        const { stage } = yield* Effect.mapError(
          decodeStageReport(input),
          createDecodeValidationError,
        );
        if (caller._tag !== "session") {
          return yield* Effect.fail(createInvalidStateError(ONLY_A_SESSION_REPORTS));
        }
        const sessionId = caller.sessionId;
        const stamp = yield* currentStamp;
        return yield* withTransaction(
          sql,
          Effect.gen(function* () {
            const at = yield* nowIso;
            const taskId = yield* tasks.readSessionTaskId(sessionId);
            const task = Option.isNone(taskId)
              ? Option.none<Task>()
              : yield* tasks.readLiveOrSurvivor(taskId.value);
            if (Option.isNone(task)) {
              return yield* Effect.fail(
                createInvalidStateError(
                  Option.isNone(taskId) ? REPORTER_IS_ON_NO_TASK : REPORTERS_TASK_IS_DELETED,
                ),
              );
            }
            const lead = task.value.leadSessionId;
            if (lead === null) {
              return yield* Effect.fail(createInvalidStateError(NO_THREAD_LEADS_THE_TASK));
            }
            if (lead !== sessionId) {
              // Sessions are never deleted, so the lead's row exists.
              const leadTitle = Option.getOrThrow(yield* tasks.readSessionTitle(lead));
              return yield* Effect.fail(
                createInvalidStateError(describeOnlyTheLeadReports(leadTitle)),
              );
            }

            // Decide before the claim is stored: the decision reads the previous claim.
            const { outcome, decision } = yield* stageDecisions.decideStageOfReport(task.value, {
              stage,
              sessionId,
            });
            // The claim stands for the lead's last word that counted:
            // - A report that moved the card or found it there becomes the claim.
            // - A refused report (`fact`, `open-links`, `finished`) deletes it. The lead has
            //   said something else since, so the older claim no longer describes what the
            //   lead says, and it must not turn a later report into a `repeat` once the
            //   reason for the refusal is gone. The refused report is not stored either,
            //   for the same reason.
            // - A `repeat` already equals the claim, so it writes nothing.
            if (outcome === "moved" || outcome === "already") {
              yield* tasks.writeStageClaim(task.value.id, sessionId, stage, at);
            } else if (outcome !== "repeat") {
              yield* tasks.deleteStageClaim(task.value.id);
            }
            const held =
              decision === undefined
                ? task.value.stage
                : (yield* updateTask(task.value.id, {}, stamp, decision).pipe(
                    // The Task was read in this transaction, so it still exists.
                    Effect.catchIf(
                      (error): error is NotFound => error instanceof NotFound,
                      Effect.die,
                    ),
                  )).stage;
            yield* audit.append({
              kind: "task.stageReported",
              actor: stamp,
              payload: { taskId: task.value.id, sessionId, stage, outcome },
              at,
            });
            return { outcome, message: describeStageReportOutcome(outcome, held, stage) };
          }),
        );
      }),

    /**
     * Merges the Task `id` (the source) into the Task `input.intoTaskId` (the
     * survivor), as the user, and returns the survivor. Only the user merges:
     * a session or a workflow step is refused with `Forbidden`.
     *
     * The survivor keeps its title, stage, project, priority and board rank.
     * It keeps its own Initiative too. When it has none, it takes the
     * source's, even when that Initiative is closed: the membership is
     * carried over, not newly added, so the closed check of `update` does not
     * apply. The source leaves its Initiative. Labels are united, and a non-empty source description is appended under
     * a line naming the source's title. In one transaction the source's
     * sessions, runs, workspace links and provenance move to the survivor, the
     * survivor gains a provenance entry naming the source, and a failure the
     * source shows moves too. The source's stage facts and unlink records move
     * as well (an unlink record of a ref the survivor now links is dropped).
     * The survivor's fence becomes the highest fact id and its cause is
     * cleared, so a fact waiting from before the merge never overwrites its
     * stage. A read of the source's id then returns the survivor
     * (`resolveTaskId`).
     *
     * The blocker edges of the source move to the survivor, in both
     * directions: what waited on the source waits on the survivor, and what
     * the source waited on, the survivor waits on. The edge between the two
     * Tasks and any edge the survivor has already are dropped. Each Task whose
     * blockers changed gets a `task.updated` with `changes.blockedBy` (the
     * source reports all its blockers as removed, the survivor reports the
     * ones it gained), and every Task at the end of a moved edge is announced.
     *
     * Fails with `NotFound` when either Task does not exist or is deleted, with
     * `InvalidState` when either is at `done` or `dropped` and when the moved
     * edges would make the survivor wait on itself through other Tasks
     * (`details.reason` is `blocker-cycle`, and the message names the path;
     * nothing is written), and with `Validation` when the Tasks are the same,
     * one is already merged, or the result would hold more labels or a longer
     * description than a Task may.
     */
    merge: (
      id: Id,
      input: TaskMergeInput,
    ): Effect.Effect<
      Task,
      Unauthenticated | Forbidden | Validation | NotFound | InvalidState | SqlError
    > =>
      Effect.gen(function* () {
        yield* requireUserActor("task.merge", ONLY_THE_USER_MERGES);
        const stamp = yield* currentStamp;
        return yield* withTransaction(
          sql,
          Effect.gen(function* () {
            const sourceId = id;
            const targetId = input.intoTaskId;
            const { source, target, sourceState, targetState, addedLabels, description } =
              yield* checkMergeable(sourceId, targetId);

            yield* tasks.markMerged(sourceId, targetId);
            yield* tasks.moveEntityLinks(sourceId, targetId);
            // Merging is a person's act, so every fact recorded so far is
            // overruled for the survivor, the moved ones included: the
            // decision is made after the facts moved, and `updateTask` below
            // writes no stage.
            yield* facts.moveFactsAndSuppressions(sourceId, targetId);
            yield* tasks.writeStageDecision(targetId, yield* stageDecisions.decideStageOfMerge());
            yield* linkOwners.moveTaskLinks(sourceId, targetId);
            yield* leads.settleLeadAfterMerge({ survivorTaskId: targetId, sourceTaskId: sourceId });
            yield* tasks.moveStageClaim(sourceId, targetId);
            yield* tasks.moveWorkspaces(sourceId, targetId);
            // The entries move before the survivor gains its own, and unedited:
            // a handoff entry still names its run, which moved just above.
            yield* tasks.moveProvenance(sourceId, targetId);
            // The checks have found no loop, so the moved edges keep the
            // stored relation a DAG. The survivor reports what it gained in
            // its own `task.updated` below; every other Task whose blockers
            // changed gets one here, and every Task at the end of a moved
            // edge is announced.
            const movedEdges = yield* blockers.moveEdges(sourceId, targetId);
            yield* recordEdgeWrite(
              {
                changes: movedEdges.changes.filter((change) => change.taskId !== targetId),
                touchedTaskIds: movedEdges.touchedTaskIds,
              },
              stamp,
              yield* nowIso,
            );
            const gainedBlockers = movedEdges.changes.find((change) => change.taskId === targetId);

            // The failure the survivor shows is the newer of the two, and a
            // merge always raises the revision, so a recovery from before it
            // cannot overwrite the result.
            const failedRunId =
              sourceState.failedRunId === undefined || targetState.failedRunId === undefined
                ? (sourceState.failedRunId ?? targetState.failedRunId)
                : yield* tasks.chooseNewerRun(sourceState.failedRunId, targetState.failedRunId);
            yield* tasks.recordMergedFailure(targetId, failedRunId);

            // Through `updateTask`, so the survivor gets its `task.updated`
            // event, with the merge entry and what the labels, the
            // description and the Initiative gained. `updateTask` does not
            // check the Initiative, which is why a closed one can be taken.
            const survivor = yield* updateTask(
              targetId,
              {
                ...(description === target.description ? {} : { description }),
                ...(target.initiativeId === undefined && source.initiativeId !== undefined
                  ? { initiativeId: source.initiativeId }
                  : {}),
                ...(addedLabels.length === 0 ? {} : { addLabels: addedLabels }),
                ...(gainedBlockers === undefined
                  ? {}
                  : {
                      blockedBy: { added: gainedBlockers.added, removed: gainedBlockers.removed },
                    }),
                provenance: [{ mergedTaskId: sourceId }],
              },
              stamp,
            );
            yield* tasks.deleteSummary(sourceId);
            // The survivor gained Threads and runs. `updateTask` has marked its summary when the
            // description changed, and marking twice would raise the revision twice.
            if (description === target.description) yield* markSummaryDirty(targetId);
            // The entry names both Tasks, so clients read both again.
            yield* audit.append({
              kind: "task.merged",
              actor: stamp,
              record: { topic: "task", ids: [targetId, sourceId] },
              payload: { taskId: sourceId, intoTaskId: targetId, snapshot: source },
              at: survivor.updatedAt,
            });
            return survivor;
          }),
        );
      }),

    /**
     * Checks whether `merge` would accept merging the Task `id` into the Task
     * `intoTaskId`, and writes nothing. Returns `{}` when it would, and
     * `{ refusal }` when it would not, holding the message `merge` would fail
     * with. It runs every check `merge` runs before it writes (`checkMergeable`):
     * the same Task twice, a Task that is unknown, deleted, merged or finished,
     * too many labels or too long a description, and a loop of blockers (the
     * message names the path). It does not ask who the caller is, so a session
     * may check a merge it may not make. Needs the grant `task.read`.
     *
     * It is a pre-check, so a client can show the refusal before a drop. The
     * Tasks may change before the merge, and the merge decides.
     */
    checkMerge: (
      id: Id,
      intoTaskId: Id,
    ): Effect.Effect<TaskMergeCheck, Unauthenticated | Forbidden | SqlError> =>
      Effect.gen(function* () {
        yield* requireGrant("task.read");
        return yield* checkMergeable(id, intoTaskId).pipe(
          Effect.as({}),
          Effect.catchIf(
            (error): error is NotFound | Validation | InvalidState =>
              error instanceof NotFound ||
              error instanceof Validation ||
              error instanceof InvalidState,
            (error) =>
              Effect.succeed({
                refusal:
                  error instanceof Validation
                    ? (error.error.details.issues[0]?.message ?? error.error.message)
                    : error.error.message,
              }),
          ),
        );
      }),

    /**
     * Makes the Task `taskId` wait on the Task `blockedByTaskId`, and returns
     * the waiting Task and whether the call changed anything (`changed`).
     * Either id may be one that was merged into another Task: both are
     * followed to their survivors first. In one transaction it checks that
     * the two are not the same Task, checks that the blocker does not wait on
     * the Task already (directly or through other Tasks, whatever their
     * stage), writes the edge stamped with the caller, and reports
     * `changes.blockedBy` in a `task.updated` of the waiting Task. Both Tasks
     * are announced. The stored edges never form a loop: the writer is
     * single, so of two calls that would close a loop together, the second
     * runs after the first committed and is refused.
     *
     * An edge that is there already changes nothing and writes nothing, and
     * `changed` is false. A blocker at `landed`, `done` or `dropped` is
     * stored like any other and just does not count on the card.
     *
     * Fails with `NotFound` when either Task does not exist or is deleted, with
     * `Validation` when both ids stand for one Task, and with `InvalidState`
     * (`details.reason` is `blocker-cycle`) when the blocker waits on the Task
     * already; the message names the path. Needs the grant `task.update`.
     */
    addBlocker: (
      taskId: Id,
      blockedByTaskId: Id,
    ): Effect.Effect<
      TaskChangeResult,
      Unauthenticated | Forbidden | NotFound | Validation | InvalidState | SqlError
    > =>
      Effect.gen(function* () {
        yield* requireGrant("task.update");
        const actor = yield* currentStamp;
        return yield* withTransaction(
          sql,
          Effect.gen(function* () {
            const { waiting, blocker } = yield* readTasksOfBlocker(taskId, blockedByTaskId);
            const loop = yield* blockers.findBlockerLoop(waiting.id, blocker.id);
            if (loop.length > 0) {
              return yield* Effect.fail(
                createInvalidStateError(describeBlockerLoop(loop), { reason: "blocker-cycle" }),
              );
            }
            const at = yield* nowIso;
            if (!(yield* blockers.insertEdge(waiting.id, blocker.id, at, actor))) {
              return { task: waiting, changed: false };
            }
            yield* recordEdgeWrite(
              buildEdgeWrite([{ taskId: waiting.id, blockedById: blocker.id }], []),
              actor,
              at,
            );
            return { task: waiting, changed: true };
          }),
        );
      }),

    /**
     * Makes the Task `taskId` stop waiting on the Task `blockedByTaskId`, and
     * returns the waiting Task and whether the call changed anything
     * (`changed`). Ids that were merged into another Task are followed, as in
     * `addBlocker`, and a blocker at any stage can be removed. Reports
     * `changes.blockedBy` in a `task.updated` of the waiting Task and
     * announces both Tasks.
     *
     * An edge that is not there changes nothing and writes nothing, and
     * `changed` is false. Fails with `NotFound` when either Task does not
     * exist or is deleted, and with `Validation` when both ids stand for one
     * Task. Needs the grant `task.update`.
     */
    removeBlocker: (
      taskId: Id,
      blockedByTaskId: Id,
    ): Effect.Effect<
      TaskChangeResult,
      Unauthenticated | Forbidden | NotFound | Validation | SqlError
    > =>
      Effect.gen(function* () {
        yield* requireGrant("task.update");
        const actor = yield* currentStamp;
        return yield* withTransaction(
          sql,
          Effect.gen(function* () {
            const { waiting, blocker } = yield* readTasksOfBlocker(taskId, blockedByTaskId);
            if (!(yield* blockers.deleteEdge(waiting.id, blocker.id))) {
              return { task: waiting, changed: false };
            }
            yield* recordEdgeWrite(
              buildEdgeWrite([], [{ taskId: waiting.id, blockedById: blocker.id }]),
              actor,
              yield* nowIso,
            );
            return { task: waiting, changed: true };
          }),
        );
      }),

    /**
     * Takes every live Task (not deleted, not merged into another Task, at
     * any stage) off the Initiative `initiativeId`, and returns the ids of the
     * Tasks it took off, in id order. Each Task gets one `task.updated` with
     * `changes.initiativeId` of `{ old: initiativeId, new: null }`, and one
     * `task` announcement. Does nothing for an Initiative with no Tasks.
     *
     * The caller deletes the Initiative, in the same transaction: this joins
     * the caller's transaction or opens one, so the Tasks and the Initiative
     * change together. It does not check that the Initiative exists, because
     * the caller owns that record.
     *
     * Permission: the user only, with the grant `task.update`. It fails with
     * `Forbidden` for any other caller.
     *
     * The announcement is a plain `task` push, like every edit of a field of
     * the Task record: the list and the record of a Task carry `initiativeId`,
     * and a derived push leaves those stale. Deleting an Initiative is rare.
     */
    clearInitiative: (
      initiativeId: string,
    ): Effect.Effect<ReadonlyArray<string>, Unauthenticated | Forbidden | SqlError> =>
      Effect.gen(function* () {
        yield* requireUserActor("task.update", ONLY_THE_USER_CLEARS_INITIATIVE);
        const actor = yield* currentStamp;
        return yield* withTransaction(
          sql,
          Effect.gen(function* () {
            const at = yield* nowIso;
            const cleared = yield* tasks.clearInitiative(initiativeId, at);
            for (const taskId of cleared) {
              yield* platformEvents.emit({
                kind: "task.updated",
                actor,
                payload: {
                  taskId,
                  changes: { initiativeId: { old: initiativeId, new: null } },
                },
                at,
              });
              yield* announce({ _tag: "record", topic: "task", id: taskId, kind: "updated" });
            }
            return cleared;
          }),
        );
      }),

    /**
     * Returns the Task a session being written joins, or `undefined` when it
     * joins none. `created` is true when the join made the Task for this
     * session, and false when the session joined an existing one. The first
     * source that gives a Task wins:
     *
     * 1. `requestedTaskId`, the Task the spawn named. It is the one source
     *    that can be refused: it fails with `NotFound` when there is no such
     *    Task or it is deleted, and with `InvalidState` when it is at `done`
     *    or `dropped`, because new work on a finished Task is a contradiction
     *    the caller should hear about. A `thread` that the user starts this
     *    way also ends the Task's failure and raises its `failure_revision`,
     *    because the user has taken the Task up. A Thread started this way by
     *    a session leaves the failure as it is, and no other source ends it.
     * 2. `callerTaskId`, the Task of the session that spawned this one, or of
     *    the parent of a fork. Only a joinable Task counts.
     * 3. The Task of the workspace, when the workspace is ephemeral and the
     *    Task is joinable. A main workspace is shared by whatever runs in it,
     *    so it has no Task of its own, and this source is skipped for it and
     *    for a session with no workspace.
     * 4. A new Task, only for a `thread`. An `agent` session never makes one.
     *
     * Sources 2 and 3 never refuse: a Task that is deleted, missing or
     * finished gives nothing, and the next source decides. When a session
     * joins a Task in an ephemeral workspace that has no joinable Task, the
     * workspace's row is written, so the next Thread in the workspace joins
     * the same Task.
     *
     * It checks no grant. Starting a Thread was already allowed by
     * `session.spawn`, and the Task follows from it. It joins the caller's
     * transaction, so the choice is atomic with the write of the session and
     * with the check that stops a retried call from placing a second session.
     * The `title` and `projectId` are the new session's; they are used only
     * when a new Task is made. A new Task is stamped with the current actor,
     * which dies when there is none.
     */
    joinSession: (input: {
      readonly requestedTaskId: string | undefined;
      readonly callerTaskId: string | undefined;
      readonly workspaceId: string | null;
      /** The id the session row will get. It leads a Task made here for a Thread. */
      readonly sessionId: string;
      readonly sessionKind: "thread" | "agent";
      readonly title: string;
      readonly projectId: string | undefined;
    }): Effect.Effect<
      { readonly taskId: string; readonly created: boolean } | undefined,
      NotFound | InvalidState | SqlError
    > =>
      withTransaction(
        sql,
        Effect.gen(function* () {
          // A Task merged into another is joined as the survivor. This reads
          // inside the transaction that writes the join, so a merge cannot come
          // between the read and the write.
          const requestedTaskId =
            input.requestedTaskId === undefined
              ? undefined
              : yield* tasks.resolveTaskId(input.requestedTaskId);
          const callerTaskId =
            input.callerTaskId === undefined
              ? undefined
              : yield* tasks.resolveTaskId(input.callerTaskId);
          const joinableTaskId =
            requestedTaskId === undefined
              ? yield* readJoinableTaskId(callerTaskId)
              : yield* requireJoinableTask(requestedTaskId);
          // The user took the Task up by naming it, so its failure is handled. An agent that
          // starts a Thread on the Task has handled nothing yet.
          const actor = yield* CurrentActor;
          if (
            requestedTaskId !== undefined &&
            input.sessionKind === "thread" &&
            actor._tag === "user"
          ) {
            if (yield* tasks.endFailure(requestedTaskId)) {
              yield* announceTaskFailureChange(requestedTaskId);
            }
          }
          const taskId = yield* joinExistingTaskRecordingWorkspace({
            joinableTaskId,
            workspaceId: input.workspaceId,
          });
          if (taskId !== undefined) {
            if (input.sessionKind === "thread") yield* markSummaryDirty(taskId);
            return { taskId, created: false };
          }
          if (input.sessionKind === "agent") return undefined;
          // The Thread leads the Task it makes (lead.ts), so the Task is
          // written with that lead and `task.created` carries it.
          const task = yield* makeThreadTask(
            { ...input, leadSessionId: input.sessionId },
            input.workspaceId,
            yield* currentStamp,
          );
          yield* markSummaryDirty(task.id);
          return { taskId: task.id, created: true };
        }),
      ),

    /**
     * Keeps the lead of the Tasks a session left and joined true, after the
     * session's row was written or its `task_id` changed (see `lead.ts` for
     * the rules). It joins the caller's transaction, which must be the one
     * that wrote the membership, and checks no grant. It announces every Task
     * whose lead changed, so a client that reads the Task sees the new lead,
     * and announces nothing when no lead changed. `continuedFromSessionId` is
     * set only for a fork made by `session.continue`, never for a spawned
     * child.
     */
    settleLeadAfterMove: (move: SessionTaskMove): Effect.Effect<void, SqlError> =>
      withTransaction(
        sql,
        Effect.gen(function* () {
          for (const taskId of yield* leads.settleLeadAfterMove(move)) {
            yield* announce({ _tag: "record", topic: "task", id: taskId, kind: "updated" });
          }
        }),
      ),

    /**
     * Returns the title of the Task the session leads, or none when it leads
     * no open Task (see `lead.ts`). Reads only, and checks no grant.
     */
    readLedTaskTitle: (sessionId: string): Effect.Effect<Option.Option<string>, SqlError> =>
      leads.readLedTaskTitle(sessionId),

    /**
     * Returns the Task a Thread has when it is taken off Done. The Thread
     * keeps its own Task (`currentTaskId`) while that is joinable, and nothing
     * else is read or written. Otherwise it joins the joinable Task of its
     * ephemeral workspace, or gets a new Task (sources 3 and 4 of
     * `joinSession`). A Thread always ends up with a Task, so it always
     * returns one.
     *
     * It is a method of its own, not a call of `joinSession`, because a
     * reopen names no Task: it cannot fail with `NotFound` or
     * `InvalidState`. It checks no grant and joins the caller's transaction,
     * for the reasons given at `joinSession`. A new Task is stamped with
     * `actor`, the actor of the reopen.
     */
    rejoinThread: (input: {
      /** The reopened Thread. It leads a Task made here for it. */
      readonly sessionId: string;
      readonly currentTaskId: string | undefined;
      readonly workspaceId: string | null;
      readonly title: string;
      readonly projectId: string | undefined;
      readonly actor: string;
    }): Effect.Effect<string, SqlError> =>
      withTransaction(
        sql,
        Effect.gen(function* () {
          // A Thread whose Task was merged away keeps the survivor.
          const keptTaskId = yield* readJoinableTaskId(
            input.currentTaskId === undefined
              ? undefined
              : yield* tasks.resolveTaskId(input.currentTaskId),
          );
          const taskId =
            keptTaskId ??
            (yield* joinExistingTaskRecordingWorkspace({
              joinableTaskId: undefined,
              workspaceId: input.workspaceId,
            })) ??
            (yield* makeThreadTask(
              { ...input, leadSessionId: input.sessionId },
              input.workspaceId,
              input.actor,
            )).id;
          // The Task has a live Thread again, in each of the three cases.
          yield* markSummaryDirty(taskId);
          return taskId;
        }),
      ),

    /**
     * Returns the id of the Task a Thread is moved to (`session.moveToTask`).
     * With `requestedTaskId` it is that Task, or its survivor when it was
     * merged (`resolveTaskId`), and it must be joinable: it fails with
     * `NotFound` when there is no such Task or it is deleted, and with
     * `InvalidState` when it is at `done` or `dropped`. Without it, it makes a
     * new Task from the Thread (`title` and `projectId`), stamped with
     * `actor`, and returns that.
     *
     * Unlike a join, it records no workspace for a new Task: the workspace
     * keeps its Task, so the next Thread started there still joins that one.
     * It checks no grant and joins the caller's transaction. It does not move
     * the Thread, and marks no summary: the caller does both.
     */
    chooseTaskForMovedThread: (input: {
      readonly requestedTaskId: string | undefined;
      readonly title: string;
      readonly projectId: string | undefined;
      readonly actor: string;
    }): Effect.Effect<string, NotFound | InvalidState | SqlError> =>
      withTransaction(
        sql,
        Effect.gen(function* () {
          if (input.requestedTaskId !== undefined) {
            return yield* requireJoinableTask(yield* tasks.resolveTaskId(input.requestedTaskId));
          }
          return (yield* makeTaskFromThread(input, input.actor)).id;
        }),
      ),

    /**
     * Records that the run `runId` started on the Task `taskId`, in the
     * caller's transaction, which is the transaction that inserts the run. So
     * a start that is refused, and rolls back, ends no failure.
     *
     * - It raises the Task's `failure_revision`, whether or not the Task shows
     *   a failure, because it changes who is handling the Task's failure.
     * - When the Task shows a failure, it clears it, and keeps a row so that
     *   `restoreRecoveredFailure` can bring it back. A second start finds no
     *   failure and writes no row.
     * - A Task with no row yet has nothing to clear, as in a handoff that
     *   starts its run before it creates the Task. It clears nothing.
     * - When the Task links an External Entity, it announces an
     *   `externalEntity` change, so the Inbox card names the workflow now
     *   working on it.
     *
     * It checks no grant: whoever may start the run may start it on the Task.
     */
    recordRunStart: (input: {
      readonly taskId: string;
      readonly runId: string;
    }): Effect.Effect<void, SqlError> =>
      withTransaction(
        sql,
        Effect.gen(function* () {
          const clearedFailure = yield* tasks.recordRunStart(input.taskId, input.runId);
          if (clearedFailure) {
            yield* announceTaskFailureChange(input.taskId);
          }
          yield* announceRunChangeOnLinkedEntity(input.taskId);
        }),
      ),

    /**
     * Records that a run ended on the Task `taskId`, in the caller's
     * transaction, which is the one that writes the run's ending. It only
     * announces: when the Task links an External Entity, an `externalEntity`
     * change, so the Inbox card stops naming the workflow (see
     * `announceRunChangeOnLinkedEntity`). It checks no grant, as
     * `recordRunStart` does.
     */
    recordRunEnd: (input: { readonly taskId: string }): Effect.Effect<void, SqlError> =>
      withTransaction(sql, announceRunChangeOnLinkedEntity(input.taskId)),

    /**
     * Makes the run `runId` the failure the Task `taskId` shows, in the
     * caller's transaction, which is the one that writes the run's ending. It
     * raises the Task's `failure_revision`. Does nothing for a Task that is
     * deleted or missing. A failure stays until a run starts on the Task, so a
     * Task at any stage keeps it, and so does one that has a newer completed
     * run.
     *
     * It writes no `task.updated` event: the failure is not a field of the
     * Task that a trigger can watch. It announces a plain `task` push so that
     * clients read the Task and the failure dot again.
     */
    recordRunFailure: (input: {
      readonly taskId: string;
      readonly runId: string;
    }): Effect.Effect<void, SqlError> =>
      withTransaction(
        sql,
        Effect.gen(function* () {
          if (yield* tasks.setFailedRun(input.taskId, input.runId)) {
            yield* announceTaskFailureChange(input.taskId);
          }
        }),
      ),

    /**
     * Puts back the failure that the start of the run `runId` ended: the
     * Undo of Try again. A Thread started by name ends a failure too, but it
     * writes no row to restore from, so it has no Undo. Runs in the
     * caller's transaction, and checks everything in one statement. It
     * restores only when the start left a row not used before, the Task is
     * not deleted or finished, and the Task's `failure_revision` is still the
     * one right after that start. A newer failure, a newer run start, Done and
     * Drop all raise the revision, so none of them is ever overwritten.
     *
     * Returns `{ restored: true }`, or `{ restored: false, reason }` having
     * changed nothing. A restore writes a `task.failureRestored` audit entry
     * stamped with the current actor, which dies when there is none.
     */
    restoreRecoveredFailure,

    /**
     * Returns the row that the start of the run `runId` left when it ended a
     * failure (the Task, the failure it ended, and the first answer to its
     * Undo), or none when the start ended no failure. Checks no grant: the
     * caller of `task.undoTryAgain` has done that.
     */
    readFailureRecovery: (runId: string) => tasks.readFailureRecovery(runId),

    /**
     * Stores the first answer to the Undo of the run start `runId`, in the
     * caller's transaction, so that a repeat of the Undo returns it. Does
     * nothing when an answer is stored already.
     */
    storeTryAgainUndo: (runId: string, answer: TryAgainUndo): Effect.Effect<void, SqlError> =>
      tasks.storeTryAgainUndo(runId, answer),

    /**
     * Marks the summary of the Task `taskId` as out of date, in the caller's
     * transaction, and wakes the summary writer once that transaction
     * commits (`TaskSummaryWake`). Call it from the transaction of the change
     * the summary reads, so a crash cannot lose the change.
     *
     * When the mark starts a dirty cycle on a Task that has a written summary,
     * it announces the Task as a derived change (as the summary writer does), so
     * clients draw the summary as stale. Later marks of the same cycle announce
     * nothing.
     *
     * It raises the row's `dirty_revision`. It sets `dirty_at` to now only
     * when the row is clean, so `dirty_at` is the first change since the last
     * summary and the writer waits `SUMMARY_QUIET_SECONDS` after that one;
     * later changes do not push it back. It keeps
     * `next_attempt_at`, so changes never lift the pacing of the model calls.
     * A Task that is deleted, merged or finished is left alone. It checks no
     * grant and waits for nothing.
     */
    markSummaryDirty,

    /**
     * Counts the links of the Task `taskId` (or of the Task it was merged
     * into): how many are open or cannot be read, and how many are completed.
     * A link to a context kind, to an abandoned thing, or to a ref nothing is
     * known of counts as neither (see `countLinkedWork` in `linked-work.ts`).
     * One batch through `LinkedEntities`. It checks no grant.
     */
    countLinkedWork: linked.countLinkedWork,

    /**
     * Runs `write`, which changes External Entities, and writes the facts
     * that change makes for the live Tasks that link a changed thing: at most
     * one fact per Task and thing, each with a `task.entityChanged` event. It
     * returns what `write` returned. A write that changes no lifecycle, and no
     * readability or completeness that moves a Task's counts, writes nothing,
     * and when no live Task links any of `refs` the cost is one statement.
     * It joins the caller's transaction or opens one, so the write and its
     * facts commit together. It checks no grant: its caller is the ingest.
     */
    recordEntityFactsAround: linked.recordEntityFactsAround,

    /**
     * Writes a first-sight fact for every link of every live Task to a piece
     * of work that has a lifecycle, in the caller's transaction. Called once,
     * when a shipped workflow is first installed.
     */
    recordFirstInstallFacts: linked.recordFirstInstallFacts,

    /**
     * Gives the Task made for a Thread the Thread's generated title. It
     * renames the Task only when the Task is not deleted, merged or finished,
     * its title is still `from` (the title it was made with), and `to` is a
     * different title. A Task someone renamed since is left alone. Does
     * nothing otherwise. `taskId` is taken as it is, never followed to a
     * survivor: a Task merged away must not rename the Task it joined.
     *
     * It runs after a commit with no request behind it, so the rename is
     * stamped with the system actor and never reads the current one
     * (`currentStamp` dies without an actor). It is an ordinary Task update
     * and writes a `task.updated` event.
     */
    adoptGeneratedTitle: (input: {
      readonly taskId: string;
      readonly from: string;
      readonly to: string;
    }): Effect.Effect<void, NotFound | Validation | SqlError> =>
      withTransaction(
        sql,
        Effect.gen(function* () {
          if (input.to === input.from) return;
          const found = yield* tasks.live(input.taskId);
          if (
            Option.isNone(found) ||
            isFinishedStage(found.value.stage) ||
            found.value.title !== input.from
          ) {
            return;
          }
          yield* updateTask(input.taskId, { title: input.to }, SYSTEM_ACTOR);
        }),
      ),

    /**
     * Soft-deletes a task, clears its pending summary and withdraws the open
     * decisions about it. The row
     * stays, so the log and the runs that reference the task still point at
     * something. Fails with `NotFound` if the task does not exist or is
     * already deleted. It also fails with
     * `NotFound` for a task that was merged into another, naming the survivor,
     * because an old id must never delete the task that took over.
     */
    delete: (
      id: Id,
    ): Effect.Effect<Record<string, never>, Unauthenticated | Forbidden | NotFound | SqlError> =>
      Effect.gen(function* () {
        yield* requireGrant("task.delete");
        return yield* withTransaction(
          sql,
          Effect.gen(function* () {
            // The id is taken as it is, never followed to a survivor: a stale id
            // (an old link, a CLI call) must not delete the Task that took over.
            const survivorId = yield* tasks.resolveTaskId(id);
            if (survivorId !== id) {
              const survivor = yield* tasks.live(survivorId);
              return yield* Effect.fail(
                createNotFoundError(
                  Option.isSome(survivor)
                    ? `this task was merged into ${survivor.value.title} (${survivorId}); delete that task if you mean it`
                    : `this task was merged into another task (${survivorId}), which no longer exists`,
                ),
              );
            }
            yield* softDeleteTask(id);
            return {};
          }),
        );
      }),
  };
});

/** The task service. */
export class TaskService extends Context.Service<TaskService, Effect.Success<typeof make>>()(
  "hercule/controller/tasks/TaskService",
) {}

export const TaskServiceLayer: Layer.Layer<
  TaskService,
  never,
  SqlClient.SqlClient | AuditLog | PlatformEvents | Notifier | TaskLinkOwners | LinkedEntities
> = Layer.effect(TaskService)(make);
