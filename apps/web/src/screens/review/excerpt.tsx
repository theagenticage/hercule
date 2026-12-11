/** The lines a Review Comment quotes, as a card and the sent review fold show them. */
import type { JSX } from "react";
import { readFileLanguage } from "@hercule/client-core/syntax";
import { cn } from "@hercule/ui";
import { useSyntaxRuns } from "../code-block";

/**
 * Renders `excerpt`, the lines a comment quotes from the file at `path`,
 * numbered from `firstLine`, in the code face and coloured by the file's
 * language. The numbers are one column beside the code, as wide as the
 * longest number. A long line scrolls inside the box rather than wrapping,
 * so the code keeps its shape. `className` changes the box's spacing and
 * border, merged over its own.
 */
export function Excerpt({
  excerpt,
  path,
  firstLine,
  className,
}: {
  readonly excerpt: string;
  readonly path: string;
  readonly firstLine: number;
  readonly className?: string;
}): JSX.Element {
  const runs = useSyntaxRuns(excerpt, readFileLanguage(path));
  const numbers = excerpt.split("\n").map((_, index) => firstLine + index);
  return (
    <pre
      className={cn(
        "mt-1.5 flex overflow-x-auto rounded-control border border-line-soft bg-surface py-1 font-mono text-fine leading-5 text-ink",
        className,
      )}
    >
      <span className="min-w-9 shrink-0 px-3 text-right text-faint select-none" aria-hidden="true">
        {numbers.join("\n")}
      </span>
      <code className="pr-3 whitespace-pre">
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
