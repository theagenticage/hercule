/**
 * Tests for removing a workspace whole, the way an archived Thread's workspace
 * and a finished run's workspace are removed:
 *
 * - every file goes, including dependencies, uncommitted work and the files of
 *   a multi-repo root, and every worktree is unregistered from its repository,
 * - a removal that does not discard changes still refuses on those files,
 * - no Git check refuses a removal that discards changes: a checkout whose
 *   repository is unknown or whose binding changed is only warned about, and
 *   a locked worktree or a read-only folder is removed all the same,
 * - the harness files of the archived sessions the removal lists are deleted
 *   afterwards, and a file that stays becomes a warning that a replay repeats.
 */
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { ArchivedSession } from "@hercule/protocol";
import * as Effect from "effect/Effect";
import { afterAll, describe, expect, it } from "vitest";
import type { DeleteArchivedSessionFiles } from "./substrate";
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

afterAll(cleanTemporaries);

/**
 * Provisions a workspace with `count` checkouts, each from its own repository,
 * and fills it with what blocks an ordinary removal: an ignored dependency
 * folder and a modified tracked file in every checkout, and a file at the root
 * of a workspace with several.
 */
const provisionUsedWorkspace = async (
  count: number,
  deleteArchivedSessionFiles: DeleteArchivedSessionFiles = () => Effect.succeed([]),
) => {
  const storageDir = createTemporaryDir("hercule-storage-");
  const workspaceId = createId();
  const workspaces = makeTestWorkspaces({ storageDir, deleteArchivedSessionFiles });
  const resourceIds = Array.from({ length: count }, () => createId());
  await Effect.runPromise(
    workspaces.provision(
      buildProvisionFrame({
        workspaceId,
        kind: "ephemeral",
        checkouts: resourceIds.map((resourceId, at) =>
          buildCheckout({
            resourceId,
            remote: makeRemote().url,
            subdirectory: count === 1 ? null : `repo-${String(at)}`,
            branch: `work-${createId()}`,
          }),
        ),
      }),
    ),
  );
  const root = join(storageDir, "workspaces", workspaceId);
  const checkoutDirs =
    count === 1 ? [root] : resourceIds.map((_, at) => join(root, `repo-${String(at)}`));
  for (const dir of checkoutDirs) {
    const exclude = runGitOrThrow(
      dir,
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      "info/exclude",
    );
    appendFileSync(exclude, "node_modules/\n");
    mkdirSync(join(dir, "node_modules", "left-pad"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "left-pad", "index.js"), "module.exports = 1;\n");
    appendFileSync(join(dir, "README.md"), "uncommitted\n");
  }
  if (count > 1) writeFileSync(join(root, "notes.txt"), "a file at the root\n");
  const caches = resourceIds.map((resourceId) => join(storageDir, "cache", `${resourceId}.git`));
  return { storageDir, workspaces, workspaceId, root, checkoutDirs, caches };
};

describe("removing a workspace whole", () => {
  it("removes dependencies, uncommitted work, and root files when discarding, and refuses otherwise, for 1 or 2 checkouts", async () => {
    for (const count of [1, 2]) {
      const { workspaces, workspaceId, root, checkoutDirs, caches } =
        await provisionUsedWorkspace(count);

      const refused = await Effect.runPromise(
        workspaces.dispose({ _tag: "workspaceDispose", workspaceId }),
      );
      expect(refused.status, `refuse count=${count}`).toBe("failed");
      expect(existsSync(join(checkoutDirs[0]!, "node_modules", "left-pad", "index.js"))).toBe(true);
      expect(existsSync(root)).toBe(true);
      expect(runGitOrThrow(caches[0]!, "worktree", "list")).toContain(checkoutDirs[0]!);

      const deleted = await Effect.runPromise(
        workspaces.dispose({ _tag: "workspaceDispose", workspaceId, discardChanges: true }),
      );
      expect(deleted.status, `delete count=${count}`).toBe("deleted");
      expect(deleted.warnings).toBeUndefined();
      expect(existsSync(root)).toBe(false);
      caches.forEach((cache, at) => {
        expect(runGitOrThrow(cache, "worktree", "list")).not.toContain(checkoutDirs[at]!);
      });
      expect(Effect.runSync(workspaces.resolve(workspaceId))).toBeUndefined();
    }
  });
});

describe("removing a workspace with missing, broken, or mismatched Git repositories", () => {
  const breakCheckout = (storageDir: string, root: string): void => {
    const registryPath = join(storageDir, "workspaces.json");
    const registry = JSON.parse(readFileSync(registryPath, "utf8")) as {
      workspaces: Array<{ checkouts: Array<Record<string, unknown>> }>;
    };
    for (const workspace of registry.workspaces)
      for (const checkout of workspace.checkouts) {
        delete checkout["commonDirectory"];
        delete checkout["commonDirectoryIdentity"];
      }
    writeFileSync(registryPath, JSON.stringify(registry));
    writeFileSync(join(root, ".git"), "gitdir: /nonexistent\n");
  };

  it("refuses without discardChanges and deletes with warnings when discarding", async () => {
    // 1. Repository cache gone.
    {
      const { workspaces, workspaceId, root, caches } = await provisionUsedWorkspace(2);
      caches.forEach((cache) => rmSync(cache, { recursive: true }));

      const refused = await Effect.runPromise(
        workspaces.dispose({ _tag: "workspaceDispose", workspaceId }),
      );
      expect(refused.status, "gone repo refuse").toBe("failed");
      expect(existsSync(root)).toBe(true);

      const deleted = await Effect.runPromise(
        workspaces.dispose({ _tag: "workspaceDispose", workspaceId, discardChanges: true }),
      );
      expect(deleted.status, "gone repo delete").toBe("deleted");
      expect(existsSync(root)).toBe(false);
      expect(deleted.warnings).toHaveLength(2);
      expect(deleted.warnings![0]).toMatch(
        /repository of the checkout at .*repo-0.* could not be found/,
      );
    }

    // 2. Repository cannot be determined.
    {
      const { storageDir, workspaces, workspaceId, root } = await provisionUsedWorkspace(1);
      breakCheckout(storageDir, root);

      const refused = await Effect.runPromise(
        workspaces.dispose({ _tag: "workspaceDispose", workspaceId }),
      );
      expect(refused.status, "broken refuse").toBe("failed");
      expect(refused.message).toMatch(/repository is unavailable/);
      expect(existsSync(join(root, "node_modules"))).toBe(true);

      const deleted = await Effect.runPromise(
        workspaces.dispose({ _tag: "workspaceDispose", workspaceId, discardChanges: true }),
      );
      expect(deleted.status, "broken delete").toBe("deleted");
      expect(existsSync(root)).toBe(false);
      expect(deleted.warnings).toEqual([
        expect.stringMatching(/repository of the checkout at .* could not be determined/),
      ]);
    }

    // 3. Checkout remote no longer matches record.
    {
      const { workspaces, workspaceId, root, caches } = await provisionUsedWorkspace(1);
      runGitOrThrow(root, "remote", "set-url", "origin", makeRemote().url);

      const refused = await Effect.runPromise(
        workspaces.dispose({ _tag: "workspaceDispose", workspaceId }),
      );
      expect(refused.status, "mismatch refuse").toBe("failed");
      expect(refused.message).toMatch(/Git binding changed/);
      expect(existsSync(root)).toBe(true);

      const deleted = await Effect.runPromise(
        workspaces.dispose({ _tag: "workspaceDispose", workspaceId, discardChanges: true }),
      );
      expect(deleted.status, "mismatch delete").toBe("deleted");
      expect(existsSync(root)).toBe(false);
      expect(deleted.warnings).toEqual([
        expect.stringMatching(/checkout at .* no longer matches its recorded Git repository/),
      ]);
      runGitOrThrow(caches[0]!, "worktree", "prune");
      expect(runGitOrThrow(caches[0]!, "worktree", "list")).not.toContain(root);
    }
  });
});

describe("removing a workspace that Git or the file system resists", () => {
  it("removes locked worktrees and read-only folders for 1 or 2 checkouts when discarding", async () => {
    {
      const { workspaces, workspaceId, root, checkoutDirs, caches } =
        await provisionUsedWorkspace(1);
      runGitOrThrow(caches[0]!, "worktree", "lock", checkoutDirs[0]!);

      const report = await Effect.runPromise(
        workspaces.dispose({ _tag: "workspaceDispose", workspaceId, discardChanges: true }),
      );
      expect(report.status, "locked").toBe("deleted");
      expect(report.warnings).toBeUndefined();
      expect(existsSync(root)).toBe(false);
      expect(runGitOrThrow(caches[0]!, "worktree", "list")).not.toContain(checkoutDirs[0]!);
    }

    for (const count of [1, 2]) {
      const { workspaces, workspaceId, root, checkoutDirs, caches } =
        await provisionUsedWorkspace(count);
      const readOnly = [join(checkoutDirs[0]!, "node_modules"), join(root, "gomod", "pkg")];
      mkdirSync(readOnly[1]!, { recursive: true });
      writeFileSync(join(readOnly[1]!, "mod.go"), "package mod\n");
      for (const folder of [readOnly[0]!, join(readOnly[0]!, "left-pad"), ...readOnly.slice(1)])
        chmodSync(folder, 0o555);

      const report = await Effect.runPromise(
        workspaces.dispose({ _tag: "workspaceDispose", workspaceId, discardChanges: true }),
      );
      expect(report.status, `read-only count=${count}: ${report.message}`).toBe("deleted");
      expect(report.warnings).toBeUndefined();
      expect(existsSync(root)).toBe(false);
      caches.forEach((cache, at) => {
        expect(runGitOrThrow(cache, "worktree", "list")).not.toContain(checkoutDirs[at]!);
      });
    }
  });
});

describe("deleting the harness files of archived sessions", () => {
  const sessions: ReadonlyArray<ArchivedSession> = [
    { harnessId: "claude-code", harnessHome: "providers/account-1", nativeSessionId: "native-1" },
    { harnessId: "claude-code", harnessHome: "providers/account-1", nativeSessionId: "native-2" },
    { harnessId: "codex", harnessHome: "providers/account-2", nativeSessionId: "native-3" },
  ];

  const WARNING = "Claude Code kept the files of 2 sessions: permission denied";

  const makeRecordingDelete = () => {
    const calls: Array<ReadonlyArray<ArchivedSession>> = [];
    const deleteArchivedSessionFiles: DeleteArchivedSessionFiles = (listed) =>
      Effect.sync(() => {
        calls.push(listed);
        return [WARNING];
      });
    return { calls, deleteArchivedSessionFiles };
  };

  it("deletes archived session files only after removal, putting harness warnings before checkout warnings", async () => {
    // 1. Failed removal does not delete session files.
    {
      const { calls, deleteArchivedSessionFiles } = makeRecordingDelete();
      const { workspaces, workspaceId, root } = await provisionUsedWorkspace(
        1,
        deleteArchivedSessionFiles,
      );
      const report = await Effect.runPromise(
        workspaces.dispose({ _tag: "workspaceDispose", workspaceId, archivedSessions: sessions }),
      );
      expect(report.status, "refused").toBe("failed");
      expect(existsSync(root)).toBe(true);
      expect(calls).toEqual([]);
    }

    // 2. Successful removal deletes session files and returns warnings.
    {
      const { calls, deleteArchivedSessionFiles } = makeRecordingDelete();
      const { workspaces, workspaceId, root } = await provisionUsedWorkspace(
        1,
        deleteArchivedSessionFiles,
      );
      const report = await Effect.runPromise(
        workspaces.dispose({
          _tag: "workspaceDispose",
          workspaceId,
          discardChanges: true,
          archivedSessions: sessions,
        }),
      );
      expect(report.status, "deleted").toBe("deleted");
      expect(existsSync(root)).toBe(false);
      expect(calls).toEqual([sessions]);
      expect(report.warnings).toEqual([WARNING]);
    }

    // 3. Harness warnings precede checkout warnings.
    {
      const { deleteArchivedSessionFiles } = makeRecordingDelete();
      const { workspaces, workspaceId, caches } = await provisionUsedWorkspace(
        1,
        deleteArchivedSessionFiles,
      );
      caches.forEach((cache) => rmSync(cache, { recursive: true }));
      const report = await Effect.runPromise(
        workspaces.dispose({
          _tag: "workspaceDispose",
          workspaceId,
          discardChanges: true,
          archivedSessions: sessions,
        }),
      );
      expect(report.status, "warning order").toBe("deleted");
      expect(report.warnings).toHaveLength(2);
      expect(report.warnings![0]).toBe(WARNING);
    }
  });

  it("handles idempotent replays (with or without archivedSessions) and rejects conflicting discard choices", async () => {
    // 1. Exact replay does not delete again.
    {
      const { calls, deleteArchivedSessionFiles } = makeRecordingDelete();
      const { workspaces, workspaceId } = await provisionUsedWorkspace(
        1,
        deleteArchivedSessionFiles,
      );
      const frame = {
        _tag: "workspaceDispose",
        workspaceId,
        requestId: createId(),
        discardChanges: true,
        archivedSessions: sessions,
      } as const;
      const first = await Effect.runPromise(workspaces.dispose(frame));
      const replay = await Effect.runPromise(workspaces.dispose(frame));
      expect(replay).toEqual(first);
      expect(replay.warnings).toHaveLength(1);
      expect(calls).toHaveLength(1);
    }

    // 2. Replay adding archivedSessions after legacy frame returns same report without deleting.
    {
      const { calls, deleteArchivedSessionFiles } = makeRecordingDelete();
      const { workspaces, workspaceId } = await provisionUsedWorkspace(
        1,
        deleteArchivedSessionFiles,
      );
      const frame = {
        _tag: "workspaceDispose",
        workspaceId,
        requestId: createId(),
        discardChanges: true,
      } as const;
      const first = await Effect.runPromise(workspaces.dispose(frame));
      const resent = await Effect.runPromise(
        workspaces.dispose({ ...frame, archivedSessions: sessions }),
      );
      expect(resent).toEqual(first);
      expect(calls).toEqual([]);
    }

    // 3. Conflicting discardChanges for same requestId is refused.
    {
      const { workspaces, workspaceId } = await provisionUsedWorkspace(1);
      const frame = { _tag: "workspaceDispose", workspaceId, requestId: createId() } as const;
      await Effect.runPromise(workspaces.dispose(frame));
      const changed = await Effect.runPromise(
        workspaces.dispose({ ...frame, discardChanges: true }),
      );
      expect(changed.status).toBe("failed");
      expect(changed.message).toMatch(/different removal instruction/);
    }
  });
});
