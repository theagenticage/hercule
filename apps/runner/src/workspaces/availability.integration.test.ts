import { makeTestWorkspaces } from "./testing";
import { unobservedFolderProblems } from "../folder-problems.testing";
import { unrecordedFolders } from "../recorded-folders.testing";
import {
  existsSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Effect, Result } from "effect";
import { afterAll, describe, expect, it } from "vitest";
import type { SessionStart, WorkspaceKind } from "@hercule/protocol";
import { resolveSessionContext, type Machine } from "../sessions/context";
import type { Workspaces } from "../workspaces";
import {
  buildCheckout,
  buildProvisionFrame,
  cleanTemporaries,
  createId,
  createTemporaryDir,
  snapshotContents,
  makeRemote,
  runGitOrThrow,
} from "./testing";
import { makeAttachmentCache } from "../attachments";
import { makeSessionSkillsFolders } from "../skills";
import { openFileClock } from "../edit-marks";
import { NO_CONTROLLER_UPLOADER } from "../harnesses/testing";

afterAll(cleanTemporaries);

const ACCOUNT_ID = "0199e0e7-0000-7000-8000-00000000000a";

const refuseSessionPlacement = async (
  workspaces: Workspaces,
  storageDir: string,
  workspaceId: string,
): Promise<void> => {
  const machine: Machine = {
    storageDir,
    scratchDir: join(storageDir, "scratch"),
    attachmentsDir: join(storageDir, "attachments"),
    editMarksDir: join(storageDir, "edit-marks"),
    // Outside the storage directory, whose contents the test compares.
    fileClock: openFileClock(join(createTemporaryDir("hercule-clock-"), "clock")),
    attachmentUploader: NO_CONTROLLER_UPLOADER,
    attachments: makeAttachmentCache({
      controllerUrl: "https://controller.example:4938",
      credential: "test",
    }),
    sessionSkillsFolders: makeSessionSkillsFolders({
      sessionSkillsDir: join(storageDir, "session-skills"),
      credential: "test",
      readControllerUrl: () => "https://controller.example:4938",
    }),
    binDir: join(storageDir, "bin"),
    herculeTool: {
      orientation: "",
      skill: "# fixture",
      claudePluginDir: join(storageDir, "claude-plugin"),
    },
    recordedFolders: unrecordedFolders,
    folderProblems: unobservedFolderProblems,
    controllerUrl: "http://controller.invalid",
    baseEnv: {},
    findBinary: () => undefined,
    workspaces,
    socketPath: join(storageDir, "credential.sock"),
  };
  const frame: SessionStart = {
    _tag: "sessionStart",
    requestId: createId(),
    sessionId: createId(),
    input: { text: "hello" },
    harnessId: "claude-code/claude-code",
    harnessAccount: {
      providerAccountId: ACCOUNT_ID,
      harnessHome: `providers/${ACCOUNT_ID}`,
      modelArgument: "{model}",
      credentialVariables: [],
    },
    token: "fixture-token",
    spec: {
      providerAccountId: ACCOUNT_ID,
      workspaceId,
      modelSelection: { model: "fixture", options: {} },
      accessMode: "approval-required",
      timeouts: { inactivityMs: 60_000, absoluteMs: 60_000 },
    },
  };
  for (const spec of [
    frame.spec,
    {
      ...frame.spec,
      continue: { nativeSessionId: "saved-harness-transcript", mode: "resume" as const },
    },
  ]) {
    const outcome = await Effect.runPromise(
      Effect.result(resolveSessionContext({ ...frame, spec }, machine, "claude")),
    );
    expect(Result.isFailure(outcome)).toBe(true);
    if (Result.isFailure(outcome)) expect(outcome.failure).toContain(workspaceId);
  }
  expect(existsSync(machine.scratchDir)).toBe(false);
};

describe("managed checkout availability", () => {
  it.each(["primary", "ephemeral"] satisfies ReadonlyArray<WorkspaceKind>)(
    "refuses missing Git metadata in a %s and preserves its files during start and resume",
    async (kind) => {
      const remote = makeRemote();
      const storageDir = createTemporaryDir("hercule-managed-availability-home-");
      const manager = makeTestWorkspaces({ storageDir });
      const frame = buildProvisionFrame({
        kind,
        checkouts: [
          buildCheckout({
            resourceId: createId(),
            remote: remote.url,
            branch: kind === "primary" ? null : "work",
          }),
        ],
      });
      expect((await Effect.runPromise(manager.provision(frame))).status).toBe("ready");
      const cwd = Effect.runSync(manager.resolve(frame.workspaceId))!.cwd;
      writeFileSync(join(cwd, "human-sentinel"), "unfinished human work\n");
      rmSync(join(cwd, ".git"));
      const before = snapshotContents(cwd);
      const restarted = makeTestWorkspaces({ storageDir });

      expect(Effect.runSync(restarted.resolve(frame.workspaceId))).toBeUndefined();
      const observed = await Effect.runPromise(restarted.inspect(frame.workspaceId));
      expect(observed.status).toBe("failed");
      expect(observed.message).toMatch(/Git|repository|checkout|unavailable/i);
      await refuseSessionPlacement(restarted, storageDir, frame.workspaceId);
      expect(readFileSync(join(cwd, "human-sentinel"), "utf8")).toBe("unfinished human work\n");
      expect(snapshotContents(cwd)).toBe(before);
    },
  );

  it("refuses a replaced managed common directory without changing the surviving checkout", async () => {
    const remote = makeRemote();
    const storageDir = createTemporaryDir("hercule-managed-replacement-home-");
    const manager = makeTestWorkspaces({ storageDir });
    const frame = buildProvisionFrame({
      kind: "ephemeral",
      checkouts: [buildCheckout({ resourceId: createId(), remote: remote.url, branch: "work" })],
    });
    expect((await Effect.runPromise(manager.provision(frame))).status).toBe("ready");
    const cwd = Effect.runSync(manager.resolve(frame.workspaceId))!.cwd;
    const commonDirectory = realpathSync(
      runGitOrThrow(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"),
    );
    renameSync(commonDirectory, `${commonDirectory}.original`);
    runGitOrThrow(storageDir, "clone", "--bare", remote.url, commonDirectory);
    writeFileSync(join(cwd, "human-sentinel"), "surviving checkout\n");
    const before = snapshotContents(storageDir);
    const restarted = makeTestWorkspaces({ storageDir });

    expect(Effect.runSync(restarted.resolve(frame.workspaceId))).toBeUndefined();
    expect((await Effect.runPromise(restarted.inspect(frame.workspaceId))).status).toBe("failed");
    await refuseSessionPlacement(restarted, storageDir, frame.workspaceId);
    expect(snapshotContents(storageDir)).toBe(before);
  });

  it("refuses a generated root replaced by a symlink to another worktree in the same repository", async () => {
    const remote = makeRemote();
    const storageDir = createTemporaryDir("hercule-managed-alias-home-");
    const manager = makeTestWorkspaces({ storageDir });
    const resourceId = createId();
    const first = buildProvisionFrame({
      kind: "ephemeral",
      checkouts: [buildCheckout({ resourceId, remote: remote.url, branch: "first-work" })],
    });
    const second = buildProvisionFrame({
      kind: "ephemeral",
      checkouts: [buildCheckout({ resourceId, remote: remote.url, branch: "second-work" })],
    });
    expect((await Effect.runPromise(manager.provision(first))).status).toBe("ready");
    expect((await Effect.runPromise(manager.provision(second))).status).toBe("ready");
    const cwd = Effect.runSync(manager.resolve(first.workspaceId))!.cwd;
    const other = Effect.runSync(manager.resolve(second.workspaceId))!.cwd;
    writeFileSync(join(cwd, "human-sentinel"), "first original work\n");
    renameSync(cwd, `${cwd}.original`);
    symlinkSync(other, cwd);
    const before = snapshotContents(storageDir);
    const restarted = makeTestWorkspaces({ storageDir });

    expect(Effect.runSync(restarted.resolve(first.workspaceId))).toBeUndefined();
    expect((await Effect.runPromise(restarted.inspect(first.workspaceId))).status).toBe("failed");
    expect(Effect.runSync(restarted.resolve(second.workspaceId))?.cwd).toBe(other);
    await refuseSessionPlacement(restarted, storageDir, first.workspaceId);
    expect(snapshotContents(storageDir)).toBe(before);
  });
});
