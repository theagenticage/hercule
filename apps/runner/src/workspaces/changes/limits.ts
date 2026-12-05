/**
 * The bounds on reading a checkout's changes (spec 03 section 6.10, Caps).
 * They keep one read short, small enough to answer in one frame, and unable
 * to stall the runner.
 */
import * as Duration from "effect/Duration";

const MIB = 1024 * 1024;

/** How long one `workspaceChangesRequest`, `workspaceFileDiffRequest` or `workspaceFileDiffsRequest` may take, the wait for a turn included. */
export const DIFF_READ_DEADLINE = Duration.seconds(9);

/** How long the Change Totals of all of a workspace's checkouts may take inside one report. */
export const CHANGE_TOTALS_DEADLINE = Duration.seconds(2);

/** How many diff reads run at once on one runner. Totals never take a turn. */
export const MAX_DIFF_READS = 4;

/** How many changed paths the runner lists before it stops counting. */
export const MAX_LISTED_PATHS = 10_000;

/** The largest file whose bytes go into the snapshot and whose lines are counted. */
export const MAX_SNAPSHOT_FILE_BYTES = MIB;

/** How many leading bytes of a larger file are read to tell whether it is binary. */
export const BINARY_SNIFF_BYTES = 8 * 1024;

/** The most working-tree bytes one snapshot takes in; past it, files are listed without content. */
export const MAX_SNAPSHOT_BYTES = 64 * MIB;

/** The most output kept from git for one patch. A larger patch is `tooLarge`. */
export const MAX_PATCH_BYTES = MIB;

/** The most output kept from git for a file list or a log. */
export const MAX_LISTING_BYTES = 4 * MIB;

/** The most bytes of a path in an answer; a longer one is left out. */
export const MAX_PATH_BYTES = 4096;

/** The most bytes of a commit subject in an answer; a longer one is cut. */
export const MAX_SUBJECT_BYTES = 512;

/** The most bytes of a `failed` message. */
export const MAX_FAILURE_BYTES = 1024;
