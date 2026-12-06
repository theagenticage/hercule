/**
 * Measures what the runner sends against `MAX_FRAME_BYTES`, the largest
 * message the controller accepts. The controller closes the socket on a larger
 * one, and that ends the stream of every session on the runner.
 */
import {
  MAX_FACT_LENGTH,
  MAX_FRAME_BYTES,
  type FileDiffResult,
  type RepositorySkillsInspection,
  type RunnerToController,
  type WorkspaceChangesReport,
  type WorkspaceFileDiffReport,
  type WorkspaceFileDiffsReport,
} from "@hercule/protocol";

const BYTES_PER_MIB = 1024 * 1024;

/**
 * Measures the bytes `frame` takes on the socket, as its UTF-8 JSON text.
 *
 * The socket sends `JSON.stringify` of the frame as the `RunnerToController`
 * schema encodes it, and the encoding changes no value, so measuring the
 * decoded frame is exact.
 */
export const measureFrameBytes = (frame: RunnerToController): number =>
  Buffer.byteLength(JSON.stringify(frame), "utf8");

/** Formats a byte count as MiB, rounded up so a size over the limit never reads as equal to it. */
const formatMiB = (bytes: number): string =>
  `${String(Math.ceil((bytes / BYTES_PER_MIB) * 100) / 100)} MiB`;

/**
 * Describes a size over the frame limit in words a user reads, for example
 * "4.01 MiB, too large to send (the limit is 2 MiB)", so every message about
 * an oversized frame words it the same way.
 */
export const describeExcessSize = (bytes: number): string =>
  `${formatMiB(bytes)}, too large to send (the limit is ${formatMiB(MAX_FRAME_BYTES)})`;

/**
 * Returns `inspection` when it fits in a frame, else the same answer with a
 * `failed` outcome that says the list was too large. The runner would
 * otherwise send a frame the controller closes the socket on, which ends
 * every session on this runner.
 */
export const fitRepositorySkillsInspection = (
  inspection: RepositorySkillsInspection,
): RepositorySkillsInspection => {
  const bytes = measureFrameBytes(inspection);
  return bytes <= MAX_FRAME_BYTES
    ? inspection
    : {
        ...inspection,
        outcome: {
          status: "failed",
          message: `The list of skills was ${describeExcessSize(bytes)}. Shorten the skill descriptions in the repository.`,
        },
      };
};

/**
 * The most bytes a changes or file diff answer takes. It stays 64 KiB under
 * `MAX_FRAME_BYTES`, so an answer measured just under it still fits safely.
 */
export const DIFF_FRAME_BUDGET = MAX_FRAME_BYTES - 64 * 1024;

const measureJsonBytes = (value: unknown): number =>
  Buffer.byteLength(JSON.stringify(value), "utf8");

/** Drops items from the end of `items` until their JSON, with a comma each, fits in `room` bytes. */
const keepFittingPrefix = <A>(items: ReadonlyArray<A>, room: number): ReadonlyArray<A> => {
  let used = 0;
  let kept = 0;
  for (const item of items) {
    const size = measureJsonBytes(item) + 1;
    if (used + size > room) break;
    used += size;
    kept += 1;
  }
  return items.slice(0, kept);
};

/**
 * Returns `report` when it fits in `DIFF_FRAME_BUDGET`. Otherwise drops
 * Changed Files from the end, then commits, until it fits, and marks it
 * `truncated`. Answers `failed` when even the answer without any file or
 * commit cannot fit. Measures UTF-8 JSON bytes, never characters: a lone
 * surrogate in a path takes six bytes.
 */
export const fitWorkspaceChangesReport = (
  report: WorkspaceChangesReport,
): WorkspaceChangesReport => {
  if (report.result._tag === "failed" || measureFrameBytes(report) <= DIFF_FRAME_BUDGET)
    return report;
  const changes = report.result.changes;
  const bare = {
    ...report,
    result: { _tag: "read" as const, changes: { ...changes, files: [], commits: [] } },
  };
  // The empty arrays already hold their brackets; the files and commits fill the rest.
  const room = DIFF_FRAME_BUDGET - measureFrameBytes(bare);
  if (room < 0)
    return {
      ...report,
      result: { _tag: "failed", message: "The list of changes is too large to send." },
    };
  const files = keepFittingPrefix(changes.files, room);
  const commits = keepFittingPrefix(
    changes.commits,
    room - files.reduce((sum, file) => sum + measureJsonBytes(file) + 1, 0),
  );
  return {
    ...report,
    result: {
      _tag: "read",
      changes: {
        ...changes,
        files: [...files],
        commits: [...commits],
        additions: files.reduce((sum, file) => sum + file.additions, 0),
        deletions: files.reduce((sum, file) => sum + file.deletions, 0),
        truncated: true,
      },
    },
  };
};

/**
 * Returns `report` when it fits in `DIFF_FRAME_BUDGET`. Otherwise leaves the
 * patch out as `tooLarge`, and answers `failed` when even that cannot fit.
 */
export const fitWorkspaceFileDiffReport = (
  report: WorkspaceFileDiffReport,
): WorkspaceFileDiffReport => {
  if (report.result._tag === "failed" || measureFrameBytes(report) <= DIFF_FRAME_BUDGET)
    return report;
  const withoutPatch: WorkspaceFileDiffReport = {
    ...report,
    result: {
      _tag: "read",
      file: { ...report.result.file, patch: null, patchOmitted: "tooLarge" },
    },
  };
  return measureFrameBytes(withoutPatch) <= DIFF_FRAME_BUDGET
    ? withoutPatch
    : { ...report, result: { _tag: "failed", message: "The file's diff is too large to send." } };
};

/**
 * The bytes the results of a `workspaceFileDiffsReport` may take together:
 * `DIFF_FRAME_BUDGET` less the report around them, measured with the longest
 * `requestId`, so a read that stays within it never needs a second fit.
 */
export const FILE_DIFFS_ROOM =
  DIFF_FRAME_BUDGET -
  measureFrameBytes({
    _tag: "workspaceFileDiffsReport",
    requestId: "x".repeat(MAX_FACT_LENGTH),
    result: { _tag: "read", results: [] },
  });

/**
 * Takes the next result of a file diffs answer that has `room` bytes left,
 * and returns it with the room left after it; returns undefined when it does
 * not fit, so the answer ends before it. The first result is always taken: when
 * it alone does not fit, its patch is left out as `tooLarge` (a patch under 1
 * MiB of characters can still pass the budget as JSON). Measures UTF-8 JSON
 * bytes, with a comma each.
 */
export const takeFileDiffResult = (
  result: FileDiffResult,
  room: number,
  isFirst: boolean,
): { readonly result: FileDiffResult; readonly room: number } | undefined => {
  const size = measureJsonBytes(result) + 1;
  if (size <= room) return { result, room: room - size };
  if (!isFirst) return undefined;
  const withoutPatch: FileDiffResult =
    result._tag === "read"
      ? { _tag: "read", file: { ...result.file, patch: null, patchOmitted: "tooLarge" } }
      : result;
  return { result: withoutPatch, room: room - measureJsonBytes(withoutPatch) - 1 };
};

/**
 * Returns `report` when it fits in `DIFF_FRAME_BUDGET`, else answers `failed`.
 * The results were already taken within `FILE_DIFFS_ROOM`, so this check
 * should never fire. It is a deliberate guard, kept for the day the two
 * measures drift apart: a frame over 2 MiB closes the socket and ends every
 * session on the runner.
 */
export const fitWorkspaceFileDiffsReport = (
  report: WorkspaceFileDiffsReport,
): WorkspaceFileDiffsReport =>
  report.result._tag === "failed" || measureFrameBytes(report) <= DIFF_FRAME_BUDGET
    ? report
    : { ...report, result: { _tag: "failed", message: "The files' diffs are too large to send." } };
