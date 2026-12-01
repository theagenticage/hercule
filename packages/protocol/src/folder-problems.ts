/**
 * Folders a runner could not remove, on the wire: the list a runner reports so
 * the controller can show the user which path is in the way and how to clear it.
 */
import { Schema } from "effect";

import { Message, Timestamp } from "./primitives";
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
 * The longest `fix` command. A shell-quoted path of 4096 characters (the longest `WorkspacePath`) is at
 * most four times as long, when every character is a single quote.
 */
export const MAX_FOLDER_FIX_LENGTH = 4 * 4096 + 64;

/** A folder the runner could not remove, and what the user can do about it. */
export const FolderProblem = Schema.Struct({
  /** The absolute path on the runner's machine that should be gone. */
  path: WorkspacePath,
  /** When the runner first failed to remove it, by the runner's clock. */
  since: Timestamp,
  /** One sentence: what blocks the removal. */
  reason: Message,
  /** A shell command that removes it, only when the runner verified the cause; otherwise `null`. */
  fix: Schema.NullOr(Schema.String.check(Schema.isBetweenLength(1, MAX_FOLDER_FIX_LENGTH))),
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
