import type { JSX } from "react";
import type { ProposedChangeLine, ProposedFileChange } from "@hercule/client-core";
import { cn } from "@hercule/ui";

const LINE_CLASS: Record<ProposedChangeLine["kind"], string> = {
  context: "",
  removed: "bg-fail/12",
  added: "bg-ok/14",
  note: "text-muted",
};

const SIGN_CLASS: Record<ProposedChangeLine["kind"], string> = {
  context: "",
  removed: "text-fail",
  added: "text-ok",
  note: "",
};

/**
 * Renders the changes an edit's approval proposes, one box per file: its
 * path, then each replacement as the lines it removes and the lines it adds,
 * between the lines it keeps. A write of a new file shows added lines only.
 * A replacement of every match says so above its lines, and `note`, when the
 * changes are only part of the change, follows the boxes.
 *
 * `buildApprovalCard` already bounds the lines, so all of them are drawn. The
 * boxes scroll within a bound together, so they never push the composer off
 * the screen, and a long line scrolls sideways rather than wrapping, so the
 * code keeps its shape. A removed or added line's mark is an image named
 * "Removed" or "Added", so a screen reader tells them apart as the colours do.
 */
export function ProposedChanges({
  changes,
  note,
}: {
  readonly changes: readonly ProposedFileChange[];
  readonly note: string | null;
}): JSX.Element {
  return (
    <div className="mt-1 flex flex-col gap-1">
      <div className="flex max-h-60 flex-col gap-1.5 overflow-y-auto">
        {changes.map((file) => (
          <div
            key={file.path}
            className="shrink-0 overflow-hidden rounded-[6px] border border-line-soft bg-raised"
          >
            <div className="px-2 py-0.5 font-mono text-[11px] break-all text-ink">{file.path}</div>
            {file.hunks.map((hunk, hunkIndex) => (
              // A file's hunks never change order, so the position is a hunk's identity.
              <div key={hunkIndex} className="border-t border-line-soft">
                {hunk.note === null ? null : (
                  <div className="px-2 pt-0.5 text-fine text-muted">{hunk.note}</div>
                )}
                <pre className="m-0 overflow-x-auto py-0.5 font-mono text-[11px] leading-[1.5] text-ink">
                  <span className="block w-max min-w-full">
                    {hunk.lines.map((line, lineIndex) => (
                      <span
                        key={lineIndex}
                        data-kind={line.kind}
                        className={cn("block pr-2 whitespace-pre", LINE_CLASS[line.kind])}
                      >
                        <span
                          {...(line.label === null
                            ? { "aria-hidden": true }
                            : { role: "img", "aria-label": line.label })}
                          className={cn(
                            "inline-block w-5 text-center select-none",
                            SIGN_CLASS[line.kind],
                          )}
                        >
                          {line.sign ?? " "}
                        </span>
                        {line.text}
                        {line.carriageReturn ? (
                          <span
                            role="img"
                            aria-label="carriage return"
                            className="text-muted select-none"
                          >
                            ␍
                          </span>
                        ) : null}
                      </span>
                    ))}
                  </span>
                </pre>
              </div>
            ))}
          </div>
        ))}
      </div>
      {note === null ? null : <p className="text-fine text-muted">{note}</p>}
    </div>
  );
}
