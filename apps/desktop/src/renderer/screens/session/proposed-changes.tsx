import type { JSX } from "react";
import type { ProposedChangeLine, ProposedFileChange } from "@hercule/client-core";

const SIGN: Record<ProposedChangeLine["kind"], string> = {
  context: " ",
  removed: "-",
  added: "+",
  note: " ",
};

/**
 * Renders the changes an edit's approval proposes, one box per file: its
 * path, then each replacement as the lines it removes and the lines it adds,
 * between the lines it keeps, in the diff's colours. A write of a new file
 * shows added lines only. A replacement of every match says so above its
 * lines, and `note`, when the changes are only part of the change, follows
 * the boxes.
 *
 * `buildApprovalCard` already bounds the lines, so all of them are drawn. A
 * removed or added line's mark is an image named "Removed" or "Added", so a
 * screen reader tells them apart as the colours do; a hidden span of text
 * would count as clipped text in `ui:metrics`.
 */
export function ProposedChanges({
  changes,
  note,
}: {
  readonly changes: readonly ProposedFileChange[];
  readonly note: string | null;
}): JSX.Element {
  return (
    <>
      <div className="dock-changes">
        {changes.map((file) => (
          <div key={file.path} className="dock-change">
            <div className="dock-change-path">{file.path}</div>
            {file.hunks.map((hunk, hunkIndex) => (
              // A file's hunks never change order, so the position is a hunk's identity.
              <div key={hunkIndex} className="dock-change-hunk">
                {hunk.note === null ? null : <div className="dock-change-note">{hunk.note}</div>}
                <pre className="dock-change-lines">
                  <span className="dock-change-rows">
                    {hunk.lines.map((line, lineIndex) => (
                      <span key={lineIndex} className="dock-change-line" data-kind={line.kind}>
                        <span
                          className="dock-change-sign"
                          {...(line.label === null
                            ? { "aria-hidden": true }
                            : { role: "img", "aria-label": line.label })}
                        >
                          {SIGN[line.kind]}
                        </span>
                        {line.text}
                      </span>
                    ))}
                  </span>
                </pre>
              </div>
            ))}
          </div>
        ))}
      </div>
      {note === null ? null : <p className="dock-changes-incomplete">{note}</p>}
    </>
  );
}
