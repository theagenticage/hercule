/**
 * Folders a runner could not remove, on the wire: the list a runner reports so
 * the controller can show the user which path is in the way and how to clear it.
 */
import { Schema } from "effect";

import { HERCULE_ID_PATTERN, Message, RECORDED_FOLDER_NAME_PATTERN, Timestamp } from "./primitives";
import { WorkspacePath } from "./workspaces";

/**
 * Means the runner sends a `FolderProblemsReport`. The runner sends the frame
 * only to a controller that lists it; a runner that does not list it never
 * reports a problem, and the controller treats its list as empty.
 */
export const FOLDER_PROBLEMS_CAPABILITY = "folderProblems";

/** The most folders one `FolderProblemsReport` lists. A runner with more sends the oldest. */
export const MAX_FOLDER_PROBLEMS = 20;

/**
 * Matches a character that must never appear in a path offered in a command:
 * the control characters (`Cc`: C0, DEL and C1) and the bidirectional
 * controls, which can make a path read differently from what it is.
 */
const REFUSED_PATH_CHARACTERS = /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u;

/**
 * The name of a folder a session leaves behind, the one name `buildFolderFix`
 * accepts besides a recorded folder's. It is a Hercule id, optionally followed
 * by `-` and a suffix:
 *
 * - `<sessionId>` for `scratch` and `attachments`;
 * - `<sessionId>-<six letters or digits>` for a start's folder in
 *   `edit-marks/sessions`, which `mkdtemp` names;
 * - `<sessionId>-<uuid>` for a start's folder in `session-skills`.
 */
const SESSION_FOLDER_NAME_PATTERN = new RegExp(
  `^${HERCULE_ID_PATTERN.source.slice(1, -1)}(-[A-Za-z0-9]{6}|-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?$`,
);

/**
 * Builds the command that removes `path`, `sudo rm -rf -- '<path>'` with the
 * path single-quote escaped, or returns `null` when the path is not safe to put
 * in a command the user copies. Only a folder that is a disposable Hercule
 * leftover gets one, so a runner that cannot be trusted cannot name `/home`.
 * The path must:
 *
 * - be absolute, already normalized (no empty, `.` or `..` segment, no
 *   trailing slash), and not the root;
 * - end in a name that a session folder has (`SESSION_FOLDER_NAME_PATTERN`) or
 *   a recorded folder has (`hercule-pi-agent-1a2b3c`);
 * - hold no control or bidirectional control character.
 *
 * The runner reports only `fixable`, and the controller builds the command
 * itself from the path with this function, so a runner cannot put a command of
 * its own choosing in front of the user.
 */
export const buildFolderFix = (path: string): string | null => {
  if (!path.startsWith("/") || path === "/" || REFUSED_PATH_CHARACTERS.test(path)) return null;
  const segments = path.slice(1).split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return null;
  }
  const name = segments[segments.length - 1]!;
  if (!SESSION_FOLDER_NAME_PATTERN.test(name) && !RECORDED_FOLDER_NAME_PATTERN.test(name)) {
    return null;
  }
  return `sudo rm -rf -- '${path.replaceAll("'", `'\\''`)}'`;
};

/** A folder the runner could not remove, and what the user can do about it. */
export const FolderProblem = Schema.Struct({
  /** The absolute path on the runner's machine that should be gone. */
  path: WorkspacePath,
  /** When the runner first failed to remove it, by the runner's clock. */
  since: Timestamp,
  /** One sentence: what blocks the removal. */
  reason: Message,
  /**
   * Whether the runner verified the cause, so that the controller offers the
   * command `buildFolderFix` builds from `path`. The runner sends no command.
   */
  fixable: Schema.Boolean,
});

export type FolderProblem = Schema.Schema.Type<typeof FolderProblem>;

/**
 * A runner's whole list of folders it could not remove, oldest first. Sent
 * right after hello (the empty list too) and on each change. Never buffered:
 * only the latest report matters.
 */
export const FolderProblemsReport = Schema.Struct({
  _tag: Schema.Literal("folderProblemsReport"),
  problems: Schema.Array(FolderProblem).check(Schema.isMaxLength(MAX_FOLDER_PROBLEMS)),
});

export type FolderProblemsReport = Schema.Schema.Type<typeof FolderProblemsReport>;
