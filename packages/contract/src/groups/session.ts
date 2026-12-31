/**
 * Sessions: one harness-backed agent conversation, as the API sees it. A
 * caller spawns a session, reads it and sends it input; the only thing a
 * caller can change is its model selection.
 *
 * `requestedAccessMode` and `accessMode` are both on the record because the
 * access-mode fallback of [06-providers section 8.4] must never be silent.
 */
import { Duration, Schema, SchemaGetter, Tuple } from "effect";
import {
  ATTACHMENT_DOWNLOAD_TIMEOUT,
  AccessMode,
  ApprovalDecision,
  type ApprovalRequest,
  Fact,
  ModelSelection,
  OpenRequest,
  isAsyncQuestion,
  OutputSchema,
  QuestionAnswers,
  SESSION_INPUT_DEADLINE,
  SubagentId,
  Usage,
  UsageReport,
  StartingRevision,
  TurnState,
} from "@hercule/protocol";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import { closedStruct } from "../closed";
import {
  Conflict,
  Forbidden,
  Internal,
  InvalidState,
  NotFound,
  Unauthenticated,
  Validation,
} from "../errors";
import { Actor, Id, Timestamp, TimestampWithOffset } from "../ids";
import { UnenforcedSpecField } from "./agent";
import { ArtifactRevisionNumber } from "./artifact";
import { AttachmentId, MAX_ATTACHMENTS_PER_INPUT } from "./attachment";
import { McpServerIds, SessionMcpServer } from "./mcp-server";
import { PermissionRequest } from "./permission";
import { SessionSkillList } from "./session-skill";
import { TaskTitle } from "./task-title";
import { Branch } from "./workspace";
import { MAX_PAGE_LIMIT, page, pageParams } from "../pagination";
import { Authenticated } from "../security";
import { DedupKey, SearchText, atMost, bounded, nonBlankLine } from "../strings";

/**
 * The request, subagent and usage vocabulary comes from the runner protocol;
 * the API returns it unchanged.
 */
export {
  ApprovalDecision,
  OpenRequest,
  QuestionAnswers,
  SubagentId,
  Usage,
  UsageReport,
  isAsyncQuestion,
};
export type { ApprovalRequest };

/** Checks whether `value` is a subagent's id, such as one read back from storage. */
export const isSubagentId = Schema.is(SubagentId);

/**
 * A Request one agent of a session has open: the request exactly as the
 * harness opened it, and the subagent that asked. The agent is parked on it,
 * except on an async question, which the agent does not wait on.
 *
 * - `subagentId` is absent when the session's own agent asked.
 * - `subagentName` is the asking subagent's name: its `description`, else its
 *   `agentType`, read from its Subagent record every time the session is
 *   read, so it is never older than the record. It is absent when the
 *   session's own agent asked, and when the record holds neither field.
 */
export const SessionRequest = OpenRequest.mapMembers(
  Tuple.map(
    Schema.fieldsAssign({
      subagentId: Schema.optionalKey(SubagentId),
      subagentName: Schema.optionalKey(Schema.String),
    }),
  ),
);

export type SessionRequest = Schema.Schema.Type<typeof SessionRequest>;

/**
 * The longest prompt or turn input text the API accepts: the text is sent to
 * the runner in one frame. Images are not part of it: a frame carries only a
 * reference to each one.
 */
export const MAX_PROMPT_LENGTH = 64 * 1024;

/** A prompt that must have text, for the payloads that cannot carry images. */
export const Prompt = bounded(1, MAX_PROMPT_LENGTH);

/**
 * The text of a session's prompt or input. It may be empty when the payload
 * carries images; `refuseEmptyPrompt` refuses a payload with neither.
 */
export const PromptText = bounded(0, MAX_PROMPT_LENGTH);

/** The images sent with a prompt or input, in the order the user attached them. */
const PromptAttachments = Schema.optionalKey(atMost(AttachmentId, MAX_ATTACHMENTS_PER_INPUT));

/** The message of the issue for a prompt or input with no text and no images. */
export const EMPTY_PROMPT_MESSAGE = "A prompt needs text or at least one image.";

/** The message of the issue for a spawn with no text, no images and no context. */
const EMPTY_SPAWN_PROMPT_MESSAGE = "A prompt needs text, an image, or context.";

/**
 * Refuses a session prompt or input with no text and no images. It checks
 * `text` or `prompt`, whichever field the payload names its text with, so one
 * filter serves every payload that carries `attachments`. The issue points at
 * that field, so a client can show it where the user types the text.
 */
export const refuseEmptyPrompt = Schema.makeFilter(
  (payload: {
    readonly text?: string;
    readonly prompt?: string;
    readonly attachments?: ReadonlyArray<string>;
  }) => {
    const field = payload.prompt === undefined ? "text" : "prompt";
    if ((payload[field] ?? "").length > 0 || (payload.attachments?.length ?? 0) > 0)
      return undefined;
    return { path: [field], issue: EMPTY_PROMPT_MESSAGE };
  },
);

/**
 * Refuses a spawn with no text, no images and no context. It is
 * `refuseEmptyPrompt` for `session.spawn`, which can start on context alone.
 */
const refuseEmptySpawnPrompt = Schema.makeFilter(
  (payload: {
    readonly prompt: string;
    readonly attachments?: ReadonlyArray<string>;
    readonly context?: ReadonlyArray<unknown>;
  }) =>
    payload.prompt.length > 0 ||
    (payload.attachments?.length ?? 0) > 0 ||
    (payload.context?.length ?? 0) > 0
      ? undefined
      : { path: ["prompt"], issue: EMPTY_SPAWN_PROMPT_MESSAGE },
);

/**
 * The status of a session:
 *
 * - `queued`: placement accepted it, but the runner is full or unreachable;
 * - `starting`: the start was sent and no `session.started` has come back yet;
 * - `idle`: running, with no turn in progress;
 * - `busy`: a turn is running;
 * - `exited`: the process is gone. An exited session with `resumable` true is
 *   resumed in place by its next input.
 */
export const SESSION_STATUSES = ["queued", "starting", "idle", "busy", "exited"] as const;

/**
 * Every session status except `exited`: the statuses of a session that is
 * still live. A read of the live sessions filters on these, and a live
 * session blocks deleting the runner, workspace and token it uses, so a
 * status left out here would let those be deleted under a running session.
 *
 * It is written out, not filtered from `SESSION_STATUSES`, because a status
 * filter must be a list that is never empty and `filter` cannot show that.
 * A test checks that it holds every status but `exited`, so a status added
 * later must be placed here or the test fails.
 */
export const LIVE_SESSION_STATUSES = [
  "queued",
  "starting",
  "idle",
  "busy",
] as const satisfies ReadonlyArray<SessionStatus>;

/**
 * The statuses of a session that is working: it is running a turn, or it is
 * about to (queued for a runner, or starting). An idle session is live but not
 * working. The Work board shows such a session as an agent at work, and an
 * archive refuses to cut one short. Typed as a plain list of statuses, so that
 * `includes` accepts any session's status.
 */
export const WORKING_SESSION_STATUSES: ReadonlyArray<SessionStatus> = [
  "queued",
  "starting",
  "busy",
];

export const SessionStatus = Schema.Literals(SESSION_STATUSES);

export type SessionStatus = Schema.Schema.Type<typeof SessionStatus>;

/**
 * The mark a user puts on a Thread they have finished with: when it was
 * marked Done, and by whom. It is not a status: a Done Thread can still be
 * running, and an exited one is not Done until someone marks it.
 */
export const ThreadDone = Schema.Struct({ at: Timestamp, by: Actor });

export type ThreadDone = Schema.Schema.Type<typeof ThreadDone>;

/**
 * The mark of a session the user has put away for good: when it was archived,
 * and by whom. The actor is always the user, because only the user archives.
 * An archived session takes no input and is never resumed, forked or
 * reopened; its transcript stays readable. Nothing clears the mark.
 */
export const SessionArchived = Schema.Struct({ at: Timestamp, by: Actor });

export type SessionArchived = Schema.Schema.Type<typeof SessionArchived>;

/**
 * The start of the name of the branch the controller creates a Thread's own
 * worktree on: the full name is this prefix and the last characters of the
 * session id, such as `hercule/thread-a1b2c3d4`. Clients use it to tell a
 * generated branch from one a person named.
 */
export const THREAD_BRANCH_PREFIX = "hercule/thread-";

/** The most characters a session's role may hold. */
export const MAX_ROLE_LENGTH = 24;

/**
 * A session's role: its one- or two-word name for its job, such as "review",
 * "tests" or "migration". One line, with no whitespace at either end, no
 * control or invisible formatting characters, and at most `MAX_ROLE_LENGTH`
 * characters. The zero-width non-joiner and joiner (U+200C and U+200D) are
 * allowed, because some scripts need them to shape letters and emoji
 * sequences need them to stay one emoji. A role names what the session does;
 * it is not a permission.
 */
export const SessionRole = nonBlankLine(MAX_ROLE_LENGTH).check(
  Schema.isTrimmed({ message: "must not start or end with whitespace" }),
  Schema.makeFilter((role: string) =>
    /(?![\u200C\u200D])[\p{Cc}\p{Cf}]/u.test(role)
      ? "must not hold control or invisible formatting characters"
      : undefined,
  ),
);

/**
 * What a session is, which every session has exactly one of:
 *
 * - `thread`: no Agent is behind it. A Thread that a run's step or an
 *   assistant started is still a `thread`;
 * - `run`: an Agent session that a run's agent step started;
 * - `assistant`: an Agent session that answers an assistant's conversation;
 * - `agent`: any other Agent session, such as one a Thread or another
 *   session spawned from an Agent.
 */
export const SESSION_KINDS = ["thread", "agent", "run", "assistant"] as const;

export const SessionKind = Schema.Literals(SESSION_KINDS);

export type SessionKind = Schema.Schema.Type<typeof SessionKind>;

export const Session = Schema.Struct({
  id: Id,
  /**
   * What the session is. Computed from `agentId`, `runId` and `conversationId`,
   * which stay as the records the session came from. Clients read `kind`
   * instead of testing those ids for null.
   */
  kind: SessionKind,
  /**
   * The session's title, capped at 80 characters. For an agent step's session
   * it is the run's workflow name and the step's id, as
   * `<workflow name> · <step id>`, and it never changes. For any other
   * session it starts as the opening prompt's first non-empty line. A
   * Thread's title is replaced once, shortly after it starts, by a title a
   * model generated from the first message, when text generation is
   * available; the cut-short title stays when it is not. Whether the
   * generated title was judged too vague is stored but not exposed here.
   */
  title: Schema.String,
  /**
   * The session's one- or two-word name for its job, such as "review". It is
   * the role given at spawn; else, for a Thread, the one generated with its
   * title; else null. Clients show the role, or the title cut short when it
   * is null. An agent session has only the role given at spawn. A fork takes
   * none from its parent. Once set, a role never changes: `session.update` has
   * no `role`.
   */
  role: Schema.NullOr(Schema.String),
  status: SessionStatus,
  /**
   * Computed when the session is read, never stored. True when all of these hold:
   *
   * - the session is `exited` and has a `nativeSessionId`;
   * - its runner is not retired, and its workspace is still ready;
   * - it answered no assistant's conversation, or that conversation still exists.
   *
   * True means the next input resumes it in place.
   */
  resumable: Schema.Boolean,
  /**
   * Computed when the session is read: true when the session exited before
   * its last resume started any turn, inputs wait for it, no input has been
   * stored since that resume, and it could otherwise be resumed (`resumable`).
   * Such a session is not resumed automatically, because it would most likely
   * die the same way again: its input waits, and the next input anyone sends
   * resumes it with all of it (the crash-loop guard). An
   * assistant's owner is told with a "can't be reached" notice when the hold
   * starts.
   */
  resumeHeld: Schema.Boolean,
  permissionProfileId: Id,
  /** The Agent this session was spawned from; `null` for a Thread. Kept only as a record of origin. */
  agentId: Schema.NullOr(Id),
  /**
   * The assistant's conversation this session answers; `null` for any other
   * session. Kept after the conversation is deleted, as a record of origin.
   */
  conversationId: Schema.NullOr(Id),
  /**
   * The run whose agent step started this session; `null` for any other
   * session. Kept after the run ends, as a record of origin.
   */
  runId: Schema.NullOr(Id),
  /** The id, in that run's plan, of the agent step this session runs; `null` when `runId` is. */
  stepId: Schema.NullOr(Schema.String),
  /**
   * The Provider Account the session runs on. An ended session keeps the id
   * after the account is deleted, as history.
   */
  providerAccountId: Id,
  /** The qualified id of the harness the session runs in. It never changes. */
  harnessId: Schema.String,
  /** The runner the session started on. A session never moves to another runner. */
  runnerId: Id,
  workspaceId: Schema.NullOr(Id),
  /** The project the thread belongs to. It only groups the thread; nothing is derived from it. */
  projectId: Schema.NullOr(Id),
  /**
   * The Task the session belongs to. Absent when it belongs to none: an
   * assistant's session, an Agent's session with no Task to join, the session
   * of a workflow step whose run has no Task, and a Thread that was Done or
   * archived before Tasks existed.
   */
  taskId: Schema.optionalKey(Id),
  requestedAccessMode: AccessMode,
  /** The mode the session actually runs in, after the access-mode fallback. */
  accessMode: AccessMode,
  /** The harness-native id, once the runner has reported its binding. */
  nativeSessionId: Schema.NullOr(Schema.String),
  /**
   * The model the session runs under now. It starts as the spec's and is
   * updated by `session.update` and by an input that carries a model or
   * options, so a resume or a fork uses the model the conversation ended on
   * rather than the one it started with.
   */
  modelSelection: ModelSelection,
  /** Set where this session was forked off another one; null otherwise. */
  parentSessionId: Schema.NullOr(Id),
  /**
   * The Requests the session's agents have open, oldest first; empty when
   * nothing waits on the user. Several can be open at once, from the
   * session's own agent and from its subagents, and each is answered on its
   * own, in any order. A Request closes when it is answered, when that agent
   * is stopped, or when the session exits. It also closes when the turn of
   * the agent that asked ends, except an async question, which stays open
   * after the turn.
   */
  openRequests: Schema.Array(SessionRequest),
  /**
   * The Permission Requests the session waits on the user to decide, oldest
   * first; empty when none is open. The agent keeps working while one is
   * open: it learns the decision as queued input. A request closes when it is
   * decided, or when the session exits.
   */
  openPermissionRequests: Schema.Array(PermissionRequest),
  /**
   * The session's Token Usage: every token its own agent and all its
   * subagents have used over the session's whole life, summed across its
   * processes. Absent until the harness reports exact usage. Incomplete counts appear only in `usageReport`.
   */
  usage: Schema.optionalKey(Usage),
  /** The known counts and their completeness; absent until usage is reported. */
  usageReport: Schema.optionalKey(UsageReport),
  /**
   * How many tool calls the session made over its whole life: its own
   * agent's and every subagent's, calls that start a subagent included. Each stored
   * `item.started` of a tool-call kind counts once, whichever agent reported
   * it, so a call that starts a subagent counts once, and that subagent's own
   * calls count too. It is counted from the stored events, not by adding up
   * each subagent's `toolCalls`.
   */
  toolCalls: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /**
   * How many subagents the session has, and how many of them are `running`.
   * Counted from the subagent records every time the session is read, never
   * stored. The session is announced when a subagent starts or settles, so a
   * client that shows the counts needs no `subagent` subscription; a
   * subagent's activity alone does not announce it.
   */
  subagentCounts: Schema.Struct({
    total: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    running: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
  createdAt: Timestamp,
  startedAt: Schema.NullOr(Timestamp),
  /** The time of the last exit. Kept while the session is resumed, and overwritten when it exits again. */
  exitedAt: Schema.NullOr(Timestamp),
  /**
   * The last time the session did something: it started, its status changed,
   * or its harness reported an event. Ending the session is not activity, so
   * an exited session keeps the time of what it did last; `exitedAt` holds the
   * exit.
   */
  lastActivityAt: Timestamp,
  /**
   * Set while the Thread is marked Done (`session.markDone`); absent when it
   * is not, and always absent on a session that is not a Thread.
   * `session.reopen` clears it, and so does new input to the Thread.
   */
  done: Schema.optionalKey(ThreadDone),
  /**
   * Set once the session is archived (`session.archive`); absent otherwise.
   * An archived Thread always has `done` too. When every Thread of a
   * workspace is archived, every Agent session of that workspace is archived
   * with them, so a sidebar row is archived whole. Final: nothing clears it.
   */
  archived: Schema.optionalKey(SessionArchived),
  /**
   * The last time the Thread was reopened: by `session.reopen`, or by new
   * input while it was Done. Absent until it is first reopened. A list of
   * Threads sorts on the later of this and `createdAt`, so a reopened Thread
   * comes back at the top.
   */
  reopenedAt: Schema.optionalKey(Timestamp),
  /**
   * When the session's own agent last ended a turn, however it ended:
   * completed, failed or interrupted. Absent until a turn has ended. It is the
   * controller's clock, as is `seenThroughAt`, so the two compare.
   */
  lastTurnEndedAt: Schema.optionalKey(Timestamp),
  /**
   * How the turn that ended at `lastTurnEndedAt` ended: `completed`, `failed`,
   * or `interrupted` when someone stopped it or an exit that is not a fault
   * cut it off. A turn an exit cut off is `failed` when the harness crashed,
   * went away unasked or fell silent. Absent until a turn has ended, and on a
   * session whose last turn ended before the state was stored.
   */
  lastTurnState: Schema.optionalKey(TurnState),
  /**
   * How far the user has seen the session: the end of the latest turn they
   * saw, or the session's creation. Absent means the user has never seen it.
   * A session is unread when `lastTurnEndedAt` is later than this. A Thread
   * the user starts has it set to `createdAt`; a session an agent or a run
   * starts has none until the user marks it seen (`session.markSeen`).
   */
  seenThroughAt: Schema.optionalKey(Timestamp),
  /**
   * When the user snoozed the session (`session.snooze`). Absent while it is
   * not snoozed. The controller clears it, with `snoozedUntil`, when the
   * session ends a turn or opens a Request (the news that wakes a Thread);
   * it never clears it when `snoozedUntil` passes, so a client treats a
   * snooze whose `snoozedUntil` lies in the past as over.
   */
  snoozedAt: Schema.optionalKey(Timestamp),
  /**
   * The time the snooze ends. Absent with `snoozedAt` present means the
   * session is snoozed until it has news.
   */
  snoozedUntil: Schema.optionalKey(Timestamp),
  /**
   * The id one `session.snooze` call shares among the sessions it snoozed:
   * present exactly when `snoozedAt` is. The controller wakes the sessions
   * with the same id together, so a client that groups sessions treats them
   * as snoozed together only when the ids are equal. Opaque.
   */
  snoozeId: Schema.optionalKey(Schema.String),
  /** When the user pinned the Thread (`session.pin`). Absent while it is not pinned. */
  pinnedAt: Schema.optionalKey(Timestamp),
  /**
   * The fields this session was spawned with that its harness ignores.
   * Computed from the harness's declared capabilities every time the session
   * is read.
   */
  unenforced: Schema.Array(UnenforcedSpecField),
  /**
   * The session's own list of MCP Servers, in the order it was given: empty
   * for a session that has none, and always empty for a session that is not a
   * Thread. Changing a Project's list or the thread default later never
   * touches it.
   */
  mcpServers: Schema.Array(SessionMcpServer),
});

export type Session = Schema.Schema.Type<typeof Session>;

/**
 * How a subagent stands, computed from its turns:
 *
 * - `running`: one of its turns is open;
 * - `completed`, `failed`: how its last turn ended;
 * - `stopped`: its last turn was interrupted, or it was still running when
 *   its session's process exited.
 *
 * A subagent its parent gives more work goes back to `running`.
 */
export const SUBAGENT_STATUSES = ["running", "completed", "failed", "stopped"] as const;

export const SubagentStatus = Schema.Literals(SUBAGENT_STATUSES);

export type SubagentStatus = Schema.Schema.Type<typeof SubagentStatus>;

/**
 * An agent a session's harness delegated work to while the session runs. It
 * is part of its session, never a session of its own, so it is read through
 * its session. Every field is written as the session's events arrive, so a
 * list row needs no second read.
 */
export const Subagent = Schema.Struct({
  /** The harness's own id for the subagent, unique within its session. */
  id: SubagentId,
  sessionId: Id,
  /** The subagent that started this one; absent when the session's own agent did. */
  parentSubagentId: Schema.optionalKey(SubagentId),
  /** The `subagent` item that started it, in its parent's transcript. */
  itemId: Schema.optionalKey(Schema.String),
  /** The short task name its parent gave it, else the first line of the brief its parent gave it. */
  description: Schema.optionalKey(Schema.String),
  /** The harness's name for the kind of agent: Claude's `subagent_type`, Codex's role. */
  agentType: Schema.optionalKey(Schema.String),
  /** The model its latest turn ran on, as the harness reports it. */
  model: Schema.optionalKey(Schema.String),
  status: SubagentStatus,
  /** How many of its items were tool calls of any kind, calls on subagents included. */
  toolCalls: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** One line saying what it is doing now, while it runs; absent once it has ended. */
  activity: Schema.optionalKey(Schema.String),
  /** The first line of its last message, once it has ended. */
  result: Schema.optionalKey(Schema.String),
  /**
   * Its own Token Usage, not its subagents'. Absent where the harness reports
   * no exact count for it, which a screen shows as not reported, never as 0.
   */
  usage: Schema.optionalKey(Usage),
  /** The known counts and their completeness; absent until usage is reported. */
  usageReport: Schema.optionalKey(UsageReport),
  /**
   * The `at` of its `subagent.started`, or of its first event when that came
   * first. Like every event's `at`, it was read off the runner's clock.
   */
  startedAt: Schema.String,
  /** The `at` of the event that ended its last turn; absent while it runs. */
  endedAt: Schema.optionalKey(Schema.String),
});

export type Subagent = Schema.Schema.Type<typeof Subagent>;

/** What a session's subagent listing may be sorted by; oldest first by default. */
export const SUBAGENT_SORT_FIELDS = ["startedAt"] as const;

/**
 * The payload of `session.interrupt`. Without `subagentId` it stops all work
 * in the session: its own agent's turn and every running subagent. With
 * `subagentId` it stops that subagent and every subagent below it, and leaves
 * the rest of the session running.
 */
export const SessionInterruptInput = closedStruct({
  subagentId: Schema.optionalKey(SubagentId),
});

export type SessionInterruptInput = Schema.Schema.Type<typeof SessionInterruptInput>;

/**
 * Decodes a `session.interrupt` request with no body to `{}`, which interrupts
 * all work in the session. A bare `POST /sessions/:id/interrupt` is how agents,
 * scripts and older clients ask for an interrupt, and an empty body reaches
 * the payload decoder as `null`. Clients never send this form: `{}` encodes
 * with `SessionInterruptInput` first.
 */
const SessionInterruptWithoutBody = Schema.Null.pipe(
  Schema.decodeTo(SessionInterruptInput, {
    decode: SchemaGetter.transform(() => ({})),
    encode: SchemaGetter.transform(() => null),
  }),
);

/** The most repos one thread's workspace may hold. */
export const MAX_SPAWN_CHECKOUTS = 32;

/** Refuses ambiguous revision choices and names Git cannot use as branches. */
export const refuseInvalidCheckoutRevision = Schema.makeFilter(
  (checkout: { readonly baseBranch?: string; readonly startingRevision?: StartingRevision }) => {
    if (checkout.baseBranch !== undefined && checkout.startingRevision !== undefined)
      return "Choose startingRevision or the deprecated baseBranch, never both.";
    const revision = checkout.startingRevision;
    if (revision !== undefined && revision.kind !== "current" && revision.branch !== undefined)
      return Schema.is(Branch)(revision.branch)
        ? undefined
        : "startingRevision.branch must be a valid Git branch name.";
    return undefined;
  },
);

/** One repo a fresh workspace gets a worktree of, and where that worktree starts. */
export const SpawnCheckout = Schema.Struct({
  resourceId: Id,
  /** Deprecated remote-branch choice; use startingRevision for explicit local or remote state. */
  baseBranch: Schema.optionalKey(Branch),
  startingRevision: Schema.optionalKey(StartingRevision),
}).check(refuseInvalidCheckoutRevision);

export type SpawnCheckout = Schema.Schema.Type<typeof SpawnCheckout>;

/** A repo's main workspace. */
export const PrimarySpawnWorkspace = Schema.Struct({
  kind: Schema.Literal("primary"),
  resourceId: Id,
  /** An Agent or workflow branch policy. Threads omit this field to preserve the shared checkout. */
  branch: Schema.optionalKey(Branch),
});

/** A new workspace with a worktree for each repo in `checkouts`. */
export const EphemeralSpawnWorkspace = Schema.Struct({
  kind: Schema.Literal("ephemeral"),
  /** An empty list makes a scratch workspace: a directory with no checkout at all. */
  checkouts: atMost(SpawnCheckout, MAX_SPAWN_CHECKOUTS),
});

/**
 * The workspace a thread opens in: the repo's main workspace, a fresh worktree
 * of its own, or one that already exists. A workspace is a kind and a list of
 * checkouts; every git detail is on a checkout. Without a workspace, the
 * thread has no checkout at all, unless a session spawns it on its own runner:
 * then it joins the calling session's workspace.
 */
export const SpawnWorkspace = Schema.Union([
  PrimarySpawnWorkspace,
  EphemeralSpawnWorkspace,
  Schema.Struct({ kind: Schema.Literal("existing"), workspaceId: Id }),
]);

export type SpawnWorkspace = Schema.Schema.Type<typeof SpawnWorkspace>;

/**
 * The most things one Thread can be started on: the bound of `newTask` in
 * `session.spawn` and of `externalEntity.matchProject`, which finds the project
 * of the same things.
 */
export const MAX_THREAD_THINGS = 50;

/**
 * The most things one session can be told about at its start. It is the same
 * bound as `MAX_THREAD_THINGS`, because the Thread dialog sends the same list
 * as `context` and as `newTask`.
 */
export const MAX_CONTEXT_REFERENCES = MAX_THREAD_THINGS;

/**
 * A reference to an External Entity ("thing", such as a pull request or an
 * issue) that the agent is told about. The controller reads the thing's stored
 * record and writes a short description of it after the prompt text.
 */
export const EntityContextReference = closedStruct({
  kind: Schema.Literal("entity"),
  entityId: Id,
});

export type EntityContextReference = Schema.Schema.Type<typeof EntityContextReference>;

/** The most Review Comments one `session.input` carries. */
export const MAX_REVIEW_COMMENTS_PER_INPUT = 50;

/**
 * A reference to a Review Comment of the session that a message carries to
 * the agent. The controller writes the comment into a framed review block
 * beside the message's words, and marks the comment `sent`.
 */
export const ReviewCommentContextReference = closedStruct({
  kind: Schema.Literal("reviewComment"),
  commentId: Id,
});

export type ReviewCommentContextReference = Schema.Schema.Type<
  typeof ReviewCommentContextReference
>;

/**
 * The Artifact Revision whose page sent a message, with `hercule.send`. It
 * makes the message's provenance durable: every client shows the message as
 * "From <title>", and the controller tells the agent which page sent it. The
 * controller refuses it unless the artifact belongs to the session the
 * message goes to and that revision takes input.
 *
 * `title` is the revision's title, which the controller writes into the
 * stored reference; a title the caller sends is replaced. So the message
 * keeps the title it was sent under after the artifact is renamed.
 */
export const ArtifactContextReference = closedStruct({
  kind: Schema.Literal("artifact"),
  artifactId: Id,
  revision: ArtifactRevisionNumber,
  title: Schema.optionalKey(Schema.String),
});

export type ArtifactContextReference = Schema.Schema.Type<typeof ArtifactContextReference>;

/**
 * One piece of context an input was sent with, as `Input.context` reads it.
 * Context only tells the agent about something. It never takes anything on:
 * to make a Task of things, use `newTask`.
 *
 * `session.spawn` takes `entity` references. `session.input` takes
 * `reviewComment` references, or one `artifact` reference alone.
 */
export const ContextReference = Schema.Union([
  EntityContextReference,
  ReviewCommentContextReference,
  ArtifactContextReference,
]);

export type ContextReference = Schema.Schema.Type<typeof ContextReference>;

/**
 * The new Task a Thread starts, made from External Entities ("things"). Each
 * thing is taken on by the user, as `externalEntity.takeOn` takes one on. The
 * ids are distinct, and the list is never empty.
 */
const NewThreadTask = closedStruct({
  /** The new Task's title. A title the user chose is never replaced by a generated one. */
  title: TaskTitle,
  entityIds: atMost(Id, MAX_THREAD_THINGS).check(
    Schema.isMinLength(1),
    Schema.isUnique({ message: "Each thing can be listed once; remove the repeated id." }),
  ),
});

type NewThreadTask = Schema.Schema.Type<typeof NewThreadTask>;

/** The message for a spawn that names both a new Task and an existing one or an Agent. */
const NEW_TASK_CONFLICT_MESSAGE =
  "newTask starts a Thread on a new Task, so it cannot be combined with taskId or agentId. Leave newTask out to join an existing Task, or leave taskId and agentId out to start on the new Task.";

/**
 * Refuses a spawn that names `newTask` together with `taskId` or `agentId`.
 * A new Task and a Task to join contradict each other, and an Agent's session
 * never makes a Task. The issue points at `newTask`.
 */
const refuseNewTaskWithTaskOrAgent = Schema.makeFilter(
  (payload: { readonly newTask?: unknown; readonly taskId?: string; readonly agentId?: string }) =>
    payload.newTask !== undefined && (payload.taskId !== undefined || payload.agentId !== undefined)
      ? { path: ["newTask"], issue: NEW_TASK_CONFLICT_MESSAGE }
      : undefined,
);

/**
 * The payload of `session.spawn`. A spawn with an `agentId` takes its settings
 * from that Agent. A spawn with no `agentId` is a Thread. When the user starts
 * it, it takes the user's `thread.*` settings. When a session starts it, it
 * takes the calling session's own values, and the session needs `thread.start`
 * as well as `session.spawn`. Either way, a value given here overrides the
 * Agent's value, the setting or the caller's value, for this session only.
 */
export const SessionSpawnInput = closedStruct({
  prompt: PromptText,
  /** Ids from `attachment.create`; the prompt's images. */
  attachments: PromptAttachments,
  /**
   * Things the agent is told about with this prompt. The controller appends a
   * short description of each after the prompt text, so the stored prompt is
   * exactly what the agent got. It never takes a thing on: a Thread that
   * should also own them as a Task sends `newTask` too. The list is never
   * empty, holds each thing once, and a prompt with empty text is accepted
   * when it has context. Fails `NotFound` for an unknown thing. Nothing is
   * written when it fails.
   */
  context: Schema.optionalKey(
    atMost(EntityContextReference, MAX_CONTEXT_REFERENCES).check(
      Schema.isMinLength(1),
      Schema.isUnique({
        message: "Each thing can be listed once in context; remove the repeated entity id.",
      }),
    ),
  ),
  /**
   * The session's role, its name for its job. Once set, a role never changes:
   * `session.update` has no `role`. A Thread spawned without one gets a
   * generated role, when that succeeds.
   */
  role: Schema.optionalKey(SessionRole),
  /**
   * The Agent to spawn from. Its fields take the place of the Thread's
   * defaults, with the same precedence. `providerAccountId`, `harnessId` and
   * `permissionProfileId` are rejected with it, because the Agent sets them.
   */
  agentId: Schema.optionalKey(Id),
  /** What every turn of this session must return. A schema outside the subset all harnesses support is rejected. */
  outputSchema: Schema.optionalKey(OutputSchema),
  providerAccountId: Schema.optionalKey(Id),
  /** The harness to run in; left out, the account's default harness. */
  harnessId: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.NonEmptyString),
  /** The per-model choices this session opens with; a choice the model does not offer is rejected. */
  options: Schema.optionalKey(ModelSelection.fields.options),
  accessMode: Schema.optionalKey(AccessMode),
  /**
   * Chooses a runner directly, a reserved one included; placement is skipped.
   * When absent, a session's spawn runs on the calling session's runner.
   */
  runnerId: Schema.optionalKey(Id),
  /**
   * The Permission Profile the session's token carries, in place of the
   * Thread's default. A session may name only a profile that grants nothing
   * beyond its own.
   */
  permissionProfileId: Schema.optionalKey(Id),
  /**
   * The project the Thread belongs to; every resource in `workspace` must be
   * in it. A Thread a session starts defaults to the calling session's project
   * (none if it was deleted).
   */
  projectId: Schema.optionalKey(Id),
  /**
   * The Task to join. Fails `NotFound` when no such Task exists or it was
   * deleted, and `InvalidState` when the Task is `done` or `dropped`: reopen
   * the Task, or start without it. When absent, the session joins a Task by
   * the controller's own rules.
   */
  taskId: Schema.optionalKey(Id),
  /**
   * The new Task this Thread starts, made from these things, each taken on by
   * the user. The Thread joins it, and its title is the one given here, never
   * a generated one. Only the user may send it, and it is refused together
   * with `taskId` or `agentId`. It fails `NotFound` for an unknown thing,
   * `InvalidState` for a thing that is not work Hercule can read, and
   * `Conflict` for a thing already on an active Task. Nothing is written when
   * it fails.
   */
  newTask: Schema.optionalKey(NewThreadTask),
  /**
   * Where the session works. When absent, a session's spawn on its caller's
   * runner joins the caller's workspace; any other spawn has no checkout.
   */
  workspace: Schema.optionalKey(SpawnWorkspace),
  /**
   * Makes the call safe to retry. A repeat of this call by the same actor with
   * the same key starts nothing and returns the first call's session, as it is
   * now. The rest of the repeated call is not compared. Keys are separate per
   * actor and per operation.
   */
  dedupKey: Schema.optionalKey(DedupKey),
  /**
   * The MCP Servers the Thread starts with, in place of its default list; an
   * empty list is kept as empty. Needs `mcp.manage` as well as
   * `session.spawn`. Refused `validation` when an id is unknown or deleted,
   * names a server twice, or when two servers share a name, and with
   * `agentId`.
   */
  mcpServerIds: Schema.optionalKey(McpServerIds),
}).check(refuseEmptySpawnPrompt, refuseNewTaskWithTaskOrAgent);

export type SessionSpawnInput = Schema.Schema.Type<typeof SessionSpawnInput>;

/**
 * What a session runs under from now on: the model and options a caller chose
 * since its last call.
 *
 * - `options` is merged into the options the session already runs with,
 *   because a submission carries only what the user changed;
 * - a call whose `model` differs from the stored one starts from `{}`, because
 *   the choices belong to the model that offered them;
 * - a call with neither field changes nothing.
 */
export const SESSION_SELECTION_FIELDS = {
  model: Schema.optionalKey(Schema.NonEmptyString),
  options: Schema.optionalKey(ModelSelection.fields.options),
} as const;

export const SessionSelection = Schema.Struct(SESSION_SELECTION_FIELDS);

export type SessionSelection = Schema.Schema.Type<typeof SessionSelection>;

/**
 * One turn's input: the text, the images, and the model and options sent with
 * it. Declared separately from the payload, so a service can spread these
 * fields next to the session id and apply the same bounds to an in-process
 * caller. A struct built from these fields needs `refuseEmptyPrompt` too.
 */
export const SESSION_INPUT_FIELDS = {
  text: PromptText,
  /** Ids from `attachment.create`; the input's images. */
  attachments: PromptAttachments,
  ...SESSION_SELECTION_FIELDS,
} as const;

export const SESSION_UPDATE_FIELDS = {
  ...SESSION_SELECTION_FIELDS,
  /**
   * Replaces the session's list of MCP Servers. Needs `mcp.manage` as well as
   * `session.steer`. Refused `validation` for the same reasons as on
   * `session.spawn`.
   */
  mcpServerIds: Schema.optionalKey(McpServerIds),
} as const;

export const SessionUpdateInput = closedStruct(SESSION_UPDATE_FIELDS);

export type SessionUpdateInput = Schema.Schema.Type<typeof SessionUpdateInput>;

/** Refuses an `artifact` reference that is not the only context of a message. */
const refuseArtifactBesideOthers = Schema.makeFilter(
  (context: ReadonlyArray<{ readonly kind: string }>) =>
    context.length > 1 && context.some(({ kind }) => kind === "artifact")
      ? "An artifact reference is the only context of the message it sent; send Review Comments in another message."
      : undefined,
);

/**
 * The fields of `session.input`'s body: one turn's input, whether to steer it,
 * the key that makes a retry safe, and the Review Comments it carries.
 * Declared separately from the payload so a service can spread them next to
 * the session id, as with `SESSION_INPUT_FIELDS`. A struct built from these
 * fields needs `refuseEmptyInputPayload` too.
 *
 * `context` is here and not in `SESSION_INPUT_FIELDS`, so a bound answer
 * (`SessionInputCall`) can never carry Review Comments.
 */
export const SESSION_INPUT_PAYLOAD_FIELDS = {
  ...SESSION_INPUT_FIELDS,
  /** Whether to steer the input into a busy session's running turn. See `SessionInputPayload`. */
  steer: Schema.optionalKey(Schema.Boolean),
  /**
   * Makes the call safe to retry. A repeat of this call by the same actor with
   * the same key sends nothing and returns the first call's input: its id and
   * what has happened to it so far. The rest of the repeated call, such as
   * `steer`, or the comments in `context`, is not compared. Keys are separate
   * per actor and per operation.
   */
  dedupKey: Schema.optionalKey(DedupKey),
  /**
   * Either the Review Comments this message carries to the agent, or the one
   * Artifact Revision that sent it.
   *
   * Review Comments come in the order the agent reads them: 1 to
   * `MAX_REVIEW_COMMENTS_PER_INPUT`, each once. Each must be a comment of
   * this session that is `open` or `included`; the controller writes them
   * into a review block after the words and marks them `sent`. With
   * `context`, `text` may be blank. A session caller also needs
   * `review.read` and `session.read`.
   *
   * An `artifact` reference stands alone. See `ArtifactContextReference`.
   */
  context: Schema.optionalKey(
    atMost(
      Schema.Union([ReviewCommentContextReference, ArtifactContextReference]),
      MAX_REVIEW_COMMENTS_PER_INPUT,
    ).check(
      Schema.isMinLength(1),
      Schema.isUnique({
        message: "Each Review Comment can be listed once in context; remove the repeated id.",
      }),
      refuseArtifactBesideOthers,
    ),
  ),
} as const;

/** The message of the issue for a `session.input` with no text, no images and no Review Comments. */
const EMPTY_INPUT_PAYLOAD_MESSAGE = "A prompt needs text, an image, or Review Comments.";

/**
 * Refuses a `session.input` payload with no text, no images and no Review
 * Comments. The issue points at `text`.
 */
export const refuseEmptyInputPayload = Schema.makeFilter(
  (payload: {
    readonly text: string;
    readonly attachments?: ReadonlyArray<string>;
    readonly context?: ReadonlyArray<unknown>;
  }) =>
    payload.text.length > 0 ||
    (payload.attachments?.length ?? 0) > 0 ||
    (payload.context?.length ?? 0) > 0
      ? undefined
      : { path: ["text"], issue: EMPTY_INPUT_PAYLOAD_MESSAGE },
);

/**
 * The body of `session.input`: one turn's input, and whether to steer it.
 *
 * `steer` and `dedupKey` are only on this payload, not in
 * `SESSION_INPUT_FIELDS`, because two other callers only ever queue and never
 * retry: a notification's answer that runs `session.input` when the user picks
 * it, and an in-process caller.
 *
 * With `steer: true`, a busy session gets the input in its running turn, as
 * `input.steer` would do for a queued input. A session in any other status
 * takes the input as if the flag were absent, because the sender cannot know
 * the status at the moment its call lands.
 *
 * When `steer` is left out, the input is steered if the caller is another
 * session, and queued for any other caller. A session sending to itself
 * queues, because steering could interrupt the command that sent it.
 * `steer: false` always queues.
 */
export const SessionInputPayload = closedStruct(SESSION_INPUT_PAYLOAD_FIELDS).check(
  refuseEmptyInputPayload,
);

export type SessionInputPayload = Schema.Schema.Type<typeof SessionInputPayload>;

/**
 * One call of `session.input` as a single object: the session's id, which an
 * HTTP request sends in its path, and the text. A bound answer sends this
 * shape, so taking the answer queues the text as the session's next input.
 */
export const SessionInputCall = closedStruct({ sessionId: Id, ...SESSION_INPUT_FIELDS }).check(
  refuseEmptyPrompt,
);

export type SessionInputCall = Schema.Schema.Type<typeof SessionInputCall>;

/**
 * What happened to one input. `inputId` is the id of the row it was stored as,
 * which a caller can edit or cancel while it is still `queued`.
 *
 * Adding input to a turn that is already running is steering, which is why it
 * needs the `session.steer` grant. `opened` and `steered` are the runner's own
 * words for what it did with the input. `queued` is the controller's word for
 * an input the session cannot take yet, including the input that resumes an
 * exited session, and a steer on a harness that does not steer natively: the
 * running turn is interrupted, and the input is sent as the next turn. It is
 * also the answer for an input the runner has not confirmed within
 * `MAX_INPUT_ANSWER_WAIT`: the input is on its way, its outcome is recorded
 * when the runner answers, and it can no longer be edited or cancelled.
 */
export const SessionInputOutcome = Schema.Struct({
  inputId: Id,
  result: Schema.Literals(["opened", "steered", "queued"]),
});

export type SessionInputOutcome = Schema.Schema.Type<typeof SessionInputOutcome>;

/**
 * The longest the controller takes to answer `session.input` or `input.steer`:
 * its wait for the runner's report, plus the time the runner may spend
 * downloading the input's images first. A client sets its own request time
 * limit above this, so it never gives up on a request the controller is still
 * working on.
 */
export const MAX_INPUT_ANSWER_WAIT: Duration.Duration = Duration.sum(
  SESSION_INPUT_DEADLINE,
  ATTACHMENT_DOWNLOAD_TIMEOUT,
);

/**
 * The decision on an approval one of a session's agents is parked on.
 * `requestId` is that Request's own id, so a decision that arrives after the
 * harness moved on is rejected rather than applied to another open Request.
 */
export const SESSION_RESPOND_TO_APPROVAL_REQUEST_FIELDS = {
  requestId: Fact,
  decision: ApprovalDecision,
} as const;

export const SessionRespondToApprovalRequestInput = closedStruct(
  SESSION_RESPOND_TO_APPROVAL_REQUEST_FIELDS,
);

export type SessionRespondToApprovalRequestInput = Schema.Schema.Type<
  typeof SessionRespondToApprovalRequestInput
>;

/**
 * One call of `session.respondToApprovalRequest` as a single object: the
 * session's id, which an HTTP request sends in its path, and the decision.
 * The core binds it to the answers of the `core.approval` decision it raises
 * for each approval.
 */
export const SessionRespondToApprovalRequestCall = closedStruct({
  sessionId: Id,
  ...SESSION_RESPOND_TO_APPROVAL_REQUEST_FIELDS,
});

export type SessionRespondToApprovalRequestCall = Schema.Schema.Type<
  typeof SessionRespondToApprovalRequestCall
>;

/**
 * The answers to the questions one of a session's agents has open, keyed
 * by each question's header. `requestId` is that Request's own id, for the
 * same reason as a decision's.
 */
export const SESSION_RESPOND_TO_QUESTION_FIELDS = {
  requestId: Fact,
  answers: QuestionAnswers,
} as const;

export const SessionRespondToQuestionInput = closedStruct(SESSION_RESPOND_TO_QUESTION_FIELDS);

export type SessionRespondToQuestionInput = Schema.Schema.Type<
  typeof SessionRespondToQuestionInput
>;

/**
 * Branching a session: `fork` opens a second harness-native session from the
 * one the parent left behind, and leaves the parent's own history untouched.
 * It runs on the parent's runner, Provider Account and harness, because that is where
 * the native state is. Continuing the parent itself is not done here: an
 * exited session that still has its transcript is resumed in place by its next
 * input.
 */
export const SESSION_CONTINUE_FIELDS = {
  mode: Schema.Literal("fork"),
  prompt: PromptText,
  /** Ids from `attachment.create`; the prompt's images. */
  attachments: PromptAttachments,
  /**
   * Makes the call safe to retry. A repeat of this call by the same actor with
   * the same key forks nothing and returns the first call's session, as it is
   * now. The rest of the repeated call is not compared. Keys are separate per
   * actor and per operation.
   */
  dedupKey: Schema.optionalKey(DedupKey),
} as const;

export const SessionContinueInput = closedStruct(SESSION_CONTINUE_FIELDS).check(refuseEmptyPrompt);

export type SessionContinueInput = Schema.Schema.Type<typeof SessionContinueInput>;

/**
 * One status, or several. The runner page's "how full is this machine" view
 * needs `starting | idle | busy` in one read; every other caller asks for one.
 * The query string carries several as repeated `status` keys.
 */
export const SessionStatusFilter = Schema.Union([
  SessionStatus,
  Schema.NonEmptyArray(SessionStatus),
]);

/**
 * The most run ids one `session.query` names. The query string carries each
 * id as a repeated `runId` key of about 43 bytes, and the server refuses a
 * request whose headers pass 16 KiB (about 380 ids). 150 ids are 6,450 bytes, about 6.3 KiB,
 * which leaves room for the other filters and for headers a proxy adds.
 */
export const MAX_SESSION_RUN_IDS = 150;

/**
 * One run's id, or several, at most `MAX_SESSION_RUN_IDS`. The desktop app's
 * Office reads the sessions of every live run, in as many reads as that takes.
 * The query string carries several as repeated `runId` keys.
 */
export const SessionRunFilter = Schema.Union([
  Id,
  atMost(Id, MAX_SESSION_RUN_IDS).check(Schema.isMinLength(1)),
]);

/**
 * One kind, or several. The desktop sidebar reads its Threads and Agent
 * sessions in one read. The query string carries several as repeated `kind`
 * keys.
 */
export const SessionKindFilter = Schema.Union([SessionKind, Schema.NonEmptyArray(SessionKind)]);

/**
 * The most workspace ids one `session.query` names. The query string carries
 * each id as a repeated `workspaceId` key of about 49 bytes, and the server
 * refuses a request whose headers pass 16 KiB (about 330 ids), so a page of
 * 500 ids could not be sent. 150 ids are about 7 KiB, which leaves room for
 * the other filters and for headers a proxy adds.
 */
export const MAX_SESSION_WORKSPACE_IDS = 150;

/**
 * One workspace's id, or several, at most `MAX_SESSION_WORKSPACE_IDS`. A
 * client that archives a sidebar row reads the Threads of its workspace in one
 * read. The query string carries several as repeated `workspaceId` keys.
 */
export const SessionWorkspaceFilter = Schema.Union([
  Id,
  atMost(Id, MAX_SESSION_WORKSPACE_IDS).check(Schema.isMinLength(1)),
]);

export const SessionFilter = Schema.Struct({
  status: Schema.optionalKey(SessionStatusFilter),
  runnerId: Schema.optionalKey(Id),
  /** Only the sessions spawned from this Agent. */
  agentId: Schema.optionalKey(Id),
  /** Only the sessions carrying this Permission Profile, whichever Agent spawned them. */
  permissionProfileId: Schema.optionalKey(Id),
  /** Only the sessions of this conversation. */
  conversationId: Schema.optionalKey(Id),
  /** Only the sessions these runs' agent steps started. */
  runId: Schema.optionalKey(SessionRunFilter),
  /** Only the sessions of this Task. */
  taskId: Schema.optionalKey(Id),
  /** Only the sessions of these kinds. */
  kind: Schema.optionalKey(SessionKindFilter),
  /** Only the sessions placed in this workspace, or in one of these workspaces. */
  workspaceId: Schema.optionalKey(SessionWorkspaceFilter),
  /**
   * `true` lists only the Threads marked Done; `false` lists only the
   * sessions that are not, which is every session that is not a Thread too.
   */
  done: Schema.optionalKey(Schema.Boolean),
  /**
   * `true` lists only the archived sessions; `false` lists only the ones that
   * are not archived.
   */
  archived: Schema.optionalKey(Schema.Boolean),
  /**
   * Only sessions that had not exited before this instant: sessions that are
   * not exited, and sessions that exited at or after it. A resumed session
   * keeps the `exitedAt` of its last exit while it is live again, so a live
   * session is kept whatever its `exitedAt` says.
   */
  activeSince: Schema.optionalKey(Timestamp),
  /**
   * Only sessions not marked Done, and the ones marked Done at or after this
   * instant. Every session that is not a Thread is kept, because none is ever
   * Done.
   */
  doneSince: Schema.optionalKey(Timestamp),
  /**
   * Only the Threads marked Done strictly before this instant: the mirror of
   * `doneSince`, so the two with the same instant split the Done Threads
   * between them. Sessions that are not marked Done are not kept.
   */
  doneBefore: Schema.optionalKey(Timestamp),
  /**
   * A full-text search over the session's title and role, by words: every
   * word must be found, and every word of two letters or more also matches
   * the start of a word (a word of one letter matches whole, and there are at
   * most twelve words), so a search box can send what the user has typed so
   * far. It keeps the Done
   * and the archived sessions the other filters keep, and the page is ordered
   * by relevance, so it cannot come with a `sort`. Pages of a text search are
   * counted by offset, so a session that changes between two pages can be
   * skipped or repeated.
   */
  text: Schema.optionalKey(SearchText),
});

/**
 * The removed `thread` filter of `session.query`. Decoding fails for any value,
 * because an unknown query key is dropped without a word, and an older client
 * that still sends `thread=true` would otherwise get every session back.
 */
const RemovedThreadFilter = Schema.Never.annotate({
  description: "removed; use kind",
  message:
    "The thread filter was replaced by kind. Send kind=thread to list only Threads, or remove the field.",
});

export const SESSION_SORT_FIELDS = ["createdAt"] as const;

/**
 * What `session.previewSkills` needs to know about a new Thread: the runner it
 * would run on and the repos it would open, one to `MAX_SPAWN_CHECKOUTS`.
 * Repeat `resourceId` for each repo:
 * `?runnerId=<id>&resourceId=<id>&resourceId=<id>`. One `resourceId` is a list
 * of one.
 *
 * Give both or neither. With neither, the Thread opens no repo and the answer
 * is the Skill Library's skills alone. Giving one without the other fails
 * with an issue at the missing field.
 */
export const SkillsPreviewFilter = Schema.Struct({
  runnerId: Schema.optionalKey(Id),
  resourceId: Schema.optionalKey(atMost(Id, MAX_SPAWN_CHECKOUTS).check(Schema.isMinLength(1))),
}).check(
  Schema.makeFilter((filter) => {
    if (filter.runnerId === undefined && filter.resourceId !== undefined)
      return {
        path: ["runnerId"],
        issue:
          "Give `runnerId`, the runner the new thread would run on, together with `resourceId`, or give neither to list the Skill Library alone.",
      };
    if (filter.resourceId === undefined && filter.runnerId !== undefined)
      return {
        path: ["resourceId"],
        issue:
          "Give `resourceId` for each repo the new thread would open, together with `runnerId`, or give neither to list the Skill Library alone.",
      };
    return undefined;
  }),
);

export type SkillsPreviewFilter = Schema.Schema.Type<typeof SkillsPreviewFilter>;

/** The most sessions one call that takes a `SessionIdsInput` names. */
export const MAX_SESSION_IDS = MAX_PAGE_LIMIT;

/** The payload of the operations that change several sessions in one call, such as `session.markDone` and `session.pin`: their ids. */
export const SessionIdsInput = Schema.Struct({
  sessionIds: atMost(Id, MAX_SESSION_IDS).check(Schema.isMinLength(1)),
});

export type SessionIdsInput = Schema.Schema.Type<typeof SessionIdsInput>;

/** The payload of `session.moveToTask`. */
export const SessionMoveToTaskInput = Schema.Struct({
  /**
   * The Task to move the Thread to. It must be live: `NotFound` for a Task
   * that does not exist or was deleted, `InvalidState` for one that is `done`
   * or `dropped`. When absent, the Thread moves to a new Task made from it.
   */
  taskId: Schema.optionalKey(Id),
});

export type SessionMoveToTaskInput = Schema.Schema.Type<typeof SessionMoveToTaskInput>;

/** The payload of `session.markSeen`. */
export const SessionMarkSeenInput = Schema.Struct({
  /**
   * The point the user has seen the session through: the `lastTurnEndedAt` of
   * the session as the client showed it, or its `createdAt` when no turn has
   * ended. It is refused with `Validation` when it is later than both, because
   * a turn end that has not happened cannot be seen, and when it is no real
   * time, such as `2020-99-99T00:00:00.000Z`. An older point is accepted and
   * never moves `seenThroughAt` back; one before `createdAt` counts as it.
   */
  seenThroughAt: TimestampWithOffset,
});

export type SessionMarkSeenInput = Schema.Schema.Type<typeof SessionMarkSeenInput>;

/** What `session.markSeen` answers: the point the user has now seen the session through. */
export const SessionMarkSeenOutput = Schema.Struct({ seenThroughAt: Timestamp });

export type SessionMarkSeenOutput = Schema.Schema.Type<typeof SessionMarkSeenOutput>;

/** What `session.markUnread` answers: the point the user has now seen the session through. */
export const SessionMarkUnreadOutput = Schema.Struct({ seenThroughAt: Timestamp });

export type SessionMarkUnreadOutput = Schema.Schema.Type<typeof SessionMarkUnreadOutput>;

/** The payload of `session.snooze`: the sessions to snooze, as `SessionIdsInput` names them, and when it ends. */
export const SessionSnoozeInput = Schema.Struct({
  ...SessionIdsInput.fields,
  /**
   * The time the snooze ends. It must lie in the future, or the call is
   * refused with `Validation`. Absent means until the session has news: its
   * agent ends a turn, or it opens a Request.
   */
  until: Schema.optionalKey(TimestampWithOffset),
});

export type SessionSnoozeInput = Schema.Schema.Type<typeof SessionSnoozeInput>;

/** What `session.snooze` answers: the time the controller recorded the snooze. */
export const SessionSnoozeOutput = Schema.Struct({ snoozedAt: Timestamp });

export type SessionSnoozeOutput = Schema.Schema.Type<typeof SessionSnoozeOutput>;

export const session = HttpApiGroup.make("session")
  .add(
    HttpApiEndpoint.get("query", "/sessions", {
      query: Schema.Struct({
        ...SessionFilter.fields,
        thread: Schema.optionalKey(RemovedThreadFilter),
        ...pageParams(SESSION_SORT_FIELDS).fields,
      }),
      success: page(Session),
      error: [Unauthenticated, Forbidden, Validation, Internal],
    }),
    HttpApiEndpoint.get("read", "/sessions/:id", {
      params: { id: Id },
      success: Session,
      error: [Unauthenticated, Forbidden, Validation, NotFound, Internal],
    }),
    HttpApiEndpoint.get("querySubagents", "/sessions/:id/subagents", {
      params: { id: Id },
      query: pageParams(SUBAGENT_SORT_FIELDS),
      success: page(Subagent),
      error: [Unauthenticated, Forbidden, Validation, NotFound, Internal],
    }),
    // Not paged: a session has few skills, and the composer needs the whole
    // list to offer them.
    HttpApiEndpoint.get("querySkills", "/sessions/:id/skills", {
      params: { id: Id },
      success: SessionSkillList,
      error: [Unauthenticated, Forbidden, Validation, NotFound, Internal],
    }),
    // A Draft Thread has no session yet, so the client sends what the draft
    // knows. `not_found` means the runner or a resource does not exist.
    HttpApiEndpoint.get("previewSkills", "/sessions/preview-skills", {
      query: SkillsPreviewFilter,
      success: SessionSkillList,
      error: [Unauthenticated, Forbidden, Validation, NotFound, Internal],
    }),
    HttpApiEndpoint.post("spawn", "/sessions", {
      payload: SessionSpawnInput,
      success: Session,
      error: [Unauthenticated, Forbidden, Validation, NotFound, InvalidState, Conflict, Internal],
    }),
    HttpApiEndpoint.patch("update", "/sessions/:id", {
      params: { id: Id },
      payload: SessionUpdateInput,
      success: Session,
      error: [Unauthenticated, Forbidden, Validation, NotFound, InvalidState, Internal],
    }),
    HttpApiEndpoint.post("input", "/sessions/:id/input", {
      params: { id: Id },
      payload: SessionInputPayload,
      success: SessionInputOutcome,
      error: [Unauthenticated, Forbidden, Validation, NotFound, InvalidState, Internal],
    }),
    HttpApiEndpoint.post("interrupt", "/sessions/:id/interrupt", {
      params: { id: Id },
      payload: [SessionInterruptInput, SessionInterruptWithoutBody],
      success: Session,
      error: [Unauthenticated, Forbidden, Validation, NotFound, InvalidState, Internal],
    }),
    HttpApiEndpoint.post("respondToApprovalRequest", "/sessions/:id/respond-to-approval-request", {
      params: { id: Id },
      payload: SessionRespondToApprovalRequestInput,
      success: Session,
      error: [Unauthenticated, Forbidden, Validation, NotFound, InvalidState, Internal],
    }),
    HttpApiEndpoint.post("respondToQuestion", "/sessions/:id/respond-to-question", {
      params: { id: Id },
      payload: SessionRespondToQuestionInput,
      success: Session,
      error: [Unauthenticated, Forbidden, Validation, NotFound, InvalidState, Internal],
    }),
    HttpApiEndpoint.post("stop", "/sessions/:id/stop", {
      params: { id: Id },
      success: Session,
      error: [Unauthenticated, Forbidden, Validation, NotFound, InvalidState, Internal],
    }),
    HttpApiEndpoint.post("continue", "/sessions/:id/continue", {
      params: { id: Id },
      payload: SessionContinueInput,
      success: Session,
      error: [Unauthenticated, Forbidden, Validation, NotFound, InvalidState, Internal],
    }),
    /**
     * Moves one Thread to another Task, or to a new Task made from it, when
     * the join rule put it on the wrong one. Returns the Thread. Only the user
     * moves a Thread. Only this Thread moves: its runs stay where they are,
     * and so does the workspace's link to its Task, so the next Thread started
     * in that folder still joins the old Task. Fails `InvalidState` when the
     * session is not a Thread.
     */
    HttpApiEndpoint.post("moveToTask", "/sessions/:id/move-to-task", {
      params: { id: Id },
      payload: SessionMoveToTaskInput,
      success: Session,
      error: [Unauthenticated, Forbidden, Validation, NotFound, InvalidState, Internal],
    }),
    /**
     * Records that the user has seen a session through a point, and returns
     * the point it is now seen through. Only the user marks a session seen: an agent's token is
     * refused with `Forbidden`. The mark only moves forward, and a call that
     * changes nothing writes and announces nothing.
     */
    HttpApiEndpoint.post("markSeen", "/sessions/:id/seen", {
      params: { id: Id },
      payload: SessionMarkSeenInput,
      success: SessionMarkSeenOutput,
      error: [Unauthenticated, Forbidden, Validation, NotFound, Internal],
    }),
    /**
     * Marks a session unread again, and returns the point it is now seen
     * through: one millisecond before its latest turn ended, so the session
     * reads unread. Only the user does it: an agent's token is refused with
     * `Forbidden`. It fails with `InvalidState` when no turn has ended, or the
     * turn ended within a millisecond of the session's creation, because the
     * mark could not be put before it. A session already unread is left as it
     * is, writes and announces nothing, and answers its current point.
     */
    HttpApiEndpoint.post("markUnread", "/sessions/:id/unread", {
      params: { id: Id },
      success: SessionMarkUnreadOutput,
      error: [Unauthenticated, Forbidden, NotFound, InvalidState, Internal],
    }),
    /**
     * Hides Threads from the sidebar until a time, or until they have news,
     * as the user. All or nothing: `NotFound` for an unknown id, `Validation`
     * for an `until` that is not in the future, and `InvalidState` when a
     * session has an open Request, because it waits on the user. Only the
     * user snoozes: an agent's token is refused with `Forbidden`. Snoozing
     * again replaces the times.
     */
    HttpApiEndpoint.post("snooze", "/sessions/snooze", {
      payload: SessionSnoozeInput,
      success: SessionSnoozeOutput,
      error: [Unauthenticated, Forbidden, Validation, NotFound, InvalidState, Internal],
    }),
    /**
     * Ends the snooze of sessions, as the user. A session that is not snoozed
     * is left as it is. `NotFound` for an unknown id, and nothing is written.
     */
    HttpApiEndpoint.post("unsnooze", "/sessions/unsnooze", {
      payload: SessionIdsInput,
      success: Schema.Struct({}),
      error: [Unauthenticated, Forbidden, Validation, NotFound, Internal],
    }),
    /**
     * Pins Threads to the top of the sidebar, as the user. A Thread that is
     * already pinned keeps its place. All or nothing: `NotFound` for an
     * unknown id, and `InvalidState` for a session that is not a Thread. Only
     * the user pins: an agent's token is refused with `Forbidden`.
     */
    HttpApiEndpoint.post("pin", "/sessions/pin", {
      payload: SessionIdsInput,
      success: Schema.Struct({}),
      error: [Unauthenticated, Forbidden, Validation, NotFound, InvalidState, Internal],
    }),
    /** Unpins Threads, as the user. It refuses what `pin` refuses, and leaves a Thread that is not pinned as it is. */
    HttpApiEndpoint.post("unpin", "/sessions/unpin", {
      payload: SessionIdsInput,
      success: Schema.Struct({}),
      error: [Unauthenticated, Forbidden, Validation, NotFound, InvalidState, Internal],
    }),
    HttpApiEndpoint.post("markDone", "/sessions/mark-done", {
      payload: SessionIdsInput,
      success: Schema.Array(Session),
      error: [Unauthenticated, Forbidden, Validation, NotFound, InvalidState, Internal],
    }),
    HttpApiEndpoint.post("reopen", "/sessions/reopen", {
      payload: SessionIdsInput,
      success: Schema.Array(Session),
      error: [Unauthenticated, Forbidden, Validation, NotFound, InvalidState, Internal],
    }),
    HttpApiEndpoint.post("archive", "/sessions/archive", {
      payload: SessionIdsInput,
      success: Schema.Array(Session),
      error: [Unauthenticated, Forbidden, Validation, NotFound, InvalidState, Internal],
    }),
  )
  .middleware(Authenticated);
