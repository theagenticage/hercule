/**
 * The thread's side pane, to the right of the open page: a container of
 * surfaces shown as tabs, kept per work (spec 14 §Subagents on the thread
 * surface, spec 17 §The thread and §Change views). The thread's split loads
 * this module lazily, the first time a pane opens, so its code stays out of
 * the first screen's chunk.
 */
import { Suspense, useId, useLayoutEffect, useRef, type JSX } from "react";
import { flushSync } from "react-dom";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import {
  MIN_MAIN_PANE_WIDTH,
  MIN_SIDE_PANE_WIDTH,
  closeSidePaneTab,
  findDefaultSidePaneWidth,
  isSameSidePaneTab,
  nameSidePaneTab,
  openSidePaneTab,
  toggleSidePaneMaximized,
  type SidePaneTab,
} from "@hercule/client-core";
import {
  keySidePaneTab,
  listSidePaneSurfaces,
  nameChangesCheckouts,
  nameEntityTabs,
  type SidePaneSurface,
} from "@hercule/client-core/side-pane-surfaces";
import { pickWaitingComments } from "@hercule/client-core/thread-card";
import type { EntityStatus, TaskLinkedEntity } from "@hercule/contract";
import {
  resourcesQuery,
  reviewCommentsQuery,
  sessionQuery,
  taskLinkedEntitiesQuery,
  workspacesQuery,
} from "../../app/queries";
import { useWindowVisible } from "../../app/window-visibility";
import { CloseIcon } from "../../icons/close";
import { MaximizeIcon } from "../../icons/maximize";
import { CommentBubble } from "../changes/comment-bubble";
import type { LinkedEntityRead } from "../entity/entity-surface";
import { PlusIcon } from "../../icons/plus";
import { useResizablePane } from "../desk/use-resizable-pane";
import { SubagentsSurface } from "../subagents/subagents-surface";
import { SurfaceChooser, findSurfaceForKey } from "./surface-chooser";
import { renderTabIcon } from "./surface-icons";
import { createSurfaceLoader } from "./surface-loader";
import { SurfaceLoadFailure } from "./surface-load-failure";
import {
  showPaneArtifact,
  usePaneArtifact,
  useSidePaneLayout,
  useSidePaneWidth,
} from "./use-side-pane";
import "../thread/menus.css";
import "./side-pane.css";

declare module "react" {
  interface CSSProperties {
    /** The width the user last gave the side pane, as `<n>px`, before it is fitted to the window. */
    "--side-pane-width"?: string;
  }
}

/**
 * The Changes surface, loaded the first time a Changes tab opens, together
 * with the diff's highlighter, so a diff is coloured in its first paint and
 * neither is in the first screen's chunk (spec 17 §What change views cost).
 */
const useChangesSurface = createSurfaceLoader(async () => {
  const module = await import("../changes/changes-surface");
  await module.preloadDiffHighlighter();
  return module;
});

/**
 * The Entity surface, loaded the first time an Entity tab opens, so it is
 * not in the first screen's chunk. Its Review mode loads the diff and its
 * highlighter on its own, so Reference mode never loads them.
 */
const useEntitySurface = createSurfaceLoader(() => import("../entity/entity-surface"));

/** The Artifacts surface, loaded the first time an Artifacts tab opens. */
const useArtifactsSurface = createSurfaceLoader(() => import("../artifacts/artifacts-surface"));

/** What a thread with no Task, or whose Task's links are not read yet, links. */
const NO_ENTITIES: readonly TaskLinkedEntity[] = [];

/** The room a focus ring takes outside its element (base.css: 2px wide, 2px out). */
const FOCUS_RING = 4;

/** The widest fade at an end of the tab list past which tabs are hidden. */
const FADE = 12;

/**
 * Scrolls the tab list `list`, and only it, so `tab` and its focus ring are
 * whole in view and clear of the list's fades: the list scrolls sideways when
 * even the tabs' icons do not fit (side-pane.css). Never `scrollIntoView`,
 * which would also scroll the transcript or the page around the list.
 *
 * Each side of the tab keeps room for its ring and a fade, shrunk to half the
 * list's spare width when the list is barely wider than the tab, and the
 * fades are narrowed to what is left of that room. A tab already in its room
 * does not move, so revealing it again changes nothing.
 *
 * A tab too wide for the list with its ring, one with a long Review Comment
 * count in the narrowest bar, is centred, and then moved the least that
 * brings the ring of whichever of its buttons shows the focus into view.
 */
const revealTab = (list: HTMLElement, tab: Element): void => {
  const listBox = list.getBoundingClientRect();
  const tabBox = tab.getBoundingClientRect();
  const room = Math.min(FOCUS_RING + FADE, (listBox.width - tabBox.width) / 2);
  const before = listBox.left + room - tabBox.left;
  const after = tabBox.right + room - listBox.right;
  // Less than a pixel is rounding, which would otherwise move the tab back and forth. The
  // browser scrolls by whole pixels, so a shift is rounded past the edge it brings into view.
  let shift = before >= 1 ? -Math.ceil(before) : after >= 1 ? Math.ceil(after) : 0;
  const focused = document.activeElement;
  if (
    room < FOCUS_RING &&
    focused !== null &&
    tab.contains(focused) &&
    focused.matches(":focus-visible")
  ) {
    const focusedBox = focused.getBoundingClientRect();
    const ringBefore = listBox.left + FOCUS_RING - (focusedBox.left - shift);
    const ringAfter = focusedBox.right - shift + FOCUS_RING - listBox.right;
    if (ringBefore > 0) shift -= Math.ceil(ringBefore);
    else if (ringAfter > 0) shift += Math.ceil(ringAfter);
  }
  if (shift !== 0) list.scrollLeft += shift;
  list.style.setProperty("--side-pane-tabs-fade", `${String(Math.max(0, room - FOCUS_RING))}px`);
};

/** Marks the ends of the tab list `list` past which tabs are out of view, for side-pane.css to fade. */
const markHiddenEnds = (list: HTMLElement): void => {
  list.toggleAttribute("data-hidden-start", list.scrollLeft > 0);
  // `scrollLeft` can be fractional, the widths are whole pixels.
  list.toggleAttribute(
    "data-hidden-end",
    list.scrollLeft + list.clientWidth < list.scrollWidth - 1,
  );
};

/** Moves the focus to the tab `pane` shows. */
const focusShownTab = (pane: HTMLElement): void => {
  pane.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
};

/**
 * Renders the side pane of the work `workKey` while its layout is open: the
 * tabs it holds, a "+" that opens another, a button that maximizes the pane
 * or returns it to the split, and the shown tab's surface, or "Open a
 * surface" while it holds no tab. The "+" is left out while "Open a surface"
 * shows, because it would list the same entries. Both offer the open
 * thread's Changes, one per checkout of its workspace, when it has one, and
 * the entities its Thread Card promotes. An Entity tab reads as its entity's
 * status icon and identifier. The dock pill of the header's right end,
 * which the split draws over the tab bar's right end, closes the pane.
 * `promoted` are the entities the thread's card promotes, which "Open a
 * surface" and the "+" offer. `sessionId` is the open thread, whose subagents
 * the Subagents surface lists, and `openSubagentId` is the subagent whose page is open in the main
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
  promoted,
}: {
  readonly workKey: string;
  readonly sessionId: string;
  readonly openSubagentId: string | undefined;
  readonly promoted: readonly TaskLinkedEntity[];
}): JSX.Element {
  const { controller } = useRouteContext({ from: "/_connected" });
  const { workspaceId, taskId } = useSuspenseQuery({
    ...sessionQuery(controller.client, sessionId),
    select: (session) => ({ workspaceId: session.workspaceId, taskId: session.taskId }),
  }).data;
  const visible = useWindowVisible();
  const workspaces = useSuspenseQuery(workspacesQuery(controller.client)).data;
  const resources = useSuspenseQuery(resourcesQuery(controller.client)).data;
  const workspace =
    workspaceId === null ? undefined : workspaces.find((each) => each.id === workspaceId);
  // Every entity the Task links can show in a tab; the promoted ones are offered as surfaces.
  const links = useQuery({
    ...taskLinkedEntitiesQuery(controller.client, taskId ?? ""),
    enabled: taskId !== undefined,
    subscribed: visible,
  });
  const linked = links.data ?? NO_ENTITIES;
  /** Returns what the pane knows of the entity `entityId`, for its tab. */
  const readLinkedEntity = (entityId: string): LinkedEntityRead => {
    const entity = linked.find((each) => each.id === entityId);
    if (entity !== undefined) return { kind: "linked", entity };
    // A thread with no Task links nothing, so there is nothing to wait for.
    if (taskId === undefined || links.data !== undefined) return { kind: "unlinked" };
    if (links.isError) {
      return {
        kind: "failed",
        error: links.error,
        retry: () => {
          void links.refetch();
        },
      };
    }
    return { kind: "reading" };
  };
  const surfaces = listSidePaneSurfaces(workspace, promoted);
  // Only the comments that wait on the user, by checkout, so writing or sending one draws nothing.
  const waitingComments = useQuery({
    ...reviewCommentsQuery(controller.client, sessionId),
    select: pickWaitingComments,
    subscribed: visible,
  }).data;
  const checkoutNames = nameChangesCheckouts(workspace, resources);
  const entityNames = nameEntityTabs(linked);
  const entityStatuses = new Map(
    linked.flatMap((entity): [string, EntityStatus][] =>
      entity.status === undefined ? [] : [[entity.id, entity.status]],
    ),
  );
  const { layout, changeLayout } = useSidePaneLayout(workKey);
  const [storedWidth, storeWidth] = useSidePaneWidth();
  const paneRef = useRef<HTMLElement>(null);
  const tablistRef = useRef<HTMLDivElement>(null);
  const panelId = useId();
  const { shown } = layout;
  const shownKey = shown === undefined ? undefined : keySidePaneTab(shown);
  const tabCount = layout.tabs.length;
  // The open tab stays in view in a list too narrow for every tab: when
  // another tab opens, from the bar, the "+" or the keyboard, when one
  // closes, and when the list is resized.
  useLayoutEffect(() => {
    if (shownKey === undefined) return;
    const list = tablistRef.current!;
    const revealShown = (): void => {
      revealTab(list, list.querySelector('[role="tab"][aria-selected="true"]')!.parentElement!);
      markHiddenEnds(list);
    };
    revealShown();
    const observer = new ResizeObserver(revealShown);
    observer.observe(list);
    return () => {
      observer.disconnect();
    };
  }, [shownKey, tabCount]);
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
          <div
            ref={tablistRef}
            role="tablist"
            aria-label="Surfaces"
            className="side-pane-tablist"
            // A tab or close button that takes the keyboard's focus is brought whole into view.
            // Not one a press of the pointer focuses: the list would scroll it from under the
            // pointer before the release, and the click would land on no tab.
            onFocus={(event) => {
              if (event.target.matches(":focus-visible")) {
                revealTab(event.currentTarget, event.target.parentElement!);
              }
            }}
            onScroll={(event) => {
              markHiddenEnds(event.currentTarget);
            }}
          >
            {layout.tabs.map((tab) => (
              <SurfaceTab
                key={keySidePaneTab(tab)}
                name={nameSidePaneTab(tab, checkoutNames, entityNames)}
                icon={renderTabIcon(tab, entityStatuses)}
                waiting={
                  tab.kind === "changes"
                    ? (waitingComments ?? []).filter(
                        (comment) => comment.checkoutId === tab.checkoutId,
                      ).length
                    : tab.kind === "entity"
                      ? (waitingComments ?? []).filter(
                          (comment) => comment.entityId === tab.entityId,
                        ).length
                      : 0
                }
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
          {shown === undefined ? null : (
            <SurfacePicker
              surfaces={surfaces}
              checkoutNames={checkoutNames}
              entityNames={entityNames}
              entityStatuses={entityStatuses}
              onPick={openTab}
            />
          )}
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
          <SurfaceChooser
            surfaces={surfaces}
            checkoutNames={checkoutNames}
            entityNames={entityNames}
            entityStatuses={entityStatuses}
            onPick={openTabFromChooser}
          />
        </div>
      ) : (
        <div
          id={panelId}
          role="tabpanel"
          aria-label={nameSidePaneTab(shown, checkoutNames, entityNames)}
          className="side-pane-panel"
        >
          {shown.kind === "subagents" ? (
            <SubagentsSurface sessionId={sessionId} openSubagentId={openSubagentId} />
          ) : shown.kind === "changes" ? (
            <ChangesPane
              key={keySidePaneTab(shown)}
              workspaceId={shown.workspaceId}
              checkoutId={shown.checkoutId}
              sessionId={sessionId}
              onClose={() => {
                closeTab(shown);
              }}
            />
          ) : shown.kind === "entity" ? (
            <EntityPane
              key={keySidePaneTab(shown)}
              entityId={shown.entityId}
              linked={readLinkedEntity(shown.entityId)}
              sessionId={sessionId}
              onClose={() => {
                closeTab(shown);
              }}
            />
          ) : (
            <ArtifactsPane
              workKey={workKey}
              sessionId={sessionId}
              onClose={() => {
                closeTab(shown);
              }}
            />
          )}
        </div>
      )}
    </aside>
  );
}

/**
 * Renders the Changes surface of one checkout once its code has loaded, and
 * nothing before. The Suspense boundary is for the surface's own reads, never
 * for its code (see surface-loader.ts). When the code failed to load, it says
 * so, with a button that closes the tab with `onClose`.
 */
function ChangesPane({
  onClose,
  ...props
}: {
  readonly workspaceId: string;
  readonly checkoutId: string;
  readonly sessionId: string;
  readonly onClose: () => void;
}): JSX.Element | null {
  const load = useChangesSurface();
  if (load.status === "loading") return null;
  if (load.status === "failed") {
    return <SurfaceLoadFailure part="tab" error={load.error} onClose={onClose} />;
  }
  return (
    <Suspense fallback={null}>
      <load.value.ChangesSurface {...props} />
    </Suspense>
  );
}

/**
 * Renders the Entity surface once its code has loaded, and nothing before.
 * When the code failed to load, it says so, with a button that closes the
 * tab with `onClose`, which the surface also uses when its Review mode's code
 * failed to load.
 */
function EntityPane(props: {
  readonly entityId: string;
  readonly linked: LinkedEntityRead;
  readonly sessionId: string;
  readonly onClose: () => void;
}): JSX.Element | null {
  const load = useEntitySurface();
  if (load.status === "loading") return null;
  if (load.status === "failed") {
    return <SurfaceLoadFailure part="tab" error={load.error} onClose={props.onClose} />;
  }
  return (
    <Suspense fallback={null}>
      <load.value.EntitySurface {...props} />
    </Suspense>
  );
}

/**
 * Renders the Artifacts surface of the work `workKey` once its code has
 * loaded, and nothing before, showing the artifact last shown there. When the
 * code failed to load, it says so, with a button that closes the tab with
 * `onClose`.
 */
function ArtifactsPane({
  workKey,
  sessionId,
  onClose,
}: {
  readonly workKey: string;
  readonly sessionId: string;
  readonly onClose: () => void;
}): JSX.Element | null {
  const load = useArtifactsSurface();
  const artifactId = usePaneArtifact(workKey);
  if (load.status === "loading") return null;
  if (load.status === "failed") {
    return <SurfaceLoadFailure part="tab" error={load.error} onClose={onClose} />;
  }
  return (
    <Suspense fallback={null}>
      <load.value.ArtifactsSurface
        sessionId={sessionId}
        artifactId={artifactId}
        onShow={(id) => {
          showPaneArtifact(workKey, id);
        }}
      />
    </Suspense>
  );
}

/**
 * Renders one tab: its `icon` and `name`, which show its surface, the amber
 * bubble of the `waiting` Review Comments on a Changes or an Entity tab's
 * diff, and its close button.
 */
function SurfaceTab({
  name,
  icon,
  waiting,
  selected,
  panelId,
  onSelect,
  onClose,
}: {
  readonly name: string;
  readonly icon: JSX.Element;
  readonly waiting: number;
  readonly selected: boolean;
  readonly panelId: string;
  readonly onSelect: () => void;
  readonly onClose: () => void;
}): JSX.Element {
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
        <span className="side-pane-tab-label">
          {icon}
          <span className="side-pane-tab-name">{name}</span>
        </span>
        <CommentBubble count={waiting} />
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
 * Renders the "+" button and the menu it opens, which lists `surfaces`, the
 * entries "Open a surface" lists. While the menu is open, a surface's key
 * opens it too, as `findSurfaceForKey` reads it: never with ⌘, ⌃ or ⌥ held.
 *
 * The menu is the browser's own popover, as the composer's menus are: the
 * browser closes it on Esc and on a click outside it, and places it under
 * its trigger by CSS anchor positioning.
 */
function SurfacePicker({
  surfaces,
  checkoutNames,
  entityNames,
  entityStatuses,
  onPick,
}: {
  readonly surfaces: readonly SidePaneSurface[];
  readonly checkoutNames: ReadonlyMap<string, string>;
  readonly entityNames: ReadonlyMap<string, string>;
  readonly entityStatuses: ReadonlyMap<string, EntityStatus>;
  readonly onPick: (tab: SidePaneTab) => void;
}): JSX.Element {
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
          const tab = findSurfaceForKey(event.nativeEvent, surfaces);
          if (tab === undefined) return;
          event.preventDefault();
          pick(tab);
        }}
      >
        <h4>Open a surface</h4>
        {surfaces.map((each) => (
          <button
            key={keySidePaneTab(each.tab)}
            type="button"
            role="menuitem"
            aria-keyshortcuts={each.key}
            onClick={() => {
              pick(each.tab);
            }}
          >
            {renderTabIcon(each.tab, entityStatuses)}
            <span>{nameSidePaneTab(each.tab, checkoutNames, entityNames)}</span>
            {each.key === undefined ? null : <kbd>{each.key}</kbd>}
          </button>
        ))}
      </div>
    </span>
  );
}
