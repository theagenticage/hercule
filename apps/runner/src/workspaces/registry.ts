/**
 * Records runner-local workspace paths and durable preparation outcomes.
 * Legacy entries retain their paths without repeating setup. Invalid registry
 * state requires recovery rather than permitting recreation of existing files.
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join as joinPath } from "node:path";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import {
  StorageId,
  WorkspaceKind,
  WorkspaceProvision,
  WorkspaceReport,
  StartingRevision,
  CheckoutForm,
  WorkspaceRemoval,
  WorkspaceOwnership,
  RepositoryMode,
} from "@hercule/protocol";

const RegisteredCheckout = Schema.Struct({
  checkoutId: StorageId,
  resourceId: StorageId,
  remote: Schema.String,
  path: Schema.String,
  commonDirectory: Schema.optionalKey(Schema.String),
  commonDirectoryIdentity: Schema.optionalKey(Schema.String),
  remoteName: Schema.optionalKey(Schema.String),
  sourceRoot: Schema.optionalKey(Schema.String),
  canonicalRoot: Schema.optionalKey(Schema.String),
  startingRevision: Schema.optionalKey(Schema.NullOr(StartingRevision)),
  baseCommit: Schema.optionalKey(Schema.NullOr(Schema.String)),
  form: Schema.optionalKey(CheckoutForm),
});

/** One checkout, as the registry records it. */
export type RegisteredCheckout = Schema.Schema.Type<typeof RegisteredCheckout>;

const Preparation = Schema.Union([
  Schema.Struct({
    phase: Schema.Literals(["creating", "preparing"]),
    instruction: WorkspaceProvision,
  }),
  Schema.Struct({
    phase: Schema.Literal("terminal"),
    instruction: WorkspaceProvision,
    report: WorkspaceReport,
  }),
]);

const RegisteredWorkspace = Schema.Struct({
  workspaceId: StorageId,
  kind: WorkspaceKind,
  /** The workspace's directory. For a primary this is the checkout's own directory. */
  root: Schema.String,
  checkouts: Schema.Array(RegisteredCheckout),
  preparation: Schema.optionalKey(Preparation),
  ownership: Schema.optionalKey(WorkspaceOwnership),
  /** Availability is observed separately from the immutable preparation result. */
  available: Schema.optionalKey(Schema.Boolean),
});

export type RegisteredWorkspace = Schema.Schema.Type<typeof RegisteredWorkspace>;

const RepositorySelection = Schema.Struct({
  resourceId: StorageId,
  mode: RepositoryMode,
  commonDirectory: Schema.NullOr(Schema.String),
  commonDirectoryIdentity: Schema.optionalKey(Schema.String),
  sourceRoot: Schema.NullOr(Schema.String),
  primaryWorkspaceId: Schema.NullOr(StorageId),
  remoteName: Schema.String,
});

export type RepositorySelection = Schema.Schema.Type<typeof RepositorySelection>;

const Removal = Schema.Struct({
  workspaceId: StorageId,
  instruction: WorkspaceRemoval,
  phase: Schema.Literals(["pending", "terminal"]),
  workspace: Schema.optionalKey(RegisteredWorkspace),
  report: Schema.optionalKey(WorkspaceReport),
});

export type Removal = Schema.Schema.Type<typeof Removal>;

const RegistryState = Schema.Struct({
  version: Schema.Literal(1),
  workspaces: Schema.Array(RegisteredWorkspace),
  repositories: Schema.Array(RepositorySelection),
  removals: Schema.optionalKey(Schema.Array(Removal)),
});

type RegistryState = Schema.Schema.Type<typeof RegistryState>;

const decodeRegistry = Schema.decodeUnknownResult(RegistryState);

/**
 * Returns a copy of the record whose Git directory identity no longer carries
 * the device number older runners recorded as `<device>:<inode>`. A record
 * whose identity is already an inode number, or that has none, is returned
 * unchanged.
 *
 * The device number changes across reboots on macOS and on some Linux
 * filesystems, so the inode alone is what `readDirectoryIdentity` compares
 * with. Healing on read lets a runner upgrade with its existing workspaces
 * intact; the next registry write stores the healed form.
 */
const removeLegacyDeviceFromRecord = <T extends { readonly commonDirectoryIdentity?: string }>(
  record: T,
): T =>
  record.commonDirectoryIdentity === undefined
    ? record
    : {
        ...record,
        commonDirectoryIdentity: record.commonDirectoryIdentity.slice(
          record.commonDirectoryIdentity.lastIndexOf(":") + 1,
        ),
      };

const healWorkspace = (workspace: RegisteredWorkspace): RegisteredWorkspace => ({
  ...workspace,
  checkouts: workspace.checkouts.map(removeLegacyDeviceFromRecord),
});

const healRegistry = (state: RegistryState): RegistryState => ({
  ...state,
  workspaces: state.workspaces.map(healWorkspace),
  repositories: state.repositories.map(removeLegacyDeviceFromRecord),
  ...(state.removals === undefined
    ? {}
    : {
        removals: state.removals.map((removal) =>
          removal.workspace === undefined
            ? removal
            : { ...removal, workspace: healWorkspace(removal.workspace) },
        ),
      }),
});

/**
 * Checks that the workspace root and every checkout directory in the entry
 * still exist. A workspace whose directory was removed cannot have a session
 * placed in it, and cannot be reported as ready. Every caller uses this one
 * check, so they all agree on what counts as still there.
 */
export const isStillOnDisk = (entry: RegisteredWorkspace): boolean =>
  existsSync(entry.root) && entry.checkouts.every((one) => existsSync(one.path));

const buildRegistryPath = (storageDir: string): string => joinPath(storageDir, "workspaces.json");

/**
 * Reads valid registry entries. Only a missing file represents an empty
 * registry. Fails on unreadable content so no existing files can be recreated
 * from an incomplete account of the runner's workspaces.
 */
const readRegistry = (storageDir: string): RegistryState => {
  let content: string;
  try {
    content = readFileSync(buildRegistryPath(storageDir), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { version: 1, workspaces: [], repositories: [] };
    throw new Error(
      "Cannot read the workspace registry. Restore its readable contents before provisioning.",
      { cause: error },
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    throw new Error(
      "The workspace registry is invalid. Restore a valid registry before provisioning.",
      { cause: error },
    );
  }
  const decoded = decodeRegistry(
    Array.isArray(parsed) ? { version: 1, workspaces: parsed, repositories: [] } : parsed,
  );
  if (Result.isFailure(decoded))
    throw new Error(
      "The workspace registry contains invalid state. Restore a valid registry before provisioning.",
      { cause: decoded.failure },
    );
  return healRegistry(decoded.success);
};

/**
 * Writes the registry to a new temporary file and renames it over the old one,
 * the same way `runner.json` is written. A half-written registry would lose
 * every workspace on the runner at once.
 */
const writeRegistry = (storageDir: string, state: RegistryState): void => {
  const path = buildRegistryPath(storageDir);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
};

export interface Registry {
  readonly all: () => Effect.Effect<ReadonlyArray<RegisteredWorkspace>, Error>;
  readonly readRemoval: (workspaceId: string) => Effect.Effect<Removal | undefined, Error>;
  /** Records removal intent or its terminal result before acknowledging it. */
  readonly recordRemoval: (removal: Removal) => Effect.Effect<void, Error>;
  readonly selectedRepository: (
    resourceId: string,
  ) => Effect.Effect<RepositorySelection | undefined, Error>;
  readonly selectRepository: (selection: RepositorySelection) => Effect.Effect<void, Error>;
  readonly held: (workspaceId: string) => Effect.Effect<RegisteredWorkspace | undefined, Error>;
  /** Returns this runner's primary for a resource, used as the .workspaceinclude source. */
  readonly primaryOf: (resourceId: string) => Effect.Effect<RegisteredWorkspace | undefined, Error>;
  readonly update: (
    change: (entries: ReadonlyArray<RegisteredWorkspace>) => ReadonlyArray<RegisteredWorkspace>,
  ) => Effect.Effect<void, Error>;
}

export const makeRegistry = (storageDir: string): Registry => {
  // The read, change and atomic write finish under one permit, so concurrent updates cannot lose receipts.
  const writes = Semaphore.makeUnsafe(1);
  const readState = Effect.try({
    try: () => readRegistry(storageDir),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
  const updateState = (
    change: (state: RegistryState) => RegistryState,
  ): Effect.Effect<void, Error> =>
    writes.withPermits(1)(
      Effect.try({
        try: () => writeRegistry(storageDir, change(readRegistry(storageDir))),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      }),
    );
  return {
    all: () => Effect.map(readState, (state) => state.workspaces),
    readRemoval: (workspaceId) =>
      Effect.map(readState, (state) =>
        state.removals?.find((held) => held.workspaceId === workspaceId),
      ),
    recordRemoval: (removal) =>
      updateState((state) => ({
        ...state,
        removals: [
          ...(state.removals ?? []).filter((held) => held.workspaceId !== removal.workspaceId),
          removal,
        ],
        workspaces:
          removal.report?.status === "deleted"
            ? state.workspaces.filter((held) => held.workspaceId !== removal.workspaceId)
            : state.workspaces,
      })),
    selectedRepository: (resourceId) =>
      Effect.map(readState, (state) =>
        state.repositories.find((selection) => selection.resourceId === resourceId),
      ),
    selectRepository: (selection) =>
      updateState((state) => ({
        ...state,
        repositories: [
          ...state.repositories.filter((held) => held.resourceId !== selection.resourceId),
          selection,
        ],
      })),
    held: (workspaceId) =>
      Effect.map(readState, (state) => {
        const removal = state.removals?.find((held) => held.workspaceId === workspaceId);
        return removal?.phase === "pending" || removal?.report?.status === "deleted"
          ? undefined
          : state.workspaces.find((entry) => entry.workspaceId === workspaceId);
      }),
    primaryOf: (resourceId) =>
      Effect.map(readState, (state) =>
        state.workspaces.find(
          (entry) =>
            entry.kind === "primary" &&
            !state.removals?.some(
              (removal) => removal.workspaceId === entry.workspaceId && removal.phase === "pending",
            ) &&
            (entry.preparation === undefined ||
              (entry.preparation.phase === "terminal" &&
                entry.preparation.report.status === "ready")) &&
            isStillOnDisk(entry) &&
            entry.checkouts.some((checkout) => checkout.resourceId === resourceId),
        ),
      ),
    update: (change) =>
      updateState((state) => ({ ...state, workspaces: change(state.workspaces) })),
  };
};
