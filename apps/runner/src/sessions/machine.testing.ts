/**
 * A `Machine` for fixtures that run the runner's real session code in another
 * process and cannot be type-checked where they are written (a script in a
 * string given to `bun --eval`). The fixture asks this builder, which is
 * type-checked, so a field added to `Machine` breaks the build here instead of
 * a fixture at run time.
 */
import { join } from "node:path";
import { makeAttachmentCache, makeAttachmentUploader } from "../attachments";
import { openFileClock } from "../edit-marks";
import { unobservedFolderProblems } from "../folder-problems.testing";
import { unrecordedFolders } from "../recorded-folders.testing";
import { makeSessionSkillsFolders } from "../skills";
import type { Workspaces } from "../workspaces";
import type { Machine } from "./context";

/** Returns a machine whose folders are under `home`, talking to the controller at `controllerUrl` with `credential`. */
export const buildFixtureMachine = (options: {
  readonly home: string;
  readonly controllerUrl: string;
  readonly credential: string;
  readonly workspaces: Workspaces;
}): Machine => ({
  storageDir: options.home,
  scratchDir: join(options.home, "scratch"),
  attachmentsDir: join(options.home, "attachments"),
  editMarksDir: join(options.home, "edit-marks"),
  fileClock: openFileClock(join(options.home, "edit-marks", "clock")),
  attachments: makeAttachmentCache({
    controllerUrl: options.controllerUrl,
    credential: options.credential,
  }),
  attachmentUploader: makeAttachmentUploader({
    controllerUrl: options.controllerUrl,
    credential: options.credential,
  }),
  sessionSkillsFolders: makeSessionSkillsFolders({
    sessionSkillsDir: join(options.home, "session-skills"),
    credential: options.credential,
    readControllerUrl: () => options.controllerUrl,
  }),
  binDir: join(options.home, "bin"),
  herculeTool: {
    orientation: "",
    skill: "# fixture",
    claudePluginDir: join(options.home, "plugin"),
  },
  recordedFolders: unrecordedFolders,
  folderProblems: unobservedFolderProblems,
  controllerUrl: options.controllerUrl,
  baseEnv: { PATH: process.env["PATH"] },
  findBinary: () => "/fixture/never-executed",
  workspaces: options.workspaces,
  socketPath: join(options.home, "credentials.sock"),
});
