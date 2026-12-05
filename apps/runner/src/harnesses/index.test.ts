/**
 * Tests which adapters this runner build includes, and which the session
 * supervisor receives. The registry is the only place a harness id becomes an
 * adapter, so a harness missing from it shows up everywhere in the product as
 * "no adapter in this build".
 */
import { unobservedFolderProblems } from "../folder-problems.testing";
import { unrecordedFolders } from "../recorded-folders.testing";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Effect, Exit, Scope } from "effect";
import type { RunnerToController } from "@hercule/protocol";
import type { Machine } from "../sessions/context";
import { makeGithubTokenCopies } from "../credentials";
import { makeSupervising } from "../sessions/supervisor";
import { makeWorkspaces } from "../workspaces";
import { ADAPTER_IDS, findAdapter, adapters } from "./index";
import { makeAttachmentCache } from "../attachments";
import { makeSessionSkillsFolders } from "../skills";
import { openFileClock } from "../edit-marks";
import { cleanTemporaries, createTemporaryDir } from "../workspaces/testing";
import { NO_CONTROLLER_UPLOADER } from "./testing";

afterAll(cleanTemporaries);

describe("the adapters in this runner build", () => {
  it("finds Codex by the harness id and binary name its plugin declares", () => {
    const codex = findAdapter("codex/codex");

    expect(codex?.harnessId).toBe("codex/codex");
    expect(codex?.binaryName).toBe("codex");
    expect(ADAPTER_IDS).toContain("codex/codex");
    // The existing Claude Code adapter is still registered.
    expect(ADAPTER_IDS).toContain("claude-code/claude-code");
  });

  it("includes the Codex adapter in the events the supervisor forwards", async () => {
    const codex = findAdapter("codex/codex");
    // `makeSupervising` merges the events of every adapter it is given, and the
    // runner gives it this array. An adapter missing from the array would have
    // no subscriber.
    expect(adapters).toContain(codex);

    const sent: Array<RunnerToController> = [];
    // Nothing is started, so none of these paths are created.
    const scope = Effect.runSync(Scope.make());
    const machine: Machine = {
      storageDir: "/var/hercule/runner",
      scratchDir: "/var/hercule/runner/scratch",
      attachmentsDir: "/var/hercule/runner/attachments",
      editMarksDir: "/var/hercule/runner/edit-marks",
      fileClock: openFileClock(join(createTemporaryDir("hercule-clock-"), "clock")),
      attachmentUploader: NO_CONTROLLER_UPLOADER,
      attachments: makeAttachmentCache({
        controllerUrl: "https://controller.example:4938",
        credential: "test",
      }),
      sessionSkillsFolders: makeSessionSkillsFolders({
        sessionSkillsDir: "/var/hercule/runner/session-skills",
        credential: "test",
        readControllerUrl: () => "https://controller.example:4938",
      }),
      binDir: "/var/hercule/runner/bin",
      herculeTool: {
        orientation: "",
        skill: "",
        claudePluginDir: "/var/hercule/runner/storage/claude-plugin",
      },
      recordedFolders: unrecordedFolders,
      folderProblems: unobservedFolderProblems,
      controllerUrl: "https://controller.example:4938",
      baseEnv: { PATH: "/usr/bin" },
      findBinary: () => undefined,
      workspaces: Effect.runSync(
        makeWorkspaces({
          storageDir: "/var/hercule/runner",
          deleteArchivedSessionFiles: () => Effect.succeed([]),
        }).pipe(Scope.provide(scope)),
      ),
      socketPath: "/var/hercule/runner/daemon.sock",
    };
    const supervisor = makeSupervising(adapters).forConnection({
      scope,
      runnerId: "runner-1",
      machine,
      githubTokenCopies: makeGithubTokenCopies({
        ask: () => Promise.reject(new Error("no controller")),
      }),
      send: (frame) => Effect.sync(() => void sent.push(frame)),
      // No session runs, so no agent step begins.
      workspaceSteps: {
        beginAgentStep: () => Effect.succeed(true),
        finishAgentStep: () => Effect.void,
        forgetAgentStep: () => undefined,
      },
    });

    // The report asks every adapter in the array, Codex included, for its sessions.
    await Effect.runPromise(supervisor.report.pipe(Effect.ensuring(Scope.close(scope, Exit.void))));
    expect(sent).toHaveLength(1);
  });
});

describe("the pi adapter in this runner build", () => {
  it("finds pi by the harness id and binary name its plugin declares", () => {
    const pi = findAdapter("pi/pi");

    expect(pi?.harnessId).toBe("pi/pi");
    expect(pi?.binaryName).toBe("pi");
    expect(ADAPTER_IDS).toContain("pi/pi");
    // The existing adapters are still registered.
    expect(ADAPTER_IDS).toContain("claude-code/claude-code");
    expect(ADAPTER_IDS).toContain("codex/codex");
    // An adapter missing from this array would have no subscriber for its events.
    expect(adapters).toContain(pi);
  });

  it("can install the harness on a machine that does not have it", () => {
    expect(findAdapter("pi/pi")?.install).toBeDefined();
  });
});

describe("the Antigravity adapter in this runner build", () => {
  it("finds Antigravity by the harness id and binary name its plugin declares", () => {
    const antigravity = findAdapter("antigravity/antigravity");

    expect(antigravity?.harnessId).toBe("antigravity/antigravity");
    expect(antigravity?.binaryName).toBe("agy");
    expect(ADAPTER_IDS).toContain("antigravity/antigravity");
    // The existing adapters are still registered.
    expect(ADAPTER_IDS).toContain("claude-code/claude-code");
    expect(ADAPTER_IDS).toContain("codex/codex");
    expect(ADAPTER_IDS).toContain("pi/pi");
    // An adapter missing from this array would have no subscriber for its events.
    expect(adapters).toContain(antigravity);
  });

  it("can install the harness on a machine that does not have it", () => {
    expect(findAdapter("antigravity/antigravity")?.install).toBeDefined();
  });
});
