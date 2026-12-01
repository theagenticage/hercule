/**
 * The words of the problems block on a machine's page: what is wrong on the
 * machine, when it began, and what the user does about it. A Runner Problem is
 * something the user can fix and Hercule cannot (see GLOSSARY.md). No function
 * here reads a clock or a store; the caller passes the runner and `today`
 * (see `fleet.ts` for what `today` is).
 */
import { MAX_FOLDER_PROBLEMS, type Runner, type RunnerProblem } from "@hercule/contract";
import { formatShortMoment } from "../time-context";
import { buildPlainPart, type FleetTextPart } from "./machine";

/** The exit of the machine's runner: when it stopped, what it said, and where its log is. */
export interface ExitedProblemBlock {
  readonly kind: "exited";
  readonly title: string;
  /** The sentence above the error, which ends in a colon. */
  readonly text: string;
  /** The runner's own failure sentence, drawn as it is. */
  readonly error: string;
  /** The line under the error, with the log's path as a `code` part, as the offline banner draws its command. */
  readonly foot: readonly FleetTextPart[];
}

/** What the user does about one folder: run a command, or remove the folder by hand. */
export type FolderAction =
  | { readonly kind: "run"; readonly intro: string; readonly command: string }
  | { readonly kind: "by-hand"; readonly text: string };

/** One folder the runner could not remove. */
export interface FolderProblemRow {
  readonly path: string;
  readonly reason: string;
  readonly action: FolderAction;
}

/** The folders the runner could not remove, one row each. */
export interface FolderProblemsBlock {
  readonly kind: "folders";
  readonly title: string;
  readonly rows: readonly FolderProblemRow[];
  readonly foot: readonly FleetTextPart[];
}

export type RunnerProblemBlock = ExitedProblemBlock | FolderProblemsBlock;

/** Words a time as the rest of the page does ("12:14" today), or as the raw timestamp when it cannot be worded. */
const describeMoment = (since: string, timezone: string, today: Date): string =>
  formatShortMoment(new Date(since), today, timezone) ?? since;

const describeExited = (
  runner: Runner,
  problem: Extract<RunnerProblem, { kind: "exited" }>,
  localRunnerId: string | null,
  timezone: string,
  today: Date,
): ExitedProblemBlock => {
  const stopped = `It stopped at ${describeMoment(problem.since, timezone, today)} and has not connected since.`;
  const restart = runner.id === localRunnerId ? " Hercule keeps starting it again." : "";
  return {
    kind: "exited",
    title: "The runner stopped",
    text: `${stopped}${restart} Its last error:`,
    error: problem.error,
    foot: [
      buildPlainPart("Its log has more: "),
      { text: "logs/runner.log", kind: "code" },
      buildPlainPart(" in this machine's Hercule folder."),
    ],
  };
};

const describeFolders = (
  runner: Runner,
  problems: readonly Extract<RunnerProblem, { kind: "folderNotRemoved" }>[],
  timezone: string,
  today: Date,
): FolderProblemsBlock => {
  const count = problems.length;
  // The runner reports the oldest first, so the first folder says since when.
  const since = describeMoment(problems[0]!.since, timezone, today);
  return {
    kind: "folders",
    title:
      count === 1
        ? "Hercule could not remove a folder"
        : `Hercule could not remove ${String(count)} folders`,
    rows: problems.map(({ path, reason, fix }) => ({
      path,
      reason,
      action:
        fix === null
          ? { kind: "by-hand", text: "Remove it by hand." }
          : { kind: "run", intro: `Run this on ${runner.name}:`, command: fix },
    })),
    // A runner reports at most MAX_FOLDER_PROBLEMS folders, so a full list is not a total.
    foot: [
      buildPlainPart(
        `Since ${since}. This goes away by itself once ${count === 1 ? "the folder is" : "the folders are"} gone.${count === MAX_FOLDER_PROBLEMS ? " More may show once these are gone." : ""}`,
      ),
    ],
  };
};

/**
 * Builds the blocks of a machine's page for its Runner Problems: the exit
 * first, then the folders, in the order the problems come. A machine with no
 * problem has no block.
 *
 * - The exit says "Hercule keeps starting it again." only for the controller's
 *   own runner (`localRunnerId`), the only runner Hercule starts.
 * - A list of `MAX_FOLDER_PROBLEMS` folders, the most a runner reports, adds
 *   "More may show once these are gone." to the foot, so the count is not read
 *   as a total.
 * - A folder with a `fix` offers the command to run on the machine; one
 *   without says to remove it by hand.
 * - Times are worded in `timezone`, relative to `today`.
 */
export const describeRunnerProblems = (
  runner: Runner,
  localRunnerId: string | null,
  timezone: string,
  today: Date,
): readonly RunnerProblemBlock[] => {
  const blocks: RunnerProblemBlock[] = [];
  const exited = runner.problems.find((problem) => problem.kind === "exited");
  if (exited !== undefined) {
    blocks.push(describeExited(runner, exited, localRunnerId, timezone, today));
  }
  const folders = runner.problems.filter((problem) => problem.kind === "folderNotRemoved");
  if (folders.length > 0) blocks.push(describeFolders(runner, folders, timezone, today));
  return blocks;
};
