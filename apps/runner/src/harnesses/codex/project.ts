import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { SessionSpec } from "@hercule/protocol";
import type { Rpc, RpcError } from "./rpc";
import type { ConfigReadParams, JsonValue } from "./types";

/**
 * Stops Codex searching above a scratch directory. An empty marker list alone
 * still lets a writable thread save trust for an enclosing Git repository.
 */
export const buildScratchOverrides = (cwd: string): string[] => [
  "-c",
  "project_root_markers=[]",
  "-c",
  `projects={${JSON.stringify(cwd)}={trust_level="untrusted"}}`,
];

/**
 * What Hercule reads of a `config/read` reply: every layer of Codex's
 * configuration, with its source and its own settings. `layers` is `null`
 * when Codex was not asked for layers. A layer Codex found but does not use
 * yet, such as a project's `.codex/config.toml` that is not trusted, is
 * listed with its settings all the same.
 *
 * `layers` is never empty in a real reply: Codex 0.171 lists at least its
 * session flags, the user's `config.toml` (with empty settings when the file
 * does not exist) and the system one. An empty list is therefore not "no layer
 * sets anything" but a reply Hercule does not understand.
 */
const ConfigReadReply = Schema.Struct({
  layers: Schema.NonEmptyArray(
    Schema.Struct({
      name: Schema.Struct({
        type: Schema.String,
        file: Schema.optional(Schema.String),
        dotCodexFolder: Schema.optional(Schema.String),
      }),
      config: Schema.Record(Schema.String, Schema.Unknown),
      disabledReason: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ),
});

export type ConfigLayer = (typeof ConfigReadReply.Type)["layers"][number];

/** Shares one view of the project between trust and MCP name checks. */
export const readConfigLayers = (rpc: Rpc, cwd: string | null) =>
  Effect.gen(function* () {
    const reply = yield* rpc.request("config/read", {
      cwd,
      includeLayers: true,
    } satisfies ConfigReadParams);
    const settings = yield* Schema.decodeUnknownEffect(ConfigReadReply)(reply).pipe(
      Effect.mapError(() => ({ message: "its reply to config/read was not understood" })),
    );
    return settings.layers;
  });

const Projects = Schema.Record(
  Schema.String,
  Schema.Struct({ trust_level: Schema.optionalKey(Schema.Literals(["trusted", "untrusted"])) }),
);
const Unmanaged = Schema.Struct({ requirements: Schema.Null });

interface WorktreeDecision {
  readonly config: Record<string, JsonValue>;
  readonly warning?: string;
}

/**
 * Scopes Codex's automatic trust for a writable checkout to this thread.
 * For a linked worktree Codex otherwise saves the main checkout as trusted
 * and loads every sibling's project config even in read-only sessions.
 */
export const readWorktreeConfig = (
  rpc: Rpc,
  readLayers: Effect.Effect<ReadonlyArray<ConfigLayer>, RpcError>,
  cwd: string | null,
  spec: SessionSpec,
): Effect.Effect<WorktreeDecision | undefined, RpcError> =>
  Effect.gen(function* () {
    if (cwd === null || spec.workspaceId === null) return;
    const checkout = yield* Effect.try({
      try: () => {
        // Multi-checkout workspaces use an empty .git file as a boundary.
        const marker = lstatSync(join(cwd, ".git"), { throwIfNoEntry: false });
        return marker?.isFile() && marker.size > 0 ? realpathSync(cwd) : undefined;
      },
      catch: () => ({ message: "Could not check the Codex working directory." }),
    });
    if (checkout === undefined) return;
    const layers = yield* readLayers;
    // A project cannot opt itself into trust through its own config.
    for (const { name, config } of layers) {
      if (name.type === "project") continue;
      const projects = config["projects"];
      if (Schema.is(Projects)(projects) && projects[checkout]?.trust_level !== undefined) return;
    }
    const project = layers.find(({ name }) => name.type === "project");
    // Match Codex's writable start only for an actual project layer, never
    // an explicit denial. Unknown reasons and managed policies fail closed.
    let warning: string | undefined;
    let trusted = false;
    if (
      spec.accessMode !== "approval-required" &&
      project !== undefined &&
      (project.disabledReason == null ||
        project.disabledReason.startsWith(
          "To load project-local config, hooks, and exec policies, add ",
        ))
    ) {
      const policy = yield* rpc.request("configRequirements/read", {});
      trusted = Schema.is(Unmanaged)(policy);
      if (!trusted) {
        warning =
          "Codex has managed requirements. Hercule left this worktree’s project configuration disabled because it could not verify write access. An explicit Codex trust setting for this checkout takes precedence.";
      }
    }
    return {
      config: { projects: { [checkout]: { trust_level: trusted ? "trusted" : "untrusted" } } },
      ...(warning === undefined ? {} : { warning }),
    };
  });
