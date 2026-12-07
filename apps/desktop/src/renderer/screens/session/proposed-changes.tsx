import type { JSX } from "react";
import type { ProposedFileChange } from "@hercule/client-core";
import "../changes/suggestion.css";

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
          <div key={file.path} className="suggestion dock-change">
            <div className="suggestion-head dock-change-path">{file.path}</div>
            {file.hunks.map((hunk, hunkIndex) => (
              // A file's hunks never change order, so the position is a hunk's identity.
              <div key={hunkIndex} className="dock-change-hunk">
                {hunk.note === null ? null : <div className="dock-change-note">{hunk.note}</div>}
                <pre className="suggestion-lines dock-change-lines">
                  <span className="dock-change-rows">
                    {hunk.lines.map((line, lineIndex) => (
                      <span
                        key={lineIndex}
                        className="suggestion-line dock-change-line"
                        data-kind={line.kind}
                      >
                        <span
                          className="suggestion-sign dock-change-sign"
                          {...(line.label === null
                            ? { "aria-hidden": true }
                            : { role: "img", "aria-label": line.label })}
                        >
                          {line.sign ?? " "}
                        </span>
                        {line.text}
                        {line.carriageReturn ? (
                          <span className="dock-change-cr" role="img" aria-label="carriage return">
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
      {note === null ? null : <p className="dock-changes-incomplete">{note}</p>}
    </>
  );
}
