/**
 * The one mark of Review Comments that wait on the user (spec 14 §Change
 * views on the thread surface): their count beside a dot, in the attention
 * hue, at word and dot scale. A Changes tab, a file's header and the Thread
 * Card's Changes row draw it alike.
 */
import type { JSX } from "react";

/** Renders `count` comments that wait on the user, or nothing for none. */
export function CommentBubble({ count }: { readonly count: number }): JSX.Element | null {
  if (count === 0) return null;
  const words = `${String(count)} review ${count === 1 ? "comment waits" : "comments wait"} on you`;
  return (
    <span
      role="img"
      aria-label={words}
      title={words}
      className="flex shrink-0 items-center gap-1 font-mono text-fine text-attn tabular-nums"
    >
      <span className="size-1.5 rounded-full bg-attn" aria-hidden="true" />
      {count}
    </span>
  );
}
