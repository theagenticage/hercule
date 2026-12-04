/**
 * The mark of what an outside source says (spec 14 §Change views on the
 * thread surface): an arrow out of a box, on the 12px grid in the ink it
 * sits in. A pull request's review thread carries it beside its author, a
 * file's header beside its count of open threads, and a link that opens a
 * thing at its source as its only content, so it never reads as the
 * attention dot of the comments that wait on the user (`CommentBubble`).
 */
import type { JSX } from "react";
import { cn } from "@hercule/ui";

/** Renders the source's mark, 12px, or `className`'s size. */
export function SourceMark({ className }: { readonly className?: string }): JSX.Element {
  return (
    <svg
      viewBox="0 0 12 12"
      className={cn("size-3 shrink-0", className)}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.15}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M7 1.5h3.5V5M10.5 1.5 6 6M9 7.5v2a1 1 0 0 1-1 1H2.5a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h2" />
    </svg>
  );
}
