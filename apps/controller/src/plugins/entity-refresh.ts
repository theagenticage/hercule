/**
 * Entity Refresh: reads again, at their source, the things and branches on a
 * screen in view, and stores what was read through the Entity Observations
 * port. Read and store are one module because a store must check the plugin
 * activation its read began under.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as SqlClient from "effect/sql/SqlClient";
import type {
  AuthError,
  EntityLookupContext,
  EntityObservation,
  IngestConnection,
  PluginError,
  SourceRateLimited,
  TrackedBranch,
} from "@hercule/plugin-host";
import { absorbFailures } from "../absorbing";
import type { ConnectionTypes, StoredConnection } from "../connections";
import { PromotionState } from "../promotion";
import { makeConnectionCalls, MAX_RESOLVE_CONNECTIONS } from "./entity-lookups";
import { EntityObservations } from "./entity-observations";
import { recognizeInSources } from "./entity-recognition";
import type { RegisteredEventSource } from "./event-sources";
import { PluginHost } from "./host";

/**
 * How long one call of a plugin's `refreshRefs` or `refreshBranches` may run,
 * in seconds. Longer than a lookup's, because one call reads a batch of
 * things.
 */
export const REFRESH_TIMEOUT_SECONDS = 15;

/**
 * What `refresh` is asked to read again.
 *
 * - `refs`: each ref with the Connections that observed it before. The ref is
 *   read through those of them that are eligible, or, when none is, through
 *   the eligible Connections of the plugin whose kind owns the ref, at most
 *   `MAX_RESOLVE_CONNECTIONS`.
 * - `branches`: each branch with the Connection its Resource is bound to, or
 *   null for none. A branch is read through every eligible Connection of a
 *   plugin that reads branches, or only through the bound one.
 */
export interface RefreshRequest {
  readonly refs: ReadonlyArray<{
    readonly ref: string;
    readonly observedBy: ReadonlyArray<string>;
  }>;
  readonly branches: ReadonlyArray<TrackedBranch & { readonly connectionId: string | null }>;
}

const make = Effect.gen(function* () {
  const host = yield* PluginHost;
  const observations = yield* EntityObservations;
  const promotion = yield* PromotionState;
  const { listEligibleConnections, ask } = yield* makeConnectionCalls;

  /**
   * Asks one Connection of `source` to read again with `call`, and stores
   * what it read. Stores nothing when the call failed or timed out (`ask`
   * logs why), or the plugin does not run under the activation the read began
   * under: a disable, or a disable and an enable, in between drops the read.
   * The store waits while a promotion freezes the database, and checks the
   * activation under the host's lifecycle gate, which `plugin.disable` holds
   * while it stops the plugin. Never fails: a failed store is logged.
   */
  const readAndStore = (
    source: RegisteredEventSource,
    connection: StoredConnection,
    call: (
      connection: IngestConnection,
      context: EntityLookupContext,
    ) => Effect.Effect<
      ReadonlyArray<EntityObservation>,
      AuthError | PluginError | SourceRateLimited
    >,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const activation = yield* host.readActivation(source.pluginId);
      if (activation === undefined) return;
      const asked = yield* ask(source, connection, call, REFRESH_TIMEOUT_SECONDS);
      if (asked.status !== "answered" || asked.value.length === 0) return;
      const reporter = {
        connectionId: connection.id,
        pluginId: source.pluginId,
        kinds: source.entityKinds,
      };
      yield* absorbFailures(
        `Storing what the plugin ${source.pluginId} read again for a screen in view failed`,
        promotion.whenServing(
          host.serialized(
            Effect.flatMap(host.readActivation(source.pluginId), (current) =>
              current === activation
                ? observations.refresh(reporter, asked.value, (text) =>
                    Effect.flatMap(host.listActiveEventSources(), (sources) =>
                      recognizeInSources(sources, text),
                    ),
                  )
                : Effect.void,
            ),
          ),
        ),
      );
    });

  return {
    /**
     * Reads again the refs and branches of `request` through the lookups of
     * the active plugins that offer `refreshRefs` or `refreshBranches`, and
     * stores what each Connection read. Which Connections read what is said
     * on `RefreshRequest`. Each Connection gets at most one call for its refs
     * and one for its branches, all at once, each with 15 seconds. A ref no
     * kind of such a plugin owns is not read.
     *
     * Never fails: a Connection that failed or timed out is logged and
     * stores nothing, so one broken account never hides what another read.
     */
    refresh: (request: RefreshRequest): Effect.Effect<void> =>
      Effect.gen(function* () {
        const calls: Array<Effect.Effect<void>> = [];
        for (const source of yield* host.listActiveEventSources()) {
          const refreshRefs = source.entityLookup?.refreshRefs;
          const refreshBranches = source.entityLookup?.refreshBranches;
          if (refreshRefs === undefined && refreshBranches === undefined) continue;
          const eligible = yield* listEligibleConnections(source);
          const refsByConnection = new Map<string, Array<string>>();
          if (refreshRefs !== undefined) {
            for (const { ref, observedBy } of request.refs) {
              if (!source.entityKinds.some(({ refPrefix }) => ref.startsWith(refPrefix))) continue;
              const observers = eligible.filter(({ id }) => observedBy.includes(id));
              const readers =
                observers.length > 0 ? observers : eligible.slice(0, MAX_RESOLVE_CONNECTIONS);
              for (const { id } of readers) {
                refsByConnection.set(id, [...(refsByConnection.get(id) ?? []), ref]);
              }
            }
          }
          for (const connection of eligible) {
            const refs = refsByConnection.get(connection.id) ?? [];
            if (refreshRefs !== undefined && refs.length > 0) {
              calls.push(
                readAndStore(source, connection, (ingestConnection, context) =>
                  refreshRefs(ingestConnection, context, refs),
                ),
              );
            }
            const branches = request.branches.flatMap(({ remote, branch, connectionId }) =>
              connectionId === null || connectionId === connection.id ? [{ remote, branch }] : [],
            );
            if (refreshBranches !== undefined && branches.length > 0) {
              calls.push(
                readAndStore(source, connection, (ingestConnection, context) =>
                  refreshBranches(ingestConnection, context, branches),
                ),
              );
            }
          }
        }
        yield* Effect.all(calls, { concurrency: "unbounded", discard: true });
      }),
  };
});

/** Reads again, at the source, the things and branches on a screen in view, and stores what was read. */
export class EntityRefresh extends Context.Service<EntityRefresh, Effect.Success<typeof make>>()(
  "hercule/controller/plugins/EntityRefresh",
) {}

export const EntityRefreshLayer: Layer.Layer<
  EntityRefresh,
  never,
  SqlClient.SqlClient | PluginHost | ConnectionTypes | EntityObservations | PromotionState
> = Layer.effect(EntityRefresh)(make);
