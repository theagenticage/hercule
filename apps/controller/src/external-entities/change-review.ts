/**
 * The bounds the core puts on what a plugin read of a change, such as a pull
 * request, before it answers `externalEntity.readChanges` and
 * `externalEntity.readReviewThreads`. A plugin's draft is first checked
 * against the contract's schemas, which bound the counts and the paths
 * (`EntityChanges`, and `ReviewThreadsDraft` for the threads); these
 * functions then bound the texts and the size of the whole reply, so no reply
 * passes 4 MiB however much the source wrote.
 */
import { Schema } from "effect";
import {
  countJsonBytes,
  MAX_REVIEW_THREAD_TEXT_BYTES,
  ReviewThread,
  ReviewThreadComment,
  TimestampWithOffset,
  type EntityChanges,
  type EntityReviewThreads,
  type FileDiff,
} from "@hercule/contract";
import { MAX_REVIEW_THREAD_COMMENTS, MAX_REVIEW_THREADS } from "@hercule/plugin-host";

/**
 * The review threads a plugin read, as the contract's `EntityReviewThreads`
 * except for what `boundReviewThreads` fixes: a `diffHunk` and a `body` of
 * any length, and a `createdAt` with any offset, which decodes to UTC with
 * milliseconds, the one form of a time the contract sends.
 */
export const ReviewThreadsDraft = Schema.Struct({
  threads: Schema.Array(
    Schema.Struct({
      ...ReviewThread.fields,
      diffHunk: Schema.String,
      comments: Schema.Array(
        Schema.Struct({
          ...ReviewThreadComment.fields,
          body: Schema.String,
          createdAt: TimestampWithOffset,
        }),
      ).check(Schema.isBetweenLength(1, MAX_REVIEW_THREAD_COMMENTS)),
    }),
  ).check(Schema.isMaxLength(MAX_REVIEW_THREADS)),
  truncated: Schema.Boolean,
});

/** The most bytes of UTF-8 one file's patch holds in a reply. A longer one is left out as `tooLarge`. */
export const MAX_ENTITY_PATCH_BYTES = 1024 * 1024;

/** The most bytes the encoded JSON of one reply of `readChanges` or `readReviewThreads` holds. */
export const MAX_CHANGE_REVIEW_REPLY_BYTES = 4 * 1024 * 1024;

/** What stands for the part of a text that was cut. */
const CUT_MARK = "…";

/** The bytes `CUT_MARK` takes in UTF-8. */
const CUT_MARK_BYTES = 3;

const encoder = new TextEncoder();

/** Returns how many bytes `text` takes in UTF-8. */
const countUtf8Bytes = (text: string): number => encoder.encode(text).byteLength;

/** Returns how many bytes the code point `codePoint` takes in UTF-8. */
const countCodePointBytes = (codePoint: number): number =>
  codePoint < 0x80 ? 1 : codePoint < 0x800 ? 2 : codePoint < 0x10000 ? 3 : 4;

/**
 * Returns `text` cut to at most `maxBytes` bytes of UTF-8, with `…` where it
 * was cut, keeping its start or its end. A text that fits is returned
 * unchanged. A cut never splits a character.
 */
export const cutToUtf8Bytes = (text: string, maxBytes: number, keep: "start" | "end"): string => {
  // A UTF-16 unit takes at most three bytes of UTF-8, so a short text fits unmeasured.
  if (text.length <= maxBytes / 3 || countUtf8Bytes(text) <= maxBytes) return text;
  const budget = maxBytes - CUT_MARK_BYTES;
  // No more than `maxBytes` units of the kept side can fit, so only those are
  // read. The cut stops before the window's far edge, where a character of
  // two units could be split, because the window holds more than `budget`.
  const window = keep === "start" ? text.slice(0, maxBytes) : text.slice(-maxBytes);
  const characters = Array.from(window);
  if (keep === "end") characters.reverse();
  let used = 0;
  let count = 0;
  for (const character of characters) {
    const bytes = countCodePointBytes(character.codePointAt(0)!);
    if (used + bytes > budget) break;
    used += bytes;
    count++;
  }
  const kept = characters.slice(0, count);
  return keep === "start" ? `${kept.join("")}${CUT_MARK}` : `${CUT_MARK}${kept.reverse().join("")}`;
};

/** Returns `file` with its patch left out as too large. */
const omitPatch = (file: FileDiff): FileDiff => ({
  ...file,
  patch: null,
  patchOmitted: "tooLarge",
});

/**
 * Returns the reply of `readChanges` built from a plugin's page of files, or
 * undefined when it cannot fit `MAX_CHANGE_REVIEW_REPLY_BYTES`.
 *
 * - A patch over `MAX_ENTITY_PATCH_BYTES` is left out as `tooLarge`.
 * - While the reply's JSON passes the cap, patches are left out as
 *   `tooLarge` from the last file backwards, because a client reads the
 *   files in order and the first are the ones it shows first.
 * - Undefined when the reply passes the cap with every patch left out.
 */
export const boundEntityChanges = (draft: EntityChanges): EntityChanges | undefined => {
  const files = draft.files.map((file) =>
    file.patch !== null && countUtf8Bytes(file.patch) > MAX_ENTITY_PATCH_BYTES
      ? omitPatch(file)
      : file,
  );
  let bytes = countJsonBytes({ ...draft, files });
  for (let index = files.length - 1; index >= 0 && bytes > MAX_CHANGE_REVIEW_REPLY_BYTES; index--) {
    const file = files[index]!;
    if (file.patch === null) continue;
    const omitted = omitPatch(file);
    bytes -= countJsonBytes(file) - countJsonBytes(omitted);
    files[index] = omitted;
  }
  const reply = { ...draft, files };
  return countJsonBytes(reply) <= MAX_CHANGE_REVIEW_REPLY_BYTES ? reply : undefined;
};

/**
 * Returns the reply of `readReviewThreads` built from a plugin's threads, or
 * undefined when it cannot fit `MAX_CHANGE_REVIEW_REPLY_BYTES`.
 *
 * - A `diffHunk` over `MAX_REVIEW_THREAD_TEXT_BYTES` keeps its end, because
 *   it runs from the hunk's header to the commented line, which is what a
 *   reader needs. A comment's `body` over it keeps its start.
 * - While the reply's JSON passes the cap, threads are dropped from the
 *   end, which drops the resolved ones before the open ones, since the
 *   plugin lists the open ones first, and `truncated` is set.
 */
export const boundReviewThreads = (
  draft: typeof ReviewThreadsDraft.Type,
): EntityReviewThreads | undefined => {
  const threads = draft.threads.map((thread) => ({
    ...thread,
    diffHunk: cutToUtf8Bytes(thread.diffHunk, MAX_REVIEW_THREAD_TEXT_BYTES, "end"),
    comments: thread.comments.map((comment) => ({
      ...comment,
      body: cutToUtf8Bytes(comment.body, MAX_REVIEW_THREAD_TEXT_BYTES, "start"),
    })),
  }));
  let kept = threads.length;
  let bytes = countJsonBytes({ threads, truncated: draft.truncated });
  while (kept > 0 && bytes > MAX_CHANGE_REVIEW_REPLY_BYTES) {
    kept--;
    // The thread and the comma before it, when it had one.
    bytes -= countJsonBytes(threads[kept]) + (kept > 0 ? 1 : 0);
  }
  const reply = {
    threads: threads.slice(0, kept),
    truncated: draft.truncated || kept < threads.length,
  };
  return countJsonBytes(reply) <= MAX_CHANGE_REVIEW_REPLY_BYTES ? reply : undefined;
};
