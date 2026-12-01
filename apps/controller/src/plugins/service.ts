/**
 * The `plugin.*` operations, and `workflowAction.query`, which lists the
 * workflow actions that the core and the plugins registered.
 *
 * A plugin, as a caller sees it, combines the user's settings (enabled,
 * config) with what this boot found (status, catalog rows). Only the settings
 * survive a restart. The set of plugins is fixed by the binary, so a listing
 * returns the whole set with no filter or paging, and reading one plugin
 * filters that listing.
 *
 * Each change that starts or stops a plugin ends by telling `PluginObserver`,
 * so the stored workflows that use the plugin are validated again. The call is
 * part of the change's commit, so a client that hangs up at the commit does not
 * skip it.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import {
  createDecodeValidationError,
  createNotFoundError,
  createValidationError,
  PluginConfigureInput,
  PluginUpdateIntakeInput,
  type Forbidden,
  type IntakeSettings,
  type NotFound,
  type PluginDetail,
  type Unauthenticated,
  type Validation,
  type WorkflowAction,
} from "@hercule/contract";
import { announce, nowIso, runAfterCommitUninterruptibly, withTransaction } from "../db";
import { currentStamp, requireGrant } from "../actor";
import { connectionStateRepository } from "../connections";
import { AuditLog } from "../events";
import { createPluginNotLoadedError, normalizeIntakeOverrides } from "../intake-settings";
import { PluginHost } from "./host";
import { PluginObserver } from "./observer";
import { pluginRepository, readStoredStateOrDie } from "./repository";

type PluginWriteKind =
  | "plugin.enabled"
  | "plugin.disabled"
  | "plugin.configured"
  | "plugin.retried"
  | "plugin.stateReset"
  | "plugin.intakeUpdated";

/**
 * The errors of a change to a plugin. The credential errors are included
 * because the grant check runs inside the method, so a built-in caller that
 * does not come through a transport is checked like a request.
 */
type PluginWriteError =
  | Unauthenticated
  | Forbidden
  | NotFound
  | Validation
  | SqlError
  | Schema.SchemaError;

type ReadError = Unauthenticated | Forbidden | SqlError | Schema.SchemaError;

const decodeConfigure = Schema.decodeUnknownEffect(PluginConfigureInput);
const decodeUpdateIntake = Schema.decodeUnknownEffect(PluginUpdateIntakeInput);

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const repository = yield* pluginRepository;
  const host = yield* PluginHost;
  const audit = yield* AuditLog;
  const connectionState = yield* connectionStateRepository;
  const observer = yield* PluginObserver;

  const details: Effect.Effect<
    ReadonlyArray<PluginDetail>,
    SqlError | Schema.SchemaError
  > = Effect.gen(function* () {
    const loaded = yield* host.loaded();
    const states = yield* repository.states();
    const contributions = yield* repository.contributions();
    return yield* Effect.forEach(loaded, (plugin) =>
      Effect.gen(function* () {
        const { enabled, config, intake } = yield* readStoredStateOrDie(
          states.get(plugin.id),
          plugin.id,
        );
        return {
          ...plugin,
          enabled,
          config,
          contributions: (contributions.get(plugin.id) ?? []).map(
            ({ extensionPoint, id, definition }) => ({ extensionPoint, id, definition }),
          ),
          intake: yield* host.readPluginIntakeSettings(plugin.id, intake),
          entityKinds: yield* host.listEntityKinds(plugin.id),
        } satisfies PluginDetail;
      }),
    );
  });

  const createPluginNotFoundError = (id: string): NotFound =>
    createNotFoundError(`no plugin named ${id} is installed`);

  /** Reads one plugin without a grant check, for callers that already checked it. Fails with not found. */
  const readPluginOrFail = (
    id: string,
  ): Effect.Effect<PluginDetail, NotFound | SqlError | Schema.SchemaError> =>
    Effect.flatMap(details, (all) => {
      const found = all.find((detail) => detail.id === id);
      return found === undefined
        ? Effect.fail(createPluginNotFoundError(id))
        : Effect.succeed(found);
    });

  /**
   * Reads a plugin that a lifecycle change can act on. Fails with a
   * validation error for a `refused` plugin, which has no code running and no
   * catalog rows, so there is nothing to change.
   */
  const readMovablePluginOrFail = (
    id: string,
  ): Effect.Effect<PluginDetail, NotFound | Validation | SqlError | Schema.SchemaError> =>
    Effect.flatMap(readPluginOrFail(id), (detail) =>
      detail.status._tag === "refused"
        ? Effect.fail(
            createValidationError(
              [{ path: [], message: `the plugin ${id} was not loaded, so it cannot be changed` }],
              `the plugin ${id} was not loaded`,
            ),
          )
        : Effect.succeed(detail),
    );

  /**
   * Reads a plugin for a lifecycle change that ends by starting it. Fails
   * with a validation error when the plugin's `register` or teardown failed,
   * because it cannot start again in this process; only a restart clears
   * either.
   */
  const readRestartablePluginOrFail = (
    id: string,
  ): Effect.Effect<PluginDetail, NotFound | Validation | SqlError | Schema.SchemaError> =>
    Effect.gen(function* () {
      const detail = yield* readMovablePluginOrFail(id);
      if (yield* host.startable(id)) return detail;
      const message = `the plugin ${id} needs a controller restart before it can start again`;
      return yield* Effect.fail(createValidationError([{ path: [], message }], message));
    });

  /**
   * Writes a change to a plugin and its audit entry in one transaction, so the
   * log never records a change the database rolled back. The entry names the
   * plugin as its record, which tells live subscribers to refetch it.
   */
  const writePluginChange = (
    id: string,
    kind: PluginWriteKind,
    change: (at: string) => Effect.Effect<void, SqlError>,
  ): Effect.Effect<void, SqlError> =>
    Effect.gen(function* () {
      const at = yield* nowIso;
      yield* withTransaction(
        sql,
        Effect.gen(function* () {
          yield* change(at);
          yield* audit.append({
            kind,
            actor: yield* currentStamp,
            payload: { pluginId: id },
            record: { topic: "plugin", id },
            at,
          });
        }),
      );
    });

  /**
   * Starts or stops the plugin to match its stored state, then announces the
   * plugin on the `plugin` topic. The write that came before was announced
   * when it committed, which is before the plugin started, so a listener that
   * read the plugin's status then found the old one. Announcing again after
   * the status has settled lets it read the new one.
   */
  const refreshPlugin = (id: string): Effect.Effect<void, SqlError> =>
    Effect.andThen(
      host.refresh(id),
      announce({ _tag: "record", topic: "plugin", id, kind: "updated" }),
    );

  /**
   * Writes a change that starts or stops a plugin, as `writePluginChange`
   * does. Once the write commits, it runs `refresh`, which starts or stops
   * the plugin to match the new stored state, and then tells `PluginObserver`,
   * so the stored workflows are validated against the status the plugin has
   * now. Both run in the commit's own tail, which an interrupt cannot cut: a
   * client that hangs up at the commit would otherwise leave the plugin out of
   * step with its stored state and the workflows marked by the old status.
   *
   * The call to `PluginObserver` runs even when `refresh` fails, because that
   * call is the one this tail exists to guarantee. A failure of `refresh` is
   * a failed database statement, since `refresh` itself catches whatever the
   * plugin's `activate` does wrong and records it as the plugin's status. The
   * operation then dies, after the change has committed. `refresh` may write
   * (it records an errored plugin), so it is bounded: `activate` is cut after
   * `ACTIVATE_TIMEOUT_SECONDS`, so this tail cannot hold the lifecycle lock
   * for long.
   */
  const writeLifecycleChange = (
    id: string,
    kind: PluginWriteKind,
    change: (at: string) => Effect.Effect<void, SqlError>,
    refresh: Effect.Effect<void, SqlError> = Effect.void,
  ): Effect.Effect<void, SqlError> =>
    writePluginChange(id, kind, (at) =>
      Effect.andThen(
        change(at),
        runAfterCommitUninterruptibly(
          Effect.orDie(Effect.ensuring(refresh, observer.pluginStatusChanged())),
        ),
      ),
    );

  return {
    query: (): Effect.Effect<ReadonlyArray<PluginDetail>, ReadError> =>
      Effect.gen(function* () {
        yield* requireGrant("plugin.query");
        return yield* details;
      }),

    read: (id: string): Effect.Effect<PluginDetail, ReadError | NotFound> =>
      Effect.gen(function* () {
        yield* requireGrant("plugin.read");
        return yield* readPluginOrFail(id);
      }),

    /**
     * Returns every workflow action a step can call, with its input schema as
     * JSON Schema, and the Connection type of each action that acts through
     * one. Fails with `Forbidden` if the caller lacks the grant.
     */
    queryWorkflowActions: (): Effect.Effect<ReadonlyArray<WorkflowAction>, Forbidden> =>
      Effect.gen(function* () {
        yield* requireGrant("workflowAction.query");
        const actions = yield* host.listActiveWorkflowActions();
        return actions.map(({ id, displayName, description, runsIn, inputSchema, connection }) => ({
          id,
          displayName,
          description,
          runsIn,
          inputSchema,
          ...(connection === undefined ? {} : { connection }),
        }));
      }),

    enable: (id: string): Effect.Effect<PluginDetail, PluginWriteError> =>
      Effect.gen(function* () {
        yield* requireGrant("plugin.enable");
        return yield* host.serialized(
          Effect.gen(function* () {
            const detail = yield* readRestartablePluginOrFail(id);
            if (detail.enabled) return detail;
            yield* writeLifecycleChange(
              id,
              "plugin.enabled",
              (at) => repository.setEnabled(id, true, at),
              refreshPlugin(id),
            );
            return yield* readPluginOrFail(id);
          }),
        );
      }),

    /**
     * Disables a plugin. It is stopped before the flag is written, so its
     * ingest has closed and its `deactivate` has run by the time its
     * contributions read as disabled. From then on no new workflow or run may
     * use its actions. A run that had already started still executes them,
     * because it finishes the plan it froze when it started.
     *
     * This is the one change allowed for a plugin that needs a restart,
     * because turning it off is how to deal with parts a failed teardown left
     * running.
     */
    disable: (id: string): Effect.Effect<PluginDetail, PluginWriteError> =>
      Effect.gen(function* () {
        yield* requireGrant("plugin.disable");
        return yield* host.serialized(
          Effect.gen(function* () {
            const detail = yield* readMovablePluginOrFail(id);
            if (!detail.enabled) return detail;
            yield* host.stop(id);
            yield* writeLifecycleChange(id, "plugin.disabled", (at) =>
              repository.setEnabled(id, false, at),
            );
            return yield* readPluginOrFail(id);
          }),
        );
      }),

    /**
     * Stores a config and restarts the plugin with it. There is no live
     * reconfigure, so a plugin never sees its config change while it runs.
     * The config is validated before anything is stopped or written, so an
     * invalid form leaves a running plugin running.
     */
    configure: (
      id: string,
      input: PluginConfigureInput,
    ): Effect.Effect<PluginDetail, PluginWriteError> =>
      Effect.gen(function* () {
        yield* requireGrant("plugin.configure");
        const { config } = yield* Effect.mapError(
          decodeConfigure(input),
          createDecodeValidationError,
        );
        return yield* host.serialized(
          Effect.gen(function* () {
            yield* readRestartablePluginOrFail(id);
            yield* host.validate(id, config);
            const stopped = yield* host.stop(id);
            yield* writeLifecycleChange(
              id,
              "plugin.configured",
              (at) => repository.setConfig(id, config, at),
              stopped ? refreshPlugin(id) : Effect.void,
            );
            return yield* readPluginOrFail(id);
          }),
        );
      }),

    /**
     * Stores the user's Intake choices for the plugin, replacing the earlier
     * ones, and returns the value in effect at the plugin's level for every
     * kind. An entry equal to the plugin's default is dropped. Fails with
     * `not_found` for a plugin this binary does not include. Fails with
     * `validation`, and stores nothing, when a kind is not one the plugin
     * declares, or when the plugin did not load and so declares nothing.
     *
     * The plugin keeps running and is not reloaded, because only the core
     * reads these settings. The change reaches new events at once.
     */
    updateIntake: (
      id: string,
      input: PluginUpdateIntakeInput,
    ): Effect.Effect<IntakeSettings, PluginWriteError> =>
      Effect.gen(function* () {
        yield* requireGrant("plugin.updateIntake");
        const { intake } = yield* Effect.mapError(
          decodeUpdateIntake(input),
          createDecodeValidationError,
        );
        if (Option.isNone(yield* host.status(id))) {
          return yield* Effect.fail(createPluginNotFoundError(id));
        }
        if (!(yield* host.isRegistered(id))) {
          return yield* Effect.fail(createPluginNotLoadedError(id));
        }
        // The level below a plugin's choices is the defaults its code declares.
        // They are fixed for this process, so no concurrent write can change
        // them between this check and the write.
        const defaults = yield* host.readDefaultIntakeSettings(id);
        const stored = yield* normalizeIntakeOverrides(intake, defaults);
        yield* writePluginChange(id, "plugin.intakeUpdated", (at) =>
          repository.setIntake(id, stored, at),
        );
        return yield* host.readPluginIntakeSettings(id, stored);
      }),

    retry: (id: string): Effect.Effect<PluginDetail, PluginWriteError> =>
      Effect.gen(function* () {
        yield* requireGrant("plugin.retry");
        return yield* host.serialized(
          Effect.gen(function* () {
            const detail = yield* readRestartablePluginOrFail(id);
            if (detail.status._tag !== "errored") {
              const message = `the plugin ${id} is not errored, so there is nothing to retry`;
              return yield* Effect.fail(createValidationError([{ path: [], message }], message));
            }
            yield* writeLifecycleChange(id, "plugin.retried", () => Effect.void, refreshPlugin(id));
            return yield* readPluginOrFail(id);
          }),
        );
      }),

    /**
     * Deletes everything a plugin stored and restarts it. Also allowed while
     * the plugin is inactive or errored, because leftover state is a likely
     * cause of either.
     *
     * The state of the plugin's Connections goes too. Stopping the plugin has
     * closed their ingest handles, and the controller daemon opens them again
     * once the plugin is active, so each starts from now.
     */
    resetState: (id: string): Effect.Effect<PluginDetail, PluginWriteError> =>
      Effect.gen(function* () {
        yield* requireGrant("plugin.resetState");
        return yield* host.serialized(
          Effect.gen(function* () {
            yield* readRestartablePluginOrFail(id);
            const stopped = yield* host.stop(id);
            yield* writeLifecycleChange(
              id,
              "plugin.stateReset",
              () => Effect.andThen(repository.kvWipe(id), connectionState.wipePluginState(id)),
              stopped ? refreshPlugin(id) : Effect.void,
            );
            return yield* readPluginOrFail(id);
          }),
        );
      }),
  };
});

export class Plugins extends Context.Service<Plugins, Effect.Success<typeof make>>()(
  "hercule/controller/plugins/Plugins",
) {}

export const PluginsLayer: Layer.Layer<
  Plugins,
  never,
  SqlClient.SqlClient | PluginHost | AuditLog | PluginObserver
> = Layer.effect(Plugins)(make);
