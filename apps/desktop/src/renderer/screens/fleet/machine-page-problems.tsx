import type { JSX } from "react";
import type { FolderProblemRow, RunnerProblemBlock } from "@hercule/client-core/machine-page";
import { CheckIcon } from "../../icons/check";
import { CopyIcon } from "../../icons/copy";
import { useCopyResult } from "../use-copy-result";
import { FleetText } from "./fleet-text";
import "./machine-page-problems.css";

/** Renders a command in a mono block with the button that copies it. */
function CopyCommand({ command }: { readonly command: string }): JSX.Element {
  const { result, copy } = useCopyResult();
  const label = result === "copied" ? "Copied" : result === "failed" ? "Copy failed" : "Copy";
  return (
    <div className="machine-page-problem-command">
      <code className="machine-page-problem-code">{command}</code>
      <button
        type="button"
        className="btn btn--sm"
        onClick={() => {
          copy(command);
        }}
      >
        {result === "copied" ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
        {label}
      </button>
    </div>
  );
}

/** Renders one folder: its path, why it could not be removed, and what the user does about it. */
function FolderRow({ row }: { readonly row: FolderProblemRow }): JSX.Element {
  return (
    <li className="machine-page-problem-folder">
      <code className="machine-page-problem-path">{row.path}</code>
      <p>{row.reason}</p>
      {row.action.kind === "run" ? (
        <>
          <p>{row.action.intro}</p>
          <CopyCommand command={row.action.command} />
        </>
      ) : (
        <p>{row.action.text}</p>
      )}
    </li>
  );
}

/**
 * Renders the Runner Problems of a machine's page, one block for each kind in
 * the order `blocks` holds them, or nothing for a machine with none. It draws
 * what `blocks` holds and works out nothing.
 *
 * - The exit shows the runner's last error in a mono block. It takes the
 *   place of the offline banner, so the page draws no banner under it.
 * - The folders show one row each. A row with a command has a Copy button
 *   that puts the command on the clipboard and says so for a moment.
 */
export function MachinePageProblems({
  blocks,
}: {
  readonly blocks: readonly RunnerProblemBlock[];
}): JSX.Element | null {
  if (blocks.length === 0) return null;
  return (
    <div className="machine-page-problems">
      {blocks.map((block) => (
        <section key={block.kind} className="machine-page-problem" aria-label={block.title}>
          <h3 className="machine-page-problem-title">{block.title}</h3>
          {block.kind === "exited" ? (
            <>
              <p>{block.text}</p>
              <code className="machine-page-problem-code">{block.error}</code>
            </>
          ) : (
            <ul className="machine-page-problem-folders">
              {block.rows.map((row) => (
                <FolderRow key={row.path} row={row} />
              ))}
            </ul>
          )}
          <p>
            <FleetText parts={block.foot} />
          </p>
        </section>
      ))}
    </div>
  );
}
