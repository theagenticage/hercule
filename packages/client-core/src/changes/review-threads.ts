/**
 * What a client draws of a change's outside review threads, such as a pull
 * request's on GitHub (spec 17 §Change views, Review Comments): the lines a
 * thread quotes, where it sits on a diff, how many each file holds, the
 * Review Comment that already quotes it, and the comment "Add to message"
 * creates.
 *
 * A thread is placed by the lines its hunk ends with, never by its line
 * numbers: those belong to the diff it was written on, which the diff shown
 * may be ahead of or behind (a checkout's working tree, or a pull request
 * that moved since).
 */
import type {
  ReviewComment,
  ReviewCommentCreateInput,
  ReviewThread,
  TaskLinkedEntity,
} from "@hercule/contract";
import {
  MAX_EXTERNAL_THREAD_ID_LENGTH,
  MAX_REVIEW_COMMENT_BODY_LENGTH,
  MAX_REVIEW_COMMENTS_PER_INPUT,
  checkPublishable,
  isReviewThreadUrl,
} from "@hercule/contract";
import { ConnectionError, hasInvalidStateReason } from "../errors";
import { isSourceRateLimited } from "./entity-reads";
import { cutExcerpt, cutInMiddle } from "./patch-lines";
import { placeFileQuotes, type PatchQuote, type PlacedQuotes } from "./review-placement";

/**
 * Returns the body of a Review Comment that quotes the outside review thread
 * `thread`: its comments in the order they were written, each as
 * `<name>: <text>`, with a blank line between two, cut in the middle when
 * longer than a comment's body may be (spec 02, Review Comment). The
 * comment's `origin.author` is the thread's first comment's author.
 */
export const formatReviewThreadBody = (thread: Pick<ReviewThread, "comments">): string =>
  cutInMiddle(
    thread.comments.map((comment) => `${comment.author.name}: ${comment.body}`).join("\n\n"),
    MAX_REVIEW_COMMENT_BODY_LENGTH,
  );

/**
 * Returns the first line of `body`, a comment's Markdown, as plain words for
 * a row that shows the start of a thread: HTML comments and tags dropped, a
 * heading's hashes and a list's or quote's marker taken off, a link reduced
 * to its text and an image to its alt text, and inline code's backticks and
 * emphasis marks taken off, even when the emphasis closes on a later line.
 * Inline code keeps its own characters. Empty when the body has no text.
 */
export const extractPlainFirstLine = (body: string): string => {
  const line =
    body
      .replace(/<!--[\s\S]*?-->/g, "")
      .split("\n")
      .find((each) => each.trim() !== "") ?? "";
  return (
    line
      .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)*/, "")
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]*)\](?:\([^)]*\)|\[[^\]]*\])/g, "$1")
      .replace(/<(https?:\/\/[^>\s]+)>/g, "$1")
      .replace(/<\/?[a-z][^>]*>/gi, "")
      // Odd parts are inline code: only their backticks go.
      .split(/(`+[^`]*`+)/)
      .map((part, index) =>
        index % 2 === 1
          ? part.replace(/^`+|`+$/g, "")
          : // A mark touches a word on one side; `2 * 3` and snake_case keep theirs.
            part
              .replace(/(?:\*+|~~)(?=\S)|(?<=\S)(?:\*+|~~)/g, "")
              .replace(/(?<![\p{L}\p{N}_])_+(?=\S)|(?<=\S)_+(?![\p{L}\p{N}_])/gu, ""),
      )
      .join("")
      .replace(/\s+/g, " ")
      .trim()
  );
};

/**
 * Returns the lines `thread` is about, numbered on its side as its source
 * numbered them when it was written or last placed: its first and last line.
 * Undefined for a thread about the whole file, which has no line.
 */
export const readThreadLines = (
  thread: Pick<ReviewThread, "startLine" | "line" | "originalLine">,
): { readonly startLine: number; readonly endLine: number } | undefined => {
  const endLine = thread.line ?? thread.originalLine;
  if (endLine === null) return undefined;
  return { startLine: Math.min(thread.startLine ?? endLine, endLine), endLine };
};

/**
 * Returns the lines `thread` quotes: the last lines of its `diffHunk` on its
 * side, as many as it is about, with each line's diff marker taken off. The
 * hunk runs from its header to the commented line, so its end is the
 * thread's lines. Undefined for a thread about the whole file, and for a
 * hunk that holds fewer lines of that side than the thread is about.
 */
export const readThreadExcerpt = (
  thread: Pick<ReviewThread, "side" | "startLine" | "line" | "originalLine" | "diffHunk">,
): string | undefined => {
  const lines = readThreadLines(thread);
  if (lines === undefined) return undefined;
  const span = lines.endLine - lines.startLine + 1;
  const marker = thread.side === "new" ? "+" : "-";
  const sideLines = thread.diffHunk
    .split("\n")
    .filter((line) => line.startsWith(" ") || line.startsWith(marker))
    .map((line) => line.slice(1));
  return sideLines.length < span ? undefined : sideLines.slice(-span).join("\n");
};

/**
 * Returns what places `thread` on a diff (`placeFileQuotes`): the lines it
 * quotes on its side (`readThreadExcerpt`), with its own first line and
 * number of lines as the hint, which only breaks a tie between several
 * matches. Undefined for a thread that quotes no lines.
 */
export const quoteReviewThread = (thread: ReviewThread): PatchQuote | undefined => {
  const excerpt = readThreadExcerpt(thread);
  const lines = readThreadLines(thread);
  return excerpt === undefined || lines === undefined
    ? undefined
    : {
        side: thread.side,
        excerpt,
        hint: { line: lines.startLine, span: lines.endLine - lines.startLine + 1 },
      };
};

/**
 * Places `threads`, the review threads of one file, on `patch`, that file's
 * unified patch, with the one engine Review Comments use
 * (`placeFileQuotes`): each at the lines its excerpt matches
 * (`quoteReviewThread`), the match nearest its own first line winning when
 * there are several. A thread whose lines match nowhere, or that quotes no
 * lines, is outdated: it goes to the file's outdated strip.
 */
export const placeReviewThreads = (
  threads: readonly ReviewThread[],
  patch: string,
): PlacedQuotes<ReviewThread> => placeFileQuotes(threads, patch, quoteReviewThread);

/**
 * Returns how many open (not resolved) threads of `threads` each file holds,
 * by path. It needs no patch, so a file folded, or not read yet, still shows
 * that it has comments.
 */
export const countOpenThreadsByPath = (
  threads: readonly Pick<ReviewThread, "path" | "resolved">[],
): ReadonlyMap<string, number> => {
  const counts = new Map<string, number>();
  for (const thread of threads) {
    if (!thread.resolved) counts.set(thread.path, (counts.get(thread.path) ?? 0) + 1);
  }
  return counts;
};

/**
 * Returns `items`, each about one review thread, by the path of the file its
 * thread is on, each file's in the order given.
 */
export const groupThreadsByPath = <Item extends { readonly thread: Pick<ReviewThread, "path"> }>(
  items: readonly Item[],
): ReadonlyMap<string, readonly Item[]> => {
  const byPath = new Map<string, Item[]>();
  for (const item of items) {
    const list = byPath.get(item.thread.path);
    if (list === undefined) byPath.set(item.thread.path, [item]);
    else list.push(item);
  }
  return byPath;
};

/**
 * Checks whether `comment` stands for the outside thread `thread` of the
 * entity `entityId`: it is on that entity's diff, and either quotes the
 * thread (its `origin.externalThreadId` is the thread's id) or was posted on
 * GitHub as the thread (its `publication.url` is the thread's first
 * comment's `url`). A thread's card shows such a comment, so it never draws
 * a card of its own. A quote's anchor is always on its `origin.entityId`
 * (the contract refuses any other), so the anchor alone settles the entity.
 */
export const standsForThread = (
  comment: ReviewComment,
  entityId: string,
  thread: Pick<ReviewThread, "id" | "comments">,
): boolean => {
  if (comment.anchor.kind !== "entityDiff" || comment.anchor.entityId !== entityId) return false;
  const url = thread.comments[0]?.url;
  return (
    comment.origin?.externalThreadId === thread.id ||
    (url !== undefined && comment.publication?.url === url)
  );
};

/**
 * Returns the Review Comment of `comments` the card of the outside thread
 * `thread` of the entity `entityId` offers, so the thread shows its state
 * and "Add to message" never makes a second copy. Of the comments that stand
 * for the thread (`standsForThread`), in this order:
 *
 * 1. One that quotes it (`origin`): the active one (`open` or `included`)
 *    when there is one, else the last one sent.
 * 2. Else the user's comment posted on GitHub as the thread, never a
 *    dismissed one. Not when it is `sent` and the thread has replies: they
 *    came after it was sent, so the thread offers "Add to message" and
 *    quotes the whole conversation.
 * 3. Else none.
 */
export const findThreadComment = (
  comments: readonly ReviewComment[],
  entityId: string,
  thread: Pick<ReviewThread, "id" | "comments">,
): ReviewComment | undefined => {
  const standing = comments.filter((comment) => standsForThread(comment, entityId, thread));
  const quoting = standing.filter((comment) => comment.origin !== undefined);
  const quote =
    quoting.find((comment) => comment.state === "open" || comment.state === "included") ??
    quoting.findLast((comment) => comment.state === "sent");
  if (quote !== undefined) return quote;
  const posted = standing.find(
    (comment) => comment.publication !== undefined && comment.state !== "dismissed",
  );
  return posted?.state === "sent" && thread.comments.length > 1 ? undefined : posted;
};

/**
 * Returns the comments of `comments` the Review mode of the entity
 * `entityId` draws in its margin: those on its diff, never a dismissed one,
 * and never one that stands for a thread of `threads` (`standsForThread`),
 * whatever its state, so no thread shows twice. A comment whose thread is
 * not in `threads` yet still shows.
 */
export const listEntityComments = (
  comments: readonly ReviewComment[],
  entityId: string,
  threads: readonly Pick<ReviewThread, "id" | "comments">[],
): readonly ReviewComment[] =>
  comments.filter(
    (comment) =>
      comment.anchor.kind === "entityDiff" &&
      comment.anchor.entityId === entityId &&
      comment.state !== "dismissed" &&
      !threads.some((thread) => standsForThread(comment, entityId, thread)),
  );

/** How often the review threads of a shown pull request are read again: an inline comment written on GitHub reaches no poll of the pull request's metadata reliably. */
export const REVIEW_THREADS_REFETCH_MS = 60_000;

/** How long after a failed read (other than the rate limit) the review threads are read again: a deleted pull request or lost access should not cost up to 3 GraphQL calls a minute. */
export const REVIEW_THREADS_RETRY_MS = 300_000;

/**
 * Decides when the review threads are read again, given `error`, the error
 * of the last read (undefined or null when it succeeded): never while it
 * failed with the source's rate limit (`false`; only Refresh reads then),
 * after `REVIEW_THREADS_RETRY_MS` for any other failure, else after
 * `REVIEW_THREADS_REFETCH_MS`.
 */
export const decideReviewThreadsRefetch = (error: unknown): number | false => {
  if (isSourceRateLimited(error)) return false;
  return error === undefined || error === null
    ? REVIEW_THREADS_REFETCH_MS
    : REVIEW_THREADS_RETRY_MS;
};

/**
 * Checks whether `comment` may be posted on its pull request on GitHub, so
 * its card offers "Post to GitHub": by the rules the controller enforces
 * (`checkPublishable`).
 */
export const isPublishable = (comment: ReviewComment): boolean =>
  "anchor" in checkPublishable(comment);

/**
 * Checks whether posting a comment again may succeed after it failed with
 * `error`, so its card offers "Retry post": the controller did not answer
 * (`ConnectionError`), GitHub could not be read or asked to wait
 * (`source-unreadable`, `rate-limited`), or did not answer in time
 * (`publish-timed-out`; the retry looks for the comment before it posts).
 * Any other failure, such as no account chosen or GitHub refusing the
 * comment, fails again the same way until the user changes something, so
 * the card shows only why.
 */
export const canRetryPost = (error: unknown): boolean =>
  error instanceof ConnectionError ||
  hasInvalidStateReason(error, "source-unreadable") ||
  hasInvalidStateReason(error, "rate-limited") ||
  hasInvalidStateReason(error, "publish-timed-out");

/**
 * Returns why `thread` cannot be quoted in a message, in words a card shows
 * where "Add to message" would be, or undefined when it can be: it is about
 * the whole file, so it quotes no lines; its hunk does not hold the lines it
 * is about, or they are one empty line; or its address or its id is one a
 * Review Comment cannot carry, so it could never be matched again.
 */
export const explainUnquotable = (thread: ReviewThread): string | undefined => {
  if (readThreadLines(thread) === undefined) return "About the whole file";
  const excerpt = readThreadExcerpt(thread);
  if (excerpt === undefined || excerpt === "") return "Its lines are not in its diff";
  if (!isReviewThreadUrl(thread.comments[0]!.url)) return "Its address cannot be quoted";
  if (thread.id.length > MAX_EXTERNAL_THREAD_ID_LENGTH) return "Its id is too long to quote";
  return undefined;
};

/**
 * Returns what `reviewComment.create` takes to quote `thread`, a review
 * thread of `entity`, in the user's next message: the lines it quotes on the
 * entity's diff, with the thread's own numbers (`entityDiff`), its comments
 * as the body (`formatReviewThreadBody`), and its origin, whose
 * `externalThreadId` lets the controller and both surfaces match it again.
 * Undefined when the thread cannot be quoted (`explainUnquotable`): a quote
 * never leaves out its thread's id, which would make a second comment the
 * surfaces could not match.
 */
export const buildThreadCommentInput = (
  entity: Pick<TaskLinkedEntity, "id" | "ref">,
  thread: ReviewThread,
): ReviewCommentCreateInput | undefined => {
  if (explainUnquotable(thread) !== undefined) return undefined;
  const lines = readThreadLines(thread)!;
  const first = thread.comments[0]!;
  return {
    anchor: {
      kind: "entityDiff",
      entityId: entity.id,
      path: thread.path,
      side: thread.side,
      ...lines,
      excerpt: cutExcerpt(readThreadExcerpt(thread)!),
    },
    body: formatReviewThreadBody(thread),
    origin: {
      entityId: entity.id,
      entityRef: entity.ref,
      externalThreadId: thread.id,
      author: first.author,
      url: first.url,
    },
  };
};

/**
 * Returns where `thread` is, short: its file's name and its lines, such as
 * `cart.ts:12–14`, or the file's name alone for a thread about the whole
 * file.
 */
export const describeThreadPlace = (
  thread: Pick<ReviewThread, "path" | "startLine" | "line" | "originalLine">,
): string => {
  const name = thread.path.slice(thread.path.lastIndexOf("/") + 1);
  const lines = readThreadLines(thread);
  if (lines === undefined) return name;
  return lines.startLine === lines.endLine
    ? `${name}:${String(lines.endLine)}`
    : `${name}:${String(lines.startLine)}–${String(lines.endLine)}`;
};

/** One write of "Add all to message": a create for a thread no comment quotes, or the include of the open comment that does. */
export type QuoteAllStep =
  | { readonly create: ReviewCommentCreateInput }
  | { readonly include: string };

/** What "Add all to message" writes, and how many threads it leaves out. */
export interface QuoteAllPlan {
  /** One write per thread, in the threads' order. */
  readonly steps: readonly QuoteAllStep[];
  /** How many threads it would add past the most one message carries, left out. */
  readonly over: number;
}

/**
 * Returns what "Add all to message" writes for `threads`, the review threads
 * of `entity`, given `comments`, the session's Review Comments: for each
 * open thread not in the next message yet, in order, the include of the
 * comment that quotes it when that is `open` (by its id, so it needs no
 * lines to quote again), else a create when the thread can be quoted. No
 * more are written than leave the message at `MAX_REVIEW_COMMENTS_PER_INPUT`
 * included comments; `over` counts the threads left out.
 */
export const planQuoteAll = (
  entity: Pick<TaskLinkedEntity, "id" | "ref">,
  threads: readonly ReviewThread[],
  comments: readonly ReviewComment[],
): QuoteAllPlan => {
  const wanted = threads.flatMap((thread): QuoteAllStep[] => {
    if (thread.resolved) return [];
    const quoting = findThreadComment(comments, entity.id, thread);
    if (quoting?.state === "included" || quoting?.state === "sent") return [];
    if (quoting?.state === "open") return [{ include: quoting.id }];
    const input = buildThreadCommentInput(entity, thread);
    return input === undefined ? [] : [{ create: input }];
  });
  const room = Math.max(
    0,
    MAX_REVIEW_COMMENTS_PER_INPUT - comments.filter((each) => each.state === "included").length,
  );
  return { steps: wanted.slice(0, room), over: Math.max(0, wanted.length - room) };
};
