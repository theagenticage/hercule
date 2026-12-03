/** The lines a Review Comment quotes, as a card shows them under its place. */
import type { JSX } from "react";

/**
 * Renders `excerpt`, the lines a comment quotes, numbered from `firstLine`,
 * in the code face. A long line scrolls inside the box rather than wrapping,
 * so the code keeps its shape.
 */
export function Excerpt({
  excerpt,
  firstLine,
}: {
  readonly excerpt: string;
  readonly firstLine: number;
}): JSX.Element {
  return (
    <pre className="review-excerpt">
      {excerpt.split("\n").map((line, index) => (
        <span key={index} className="review-excerpt-line">
          <span className="review-excerpt-no" aria-hidden="true">
            {firstLine + index}
          </span>
          <code>{line}</code>
        </span>
      ))}
    </pre>
  );
}
