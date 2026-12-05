/**
 * Workspace rows, the checkouts inside them, and the leases held on them.
 * Nothing here decides policy: the service decides what may be provisioned,
 * what may be torn down and how long a released lease keeps its workspace.
 *
 * The only other domain's table read here is `runners`, for whether a runner
 * is online. Which sessions and runs use a workspace is known from their
 * leases, which they acquire and release through the service.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type * as Statement from "effect/sql/Statement";
import {
  WorkspaceRemoval,
  WorkspaceProvision,
  type StartingRevision,
  type ChangeTotals,
  type CheckoutReport,
  type WorkspaceDiskUsage,
  type WorkspaceDiskUsageEntry,
  type WorkspaceReport,
} from "@hercule/protocol";
import type {
  CheckoutForm,
  SortDirection,
  WorkspaceKind,
  WorkspaceOwnership,
  WorkspaceRetentionPolicy,
  RepositoryMode,
  WorkspaceStatus,
} from "@hercule/contract";
import { buildOnlineClause } from "../runners";
import {
  announce,
  decodeCursor,
  encodeCursor,
  buildKeyset,
  mintUuid,
  buildPage,
  UUID_PATTERN,
  uuidFromString,
  uuidToString,
  type CursorError,
  type CursorScope,
  type Page,
} from "../db";

export interface StoredWorkspace {
  readonly id: string;
  readonly runnerId: string;
  readonly kind: WorkspaceKind;
  readonly status: WorkspaceStatus;
  readonly ownership: WorkspaceOwnership;
  readonly retentionPolicy: WorkspaceRetentionPolicy;
  readonly path: string | null;
  readonly observedAt: string | null;
  readonly derivedWorkspaceIds: ReadonlyArray<string> | null;
  readonly available: boolean | null;
  readonly warnings: ReadonlyArray<string>;
  /** The Connection that work in the workspace acts through, fixed when it was opened. */
  readonly designatedConnectionId: string | null;
  readonly message: string | null;
  readonly createdAt: string;
  readonly provisionedAt: string | null;
  readonly lastUsedAt: string | null;
  readonly disposedAt: string | null;
  /** The latest successful measurement of the workspace's disk usage, or null when none has succeeded. */
  readonly diskUsage: WorkspaceDiskUsage | null;
  /** Why the newest attempt to measure the workspace failed, or null. */
  readonly diskUsageError: string | null;
}

export interface StoredCheckout {
  readonly id: string;
  readonly workspaceId: string;
  readonly resourceId: string;
  readonly form: CheckoutForm;
  readonly subdirectory: string | null;
  readonly branch: string | null;
  readonly defaultBranch: string | null;
  /** The branch a new branch was asked to start from; `null` means the resource's default. */
  readonly baseBranch: string | null;
  readonly startingRevision: StartingRevision | null;
  readonly baseCommit: string | null;
  readonly headCommit: string | null;
  /** The Change Totals of the runner's latest report, or null when none are known. */
  readonly changeTotals: ChangeTotals | null;
}

/** One checkout to insert with a new workspace. */
export interface NewCheckout {
  readonly resourceId: string;
  readonly form: CheckoutForm;
  readonly subdirectory: string | null;
  readonly branch: string | null;
  readonly baseBranch: string | null;
  readonly startingRevision?: StartingRevision;
}

export interface WorkspacePageRequest {
  readonly limit: number;
  readonly cursor: string | undefined;
  readonly direction: SortDirection;
  readonly runnerId: string | undefined;
  readonly resourceId: string | undefined;
  readonly projectId: string | undefined;
  readonly kind: WorkspaceKind | undefined;
  readonly status: WorkspaceStatus | undefined;
}

/** A session or a run that uses a workspace, and so holds a lease on it. */
export interface WorkspaceHolder {
  readonly kind: "session" | "run";
  readonly id: string;
}

/**
 * How long a released lease keeps its workspace. The holder picks one when it
 * releases the lease, and the workspaces domain owns the length of each:
 *
 * - `none`: not at all. A completed run, or a run cancelled without keeping
 *   its workspace, leaves nothing worth looking at.
 * - `orphan`: the orphan window. No session can be resumed from the work.
 * - `idle`: the idle window. A thread that can still be resumed keeps its
 *   worktree, because the worktree holds its work.
 * - `inspection`: the inspection window. A failed run, or a run cancelled
 *   with its workspace kept, leaves its workspace for the user to look at.
 * - `archived`: the archived window. A Thread the user archived keeps its
 *   workspace only for a short while, because nothing can resume it.
 */
const Retention = Schema.Literals(["none", "orphan", "idle", "inspection", "archived"]);
export type Retention = Schema.Schema.Type<typeof Retention>;

/**
 * The lease that kept a workspace longest, once every lease on it has run
 * out. Its retention is the reason the sweep records for deleting the
 * workspace, and its holder is recorded beside it.
 */
export interface ExpiredLease {
  readonly retention: Retention;
  readonly holder: WorkspaceHolder;
}

/**
 * Builds a SQL expression, over a row of `sessions` under the given alias,
 * that is true when the session's workspace is ready for it. A session with no
 * workspace is always ready; a session whose workspace is still provisioning,
 * or is gone, is not.
 *
 * It is exported because the sessions domain needs it twice: a queued session
 * waits for it before it is dispatched, and an exited session cannot be
 * resumed without it. Separate copies of the condition could drift apart.
 */
export const buildReadyClause = (alias: string): string =>
  `(${alias}.workspace_id IS NULL OR EXISTS (SELECT 1 FROM workspaces ` +
  `WHERE workspaces.id = ${alias}.workspace_id AND workspaces.status = 'ready'))`;

/** The statuses a workspace can still leave. Every other status is final. */
const LIVE_STATUSES = "('provisioning', 'ready', 'failed', 'disposing')";

/** An archived session with a native session id, as its workspace's removal needs it. */
export interface StoredArchivedSession {
  readonly harnessId: string;
  readonly nativeSessionId: string;
  readonly providerAccountId: string;
}

/**
 * A condition on a lease's `workspace_id`, true when a released lease on that
 * workspace means nothing and is deleted rather than kept:
 *
 * - on a primary, because the sweep never deletes a primary;
 * - on a workspace that is gone, because there is nothing left to keep.
 *
 * Only an active lease matters on such a workspace: the credential rule
 * reads it, and `Workspace.sessionIds` lists it. Deleting the rest keeps the
 * table from growing with every session and run that ever ended.
 */
const NO_RETENTION_CLAUSE =
  "workspace_id IN (SELECT id FROM workspaces " +
  "WHERE kind = 'primary' OR status IN ('deleted', 'lost'))";

/**
 * Keeps an established main workspace selected during preparation and removal.
 * A failed managed attempt that never became ready may retain files, but does
 * not prevent a fresh attempt with its own path.
 */
const PRIMARY_STANDING = "('provisioning', 'ready', 'disposing')";

export interface RepositorySelection {
  readonly mode: RepositoryMode;
  readonly path: string | null;
  readonly remoteName: string | null;
  readonly primaryWorkspaceId: string | null;
}

interface WorkspaceRow {
  readonly id: Uint8Array;
  readonly runner_id: Uint8Array;
  readonly kind: string;
  readonly status: string;
  readonly ownership: WorkspaceOwnership;
  readonly path: string | null;
  readonly observed_at: string | null;
  readonly derived_workspace_ids: string | null;
  readonly available: number | null;
  readonly warnings: string;
  readonly designated_connection_id: Uint8Array | null;
  readonly message: string | null;
  readonly created_at: string;
  readonly provisioned_at: string | null;
  readonly last_used_at: string | null;
  readonly disposed_at: string | null;
  readonly retention_policy: WorkspaceRetentionPolicy;
  readonly size_bytes: number | null;
  readonly frees_bytes: number | null;
  readonly disk_usage_measured_at: string | null;
  readonly disk_usage_error: string | null;
}

interface CheckoutRow {
  readonly id: Uint8Array;
  readonly workspace_id: Uint8Array;
  readonly resource_id: Uint8Array;
  readonly form: string;
  readonly subdirectory: string | null;
  readonly branch: string | null;
  readonly default_branch: string | null;
  readonly base_branch: string | null;
  readonly starting_revision: string | null;
  readonly base_commit: string | null;
  readonly head_commit: string | null;
  readonly changed_files: number | null;
  readonly changed_additions: number | null;
  readonly changed_deletions: number | null;
  readonly changed_unpushed: number | null;
}

const COLUMNS =
  "id, runner_id, kind, status, designated_connection_id, message, created_at, " +
  "provisioned_at, last_used_at, disposed_at, ownership, path, observed_at, warnings, available, retention_policy, derived_workspace_ids, " +
  "size_bytes, frees_bytes, disk_usage_measured_at, disk_usage_error";

/** The same columns, for the one query that joins the checkouts table. */
const WORKSPACE_COLUMNS = COLUMNS.split(", ")
  .map((column) => `w.${column}`)
  .join(", ");

const CHECKOUT_COLUMNS =
  "id, workspace_id, resource_id, form, subdirectory, branch, default_branch, base_branch, starting_revision, base_commit, head_commit, " +
  "changed_files, changed_additions, changed_deletions, changed_unpushed";

const toWorkspace = (row: WorkspaceRow): StoredWorkspace => ({
  id: uuidToString(row.id),
  runnerId: uuidToString(row.runner_id),
  kind: row.kind as WorkspaceKind,
  status: row.status as WorkspaceStatus,
  ownership: row.ownership,
  retentionPolicy: row.retention_policy,
  path: row.path,
  observedAt: row.observed_at,
  derivedWorkspaceIds:
    row.derived_workspace_ids === null
      ? null
      : (JSON.parse(row.derived_workspace_ids) as ReadonlyArray<string>),
  available: row.available === null ? null : row.available === 1,
  warnings: JSON.parse(row.warnings) as ReadonlyArray<string>,
  designatedConnectionId:
    row.designated_connection_id === null ? null : uuidToString(row.designated_connection_id),
  message: row.message,
  createdAt: row.created_at,
  provisionedAt: row.provisioned_at,
  lastUsedAt: row.last_used_at,
  disposedAt: row.disposed_at,
  diskUsage:
    row.size_bytes === null || row.frees_bytes === null || row.disk_usage_measured_at === null
      ? null
      : {
          sizeBytes: row.size_bytes,
          freesBytes: row.frees_bytes,
          measuredAt: row.disk_usage_measured_at,
        },
  diskUsageError: row.disk_usage_error,
});

/**
 * Returns whether a reported checkout's branch is on its remote, as 1 or 0:
 * what the runner says, or, from a runner older than
 * `BRANCH_LIST_CAPABILITY`, whether the branch is among the remote branches
 * it listed. Null when the report says neither.
 */
const decideBranchOnRemote = (checkout: CheckoutReport): 0 | 1 | null => {
  const onRemote =
    checkout.branchOnRemote ??
    (checkout.remoteBranches === undefined
      ? undefined
      : checkout.branch !== null && checkout.remoteBranches.includes(checkout.branch));
  return onRemote === undefined ? null : onRemote ? 1 : 0;
};

/**
 * Builds the new value of `branch_on_remote` for a reported checkout: what
 * the report says, else the stored flag while the branch is unchanged. A
 * report that moves the checkout to another branch and says nothing about
 * the remote leaves it at 0, because the stored flag was about the old
 * branch.
 */
const buildBranchOnRemoteUpdate = (
  sql: SqlClient.SqlClient,
  checkout: CheckoutReport,
): Statement.Fragment => sql`
  CASE WHEN ${decideBranchOnRemote(checkout)} IS NOT NULL THEN ${decideBranchOnRemote(checkout)}
       WHEN branch IS ${checkout.branch} THEN branch_on_remote
       ELSE 0 END`;

const toCheckout = (row: CheckoutRow): StoredCheckout => ({
  id: uuidToString(row.id),
  workspaceId: uuidToString(row.workspace_id),
  resourceId: uuidToString(row.resource_id),
  form: row.form as CheckoutForm,
  subdirectory: row.subdirectory,
  branch: row.branch,
  defaultBranch: row.default_branch,
  baseBranch: row.base_branch,
  startingRevision:
    row.starting_revision === null ? null : (JSON.parse(row.starting_revision) as StartingRevision),
  baseCommit: row.base_commit,
  headCommit: row.head_commit,
  // The four columns are written together, so `changed_files` alone says
  // whether totals are known.
  changeTotals:
    row.changed_files === null
      ? null
      : {
          files: row.changed_files,
          additions: row.changed_additions ?? 0,
          deletions: row.changed_deletions ?? 0,
          unpushed: row.changed_unpushed,
        },
});

const buildCursorScope = (direction: SortDirection): CursorScope => ({
  op: "workspace.query",
  sort: [{ field: "createdAt", direction }],
});

const RemovalAudit = Schema.Struct({
  actor: Schema.String,
  reason: Schema.optionalKey(Retention),
  holder: Schema.optionalKey(Schema.String),
  refusalMessage: Schema.optionalKey(Schema.String),
  /** Warnings known when the removal was reserved, stored on the workspace once it is deleted. */
  warnings: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type RemovalAudit = Schema.Schema.Type<typeof RemovalAudit>;
const decodeRemovalAudit = Schema.decodeUnknownEffect(Schema.fromJsonString(RemovalAudit));
const decodeWorkspaceRemoval = Schema.decodeUnknownEffect(Schema.fromJsonString(WorkspaceRemoval));
const decodeWorkspaceProvision = Schema.decodeUnknownEffect(
  Schema.fromJsonString(WorkspaceProvision),
);
export interface StoredRemoval {
  readonly frame: WorkspaceRemoval;
  readonly previousStatus: "provisioning" | "ready" | "failed";
  readonly audit: RemovalAudit;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const one = (id: string): Effect.Effect<Option.Option<StoredWorkspace>, SqlError> =>
    Effect.map(
      sql<WorkspaceRow>`SELECT ${sql.literal(COLUMNS)} FROM workspaces
                        WHERE id = ${uuidFromString(id)}`,
      (rows) => Option.map(Option.fromNullishOr(rows[0]), toWorkspace),
    );

  const listCheckouts = (
    ids: ReadonlyArray<string>,
  ): Effect.Effect<ReadonlyMap<string, ReadonlyArray<StoredCheckout>>, SqlError> =>
    ids.length === 0
      ? Effect.succeed(new Map())
      : Effect.map(
          sql<CheckoutRow>`
            SELECT ${sql.literal(CHECKOUT_COLUMNS)} FROM checkouts
            WHERE workspace_id IN ${sql.in(ids.map(uuidFromString))}
            ORDER BY position
          `,
          (rows) => {
            const found = new Map<string, Array<StoredCheckout>>();
            for (const row of rows) {
              const checkout = toCheckout(row);
              const list = found.get(checkout.workspaceId) ?? [];
              list.push(checkout);
              found.set(checkout.workspaceId, list);
            }
            return found;
          },
        );

  const announceChange = (id: string, kind: "created" | "updated" | "deleted" = "updated") =>
    announce({ _tag: "record", topic: "workspace", id, kind });

  /** Records missing immutable creation facts without replacing newer live observations. */
  const recordCreationFacts = (
    id: string,
    checkouts: ReadonlyArray<CheckoutReport>,
  ): Effect.Effect<void, SqlError> =>
    Effect.gen(function* () {
      let changed = false;
      for (const checkout of checkouts) {
        const revision =
          checkout.startingRevision == null ? null : JSON.stringify(checkout.startingRevision);
        const rows = yield* sql<{ readonly id: Uint8Array }>`
          UPDATE checkouts SET base_commit = COALESCE(base_commit, ${checkout.baseCommit ?? null}),
            starting_revision = COALESCE(starting_revision, ${revision})
          WHERE id = ${uuidFromString(checkout.checkoutId)} AND workspace_id = ${uuidFromString(id)}
            AND ((base_commit IS NULL AND ${checkout.baseCommit ?? null} IS NOT NULL)
              OR (starting_revision IS NULL AND ${revision} IS NOT NULL))
          RETURNING id
        `;
        changed ||= rows.length > 0;
      }
      if (changed) yield* announceChange(id);
    });

  /**
   * Returns true when a reported checkout of the workspace is on a branch other
   * than the one stored. A report that cannot read a branch (null) is not a
   * change. Read it before the report is written.
   */
  const reportsOtherBranch = (
    id: string,
    checkouts: ReadonlyArray<CheckoutReport>,
  ): Effect.Effect<boolean, SqlError> =>
    Effect.gen(function* () {
      if (checkouts.length === 0) return false;
      const rows = yield* sql<{ readonly id: Uint8Array; readonly branch: string | null }>`
        SELECT id, branch FROM checkouts WHERE workspace_id = ${uuidFromString(id)}`;
      const stored = new Map(rows.map((row) => [uuidToString(row.id), row.branch]));
      return checkouts.some(
        (checkout) =>
          checkout.branch !== null &&
          stored.has(checkout.checkoutId) &&
          stored.get(checkout.checkoutId) !== checkout.branch,
      );
    });

  return {
    one,
    listCheckouts,
    recordCreationFacts,
    reportsOtherBranch,

    /** Returns the frozen removal instruction and its initiating actor, including retained refusals. */
    readRemoval: (id: string): Effect.Effect<Option.Option<StoredRemoval>, SqlError> =>
      Effect.gen(function* () {
        const rows = yield* sql<{
          readonly removal_instruction: string | null;
          readonly disposal_previous_status: StoredRemoval["previousStatus"];
          readonly disposal_audit: string;
        }>`
          SELECT removal_instruction, disposal_previous_status, disposal_audit FROM workspaces WHERE id = ${uuidFromString(id)}`;
        const row = rows[0];
        if (row?.removal_instruction == null) return Option.none();
        const frame = yield* decodeWorkspaceRemoval(row.removal_instruction).pipe(Effect.orDie);
        const audit = yield* decodeRemovalAudit(row.disposal_audit).pipe(Effect.orDie);
        return Option.some({ frame, audit, previousStatus: row.disposal_previous_status });
      }),

    /** Reserves a removal before runner I/O, keeping the status from before the first reservation. */
    reserveRemoval: (
      id: string,
      frame: WorkspaceRemoval,
      audit: RemovalAudit,
    ): Effect.Effect<void, SqlError> =>
      Effect.gen(function* () {
        yield* sql`UPDATE workspaces SET
          disposal_previous_status = CASE WHEN status = 'disposing' THEN disposal_previous_status ELSE status END,
          removal_instruction = ${JSON.stringify(frame)}, disposal_audit = ${JSON.stringify(audit)}, status = 'disposing'
          WHERE id = ${uuidFromString(id)} AND status IN ${sql.literal(LIVE_STATUSES)}`;
        yield* announceChange(id);
      }),

    /** Records preparation's terminal outcome without clearing a pending removal. */
    recordPreparationDuringRemoval: (
      id: string,
      status: "ready" | "failed",
      at: string,
    ): Effect.Effect<void, SqlError> =>
      Effect.asVoid(
        sql`UPDATE workspaces SET disposal_previous_status = ${status},
        provisioned_at = CASE WHEN ${status} = 'ready' THEN COALESCE(provisioned_at, ${at}) ELSE provisioned_at END
        WHERE id = ${uuidFromString(id)} AND status = 'disposing' AND disposal_previous_status = 'provisioning'`,
      ).pipe(Effect.andThen(announceChange(id))),

    /** Returns pending instructions exactly as persisted for this runner. */
    listOwedDisposals: (
      runnerId: string,
    ): Effect.Effect<ReadonlyArray<WorkspaceRemoval>, SqlError> =>
      Effect.gen(function* () {
        const rows = yield* sql<{
          readonly removal_instruction: string;
        }>`SELECT removal_instruction FROM workspaces
          WHERE runner_id = ${uuidFromString(runnerId)} AND status = 'disposing' ORDER BY created_at`;
        return yield* Effect.forEach(rows, (row) =>
          decodeWorkspaceRemoval(row.removal_instruction).pipe(Effect.orDie),
        );
      }),

    /**
     * Adds a warning to the pending removal of a workspace, once, so it is
     * stored on the workspace when the removal is confirmed. Does nothing when
     * the workspace is not being removed.
     */
    addRemovalWarning: (id: string, warning: string): Effect.Effect<void, SqlError> =>
      Effect.asVoid(
        sql`UPDATE workspaces SET disposal_audit = json_set(disposal_audit, '$.warnings',
              json(json_insert(COALESCE(json_extract(disposal_audit, '$.warnings'), '[]'), '$[#]', ${warning})))
            WHERE id = ${uuidFromString(id)} AND status = 'disposing'
              AND NOT EXISTS (SELECT 1 FROM json_each(COALESCE(json_extract(disposal_audit, '$.warnings'), '[]'))
                              WHERE value = ${warning})`,
      ),

    /** Restores the recorded status after refusal while keeping the intent as a retained cleanup reason. */
    refuseRemoval: (
      id: string,
      status: "provisioning" | "ready" | "failed",
      message: string | null,
    ): Effect.Effect<void, SqlError> =>
      Effect.gen(function* () {
        yield* sql`UPDATE workspaces SET status = ${status}, message = ${message},
          disposal_audit = json_set(disposal_audit, '$.refusalMessage', ${message})
          WHERE id = ${uuidFromString(id)} AND status = 'disposing'`;
        yield* announceChange(id);
      }),

    /**
     * Returns the ids, among these workspaces, of the archived ones: those
     * with at least one Thread, every Thread of which is archived. This is the
     * only definition of an archived workspace. It reads the sessions, never a
     * lease's retention, and counts main workspaces too. A Thread is a session
     * with no Agent behind it; `agent_id` is tested rather than `kind` so the
     * query uses the `sessions_workspace` index instead of scanning every Thread.
     */
    listArchivedWorkspaces: (
      workspaceIds: ReadonlyArray<string>,
    ): Effect.Effect<ReadonlyArray<string>, SqlError> =>
      workspaceIds.length === 0
        ? Effect.succeed([])
        : Effect.map(
            sql<{ readonly workspace_id: Uint8Array }>`
              SELECT workspace_id FROM sessions
              WHERE workspace_id IN ${sql.in(workspaceIds.map(uuidFromString))} AND agent_id IS NULL
              GROUP BY workspace_id HAVING COUNT(archived_at) = COUNT(*)`,
            (rows) => rows.map((row) => uuidToString(row.workspace_id)),
          ),

    /** Returns whether a run holds or held a lease on the workspace and no Thread works in it. */
    isRunWorkspace: (workspaceId: string): Effect.Effect<boolean, SqlError> =>
      Effect.map(
        sql<{ readonly run: number }>`
          SELECT EXISTS (SELECT 1 FROM workspace_leases WHERE workspace_id = ${uuidFromString(workspaceId)} AND holder_kind = 'run')
            AND NOT EXISTS (SELECT 1 FROM sessions WHERE workspace_id = ${uuidFromString(workspaceId)} AND agent_id IS NULL) AS run`,
        (rows) => rows[0]?.run === 1,
      ),

    /**
     * Returns up to `limit` archived sessions of the workspace that have a
     * native session id, oldest first, and how many such sessions the
     * workspace has in all.
     */
    listArchivedSessions: (
      workspaceId: string,
      limit: number,
    ): Effect.Effect<
      { readonly sessions: ReadonlyArray<StoredArchivedSession>; readonly total: number },
      SqlError
    > =>
      Effect.map(
        sql<{
          readonly harness_id: string;
          readonly native_session_id: string;
          readonly provider_account_id: Uint8Array;
          readonly total: number;
        }>`
          SELECT harness_id, native_session_id, provider_account_id, COUNT(*) OVER () AS total
          FROM sessions
          WHERE workspace_id = ${uuidFromString(workspaceId)} AND archived_at IS NOT NULL
            AND native_session_id IS NOT NULL
          ORDER BY created_at, id LIMIT ${limit}`,
        (rows) => ({
          total: rows[0]?.total ?? 0,
          sessions: rows.map((row) => ({
            harnessId: row.harness_id,
            nativeSessionId: row.native_session_id,
            providerAccountId: uuidToString(row.provider_account_id),
          })),
        }),
      ),

    /**
     * Gives an archived workspace back to automatic cleanup. Does nothing to a
     * primary, which the sweep never deletes.
     *
     * - Sets the retention policy to `automatic`.
     * - Releases again, with `archived`, every released lease whose holder is
     *   an archived session. Each lease keeps its own release time, and its
     *   kept-until time is that time plus `windowMs`. An active lease is never
     *   touched.
     */
    returnToAutomaticCleanup: (
      workspaceId: string,
      windowMs: number,
    ): Effect.Effect<void, SqlError> =>
      Effect.gen(function* () {
        const policy = yield* sql`
          UPDATE workspaces SET retention_policy = 'automatic'
          WHERE id = ${uuidFromString(workspaceId)} AND kind <> 'primary' AND retention_policy <> 'automatic'
          RETURNING id`;
        const leases = yield* sql`
          UPDATE workspace_leases
          SET retention = 'archived',
              kept_until = strftime('%Y-%m-%dT%H:%M:%fZ', released_at, ${`+${String(windowMs / 1000)} seconds`})
          WHERE workspace_id = ${uuidFromString(workspaceId)} AND released_at IS NOT NULL
            AND NOT (${sql.literal(NO_RETENTION_CLAUSE)})
            AND holder_kind = 'session'
            AND EXISTS (SELECT 1 FROM sessions s WHERE s.id = workspace_leases.holder_id AND s.archived_at IS NOT NULL)
          RETURNING workspace_id`;
        if (policy.length > 0 || leases.length > 0) yield* announceChange(workspaceId);
      }),

    /** Makes a workspace manual only when the actual stored session is a Thread. */
    retainForThread: (sessionId: string, workspaceId: string): Effect.Effect<void, SqlError> =>
      Effect.gen(function* () {
        const moved = yield* sql<{
          readonly id: Uint8Array;
        }>`UPDATE workspaces SET retention_policy = 'manual'
          WHERE id = ${uuidFromString(workspaceId)} AND retention_policy <> 'manual'
            AND EXISTS (SELECT 1 FROM sessions WHERE id = ${uuidFromString(sessionId)} AND agent_id IS NULL)
          RETURNING id`;
        if (moved.length > 0) yield* announceChange(workspaceId);
      }),

    /** Returns the fixed repository choice for this Resource on this runner. */
    readRepositorySelection: (
      resourceId: string,
      runnerId: string,
    ): Effect.Effect<Option.Option<RepositorySelection>, SqlError> =>
      Effect.map(
        sql<{
          readonly mode: RepositoryMode;
          readonly path: string | null;
          readonly remote_name: string | null;
          readonly primary_workspace_id: Uint8Array | null;
        }>`
        SELECT mode, path, remote_name, primary_workspace_id FROM workspace_repositories
        WHERE resource_id = ${uuidFromString(resourceId)} AND runner_id = ${uuidFromString(runnerId)}
      `,
        (rows) =>
          Option.map(Option.fromNullishOr(rows[0]), (row) => ({
            mode: row.mode,
            path: row.path,
            remoteName: row.remote_name,
            primaryWorkspaceId:
              row.primary_workspace_id === null ? null : uuidToString(row.primary_workspace_id),
          })),
      ),

    /** Reserves a repository choice without replacing one already established. */
    reserveRepositorySelection: (
      resourceId: string,
      runnerId: string,
      selection: {
        readonly mode: RepositoryMode;
        readonly path?: string;
        readonly remoteName?: string;
      },
    ): Effect.Effect<void, SqlError> =>
      Effect.asVoid(sql`
        INSERT INTO workspace_repositories (resource_id, runner_id, mode, path, remote_name)
        VALUES (${uuidFromString(resourceId)}, ${uuidFromString(runnerId)}, ${selection.mode}, ${selection.path ?? null}, ${selection.remoteName ?? null})
        ON CONFLICT (resource_id, runner_id) DO NOTHING
      `),

    /** Associates the selected repository with its main workspace. */
    setRepositoryPrimary: (
      resourceId: string,
      runnerId: string,
      workspaceId: string,
    ): Effect.Effect<void, SqlError> =>
      Effect.asVoid(sql`UPDATE workspace_repositories SET primary_workspace_id = ${uuidFromString(workspaceId)}
        WHERE resource_id = ${uuidFromString(resourceId)} AND runner_id = ${uuidFromString(runnerId)}`),

    /** Retries validation of the same attachment without creating another workspace. */
    retryAttachment: (id: string): Effect.Effect<boolean, SqlError> =>
      Effect.map(
        sql<{
          readonly id: Uint8Array;
        }>`UPDATE workspaces SET status = 'provisioning', message = NULL
        WHERE id = ${uuidFromString(id)} AND ownership = 'adopted' AND status = 'failed'
        RETURNING id`,
        (rows) => rows.length > 0,
      ).pipe(Effect.tap((changed) => (changed ? announceChange(id) : Effect.void))),

    /** Records the validated root and normalizes that same path in the replay instruction. */
    recordAttachmentPath: (id: string, path: string): Effect.Effect<void, SqlError> =>
      Effect.asVoid(
        sql`UPDATE workspaces SET path = ${path},
        preparation_instruction = json_set(preparation_instruction, '$.attachment.path', ${path})
        WHERE id = ${uuidFromString(id)} AND ownership = 'adopted' AND status = 'ready'`,
      ).pipe(Effect.andThen(announceChange(id))),

    /** Records the first creation instruction and returns the instruction that won the write. */
    freezePreparationInstruction: (
      id: string,
      frame: WorkspaceProvision,
    ): Effect.Effect<WorkspaceProvision, SqlError> =>
      Effect.gen(function* () {
        const rows = yield* sql<{ readonly preparation_instruction: string }>`
          UPDATE workspaces SET preparation_instruction = COALESCE(preparation_instruction, ${JSON.stringify(frame)})
          WHERE id = ${uuidFromString(id)} RETURNING preparation_instruction
        `;
        return yield* decodeWorkspaceProvision(rows[0]?.preparation_instruction).pipe(Effect.orDie);
      }),

    /** Returns the frozen creation instruction, or none for a legacy workspace. */
    readPreparationInstruction: (
      id: string,
    ): Effect.Effect<Option.Option<WorkspaceProvision>, SqlError> =>
      Effect.gen(function* () {
        const rows = yield* sql<{ readonly preparation_instruction: string | null }>`
          SELECT preparation_instruction FROM workspaces WHERE id = ${uuidFromString(id)}
        `;
        const frame = rows[0]?.preparation_instruction;
        if (frame === undefined || frame === null) return Option.none();
        return Option.some(yield* decodeWorkspaceProvision(frame).pipe(Effect.orDie));
      }),

    insert: (workspace: {
      readonly runnerId: string;
      readonly kind: WorkspaceKind;
      readonly ownership?: WorkspaceOwnership;
      readonly path?: string;
      readonly designatedConnectionId: string | null;
      readonly at: string;
    }): Effect.Effect<StoredWorkspace, SqlError> =>
      Effect.gen(function* () {
        const id = mintUuid();
        yield* sql`
          INSERT INTO workspaces (id, runner_id, kind, status, designated_connection_id,
                                  created_at, last_used_at, ownership, path)
          VALUES (${id}, ${uuidFromString(workspace.runnerId)}, ${workspace.kind},
                  'provisioning',
                  ${
                    workspace.designatedConnectionId === null
                      ? null
                      : uuidFromString(workspace.designatedConnectionId)
                  },
                  ${workspace.at}, ${workspace.at}, ${workspace.ownership ?? "managed"}, ${workspace.path ?? null})
        `;
        yield* announceChange(uuidToString(id), "created");
        return {
          id: uuidToString(id),
          runnerId: workspace.runnerId,
          kind: workspace.kind,
          status: "provisioning",
          ownership: workspace.ownership ?? "managed",
          retentionPolicy: "automatic",
          path: workspace.path ?? null,
          observedAt: null,
          derivedWorkspaceIds: null,
          available: null,
          warnings: [],
          designatedConnectionId: workspace.designatedConnectionId,
          message: null,
          createdAt: workspace.at,
          provisionedAt: null,
          lastUsedAt: workspace.at,
          disposedAt: null,
          diskUsage: null,
          diskUsageError: null,
        };
      }),

    /** Writes the checkouts of a new workspace, in the order they were asked for. */
    insertCheckouts: (
      workspaceId: string,
      checkouts: ReadonlyArray<NewCheckout>,
      at: string,
    ): Effect.Effect<ReadonlyArray<StoredCheckout>, SqlError> =>
      Effect.forEach(checkouts, (checkout, position) =>
        Effect.gen(function* () {
          const id = mintUuid();
          yield* sql`
            INSERT INTO checkouts (id, workspace_id, resource_id, form, subdirectory, branch,
                                   base_branch, default_branch, position, created_at, starting_revision)
            VALUES (${id}, ${uuidFromString(workspaceId)}, ${uuidFromString(checkout.resourceId)},
                    ${checkout.form}, ${checkout.subdirectory}, ${checkout.branch},
                    ${checkout.baseBranch}, NULL, ${position}, ${at}, ${checkout.startingRevision === undefined ? null : JSON.stringify(checkout.startingRevision)})
          `;
          yield* announceChange(workspaceId);
          return {
            id: uuidToString(id),
            workspaceId,
            resourceId: checkout.resourceId,
            form: checkout.form,
            subdirectory: checkout.subdirectory,
            branch: checkout.branch,
            defaultBranch: null,
            baseBranch: checkout.baseBranch,
            startingRevision: checkout.startingRevision ?? null,
            baseCommit: null,
            headCommit: null,
            changeTotals: null,
          } satisfies StoredCheckout;
        }),
      ),

    /**
     * Returns the main workspace that still reserves this resource on this
     * runner, or `none`. Established and attached sources remain reserved when
     * unavailable; failed managed preparation permits a fresh attempt.
     */
    primaryOn: (
      resourceId: string,
      runnerId: string,
    ): Effect.Effect<Option.Option<StoredWorkspace>, SqlError> =>
      Effect.map(
        sql<WorkspaceRow>`
          SELECT ${sql.literal(WORKSPACE_COLUMNS)}
          FROM workspaces w JOIN checkouts c ON c.workspace_id = w.id
          WHERE w.runner_id = ${uuidFromString(runnerId)} AND w.kind = 'primary'
            AND c.resource_id = ${uuidFromString(resourceId)}
            AND (w.status IN ${sql.literal(PRIMARY_STANDING)} OR (w.status = 'failed' AND (w.ownership = 'adopted' OR w.provisioned_at IS NOT NULL)))
          LIMIT 1
        `,
        (rows) => Option.map(Option.fromNullishOr(rows[0]), toWorkspace),
      ),

    /** Returns the ids of the runners that hold a ready primary of this resource. */
    listRunnersWithReadyPrimary: (
      resourceId: string,
    ): Effect.Effect<ReadonlySet<string>, SqlError> =>
      Effect.map(
        sql<{ readonly runner_id: Uint8Array }>`
          SELECT w.runner_id
          FROM workspaces w JOIN checkouts c ON c.workspace_id = w.id
          WHERE w.kind = 'primary' AND w.status = 'ready'
            AND c.resource_id = ${uuidFromString(resourceId)}
        `,
        (rows) => new Set(rows.map((row) => uuidToString(row.runner_id))),
      ),

    /** Returns every workspace this runner was asked to provision and has not yet reported on. */
    provisioningOn: (runnerId: string): Effect.Effect<ReadonlyArray<StoredWorkspace>, SqlError> =>
      Effect.map(
        sql<WorkspaceRow>`
          SELECT ${sql.literal(COLUMNS)} FROM workspaces
          WHERE runner_id = ${uuidFromString(runnerId)} AND status = 'provisioning'
          ORDER BY created_at
        `,
        (rows) => rows.map(toWorkspace),
      ),

    /**
     * Records successful preparation once and returns whether preparation settled.
     * A newer observation of missing files keeps the effective status failed.
     * Timestamped facts are written separately through recordObservation; legacy
     * reports may update the branch facts only before the first timestamped observation.
     */
    markReady: (
      id: string,
      checkouts: ReadonlyArray<CheckoutReport>,
      at: string,
    ): Effect.Effect<boolean, SqlError> =>
      Effect.gen(function* () {
        // `last_used_at` is left alone: it tracks work done in the workspace,
        // which is a session starting or ending, not the runner reporting.
        const moved = yield* sql<{ readonly id: Uint8Array }>`
          UPDATE workspaces SET status = CASE WHEN available = 0 THEN 'failed' ELSE 'ready' END,
            provisioned_at = COALESCE(provisioned_at, ${at}),
            message = CASE WHEN available = 0 THEN message ELSE NULL END
          WHERE id = ${uuidFromString(id)} AND status = 'provisioning'
          RETURNING id
        `;
        yield* Effect.forEach(
          checkouts,
          (checkout) =>
            sql`
              UPDATE checkouts SET branch = ${checkout.branch},
                                   default_branch = ${checkout.defaultBranch},
                                   branch_on_remote = ${buildBranchOnRemoteUpdate(sql, checkout)}
              WHERE id = ${uuidFromString(checkout.checkoutId)}
                AND workspace_id = ${uuidFromString(id)}
                AND EXISTS (SELECT 1 FROM workspaces w
                            WHERE w.id = ${uuidFromString(id)} AND w.status = 'ready' AND w.observed_at IS NULL)
            `,
          { discard: true },
        );
        if (moved.length > 0 || checkouts.length > 0) yield* announceChange(id);
        return moved.length > 0;
      }),

    /** Records preparation warnings without claiming a new filesystem observation. */
    recordWarnings: (id: string, warnings: ReadonlyArray<string>): Effect.Effect<void, SqlError> =>
      Effect.asVoid(
        sql`UPDATE workspaces SET warnings = ${JSON.stringify(warnings)} WHERE id = ${uuidFromString(id)}`,
      ).pipe(Effect.andThen(announceChange(id))),

    /** Records fresh facts without changing whether preparation completed successfully. */
    recordObservation: (id: string, report: WorkspaceReport): Effect.Effect<boolean, SqlError> =>
      Effect.gen(function* () {
        yield* recordCreationFacts(id, report.checkouts ?? []);
        if (report.observedAt === undefined) return false;
        const available = report.available ?? report.status === "ready";
        const changed = yield* sql<{ readonly id: Uint8Array }>`
          UPDATE workspaces SET observed_at = ${report.observedAt}, available = ${available ? 1 : 0},
            warnings = COALESCE(${report.warnings === undefined ? null : JSON.stringify(report.warnings)}, warnings),
            derived_workspace_ids = ${report.derivedWorkspaceIds == null ? null : JSON.stringify(report.derivedWorkspaceIds)},
            path = COALESCE(${report.path ?? null}, path),
            status = CASE
              WHEN status = 'ready' AND ${!available} THEN 'failed'
              WHEN status = 'failed' AND provisioned_at IS NOT NULL AND ${available} THEN 'ready'
              ELSE status END,
            message = CASE WHEN status = 'disposing' THEN message
              WHEN ${available} AND removal_instruction IS NOT NULL THEN COALESCE(json_extract(disposal_audit, '$.refusalMessage'), message)
              WHEN provisioned_at IS NOT NULL OR (status = 'provisioning' AND ${report.status} = 'failed') THEN ${report.message ?? null}
              ELSE message END
          WHERE id = ${uuidFromString(id)} AND status IN ('provisioning', 'ready', 'failed', 'disposing')
            AND (observed_at IS NULL OR observed_at <= ${report.observedAt})
          RETURNING id
        `;
        if (changed.length === 0) return false;
        for (const checkout of report.checkouts ?? []) {
          // Absent totals keep the stored ones, as an absent `headCommit` does;
          // null clears all four columns and a value replaces them.
          const keepTotals = checkout.changeTotals === undefined;
          const totals = checkout.changeTotals ?? null;
          yield* sql`UPDATE checkouts SET branch = ${checkout.branch},
            default_branch = ${checkout.defaultBranch},
            form = COALESCE(${checkout.form ?? null}, form),
            head_commit = CASE WHEN ${checkout.headCommit === undefined} THEN head_commit ELSE ${checkout.headCommit ?? null} END,
            branch_on_remote = ${buildBranchOnRemoteUpdate(sql, checkout)},
            changed_files = CASE WHEN ${keepTotals} THEN changed_files ELSE ${totals?.files ?? null} END,
            changed_additions = CASE WHEN ${keepTotals} THEN changed_additions ELSE ${totals?.additions ?? null} END,
            changed_deletions = CASE WHEN ${keepTotals} THEN changed_deletions ELSE ${totals?.deletions ?? null} END,
            changed_unpushed = CASE WHEN ${keepTotals} THEN changed_unpushed ELSE ${totals?.unpushed ?? null} END
            WHERE id = ${uuidFromString(checkout.checkoutId)} AND workspace_id = ${uuidFromString(id)}`;
        }
        // A checkout the fresh observation does not report, as when the
        // workspace became unavailable and the report lists none, loses its
        // totals: they belong to an older observation than the workspace's
        // new `observed_at`.
        const reported = (report.checkouts ?? []).map((checkout) =>
          uuidFromString(checkout.checkoutId),
        );
        yield* sql`UPDATE checkouts SET changed_files = NULL, changed_additions = NULL,
            changed_deletions = NULL, changed_unpushed = NULL
          WHERE workspace_id = ${uuidFromString(id)}
            AND ${reported.length === 0 ? sql`1 = 1` : sql`id NOT IN ${sql.in(reported)}`}`;
        yield* announceChange(id);
        return true;
      }),

    /**
     * Records preparation failure or loss of availability for an attached
     * repository and its derived workspaces. Returns whether the status changed.
     * A duplicate failure changes nothing. Ordinary managed preparation cannot
     * replace a recorded successful outcome with a later failed report.
     */
    markFailed: (
      id: string,
      message: string | null,
      at: string,
      options: { readonly invalidateReadiness?: boolean } = {},
    ): Effect.Effect<boolean, SqlError> =>
      Effect.map(
        sql<{ readonly id: Uint8Array }>`
          UPDATE workspaces SET status = 'failed', message = ${message}, last_used_at = ${at}
          WHERE id = ${uuidFromString(id)} AND (
            status = 'provisioning' OR (status = 'ready' AND (
              ${options.invalidateReadiness ?? false} OR ownership = 'adopted' OR EXISTS (
                SELECT 1 FROM json_each(preparation_instruction, '$.checkouts')
                WHERE json_extract(value, '$.repositoryWorkspaceId') IS NOT NULL
              )
            ))
          )
          RETURNING id
        `,
        (rows) => rows.length > 0,
      ).pipe(Effect.tap((changed) => (changed ? announceChange(id) : Effect.void))),

    /**
     * Marks a live workspace as `deleted`, deletes the released leases on
     * it, and returns whether the status changed, for the same reason as
     * `markFailed`.
     */
    markDisposed: (id: string, at: string): Effect.Effect<boolean, SqlError> =>
      Effect.gen(function* () {
        const moved = yield* sql<{ readonly id: Uint8Array }>`
          UPDATE workspaces SET status = 'deleted', disposed_at = ${at}, removal_instruction = NULL, disposal_previous_status = NULL, disposal_audit = NULL
          WHERE id = ${uuidFromString(id)} AND status IN ${sql.literal(LIVE_STATUSES)}
          RETURNING id
        `;
        // A gone workspace keeps nothing; see `NO_RETENTION_CLAUSE`.
        yield* sql`
          DELETE FROM workspace_leases
          WHERE workspace_id = ${uuidFromString(id)} AND released_at IS NOT NULL
        `;
        if (moved.length > 0) yield* announceChange(id, "deleted");
        return moved.length > 0;
      }),

    /**
     * Marks every live workspace on a retired runner as `lost`, because they
     * are gone with it, and deletes the released leases on them.
     */
    lostOnRunner: (runnerId: string, at: string): Effect.Effect<void, SqlError> =>
      Effect.gen(function* () {
        const moved = yield* sql<{ readonly id: Uint8Array }>`
          UPDATE workspaces SET status = 'lost', disposed_at = ${at}
          WHERE runner_id = ${uuidFromString(runnerId)}
            AND status IN ${sql.literal(LIVE_STATUSES)} RETURNING id
        `;
        // Every workspace on the runner is gone now, and a gone workspace
        // keeps nothing; see `NO_RETENTION_CLAUSE`.
        yield* sql`
          DELETE FROM workspace_leases
          WHERE released_at IS NOT NULL
            AND workspace_id IN (SELECT id FROM workspaces
                                 WHERE runner_id = ${uuidFromString(runnerId)})
        `;
        for (const row of moved) yield* announceChange(uuidToString(row.id), "deleted");
      }),

    /** Marks a workspace as used just now. Only the API shows this time; the sweep reads leases. */
    touched: (workspaceId: string, at: string): Effect.Effect<void, SqlError> =>
      Effect.asVoid(
        sql`
        UPDATE workspaces SET last_used_at = ${at} WHERE id = ${uuidFromString(workspaceId)}
      `,
      ).pipe(Effect.andThen(announceChange(workspaceId))),

    /**
     * Makes this holder's lease on the workspace active, as of `at`. Creates
     * the lease if the holder has none on the workspace yet. Otherwise it
     * clears the release of the lease the holder has, which is what resuming
     * a session does.
     */
    acquireLease: (
      workspaceId: string,
      holder: WorkspaceHolder,
      at: string,
      allowProvisioning = false,
    ): Effect.Effect<boolean, SqlError> =>
      Effect.gen(function* () {
        const acquired = yield* sql<{ readonly workspace_id: Uint8Array }>`
          INSERT INTO workspace_leases (workspace_id, holder_kind, holder_id, acquired_at)
          SELECT id, ${holder.kind}, ${uuidFromString(holder.id)}, ${at} FROM workspaces
          WHERE id = ${uuidFromString(workspaceId)} AND (status = 'ready' OR (${allowProvisioning} AND status = 'provisioning'))
          ON CONFLICT (workspace_id, holder_kind, holder_id) DO UPDATE
          SET acquired_at = excluded.acquired_at, released_at = NULL, retention = NULL, kept_until = NULL
          RETURNING workspace_id`;
        if (acquired.length > 0) yield* announceChange(workspaceId);
        return acquired.length > 0;
      }),

    /**
     * Releases every lease this holder has, with this retention, and stamps
     * each lease's kept-until time: its release time plus `windowMs`.
     *
     * - An active lease is released as of `at`.
     * - A lease that is already released keeps its release time. Only its
     *   retention and kept-until time are written again.
     * - A holder with no lease is left alone.
     * - A lease on a primary, or on a workspace that is gone, is deleted
     *   instead, because nothing reads a released lease there; see
     *   `NO_RETENTION_CLAUSE`. Resuming the session inserts it again.
     *
     * The time is computed in SQL, because each lease adds the window to its
     * own release time. The format is the ISO 8601 form `nowIso` writes, so a
     * kept-until time compares correctly with every other timestamp as text.
     */
    releaseLeases: (
      holder: WorkspaceHolder,
      retention: Retention,
      windowMs: number,
      at: string,
    ): Effect.Effect<void, SqlError> =>
      Effect.gen(function* () {
        const held = yield* sql<{
          readonly workspace_id: Uint8Array;
        }>`SELECT workspace_id FROM workspace_leases WHERE holder_kind = ${holder.kind} AND holder_id = ${uuidFromString(holder.id)}`;
        yield* sql`
          DELETE FROM workspace_leases
          WHERE holder_kind = ${holder.kind} AND holder_id = ${uuidFromString(holder.id)}
            AND ${sql.literal(NO_RETENTION_CLAUSE)}
        `;
        yield* sql`
          UPDATE workspace_leases
          SET released_at = COALESCE(released_at, ${at}),
              retention = ${retention},
              kept_until = strftime('%Y-%m-%dT%H:%M:%fZ', COALESCE(released_at, ${at}),
                                    ${`+${String(windowMs / 1000)} seconds`})
          WHERE holder_kind = ${holder.kind} AND holder_id = ${uuidFromString(holder.id)}
        `;
        for (const row of held) yield* announceChange(uuidToString(row.workspace_id));
      }),

    /** Returns the holders of the active leases on each of these workspaces, oldest first. */
    listActiveHolders: (
      ids: ReadonlyArray<string>,
    ): Effect.Effect<ReadonlyMap<string, ReadonlyArray<WorkspaceHolder>>, SqlError> =>
      ids.length === 0
        ? Effect.succeed(new Map())
        : Effect.map(
            sql<{
              readonly workspace_id: Uint8Array;
              readonly holder_kind: WorkspaceHolder["kind"];
              readonly holder_id: Uint8Array;
            }>`
              SELECT workspace_id, holder_kind, holder_id FROM workspace_leases
              WHERE workspace_id IN ${sql.in(ids.map(uuidFromString))}
                AND released_at IS NULL
              ORDER BY acquired_at, holder_id
            `,
            (rows) => {
              const found = new Map<string, Array<WorkspaceHolder>>();
              for (const row of rows) {
                const key = uuidToString(row.workspace_id);
                const list = found.get(key) ?? [];
                list.push({ kind: row.holder_kind, id: uuidToString(row.holder_id) });
                found.set(key, list);
              }
              return found;
            },
          ),

    /**
     * Returns, for each of these workspaces whose leases are all released,
     * the latest kept-until time among them. A workspace with an active
     * lease, or with no lease, is left out of the map.
     */
    listKeptUntil: (
      ids: ReadonlyArray<string>,
    ): Effect.Effect<ReadonlyMap<string, string>, SqlError> =>
      ids.length === 0
        ? Effect.succeed(new Map())
        : Effect.map(
            sql<{ readonly workspace_id: Uint8Array; readonly kept_until: string }>`
              SELECT workspace_id, MAX(kept_until) AS kept_until FROM workspace_leases
              WHERE workspace_id IN ${sql.in(ids.map(uuidFromString))}
                AND EXISTS (SELECT 1 FROM workspaces w WHERE w.id = workspace_leases.workspace_id
                  AND w.retention_policy = 'automatic' AND w.removal_instruction IS NULL)
              GROUP BY workspace_id
              HAVING COUNT(released_at) = COUNT(*)
            `,
            (rows) => new Map(rows.map((row) => [uuidToString(row.workspace_id), row.kept_until])),
          ),

    /**
     * Returns the lease that kept this workspace longest, if every lease on
     * it is released and the latest kept-until time is before `now`. Returns
     * `none` while a lease is active, while a lease still keeps the
     * workspace, and when there is no lease at all.
     */
    findExpiredLease: (
      workspaceId: string,
      now: string,
    ): Effect.Effect<Option.Option<ExpiredLease>, SqlError> =>
      Effect.map(
        sql<{
          readonly retention: Retention;
          readonly holder_kind: WorkspaceHolder["kind"];
          readonly holder_id: Uint8Array;
        }>`
          SELECT retention, holder_kind, holder_id FROM (
            SELECT retention, holder_kind, holder_id, kept_until FROM workspace_leases
            WHERE workspace_id = ${uuidFromString(workspaceId)}
              AND NOT EXISTS (SELECT 1 FROM workspace_leases a
                              WHERE a.workspace_id = ${uuidFromString(workspaceId)}
                                AND a.released_at IS NULL)
            ORDER BY kept_until DESC
            LIMIT 1
          )
          WHERE kept_until < ${now}
        `,
        (rows) =>
          Option.map(Option.fromNullishOr(rows[0]), (row) => ({
            retention: row.retention,
            holder: { kind: row.holder_kind, id: uuidToString(row.holder_id) },
          })),
      ),

    /**
     * Returns the ids of the ephemeral workspaces the sweep may delete at
     * `now`. That is each one that:
     *
     * - still has files on its runner: it is `ready`, or `failed`, whose
     *   files may be on disk;
     * - is on a runner that is online to receive the dispose frame;
     * - has no active lease;
     * - has a latest kept-until time before `now`.
     *
     * A workspace with no lease at all is never returned, because the inner
     * join leaves it out. Every workspace gets its first lease in the
     * transaction that opens it, so a workspace without one is a mistake, and
     * keeping its files is the safe way to be wrong.
     */
    listSweepCandidates: (now: string): Effect.Effect<ReadonlyArray<string>, SqlError> =>
      Effect.map(
        sql<{ readonly id: Uint8Array }>`
          SELECT w.id
          FROM workspaces w JOIN runners r ON r.id = w.runner_id
            JOIN workspace_leases l ON l.workspace_id = w.id
          WHERE w.kind = 'ephemeral' AND w.status IN ('ready', 'failed') AND w.retention_policy = 'automatic' AND w.removal_instruction IS NULL
            AND ${sql.literal(buildOnlineClause("r"))}
          GROUP BY w.id
          HAVING COUNT(l.released_at) = COUNT(*) AND MAX(l.kept_until) < ${now}
        `,
        (rows) => rows.map((row) => uuidToString(row.id)),
      ),

    /**
     * Stores the disk usage a runner reported for its workspaces, and returns
     * the ids of the workspaces whose stored values changed. Each of those is
     * announced as updated once the transaction commits.
     *
     * Reads the stored values of all the listed workspaces in one statement,
     * compares them in memory, and writes only the entries that differ. An entry
     * with no measurement keeps the stored numbers and updates only the error,
     * because a failed attempt leaves the earlier measurement in place. An
     * entry for a workspace that does not exist, or that belongs to another
     * runner, is dropped. So is an entry whose id is not a canonical id: the
     * protocol lets a runner send any short id, and such an id names no
     * workspace, so it must not make the whole report fail. A workspace the report does not list is not touched,
     * so a report cut short by the runner clears nothing. When an id is listed
     * twice, the last entry counts.
     */
    recordDiskUsage: (
      runnerId: string,
      entries: ReadonlyArray<WorkspaceDiskUsageEntry>,
    ): Effect.Effect<ReadonlyArray<string>, SqlError> =>
      Effect.gen(function* () {
        const reported = new Map(
          entries
            .filter((entry) => UUID_PATTERN.test(entry.workspaceId))
            .map((entry) => [entry.workspaceId, entry]),
        );
        if (reported.size === 0) return [];
        const stored = yield* sql<
          Pick<
            WorkspaceRow,
            "id" | "size_bytes" | "frees_bytes" | "disk_usage_measured_at" | "disk_usage_error"
          >
        >`
          SELECT id, size_bytes, frees_bytes, disk_usage_measured_at, disk_usage_error
          FROM workspaces
          WHERE runner_id = ${uuidFromString(runnerId)}
            AND id IN ${sql.in([...reported.keys()].map(uuidFromString))}
        `;
        const changed: Array<string> = [];
        for (const row of stored) {
          const id = uuidToString(row.id);
          const entry = reported.get(id)!;
          // A null measurement means none has succeeded in the runner's memory, which is
          // not a reason to forget the numbers stored from an earlier success.
          const sizeBytes = entry.diskUsage?.sizeBytes ?? row.size_bytes;
          const freesBytes = entry.diskUsage?.freesBytes ?? row.frees_bytes;
          const measuredAt = entry.diskUsage?.measuredAt ?? row.disk_usage_measured_at;
          if (
            sizeBytes === row.size_bytes &&
            freesBytes === row.frees_bytes &&
            measuredAt === row.disk_usage_measured_at &&
            entry.error === row.disk_usage_error
          ) {
            continue;
          }
          yield* sql`
            UPDATE workspaces
            SET size_bytes = ${sizeBytes},
                frees_bytes = ${freesBytes},
                disk_usage_measured_at = ${measuredAt},
                disk_usage_error = ${entry.error}
            WHERE id = ${row.id}
          `;
          yield* announceChange(id);
          changed.push(id);
        }
        return changed;
      }),

    list: (
      request: WorkspacePageRequest,
    ): Effect.Effect<Page<StoredWorkspace>, CursorError | SqlError> =>
      Effect.gen(function* () {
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
        const clauses = [keyset];
        if (request.runnerId !== undefined) {
          clauses.push(sql`runner_id = ${uuidFromString(request.runnerId)}`);
        }
        if (request.kind !== undefined) clauses.push(sql`kind = ${request.kind}`);
        if (request.status !== undefined) clauses.push(sql`status = ${request.status}`);
        if (request.resourceId !== undefined) {
          clauses.push(sql`id IN (SELECT workspace_id FROM checkouts
                                  WHERE resource_id = ${uuidFromString(request.resourceId)})`);
        }
        if (request.projectId !== undefined) {
          clauses.push(sql`id IN (SELECT c.workspace_id FROM checkouts c
                                  JOIN project_resources p ON p.resource_id = c.resource_id
                                  WHERE p.project_id = ${uuidFromString(request.projectId)})`);
        }
        const rows = yield* sql<WorkspaceRow>`
          SELECT ${sql.literal(COLUMNS)} FROM workspaces
          WHERE ${sql.and(clauses)} ${order} LIMIT ${request.limit + 1}
        `;
        return yield* buildPage(
          rows,
          request.limit,
          (found) => Effect.succeed(found.map(toWorkspace)),
          (last) => encodeCursor(scope, [last.createdAt], last.id),
        );
      }),
  };
});

/** Everything the workspace service reads and writes. */
export const workspaceRepository = make;
