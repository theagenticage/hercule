/**
 * The Changes surface's toolbar: one quiet line under the pane's tabs. It
 * takes values and callbacks and reads nothing.
 */
import { useState, type JSX } from "react";
import { describeAge } from "@hercule/client-core";
import { keyDiffScope, type DiffScopeChoice } from "@hercule/client-core/changes";
import type { DiffLayout } from "@hercule/contract";
import {
  Button,
  Popover,
  PopoverContent,
  PopoverTrigger,
  SegmentedControl,
  SegmentedControlItem,
  cn,
  useMinuteClock,
} from "@hercule/ui";
import { ChangeCounts } from "./change-counts";

/** What the toolbar knows of the read it shows: its files and lines, once it has some. */
export interface ToolbarRead {
  readonly files: number;
  readonly additions: number;
  readonly deletions: number;
}

/** A focus ring inside a control, which the toolbar's row would clip outside it. */
const FOCUS = "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-live";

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
  layout,
  wrap,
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
  readonly layout: DiffLayout;
  readonly wrap: boolean;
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
    <div
      role="toolbar"
      aria-label="Changes"
      className="flex min-h-8 shrink-0 items-center gap-1.5 px-4 pb-2 text-meta"
    >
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
          <FileListToggle
            files={read.files}
            label={countFiles(read.files)}
            open={fileListOpen}
            onToggle={onToggleFileList}
          />
          {read.files === 0 ? null : (
            <ChangeCounts additions={read.additions} deletions={read.deletions} />
          )}
        </>
      )}
      <span className="flex-1" />
      {staleSince === undefined ? null : <StaleSince at={staleSince} />}
      <LookControls
        layout={layout}
        wrap={wrap}
        onPickLayout={onPickLayout}
        onToggleWrap={onToggleWrap}
      />
      <Button
        variant="quiet"
        disabled={refreshDisabled}
        aria-disabled={refreshing || undefined}
        onClick={() => {
          if (!refreshing) onRefresh();
        }}
        className="h-6 px-2 text-meta"
      >
        {refreshing ? "Refreshing…" : "Refresh"}
      </Button>
    </div>
  );
}

/** Returns "1 file" or "N files". */
export const countFiles = (count: number): string =>
  `${String(count)} ${count === 1 ? "file" : "files"}`;

/**
 * Renders "N files", `label`, a button that shows and hides the list of the
 * `files` files read, pressed while it shows (`open`). With no file it is
 * disabled.
 */
export function FileListToggle({
  files,
  label,
  open,
  onToggle,
}: {
  readonly files: number;
  readonly label: string;
  readonly open: boolean;
  readonly onToggle: () => void;
}): JSX.Element {
  return (
    <button
      type="button"
      aria-pressed={open}
      aria-label={`${countFiles(files)}, ${open ? "hide" : "show"} the list`}
      disabled={files === 0}
      onClick={onToggle}
      className={cn(
        "h-6 shrink-0 rounded-control px-1.5 text-muted tabular-nums enabled:cursor-pointer enabled:hover:bg-line-soft enabled:hover:text-ink aria-pressed:bg-line-soft aria-pressed:text-ink",
        FOCUS,
      )}
    >
      {label}
    </button>
  );
}

/** One layout segment: an icon in the control's 18px of height, 24px wide. */
const LAYOUT_ITEM = "flex w-6 flex-none items-center justify-center p-0";

/** The attributes of a layout glyph, drawn like the wrap glyph beside it. */
const GLYPH = {
  viewBox: "0 0 12 12",
  className: "size-3",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.15,
  strokeLinecap: "round",
  strokeLinejoin: "round",
  "aria-hidden": true,
} as const;

/** Renders how a diff is drawn: stacked or split (`layout`), and whether long lines wrap. */
export function LookControls({
  layout,
  wrap,
  onPickLayout,
  onToggleWrap,
}: {
  readonly layout: DiffLayout;
  readonly wrap: boolean;
  readonly onPickLayout: (layout: DiffLayout) => void;
  readonly onToggleWrap: () => void;
}): JSX.Element {
  return (
    <>
      <SegmentedControl
        aria-label="Layout"
        value={layout}
        onValueChange={(value) => {
          onPickLayout(value === "split" ? "split" : "stacked");
        }}
        className="h-6 w-auto shrink-0"
      >
        <SegmentedControlItem
          value="stacked"
          aria-label="Stacked"
          title="Stacked"
          className={LAYOUT_ITEM}
        >
          <svg {...GLYPH}>
            <rect x="1.5" y="1.5" width="9" height="9" rx="1.5" />
            <path d="M4 4.5h4M4 7.5h4" />
          </svg>
        </SegmentedControlItem>
        <SegmentedControlItem
          value="split"
          aria-label="Split"
          title="Split"
          className={LAYOUT_ITEM}
        >
          <svg {...GLYPH}>
            <rect x="1.5" y="1.5" width="9" height="9" rx="1.5" />
            <path d="M6 1.5v9M3.25 4.5h1M7.75 4.5h1M3.25 7.5h1M7.75 7.5h1" />
          </svg>
        </SegmentedControlItem>
      </SegmentedControl>
      <button
        type="button"
        aria-pressed={wrap}
        aria-label="Wrap lines"
        title="Wrap lines"
        onClick={onToggleWrap}
        className={cn(
          "flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-control hover:bg-line-soft hover:text-ink",
          wrap ? "text-ink" : "text-faint",
          FOCUS,
        )}
      >
        <svg
          viewBox="0 0 12 12"
          className="size-3"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.15}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M1.5 3h9M1.5 6h7a1.5 1.5 0 0 1 0 3H6M7 7.8 5.8 9 7 10.2M1.5 9h2.5" />
        </svg>
      </button>
    </>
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
  const [open, setOpen] = useState(false);
  // The surface always names one of `scopes`; the first stands in should it not.
  const shown = scopes.find((choice) => keyDiffScope(choice.scope) === shownKey) ?? scopes[0]!;
  if (scopes.length < 2) {
    return (
      <span title={note} className="min-w-0 truncate px-1.5 text-row font-emph text-ink">
        {shown.label}
      </span>
    );
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        aria-label={`Which changes: ${shown.label}`}
        className={cn(
          "flex h-6 min-w-0 cursor-pointer items-center gap-1 rounded-control pr-1 pl-1.5 text-row font-emph text-ink hover:bg-line-soft",
          open && "bg-line-soft",
          FOCUS,
        )}
      >
        <span className="min-w-0 truncate">{shown.label}</span>
        <svg
          viewBox="0 0 12 12"
          className="size-3 shrink-0 text-faint"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.3}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M3 4.5l3 3 3-3" />
        </svg>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="flex max-h-[360px] w-[300px] flex-col overflow-y-auto p-1"
      >
        <div role="menu" aria-label="Which changes" className="flex flex-col">
          {scopes.map((choice) => {
            const key = keyDiffScope(choice.scope);
            const checked = key === shownKey;
            return (
              <button
                key={key}
                type="button"
                role="menuitemradio"
                aria-checked={checked}
                onClick={() => {
                  setOpen(false);
                  onPick(choice);
                }}
                className="flex cursor-pointer items-center gap-3 rounded-control px-2 py-1.5 text-left text-row text-ink outline-none hover:bg-line-soft focus-visible:bg-line-soft"
              >
                <span className={cn("min-w-0 flex-1 truncate", checked && "font-emph")}>
                  {choice.label}
                </span>
                <span className="shrink-0 font-mono text-fine text-faint">{choice.detail}</span>
              </button>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** Renders the time of the read shown, such as "Read 4 minutes ago", while a newer one may differ. */
function StaleSince({ at }: { readonly at: string }): JSX.Element {
  const now = useMinuteClock();
  return (
    <span
      title="The workspace changed after this read, or the last read failed. Refresh to read it again."
      className="shrink-0 whitespace-nowrap text-attn"
    >
      Read {describeAge(at, now)}
    </span>
  );
}
