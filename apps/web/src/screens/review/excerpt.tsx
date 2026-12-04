/** The lines a Review Comment quotes, as a card and the sent review fold show them. */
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
    <pre className="mt-1.5 overflow-x-auto rounded-control border border-line-soft bg-surface py-1 font-mono text-fine leading-5 text-ink">
      {excerpt.split("\n").map((line, index) => (
        <span key={index} className="flex">
          <span
            className="w-9 shrink-0 pr-2.5 text-right text-faint select-none"
            aria-hidden="true"
          >
            {firstLine + index}
          </span>
          <code className="pr-2.5 whitespace-pre">{line}</code>
        </span>
      ))}
    </pre>
  );
}
