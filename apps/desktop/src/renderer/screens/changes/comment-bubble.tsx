/**
 * The one mark of Review Comments that wait on the user (spec 17 §Change
 * views, Review Comments): an amber bubble with their count, on a Changes
 * tab, a card row and an Agents row.
 */
import type { JSX } from "react";
import { ChatIcon } from "../../icons/chat";
import "./change-counts.css";

/** Renders `count` comments that wait on the user as the amber bubble, or nothing for none. */
export function CommentBubble({ count }: { readonly count: number }): JSX.Element | null {
  if (count === 0) return null;
  return (
    <span
      className="comment-bubble"
      role="img"
      aria-label={`${String(count)} review ${count === 1 ? "comment waits" : "comments wait"} on you`}
    >
      <ChatIcon size={12} />
      {count}
    </span>
  );
}
