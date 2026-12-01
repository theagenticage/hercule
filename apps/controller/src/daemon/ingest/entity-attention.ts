/**
 * Entity Attention: keeps fresh what the user is looking at.
 *
 * A client reports, while a screen is in view, which External Entity, Task or
 * Thread it shows, and reports again every 45 seconds. Each report reads the
 * things on that screen again at their source, in the background, through the
 * plugins' lookups (`EntityLookups.refresh`), and stores what was read as a
 * poll's refresh does, which announces the changes live. When the reports
 * stop, so do the reads: nothing is kept that would read on its own.
 *
 * Background polls skip finished Tasks and archived Threads. Attention does
 * not: a screen in view is read whatever state its Task or Thread is in.
 *
 * It lives in the controller daemon because it joins the External Entities,
 * Tasks, sessions and workspaces tables, as Branch Links does, and because it
 * reads through the plugins domain and stores through the External Entities
 * ingest, which only the controller daemon joins. It keeps its state in
 * memory only.
 */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type { AttentionTarget, Forbidden, Unauthenticated } from "@hercule/contract";
import { absorbFailures } from "../../absorbing";
import { requireUserActor } from "../../actor";
import { uuidFromString, uuidToString } from "../../db";
import { EntityLookups, EntityObservations, PluginHost, type RefreshRequest } from "../../plugins";
import { PromotionState } from "../../promotion";

/**
 * How long after a read of a thing began a report reads it again, in
 * milliseconds. A screen that redraws or a quick switch between tabs then
 * costs no second read, and a client that reports every 45 seconds gets
 * one read per report.
 */
export const ATTENTION_REFRESH_INTERVAL_MS = 30_000;

/**
 * Returns the key a branch is remembered by. A ref is remembered by itself,
 * and never starts with a line break, so the two kinds of key never meet.
 */
const buildBranchKey = (branch: RefreshRequest["branches"][number]): string =>
  `\n${branch.remote}\n${branch.branch}\n${branch.connectionId ?? ""}`;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const lookups = yield* EntityLookups;
  const observations = yield* EntityObservations;
  const host = yield* PluginHost;
  const promotion = yield* PromotionState;
  // The reads run on fibers of the layer's scope, so the controller's
  // shutdown interrupts them.
  const fork = yield* FiberSet.makeRuntime<never>();
  // When the newest read of each ref or branch began, and whether it is
  // still running. A key is dropped once its read ended and is due again, so
  // the map holds only what was read in the last 30 seconds.
  const reads = new Map<string, { readonly startedAtMs: number; running: boolean }>();

  /**
   * Returns the refs of the things the target shows, and the branches whose
   * pull requests it shows:
   *
   * - an entity: its own ref;
   * - a Task: every ref it links, and the branches of all its Threads;
   * - a Thread: its own branches, and, when it has a Task, that Task's refs
   *   and branches. A session that is not a Thread, such as a run step's,
   *   shows nothing.
   *
   * A Task merged into another stands for the Task it was merged into, as
   * `task.read` answers. Only the sessions that are Threads count: the
   * session of a run step, which may work on its own branch, does not.
   *
   * A ref is read through the Connections that read it before with access
   * `ok`. A Connection whose attempt failed has an `inaccessible` row, and
   * must not keep a Connection that can read it from being asked.
   *
   * A branch counts when a Thread's ephemeral checkout is on it, it is not
   * the checkout's default branch, it exists on the remote, and the Task
   * links no entity whose head is that branch already: that entity is among
   * the refs. Finished Tasks and archived Threads count. An unknown id
   * shows nothing.
   */
  const readAttended = (target: AttentionTarget): Effect.Effect<RefreshRequest, SqlError> =>
    Effect.gen(function* () {
      const id = uuidFromString(target.id);
      let taskId: Uint8Array | null = null;
      let sessionId: Uint8Array | null = null;
      let refs: ReadonlyArray<string> = [];
      if (target.kind === "entity") {
        const rows = yield* sql<{ readonly ref: string }>`
          SELECT ref FROM external_entities WHERE id = ${id}`;
        refs = rows.map(({ ref }) => ref);
      } else if (target.kind === "task") {
        taskId = id;
      } else {
        const [session] = yield* sql<{ readonly task_id: Uint8Array | null }>`
          SELECT task_id FROM sessions WHERE id = ${id} AND kind = 'thread'`;
        if (session === undefined) return { refs: [], branches: [] };
        sessionId = id;
        taskId = session.task_id;
      }
      if (taskId !== null) {
        const [task] = yield* sql<{ readonly survivor_id: Uint8Array }>`
          SELECT COALESCE(merged_into_id, id) AS survivor_id FROM tasks WHERE id = ${taskId}`;
        taskId = task?.survivor_id ?? null;
      }
      if (taskId !== null) {
        const rows = yield* sql<{ readonly ref: string }>`
          SELECT ref FROM task_entity_links WHERE task_id = ${taskId}`;
        refs = rows.map(({ ref }) => ref);
      }
      const branches =
        taskId === null && sessionId === null
          ? []
          : yield* sql<{
              readonly remote: string;
              readonly branch: string;
              readonly connection_id: Uint8Array | null;
            }>`
              SELECT DISTINCT r.canonical_remote AS remote, c.branch AS branch,
                     r.connection_id AS connection_id
              FROM sessions s
              JOIN workspaces w ON w.id = s.workspace_id
              JOIN checkouts c ON c.workspace_id = w.id
              JOIN resources r ON r.id = c.resource_id
              WHERE (s.task_id = ${taskId} OR s.id = ${sessionId})
                AND s.kind = 'thread'
                AND w.kind = 'ephemeral'
                AND r.canonical_remote IS NOT NULL
                AND c.branch IS NOT NULL
                AND c.branch IS NOT c.default_branch
                AND EXISTS (SELECT 1 FROM json_each(c.remote_branches) WHERE value = c.branch)
                AND NOT EXISTS (
                  SELECT 1 FROM task_entity_links l
                  JOIN external_entities e ON e.ref = l.ref
                  WHERE l.task_id = s.task_id
                    AND json_extract(e.repository, '$.head.remote') = r.canonical_remote
                    AND json_extract(e.repository, '$.head.branch') = c.branch)`;
      const observers =
        refs.length === 0
          ? []
          : yield* sql<{ readonly ref: string; readonly connection_id: Uint8Array }>`
              SELECT ref, connection_id FROM external_entity_observations
              WHERE ref IN (SELECT value FROM json_each(${JSON.stringify(refs)}))
                AND access = 'ok'`;
      return {
        refs: refs.map((ref) => ({
          ref,
          observedBy: observers
            .filter((observer) => observer.ref === ref)
            .map(({ connection_id }) => uuidToString(connection_id)),
        })),
        branches: branches.map(({ remote, branch, connection_id }) => ({
          remote,
          branch,
          connectionId: connection_id === null ? null : uuidToString(connection_id),
        })),
      };
    });

  /**
   * Marks the read of `key` as begun at `nowMs` and returns true, or returns
   * false when a read of it is running or began less than 30 seconds ago.
   */
  const claimRead = (key: string, nowMs: number): boolean => {
    if (reads.has(key)) return false;
    reads.set(key, { startedAtMs: nowMs, running: true });
    return true;
  };

  /**
   * Reads `due` again at the source and stores what each Connection read.
   * Each write waits while a promotion freezes the database, as every write
   * of a driver does. What a plugin read is dropped unless the plugin still
   * runs under the activation the read began under: a disable, or a disable
   * and an enable, in between drops it. The check and the write run under
   * the host's lifecycle gate, which `plugin.disable` holds while it stops
   * the plugin, so no write can commit after a disable finished.
   */
  const refreshAndStore = (due: RefreshRequest): Effect.Effect<void> =>
    Effect.gen(function* () {
      for (const { reporter, observations: read, activation } of yield* lookups.refresh(due)) {
        if (read.length === 0) continue;
        yield* absorbFailures(
          `Storing what the plugin ${reporter.pluginId} read again for a screen in view failed`,
          promotion.whenServing(
            host.serialized(
              Effect.flatMap(host.readActivation(reporter.pluginId), (current) =>
                current === activation
                  ? observations.refresh(reporter, read, lookups.recognize)
                  : Effect.void,
              ),
            ),
          ),
        );
      }
    });

  return {
    /**
     * Reads again, in the background, what the screen of `target` shows (see
     * `readAttended`), and returns at once. A ref or branch whose read is
     * running, or began less than 30 seconds ago, is left out, and when
     * nothing is left nothing is read. An unknown id reads nothing and is not
     * an error. User only: a session fails with `Forbidden`.
     */
    reportAttention: (
      target: AttentionTarget,
    ): Effect.Effect<Record<string, never>, Unauthenticated | Forbidden | SqlError> =>
      Effect.gen(function* () {
        yield* requireUserActor("externalEntity.reportAttention");
        const attended = yield* readAttended(target);
        const nowMs = yield* Clock.currentTimeMillis;
        for (const [key, read] of reads) {
          if (!read.running && nowMs - read.startedAtMs >= ATTENTION_REFRESH_INTERVAL_MS) {
            reads.delete(key);
          }
        }
        const due: RefreshRequest = {
          refs: attended.refs.filter(({ ref }) => claimRead(ref, nowMs)),
          branches: attended.branches.filter((branch) => claimRead(buildBranchKey(branch), nowMs)),
        };
        if (due.refs.length === 0 && due.branches.length === 0) return {};
        const keys = [...due.refs.map(({ ref }) => ref), ...due.branches.map(buildBranchKey)];
        fork(
          Effect.ensuring(
            refreshAndStore(due),
            Effect.sync(() => {
              for (const key of keys) {
                const read = reads.get(key);
                if (read !== undefined) read.running = false;
              }
            }),
          ),
        );
        return {};
      }),
  };
});

/** Reads again, at the source, what a screen the user is looking at shows. */
export class EntityAttention extends Context.Service<
  EntityAttention,
  Effect.Success<typeof make>
>()("hercule/controller/daemon/ingest/EntityAttention") {}

export const EntityAttentionLayer: Layer.Layer<
  EntityAttention,
  never,
  SqlClient.SqlClient | EntityLookups | EntityObservations | PluginHost | PromotionState
> = Layer.effect(EntityAttention)(make);
