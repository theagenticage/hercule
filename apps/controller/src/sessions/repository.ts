/**
 * The repository for session rows and the append-only stream beside them.
 * Nothing here decides policy: placement, the access-mode fallback and status
 * changes are decided by the service and by the fold in `stream.ts`.
 *
 * Every write that changes a session's status announces the card of the
 * session's Task (`announceTaskCardChange`), here and nowhere else, so no path
 * that changes a status can forget it. Writes that change a status are
 * `insert`, `moved`, `started`, `resume`, `undoResume` and the `end*` methods.
 * `setTaskId` announces too, because the session moves from one card to
 * another. A write that does not change the status announces nothing, however
 * often it runs. The announcement is sent once the caller's transaction
 * commits (`db/after-commit.ts`). A question opening or closing changes no
 * status, so the service announces that (`replaceOpenRequests`).
 *
 * `resumable` is computed in the SELECT rather than stored, because a stored
 * copy would be out of date as soon as a runner is retired.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type { Fragment } from "effect/sql/Statement";
import {
  parseStoredEvent,
  type AccessMode,
  type DisallowedTool,
  type ModelSelection,
  type HarnessEvent,
  type McpServerWarningReason,
  type SubagentId,
  type TurnState,
} from "@hercule/protocol";
import {
  createNotFoundError,
  LIVE_SESSION_STATUSES,
  type NotFound,
  type McpServerLeftOutReason,
  type Passage,
  type PermissionRequest,
  type SessionMcpServer,
  type SessionArchived,
  type SessionKind,
  type SessionRequest,
  type SessionStatus,
  type SortDirection,
  type ThreadDone,
  WORKING_SESSION_STATUSES,
} from "@hercule/contract";
import {
  announceTaskCardChange,
  decodeCursor,
  decodeIntegerKeyCursor,
  decodeOffsetCursor,
  encodeCursor,
  encodeIntegerKeyCursor,
  encodeOffsetCursor,
  buildKeyset,
  buildPage,
  buildRelevanceScope,
  buildSearchScope,
  uuidFromString,
  uuidHexToString,
  uuidToString,
  type CursorError,
  type CursorScope,
  type Page,
} from "../db";
import { buildOpenPermissionRequestsColumn, parseOpenPermissionRequests } from "../permissions";
import type { NoGatewayReason } from "../mcp-servers";
import { SessionLibrarySkill } from "../skills";
import { buildReadyClause } from "../workspaces";
import type { SessionEndReason } from "./observer";
import { buildUnfinishedClause } from "./unfinished";
import { attributeEvent, TOOL_CALL_KINDS, type StreamRow } from "./stream";
import { StoredTokenUsage, type StoredUsage } from "./usage";

const decodeSessionLibrarySkills = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(SessionLibrarySkill)),
);

/** What `sessions.mcp_gateway` holds: `given`, or the reason the start gave no gateway entry. */
const decodeMcpGateway = Schema.decodeUnknownEffect(
  Schema.Literals(["given", "runner-too-old", "harness-unsupported"]),
);

/**
 * Builds a SQL expression, over a row of `sessions` under the given alias,
 * that is true when the session can be resumed. All of these must hold:
 *
 * - the session has exited
 * - its harness-native transcript is known
 * - it is not archived
 * - its runner is not retired
 * - its workspace is ready (see `buildReadyClause`)
 * - it answers no assistant's conversation, or that conversation still
 *   exists. A session whose conversation was deleted takes no input, so
 *   nothing can ever resume it.
 */
const buildResumableClause = (alias: string): string =>
  `${alias}.status = 'exited' AND ${alias}.native_session_id IS NOT NULL ` +
  `AND ${alias}.archived_at IS NULL ` +
  `AND EXISTS (SELECT 1 FROM runners WHERE runners.id = ${alias}.runner_id ` +
  `AND runners.lifecycle <> 'retired') ` +
  `AND ${buildReadyClause(alias)} ` +
  `AND (${alias}.conversation_id IS NULL OR EXISTS (SELECT 1 FROM conversations ` +
  `WHERE conversations.id = ${alias}.conversation_id))`;

/** The parts of a session, apart from its grants, that decide whether it can receive a Discussion Input. */
export interface DiscussionReceivability {
  readonly status: SessionStatus;
  /** Whether it is a Thread marked Done. */
  readonly done: boolean;
  /** Whether it answers an assistant's conversation. */
  readonly inConversation: boolean;
}

/** A session as it is stored. `resumable` is computed on read; see above. */
export interface StoredSession {
  readonly id: string;
  readonly kind: SessionKind;
  readonly title: string;
  /** The session's one- or two-word name for its job; `null` when it has none. */
  readonly role: string | null;
  readonly permissionProfileId: string;
  /** The Agent the session was spawned from; `null` for a Thread. */
  readonly agentId: string | null;
  /** The assistant's conversation the session answers; `null` for any other session. */
  readonly conversationId: string | null;
  /** The run whose agent step started the session; `null` for any other session. */
  readonly runId: string | null;
  /** The agent step's id in the run's plan; `null` when `runId` is. */
  readonly stepId: string | null;
  readonly providerAccountId: string;
  /** The qualified id of the harness the session runs in. Chosen when the session was placed, and kept by every resume and fork. */
  readonly harnessId: string;
  readonly runnerId: string;
  readonly workspaceId: string | null;
  readonly projectId: string | null;
  /** The Task the session belongs to; `null` when it belongs to none. */
  readonly taskId: string | null;
  /** The GitHub account this session pushes as, chosen when it was spawned. */
  readonly githubConnectionId: string | null;
  readonly requestedAccessMode: AccessMode;
  readonly accessMode: AccessMode;
  readonly nativeSessionId: string | null;
  readonly modelSelection: ModelSelection;
  readonly parentSessionId: string | null;
  readonly status: SessionStatus;
  readonly resumable: boolean;
  /**
   * The Requests the session's agents are parked on, oldest first, as
   * stored: without `subagentName`, which is read into `subagentNames`.
   */
  readonly openRequests: ReadonlyArray<SessionRequest>;
  /**
   * The name of each subagent that asked one of `openRequests`, by its id:
   * its `description`, else its `agentType`. A subagent with neither is left
   * out. Computed on read, so a name the record gains after its Request
   * opened shows on the next read, and nothing stale is stored.
   */
  readonly subagentNames: ReadonlyMap<SubagentId, string>;
  /** The Permission Requests the session waits on the user's decision for, oldest first. */
  readonly openPermissionRequests: ReadonlyArray<PermissionRequest>;
  /** The session's Token Usage over its whole life; `undefined` until a harness reports some. */
  readonly usage: StoredTokenUsage | undefined;
  /** The current process's last usage snapshot; see `addUsageSnapshot`. Never shown by the API. */
  readonly usageProcess: StoredTokenUsage | undefined;
  /** How many tool calls the session's agents made; see `append`. */
  readonly toolCalls: number;
  readonly createdAt: string;
  readonly startedAt: string | null;
  /**
   * When dispatch last started the session's process, which is when the
   * process got its credentials. A resume sets it again. It is `null` for a
   * session started before the column existed (migration 0099).
   */
  readonly processStartedAt: string | null;
  readonly exitedAt: string | null;
  /**
   * Why the session last exited, kept like `exitedAt` through a resume. It is
   * `null` until the session first exits, and for a session that exited
   * before the reason was stored (migration 0045).
   */
  readonly exitReason: SessionEndReason | null;
  readonly lastActivityAt: string;
  /**
   * Whether the crash-loop guard is armed: the session was resumed, and since
   * that resume its process has started no turn and no input has been stored
   * for it. `isResumeHeld` reads it. The service sets it.
   */
  readonly crashGuardArmed: boolean;
  /** When the Thread was marked Done and by whom; `null` while it is not Done. */
  readonly done: ThreadDone | null;
  /** When the Thread was archived and by whom; `null` while it is not archived. */
  readonly archived: SessionArchived | null;
  /** The last time the Thread was reopened; `null` until it first is. */
  readonly reopenedAt: string | null;
  /** When the session's own agent last ended a turn; `null` until one has ended. */
  readonly lastTurnEndedAt: string | null;
  /**
   * How that turn ended; `null` until a turn has ended, and on a turn that
   * ended before the state was stored.
   */
  readonly lastTurnState: TurnState | null;
  /** How far the user has seen the session; `null` while the user has never seen it. */
  readonly seenThroughAt: string | null;
  /** When the user snoozed the session; `null` while it is not snoozed. */
  readonly snoozedAt: string | null;
  /** When the snooze ends; `null` while it is not snoozed, or when it lasts until the session has news. */
  readonly snoozedUntil: string | null;
  /** The id of the `session.snooze` call that snoozed the session; `null` while it is not snoozed. */
  readonly snoozeId: string | null;
  /** When the user pinned the Thread; `null` while it is not pinned. */
  readonly pinnedAt: string | null;
  /** Whether an input still waits on the session, sent to the runner or not. Computed on read. */
  readonly inputWaiting: boolean;
  /**
   * Whether the session answered an assistant's conversation that has since
   * been deleted, with its assistant. Such a session is kept as history and
   * takes no input. Computed on read.
   */
  readonly conversationDeleted: boolean;
  /**
   * The tool families the session's spec disallowed. With `harnessId`, they
   * are used to work out whether the harness enforces the restriction. They
   * are read on every read, not stored, because the adapter in a later binary
   * may enforce what this one ignores.
   */
  readonly disallowedTools: ReadonlyArray<DisallowedTool>;
  /** The session's own list of MCP Servers, in list order. Empty for a session that has none. */
  readonly mcpServers: ReadonlyArray<SessionMcpServer>;
}

/**
 * A stored session as a public read takes it: with `subagentCounts`, how many
 * subagents the session has and how many of them are `running`, counted on
 * read and never stored. Only the reads that build a `Session` record count
 * them (`sessionRecordComposer`), so the reads ingest makes on every harness
 * event never touch `session_subagents`.
 */
export interface ReadSession extends StoredSession {
  readonly subagentCounts: { readonly total: number; readonly running: number };
}

export interface NewSession {
  /**
   * Created by the caller, not here. A spawn opens the workspace in the same
   * transaction, and a thread's own worktree is created on a branch named
   * after the thread, so the id has to exist before either row does.
   */
  readonly id: string;
  readonly title: string;
  /** The role the spawn gave; `undefined` when it gave none. */
  readonly role: string | undefined;
  readonly permissionProfileId: string;
  /** The Agent the session was spawned from; `undefined` for a Thread. */
  readonly agentId: string | undefined;
  /** The assistant's conversation the session answers; `undefined` for any other session. */
  readonly conversationId: string | undefined;
  /** The run and agent step that started the session; `undefined` for any other session. */
  readonly step: { readonly runId: string; readonly stepId: string } | undefined;
  readonly providerAccountId: string;
  /** The qualified id of the harness the session runs in; see `StoredSession.harnessId`. */
  readonly harnessId: string;
  readonly runnerId: string;
  readonly workspaceId: string | null;
  readonly projectId: string | undefined;
  /** The Task the session belongs to; `undefined` when it belongs to none. */
  readonly taskId: string | undefined;
  /** The branch the main workspace is switched to before the harness starts. */
  readonly checkoutBranch: string | undefined;
  /** The GitHub account this session pushes as, chosen when it was spawned. */
  readonly githubConnectionId: string | undefined;
  readonly requestedAccessMode: AccessMode;
  readonly accessMode: AccessMode;
  /** The encoded `SessionSpec`, stored as the exact string that goes on the wire. */
  readonly spec: string;
  readonly modelSelection: ModelSelection;
  readonly parentSessionId: string | undefined;
  /** The actor stamp of the operation that created the session. */
  readonly createdBy: string;
  /**
   * How far the user has seen the session at creation: the creation time for a
   * Thread the user starts, `undefined` for any other session (one an agent or
   * a run starts, and an Agent's session or a Conversation, even the user's).
   */
  readonly seenThroughAt: string | undefined;
  readonly at: string;
}

/**
 * What a session may do: the access mode it asked for, the one it runs under
 * after the harness's fallback, and the permission profile its token is
 * bound to.
 */
export interface SessionAccess {
  readonly requestedAccessMode: AccessMode;
  readonly accessMode: AccessMode;
  readonly permissionProfileId: string;
}

export interface SessionPageRequest {
  readonly limit: number;
  readonly cursor: string | undefined;
  readonly direction: SortDirection;
  readonly status: SessionStatus | ReadonlyArray<SessionStatus> | undefined;
  readonly runnerId: string | undefined;
  readonly agentId: string | undefined;
  readonly permissionProfileId: string | undefined;
  /** Only the sessions of this conversation. */
  readonly conversationId: string | undefined;
  /** Only the sessions these runs' agent steps started. */
  readonly runId: string | ReadonlyArray<string> | undefined;
  /** Only the sessions of this Task. */
  readonly taskId: string | undefined;
  /** Only the sessions of these kinds. */
  readonly kind: SessionKind | ReadonlyArray<SessionKind> | undefined;
  /** Only the sessions placed in this workspace, or in one of these workspaces. */
  readonly workspaceId: string | ReadonlyArray<string> | undefined;
  /** `true` lists only the Threads marked Done; `false` lists every session that is not. */
  readonly done: boolean | undefined;
  /** `true` lists only the archived sessions; `false` lists every session that is not. */
  readonly archived: boolean | undefined;
  /** Only the sessions that are not exited, or that exited at or after this instant. */
  readonly activeSince: string | undefined;
  /** Only the sessions not marked Done, and those marked Done at or after this instant. */
  readonly doneSince: string | undefined;
  /** Only the sessions marked Done strictly before this instant: the complement of `doneSince`. */
  readonly doneBefore: string | undefined;
  /**
   * The `MATCH` expression from `buildPrefixMatchExpression`. Keeps the
   * sessions whose title or role it matches and lists them by relevance
   * instead of by `createdAt`, so `direction` does not apply. Only
   * `session.query` searches; the internal listings send `undefined`.
   */
  readonly match: string | undefined;
}

interface SessionRow {
  readonly id: Uint8Array;
  readonly kind: string;
  readonly title: string;
  readonly role: string | null;
  readonly permission_profile_id: Uint8Array;
  readonly agent_id: Uint8Array | null;
  readonly conversation_id: Uint8Array | null;
  readonly run_id: Uint8Array | null;
  readonly step_id: string | null;
  readonly harness_id: string;
  /** The spec's disallowed tool families as a JSON array, or null for none. */
  readonly disallowed_tools: string | null;
  readonly provider_account_id: Uint8Array;
  readonly runner_id: Uint8Array;
  readonly workspace_id: Uint8Array | null;
  readonly project_id: Uint8Array | null;
  readonly task_id: Uint8Array | null;
  readonly github_connection_id: Uint8Array | null;
  readonly requested_access_mode: string;
  readonly access_mode: string;
  readonly native_session_id: string | null;
  readonly model_selection: string;
  readonly parent_session_id: Uint8Array | null;
  readonly status: string;
  readonly resumable: number;
  /** A JSON array of the open Requests, oldest first. */
  readonly open_requests: string;
  /**
   * A JSON object from the id of each subagent that asked an open Request to
   * its name, or `null` when it has none.
   */
  readonly subagent_names: string;
  /** A JSON array of the open Permission Requests; see `parseOpenPermissionRequests`. */
  readonly open_permission_requests: string;
  readonly usage: string | null;
  readonly usage_process: string | null;
  readonly tool_calls: number;
  readonly created_at: string;
  readonly started_at: string | null;
  readonly process_started_at: string | null;
  readonly exited_at: string | null;
  readonly exit_reason: string | null;
  readonly last_activity_at: string;
  readonly crash_guard_armed: number;
  readonly done_at: string | null;
  readonly done_by: string | null;
  readonly archived_at: string | null;
  readonly archived_by: string | null;
  readonly reopened_at: string | null;
  readonly last_turn_ended_at: string | null;
  readonly last_turn_state: string | null;
  readonly seen_through_at: string | null;
  readonly snoozed_at: string | null;
  readonly snoozed_until: string | null;
  readonly snooze_id: string | null;
  readonly pinned_at: string | null;
  readonly input_waiting: number;
  readonly conversation_deleted: number;
  /** A JSON array of `{ id, name, leftOut }`, in list order; `id` is the hex of the server's id. */
  readonly mcp_servers: string;
}

/**
 * Builds the column list. It is called when the repository is built, never at
 * module load. Part of the list comes from a function the workspaces domain
 * exports. A constant that called it while this module loads could run before
 * the workspaces module has finished loading, and throw a `ReferenceError`
 * that depends only on which domain was imported first.
 */
const buildColumnList = (): string =>
  "id, kind, title, role, permission_profile_id, agent_id, conversation_id, run_id, step_id, provider_account_id, harness_id, runner_id, " +
  "workspace_id, project_id, task_id, " +
  "github_connection_id, requested_access_mode, " +
  // Read to compute `unenforced`: the tool families this session's spec disallowed.
  "json_extract(spec, '$.disallowedTools') AS disallowed_tools, " +
  "access_mode, native_session_id, model_selection, parent_session_id, status, " +
  "open_requests, usage, usage_process, tool_calls, created_at, started_at, process_started_at, exited_at, exit_reason, " +
  "last_activity_at, crash_guard_armed, done_at, done_by, archived_at, archived_by, reopened_at, " +
  "last_turn_ended_at, last_turn_state, seen_through_at, snoozed_at, snoozed_until, snooze_id, pinned_at, " +
  "EXISTS (SELECT 1 FROM session_inputs WHERE session_inputs.session_id = sessions.id " +
  "AND session_inputs.status = 'queued') AS input_waiting, " +
  "(conversation_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM conversations " +
  "WHERE conversations.id = sessions.conversation_id)) AS conversation_deleted, " +
  `(${buildResumableClause("sessions")}) AS resumable, ` +
  // One primary-key lookup per open Request a subagent asked; nothing for a
  // session that waits on nothing.
  "(SELECT json_group_object(subagent_id, COALESCE(description, agent_type)) " +
  "FROM session_subagents WHERE session_subagents.session_id = sessions.id " +
  "AND subagent_id IN (SELECT json_extract(value, '$.subagentId') " +
  "FROM json_each(sessions.open_requests))) AS subagent_names, " +
  `${buildOpenPermissionRequestsColumn("sessions")} AS open_permission_requests, ` +
  // The list is one subquery on the primary key, so a page of sessions costs one query.
  "(SELECT json_group_array(json_object('id', hex(mcp_server_id), 'name', name, " +
  "'leftOut', left_out)) FROM (SELECT entry.mcp_server_id, server.name, entry.left_out " +
  "FROM session_mcp_servers AS entry JOIN mcp_servers AS server ON server.id = entry.mcp_server_id " +
  "WHERE entry.session_id = sessions.id ORDER BY entry.position)) AS mcp_servers";

/**
 * Parses a nullable JSON column that holds Token Usage. Returns `undefined`
 * for `NULL`, which means no harness has reported usage yet. Shared by the
 * session and subagent repositories, which store usage the same way.
 */
export const parseUsage = (column: string | null): StoredTokenUsage | undefined =>
  column === null ? undefined : Schema.decodeUnknownSync(StoredTokenUsage)(JSON.parse(column));

/** A session a statement changed: what the service needs to audit and announce the change. */
interface ChangedSession {
  readonly id: string;
  readonly conversationId: string | null;
}

const toChangedSession = (row: {
  readonly id: Uint8Array;
  readonly conversation_id: Uint8Array | null;
}): ChangedSession => ({
  id: uuidToString(row.id),
  conversationId: row.conversation_id === null ? null : uuidToString(row.conversation_id),
});

const toSession = (row: SessionRow): StoredSession => ({
  id: uuidToString(row.id),
  kind: row.kind as SessionKind,
  title: row.title,
  role: row.role,
  permissionProfileId: uuidToString(row.permission_profile_id),
  agentId: row.agent_id === null ? null : uuidToString(row.agent_id),
  conversationId: row.conversation_id === null ? null : uuidToString(row.conversation_id),
  runId: row.run_id === null ? null : uuidToString(row.run_id),
  stepId: row.step_id,
  providerAccountId: uuidToString(row.provider_account_id),
  harnessId: row.harness_id,
  runnerId: uuidToString(row.runner_id),
  workspaceId: row.workspace_id === null ? null : uuidToString(row.workspace_id),
  projectId: row.project_id === null ? null : uuidToString(row.project_id),
  taskId: row.task_id === null ? null : uuidToString(row.task_id),
  githubConnectionId:
    row.github_connection_id === null ? null : uuidToString(row.github_connection_id),
  requestedAccessMode: row.requested_access_mode as AccessMode,
  accessMode: row.access_mode as AccessMode,
  nativeSessionId: row.native_session_id,
  modelSelection: JSON.parse(row.model_selection) as ModelSelection,
  parentSessionId: row.parent_session_id === null ? null : uuidToString(row.parent_session_id),
  status: row.status as SessionStatus,
  resumable: row.resumable === 1,
  openRequests: JSON.parse(row.open_requests) as ReadonlyArray<SessionRequest>,
  subagentNames: new Map(
    Object.entries(JSON.parse(row.subagent_names) as Record<SubagentId, string | null>).flatMap(
      ([subagentId, name]): Array<[SubagentId, string]> =>
        name === null ? [] : [[subagentId, name]],
    ),
  ),
  openPermissionRequests: parseOpenPermissionRequests(row.open_permission_requests),
  usage: parseUsage(row.usage),
  usageProcess: parseUsage(row.usage_process),
  toolCalls: row.tool_calls,
  createdAt: row.created_at,
  startedAt: row.started_at,
  processStartedAt: row.process_started_at,
  exitedAt: row.exited_at,
  exitReason: row.exit_reason as SessionEndReason | null,
  lastActivityAt: row.last_activity_at,
  crashGuardArmed: row.crash_guard_armed === 1,
  // The migration's check stores `done_by` exactly when `done_at` is set.
  done: row.done_at === null ? null : { at: row.done_at, by: row.done_by as string },
  // The migration's check stores `archived_by` exactly when `archived_at` is set.
  archived:
    row.archived_at === null ? null : { at: row.archived_at, by: row.archived_by as string },
  reopenedAt: row.reopened_at,
  lastTurnEndedAt: row.last_turn_ended_at,
  lastTurnState: row.last_turn_state as TurnState | null,
  seenThroughAt: row.seen_through_at,
  snoozedAt: row.snoozed_at,
  snoozedUntil: row.snoozed_until,
  snoozeId: row.snooze_id,
  pinnedAt: row.pinned_at,
  inputWaiting: row.input_waiting === 1,
  conversationDeleted: row.conversation_deleted === 1,
  disallowedTools:
    row.disallowed_tools === null
      ? []
      : (JSON.parse(row.disallowed_tools) as ReadonlyArray<DisallowedTool>),
  mcpServers: (
    JSON.parse(row.mcp_servers) as ReadonlyArray<{
      readonly id: string;
      readonly name: string;
      readonly leftOut: McpServerLeftOutReason | null;
    }>
  ).map((entry) => ({
    mcpServerId: uuidHexToString(entry.id),
    name: entry.name,
    leftOut: entry.leftOut,
  })),
});

/**
 * The column a public read adds to the column list: the session's subagent
 * counts as a JSON object `{ total, running }`. One range of
 * `session_subagents_started` per session, so a page of sessions still costs
 * one statement and no session reads another's subagent rows.
 */
const SUBAGENT_COUNTS_COLUMN =
  "(SELECT json_object('total', count(*), 'running', count(*) FILTER (WHERE status = 'running')) " +
  "FROM session_subagents WHERE session_subagents.session_id = sessions.id) AS subagent_counts";

/** A session row read with `SUBAGENT_COUNTS_COLUMN`. */
interface ReadSessionRow extends SessionRow {
  readonly subagent_counts: string;
}

const toReadSession = (row: ReadSessionRow): ReadSession => ({
  ...toSession(row),
  subagentCounts: JSON.parse(row.subagent_counts) as ReadSession["subagentCounts"],
});

/** The fields of a page request that say which page, not which result set. `match` is the terms. */
const PAGING_FIELDS: ReadonlySet<string> = new Set(["limit", "cursor", "direction", "match"]);

const buildCursorScope = (direction: SortDirection): CursorScope => ({
  op: "session.query",
  sort: [{ field: "createdAt", direction }],
});

/**
 * Builds the cursor scope for one agent's transcript. The cursor key is the
 * position, which is per session, and each agent of the session has its own
 * transcript, so the session id and the subagent id are both part of the
 * scope. Without them, a cursor from one transcript would silently skip rows
 * on another. The `after` position is part of it too, so a cursor from a
 * listing with another `after` is refused. The session's own agent has an
 * empty subagent part, and a listing with no `after` has an empty last part.
 * No part can contain `:`, so two scopes cannot be spelled the same.
 */
const buildTranscriptScope = (
  sessionId: string,
  subagentId: SubagentId | undefined,
  after: number | undefined,
  direction: SortDirection,
): CursorScope => ({
  op: "transcript.read",
  sort: [{ field: `position:${sessionId}:${subagentId ?? ""}:${after ?? ""}`, direction }],
});

/**
 * Builds the SQL condition that picks one agent's rows of a session's
 * stream: the subagent's, or the session's own agent's when `subagentId` is
 * `undefined`.
 */
export const buildAgentClause = (
  sql: SqlClient.SqlClient,
  subagentId: SubagentId | undefined,
): Fragment =>
  subagentId === undefined ? sql`subagent_id IS NULL` : sql`subagent_id = ${subagentId}`;

/**
 * The position of the last queued row a batch read. The next batch starts
 * after it, so a caller that skips rows never reads the same row twice.
 */
export interface QueuePosition {
  readonly createdAt: string;
  readonly id: string;
}

/**
 * One queued session, with everything needed to build its start frame except
 * the token and the GitHub account, which are read when the session is
 * claimed.
 */
export interface QueuedSession {
  readonly id: string;
  readonly createdAt: string;
  readonly spec: string;
  readonly checkoutBranch: string | null;
  readonly githubConnectionId: string | null;
  readonly providerAccountId: string;
  readonly harnessId: string;
  /** The Agent the session was spawned from; `null` for a Thread. */
  readonly agentId: string | null;
  /** The assistant's conversation the session answers; `null` for any other session. */
  readonly conversationId: string | null;
  /** The model selection the session runs under now, which goes with the input its start carries. */
  readonly modelSelection: ModelSelection;
  /** The run whose agent step started the session; `null` for any other session. */
  readonly runId: string | null;
  /** The agent step that started the session; `null` for any other session. */
  readonly stepId: string | null;
}

/** A session's ingest state; see `ingestState`. */
export interface IngestState {
  readonly lastSeq: number;
  /** Added to every sequence number the session's current process reports. */
  readonly base: number;
}

/** One row of a session's stream, as the transcript reads it. */
export interface StoredStreamRow {
  readonly position: number;
  readonly at: string;
  readonly event: HarnessEvent;
}

export interface TranscriptPageRequest {
  readonly sessionId: string;
  /** The subagent whose transcript is read; `undefined` for the session's own agent. */
  readonly subagentId: SubagentId | undefined;
  /** Only rows whose position is greater than this are read; `undefined` reads from the start. */
  readonly after: number | undefined;
  readonly limit: number;
  readonly cursor: string | undefined;
  readonly direction: SortDirection;
}

/**
 * What narrows a transcript search, with every `me` already resolved. Each
 * field that is `undefined` does not narrow the search. All of it is part of
 * the search's cursor scope, so a field added here is in the scope without
 * anyone listing it.
 */
export interface PassageSearchFilter {
  readonly sessionId: string | undefined;
  readonly agentId: string | undefined;
  /** The actor stamp the matching sessions were created by. */
  readonly createdBy: string | undefined;
  /** Keeps messages written at or after this instant. */
  readonly since: string | undefined;
  /** Keeps messages written before this instant. */
  readonly until: string | undefined;
  /** Only the sessions of these kinds. */
  readonly kinds: ReadonlyArray<SessionKind> | undefined;
  /** `true` keeps only the archived sessions' messages; `false` only those of sessions that are not. */
  readonly archived: boolean | undefined;
}

/**
 * How the passages of a transcript search are ordered. `relevance` is the
 * best match first, then the newest, and pages by offset; with
 * `bestPerSession` only each session's best passage is listed, picked before
 * the page is cut. `time` orders by when the message was written and pages by
 * keyset. Picking the best passage of a session is a relevance question, so
 * `time` has no `bestPerSession`.
 */
export type PassageOrder =
  | { readonly _tag: "relevance"; readonly bestPerSession: boolean }
  | { readonly _tag: "time"; readonly direction: SortDirection };

/** A transcript search. */
export interface PassageQueryRequest {
  /** The `MATCH` expression from `buildPrefixMatchExpression`. */
  readonly match: string;
  readonly filter: PassageSearchFilter;
  readonly order: PassageOrder;
  readonly limit: number;
  readonly cursor: string | undefined;
}

/**
 * The number of tokens in a passage's excerpt. It is enough for a sentence
 * or two around the hit, which is what a reader needs to decide whether to
 * open the transcript.
 */
const EXCERPT_TOKENS = 32;

/**
 * How many matching passages a relevance search ranks: the newest ones, by
 * the order the controller stored them in, that pass the filters. Ranking
 * every match reads each one and scores it, and for a common word that is
 * seconds of work in a database that answers one query at a time. A search
 * sorted by time ranks nothing and walks every match.
 */
export const MAX_RANKED_PASSAGES = 2000;

/**
 * How many of the newest matches of the words a relevance search looks
 * through to find its `MAX_RANKED_PASSAGES`. A filter that few matches pass
 * (one session of a million messages) would otherwise make the search read
 * every match to find them, which is the cost the cap is there to avoid. A
 * search that its filters leave with fewer matches than the cap, inside that
 * many, ranks all of them; one that finds none there finds nothing, and the
 * search sorted by time still reaches them.
 */
export const MAX_SCANNED_PASSAGES = 20_000;

/**
 * Builds the cursor scope of a transcript search in either order. The scope
 * holds the match, the filters and the order, so a cursor, whether an offset
 * or a keyset boundary, is refused when any of them changes: a boundary from
 * one result set applied to another would skip or repeat rows without a word.
 */
const buildPassageScope = (
  match: string,
  filter: PassageSearchFilter,
  order: PassageOrder,
): CursorScope =>
  order._tag === "relevance"
    ? buildSearchScope("transcript.query", "relevance", "asc", match, {
        filter,
        bestPerSession: order.bestPerSession,
      })
    : buildSearchScope("transcript.query", "at", order.direction, match, { filter });

/** What the page query of `queryPassages` reads for each row of the page. */
interface PassageHitRow {
  readonly stream_rowid: number;
  readonly session_id: Uint8Array;
  readonly session_title: string;
  readonly subagent_id: SubagentId | null;
  readonly position: number;
  readonly at: string;
}

/** What the excerpt query of `queryPassages` reads for each row of the page. */
interface PassageExcerptRow {
  readonly stream_rowid: number;
  readonly turn_id: string;
  readonly excerpt: string;
}

/** What the Work board reads of all the sessions of one Task. */
export interface BoardSessionTotals {
  readonly taskId: string;
  /** How many of the Task's sessions are Threads. */
  readonly threadCount: number;
  /** When the latest of the Task's sessions ended a turn, or `undefined` if none did. */
  readonly lastTurnEndedAt: string | undefined;
}

/** A session of a Task that the Work board looks into; see `listBoardFacts`. */
export interface BoardSession {
  readonly id: string;
  readonly taskId: string;
  readonly kind: SessionKind;
  readonly status: SessionStatus;
  readonly createdAt: string;
  /** The Requests the session has open, oldest first. */
  readonly openRequests: ReadonlyArray<SessionRequest>;
  /** The first line of the latest message its own agent finished; see `latestMessageWritten`. */
  readonly latestMessage: string | undefined;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const COLUMNS = buildColumnList();
  /** The columns of a read that builds a `Session` record: `COLUMNS` and the subagent counts. */
  const READ_COLUMNS = `${COLUMNS}, ${SUBAGENT_COUNTS_COLUMN}`;

  /**
   * Builds the status filter: `=` for one status, `IN` for several (the
   * runner page reads capacity that way). The contract requires at least one
   * element in the array, so an empty array cannot reach this.
   */
  const buildStatusClause = (status: SessionStatus | ReadonlyArray<SessionStatus>) =>
    Array.isArray(status) ? sql`status IN ${sql.in(status)}` : sql`status = ${status}`;

  /**
   * Returns the session list's source for the `activeSince` filter: the
   * sessions that are not exited, and the exited sessions whose `exited_at`
   * is at or after `activeSince`. A resumed session keeps the `exited_at` of
   * its last exit, which is why the live half filters on status alone.
   *
   * Written as an `OR` in the WHERE clause, SQLite walks `sessions_created`
   * over every session instead, because that index also serves the sort. So
   * the sessions come from two lookups on `sessions_status_exited`, one for
   * each half, and `CROSS JOIN` makes SQLite read those first: it never
   * reorders a `CROSS JOIN`. The statuses are written into the query, not
   * bound, so SQLite can see that each half is a range of that index.
   */
  const buildActiveSessionsSource = (activeSince: string): Fragment =>
    sql`(SELECT id AS active_id FROM sessions
         WHERE status IN (${sql.literal(LIVE_SESSION_STATUSES.map((status) => `'${status}'`).join(", "))})
         UNION ALL
         SELECT id FROM sessions WHERE status = 'exited' AND exited_at >= ${activeSince})
        CROSS JOIN sessions ON id = active_id`;

  /**
   * Appends an event the controller writes itself, rather than a runner
   * reporting it, at the next position of the event's session, and joins the
   * caller's transaction.
   *
   * The row takes a negative `runner_seq`: the first such event gets -1, the
   * next -2, and so on. A runner numbers its events upward from 1, so the two
   * number spaces never meet. This is what lets the controller write an event
   * at any moment, even while a runner's turn is running: the write cannot
   * take the sequence number of a runner event that is folded but not yet
   * written, and it leaves the session's sequence offset and its cached
   * ingest state (the text held for open items) untouched.
   */
  const insertControllerEvent = (event: HarnessEvent): Effect.Effect<void, SqlError> => {
    const id = uuidFromString(event.sessionId);
    return Effect.asVoid(sql`
      INSERT INTO session_stream (session_id, position, runner_seq, at, event, subagent_id)
      VALUES (
        ${id},
        COALESCE((SELECT MAX(position) FROM session_stream WHERE session_id = ${id}), 0) + 1,
        COALESCE((SELECT MIN(runner_seq) FROM session_stream
                  WHERE session_id = ${id} AND runner_seq < 0), 0) - 1,
        ${event.at}, ${JSON.stringify(event)}, ${attributeEvent(event) ?? null}
      )
    `);
  };

  /**
   * Announces the card of each Task that the given session rows belong to,
   * once per Task. A row with no Task changes no card.
   */
  const announceCardChanges = (
    rows: ReadonlyArray<{ readonly task_id: Uint8Array | null }>,
  ): Effect.Effect<void> =>
    Effect.forEach(
      new Set(rows.flatMap((row) => (row.task_id === null ? [] : [uuidToString(row.task_id)]))),
      announceTaskCardChange,
      { discard: true },
    );

  /**
   * Moves every session that matches `condition` and has not exited to
   * `exited`, and returns those rows as they were just before, oldest first.
   * The caller needs the old rows, because what an end means depends on the
   * status the session ended from, and an UPDATE's RETURNING gives only the
   * new values. So the rows are read first and then updated by id, and the
   * caller runs both in one transaction, so no write can land between them.
   */
  const endMatching = (
    condition: Fragment,
    at: string,
  ): Effect.Effect<ReadonlyArray<StoredSession>, SqlError> =>
    Effect.gen(function* () {
      const rows = yield* sql<SessionRow>`
        SELECT ${sql.literal(COLUMNS)} FROM sessions
        WHERE status <> 'exited' AND ${condition}
        ORDER BY created_at, id
      `;
      if (rows.length === 0) return [];
      yield* sql`
        UPDATE sessions SET
          status = 'exited',
          open_requests = '[]',
          token_hash = NULL,
          exited_at = ${at}
        WHERE id IN ${sql.in(rows.map((row) => row.id))} AND status <> 'exited'
      `;
      yield* announceCardChanges(rows);
      return rows.map(toSession);
    });

  return {
    /**
     * Writes the session and returns nothing. The caller minted the id, so it
     * already knows it. The caller must read the row back after the write,
     * because dispatch may change the row, and the caller must pass on the
     * current row.
     */
    insert: (session: NewSession): Effect.Effect<void, SqlError> =>
      Effect.gen(function* () {
        const id = uuidFromString(session.id);
        const parent =
          session.parentSessionId === undefined ? null : uuidFromString(session.parentSessionId);
        const workspace = session.workspaceId === null ? null : uuidFromString(session.workspaceId);
        const project = session.projectId === undefined ? null : uuidFromString(session.projectId);
        const task = session.taskId === undefined ? null : uuidFromString(session.taskId);
        const connection =
          session.githubConnectionId === undefined
            ? null
            : uuidFromString(session.githubConnectionId);
        // A session with no Agent is a Thread, and a Thread on the controller's
        // local runner sees the user's own material. A
        // new caller that writes a session for an Agent, an assistant or a
        // workflow step must set its Agent.
        const agent = session.agentId === undefined ? null : uuidFromString(session.agentId);
        const conversation =
          session.conversationId === undefined ? null : uuidFromString(session.conversationId);
        const run = session.step === undefined ? null : uuidFromString(session.step.runId);
        yield* sql`
          INSERT INTO sessions (id, title, role, permission_profile_id, agent_id, conversation_id,
                                run_id, step_id, provider_account_id, harness_id, runner_id,
                                workspace_id, project_id, task_id, checkout_branch, github_connection_id,
                                requested_access_mode, access_mode, spec,
                                model_selection, parent_session_id, status,
                                created_by, created_at, last_activity_at, seen_through_at)
          VALUES (${id}, ${session.title}, ${session.role ?? null},
                  ${uuidFromString(session.permissionProfileId)}, ${agent},
                  ${conversation}, ${run}, ${session.step?.stepId ?? null},
                  ${uuidFromString(session.providerAccountId)}, ${session.harnessId},
                  ${uuidFromString(session.runnerId)},
                  ${workspace}, ${project}, ${task}, ${session.checkoutBranch ?? null}, ${connection},
                  ${session.requestedAccessMode}, ${session.accessMode},
                  ${session.spec}, ${JSON.stringify(session.modelSelection)}, ${parent},
                  'queued', ${session.createdBy}, ${session.at}, ${session.at},
                  ${session.seenThroughAt ?? null})
        `;
        yield* announceCardChanges([{ task_id: task }]);
      }),

    one: (id: string): Effect.Effect<Option.Option<StoredSession>, SqlError> =>
      Effect.map(
        sql<SessionRow>`
          SELECT ${sql.literal(COLUMNS)} FROM sessions WHERE id = ${uuidFromString(id)}
        `,
        (rows) => Option.map(Option.fromNullishOr(rows[0]), toSession),
      ),

    /**
     * Returns the session as a public read takes it, with its subagent
     * counts, or none. `one` reads the same row without them, for the reads
     * that build no `Session` record, such as ingest's on every event.
     */
    read: (id: string): Effect.Effect<Option.Option<ReadSession>, SqlError> =>
      Effect.map(
        sql<ReadSessionRow>`
          SELECT ${sql.literal(READ_COLUMNS)} FROM sessions WHERE id = ${uuidFromString(id)}
        `,
        (rows) => Option.map(Option.fromNullishOr(rows[0]), toReadSession),
      ),

    /**
     * Returns every session of one conversation that has not exited, oldest
     * first. The newest answers the conversation; an older one that has not
     * exited yet is still running, for example while it is being stopped.
     */
    listLiveInConversation: (
      conversationId: string,
    ): Effect.Effect<ReadonlyArray<StoredSession>, SqlError> =>
      Effect.map(
        sql<SessionRow>`
          SELECT ${sql.literal(COLUMNS)} FROM sessions
          WHERE conversation_id = ${uuidFromString(conversationId)} AND status <> 'exited'
          ORDER BY created_at, id
        `,
        (rows) => rows.map(toSession),
      ),

    /** Returns every session of one workflow run's agent steps that has not exited, oldest first. */
    listLiveInRun: (runId: string): Effect.Effect<ReadonlyArray<StoredSession>, SqlError> =>
      Effect.map(
        sql<SessionRow>`
          SELECT ${sql.literal(COLUMNS)} FROM sessions
          WHERE run_id = ${uuidFromString(runId)} AND status <> 'exited'
          ORDER BY created_at, id
        `,
        (rows) => rows.map(toSession),
      ),

    /**
     * Checks whether the session was started by an agent step whose run has
     * ended: completed, failed or cancelled. Returns `false` for a session no
     * run started, and for one whose run is still pending or running.
     */
    belongsToEndedRun: (sessionId: string): Effect.Effect<boolean, SqlError> =>
      Effect.map(
        sql<{ readonly id: Uint8Array }>`
          SELECT sessions.id FROM sessions JOIN runs ON runs.id = sessions.run_id
          WHERE sessions.id = ${uuidFromString(sessionId)}
            AND runs.status NOT IN ('pending', 'running')
        `,
        (rows) => rows.length > 0,
      ),

    /**
     * Returns the ids of the exited sessions of one conversation that have a
     * workspace and are not archived. An archived session's lease is released
     * as `archived`, and a caller that releases these again must not change it.
     */
    listExitedUnarchivedWithWorkspaceInConversation: (
      conversationId: string,
    ): Effect.Effect<ReadonlyArray<string>, SqlError> =>
      Effect.map(
        sql<{ readonly id: Uint8Array }>`
          SELECT id FROM sessions
          WHERE conversation_id = ${uuidFromString(conversationId)} AND status = 'exited'
            AND workspace_id IS NOT NULL AND archived_at IS NULL
        `,
        (rows) => rows.map((row) => uuidToString(row.id)),
      ),

    /**
     * Returns the newest session of one conversation, whatever its status, or
     * `none` when the conversation has no session yet. Sessions created in
     * the same millisecond are ordered by id, as the index is.
     */
    newestInConversation: (
      conversationId: string,
    ): Effect.Effect<Option.Option<StoredSession>, SqlError> =>
      Effect.map(
        sql<SessionRow>`
          SELECT ${sql.literal(COLUMNS)} FROM sessions
          WHERE conversation_id = ${uuidFromString(conversationId)}
          ORDER BY created_at DESC, id DESC LIMIT 1
        `,
        (rows) => Option.map(Option.fromNullishOr(rows[0]), toSession),
      ),

    /**
     * Returns the ids among `ids` of sessions that have ended for good: they
     * are archived, or the process has exited and the session cannot be
     * resumed. Uses one query for
     * the whole list, because the caller asks about many sessions at once and
     * a query per id would grow with the list.
     */
    listEndedForGood: (
      ids: ReadonlyArray<string>,
    ): Effect.Effect<ReadonlyArray<string>, SqlError> =>
      ids.length === 0
        ? Effect.succeed([])
        : Effect.map(
            sql<{ readonly id: Uint8Array }>`
              SELECT id FROM sessions
              WHERE id IN ${sql.in(ids.map(uuidFromString))}
                AND (archived_at IS NOT NULL
                  OR (status = 'exited' AND NOT (${sql.literal(buildResumableClause("sessions"))})))
            `,
            (rows) => rows.map((row) => uuidToString(row.id)),
          ),

    list: (request: SessionPageRequest): Effect.Effect<Page<ReadSession>, CursorError | SqlError> =>
      Effect.gen(function* () {
        const clauses: Fragment[] = [];
        if (request.status !== undefined) clauses.push(buildStatusClause(request.status));
        if (request.runnerId !== undefined) {
          clauses.push(sql`runner_id = ${uuidFromString(request.runnerId)}`);
        }
        if (request.agentId !== undefined) {
          clauses.push(sql`agent_id = ${uuidFromString(request.agentId)}`);
        }
        if (request.permissionProfileId !== undefined) {
          clauses.push(sql`permission_profile_id = ${uuidFromString(request.permissionProfileId)}`);
        }
        if (request.conversationId !== undefined) {
          clauses.push(sql`conversation_id = ${uuidFromString(request.conversationId)}`);
        }
        if (request.runId !== undefined) {
          clauses.push(
            typeof request.runId === "string"
              ? sql`run_id = ${uuidFromString(request.runId)}`
              : sql`run_id IN ${sql.in(request.runId.map(uuidFromString))}`,
          );
        }
        if (request.taskId !== undefined) {
          clauses.push(sql`task_id = ${uuidFromString(request.taskId)}`);
        }
        if (request.kind !== undefined) {
          clauses.push(
            typeof request.kind === "string"
              ? sql`kind = ${request.kind}`
              : sql`kind IN ${sql.in(request.kind)}`,
          );
        }
        if (request.workspaceId !== undefined) {
          clauses.push(
            typeof request.workspaceId === "string"
              ? sql`workspace_id = ${uuidFromString(request.workspaceId)}`
              : sql`workspace_id IN ${sql.in(request.workspaceId.map(uuidFromString))}`,
          );
        }
        if (request.done !== undefined) {
          clauses.push(request.done ? sql`done_at IS NOT NULL` : sql`done_at IS NULL`);
        }
        if (request.archived !== undefined) {
          clauses.push(request.archived ? sql`archived_at IS NOT NULL` : sql`archived_at IS NULL`);
        }
        if (request.doneSince !== undefined) {
          clauses.push(sql`(done_at IS NULL OR done_at >= ${request.doneSince})`);
        }
        if (request.doneBefore !== undefined) {
          clauses.push(sql`done_at < ${request.doneBefore}`);
        }
        const source =
          request.activeSince === undefined
            ? sql`sessions`
            : buildActiveSessionsSource(request.activeSince);

        if (request.match !== undefined) {
          // The paging fields are not part of the result set; everything else is.
          const filters = Object.fromEntries(
            Object.entries(request).filter(([field]) => !PAGING_FIELDS.has(field)),
          );
          const scope = buildRelevanceScope("session.query", request.match, filters);
          const offset =
            request.cursor === undefined ? 0 : yield* decodeOffsetCursor(request.cursor, scope);
          // The hits are a derived table because bm25 can only be read next to
          // the MATCH. Their order is bm25's, which is most negative first.
          const rows = yield* sql<ReadSessionRow>`
            SELECT ${sql.literal(READ_COLUMNS)} FROM ${source}
            JOIN (
              SELECT session_id AS hit_id, bm25(sessions_fts) AS hit_rank
              FROM sessions_fts WHERE sessions_fts MATCH ${request.match}
            ) ON hit_id = sessions.id
            ${clauses.length === 0 ? sql`` : sql`WHERE ${sql.and(clauses)}`}
            ORDER BY hit_rank, sessions.id
            LIMIT ${request.limit + 1} OFFSET ${offset}
          `;
          // The next page resumes by counting rows, not from the last row.
          return yield* buildPage(
            rows,
            request.limit,
            (found) => Effect.succeed(found.map(toReadSession)),
            () => encodeOffsetCursor(scope, offset + request.limit),
          );
        }

        const scope = buildCursorScope(request.direction);
        const after =
          request.cursor === undefined
            ? undefined
            : yield* decodeCursor(request.cursor, scope, ["string"]);
        const { keyset, order } = buildKeyset(
          sql,
          [{ column: "created_at", direction: request.direction }],
          ["id"],
          after === undefined ? undefined : [...after.values, uuidFromString(after.id)],
        );
        const rows = yield* sql<ReadSessionRow>`
          SELECT ${sql.literal(READ_COLUMNS)} FROM ${source}
          WHERE ${sql.and([keyset, ...clauses])} ${order} LIMIT ${request.limit + 1}
        `;
        return yield* buildPage(
          rows,
          request.limit,
          (found) => Effect.succeed(found.map(toReadSession)),
          (last) => encodeCursor(scope, [last.createdAt], last.id),
        );
      }),

    /** Checks whether the session is unfinished (`buildUnfinishedClause`). A session that does not exist is not. */
    isUnfinished: (id: string): Effect.Effect<boolean, SqlError> =>
      Effect.map(
        sql<{ readonly found: number }>`
          SELECT 1 AS found FROM sessions s
          WHERE s.id = ${uuidFromString(id)} AND ${sql.literal(buildUnfinishedClause("s"))}
        `,
        (rows) => rows.length > 0,
      ),

    /**
     * Returns what decides whether the session can receive a Discussion
     * Input, apart from its grants: its status, whether it is a Thread marked
     * Done, and whether it answers an assistant's conversation. Returns
     * `none` when there is no such session. It reads three columns, not the
     * whole row, because a draft checks every other session it names.
     */
    readDiscussionReceivability: (
      id: string,
    ): Effect.Effect<Option.Option<DiscussionReceivability>, SqlError> =>
      Effect.map(
        sql<{
          readonly status: string;
          readonly done_at: string | null;
          readonly conversation_id: Uint8Array | null;
        }>`
          SELECT status, done_at, conversation_id FROM sessions WHERE id = ${uuidFromString(id)}
        `,
        (rows) =>
          Option.map(Option.fromNullishOr(rows[0]), (row) => ({
            status: row.status as SessionStatus,
            done: row.done_at !== null,
            inConversation: row.conversation_id !== null,
          })),
      ),

    /**
     * Returns the exact spec sent to this session's runner, as the row stores
     * it, or `none` when there is no such session. It is read separately
     * rather than on every session read, because only a session that continues
     * another session's transcript needs it, and the column is large.
     */
    readSpecDocument: (id: string): Effect.Effect<Option.Option<string>, SqlError> =>
      Effect.map(
        sql<{ readonly spec: string }>`
          SELECT spec FROM sessions WHERE id = ${uuidFromString(id)}
        `,
        (rows) => Option.map(Option.fromNullishOr(rows[0]), (row) => row.spec),
      ),

    /**
     * Returns one page of one agent's transcript, in position order, limited
     * to the rows past `request.after` when it is set. The stored `event` is
     * read with `parseStoredEvent`, which does not decode a known event with
     * the schema, because the JSON of a known event is already the value, and
     * turns an event of a type this build does not know into an `unknown` event.
     */
    transcript: (
      request: TranscriptPageRequest,
    ): Effect.Effect<Page<StoredStreamRow>, CursorError | SqlError> =>
      Effect.gen(function* () {
        const scope = buildTranscriptScope(
          request.sessionId,
          request.subagentId,
          request.after,
          request.direction,
        );
        const cursorPosition =
          request.cursor === undefined
            ? undefined
            : yield* decodeIntegerKeyCursor(request.cursor, scope);
        const { keyset, order } = buildKeyset(
          sql,
          [{ column: "position", direction: request.direction }],
          [],
          cursorPosition === undefined ? undefined : [cursorPosition],
        );
        const rows = yield* sql<{
          readonly position: number;
          readonly at: string;
          readonly event: string;
        }>`
          SELECT position, at, event FROM session_stream
          WHERE session_id = ${uuidFromString(request.sessionId)}
            AND ${buildAgentClause(sql, request.subagentId)}
            AND position > ${request.after ?? 0} AND ${keyset}
          ${order} LIMIT ${request.limit + 1}
        `;
        return yield* buildPage(
          rows,
          request.limit,
          (found) =>
            Effect.succeed(
              found.map((row) => ({
                position: row.position,
                at: row.at,
                event: parseStoredEvent(row.event),
              })),
            ),
          (last) => encodeIntegerKeyCursor(scope, last.position),
        );
      }),

    /**
     * Returns one page of the messages that match a full-text search, as
     * passages. Fails with `CursorError` when the cursor was not issued by
     * this search's order and filters.
     *
     * A message is what the `transcript_messages` view says it is: a user
     * message, or a stored piece of an assistant message. A long assistant
     * message is stored in pieces, so it can match as more than one passage.
     *
     * A relevance search ranks the newest `MAX_RANKED_PASSAGES` matches that
     * pass the filters, found among the newest `MAX_SCANNED_PASSAGES` matches
     * of the words, so its pages end there. In either order the page is cut
     * from the hits first, and only then are the excerpts read, for the rows
     * of the page alone: the index holds terms and not text, so `snippet()`
     * reads the message back out of the stream, which for every hit would
     * cost far more than ranking them.
     */
    queryPassages: (
      request: PassageQueryRequest,
    ): Effect.Effect<Page<Passage>, CursorError | SqlError> =>
      Effect.gen(function* () {
        const { match, filter, order, limit } = request;
        const scope = buildPassageScope(match, filter, order);
        const filters = [
          filter.sessionId === undefined
            ? undefined
            : sql`ss.session_id = ${uuidFromString(filter.sessionId)}`,
          filter.agentId === undefined
            ? undefined
            : sql`s.agent_id = ${uuidFromString(filter.agentId)}`,
          filter.createdBy === undefined ? undefined : sql`s.created_by = ${filter.createdBy}`,
          filter.since === undefined ? undefined : sql`ss.at >= ${filter.since}`,
          filter.until === undefined ? undefined : sql`ss.at < ${filter.until}`,
          filter.kinds === undefined ? undefined : sql`s.kind IN ${sql.in(filter.kinds)}`,
          filter.archived === undefined
            ? undefined
            : filter.archived
              ? sql`s.archived_at IS NOT NULL`
              : sql`s.archived_at IS NULL`,
        ].filter((condition) => condition !== undefined);
        const matches = sql.and([sql`transcript_fts MATCH ${match}`, ...filters]);

        // One more row than the page holds tells whether there is a next page.
        // The hits come back without their excerpts, and `nextCursor` is what
        // the caller makes of the last row it keeps.
        let found: ReadonlyArray<PassageHitRow>;
        let nextCursor: (last: PassageHitRow) => string;
        if (order._tag === "relevance") {
          const offset =
            request.cursor === undefined ? 0 : yield* decodeOffsetCursor(request.cursor, scope);
          // The hits are the newest `MAX_RANKED_PASSAGES` rows that pass the
          // filters, ranked. The index walks its matches by rowid, newest
          // first, without reading the rest, and a stream row's rowid grows
          // as it is written. The words' newest `MAX_SCANNED_PASSAGES`
          // matches bound where that walk stops (`scanned_floor` below), so
          // a filter that few matches pass does not make the search read them
          // all.
          const hits = sql`
            SELECT ss.rowid AS stream_rowid, ss.session_id, s.title AS session_title,
              ss.position, ss.at, ss.subagent_id, bm25(transcript_fts) AS rank
            FROM transcript_fts
            JOIN session_stream ss ON ss.rowid = transcript_fts.rowid
            JOIN sessions s ON s.id = ss.session_id
            WHERE ${matches} AND transcript_fts.rowid >= (SELECT floor FROM scanned_floor)
            ORDER BY transcript_fts.rowid DESC
            LIMIT ${MAX_RANKED_PASSAGES}
          `;
          // A window function cannot order by an alias of its own query, so
          // the winners are picked one level above the hits. A session's
          // hits all share its id, so the position is the stream key within
          // the partition.
          const candidates = order.bestPerSession
            ? sql`
                SELECT stream_rowid, session_id, session_title, position, at, subagent_id, rank
                FROM (
                  SELECT *, row_number() OVER (
                    PARTITION BY session_id ORDER BY rank, at DESC, position
                  ) AS winner
                  FROM (${hits})
                )
                WHERE winner = 1
              `
            : hits;
          // bm25 can only be read next to the MATCH, and is most negative for
          // the best match. The newest message breaks a tie, then the stream
          // key, which is unique.
          found = yield* sql<PassageHitRow>`
            WITH scanned_floor AS MATERIALIZED (
              SELECT COALESCE(min(rowid), 0) AS floor FROM (
                SELECT rowid FROM transcript_fts
                WHERE transcript_fts MATCH ${match}
                ORDER BY rowid DESC
                LIMIT ${MAX_SCANNED_PASSAGES}
              )
            )
            SELECT stream_rowid, session_id, session_title, position, at, subagent_id
            FROM (${candidates})
            ORDER BY rank, at DESC, session_id, position
            LIMIT ${limit + 1} OFFSET ${offset}
          `;
          // The next page resumes by counting rows, not from the last row.
          nextCursor = () => encodeOffsetCursor(scope, offset + limit);
        } else {
          const after =
            request.cursor === undefined
              ? undefined
              : yield* decodeCursor(request.cursor, scope, ["string", "number"]);
          const { keyset, order: keysetOrder } = buildKeyset(
            sql,
            [{ column: "ss.at", direction: order.direction }],
            ["ss.session_id", "ss.position"],
            after === undefined
              ? undefined
              : [after.values[0], uuidFromString(after.id), after.values[1]],
          );
          found = yield* sql<PassageHitRow>`
            SELECT ss.rowid AS stream_rowid, ss.session_id, s.title AS session_title,
              ss.position, ss.at, ss.subagent_id
            FROM transcript_fts
            JOIN session_stream ss ON ss.rowid = transcript_fts.rowid
            JOIN sessions s ON s.id = ss.session_id
            WHERE ${sql.and([matches, keyset])}
            ${keysetOrder} LIMIT ${limit + 1}
          `;
          // The cursor holds the row's sort values and its stream key, so it
          // is built from the row rather than with `buildPage`.
          nextCursor = (last) =>
            encodeCursor(scope, [last.at, last.position], uuidToString(last.session_id));
        }

        const page = found.slice(0, limit);
        const last = page[page.length - 1];
        if (last === undefined) return { items: [], nextCursor: undefined };

        // The excerpts are read by walking the index's matches once, between
        // the oldest and the newest row of the page, and keeping the rows of
        // the page. Finding each row of the page by its rowid instead would
        // expand the words' prefixes once per row, which for a word with many
        // continuations costs more than ranking did. `CROSS JOIN` keeps the
        // index as the outer loop.
        const rowids = page.map((row) => row.stream_rowid);
        const excerpts = yield* sql<PassageExcerptRow>`
          WITH page AS MATERIALIZED (
            SELECT CAST(value AS INTEGER) AS stream_rowid FROM json_each(${JSON.stringify(rowids)})
          )
          SELECT page.stream_rowid, json_extract(stream.event, '$.turnId') AS turn_id,
            snippet(transcript_fts, 0, '', '', '…', ${EXCERPT_TOKENS}) AS excerpt
          FROM transcript_fts
          CROSS JOIN page ON page.stream_rowid = transcript_fts.rowid
          JOIN session_stream stream ON stream.rowid = page.stream_rowid
          WHERE transcript_fts MATCH ${match}
            AND transcript_fts.rowid BETWEEN ${Math.min(...rowids)} AND ${Math.max(...rowids)}
        `;
        const excerptOf = new Map(excerpts.map((row) => [row.stream_rowid, row]));
        return {
          // A session deleted between the two statements has no row left to
          // read, and its passage is dropped from the page.
          items: page.flatMap((row): Passage[] => {
            const read = excerptOf.get(row.stream_rowid);
            return read === undefined
              ? []
              : [
                  {
                    sessionId: uuidToString(row.session_id),
                    sessionTitle: row.session_title,
                    ...(row.subagent_id === null ? {} : { subagentId: row.subagent_id }),
                    position: row.position,
                    turnId: read.turn_id,
                    at: row.at,
                    excerpt: read.excerpt,
                  },
                ];
          }),
          nextCursor: found.length > limit ? nextCursor(last) : undefined,
        };
      }),

    /**
     * Returns the session's ingest state: the highest sequence number already
     * written, and the offset added to the current process's sequence numbers.
     *
     * The highest sequence is a high-water mark, not proof that every lower
     * number was written. A merged delta row stores the sequence of its last
     * delta, so a plain event can be written with a higher sequence while
     * lower delta text is still only held in memory. Nothing replays today.
     * When the runner gets its disk-backed outbox, which replays every frame
     * after the last acknowledged one on reconnect, that replay will need
     * more than this mark.
     */
    ingestState: (sessionId: string): Effect.Effect<IngestState, SqlError> =>
      Effect.map(
        sql<{ readonly last: number | null; readonly base: number }>`
          SELECT (SELECT MAX(runner_seq) FROM session_stream
                  WHERE session_id = sessions.id AND runner_seq > 0) AS last,
                 stream_base AS base
          FROM sessions WHERE id = ${uuidFromString(sessionId)}
        `,
        (rows) => ({ lastSeq: rows[0]?.last ?? 0, base: rows[0]?.base ?? 0 }),
      ),

    /**
     * Appends one row at the next position for this session, stored under the
     * agent `attributeEvent` names. A sequence number already written hits the
     * unique index and writes nothing, so a replayed frame is harmless.
     *
     * A row that starts a tool call (an `item.started` of a kind in
     * `TOOL_CALL_KINDS`, from any of the session's agents) also adds one to
     * the session's `tool_calls`. Only a row actually written counts, so a
     * replayed frame does not count twice. Every caller runs this inside its
     * own transaction, so the row and the count commit together. Returns
     * whether the row was written and counted as a tool call, so the caller
     * knows the session changed.
     */
    append: (sessionId: string, row: StreamRow): Effect.Effect<boolean, SqlError> =>
      Effect.gen(function* () {
        const id = uuidFromString(sessionId);
        const written = yield* sql<{ readonly position: number }>`
          INSERT INTO session_stream (session_id, position, runner_seq, at, event, subagent_id)
          SELECT ${id}, COALESCE(MAX(position), 0) + 1, ${row.seq}, ${row.at},
                 ${JSON.stringify(row.event)}, ${attributeEvent(row.event) ?? null}
          FROM session_stream WHERE session_id = ${id}
          ON CONFLICT (session_id, runner_seq) DO NOTHING
          RETURNING position
        `;
        const startsToolCall =
          row.event._tag === "item.started" && TOOL_CALL_KINDS.has(row.event.kind);
        if (written.length === 0 || !startsToolCall) return false;
        yield* sql`UPDATE sessions SET tool_calls = tool_calls + 1 WHERE id = ${id}`;
        return true;
      }),

    /**
     * Appends a `runtime.warning` event stamped `at` to the session's stream,
     * joining the caller's transaction. The controller writes it itself; a
     * runner does not report it.
     *
     * `mcpServers` is given when the warning is about MCP Servers: it names
     * each server and why.
     */
    appendRuntimeWarning: (
      sessionId: string,
      message: string,
      at: string,
      mcpServers?: ReadonlyArray<{
        readonly mcpServerId: string;
        readonly reason: McpServerWarningReason;
      }>,
    ): Effect.Effect<void, SqlError> =>
      insertControllerEvent({
        _tag: "runtime.warning",
        eventId: crypto.randomUUID(),
        sessionId,
        at,
        message,
        ...(mcpServers === undefined ? {} : { mcpServers }),
      }),

    /**
     * Appends a `runtime.notice` event stamped `at` to the session's stream,
     * joining the caller's transaction. The controller writes it itself; a
     * runner does not report it. The notice has no turn: it is information
     * about the session, not about one turn.
     */
    appendRuntimeNotice: (
      sessionId: string,
      message: string,
      at: string,
    ): Effect.Effect<void, SqlError> =>
      insertControllerEvent({
        _tag: "runtime.notice",
        eventId: crypto.randomUUID(),
        sessionId,
        at,
        message,
      }),

    /**
     * Changes the session's status and updates its last activity time,
     * except for a move to `exited`: an exit is not activity, so the time
     * stays what the last real activity wrote, and `exitedAt` holds the exit.
     * A runner restart exits every live session at once, and stamping each
     * with that moment would make all of them look equally recent.
     *
     * - `startedAt` is written once, when the session first becomes `idle` or
     *   `busy`. A session resumed later keeps its first start time.
     * - `exitedAt` is the last exit, so every move to `exited` sets it again.
     * - A status with no process behind it clears the token hash in the same
     *   write. The table's constraint rejects the row otherwise (migration
     *   0023).
     *
     * The WHERE clause keeps an exited session exited. This row has two
     * writers, ingest and a spawn that could not reach its runner, so a status
     * read before the transaction proves nothing inside it. Only `resume`
     * below moves a session out of `exited`.
     *
     * A move to the status the session already has changes nothing and
     * announces nothing, so a caller need not check first.
     */
    moved: (sessionId: string, status: SessionStatus, at: string): Effect.Effect<void, SqlError> =>
      Effect.flatMap(
        sql<{ readonly task_id: Uint8Array | null }>`
        UPDATE sessions SET
          status = ${status},
          last_activity_at = CASE WHEN ${status} = 'exited' THEN last_activity_at ELSE ${at} END,
          started_at = CASE WHEN started_at IS NULL AND ${status} IN ('idle', 'busy') THEN ${at}
                            ELSE started_at END,
          exited_at = CASE WHEN ${status} = 'exited' THEN ${at} ELSE exited_at END,
          token_hash = CASE WHEN ${status} IN ('starting', 'idle', 'busy') THEN token_hash
                            ELSE NULL END
        WHERE id = ${uuidFromString(sessionId)} AND status <> 'exited'
          AND status <> ${status}
        RETURNING task_id
      `,
        announceCardChanges,
      ),

    /**
     * Moves a `queued` session to `exited`, and returns the row as it was
     * before. A session that dispatch moved to `starting` in the meantime is
     * left alone and returns `none`: its runner now holds it, so only the
     * runner can end it. The caller runs it in a transaction.
     */
    endQueued: (
      sessionId: string,
      at: string,
    ): Effect.Effect<Option.Option<StoredSession>, SqlError> =>
      Effect.map(
        endMatching(sql`id = ${uuidFromString(sessionId)} AND status = 'queued'`, at),
        (ended) => Option.fromNullishOr(ended[0]),
      ),

    /**
     * Moves the session to `starting` for dispatch, and stores the hash of the
     * token created for that start. It is one statement rather than a status
     * change plus a write, because the row may hold a token only while it is
     * starting or running, and the two must never be out of step. It also
     * stores `at` as the time the process started and got its credentials.
     * Like `moved`, it never changes an exited session.
     */
    started: (sessionId: string, tokenHash: string, at: string): Effect.Effect<void, SqlError> =>
      Effect.flatMap(
        sql<{ readonly task_id: Uint8Array | null }>`
          UPDATE sessions SET
            status = 'starting',
            last_activity_at = ${at},
            process_started_at = ${at},
            token_hash = ${tokenHash}
          WHERE id = ${uuidFromString(sessionId)} AND status <> 'exited'
          RETURNING task_id
        `,
        announceCardChanges,
      ),

    /**
     * Records the library skills the session got at the start that was just
     * claimed, replacing any earlier record. A start that goes back to the
     * queue and is claimed again overwrites it. Does nothing for an unknown
     * id.
     */
    recordLibrarySkills: (
      sessionId: string,
      skills: ReadonlyArray<SessionLibrarySkill>,
    ): Effect.Effect<void, SqlError> =>
      Effect.asVoid(sql`
        UPDATE sessions SET library_skills = ${JSON.stringify(skills)}
        WHERE id = ${uuidFromString(sessionId)}
      `),

    /**
     * Records whether the start that was just claimed gave the harness the MCP
     * Gateway's entry: `null` when it did, else the reason it did not. A start
     * that goes back to the queue and is claimed again overwrites it. Does
     * nothing for an unknown id.
     */
    recordMcpGateway: (
      sessionId: string,
      noGatewayReason: NoGatewayReason | null,
    ): Effect.Effect<void, SqlError> =>
      Effect.asVoid(sql`
        UPDATE sessions SET mcp_gateway = ${noGatewayReason ?? "given"}
        WHERE id = ${uuidFromString(sessionId)}
      `),

    /**
     * Returns what the session's last claimed start decided about the MCP
     * Gateway's entry: `null` when it gave one, else the reason it gave none.
     * Returns none when no start recorded it, which holds for a session that
     * was started before the record existed, and for an unknown id.
     */
    readMcpGateway: (
      sessionId: string,
    ): Effect.Effect<Option.Option<NoGatewayReason | null>, SqlError> =>
      Effect.gen(function* () {
        const rows = yield* sql<{ readonly mcp_gateway: string | null }>`
          SELECT mcp_gateway FROM sessions WHERE id = ${uuidFromString(sessionId)}
        `;
        const column = rows[0]?.mcp_gateway;
        if (column == null) return Option.none();
        const decided = yield* decodeMcpGateway(column).pipe(Effect.orDie);
        return Option.some(decided === "given" ? null : decided);
      }),

    /**
     * Returns the library skills the session got at its last claimed start,
     * or none when no start was ever claimed or the id is unknown. Dies if the
     * stored JSON no longer matches the schema, which only a bug can cause.
     */
    readLibrarySkills: (
      sessionId: string,
    ): Effect.Effect<Option.Option<ReadonlyArray<SessionLibrarySkill>>, SqlError> =>
      Effect.gen(function* () {
        const rows = yield* sql<{ readonly library_skills: string | null }>`
          SELECT library_skills FROM sessions WHERE id = ${uuidFromString(sessionId)}
        `;
        const column = rows[0]?.library_skills;
        if (column == null) return Option.none();
        return Option.some(yield* decodeSessionLibrarySkills(column).pipe(Effect.orDie));
      }),

    /**
     * Moves an exited session back to `queued`, with the spec its resumed
     * harness starts with, for dispatch to place. This is the only way out of
     * `exited`, and the one exception to the rule in `moved`. `undoResume`
     * below is its inverse.
     *
     * It decides nothing: whether the session may be resumed is the service's
     * check, made in the same transaction just before this write.
     *
     * It leaves `last_activity_at` alone: queuing is not activity, and dispatch
     * stamps it when the resumed process starts (`started`).
     *
     * An exited row holds no token hash (migration 0023), so a token that
     * leaked before the exit stays invalid once the session is back on the
     * queue. Dispatch creates a new token for the resumed process.
     *
     * The sequence offset always moves up to the highest sequence in the
     * stored stream: the controller cannot tell whether the runner's process
     * restarted and began numbering from zero again. Moving it anyway is
     * harmless, because `runner_seq` is only used to drop duplicates and the
     * transcript is read in `position` order.
     */
    resume: (sessionId: string, spec: string): Effect.Effect<void, SqlError> =>
      Effect.flatMap(
        sql<{ readonly task_id: Uint8Array | null }>`
          UPDATE sessions SET
            status = 'queued',
            spec = ${spec},
            open_requests = '[]',
            stream_base = (SELECT COALESCE(MAX(runner_seq), 0) FROM session_stream
                           WHERE session_id = sessions.id AND runner_seq > 0)
          WHERE id = ${uuidFromString(sessionId)}
          RETURNING task_id
        `,
        announceCardChanges,
      ),

    /**
     * Stores why the session exited. When it exited in the middle of a turn,
     * that turn ended at the exit, in `endedTurn`: it also sets the time the
     * session's own agent last ended a turn to the exit time, and how that
     * turn ended to `endedTurn`. It decides nothing: the service writes it in
     * the transaction that moves the session to `exited`, and ends the snooze
     * for that news (`endSnoozeOnNews`).
     */
    setExitReason: (
      sessionId: string,
      reason: SessionEndReason,
      endedTurn: TurnState | null,
    ): Effect.Effect<void, SqlError> =>
      Effect.asVoid(sql`
        UPDATE sessions SET exit_reason = ${reason},
          last_turn_ended_at = CASE WHEN ${endedTurn} IS NULL THEN last_turn_ended_at ELSE exited_at END,
          last_turn_state = COALESCE(${endedTurn}, last_turn_state)
        WHERE id = ${uuidFromString(sessionId)}
      `),

    /**
     * Moves a resumed session that is still `queued` back to `exited`, and
     * returns whether it did. The row keeps the exit time of the exit the
     * resume began from, so the session reads as that exit again, not as a
     * new one. It also undoes what the resume wrote:
     *
     * - the crash-loop guard is disarmed. The service resumes a session only
     *   while the guard does not hold it, and a resume arms it, so before the
     *   resume it was disarmed.
     *
     * The spec and the stream offset the resume wrote stay: the next resume
     * writes both again. A queued row holds no token hash and no open
     * request, so neither needs clearing.
     *
     * A row that never exited is left alone and returns `false`: it is a
     * first start, and there is no exit to go back to. Like `resume`, it
     * decides nothing; the service checks in the same transaction that no
     * input is waiting.
     */
    undoResume: (sessionId: string): Effect.Effect<boolean, SqlError> =>
      Effect.flatMap(
        sql<{ readonly task_id: Uint8Array | null }>`
          UPDATE sessions SET
            status = 'exited',
            crash_guard_armed = 0
          WHERE id = ${uuidFromString(sessionId)} AND status = 'queued'
            AND exited_at IS NOT NULL
          RETURNING task_id
        `,
        (rows) => Effect.as(announceCardChanges(rows), rows.length > 0),
      ),

    /**
     * Marks the session Done, at `at`, by `actor`. Returns whether it changed
     * the row: `false` when the session was already Done, or does not exist.
     * It checks nothing else; the service decides which sessions may be Done.
     */
    markDone: (sessionId: string, actor: string, at: string): Effect.Effect<boolean, SqlError> =>
      Effect.map(
        sql<{ readonly id: Uint8Array }>`
          UPDATE sessions SET done_at = ${at}, done_by = ${actor}
          WHERE id = ${uuidFromString(sessionId)} AND done_at IS NULL
          RETURNING id
        `,
        (rows) => rows.length > 0,
      ),

    /**
     * Moves the point the user has seen the session through forward to
     * `seenThroughAt`. Returns whether it changed the row: `false` when the session
     * was already seen through `seenThroughAt` or later, or does not exist. It never
     * moves the point back, and checks nothing else; the service decides which
     * points a client may name.
     */
    markSeen: (sessionId: string, seenThroughAt: string): Effect.Effect<boolean, SqlError> =>
      Effect.map(
        sql<{ readonly id: Uint8Array }>`
          UPDATE sessions SET seen_through_at = ${seenThroughAt}
          WHERE id = ${uuidFromString(sessionId)}
            AND (seen_through_at IS NULL OR seen_through_at < ${seenThroughAt})
          RETURNING id
        `,
        (rows) => rows.length > 0,
      ),

    /**
     * Moves the point the user has seen the session through back to
     * `seenThroughAt`. It changes nothing when the session was already seen
     * through `seenThroughAt` or earlier, or does not exist: it never moves the
     * point forward.
     */
    rewindSeenThrough: (sessionId: string, seenThroughAt: string): Effect.Effect<void, SqlError> =>
      Effect.asVoid(sql`
        UPDATE sessions SET seen_through_at = ${seenThroughAt}
        WHERE id = ${uuidFromString(sessionId)}
          AND (seen_through_at IS NULL OR seen_through_at > ${seenThroughAt})
      `),

    /**
     * Marks the session archived, at `at`, by `actor`. Returns whether it
     * changed the row: `false` when the session was already archived, or does
     * not exist. It checks nothing else; the service decides which sessions
     * may be archived.
     */
    archive: (sessionId: string, actor: string, at: string): Effect.Effect<boolean, SqlError> =>
      Effect.map(
        sql<{ readonly id: Uint8Array }>`
          UPDATE sessions SET archived_at = ${at}, archived_by = ${actor}
          WHERE id = ${uuidFromString(sessionId)} AND archived_at IS NULL
          RETURNING id
        `,
        (rows) => rows.length > 0,
      ),

    /**
     * Returns every session of kind `thread` or `agent` in these workspaces,
     * archived or not: the sessions a desktop sidebar row holds. One query
     * serves all the workspaces, because a caller archiving many Threads asks
     * about every one of their workspaces at once.
     */
    listThreadsAndAgentSessionsInWorkspaces: (
      workspaceIds: ReadonlyArray<string>,
    ): Effect.Effect<ReadonlyArray<StoredSession>, SqlError> =>
      workspaceIds.length === 0
        ? Effect.succeed([])
        : Effect.map(
            sql<SessionRow>`
              SELECT ${sql.literal(COLUMNS)} FROM sessions
              WHERE workspace_id IN ${sql.in(workspaceIds.map(uuidFromString))}
                AND kind IN ('thread', 'agent')
              ORDER BY created_at, id
            `,
            (rows) => rows.map(toSession),
          ),

    /**
     * Takes the Done mark off the session and stores `at` as the time it was
     * reopened. Returns whether it changed the row: `false` when the session
     * was not Done, or does not exist. A session that was not Done keeps its
     * `reopened_at`, because a client sorts Threads on it.
     */
    reopen: (sessionId: string, at: string): Effect.Effect<boolean, SqlError> =>
      Effect.map(
        sql<{ readonly id: Uint8Array }>`
          UPDATE sessions SET done_at = NULL, done_by = NULL, reopened_at = ${at}
          WHERE id = ${uuidFromString(sessionId)} AND done_at IS NOT NULL
          RETURNING id
        `,
        (rows) => rows.length > 0,
      ),

    /**
     * Stores whether the session's crash-loop guard is armed. It decides
     * nothing: the service decides when the guard is armed and when it is
     * not.
     */
    setCrashGuardArmed: (sessionId: string, armed: boolean): Effect.Effect<void, SqlError> =>
      Effect.asVoid(sql`
        UPDATE sessions SET crash_guard_armed = ${armed ? 1 : 0}
        WHERE id = ${uuidFromString(sessionId)}
      `),

    /**
     * Sets the model and model options the session runs under from now on.
     * `spec` is not changed: it is the spec the runner received at start, and
     * only `resume` above rewrites it, for the next start.
     */
    setModelSelection: (
      sessionId: string,
      modelSelection: ModelSelection,
    ): Effect.Effect<void, SqlError> =>
      Effect.asVoid(sql`
        UPDATE sessions SET model_selection = ${JSON.stringify(modelSelection)}
        WHERE id = ${uuidFromString(sessionId)}
      `),

    /**
     * Replaces the session's title with a generated one, and stores whether
     * the model judged that title too vague (`needs_refinement`). The column
     * is never read back yet: it is the mark that a title was generated.
     */
    setGeneratedTitle: (
      sessionId: string,
      title: string,
      needsRefinement: boolean,
    ): Effect.Effect<void, SqlError> =>
      Effect.asVoid(sql`
        UPDATE sessions SET title = ${title}, needs_refinement = ${needsRefinement ? 1 : 0}
        WHERE id = ${uuidFromString(sessionId)}
      `),

    /**
     * Stores a generated role, only when the session has none, so a role given
     * at spawn is kept. The condition is part of the statement, so no read and
     * write can interleave.
     */
    setGeneratedRole: (sessionId: string, role: string): Effect.Effect<void, SqlError> =>
      Effect.asVoid(sql`
        UPDATE sessions SET role = ${role}
        WHERE id = ${uuidFromString(sessionId)} AND role IS NULL
      `),

    /**
     * Replaces the session's list of MCP Servers with the servers given, in
     * that order. A server that was already in the list keeps the `leftOut` it
     * had, because a start writes that field and an edit does not. A new one
     * gets `null`. It announces nothing: the caller announces the session once
     * it has written everything.
     */
    replaceMcpServers: (
      sessionId: string,
      mcpServerIds: ReadonlyArray<string>,
    ): Effect.Effect<void, SqlError> =>
      Effect.gen(function* () {
        const session = uuidFromString(sessionId);
        const kept = yield* sql<{
          readonly mcp_server_id: Uint8Array;
          readonly left_out: McpServerLeftOutReason | null;
        }>`SELECT mcp_server_id, left_out FROM session_mcp_servers WHERE session_id = ${session}`;
        const leftOutById = new Map(
          kept.map((row) => [uuidToString(row.mcp_server_id), row.left_out]),
        );
        yield* sql`DELETE FROM session_mcp_servers WHERE session_id = ${session}`;
        yield* Effect.forEach(
          mcpServerIds,
          (id, position) =>
            sql`INSERT INTO session_mcp_servers (session_id, position, mcp_server_id, left_out)
                VALUES (${session}, ${position}, ${uuidFromString(id)}, ${leftOutById.get(id) ?? null})`,
          { discard: true },
        );
      }),

    /** Returns the ids of the servers in the session's list, in list order. */
    readMcpServerIds: (sessionId: string): Effect.Effect<ReadonlyArray<string>, SqlError> =>
      Effect.map(
        sql<{ readonly mcp_server_id: Uint8Array }>`SELECT mcp_server_id FROM session_mcp_servers
           WHERE session_id = ${uuidFromString(sessionId)} ORDER BY position`,
        (rows) => rows.map((row) => uuidToString(row.mcp_server_id)),
      ),

    /**
     * Records why each listed server could not be called at the session's
     * last start. `reasonsById` holds the reason of every server that was left
     * out. A server in the session's list that it does not name is recorded as
     * `null`: it could be called. An id that is not in the list is ignored. It
     * writes one statement to clear the list and one for each reason that
     * occurs, however long the list is.
     */
    recordLeftOut: (
      sessionId: string,
      reasonsById: ReadonlyMap<string, McpServerLeftOutReason>,
    ): Effect.Effect<void, SqlError> =>
      Effect.gen(function* () {
        const session = uuidFromString(sessionId);
        const idsByReason = new Map<McpServerLeftOutReason, Array<Uint8Array>>();
        for (const [id, reason] of reasonsById) {
          idsByReason.set(reason, [...(idsByReason.get(reason) ?? []), uuidFromString(id)]);
        }
        yield* sql`UPDATE session_mcp_servers SET left_out = NULL WHERE session_id = ${session}`;
        yield* Effect.forEach(
          idsByReason,
          ([reason, ids]) =>
            sql`UPDATE session_mcp_servers SET left_out = ${reason}
                WHERE session_id = ${session} AND mcp_server_id IN ${sql.in(ids)}`,
          { discard: true },
        );
      }),

    /**
     * Removes the MCP Server from every session's list. The session's other
     * entries keep their order. Returns each session that held the server, with
     * the conversation it answers, so the caller can announce them.
     */
    removeMcpServer: (
      mcpServerId: string,
    ): Effect.Effect<ReadonlyArray<Pick<StoredSession, "id" | "conversationId">>, SqlError> =>
      Effect.gen(function* () {
        const server = uuidFromString(mcpServerId);
        const held = yield* sql<{
          readonly id: Uint8Array;
          readonly conversation_id: Uint8Array | null;
        }>`
          SELECT id, conversation_id FROM sessions
          WHERE id IN (SELECT session_id FROM session_mcp_servers WHERE mcp_server_id = ${server})
          ORDER BY id`;
        yield* sql`DELETE FROM session_mcp_servers WHERE mcp_server_id = ${server}`;
        return held.map((row) => ({
          id: uuidToString(row.id),
          conversationId: row.conversation_id === null ? null : uuidToString(row.conversation_id),
        }));
      }),

    /**
     * Sets the Task the session belongs to, and announces the card of the Task
     * it left and the card of the one it joined. It checks nothing: the caller
     * chose a Task that can be joined.
     */
    setTaskId: (sessionId: string, taskId: string): Effect.Effect<void, SqlError> =>
      Effect.gen(function* () {
        const left = yield* sql<{ readonly task_id: Uint8Array | null }>`
          SELECT task_id FROM sessions WHERE id = ${uuidFromString(sessionId)}
        `;
        yield* sql`
          UPDATE sessions SET task_id = ${uuidFromString(taskId)}
          WHERE id = ${uuidFromString(sessionId)}
        `;
        yield* announceCardChanges([...left, { task_id: uuidFromString(taskId) }]);
      }),

    /**
     * Sets the access mode the session asked for, the one it runs under, and
     * the permission profile its token is bound to. Only a resume calls this,
     * before the session starts again, because a running harness keeps the
     * mode it was started with.
     */
    setAccess: (sessionId: string, access: SessionAccess): Effect.Effect<void, SqlError> =>
      Effect.asVoid(sql`
        UPDATE sessions SET
          requested_access_mode = ${access.requestedAccessMode},
          access_mode = ${access.accessMode},
          permission_profile_id = ${uuidFromString(access.permissionProfileId)}
        WHERE id = ${uuidFromString(sessionId)}
      `),

    /**
     * Points every session of the Task `sourceId` at the Task `targetId`, for
     * a merge. Announces nothing: the merge announces both Tasks.
     */
    moveTaskLinks: (sourceId: string, targetId: string): Effect.Effect<void, SqlError> =>
      Effect.asVoid(sql`
        UPDATE sessions SET task_id = ${uuidFromString(targetId)}
        WHERE task_id = ${uuidFromString(sourceId)}
      `),

    /**
     * Snoozes the sessions at `at` until `until` (`null`: until they have
     * news), replacing any earlier snooze and its `snoozeId`, the one id of
     * this call that ties the sessions together (`endSnoozeOnNews`). It checks
     * nothing; the service decides which sessions may be snoozed.
     */
    snooze: (
      sessionIds: ReadonlyArray<string>,
      at: string,
      until: string | null,
      snoozeId: string,
    ): Effect.Effect<void, SqlError> =>
      Effect.asVoid(sql`
        UPDATE sessions SET snoozed_at = ${at}, snoozed_until = ${until}, snooze_id = ${snoozeId}
        WHERE id IN ${sql.in(sessionIds.map(uuidFromString))}
      `),

    /**
     * Ends the snooze of the sessions: the user's own end of it, in one
     * statement. Returns the sessions it changed, which leaves out a session
     * that was not snoozed or does not exist. Other sessions snoozed with them
     * stay snoozed.
     */
    unsnooze: (
      sessionIds: ReadonlyArray<string>,
    ): Effect.Effect<ReadonlyArray<ChangedSession>, SqlError> =>
      Effect.map(
        sql<{ readonly id: Uint8Array; readonly conversation_id: Uint8Array | null }>`
          UPDATE sessions SET snoozed_at = NULL, snoozed_until = NULL, snooze_id = NULL
          WHERE id IN ${sql.in(sessionIds.map(uuidFromString))} AND snoozed_at IS NOT NULL
          RETURNING id, conversation_id
        `,
        (rows) => rows.map(toChangedSession),
      ),

    /**
     * Ends the snooze of the session and of every session snoozed in the same
     * call, because the session has news (a turn ended, it exited mid-turn, a
     * Request opened). Returns the sessions it ended the snooze of, the session
     * included, or none when none was snoozed.
     */
    endSnoozeOnNews: (sessionId: string): Effect.Effect<ReadonlyArray<ChangedSession>, SqlError> =>
      Effect.map(
        // This runs on every turn end. A session that is not snoozed has a NULL `snooze_id`,
        // which matches no row, so the usual case costs one read by primary key and no write.
        sql<{ readonly id: Uint8Array; readonly conversation_id: Uint8Array | null }>`
          UPDATE sessions SET snoozed_at = NULL, snoozed_until = NULL, snooze_id = NULL
          WHERE snooze_id = (SELECT snooze_id FROM sessions WHERE id = ${uuidFromString(sessionId)})
          RETURNING id, conversation_id
        `,
        (rows) => rows.map(toChangedSession),
      ),

    /**
     * Pins the sessions at `at`, or unpins them when `at` is `null`. Returns
     * the sessions it changed: a session already pinned keeps its time, so it
     * keeps its place in the sidebar. It checks nothing; the service decides
     * which sessions may be pinned.
     */
    setPinnedAt: (
      sessionIds: ReadonlyArray<string>,
      at: string | null,
    ): Effect.Effect<ReadonlyArray<ChangedSession>, SqlError> =>
      Effect.map(
        sql<{ readonly id: Uint8Array; readonly conversation_id: Uint8Array | null }>`
          UPDATE sessions SET pinned_at = ${at}
          WHERE id IN ${sql.in(sessionIds.map(uuidFromString))}
            AND (pinned_at IS NULL) = ${at === null ? 0 : 1}
          RETURNING id, conversation_id
        `,
        (rows) => rows.map(toChangedSession),
      ),

    /** Stores the Requests the session's agents are parked on, oldest first. */
    setOpenRequests: (
      sessionId: string,
      requests: ReadonlyArray<SessionRequest>,
    ): Effect.Effect<void, SqlError> =>
      Effect.asVoid(sql`
        UPDATE sessions SET open_requests = ${JSON.stringify(requests)}
        WHERE id = ${uuidFromString(sessionId)}
      `),

    /** Stores the session's Token Usage and its current process's last snapshot. */
    setUsage: (sessionId: string, usage: StoredUsage): Effect.Effect<void, SqlError> =>
      Effect.asVoid(sql`
        UPDATE sessions SET
          usage = ${usage.usage === undefined ? null : JSON.stringify(usage.usage)},
          usage_process = ${
            usage.usageProcess === undefined ? null : JSON.stringify(usage.usageProcess)
          }
        WHERE id = ${uuidFromString(sessionId)}
      `),

    /**
     * Sets the session's last activity time to `at`. An exited session is left
     * alone: an event that arrives after the exit is recorded in the stream,
     * but it is not activity.
     */
    touched: (sessionId: string, at: string): Effect.Effect<void, SqlError> =>
      Effect.asVoid(
        sql`UPDATE sessions SET last_activity_at = ${at}
            WHERE id = ${uuidFromString(sessionId)} AND status <> 'exited'`,
      ),

    /**
     * Returns up to `limit` sessions of the Task and how many sessions it has.
     * The unfinished sessions come first (`buildUnfinishedClause`), then the
     * finished ones, each group newest first (latest `created_at`, then
     * greatest id).
     *
     * `pinnedId` names a session of the Task that must be among the ones
     * returned. It takes a place that the last session of the order would
     * have had, and is listed where the order puts it. An id that is not a
     * session of the Task pins nothing.
     *
     * One statement: the first step ranks all of the Task's sessions, found
     * on `sessions_task_id`, and keeps `limit` of them. Ranking reads, for
     * each session, only the columns that decide the order (`created_at`,
     * `run_id`, `status`, `done_at`) and the status of its Run, so the work
     * grows with the number of sessions the Task has. Only the kept sessions
     * are then read whole, with all their columns, such as the open Requests.
     * `total` is counted in the same pass, so the count costs no second read.
     */
    listOfTask: (
      taskId: string,
      limit: number,
      pinnedId: string | undefined,
    ): Effect.Effect<
      { readonly sessions: ReadonlyArray<StoredSession>; readonly total: number },
      SqlError
    > =>
      Effect.gen(function* () {
        const rows = yield* sql<SessionRow & { readonly total: number }>`
          SELECT ${sql.literal(COLUMNS)}, picked.total FROM (
            SELECT session_id, total, place FROM (
              SELECT session_id, total,
                     ROW_NUMBER() OVER (ORDER BY finished, created_at DESC, session_id DESC) AS place,
                     ROW_NUMBER() OVER (ORDER BY pinned, finished, created_at DESC, session_id DESC)
                       AS kept
              FROM (
                SELECT s.id AS session_id, s.created_at,
                       COUNT(*) OVER () AS total,
                       CASE WHEN ${sql.literal(buildUnfinishedClause("s"))} THEN 0 ELSE 1 END AS finished,
                       CASE WHEN s.id = ${pinnedId === undefined ? null : uuidFromString(pinnedId)}
                            THEN 0 ELSE 1 END AS pinned
                FROM sessions s
                WHERE s.task_id = ${uuidFromString(taskId)}))
            WHERE kept <= ${limit}) picked
          JOIN sessions ON sessions.id = picked.session_id
          ORDER BY picked.place`;
        return { sessions: rows.map(toSession), total: rows[0]?.total ?? 0 };
      }),

    /**
     * Returns what the Work board reads of the sessions of the Tasks `taskIds`,
     * in two statements whatever the number of Tasks and sessions:
     *
     * - `totals`: for each Task that has a session, how many of its sessions
     *   are Threads and when one of them last ended a turn;
     * - `notable`: the sessions the board looks into, which are the live ones
     *   (`queued`, `starting` or `busy`), the ones with an open Request, the
     *   newest Thread of each Task, and the newest session of each Task of any
     *   kind. Other sessions, such as a long history of finished Threads, are
     *   not returned.
     *
     * `totals` is answered from `sessions_task_turn_ended` alone. It counts
     * Threads as the sessions with no agent, which is how `kind` is defined,
     * because an index cannot cover the generated column `kind`. `notable`
     * reads the Tasks' sessions on `sessions_task_id`. Neither reads a
     * transcript.
     *
     * The ids reach SQLite as one JSON text, so the statements do not grow
     * with the number of Tasks.
     */
    listBoardFacts: (
      taskIds: ReadonlyArray<string>,
    ): Effect.Effect<
      {
        readonly totals: ReadonlyArray<BoardSessionTotals>;
        readonly notable: ReadonlyArray<BoardSession>;
      },
      SqlError
    > =>
      Effect.gen(function* () {
        const hexIds = JSON.stringify(taskIds.map((id) => id.replaceAll("-", "")));
        const totalRows = yield* sql<{
          readonly task_id: Uint8Array;
          readonly thread_count: number;
          readonly last_turn_ended_at: string | null;
        }>`
          SELECT task_id, SUM(agent_id IS NULL) AS thread_count,
                 MAX(last_turn_ended_at) AS last_turn_ended_at
          FROM sessions
          WHERE task_id IN (SELECT unhex(value) FROM json_each(${hexIds}))
          GROUP BY task_id`;
        const notableRows = yield* sql<{
          readonly id: Uint8Array;
          readonly task_id: Uint8Array;
          readonly kind: SessionKind;
          readonly status: SessionStatus;
          readonly created_at: string;
          readonly open_requests: string;
          readonly latest_message: string | null;
        }>`
          SELECT id, task_id, kind, status, created_at, open_requests, latest_message FROM (
            SELECT id, task_id, kind, status, created_at, open_requests, latest_message,
                   ROW_NUMBER() OVER (PARTITION BY task_id, kind
                                      ORDER BY created_at DESC, id DESC) AS recency_of_kind,
                   ROW_NUMBER() OVER (PARTITION BY task_id
                                      ORDER BY created_at DESC, id DESC) AS recency
            FROM sessions
            WHERE task_id IN (SELECT unhex(value) FROM json_each(${hexIds})))
          WHERE recency = 1
             OR (kind = 'thread' AND recency_of_kind = 1)
             OR status IN ${sql.in(WORKING_SESSION_STATUSES)}
             OR open_requests <> '[]'
          ORDER BY task_id, created_at, id`;
        return {
          totals: totalRows.map((row) => ({
            taskId: uuidToString(row.task_id),
            threadCount: row.thread_count,
            lastTurnEndedAt: row.last_turn_ended_at ?? undefined,
          })),
          notable: notableRows.map((row) => ({
            id: uuidToString(row.id),
            taskId: uuidToString(row.task_id),
            kind: row.kind,
            status: row.status,
            createdAt: row.created_at,
            openRequests: JSON.parse(row.open_requests) as ReadonlyArray<SessionRequest>,
            latestMessage: row.latest_message ?? undefined,
          })),
        };
      }),

    /**
     * Counts the working Threads of each of `taskIds`: the sessions of kind
     * `thread` whose status is one of `WORKING_SESSION_STATUSES`, the rule the
     * Work board uses for an agent at work. Returns a map from Task id to the
     * count, which leaves out a Task with none. One statement on
     * `sessions_task_id`; the ids reach SQLite as one JSON text.
     */
    countWorkingThreadsOfTasks: (
      taskIds: ReadonlyArray<string>,
    ): Effect.Effect<ReadonlyMap<string, number>, SqlError> =>
      taskIds.length === 0
        ? Effect.succeed(new Map())
        : Effect.map(
            sql<{ readonly task_id: Uint8Array; readonly working: number }>`
              SELECT task_id, COUNT(*) AS working FROM sessions
              WHERE task_id IN (SELECT unhex(value)
                                FROM json_each(${JSON.stringify(taskIds.map((id) => id.replaceAll("-", "")))}))
                AND kind = 'thread' AND status IN ${sql.in(WORKING_SESSION_STATUSES)}
              GROUP BY task_id`,
            (rows) => new Map(rows.map((row) => [uuidToString(row.task_id), row.working])),
          ),

    /**
     * Stores `line` as the first line of the latest message the session's own
     * agent finished. The caller has cut it (`truncateToFirstLine`). An exited
     * session is left alone, like `turnEnded`. Returns whether the stored line
     * changed, so a message that repeats the first line changes nothing. It
     * announces nothing: the caller announces the session's card.
     */
    latestMessageWritten: (sessionId: string, line: string): Effect.Effect<boolean, SqlError> =>
      Effect.map(
        sql`UPDATE sessions SET latest_message = ${line}
            WHERE id = ${uuidFromString(sessionId)} AND status <> 'exited'
              AND latest_message IS NOT ${line}
            RETURNING id`,
        (rows) => rows.length > 0,
      ),

    /**
     * Sets the time the session's own agent last ended a turn to `at`, and how
     * that turn ended to `state`. An exited session is left alone, like
     * `touched`. This is not the last activity time, which every tool event
     * moves.
     */
    turnEnded: (sessionId: string, at: string, state: TurnState): Effect.Effect<void, SqlError> =>
      Effect.asVoid(
        sql`UPDATE sessions SET last_turn_ended_at = ${at}, last_turn_state = ${state}
            WHERE id = ${uuidFromString(sessionId)} AND status <> 'exited'`,
      ),

    /**
     * Stores the harness-native id a runner reported for one of its sessions.
     * The runner and the account are both in the WHERE clause, because a
     * runner may report only on the sessions placed on it, and only for the
     * account those sessions were opened against.
     */
    bind: (
      sessionId: string,
      runnerId: string,
      providerAccountId: string,
      nativeSessionId: string,
    ): Effect.Effect<void, SqlError> =>
      Effect.asVoid(sql`
        UPDATE sessions SET native_session_id = ${nativeSessionId}
        WHERE id = ${uuidFromString(sessionId)} AND runner_id = ${uuidFromString(runnerId)}
          AND provider_account_id = ${uuidFromString(providerAccountId)}
      `),

    /**
     * Returns the title of each listed session, keyed by session id. An id
     * with no session has no entry. The ids reach SQLite as one JSON text, so
     * the statement is the same for one id and for a thousand.
     */
    listTitles: (
      sessionIds: ReadonlyArray<string>,
    ): Effect.Effect<ReadonlyMap<string, string>, SqlError> =>
      Effect.gen(function* () {
        if (sessionIds.length === 0) return new Map<string, string>();
        const hexIds = JSON.stringify(sessionIds.map((id) => id.replaceAll("-", "")));
        const rows = yield* sql<{ readonly id: Uint8Array; readonly title: string }>`
          SELECT id, title FROM sessions
          WHERE id IN (SELECT unhex(value) FROM json_each(${hexIds}))`;
        return new Map(rows.map((row) => [uuidToString(row.id), row.title] as const));
      }),

    /**
     * Returns up to `limit` of this runner's oldest queued sessions, with what
     * the start frame needs: the exact spec each was queued with, and its
     * account and harness. `after` continues an earlier batch from where it
     * stopped, in queue order, so a caller that skips rows never reads them
     * again.
     */
    oldestQueued: (
      runnerId: string,
      limit: number,
      after?: QueuePosition,
    ): Effect.Effect<ReadonlyArray<QueuedSession>, SqlError> =>
      Effect.map(
        sql<{
          readonly id: Uint8Array;
          readonly created_at: string;
          readonly spec: string;
          readonly checkout_branch: string | null;
          readonly github_connection_id: Uint8Array | null;
          readonly provider_account_id: Uint8Array;
          readonly harness_id: string;
          readonly agent_id: Uint8Array | null;
          readonly conversation_id: Uint8Array | null;
          readonly model_selection: string;
          readonly run_id: Uint8Array | null;
          readonly step_id: string | null;
        }>`
          SELECT s.id, s.created_at, s.spec,
                 -- The branch is used only once: the runner switches the main
                 -- workspace to it before this thread first runs. A resume
                 -- continues where the thread left off, and switching again
                 -- would change the branch under whatever the user has done in
                 -- that checkout since.
                 CASE WHEN s.started_at IS NULL THEN s.checkout_branch END AS checkout_branch,
                 s.github_connection_id, s.provider_account_id, s.harness_id, s.agent_id,
                 s.conversation_id, s.model_selection, s.run_id, s.step_id
          FROM sessions s
          WHERE s.runner_id = ${uuidFromString(runnerId)} AND s.status = 'queued'
            -- A session waits until its workspace is ready. Starting it
            -- earlier would give the harness a directory that does not exist
            -- yet.
            AND ${sql.literal(buildReadyClause("s"))}
            -- Continue after the previous batch's last row, on the same pair
            -- ORDER BY sorts by. The empty values a first batch passes sort
            -- before every real row.
            AND (s.created_at, s.id) > (${after?.createdAt ?? ""}, ${after === undefined ? new Uint8Array(0) : uuidFromString(after.id)})
          ORDER BY s.created_at ASC, s.id ASC
          LIMIT ${limit}
        `,
        (rows) =>
          rows.map((row) => ({
            id: uuidToString(row.id),
            createdAt: row.created_at,
            spec: row.spec,
            checkoutBranch: row.checkout_branch,
            githubConnectionId:
              row.github_connection_id === null ? null : uuidToString(row.github_connection_id),
            providerAccountId: uuidToString(row.provider_account_id),
            harnessId: row.harness_id,
            agentId: row.agent_id === null ? null : uuidToString(row.agent_id),
            conversationId: row.conversation_id === null ? null : uuidToString(row.conversation_id),
            modelSelection: JSON.parse(row.model_selection) as ModelSelection,
            runId: row.run_id === null ? null : uuidToString(row.run_id),
            stepId: row.step_id,
          })),
      ),

    /**
     * Returns the workspace of a `queued` session when that workspace has
     * failed, with the message the runner gave, or `none`.
     */
    readFailedWorkspaceOfQueued: (
      sessionId: string,
    ): Effect.Effect<
      Option.Option<{ readonly workspaceId: string; readonly message: string | null }>,
      SqlError
    > =>
      Effect.map(
        sql<{ readonly workspace_id: Uint8Array; readonly message: string | null }>`
          SELECT w.id AS workspace_id, w.message
          FROM sessions s JOIN workspaces w ON w.id = s.workspace_id
          WHERE s.id = ${uuidFromString(sessionId)} AND s.status = 'queued' AND w.status = 'failed'
        `,
        (rows) =>
          Option.fromNullishOr(rows[0]).pipe(
            Option.map((row) => ({
              workspaceId: uuidToString(row.workspace_id),
              message: row.message,
            })),
          ),
      ),

    /**
     * Ends every `queued` session in a workspace, and returns those rows as
     * they were before. The caller runs it in a transaction.
     */
    endQueuedInWorkspace: (
      workspaceId: string,
      at: string,
    ): Effect.Effect<ReadonlyArray<StoredSession>, SqlError> =>
      endMatching(sql`workspace_id = ${uuidFromString(workspaceId)} AND status = 'queued'`, at),

    /**
     * Ends every session still open on this runner, queued ones included, and
     * returns those rows as they were before. A caller retiring the runner
     * still has to send a stop to each one that was `starting`, `idle` or
     * `busy`. The caller runs it in a transaction.
     */
    endOnRunner: (
      runnerId: string,
      at: string,
    ): Effect.Effect<ReadonlyArray<StoredSession>, SqlError> =>
      endMatching(sql`runner_id = ${uuidFromString(runnerId)}`, at),

    /**
     * Ends every session on this runner that is `starting`, `idle` or `busy`
     * and is not in `held`, the list from the runner's sessions report.
     * Returns those rows as they were before. Only those three statuses are
     * affected, so a session already `exited`, or `queued` and never sent to
     * this runner, is left alone. The caller runs it in a transaction.
     */
    reportedGone: (
      runnerId: string,
      held: ReadonlyArray<string>,
      at: string,
    ): Effect.Effect<ReadonlyArray<StoredSession>, SqlError> =>
      endMatching(
        sql`runner_id = ${uuidFromString(runnerId)}
            AND status IN ('starting', 'idle', 'busy')
            AND ${held.length === 0 ? sql`1 = 1` : sql`id NOT IN ${sql.in(held.map(uuidFromString))}`}`,
        at,
      ),

    /**
     * Ends every running session whose runner is not in `heardFrom`: the
     * runners that are connected, or were seen within the lost-runner grace
     * (`runnerRepository.listHeardFromSince`). Returns those rows as they were
     * before. The caller runs it in a transaction.
     *
     * How long ago the session itself was active does not matter: a Thread
     * may sit idle for days on a runner that is connected.
     */
    endOnLostRunners: (
      heardFrom: ReadonlyArray<string>,
      at: string,
    ): Effect.Effect<ReadonlyArray<StoredSession>, SqlError> =>
      endMatching(
        sql`status IN ('starting', 'idle', 'busy')
            AND ${heardFrom.length === 0 ? sql`1 = 1` : sql`runner_id NOT IN ${sql.in(heardFrom.map(uuidFromString))}`}`,
        at,
      ),

    /**
     * Returns the sessions in `held` (the runner's report) that must not be
     * running: the controller has already marked them `exited`, or they are
     * archived. An archived session is stopped when it is archived, and the
     * frame can be lost before the runner gets it. The caller tells the runner
     * to stop each one. Neither the status nor the lease of a session changes
     * here.
     */
    listToStopAmong: (
      runnerId: string,
      held: ReadonlyArray<string>,
    ): Effect.Effect<ReadonlyArray<string>, SqlError> =>
      held.length === 0
        ? Effect.succeed([])
        : Effect.map(
            sql<{ readonly id: Uint8Array }>`
              SELECT id FROM sessions
              WHERE runner_id = ${uuidFromString(runnerId)} AND (status = 'exited' OR archived_at IS NOT NULL)
                AND id IN ${sql.in(held.map(uuidFromString))}
            `,
            (rows) => rows.map((row) => uuidToString(row.id)),
          ),
  };
});

export const sessionRepository = make;

/** The session repository's methods. */
export type SessionRows = Effect.Success<typeof make>;

/** Returns the error message every caller uses for a session id that matches no row. */
const describeNoSuchSession = (id: string): string =>
  `no session has the id ${id}; check the id, then try again`;

/**
 * Returns a function that reads one session by id from the given repository,
 * with its subagent counts (`read`), for an operation that answers with the
 * session's record. It fails with `NotFound` when there is no such session,
 * with a message that names the id, the same wherever it is used.
 */
export const readSessionOrFail =
  (rows: SessionRows) =>
  (id: string): Effect.Effect<ReadSession, NotFound | SqlError> =>
    Effect.flatMap(
      rows.read(id),
      Option.match({
        onNone: () => Effect.fail(createNotFoundError(describeNoSuchSession(id))),
        onSome: Effect.succeed,
      }),
    );
