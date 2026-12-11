/**
 * The Review Comments a sent message carried, folded under its bubble (spec
 * 17 §Change views, Review Comments): "Review · N comments", which opens in
 * place to each comment as it was sent.
 */
import { useState, type JSX } from "react";
import { describeCommentFolder, describeCommentPlace } from "@hercule/client-core/changes";
import type { ReviewContextBlock } from "@hercule/contract";
import { ChevronRightIcon } from "../../icons/chevron-right";
import { HOLDS_PLACE_PROPS } from "../session/message-list";
import { Excerpt } from "./excerpt";
import { countComments } from "./review-chips";
import "./review.css";

/**
 * Returns who wrote a sent comment, as its card names them: nothing for the
 * user, "Finding" for a session, and the reviewer's name for a comment that
 * quotes an outside review thread.
 */
const nameAuthor = (author: string): string | undefined =>
  author === "user" ? undefined : author.startsWith("session:") ? "Finding" : author;

/**
 * Renders the fold of `review`, the review block a message carried: a button
 * that reads "Review · N comments" and, while open, a card per comment drawn
 * as GitHub draws one: a head with its file and lines, and who wrote it when
 * not the user, then the lines it quotes, then its text. A long path loses
 * the end of its folders to an ellipsis, so the file's name and lines always
 * show. It is folded when it mounts, and, like the context fold, folded
 * again when the transcript scrolls it out of view and back.
 */
export function ReviewFold({ review }: { readonly review: ReviewContextBlock }): JSX.Element {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        className="msg-ctx review-fold"
        {...HOLDS_PLACE_PROPS}
        aria-expanded={open}
        onClick={() => {
          setOpen(!open);
        }}
      >
        <ChevronRightIcon size={12} />
        Review · {countComments(review.comments.length)}
      </button>
      {open ? (
        <ol className="review-sent">
          {review.comments.map((comment) => {
            const author = nameAuthor(comment.author);
            const folder = describeCommentFolder(comment.path);
            return (
              <li key={comment.id} className="review-sent-card">
                <p className="review-sent-head">
                  <span className="review-place" title={comment.path}>
                    <span className="review-place-folder">{folder}</span>
                    <span>
                      {folder === "" ? "" : "/"}
                      {describeCommentPlace(comment)}
                    </span>
                  </span>
                  {author === undefined ? null : <span className="review-who">{author}</span>}
                </p>
                <Excerpt
                  excerpt={comment.excerpt}
                  path={comment.path}
                  firstLine={comment.startLine}
                />
                <p className="review-body">{comment.body}</p>
              </li>
            );
          })}
        </ol>
      ) : null}
    </>
  );
}
