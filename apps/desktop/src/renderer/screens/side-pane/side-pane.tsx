/**
 * The thread's side pane, to the right of the open page: a container of
 * surfaces shown as tabs, kept per work (spec 14 §Subagents on the thread
 * surface, spec 17 §The thread and §Change views). The thread's split loads
 * this module lazily, the first time a pane opens, so its code stays out of
 * the first screen's chunk.
 */
import { useId, useRef, type JSX } from "react";
import { flushSync } from "react-dom";
import {
  MIN_MAIN_PANE_WIDTH,
  MIN_SIDE_PANE_WIDTH,
  SIDE_PANE_SURFACES,
  closeSidePaneTab,
  findDefaultSidePaneWidth,
  isSameSidePaneTab,
  nameSidePaneTab,
  openSidePaneTab,
  toggleSidePaneMaximized,
  type SidePaneTab,
} from "@hercule/client-core";
import { CloseIcon } from "../../icons/close";
import { MaximizeIcon } from "../../icons/maximize";
import { PlusIcon } from "../../icons/plus";
import { useResizablePane } from "../desk/use-resizable-pane";
import { SubagentsSurface } from "../subagents/subagents-surface";
import { SurfaceChooser, findSurfaceForKey } from "./surface-chooser";
import { SURFACE_ICONS } from "./surface-icons";
import { useSidePaneLayout, useSidePaneWidth } from "./use-side-pane";
import "../thread/menus.css";
import "./side-pane.css";

declare module "react" {
  interface CSSProperties {
    /** The width the user last gave the side pane, as `<n>px`, before it is fitted to the window. */
    "--side-pane-width"?: string;
  }
}

/** Moves the focus to the tab `pane` shows. */
const focusShownTab = (pane: HTMLElement): void => {
  pane.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
};

/** Returns a key that tells `tab` from every other tab of a pane, for React's list. */
const keyTab = (tab: SidePaneTab): string => {
  switch (tab.kind) {
    case "subagents":
      return "subagents";
    case "changes":
      return `changes:${tab.workspaceId}:${tab.checkoutId}`;
    case "entity":
      return `entity:${tab.entityId}`;
  }
};

/**
 * Renders the side pane of the work `workKey` while its layout is open: the
 * tabs it holds, a "+" that opens another, a button that maximizes the pane
 * or returns it to the split, and the shown tab's surface, or "Open a
 * surface" while it holds no tab. The dock pill of the header's right end,
 * which the split draws over the tab bar's right end, closes the pane.
 * `sessionId` is the open thread, whose subagents the Subagents surface
 * lists, and `openSubagentId` is the subagent whose page is open in the main
 * pane, whose row the Subagents surface marks.
 *
 * The user resizes the pane by dragging its left edge, or with the arrow
 * keys, Home, End and a double click once that edge has focus. The pane is
 * never narrower than `MIN_SIDE_PANE_WIDTH` and never leaves the main pane
 * narrower than `MIN_MAIN_PANE_WIDTH`. CSS fits the stored width to the
 * window each time the pane is laid out, so a window made smaller never
 * pushes the main pane under its minimum. Until the user drags it, the pane
 * takes the default width of the tab it shows (`findDefaultSidePaneWidth`).
 *
 * While the user drags, each pointer move writes the width straight into
 * the pane's style, with no React render, and only the end of the drag
 * stores it, which renders once (spec 17 §What subagents cost).
 *
 * Maximized, the pane covers the whole split (thread-split.css) and has no
 * edge to drag.
 */
export function SidePane({
  workKey,
  sessionId,
  openSubagentId,
}: {
  readonly workKey: string;
  readonly sessionId: string;
  readonly openSubagentId: string | undefined;
}): JSX.Element {
  const { layout, changeLayout } = useSidePaneLayout(workKey);
  const [storedWidth, storeWidth] = useSidePaneWidth();
  const paneRef = useRef<HTMLElement>(null);
  const panelId = useId();
  const { shown } = layout;
  const defaultWidth = findDefaultSidePaneWidth(shown);
  const width = storedWidth ?? defaultWidth;
  const openTab = (tab: SidePaneTab): void => {
    changeLayout((current) => openSidePaneTab(current, tab));
  };
  /**
   * Opens `tab` from "Open a surface", whose button goes with it, and moves
   * the focus to the tab, unless the user's focus is somewhere else on the
   * screen, as after a key pressed in the transcript.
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
   * tab shown next, or, when it was the last and the pane closes, to the dock
   * pill's Side Pane toggle, which the split draws beside the pane.
   */
  const closeTab = (tab: SidePaneTab): void => {
    const split = paneRef.current!.parentElement!;
    flushSync(() => {
      changeLayout((current) => closeSidePaneTab(current, tab));
    });
    const pane = paneRef.current;
    if (pane === null) {
      split.querySelector<HTMLElement>('.header-end button[aria-label="Side pane"]')?.focus();
    } else {
      focusShownTab(pane);
    }
  };

  const separator = useResizablePane({
    paneRef,
    paneSide: "right",
    width,
    defaultWidth,
    min: MIN_SIDE_PANE_WIDTH,
    // The widest width depends on the window, which only layout knows.
    measureMax: () =>
      paneRef.current!.parentElement!.getBoundingClientRect().width - MIN_MAIN_PANE_WIDTH,
    draw: (next) => {
      paneRef.current!.style.setProperty("--side-pane-width", `${String(next)}px`);
    },
    onCommit: storeWidth,
  });

  return (
    <aside
      ref={paneRef}
      aria-label="Side pane"
      className={layout.maximized ? "side-pane is-maximized" : "side-pane"}
      style={
        layout.maximized
          ? undefined
          : {
              "--side-pane-width": `${String(width)}px`,
              // The same fit as `fitSidePaneWidth`, done by CSS against the width
              // the two panes share, which only layout knows.
              width: `max(${String(MIN_SIDE_PANE_WIDTH)}px, min(var(--side-pane-width), 100% - ${String(MIN_MAIN_PANE_WIDTH)}px))`,
            }
      }
    >
      {/* A maximized pane has nothing beside it to resize against. */}
      {layout.maximized ? null : (
        <div {...separator} aria-label="Resize the side pane" className="side-pane-handle" />
      )}
      <header className="side-pane-head">
        <div className="side-pane-tabs">
          <div role="tablist" aria-label="Surfaces" className="side-pane-tablist">
            {layout.tabs.map((tab) => (
              <SurfaceTab
                key={keyTab(tab)}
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
          <SurfacePicker onPick={openTab} />
        </div>
        <button
          type="button"
          className={layout.maximized ? "icon-btn icon-btn--sm is-on" : "icon-btn icon-btn--sm"}
          aria-label="Maximize the side pane"
          aria-pressed={layout.maximized}
          aria-keyshortcuts="Control+Shift+M Meta+Shift+M"
          title={layout.maximized ? "Return to the split" : "Maximize the side pane"}
          onClick={() => {
            changeLayout(toggleSidePaneMaximized);
          }}
        >
          <MaximizeIcon size={14} />
        </button>
      </header>
      {shown === undefined ? (
        <div className="side-pane-panel">
          <SurfaceChooser onPick={openTabFromChooser} />
        </div>
      ) : (
        <div
          id={panelId}
          role="tabpanel"
          aria-label={nameSidePaneTab(shown)}
          className="side-pane-panel"
        >
          {/* Nothing opens a Changes or an Entity tab until their surfaces exist. */}
          {shown.kind === "subagents" ? (
            <SubagentsSurface sessionId={sessionId} openSubagentId={openSubagentId} />
          ) : null}
        </div>
      )}
    </aside>
  );
}

/** Renders one tab: its icon and name, which show its surface, and its close button. */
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
    <span className={selected ? "side-pane-tab is-on" : "side-pane-tab"}>
      <button
        type="button"
        role="tab"
        aria-selected={selected}
        aria-controls={panelId}
        title={name}
        onClick={onSelect}
      >
        {SURFACE_ICONS[tab.kind]}
        <span className="side-pane-tab-name">{name}</span>
      </button>
      <button
        type="button"
        className="side-pane-tab-close"
        aria-label={`Close ${name}`}
        title={`Close ${name}`}
        onClick={onClose}
      >
        <CloseIcon size={12} />
      </button>
    </span>
  );
}

/**
 * Renders the "+" button and the menu it opens, which lists the surfaces
 * "Open a surface" lists. While the menu is open, a surface's key opens it
 * too, as `findSurfaceForKey` reads it: never with ⌘, ⌃ or ⌥ held.
 *
 * The menu is the browser's own popover, as the composer's menus are: the
 * browser closes it on Esc and on a click outside it, and places it under
 * its trigger by CSS anchor positioning.
 */
function SurfacePicker({ onPick }: { readonly onPick: (tab: SidePaneTab) => void }): JSX.Element {
  const menuId = useId();
  const menuRef = useRef<HTMLDivElement>(null);
  const pick = (tab: SidePaneTab): void => {
    menuRef.current?.hidePopover();
    onPick(tab);
  };
  return (
    <span className="side-pane-picker-wrap">
      <button
        type="button"
        className="icon-btn icon-btn--sm side-pane-picker-trigger"
        popoverTarget={menuId}
        aria-label="Open a surface"
        title="Open a surface"
      >
        <PlusIcon size={14} />
      </button>
      <div
        ref={menuRef}
        id={menuId}
        popover="auto"
        role="menu"
        aria-label="Open a surface"
        className="pop side-pane-picker"
        onKeyDown={(event) => {
          const tab = findSurfaceForKey(event.nativeEvent);
          if (tab === undefined) return;
          event.preventDefault();
          pick(tab);
        }}
      >
        <h4>Open a surface</h4>
        {SIDE_PANE_SURFACES.map((each) => (
          <button
            key={each.key}
            type="button"
            role="menuitem"
            aria-keyshortcuts={each.key}
            onClick={() => {
              pick(each.tab);
            }}
          >
            {SURFACE_ICONS[each.tab.kind]}
            <span>{nameSidePaneTab(each.tab)}</span>
            <kbd>{each.key}</kbd>
          </button>
        ))}
      </div>
    </span>
  );
}
