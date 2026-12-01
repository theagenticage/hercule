/**
 * Tests that a recorded checkout keeps its identity across a reboot, while a
 * repository replaced at the recorded path is still refused.
 *
 * macOS renumbers an APFS volume's device at every boot, so a registry that
 * recorded `<device>:<inode>` stopped matching every Git directory after a
 * reboot although nothing on disk changed. The registry now records the inode
 * alone and drops the device from records written the old way.
 */
import {
  existsSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import { afterAll, describe, expect, it } from "vitest";
import {
  buildCheckout,
  buildProvisionFrame,
  cleanTemporaries,
  createId,
  createTemporaryDir,
  makeRemote,
  makeTestWorkspaces,
  runGitOrThrow,
} from "./testing";
import { makeRegistry } from "./registry";

afterAll(cleanTemporaries);

type RecordedIdentity = { commonDirectoryIdentity?: string };
type RecordedWorkspace = { checkouts: Array<RecordedIdentity> };
type RegistryFile = {
  workspaces: Array<RecordedWorkspace>;
  repositories: Array<RecordedIdentity>;
  removals?: Array<{ workspace?: RecordedWorkspace }>;
};

const listRecordedIdentities = (registry: RegistryFile): Array<RecordedIdentity> => [
  ...[
    ...registry.workspaces,
    ...(registry.removals ?? []).flatMap((removal) =>
      removal.workspace === undefined ? [] : [removal.workspace],
    ),
  ].flatMap((workspace) => workspace.checkouts),
  ...registry.repositories,
];

const readRecordedIdentities = (storageDir: string): Array<string | undefined> =>
  listRecordedIdentities(
    JSON.parse(readFileSync(join(storageDir, "workspaces.json"), "utf8")) as RegistryFile,
  ).map((record) => record.commonDirectoryIdentity);

/**
 * Rewrites every recorded identity as an older runner wrote it,
 * `<device>:<inode>`, with a device number the storage's volume does not have
 * now, as after a reboot that renumbered it.
 */
const recordLegacyIdentities = (storageDir: string): void => {
  const path = join(storageDir, "workspaces.json");
  const registry = JSON.parse(readFileSync(path, "utf8")) as RegistryFile;
  const deviceBeforeReboot = String(statSync(storageDir).dev + 1);
  for (const record of listRecordedIdentities(registry))
    if (record.commonDirectoryIdentity !== undefined)
      record.commonDirectoryIdentity = `${deviceBeforeReboot}:${record.commonDirectoryIdentity}`;
  writeFileSync(path, JSON.stringify(registry));
};

const hasDevice = (identities: ReadonlyArray<string | undefined>): boolean =>
  identities.some((identity) => identity?.includes(":"));

const createAdoptedPrimary = async () => {
  const remote = makeRemote();
  const world = createTemporaryDir("hercule-identity-world-");
  const path = join(realpathSync(world), "checkout");
  runGitOrThrow(world, "clone", remote.url, path);
  const remoteUrl = `https://fixture.invalid/acme/${createId()}`;
  runGitOrThrow(path, "remote", "set-url", "origin", remoteUrl);
  const storageDir = createTemporaryDir("hercule-identity-home-");
  const resourceId = createId();
  const primary = {
    ...buildProvisionFrame({
      kind: "primary",
      checkouts: [buildCheckout({ resourceId, remote: remoteUrl })],
    }),
    attachment: { path, remoteName: "origin" },
  };
  const manager = makeTestWorkspaces({ storageDir });
  const report = await Effect.runPromise(manager.provision(primary));
  expect(report.status, report.message).toBe("ready");
  const buildDerivedFrame = () =>
    buildProvisionFrame({
      kind: "ephemeral",
      checkouts: [
        {
          ...buildCheckout({ resourceId, remote: remoteUrl, branch: `derived-${createId()}` }),
          repositoryWorkspaceId: primary.workspaceId,
          startingRevision: { kind: "current" },
        },
      ],
    });
  const derived = buildDerivedFrame();
  expect((await Effect.runPromise(manager.provision(derived))).status).toBe("ready");
  return { world, path, storageDir, primary, derived, buildDerivedFrame };
};

describe("a checkout's identity across a reboot", () => {
  it("records the Git directory's inode without the device number", async () => {
    const { path, storageDir } = await createAdoptedPrimary();
    const inode = String(
      statSync(
        realpathSync(
          runGitOrThrow(path, "rev-parse", "--path-format=absolute", "--git-common-dir"),
        ),
      ).ino,
    );

    expect(readRecordedIdentities(storageDir)).toEqual([inode, inode, inode]);
  });

  it("keeps an adopted checkout and its worktrees usable when an older record names a renumbered device", async () => {
    const { storageDir, primary, derived, buildDerivedFrame } = await createAdoptedPrimary();
    recordLegacyIdentities(storageDir);
    const restarted = makeTestWorkspaces({ storageDir });

    expect(Effect.runSync(restarted.resolve(primary.workspaceId))).toBeDefined();
    expect(await Effect.runPromise(restarted.inspect(primary.workspaceId))).toMatchObject({
      status: "ready",
      available: true,
      derivedWorkspaceIds: [derived.workspaceId],
    });
    const next = await Effect.runPromise(restarted.provision(buildDerivedFrame()));
    expect(next.status, next.message).toBe("ready");
    const disposed = await Effect.runPromise(
      restarted.dispose({ _tag: "workspaceDispose", workspaceId: derived.workspaceId }),
    );
    expect(disposed.status, disposed.message).toBe("deleted");
    const reattached = await Effect.runPromise(restarted.provision(primary));
    expect(reattached.status, reattached.message).toBe("ready");
    // The next write stores the healed form, so the old device is gone from the file.
    expect(hasDevice(readRecordedIdentities(storageDir))).toBe(false);
  });

  it("finishes a removal an older runner left pending", async () => {
    const { storageDir, derived } = await createAdoptedPrimary();
    const registry = makeRegistry(storageDir);
    const snapshot = Effect.runSync(registry.held(derived.workspaceId))!;
    Effect.runSync(
      registry.recordRemoval({
        workspaceId: derived.workspaceId,
        instruction: { _tag: "workspaceDispose", workspaceId: derived.workspaceId },
        phase: "pending",
        workspace: snapshot,
      }),
    );
    recordLegacyIdentities(storageDir);
    expect(hasDevice(readRecordedIdentities(storageDir))).toBe(true);

    const disposed = await Effect.runPromise(
      makeTestWorkspaces({ storageDir }).dispose({
        _tag: "workspaceDispose",
        workspaceId: derived.workspaceId,
      }),
    );

    expect(disposed.status, disposed.message).toBe("deleted");
    expect(existsSync(snapshot.root)).toBe(false);
  });

  it("keeps a managed repository usable when an older record names a renumbered device", async () => {
    const remote = makeRemote();
    const storageDir = createTemporaryDir("hercule-identity-managed-home-");
    const resourceId = createId();
    const buildFrame = () =>
      buildProvisionFrame({
        kind: "ephemeral",
        checkouts: [
          buildCheckout({ resourceId, remote: remote.url, branch: `work-${createId()}` }),
        ],
      });
    const first = buildFrame();
    expect(
      (await Effect.runPromise(makeTestWorkspaces({ storageDir }).provision(first))).status,
    ).toBe("ready");
    expect(hasDevice(readRecordedIdentities(storageDir))).toBe(false);
    recordLegacyIdentities(storageDir);
    const restarted = makeTestWorkspaces({ storageDir });

    expect(Effect.runSync(restarted.resolve(first.workspaceId))).toBeDefined();
    const next = await Effect.runPromise(restarted.provision(buildFrame()));
    expect(next.status, next.message).toBe("ready");
    const disposed = await Effect.runPromise(
      restarted.dispose({ _tag: "workspaceDispose", workspaceId: first.workspaceId }),
    );
    expect(disposed.status, disposed.message).toBe("deleted");
    expect(hasDevice(readRecordedIdentities(storageDir))).toBe(false);
  });

  it("still refuses a repository replaced at the recorded path, and logs why", async () => {
    const { world, path, storageDir, primary } = await createAdoptedPrimary();
    recordLegacyIdentities(storageDir);
    const remoteUrl = runGitOrThrow(path, "remote", "get-url", "origin");
    renameSync(path, `${path}.original`);
    runGitOrThrow(world, "clone", makeRemote().url, path);
    runGitOrThrow(path, "remote", "set-url", "origin", remoteUrl);
    const warnings: Array<string> = [];
    const collecting = Logger.make<unknown, void>(({ logLevel, message }) => {
      if (logLevel === "Warn") warnings.push(String(message));
    });
    const restarted = makeTestWorkspaces({ storageDir });

    const report = await Effect.runPromise(
      restarted.inspect(primary.workspaceId).pipe(Effect.provide(Logger.layer([collecting]))),
    );

    expect(report).toMatchObject({ status: "failed", available: false });
    // One inspection logs the reason once, not once per internal check.
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(
      `Workspace ${primary.workspaceId} is unavailable: checkout ${path} no longer matches its record, because the Git directory ${join(path, ".git")} was replaced`,
    );
  });
});
