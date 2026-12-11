/**
 * The blocks under a message the user sent, each folded so the bubble holds
 * only the user's words:
 *
 * - the context block: the text that told the agent about things (External
 *   Entities) at the start of its prompt, read only on the session's first
 *   message;
 * - the review block: the Review Comments the message carried, read on any
 *   message (`splitPromptContext`, through `@hercule/client-core`).
 *
 * Over the bubble of a message an artifact's page sent, "From" and the
 * artifact's title say where it came from.
 */
import type { JSX, ReactNode } from "react";
import { describeCommentFolder, describeCommentPlace } from "@hercule/client-core/changes";
import type {
  ArtifactContextLine,
  PromptContextBlock,
  ReviewContextBlock,
} from "@hercule/contract";
import { countComments } from "../review/count-comments";
import { Excerpt } from "../review/excerpt";

// The same disclosure chevron as a details block in markdown: two borders, so
// Safari's own marker never shows.
const SUMMARY =
  "cursor-pointer list-none rounded-control text-meta text-faint [&::-webkit-details-marker]:hidden " +
  "before:mr-2 before:inline-block before:size-[5px] before:-rotate-45 before:border-r-[1.5px] " +
  "before:border-b-[1.5px] before:border-faint before:align-[0.12em] " +
  "[[open]>&]:before:-translate-y-px [[open]>&]:before:rotate-45 " +
  "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-live";

/**
 * Draws the block as it was sent, folded until the reader opens it. The
 * summary reads "Context sent with it" and the block's line count, such as
 * "6 lines". The block is plain text in a monospace box, with its line breaks
 * kept and long lines wrapped.
 */
export function MessageContext({ context }: { readonly context: PromptContextBlock }): JSX.Element {
  return (
    <details className="max-w-[80%]">
      <summary className={SUMMARY}>
        Context sent with it · {String(context.lineCount)} lines
      </summary>
      <pre className="mt-1 rounded-card border border-line-soft bg-surface px-3 py-2 font-mono text-fine leading-5 wrap-break-word whitespace-pre-wrap text-ink">
        {context.text}
      </pre>
    </details>
  );
}

/**
 * Returns who wrote a sent comment, as its card names them: nothing for the
 * user, "Finding" for a session, and the reviewer's name for a comment that
 * quotes an outside review thread.
 */
const nameAuthor = (author: string): string | undefined =>
  author === "user" ? undefined : author.startsWith("session:") ? "Finding" : author;

/**
 * Draws the Review Comments a message carried, folded until the reader opens
 * it: "Review · N comments", then a card per comment as it was sent, drawn
 * as GitHub draws one: a head with its file and lines, and who wrote it when
 * not the user, then the lines it quotes, then its text. A long path loses
 * the end of its folders to an ellipsis, so the file's name and lines always
 * show.
 */
export function ReviewFold({ review }: { readonly review: ReviewContextBlock }): JSX.Element {
  return (
    <details className="max-w-[80%]">
      <summary className={SUMMARY}>Review · {countComments(review.comments.length)}</summary>
      <ol className="mt-1 flex w-full flex-col gap-1.5">
        {review.comments.map((comment) => {
          const author = nameAuthor(comment.author);
          const folder = describeCommentFolder(comment.path);
          return (
            <li
              key={comment.id}
              className="overflow-hidden rounded-card border border-line-soft bg-surface text-row text-ink"
            >
              <p className="flex items-center gap-2 border-b border-line-soft px-3 py-2 text-meta">
                <span className="flex min-w-0 font-mono text-fine text-muted" title={comment.path}>
                  <span className="truncate">{folder}</span>
                  <span className="shrink-0 whitespace-pre">
                    {folder === "" ? "" : "/"}
                    {describeCommentPlace(comment)}
                  </span>
                </span>
                {author === undefined ? null : (
                  <span className="shrink-0 text-faint">{author}</span>
                )}
              </p>
              <Excerpt
                excerpt={comment.excerpt}
                path={comment.path}
                firstLine={comment.startLine}
                className="mt-0 rounded-none border-x-0 border-t-0"
              />
              <p className="px-3 py-2 wrap-break-word whitespace-pre-wrap">{comment.body}</p>
            </li>
          );
        })}
      </ol>
    </details>
  );
}

/**
 * Draws a message's bubble and, on the right like the bubble, "From" and the
 * artifact's title over it, and the folded context block and the folded
 * review block under it, each when the message carries one. Returns the
 * bubble alone when there is none, so a plain message keeps its layout.
 */
export function WithMessageContext({
  context,
  review,
  artifact,
  children,
}: {
  readonly context: PromptContextBlock | undefined;
  readonly review: ReviewContextBlock | undefined;
  /** The Artifact Revision whose page sent the message, when one did. */
  readonly artifact: ArtifactContextLine | undefined;
  /** The message's bubble. */
  readonly children: ReactNode;
}): JSX.Element {
  if (context === undefined && review === undefined && artifact === undefined)
    return <>{children}</>;
  return (
    <div className="flex w-full flex-col items-end gap-1">
      {artifact === undefined ? null : (
        <p className="flex max-w-[80%] items-center gap-1.5 text-meta text-faint">
          <svg
            viewBox="0 0 16 16"
            className="size-3 shrink-0"
            fill="none"
            stroke="currentColor"
            strokeWidth={1.3}
            aria-hidden="true"
          >
            <rect x="2.5" y="3" width="11" height="10" rx="2" />
            <path d="M2.5 6h11" />
          </svg>
          <span className="min-w-0 truncate">From {artifact.title}</span>
        </p>
      )}
      {children}
      {context === undefined ? null : <MessageContext context={context} />}
      {review === undefined ? null : <ReviewFold review={review} />}
    </div>
  );
}
