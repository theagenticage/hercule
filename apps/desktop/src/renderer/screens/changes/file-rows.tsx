/**
 * The compact list of a read's Changed Files, which "N files" in the
 * toolbar shows and hides (spec 17 §Change views). A press on a row scrolls
 * the diffs to that file.
 */
import type { JSX } from "react";
import type { ChangedFile } from "@hercule/contract";
import { ChangeCounts, ChangeMark } from "./change-counts";

/**
 * Renders one row per file of `files`, in their order: the change's mark,
 * the file's name, its folder, and its lines added and removed. A press
 * calls `onPick` with the file's path.
 */
export function FileRows({
  files,
  onPick,
}: {
  readonly files: readonly ChangedFile[];
  readonly onPick: (path: string) => void;
}): JSX.Element {
  return (
    <nav className="changes-file-rows" aria-label="Changed files">
      <ul>
        {files.map((file) => {
          const slash = file.path.lastIndexOf("/");
          return (
            <li key={file.path}>
              <button
                type="button"
                className="changes-file-row"
                title={file.path}
                onClick={() => {
                  onPick(file.path);
                }}
              >
                <ChangeMark change={file.change} />
                <span className="changes-file-row-name">{file.path.slice(slash + 1)}</span>
                <span className="changes-file-row-dir">
                  {file.path.slice(0, Math.max(slash, 0))}
                </span>
                <ChangeCounts additions={file.additions} deletions={file.deletions} />
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
