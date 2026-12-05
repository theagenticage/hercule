/**
 * What the Entity surface says when it cannot read a linked thing from its
 * source (spec 17 §Change views, spec 20): before any read, from the stored
 * record's access, and after a read that failed, from the error. It never
 * reads again on its own: the user presses Refresh, or a push about the
 * thing reads it again.
 */
import type {
  Block,
  ChangeBlock,
  ChecksBlock,
  EntityChanges,
  TaskLinkedEntity,
} from "@hercule/contract";
import { hasInvalidStateReason, readErrorMessage } from "../errors";
import { isKnownBlock } from "../signal-blocks";

/** A notice in place of what could not be read: a title, and why under it. */
export interface EntityReadNotice {
  readonly title: string;
  readonly detail: string;
}

/**
 * Returns why the thing `entity` is not read from its source, from what
 * Hercule stores of it: deleted at its source, or no Connection can read it.
 * Undefined while some Connection can (`access: ok`).
 */
export const explainUnreadableEntity = (
  entity: Pick<TaskLinkedEntity, "access">,
): EntityReadNotice | undefined => {
  switch (entity.access) {
    case "ok":
      return undefined;
    case "deleted":
      return {
        title: "It cannot be read now",
        detail: "Its source says it was deleted. What Hercule last knew of it shows above.",
      };
    case "inaccessible":
      return {
        title: "It cannot be read now",
        detail: "No Connection can read it now. What Hercule last knew of it shows above.",
      };
  }
};

/** Returns true when `error` is a read the source refused to answer yet, asking Hercule to wait (`rate-limited`). */
export const isSourceRateLimited = (error: unknown): boolean =>
  hasInvalidStateReason(error, "rate-limited");

/**
 * Returns what to say when a read of a thing's source failed with `error`:
 * that the source asked to wait, with how long (`rate-limited`), that it
 * cannot be read now (`source-unreadable`), or the error's own message.
 */
export const explainEntityReadFailure = (error: unknown): EntityReadNotice => {
  if (isSourceRateLimited(error)) {
    return { title: "The source asked Hercule to wait", detail: readErrorMessage(error) };
  }
  if (hasInvalidStateReason(error, "source-unreadable")) {
    return { title: "It cannot be read now", detail: readErrorMessage(error) };
  }
  return { title: "Could not read it", detail: readErrorMessage(error) };
};

/** The blocks of a change review, as Review mode's head draws them. */
export interface ReviewBlocks {
  /** The change's totals, drawn in the head's quiet line. */
  readonly change: ChangeBlock | undefined;
  /** The checks not passing, drawn as the compact Checks. */
  readonly checks: ChecksBlock | undefined;
  /** Every other block, in order, such as the description, drawn folded. */
  readonly rest: readonly Block[];
}

/**
 * Splits `blocks`, what a change's source shows of it (`readBlocks`), into
 * what Review mode's head draws: the first change block, the first checks
 * block, and the rest in their order. A block of a type this app does not
 * know stays in the rest, which draws it as one quiet line.
 */
export const splitReviewBlocks = (blocks: readonly Block[]): ReviewBlocks => {
  let change: ChangeBlock | undefined;
  let checks: ChecksBlock | undefined;
  const rest: Block[] = [];
  for (const block of blocks) {
    if (change === undefined && isKnownBlock(block) && block.type === "change") change = block;
    else if (checks === undefined && isKnownBlock(block) && block.type === "checks") checks = block;
    else rest.push(block);
  }
  return { change, checks, rest };
};

/**
 * Returns how Review mode's folded details name `blocks`, the blocks of a
 * change past its totals and checks (`splitReviewBlocks`): the first block's
 * title when it is a text block with one, else "Details", and the first line
 * of that text that holds anything, empty when there is none.
 */
export const summarizeDetails = (
  blocks: readonly Block[],
): { readonly title: string; readonly line: string } => {
  const first = blocks[0];
  if (first === undefined || !isKnownBlock(first) || first.type !== "text") {
    return { title: "Details", line: "" };
  }
  const line =
    first.markdown
      .split("\n")
      .map((each) => each.trim())
      .find((each) => each !== "") ?? "";
  return { title: first.title ?? "Details", line };
};

/**
 * Returns the cursor of the page of a change's files to read after the
 * pages read with `usedCursors` (the first page's is undefined), from
 * `nextCursor`, the last page's: undefined when the last page is the last,
 * and when the source names a page already read, so a source whose cursors
 * loop stops instead of listing the same files again (`isRepeatedCursor`
 * says so).
 */
export const decideNextChangesCursor = (
  nextCursor: string | undefined,
  usedCursors: readonly unknown[],
): string | undefined =>
  nextCursor === undefined || isRepeatedCursor(nextCursor, usedCursors) ? undefined : nextCursor;

/** Checks whether `nextCursor` names a page of a change's files already read with `usedCursors`. */
export const isRepeatedCursor = (
  nextCursor: string | undefined,
  usedCursors: readonly unknown[],
): boolean => nextCursor !== undefined && usedCursors.includes(nextCursor);

/**
 * Returns the files of `pages`, the pages of a change's files read so far,
 * in their order, each path once: a source that lists a file on two pages
 * shows it once, where it first listed it. Each file carries the `head` of
 * the page that listed it, the commit its patch is of, which a comment
 * written on the file names (`EntityDiffAnchor.commit`).
 */
export const mergeChangesPages = <File extends { readonly path: string }>(
  pages: readonly { readonly head: EntityChanges["head"]; readonly files: readonly File[] }[],
): readonly (File & { readonly head: EntityChanges["head"] })[] => {
  const seen = new Set<string>();
  return pages.flatMap((page) =>
    page.files
      .filter((file) => {
        if (seen.has(file.path)) return false;
        seen.add(file.path);
        return true;
      })
      .map((file) => ({ ...file, head: page.head })),
  );
};
