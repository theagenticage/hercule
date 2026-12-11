/** The lines a Review Comment quotes, as a card shows them under its place. */
import type { JSX } from "react";
import { readFileLanguage } from "@hercule/client-core/syntax";
import { useSyntaxRuns } from "../syntax/use-syntax-runs";

/**
 * Renders `excerpt`, the lines a comment quotes from the file at `path`,
 * numbered from `firstLine`, in the code face and coloured by the file's
 * language. The numbers are one column beside the code, as wide as the
 * longest number. A long line scrolls inside the box rather than wrapping,
 * so the code keeps its shape.
 */
export function Excerpt({
  excerpt,
  path,
  firstLine,
}: {
  readonly excerpt: string;
  readonly path: string;
  readonly firstLine: number;
}): JSX.Element {
  const runs = useSyntaxRuns(excerpt, readFileLanguage(path));
  const numbers = excerpt.split("\n").map((_, index) => firstLine + index);
  return (
    <pre className="review-excerpt">
      <span className="review-excerpt-no" aria-hidden="true">
        {numbers.join("\n")}
      </span>
      <code>
        {runs === null
          ? excerpt
          : runs.map((run, index) =>
              run.color === undefined ? (
                run.text
              ) : (
                <span key={index} style={{ color: run.color }}>
                  {run.text}
                </span>
              ),
            )}
      </code>
    </pre>
  );
}
