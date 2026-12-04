import {
  useContext,
  useId,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
  type PointerEvent,
} from "react";
import { flushSync } from "react-dom";
import {
  MIN_SIDE_PANE_WIDTH,
  SIDE_PANE_SURFACES,
  closeSidePane,
  closeSidePaneTab,
  findDefaultSidePaneWidth,
  fitSidePaneWidth,
  isSameSidePaneTab,
  nameSidePaneTab,
  openSidePaneTab,
  toggleSidePaneMaximized,
  type SidePaneTab,
} from "@hercule/client-core";
import { keySidePaneTab } from "@hercule/client-core/side-pane-surfaces";
import { Popover, PopoverContent, PopoverTrigger, cn } from "@hercule/ui";
import { SidePaneSlotContext } from "../../app/side-pane-slot";
import { SubagentsSurface } from "../subagents/subagents-surface";
import { SurfaceChooser, findSurfaceForKey } from "./surface-chooser";
import { useSidePaneLayout, useSidePaneWidth } from "./use-side-pane";

/** How far one arrow key press moves the pane's edge, in pixels. */
const KEYBOARD_STEP = 16;

/** Moves the focus to the tab `pane` shows. */
const focusShownTab = (pane: HTMLElement): void => {
  pane.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
};

/**
 * Moves the focus to the header's side pane toggle, as a tool pane does when
 * it closes with the focus inside it (docs/design-language.md §The split).
 */
const focusPaneToggle = (): void => {
  document.querySelector<HTMLElement>("[data-side-pane-toggle]")?.focus();
};

/**
 * The side pane of the work `workKey`, to the right of the main pane: a
 * container of surfaces shown as tabs (spec 14 §Subagents on the thread
 * surface and §Change views on the thread surface). The thread's layout
 * route puts it in the shell's side-pane slot, so it stays as it was while
 * the main pane moves between the thread's pages and between the sibling
 * threads of its work.
 *
 * Renders nothing while the pane is closed. While it holds no tab it shows
 * "Open a surface", and leaves out its "+", which would list the same
 * entries. Its tab bar ends with a button that maximizes the pane, or
 * returns it to the split, and one that closes it. Maximized, the pane covers
 * the main column (`SidePaneSlot`) and has no edge to drag; Esc returns it to
 * the split (the thread's layout route listens for it).
 *
 * `sessionId` is the open thread, whose subagents the Subagents surface
 * lists, and `openSubagentId` the subagent whose page is open in the main
 * pane, whose row the surface marks.
 *
 * The user resizes it by dragging its left edge, or with the arrow keys once
 * that edge has focus. The pane is never dragged so wide that the main pane is
 * left narrower than `MIN_MAIN_PANE_WIDTH`.
 */
export function SidePane({
  workKey,
  sessionId,
  openSubagentId,
}: {
  readonly workKey: string;
  readonly sessionId: string;
  readonly openSubagentId: string | undefined;
}): JSX.Element | null {
  const { layout, changeLayout } = useSidePaneLayout(workKey);
  const [storedWidth, storeWidth] = useSidePaneWidth();
  // The width while the user drags, stored only when the drag ends, so a
  // drag does not write to storage on every pointer move.
  const [dragWidth, setDragWidth] = useState<number | undefined>(undefined);
  const available = useContext(SidePaneSlotContext).availableWidth;
  const paneRef = useRef<HTMLElement>(null);
  const panelId = useId();
  if (!layout.open) return null;

  const { shown, maximized } = layout;
  const width = fitSidePaneWidth(
    dragWidth ?? storedWidth ?? findDefaultSidePaneWidth(shown),
    available,
  );

  const openTab = (tab: SidePaneTab): void => {
    changeLayout((current) => openSidePaneTab(current, tab));
  };
  /**
   * Opens `tab` from "Open a surface", whose button goes with it, and moves
   * the focus to the tab, unless the user's focus is somewhere else on the
   * page, as after a key pressed in the transcript.
   */
  const openTabFromChooser = (tab: SidePaneTab): void => {
    const focused = document.activeElement;
    const ownsFocus = focused === document.body || paneRef.current!.contains(focused);
    flushSync(() => {
      openTab(tab);
    });
    if (ownsFocus) focusShownTab(paneRef.current!);
  };
  /**
   * Closes `tab`, whose close button goes with it, and moves the focus to the
   * tab shown next, or, when it was the last and the pane closes, to the
   * header's toggle.
   */
  const closeTab = (tab: SidePaneTab): void => {
    flushSync(() => {
      changeLayout((current) => closeSidePaneTab(current, tab));
    });
    if (paneRef.current === null) focusPaneToggle();
    else focusShownTab(paneRef.current);
  };

  const startDrag = (event: PointerEvent<HTMLDivElement>): void => {
    event.currentTarget.setPointerCapture(event.pointerId);
    const startX = event.clientX;
    const startWidth = width;
    const handle = event.currentTarget;
    let latest = startWidth;
    const move = (moved: globalThis.PointerEvent): void => {
      latest = fitSidePaneWidth(startWidth + startX - moved.clientX, available);
      setDragWidth(latest);
    };
    const end = (): void => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", end);
      handle.removeEventListener("pointercancel", end);
      storeWidth(latest);
      setDragWidth(undefined);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", end);
  };

  const resizeWithKeys = (event: KeyboardEvent<HTMLDivElement>): void => {
    // The handle is the pane's left edge, so the left arrow widens the pane.
    const step =
      event.key === "ArrowLeft" ? KEYBOARD_STEP : event.key === "ArrowRight" ? -KEYBOARD_STEP : 0;
    if (step === 0) return;
    event.preventDefault();
    storeWidth(fitSidePaneWidth(width + step, available));
  };

  return (
    <aside
      ref={paneRef}
      aria-label="Side pane"
      style={maximized ? undefined : { width }}
      className={cn(
        "relative flex flex-col bg-surface",
        maximized ? "min-w-0 flex-1" : "shrink-0 border-l border-line-soft",
      )}
    >
      {/* A maximized pane has nothing beside it to resize against. */}
      {maximized ? null : (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize the side pane"
          aria-valuenow={width}
          aria-valuemin={MIN_SIDE_PANE_WIDTH}
          // How wide the pane may grow is known only once the shell is measured.
          aria-valuemax={
            available === undefined
              ? undefined
              : fitSidePaneWidth(Number.POSITIVE_INFINITY, available)
          }
          tabIndex={0}
          onPointerDown={startDrag}
          onKeyDown={resizeWithKeys}
          className="absolute inset-y-0 -left-[3px] z-20 w-[6px] cursor-col-resize outline-none hover:bg-line-soft focus-visible:bg-live/40"
        />
      )}
      {/* The same insets and height as the thread's header row, so the tabs
          sit on the title's line across the split. */}
      <div className="shrink-0 px-4 pt-[22px] pb-3">
        <div className="flex h-[1lh] items-center gap-1.5 text-title">
          <div role="tablist" aria-label="Surfaces" className="flex min-w-0 items-center gap-1.5">
            {layout.tabs.map((tab) => (
              <SurfaceTab
                key={keySidePaneTab(tab)}
                tab={tab}
                selected={shown !== undefined && isSameSidePaneTab(tab, shown)}
                panelId={panelId}
                onSelect={() => {
                  openTab(tab);
                }}
                onClose={() => {
                  closeTab(tab);
                }}
              />
            ))}
          </div>
          {shown === undefined ? null : <SurfacePicker onPick={openTab} />}
          <span className="ml-auto flex items-center gap-0.5">
            <MaximizeButton
              maximized={maximized}
              onToggle={() => {
                changeLayout(toggleSidePaneMaximized);
              }}
            />
            <CloseButton
              label="Close the side pane"
              onClose={() => {
                flushSync(() => {
                  changeLayout(closeSidePane);
                });
                focusPaneToggle();
              }}
            />
          </span>
        </div>
      </div>
      {shown === undefined ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <SurfaceChooser surfaces={SIDE_PANE_SURFACES} onPick={openTabFromChooser} />
        </div>
      ) : (
        <div
          id={panelId}
          role="tabpanel"
          aria-label={nameSidePaneTab(shown)}
          className="flex min-h-0 flex-1 flex-col"
        >
          {/* The Changes and Entity surfaces come with slices 6c and 6d of #1390;
              until then nothing on the web opens their tabs. */}
          {shown.kind === "subagents" ? (
            <SubagentsSurface sessionId={sessionId} openSubagentId={openSubagentId} />
          ) : null}
        </div>
      )}
    </aside>
  );
}

/** Renders one surface's tab: its name, which shows the surface, and its close button. */
function SurfaceTab({
  tab,
  selected,
  panelId,
  onSelect,
  onClose,
}: {
  readonly tab: SidePaneTab;
  readonly selected: boolean;
  readonly panelId: string;
  readonly onSelect: () => void;
  readonly onClose: () => void;
}): JSX.Element {
  const name = nameSidePaneTab(tab);
  return (
    <span
      className={cn(
        "flex min-w-0 items-center gap-1 rounded-[8px] py-[3px] pr-1 pl-2.5 text-body tracking-normal",
        selected
          ? "border border-line bg-raised font-emph text-ink shadow-card"
          : "font-normal text-muted hover:text-ink",
      )}
    >
      <button
        type="button"
        role="tab"
        aria-selected={selected}
        aria-controls={panelId}
        onClick={onSelect}
        className="min-w-0 cursor-pointer truncate rounded-control focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-live"
      >
        {name}
      </button>
      <CloseButton label={`Close ${name}`} onClose={onClose} />
    </span>
  );
}

/**
 * Renders the "+" button and the menu it opens, which lists the surfaces the
 * pane can show. While the menu is open, a surface's key opens it too.
 */
function SurfacePicker({ onPick }: { readonly onPick: (tab: SidePaneTab) => void }): JSX.Element {
  const [open, setOpen] = useState(false);
  const pick = (tab: SidePaneTab): void => {
    setOpen(false);
    onPick(tab);
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        aria-label="Open a surface"
        title="Open a surface"
        className={cn(
          "flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-control text-body hover:bg-line-soft hover:text-ink",
          "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-live",
          open ? "bg-line-soft text-ink" : "text-muted",
        )}
      >
        +
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="flex w-52 flex-col p-1"
        onKeyDown={(event) => {
          const tab = findSurfaceForKey(event.nativeEvent, SIDE_PANE_SURFACES);
          if (tab === undefined) return;
          event.preventDefault();
          pick(tab);
        }}
      >
        <div role="menu" aria-label="Open a surface" className="flex flex-col">
          <span className="px-2 pt-1.5 pb-1 text-label font-emph tracking-[0.1em] text-faint uppercase">
            Open a surface
          </span>
          {SIDE_PANE_SURFACES.map((each) => (
            <button
              key={keySidePaneTab(each.tab)}
              type="button"
              role="menuitem"
              onClick={() => {
                pick(each.tab);
              }}
              className="flex cursor-pointer items-center rounded-control px-2 py-1 text-left text-ink outline-none hover:bg-line-soft focus-visible:bg-line-soft"
            >
              <span className="flex-1">{nameSidePaneTab(each.tab)}</span>
              <kbd className="font-mono text-fine text-faint">{each.key}</kbd>
            </button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}

/**
 * Renders the button that maximizes the pane, or returns it to the split:
 * four corners pointing out, or in while the pane is maximized.
 */
function MaximizeButton({
  maximized,
  onToggle,
}: {
  readonly maximized: boolean;
  readonly onToggle: () => void;
}): JSX.Element {
  const title = maximized ? "Return to the split" : "Maximize the side pane";
  return (
    <button
      type="button"
      aria-label="Maximize the side pane"
      aria-pressed={maximized}
      title={title}
      onClick={onToggle}
      className={cn(
        "flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-control hover:bg-line-soft hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-live",
        maximized ? "text-ink" : "text-faint",
      )}
    >
      <svg
        viewBox="0 0 12 12"
        className="size-3"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.2}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        {maximized ? (
          <path d="M4.5 1.5v3h-3M7.5 1.5v3h3M4.5 10.5v-3h-3M7.5 10.5v-3h3" />
        ) : (
          <path d="M1.5 4.5v-3h3M10.5 4.5v-3h-3M1.5 7.5v3h3M10.5 7.5v3h-3" />
        )}
      </svg>
    </button>
  );
}

/** Renders a small cross button, which closes a tab or the whole pane. */
function CloseButton({
  label,
  onClose,
}: {
  readonly label: string;
  readonly onClose: () => void;
}): JSX.Element {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClose}
      className="flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-control text-faint hover:bg-line-soft hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-live"
    >
      <svg
        viewBox="0 0 12 12"
        className="size-2.5"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.3}
        strokeLinecap="round"
        aria-hidden="true"
      >
        <path d="M3 3l6 6M9 3l-6 6" />
      </svg>
    </button>
  );
}
