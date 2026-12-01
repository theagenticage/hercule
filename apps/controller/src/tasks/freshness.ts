/**
 * Freshness tiers: how often a Connection reads a thing again, by how lately
 * the work on it moved.
 *
 * A thing a user works on now is read at every poll of its feed. A thing whose Task
 * has been quiet for days is read every half hour. A finished Task, and an
 * archived Thread, make nothing read at all: their links are not live, so
 * nothing here sees them. There are four tiers, hottest first:
 *
 * | Tier | Read again after | A live Task is in it when                          |
 * |------|------------------|----------------------------------------------------|
 * | 0    | every poll       | a session works now, or it moved in the last 30 min |
 * | 1    | 5 minutes        | it moved in the last 24 hours                      |
 * | 2    | 15 minutes       | it moved in the last 7 days                        |
 * | 3    | 30 minutes       | it has been quiet for longer                       |
 *
 * A Task moves when the Task itself is written (`tasks.updated_at`) or when
 * one of its sessions that is not archived shows activity
 * (`sessions.last_activity_at`). A session works when it is `queued`,
 * `starting` or `busy`.
 *
 * Callers decide the tier of things no Task explains, such as a ref that
 * concerns the user (`HOT_FRESHNESS_TIER`) or a repository above the work
 * (`COLD_FRESHNESS_TIER`), and use `buildFreshnessDueAt` for when a thing of
 * any tier is due. Ordering due things by that time, longest overdue first,
 * keeps the rotation fair: a hot thing is read at every poll, yet a cold
 * thing that has waited longer than the hot ones is never pushed back for
 * good. The tiers are spec 20 section 5.3's.
 */
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import { addSeconds } from "../db";

/** The tier of a thing a user works on now: read again at every poll. */
export const HOT_FRESHNESS_TIER = 0;

/** The tier of a thing nobody has touched for a week, or of context such as a repository: read again after half an hour. */
export const COLD_FRESHNESS_TIER = 3;

/**
 * How long a thing waits between two reads, in seconds, by tier. A hot thing
 * waits for nothing but its feed's own interval: a wait of 60 seconds here
 * would skip every poll that came a moment early, or right after a restart,
 * and read it every two minutes instead of every one.
 */
const REREAD_AFTER_SECONDS = [0, 5 * 60, 15 * 60, 30 * 60] as const;

/** How lately a Task must have moved to be in tiers 0, 1 and 2, in seconds. Older is tier 3. */
const MOVED_WITHIN_SECONDS = [30 * 60, 24 * 60 * 60, 7 * 24 * 60 * 60] as const;

/**
 * Builds the SQL expression of the freshness tier of one Task, from 0
 * (hottest) to 3, as of `now`. `taskIdColumn` is the SQL of a column that
 * holds the Task's id, such as `l.task_id`; the expression is correlated to
 * it. The caller makes sure the Task is live: the expression does not check.
 *
 * It reads the Task by its key and its sessions through `sessions_task_id`,
 * so its cost is the Task's own sessions, not every session.
 */
export const buildTaskFreshnessTier = (
  sql: SqlClient.SqlClient,
  taskIdColumn: string,
  now: string,
): Statement.Fragment => {
  const [hot, warm, cool] = MOVED_WITHIN_SECONDS.map((seconds) => addSeconds(now, -seconds));
  return sql`(
    SELECT CASE
      WHEN activity.working = 1 OR activity.moved_at >= ${hot} THEN 0
      WHEN activity.moved_at >= ${warm} THEN 1
      WHEN activity.moved_at >= ${cool} THEN 2
      ELSE 3 END
    FROM (
      SELECT COALESCE(MAX(s.status IN ('queued', 'starting', 'busy')), 0) AS working,
             MAX(t.updated_at, COALESCE(MAX(s.last_activity_at), t.updated_at)) AS moved_at
      FROM tasks t
      LEFT JOIN sessions s ON s.task_id = t.id AND s.archived_at IS NULL
      WHERE t.id = ${sql.literal(taskIdColumn)}
    ) activity)`;
};

/**
 * Builds the SQL expression of when a thing is due to be read again: its
 * last try plus its tier's wait, as an ISO 8601 string written the way
 * `nowIso` writes one, so it compares with the current time as text. It is
 * null when the thing was never tried (`lastAttemptedColumn` is null), which
 * means it is due at once. `tierColumn` and `lastAttemptedColumn` are the SQL
 * of the columns that hold the tier and the time of the last try.
 */
export const buildFreshnessDueAt = (
  sql: SqlClient.SqlClient,
  tierColumn: string,
  lastAttemptedColumn: string,
): Statement.Fragment => {
  const [hot, warm, cool, cold] = REREAD_AFTER_SECONDS.map(
    (seconds) => `+${String(seconds)} seconds`,
  );
  return sql`strftime('%Y-%m-%dT%H:%M:%fZ', ${sql.literal(lastAttemptedColumn)},
    CASE ${sql.literal(tierColumn)}
      WHEN 0 THEN ${hot} WHEN 1 THEN ${warm} WHEN 2 THEN ${cool} ELSE ${cold} END)`;
};
