/**
 * The rows of the command palette's list. A row takes values and callbacks and
 * reads nothing: the palette owns the selection and what a row does.
 */
import { Fragment, type JSX, type MouseEvent, type PointerEvent } from "react";
import type { PaletteMatch } from "@hercule/client-core/palette";
import { formatAccelerator, MENU_ACCELERATORS } from "../../../ipc/menu-accelerators";
import type { DesktopPlatform } from "../../../ipc/platform/desktop-platform";
import { useAgeLabel } from "../../app/age-clock";
import { CheckIcon } from "../../icons/check";
import { ComposeIcon } from "../../icons/compose";
import type { PaletteEntry, ThreadEntry } from "./palette-items";

/** The size of a row's leading mark, in CSS pixels. */
const LEAD_SIZE = 16;

/** What the list shows in one row: a match, or the "New thread: …" row pinned under the list. */
export type PaletteRow =
  | { readonly kind: "match"; readonly key: string; readonly match: PaletteMatch<PaletteEntry> }
  | {
      readonly kind: "new-thread";
      readonly key: string;
      readonly text: string;
      /** The project the thread starts in, or `null` when the user picks it. */
      readonly projectName: string | null;
    };

/**
 * Returns `text` cut into the parts `ranges` mark and the parts between them,
 * in order, each with whether it is marked.
 */
const splitByRanges = (
  text: string,
  ranges: ReadonlyArray<readonly [start: number, end: number]>,
): Array<{ readonly text: string; readonly marked: boolean }> => {
  const parts: Array<{ readonly text: string; readonly marked: boolean }> = [];
  let at = 0;
  for (const [start, end] of ranges) {
    if (start > at) parts.push({ text: text.slice(at, start), marked: false });
    parts.push({ text: text.slice(start, end), marked: true });
    at = end;
  }
  if (at < text.length) parts.push({ text: text.slice(at), marked: false });
  return parts;
};

/**
 * Renders `text` with the ranges `ranges` in a `mark`, which the stylesheet
 * draws in ink at weight 600 and with no background.
 */
function Highlighted({
  text,
  ranges,
}: {
  readonly text: string;
  readonly ranges: ReadonlyArray<readonly [start: number, end: number]>;
}): JSX.Element {
  return (
    <>
      {splitByRanges(text, ranges).map((part, index) =>
        // The parts never change places, so the index is a stable key.
        part.marked ? (
          <mark key={index}>{part.text}</mark>
        ) : (
          <Fragment key={index}>{part.text}</Fragment>
        ),
      )}
    </>
  );
}

/**
 * Renders the mark of a thread's state, the one the sidebar draws for a
 * session in a group (`side-dot` and `side-check`, in the sidebar's
 * stylesheet): a screen cannot import the sidebar's component.
 */
function ThreadMark({ thread }: { readonly thread: ThreadEntry }): JSX.Element {
  return thread.done ? (
    <span className="side-check">
      <CheckIcon size={11} />
    </span>
  ) : (
    <span className={`side-dot side-dot--${thread.dot}`} />
  );
}

/** Renders a thread's project and how long ago it was last active, such as "webshop · 5m". */
function ThreadMeta({ thread }: { readonly thread: ThreadEntry }): JSX.Element {
  // The palette is a snapshot that closes soon, so the age is not kept current.
  const age = useAgeLabel(thread.lastActivityAt, false);
  return (
    <span className="palette-meta">
      {thread.projectName === null ? age : `${thread.projectName} · ${age}`}
    </span>
  );
}

/**
 * Renders one option of the palette's listbox: a 16px mark, the title with
 * what the query matched in a `mark`, and what the row says about itself at
 * the right. `selected` draws the row `aria-selected`, which `onSelect` sets
 * while the pointer moves over it, and `onRun` runs it. A press on the row
 * keeps the focus in the input, which owns the whole list.
 */
export function PaletteOption({
  id,
  row,
  selected,
  platform,
  onSelect,
  onRun,
}: {
  readonly id: string;
  readonly row: PaletteRow;
  readonly selected: boolean;
  readonly platform: DesktopPlatform;
  readonly onSelect: (event: PointerEvent<HTMLDivElement>) => void;
  readonly onRun: () => void;
}): JSX.Element {
  return (
    <div
      id={id}
      role="option"
      aria-selected={selected}
      className="palette-row"
      onMouseDown={(event: MouseEvent) => {
        event.preventDefault();
      }}
      onPointerMove={onSelect}
      onClick={onRun}
    >
      <PaletteRowContent row={row} platform={platform} />
    </div>
  );
}

function PaletteRowContent({
  row,
  platform,
}: {
  readonly row: PaletteRow;
  readonly platform: DesktopPlatform;
}): JSX.Element {
  if (row.kind === "new-thread") {
    return (
      <>
        <span className="palette-mark">
          <ComposeIcon size={LEAD_SIZE} />
        </span>
        <span className="palette-title">
          <span className="palette-prefix">
            {row.projectName === null ? "New thread: " : `New thread in ${row.projectName}: `}
          </span>
          “{row.text}”
        </span>
        <span className="palette-meta">
          <kbd>{formatAccelerator(MENU_ACCELERATORS.send, platform)}</kbd>
        </span>
      </>
    );
  }
  const { item, titleRanges } = row.match;
  const title = <Highlighted text={item.title} ranges={titleRanges} />;
  switch (item.kind) {
    case "thread":
      return (
        <>
          <span className="palette-mark">
            <ThreadMark thread={item} />
          </span>
          <span className="palette-title">{title}</span>
          <ThreadMeta thread={item} />
        </>
      );
    case "project":
      return (
        <>
          <span className="palette-mark">
            {/* The project's tile, which the stylesheet draws as the sidebar's headings do. */}
            <span className={`proj proj--${item.tint}`} />
          </span>
          <span className="palette-title">
            <span className="palette-prefix">New thread in </span>
            {title}
          </span>
        </>
      );
    case "command": {
      const { Icon, shortcut } = item.command;
      return (
        <>
          <span className="palette-mark">
            {Icon === undefined ? null : <Icon size={LEAD_SIZE} />}
          </span>
          <span className="palette-title">{title}</span>
          {shortcut === undefined ? null : (
            <span className="palette-meta">
              <kbd>{formatAccelerator(MENU_ACCELERATORS[shortcut], platform)}</kbd>
            </span>
          )}
        </>
      );
    }
  }
}
