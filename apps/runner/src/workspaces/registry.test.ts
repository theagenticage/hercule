import { makeTestWorkspaces } from "./testing";
import * as Effect from "effect/Effect";
/**
 * Tests that the runner still knows where its workspaces are after it restarts.
 *
 * The controller stores no paths, so this registry is the only record of a
 * workspace's directory. A runner that lost it would strand the user's work on
 * its own disk.
 */
import { readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import {
  buildCheckout,
  cleanTemporaries,
  runGitOrThrow,
  createId,
  makeRemote,
  buildProvisionFrame,
  createTemporaryDir,
} from "./testing";

afterAll(cleanTemporaries);

const createStorageDir = (): string => createTemporaryDir("hercule-storage-");

describe("resolving a workspace", () => {
  it("finds an ephemeral workspace and its checkouts after a restart", async () => {
    const remote = makeRemote();
    const storageDir = createStorageDir();
    const workspaceId = createId();
    const resourceId = createId();
    const checkoutId = createId();
    await Effect.runPromise(
      makeTestWorkspaces({ storageDir }).provision(
        buildProvisionFrame({
          workspaceId,
          kind: "ephemeral",
          checkouts: [
            buildCheckout({
              checkoutId,
              resourceId,
              remote: remote.url,
              branch: "hercule/run-1a1a1a1a",
            }),
          ],
        }),
      ),
    );

    // A second instance over the same storage: the daemon after a restart.
    const resolved = Effect.runSync(makeTestWorkspaces({ storageDir }).resolve(workspaceId));

    const directory = join(storageDir, "workspaces", workspaceId);
    expect(resolved?.root).toBe(directory);
    // A single-repo ephemeral workspace runs in the checkout itself, not above it.
    expect(resolved?.cwd).toBe(directory);
    const commonDirectory = realpathSync(
      runGitOrThrow(directory, "rev-parse", "--path-format=absolute", "--git-common-dir"),
    );
    expect(resolved?.checkouts).toEqual([
      {
        checkoutId,
        resourceId,
        remote: remote.url,
        path: directory,
        canonicalRoot: realpathSync(directory),
        commonDirectory,
        commonDirectoryIdentity: String(statSync(commonDirectory).ino),
        sourceRoot: commonDirectory,
        remoteName: "origin",
        startingRevision: { kind: "remote" },
        baseCommit: runGitOrThrow(remote.work, "rev-parse", "HEAD"),
        form: "worktree",
      },
    ]);
  });

  it("runs a multi-repo ephemeral workspace in the root above its repositories", async () => {
    const web = makeRemote();
    const api = makeRemote();
    const storageDir = createStorageDir();
    const workspaceId = createId();
    await Effect.runPromise(
      makeTestWorkspaces({ storageDir }).provision(
        buildProvisionFrame({
          workspaceId,
          kind: "ephemeral",
          checkouts: [
            buildCheckout({
              resourceId: createId(),
              remote: web.url,
              subdirectory: "web",
              branch: "hercule/run-2b2b2b2b",
            }),
            buildCheckout({
              resourceId: createId(),
              remote: api.url,
              subdirectory: "api",
              branch: "hercule/run-2b2b2b2b",
            }),
          ],
        }),
      ),
    );

    const resolved = Effect.runSync(makeTestWorkspaces({ storageDir }).resolve(workspaceId));

    const root = join(storageDir, "workspaces", workspaceId);
    expect(resolved?.cwd).toBe(root);
    expect(resolved?.checkouts.map((one) => one.path)).toEqual([
      join(root, "web"),
      join(root, "api"),
    ]);
  });

  // A primary is Hercule's own clone in the runner's storage directory.
  it("runs a primary in the clone it made for the repository", async () => {
    const remote = makeRemote();
    const storageDir = createStorageDir();
    const workspaceId = createId();
    const resourceId = createId();
    await Effect.runPromise(
      makeTestWorkspaces({ storageDir }).provision(
        buildProvisionFrame({
          workspaceId,
          kind: "primary",
          checkouts: [buildCheckout({ resourceId, remote: remote.url })],
        }),
      ),
    );

    const resolved = Effect.runSync(makeTestWorkspaces({ storageDir }).resolve(workspaceId));

    const directory = join(storageDir, "primaries", workspaceId);
    expect(resolved?.cwd).toBe(directory);
    expect(resolved?.root).toBe(directory);
  });

  it("returns undefined for a workspace the runner does not have", () => {
    expect(
      Effect.runSync(makeTestWorkspaces({ storageDir: createStorageDir() }).resolve(createId())),
    ).toBeUndefined();
  });
});

describe("provisioning a workspace this runner already has", () => {
  it("keeps a legacy ready working copy without running a new setup instruction", async () => {
    const remote = makeRemote();
    const storageDir = createStorageDir();
    const frame = buildProvisionFrame({
      kind: "primary",
      checkouts: [buildCheckout({ resourceId: createId(), remote: remote.url })],
    });
    const manager = makeTestWorkspaces({ storageDir });
    await Effect.runPromise(manager.provision(frame));
    const root = Effect.runSync(manager.resolve(frame.workspaceId))!.root;
    writeFileSync(join(root, "unfinished.txt"), "keep my work");
    const registryPath = join(storageDir, "workspaces.json");
    const entries = (
      JSON.parse(readFileSync(registryPath, "utf8")) as {
        workspaces: Array<{ preparation?: unknown }>;
      }
    ).workspaces;
    for (const entry of entries) delete entry.preparation;
    writeFileSync(registryPath, JSON.stringify(entries));
    const report = await Effect.runPromise(
      makeTestWorkspaces({ storageDir }).provision({
        ...frame,
        checkouts: frame.checkouts.map((checkout) => ({
          ...checkout,
          setupCommand: "echo should-not-run > setup-reran; exit 7",
        })),
      }),
    );
    expect(report.status, report.message).toBe("ready");
    expect(readFileSync(join(root, "unfinished.txt"), "utf8")).toBe("keep my work");
    expect(runGitOrThrow(root, "status", "--porcelain")).toBe("?? unfinished.txt");
  });

  it("reports it again instead of creating it again", async () => {
    const remote = makeRemote();
    const storageDir = createStorageDir();
    const workspaceId = createId();
    const resourceId = createId();
    const frame = buildProvisionFrame({
      workspaceId,
      kind: "ephemeral",
      checkouts: [
        buildCheckout({ resourceId, remote: remote.url, branch: "hercule/run-3c3c3c3c" }),
      ],
    });
    const workspaces = makeTestWorkspaces({ storageDir });
    const first = await Effect.runPromise(workspaces.provision(frame));
    const directory = join(storageDir, "workspaces", workspaceId);
    writeFileSync(join(directory, "work-in-progress.txt"), "the agent's work\n");

    const again = await Effect.runPromise(makeTestWorkspaces({ storageDir }).provision(frame));

    expect(again.status).toBe("ready");
    expect(again.checkouts?.[0]?.branch).toBe(first.checkouts?.[0]?.branch);
    // A repeated frame must never throw the work in the workspace away.
    expect(runGitOrThrow(directory, "status", "--porcelain")).toContain("work-in-progress.txt");
  });

  /**
   * The registry is written when provisioning finishes, so a frame that
   * arrives while the first provisioning is still cloning would find no entry
   * and provision a second time. That would fail on the branch the first had
   * just created, and tear down what it found. The second call must wait for
   * the first and return the same report.
   */
  it("returns the report of the provisioning in progress instead of provisioning twice", async () => {
    const remote = makeRemote();
    const storageDir = createStorageDir();
    const workspaceId = createId();
    const frame = buildProvisionFrame({
      workspaceId,
      kind: "ephemeral",
      checkouts: [
        buildCheckout({
          resourceId: createId(),
          remote: remote.url,
          branch: "hercule/run-1d1d1d1d",
        }),
      ],
    });
    const workspaces = makeTestWorkspaces({ storageDir });

    // Both calls start before either returns, like a frame resent to the same runner.
    const [first, second] = await Promise.all([
      Effect.runPromise(workspaces.provision(frame)),
      Effect.runPromise(workspaces.provision(frame)),
    ]);

    expect(first.status, first.message ?? "").toBe("ready");
    expect(second).toEqual(first);
    const directory = join(storageDir, "workspaces", workspaceId);
    expect(runGitOrThrow(directory, "rev-parse", "--abbrev-ref", "HEAD")).toBe(
      "hercule/run-1d1d1d1d",
    );
  });
});

describe("a workspace whose directory is gone", () => {
  it("cannot be resolved, and is reported failed instead of ready", async () => {
    const remote = makeRemote();
    const storageDir = createStorageDir();
    const workspaceId = createId();
    const frame = buildProvisionFrame({
      workspaceId,
      kind: "ephemeral",
      checkouts: [
        buildCheckout({
          resourceId: createId(),
          remote: remote.url,
          branch: "hercule/run-5e5e0000",
        }),
      ],
    });
    await Effect.runPromise(makeTestWorkspaces({ storageDir }).provision(frame));
    // Somebody cleaned up their disk, or a temporary directory was swept.
    rmSync(join(storageDir, "workspaces", workspaceId), { recursive: true, force: true });

    // A session placed here would start in a directory that does not exist.
    expect(Effect.runSync(makeTestWorkspaces({ storageDir }).resolve(workspaceId))).toBeUndefined();

    const again = await Effect.runPromise(makeTestWorkspaces({ storageDir }).provision(frame));

    expect(again.status).toBe("failed");
    expect(again.message ?? "").toContain("gone");
    // Its entry is removed, so the next frame for it creates the workspace from scratch.
    expect(Effect.runSync(makeTestWorkspaces({ storageDir }).resolve(workspaceId))).toBeUndefined();
  });
});

describe("reporting a primary after a session ran in it", () => {
  it("re-reads the branch the session left the checkout on, and whether the remote has it", async () => {
    const remote = makeRemote();
    const storageDir = createStorageDir();
    const workspaceId = createId();
    const resourceId = createId();
    const workspaces = makeTestWorkspaces({ storageDir });
    await Effect.runPromise(
      workspaces.provision(
        buildProvisionFrame({
          workspaceId,
          kind: "primary",
          checkouts: [buildCheckout({ resourceId, remote: remote.url })],
        }),
      ),
    );
    const folder = join(storageDir, "primaries", workspaceId);
    // What a session does: it works on a branch of its own.
    runGitOrThrow(folder, "checkout", "-b", "feature/what-the-agent-did");
    // A tag that git would also resolve by the remote-tracking ref's name.
    runGitOrThrow(folder, "tag", "refs/remotes/origin/feature/what-the-agent-did");

    const report = await Effect.runPromise(workspaces.reportAfterSession(workspaceId));

    expect(report?.status).toBe("ready");
    expect(report?.workspaceId).toBe(workspaceId);
    expect(report?.checkouts?.[0]?.branch).toBe("feature/what-the-agent-did");
    expect(report?.checkouts?.[0]?.branches).toEqual([]);
    expect(report?.checkouts?.[0]?.branchOnRemote).toBe(false);
    // An older controller reads this list instead of `branchOnRemote`.
    expect(report?.checkouts?.[0]?.remoteBranches).toEqual([]);

    runGitOrThrow(folder, "checkout", "main");
    const pushed = await Effect.runPromise(workspaces.reportAfterSession(workspaceId));
    expect(pushed?.checkouts?.[0]?.branchOnRemote).toBe(true);
    expect(pushed?.checkouts?.[0]?.remoteBranches).toEqual(["main"]);
  });

  it("returns undefined for a workspace the runner does not have", async () => {
    expect(
      await Effect.runPromise(
        makeTestWorkspaces({ storageDir: createStorageDir() }).reportAfterSession(createId()),
      ),
    ).toBeUndefined();
  });
});
