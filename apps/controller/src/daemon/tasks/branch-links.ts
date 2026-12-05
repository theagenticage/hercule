/**
 * Branch Links: finds the outside thing, such as a pull request, that belongs
 * to a Task because it is the Task's branch, and links it. It also tells a
 * plugin which branches to look up pull requests for.
 *
 * Hercule knows the branch each checkout of a Thread or a run is on. An
 * External Entity records the `(remote, branch)` its work comes from. When the
 * two are the same, the entity is the Task's. This is not the branch-name match
 * of ADR 0046: it reads the branch the checkout really has, and compares the
 * remote as well as the name.
 *
 * It lives in the controller daemon because it joins the workspaces, sessions,
 * Tasks and External Entities domains, and reads their tables in one
 * statement each. It writes only through `TaskService.linkMatchedEntities`,
 * which owns the rules of linking.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type * as Statement from "effect/sql/Statement";
import type { NotFound, Validation } from "@hercule/contract";
import type { TrackedBranch } from "@hercule/plugin-host";
import { nowIso, uuidFromString, uuidToString, withTransaction } from "../../db";
import {
  buildFreshnessDueAt,
  buildTaskFreshnessTier,
  JOINABLE_TASK_SQL,
  TaskService,
  type EntityLinkPair,
} from "../../tasks";

/**
 * Builds a `SELECT` of the branches the sessions in `sessions` (a `FROM`
 * source that names the session `s`) work on, one row per distinct
 * `(remote, branch, Task)`: `remote`, `branch`, `connection_id` (the
 * Connection the Resource is bound to; one Resource has each remote),
 * `task_id` (null for a session with no Task) and `since`, when the oldest
 * workspace on the branch was created, in seconds since the epoch. Every row
 * meets `alsoRequire` too.
 *
 * A session works on a branch when its ephemeral workspace has a checkout on
 * it that is not the checkout's default branch. A main workspace is left out,
 * because its branch says nothing about one Task. The workspace's status is
 * not read, on purpose: a workspace swept away still says which branch its
 * Task worked on, and the pull request may be opened or merged after that.
 * The `CROSS JOIN`s make SQLite reach the workspace and its checkouts by key
 * from each session, never every session that has a workspace.
 */
const buildSessionBranches = (
  sql: SqlClient.SqlClient,
  sessions: Statement.Fragment,
  alsoRequire: Statement.Fragment,
): Statement.Fragment => sql`
  SELECT r.canonical_remote AS remote, c.branch AS branch, r.connection_id AS connection_id,
         s.task_id AS task_id, MIN(unixepoch(w.created_at, 'subsec')) AS since
  FROM ${sessions}
  CROSS JOIN workspaces w ON w.id = s.workspace_id
  CROSS JOIN checkouts c ON c.workspace_id = w.id
  CROSS JOIN resources r ON r.id = c.resource_id
  WHERE w.kind = 'ephemeral'
    AND r.canonical_remote IS NOT NULL
    AND c.branch IS NOT NULL
    AND c.branch IS NOT c.default_branch
    AND ${alsoRequire}
  GROUP BY r.canonical_remote, c.branch, s.task_id`;

/**
 * Builds the `FROM` source of `buildSessionBranches` for the sessions of
 * joinable Tasks; the caller adds `JOINABLE_TASK_SQL` to the condition. The
 * cost then does not grow with history. `INDEXED BY tasks_board_rank` makes
 * SQLite, which has no statistics here, read only the joinable Tasks: that
 * partial index has exactly the condition of `JOINABLE_TASK_SQL`, so the hint
 * fails loudly if the two ever differ.
 */
const buildJoinableTaskSessions = (sql: SqlClient.SqlClient): Statement.Fragment =>
  sql`tasks INDEXED BY tasks_board_rank CROSS JOIN sessions s ON s.task_id = tasks.id`;

/**
 * Builds a `SELECT` with the columns of `buildSessionBranches` that keeps only
 * the branches a plugin should look up pull requests for: the branch is among
 * the checkout's remote branches, and the session's Task does not link an
 * entity whose head is exactly this `(remote, branch)`. A Task that links
 * something else, or whose pull request the user unlinked, still lists its
 * branch, and so does a session with no Task. `sessions` and `alsoRequire`
 * are those of `buildSessionBranches`.
 */
const buildUnlinkedBranches = (
  sql: SqlClient.SqlClient,
  sessions: Statement.Fragment,
  alsoRequire: Statement.Fragment,
): Statement.Fragment => sql`
  SELECT t.* FROM (${buildSessionBranches(
    sql,
    sessions,
    sql`EXISTS (SELECT 1 FROM json_each(c.remote_branches) WHERE value = c.branch)
      AND ${alsoRequire}`,
  )}) t
  WHERE NOT EXISTS (
    SELECT 1 FROM task_entity_links l
    JOIN external_entities e ON e.ref = l.ref
    WHERE l.task_id = t.task_id
      AND json_extract(e.repository, '$.head.remote') = t.remote
      AND json_extract(e.repository, '$.head.branch') = t.branch)`;

/** One row of the match: a Task and an entity on its branch, and how many Tasks share the branch. */
interface BranchMatchRow {
  readonly task_id: Uint8Array;
  readonly ref: string;
  readonly remote: string;
  readonly branch: string;
  readonly task_count: number;
}

/** A branch that two or more joinable Tasks work on, so no entity on it is linked to any of them. */
interface SharedBranch {
  readonly remote: string;
  readonly branch: string;
  readonly taskCount: number;
}

/**
 * Builds the statement that matches entities to Tasks by branch: one row for
 * each joinable Task that works on a branch and each entity whose
 * `repository.head` is that `(remote, branch)`, as `task_id`, `ref`, `remote`,
 * `branch` and `task_count`, the number of joinable Tasks on the branch.
 *
 * The Tasks on each branch are counted before the rest is filtered, so a Task
 * that unlinked the entity still counts. Left out afterwards: a pair the user
 * unlinked and a pair that is linked already.
 *
 * A pull request that is not open matches only if the source created it at or
 * after the Task's workspace. Both times are parsed by SQLite, so the text each
 * side was written in does not matter. Branch names get reused (`fix-typo`), and
 * without this an old merged or closed pull request on a reused name would be
 * linked to a new Task and land its card. The creation time is used because it
 * never changes: the time of the last change moves on a retitle or a comment,
 * and would let the old pull request through. A pull request with no known
 * creation time does not match until its next observation brings one. An open
 * pull request always matches, and so does a record with no lifecycle.
 *
 * The join on the head looks each branch up in the index
 * `external_entities_head`. That needs two things. The JSON expressions are
 * written as the migration wrote them. And the branch columns carry a unary
 * plus: they have TEXT affinity and the expressions have none, so without the
 * plus SQLite converts the expression side of the comparison, cannot use the
 * index, and reads every entity with a head.
 */
export const buildBranchMatch = (sql: SqlClient.SqlClient) => sql<BranchMatchRow>`
  WITH tasks_on_branches AS MATERIALIZED (
    SELECT remote, branch, task_id, since,
           COUNT(*) OVER (PARTITION BY remote, branch) AS task_count
    FROM (${buildSessionBranches(
      sql,
      buildJoinableTaskSessions(sql),
      sql.literal(JOINABLE_TASK_SQL),
    )})
  )
  SELECT t.task_id, e.ref, t.remote, t.branch, t.task_count
  FROM tasks_on_branches t
  JOIN external_entities e
    ON json_extract(e.repository, '$.head.remote') = +t.remote
   AND json_extract(e.repository, '$.head.branch') = +t.branch
  WHERE (e.lifecycle IS NULL OR e.lifecycle = 'open' OR unixepoch(e.source_created_at, 'subsec') >= t.since)
    AND NOT EXISTS (
      SELECT 1 FROM task_entity_link_suppressions x
      WHERE x.task_id = t.task_id AND x.ref = e.ref)
    AND NOT EXISTS (
      SELECT 1 FROM task_entity_links l
      WHERE l.task_id = t.task_id AND l.ref = e.ref)`;

/**
 * Splits the rows of the match into the pairs to link and the branches that
 * too many Tasks share. A branch with exactly one Task gives its pairs. A
 * branch with more gives none and is reported once, however many entities sit
 * on it.
 */
const decideBranchLinks = (
  rows: ReadonlyArray<BranchMatchRow>,
): {
  readonly pairs: ReadonlyArray<EntityLinkPair>;
  readonly shared: ReadonlyArray<SharedBranch>;
} => {
  const pairs: Array<EntityLinkPair> = [];
  const shared = new Map<string, SharedBranch>();
  for (const row of rows) {
    if (row.task_count === 1) {
      pairs.push({ taskId: uuidToString(row.task_id), ref: row.ref });
    } else {
      shared.set(`${row.remote}\n${row.branch}`, {
        remote: row.remote,
        branch: row.branch,
        taskCount: row.task_count,
      });
    }
  }
  return {
    pairs,
    shared: [...shared.values()].toSorted((left, right) =>
      `${left.remote}#${left.branch}`.localeCompare(`${right.remote}#${right.branch}`),
    ),
  };
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const taskService = yield* TaskService;
  // The shared branches the last run reported, so a branch that stays shared is
  // reported once and not at every scan.
  const reportedSharedBranches = yield* Ref.make<ReadonlySet<string>>(new Set());

  /**
   * Logs each branch that is shared now and was not at the last run, and
   * remembers the shared branches for the next run.
   */
  const reportSharedBranches = (shared: ReadonlyArray<SharedBranch>): Effect.Effect<void> =>
    Effect.gen(function* () {
      const previous = yield* Ref.getAndSet(
        reportedSharedBranches,
        new Set(shared.map(({ remote, branch }) => `${remote}\n${branch}`)),
      );
      for (const { remote, branch, taskCount } of shared) {
        if (previous.has(`${remote}\n${branch}`)) continue;
        yield* Effect.logInfo(
          `${String(taskCount)} live Tasks work on the branch ${branch} of ${remote}, so nothing on that branch was linked to any of them. Link it by hand to the Task it belongs to.`,
        );
      }
    });

  return {
    /**
     * Links the entities whose `repository.head` is the branch of a Task's
     * checkout, and returns the pairs it linked. When nothing is to be linked
     * it costs one statement.
     *
     * The match is the entities whose head is `(remote, branch)` of a branch
     * that exactly one joinable Task works on (`buildJoinableTaskSessions`).
     * The Tasks on each branch are counted before the rest is filtered, so a
     * Task that unlinked the entity still counts: otherwise the other Task
     * would look alone on the branch and be given the link. A pair the user
     * unlinked, and a pair that is linked already, are left out. A fork's
     * entity has a head on another remote, so it matches no checkout.
     *
     * Runs after a commit and waits on nothing outside the database. Call it
     * after a scan or a refresh that wrote entities with a head, and after a
     * checkout's branch changed.
     */
    linkEntitiesByBranch: (): Effect.Effect<
      ReadonlyArray<EntityLinkPair>,
      SqlError | NotFound | Validation
    > =>
      Effect.gen(function* () {
        // Nothing matches almost always. That is read without a transaction, so
        // a scan that finds nothing takes no write lock.
        const first = decideBranchLinks(yield* buildBranchMatch(sql));
        if (first.pairs.length === 0) {
          yield* reportSharedBranches(first.shared);
          return [];
        }
        // The match is read again where it is written. Between the first read
        // and here a checkout may have moved or a second Task may have joined
        // the branch, and a pair read outside this transaction would be stale.
        // The transaction waits on nothing outside the database.
        const { linked, shared } = yield* withTransaction(
          sql,
          Effect.gen(function* () {
            const decided = decideBranchLinks(yield* buildBranchMatch(sql));
            return {
              linked: yield* taskService.linkMatchedEntities(decided.pairs),
              shared: decided.shared,
            };
          }),
        );
        yield* reportSharedBranches(shared);
        return linked;
      }),

    /**
     * Returns the unlinked branches (`buildUnlinkedBranches`) of every session
     * of the Task `taskId` and of the session `sessionId`, each once, with the
     * Connection its Resource is bound to, or null for none. Either id may be
     * null. Every such session counts, a Thread's or a run step's, archived or
     * not, of a Task in any stage, because a screen in view shows them all.
     * The caller resolves a merged Task to the Task it was merged into.
     */
    listUnlinkedBranches: (input: {
      readonly taskId: Uint8Array | null;
      readonly sessionId: Uint8Array | null;
    }): Effect.Effect<
      ReadonlyArray<TrackedBranch & { readonly connectionId: string | null }>,
      SqlError
    > =>
      Effect.map(
        sql<TrackedBranch & { readonly connection_id: Uint8Array | null }>`
          SELECT DISTINCT b.remote, b.branch, b.connection_id
          FROM (${buildUnlinkedBranches(
            sql,
            sql`sessions s`,
            sql`(s.task_id = ${input.taskId} OR s.id = ${input.sessionId})`,
          )}) b
          ORDER BY b.remote, b.branch`,
        (rows) =>
          rows.map(({ remote, branch, connection_id }) => ({
            remote,
            branch,
            connectionId: connection_id === null ? null : uuidToString(connection_id),
          })),
      ),

    /**
     * Returns the branches the Connection should look up pull requests for,
     * at most `limit`, on remotes that start with `remotePrefix`, and marks
     * them as tried.
     *
     * A branch is listed when it is an unlinked branch (`buildUnlinkedBranches`)
     * of a joinable Task. Only a session that is not archived counts, and only
     * a checkout of a Resource bound to this Connection or to none: a Resource
     * bound to another Connection is that Connection's to look up. A branch
     * that several Tasks track is returned once.
     *
     * A branch never tried is due at once. A branch tried before is due
     * again once its freshness tier's wait has passed: the tier of the
     * liveliest Task on it (`buildTaskFreshnessTier`), so a branch a session
     * works on now is read at every poll and one whose Task has been quiet for
     * a week every half hour. Only the due branches are returned: the
     * branches never tried first, then the one due longest ago
     * (`buildFreshnessDueAt`), so every branch gets its turn however many
     * hot branches there are. The turn is kept in
     * `tracked_branch_attempts`, written before the caller reads anything, so
     * a read that fails still moves the rotation on. Rows for branches that
     * are not tracked any more are deleted; a branch that is tracked but not
     * due yet keeps its row, so it does not count as never tried.
     */
    listTrackedBranches: (input: {
      readonly connectionId: string;
      readonly remotePrefix: string;
      readonly limit: number;
    }): Effect.Effect<ReadonlyArray<TrackedBranch>, SqlError> =>
      withTransaction(
        sql,
        Effect.gen(function* () {
          const connection = uuidFromString(input.connectionId);
          const now = yield* nowIso;
          const limit = Math.max(Math.floor(input.limit), 0);
          const prefixLength = input.remotePrefix.length;
          // The whole set is read once, in turn order. It is small: one row for
          // each branch of a joinable Task. The rows to forget come from all of
          // it, and the rows to return from its due part.
          const tracked = yield* sql<TrackedBranch & { readonly due_at: string | null }>`
            SELECT b.remote, b.branch,
                   ${buildFreshnessDueAt(sql, "b.tier", "a.last_attempted_at")} AS due_at
            FROM (
              SELECT t.remote AS remote, t.branch AS branch,
                     MIN(${buildTaskFreshnessTier(sql, "t.task_id", now)}) AS tier
              FROM (${buildUnlinkedBranches(
                sql,
                buildJoinableTaskSessions(sql),
                sql`${sql.literal(JOINABLE_TASK_SQL)}
                  AND substr(r.canonical_remote, 1, ${prefixLength}) = ${input.remotePrefix}
                  AND s.archived_at IS NULL
                  AND (r.connection_id IS NULL OR r.connection_id = ${connection})`,
              )}) t
              GROUP BY t.remote, t.branch
            ) b
            LEFT JOIN tracked_branch_attempts a
              ON a.connection_id = ${connection} AND a.remote = b.remote AND a.branch = b.branch
            ORDER BY due_at IS NOT NULL, due_at, b.remote, b.branch`;
          const trackedJson = JSON.stringify(
            tracked.map(({ remote, branch }) => ({ remote, branch })),
          );
          yield* sql`
            DELETE FROM tracked_branch_attempts
            WHERE connection_id = ${connection}
              AND substr(remote, 1, ${prefixLength}) = ${input.remotePrefix}
              AND NOT EXISTS (
                SELECT 1 FROM json_each(${trackedJson}) j
                WHERE json_extract(j.value, '$.remote') = tracked_branch_attempts.remote
                  AND json_extract(j.value, '$.branch') = tracked_branch_attempts.branch)`;
          const branches = tracked
            .filter(({ due_at }) => due_at === null || due_at <= now)
            .slice(0, limit)
            .map(({ remote, branch }) => ({ remote, branch }));
          if (branches.length > 0) {
            yield* sql`
              INSERT INTO tracked_branch_attempts (connection_id, remote, branch, last_attempted_at)
              SELECT ${connection}, json_extract(value, '$.remote'), json_extract(value, '$.branch'), ${now}
              FROM json_each(${JSON.stringify(branches)}) WHERE true
              ON CONFLICT (connection_id, remote, branch) DO UPDATE SET
                last_attempted_at = excluded.last_attempted_at`;
          }
          return branches;
        }),
      ),
  };
});

/** Links entities to the Tasks whose branch they come from, and lists the branches a plugin should look up. */
export class BranchLinks extends Context.Service<BranchLinks, Effect.Success<typeof make>>()(
  "hercule/controller/daemon/tasks/BranchLinks",
) {}

export const BranchLinksLayer: Layer.Layer<BranchLinks, never, SqlClient.SqlClient | TaskService> =
  Layer.effect(BranchLinks)(make);
