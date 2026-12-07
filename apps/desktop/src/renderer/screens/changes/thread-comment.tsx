/** One comment of an outside review thread: its time, and its body drawn as Markdown. */
import { useId, type JSX } from "react";
import { splitSuggestions } from "@hercule/client-core/changes";
import type { ReviewThread } from "@hercule/contract";
import { Markdown } from "../session/markdown";
import { AgeLabel } from "../age-label";
import "./suggestion.css";

type ThreadComment = ReviewThread["comments"][number];

/**
 * Renders when `comment` was written, as an age such as "20m" that links to
 * the comment on its source. The link opens in the default browser, as every
 * `_blank` link does (main's window-open handler), and the full time is its
 * tooltip.
 */
export function CommentTime({ comment }: { readonly comment: ThreadComment }): JSX.Element {
  const descriptionId = useId();
  return (
    <a
      className="changes-thread-time"
      href={comment.url}
      target="_blank"
      rel="noreferrer"
      title={new Date(comment.createdAt).toLocaleString()}
    >
      <AgeLabel at={comment.createdAt} onScreen descriptionId={descriptionId} as="span" />
    </a>
  );
}

/**
 * Renders a suggested change: the lines the comment is about, as removed
 * lines, and `lines`, the suggestion, as added lines. `replaced` is undefined
 * when the thread quotes no lines, and then only the added lines show.
 */
function SuggestedChange({
  replaced,
  lines,
}: {
  readonly replaced: string | undefined;
  readonly lines: readonly string[];
}): JSX.Element {
  const removed = replaced === undefined ? [] : replaced.split("\n");
  return (
    <div className="suggestion changes-suggest">
      <div className="suggestion-head changes-suggest-head">Suggested change</div>
      <pre className="suggestion-lines changes-suggest-lines">
        {removed.map((line, index) => (
          <span
            key={`-${String(index)}`}
            className="suggestion-line changes-suggest-line"
            data-kind="removed"
          >
            <span className="suggestion-sign changes-suggest-sign" aria-hidden="true">
              -
            </span>
            <code>{line}</code>
          </span>
        ))}
        {lines.map((line, index) => (
          <span
            key={`+${String(index)}`}
            className="suggestion-line changes-suggest-line"
            data-kind="added"
          >
            <span className="suggestion-sign changes-suggest-sign" aria-hidden="true">
              +
            </span>
            <code>{line}</code>
          </span>
        ))}
      </pre>
    </div>
  );
}

/**
 * Renders the body of a thread's comment: Markdown, with each suggestion
 * block drawn as a suggested change against `replaced`, the lines the thread
 * is about.
 */
export function CommentBody({
  body,
  replaced,
}: {
  readonly body: string;
  readonly replaced: string | undefined;
}): JSX.Element {
  return (
    <>
      {splitSuggestions(body).map((part, index) =>
        part.type === "suggestion" ? (
          <SuggestedChange key={index} replaced={replaced} lines={part.lines} />
        ) : (
          // A body's parts never change order, so the position is a part's identity.
          <div key={index} className="msg-body changes-thread-body">
            <Markdown text={part.text} />
          </div>
        ),
      )}
    </>
  );
}
