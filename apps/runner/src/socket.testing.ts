/**
 * `ConnectOptions` for fixtures that run the runner's real connection in
 * another process and cannot be type-checked where they are written (a script
 * in a string given to `bun --eval`). The fixture asks this builder, which is
 * type-checked, so a field added to `ConnectOptions` breaks the build here
 * instead of a fixture at run time.
 */
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { makeAttachmentCache } from "./attachments";
import { makeGithubTokenCopies } from "./credentials";
import { openFileClock } from "./edit-marks";
import { unobservedFolderProblems } from "./folder-problems.testing";
import { NO_CONTROLLER_UPLOADER } from "./harnesses/testing";
import { unrecordedFolders } from "./recorded-folders.testing";
import { makeSessionSkillsFolders } from "./skills";
import type { ConnectOptions } from "./socket";

/**
 * Returns the options of a connection that has the parts a fixture chooses
 * (`given`) and idle ones for the rest: no disk measurements, no GitHub token,
 * and no folder problems. Its folders are under the storage directory.
 */
export const buildFixtureConnectOptions = (
  given: Pick<
    ConnectOptions,
    | "pin"
    | "facts"
    | "storageDir"
    | "workspaces"
    | "workspaceSteps"
    | "socketPath"
    | "credentials"
    | "harnessLogins"
    | "sessions"
    | "sessionLanes"
  >,
): ConnectOptions => ({
  ...given,
  probe: Effect.succeed(given.facts),
  readDiskAndMemory: Effect.succeed({
    diskFreeBytes: 200 * 1024 ** 3,
    availableMemoryBytes: 1024 ** 3,
  }),
  scratchDir: join(given.storageDir, "scratch"),
  attachmentsDir: join(given.storageDir, "attachments"),
  editMarksDir: join(given.storageDir, "edit-marks"),
  fileClock: openFileClock(join(given.storageDir, "edit-marks", "clock")),
  attachmentUploader: NO_CONTROLLER_UPLOADER,
  attachments: makeAttachmentCache({
    controllerUrl: given.pin.controllerUrl,
    credential: given.pin.credential,
  }),
  sessionSkillsFolders: makeSessionSkillsFolders({
    sessionSkillsDir: join(given.storageDir, "session-skills"),
    credential: given.pin.credential,
    readControllerUrl: () => given.pin.controllerUrl,
  }),
  diskMeasurements: { reportTo: () => Effect.never },
  githubTokenCopies: makeGithubTokenCopies({
    ask: () => Promise.reject(new Error("this fixture has no GitHub token")),
  }),
  binDir: join(given.storageDir, "bin"),
  herculeTool: {
    orientation: "",
    skill: "# fixture",
    claudePluginDir: join(given.storageDir, "claude-plugin"),
  },
  recordedFolders: unrecordedFolders,
  folderProblems: unobservedFolderProblems,
  followForwardingPointer: () => Effect.succeed("ignored" as const),
});
