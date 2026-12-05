/**
 * The Changes surface's toolbar: one quiet line under the pane's tabs (spec
 * 17 §Change views, Toolbar). It takes values and callbacks and reads
 * nothing.
 */
import type { JSX } from "react";
import { keyDiffScope, type DiffScopeChoice } from "@hercule/client-core/changes";
import type { DiffLayout } from "@hercule/contract";
import { useAgeWords } from "../../app/age-clock";
import { ChevronDownIcon } from "../../icons/chevron-down";
import { WrapIcon } from "../../icons/wrap";
import { usePopoverMenu } from "../use-popover-menu";
import { ChangeCounts } from "./change-counts";

/** What the toolbar knows of the read it shows: its files and lines, once it has some. */
export interface ToolbarRead {
  readonly files: number;
  readonly additions: number;
  readonly deletions: number;
}

/**
 * Renders the toolbar:
 *
 * - the Diff Scope as words with a chevron, which open the scopes in
 *   `scopes`, with `shownScopeKey` checked; `scopeNote` says why a scope is
 *   missing, such as a checkout with no base. Nothing, while no read has
 *   named the scopes yet;
 * - "N files", a button that shows and hides the file list;
 * - the lines added and removed;
 * - when `staleSince` is set, the time of the read shown, because the
 *   workspace changed after it or a read since failed;
 * - stacked or split, wrap, and Refresh, which says "Refreshing…" while a
 *   read runs and does nothing while `refreshDisabled`.
 */
export function ChangesToolbar({
  scopes,
  shownScopeKey,
  scopeNote,
  read,
  fileListOpen,
  look,
  staleSince,
  refreshing,
  refreshDisabled,
  onPickScope,
  onToggleFileList,
  onPickLayout,
  onToggleWrap,
  onRefresh,
}: {
  readonly scopes: readonly DiffScopeChoice[];
  readonly shownScopeKey: string | undefined;
  readonly scopeNote: string | undefined;
  readonly read: ToolbarRead | undefined;
  readonly fileListOpen: boolean;
  readonly look: { readonly layout: DiffLayout; readonly wrap: boolean };
  readonly staleSince: string | undefined;
  readonly refreshing: boolean;
  /** True while nothing can be read, such as while the runner is offline. */
  readonly refreshDisabled: boolean;
  readonly onPickScope: (choice: DiffScopeChoice) => void;
  readonly onToggleFileList: () => void;
  readonly onPickLayout: (layout: DiffLayout) => void;
  readonly onToggleWrap: () => void;
  readonly onRefresh: () => void;
}): JSX.Element {
  return (
    <div className="changes-toolbar" role="toolbar" aria-label="Changes">
      {scopes.length === 0 ? null : (
        <ScopePicker
          scopes={scopes}
          shownKey={shownScopeKey}
          note={scopeNote}
          onPick={onPickScope}
        />
      )}
      {read === undefined ? null : (
        <>
          <button
            type="button"
            className="changes-file-count"
            aria-pressed={fileListOpen}
            aria-label={`${String(read.files)} ${read.files === 1 ? "file" : "files"}, ${fileListOpen ? "hide" : "show"} the list`}
            disabled={read.files === 0}
            onClick={onToggleFileList}
          >
            {read.files} {read.files === 1 ? "file" : "files"}
          </button>
          {read.files === 0 ? null : (
            <ChangeCounts additions={read.additions} deletions={read.deletions} />
          )}
        </>
      )}
      <span className="changes-toolbar-gap" />
      {staleSince === undefined ? null : <StaleSince at={staleSince} />}
      <div className="seg changes-layout" role="group" aria-label="Layout">
        <button
          type="button"
          aria-pressed={look.layout === "stacked"}
          onClick={() => {
            onPickLayout("stacked");
          }}
        >
          Stacked
        </button>
        <button
          type="button"
          aria-pressed={look.layout === "split"}
          onClick={() => {
            onPickLayout("split");
          }}
        >
          Split
        </button>
      </div>
      <button
        type="button"
        className={look.wrap ? "icon-btn is-on" : "icon-btn"}
        aria-pressed={look.wrap}
        aria-label="Wrap lines"
        title="Wrap lines"
        onClick={onToggleWrap}
      >
        <WrapIcon size={16} />
      </button>
      <button
        type="button"
        className="btn btn--quiet btn--sm"
        disabled={refreshDisabled}
        aria-disabled={refreshing}
        onClick={() => {
          if (!refreshing) onRefresh();
        }}
      >
        {refreshing ? "Refreshing…" : "Refresh"}
      </button>
    </div>
  );
}

/**
 * Renders the scope as words with a chevron, and the scopes in a menu
 * under it, each with its quieter detail. With a single scope there is
 * nothing to pick, so the words show without the chevron, and `note` says
 * why.
 */
function ScopePicker({
  scopes,
  shownKey,
  note,
  onPick,
}: {
  readonly scopes: readonly DiffScopeChoice[];
  readonly shownKey: string | undefined;
  readonly note: string | undefined;
  readonly onPick: (choice: DiffScopeChoice) => void;
}): JSX.Element {
  const { triggerProps, menuProps, buildItemProps, close } = usePopoverMenu();
  // The surface always names one of `scopes`; the first stands in should it not.
  const shown = scopes.find((choice) => keyDiffScope(choice.scope) === shownKey) ?? scopes[0]!;
  if (scopes.length < 2) {
    return (
      <span className="changes-scope" title={note}>
        <b>{shown.label}</b>
      </span>
    );
  }
  return (
    <span className="changes-scope-wrap">
      <button
        type="button"
        className="changes-scope"
        aria-label={`Which changes: ${shown.label}`}
        {...triggerProps}
      >
        <b>{shown.label}</b>
        <ChevronDownIcon size={12} />
      </button>
      <div
        {...menuProps}
        popover="auto"
        role="menu"
        aria-label="Which changes"
        className="pop popover-menu changes-scope-menu"
      >
        {scopes.map((choice) => {
          const key = keyDiffScope(choice.scope);
          return (
            <button
              key={key}
              type="button"
              {...buildItemProps(key, { checked: key === shownKey })}
              onClick={() => {
                close();
                onPick(choice);
              }}
            >
              <span className="changes-scope-label">{choice.label}</span>
              <span className="changes-scope-detail">{choice.detail}</span>
            </button>
          );
        })}
      </div>
    </span>
  );
}

/** Renders the time of the read shown, such as "Read 4 minutes ago", while a newer one may differ. */
function StaleSince({ at }: { readonly at: string }): JSX.Element {
  const age = useAgeWords(at, true);
  return (
    <span
      className="changes-stale"
      title="The workspace changed after this read, or the last read failed. Refresh to read it again."
    >
      Read {age}
    </span>
  );
}
