/**
 * The compact list of a read's Changed Files, which "N files" in the
 * toolbar shows and hides. A press on a row scrolls the diffs to that file.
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
    <nav
      aria-label="Changed files"
      className="mx-4 mb-2 max-h-[132px] shrink-0 overflow-y-auto rounded-card border border-line-soft bg-raised p-1"
    >
      <ul className="flex flex-col">
        {files.map((file) => {
          const slash = file.path.lastIndexOf("/");
          return (
            <li key={file.path}>
              <button
                type="button"
                title={file.path}
                onClick={() => {
                  onPick(file.path);
                }}
                className="flex h-7 w-full cursor-pointer items-center gap-2 rounded-control px-2 text-left text-meta text-ink hover:bg-line-soft focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-live"
              >
                <ChangeMark change={file.change} />
                <span className="max-w-full shrink-0 truncate font-mono text-fine">
                  {file.path.slice(slash + 1)}
                </span>
                <span className="min-w-0 flex-1 truncate text-fine text-faint">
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
