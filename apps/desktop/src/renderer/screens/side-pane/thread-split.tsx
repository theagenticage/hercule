/**
 * The thread's split: the main pane, which holds the open agent's page, and
 * the side pane of the thread's work beside it while that is open (spec 17
 * §Change views).
 */
import {
  Suspense,
  lazy,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useMatch, useRouteContext, useSearch } from "@tanstack/react-router";
import {
  ARTIFACTS_TAB,
  MIN_MAIN_PANE_WIDTH,
  MIN_SIDE_PANE_WIDTH,
  closeSidePane,
  findDefaultSidePaneWidth,
  openSidePaneTab,
  resolveWorkKey,
  toggleChangesTab,
  toggleSidePaneMaximized,
  type SidePaneLayout,
} from "@hercule/client-core";
import {
  decideThreadCardPlacement,
  hasThreadCardRoom,
  type ThreadCard as ThreadCardModel,
} from "@hercule/client-core/thread-card";
import { sessionQuery, workspacesQuery } from "../../app/queries";
import { ArtifactHostContext } from "../artifacts/artifact-host";
import { HeaderEnd, type ThreadCardToggle } from "../thread/header-end";
import { ThreadCard } from "../thread/thread-card";
import { useThreadCardShown } from "../thread/thread-card-state";
import { useThreadCard } from "../thread/use-thread-card";
import { SurfaceLoadFailure } from "./surface-load-failure";
import {
  MainPaneCoveredContext,
  SidePaneHostContext,
  changeSidePaneLayout,
  showPaneArtifact,
  useSidePaneLayout,
  useSidePaneWidth,
} from "./use-side-pane";
import "./thread-split.css";

/** What the side pane takes from the split. */
type SidePaneProps = Parameters<typeof import("./side-pane").SidePane>[0];

/**
 * The side pane, loaded the first time a thread's pane opens, so its code
 * and its surfaces' code stay out of the first screen's chunk (spec 17
 * §What subagents cost). When its code fails to load, the pane says so in
 * its place (`FailedSidePane`) rather than throwing, which would take the
 * thread with it. The failure is kept, as Chromium keeps the failed import,
 * until the window reloads.
 *
 * It stays a `React.lazy` part rather than `createSurfaceLoader`'s, so the
 * pane still appears after React's reveal throttle. Drawn the moment its code
 * arrived, the pane narrowed the main pane during the thread's first frames,
 * and the captures of the thread beside it then often ended with the
 * transcript off its bottom and the composer shrunk.
 */
const SidePane = lazy(() =>
  import("./side-pane").then(
    (module) => ({ default: module.SidePane }),
    (error: unknown) => ({
      default: function SidePaneLoadFailure({ workKey }: SidePaneProps) {
        return <FailedSidePane workKey={workKey} error={error} />;
      },
    }),
  ),
);

/** The transcript column's width, as session/transcript.css draws it. */
const TRANSCRIPT_COLUMN_WIDTH = 760;

/**
 * Returns whether a press of Esc should leave the maximized pane: one that
 * nothing else took, while no popover and no dialog is open, which Esc
 * closes first.
 */
const leavesMaximize = (event: KeyboardEvent): boolean =>
  event.key === "Escape" &&
  !event.defaultPrevented &&
  document.querySelector(":popover-open, dialog[open]") === null;

/** Returns `layout` in the split, with the side pane's tabs and the tab it shows as they are. */
const leaveMaximized = (layout: SidePaneLayout): SidePaneLayout =>
  layout.maximized ? { ...layout, maximized: false } : layout;

/**
 * Renders the split of the thread `sessionId`: `children`, the open agent's
 * page, in the main pane, the side pane of the thread's work beside it
 * while that is open, and the header's right end at the split's top right
 * (`HeaderEnd`, spec 17 §The header's right end).
 *
 * The right end is drawn here, once, over the page's header while the pane
 * is closed and over the pane's tab bar while it is open; each keeps room
 * for it. It never moves between the two, so opening or closing the pane
 * keeps the keyboard's focus on its toggle and moves no control.
 *
 * The main pane is keyed by the session, so nothing one thread's pages hold
 * shows on another. The side pane is not: it belongs to the work
 * (`resolveWorkKey`), so it stays mounted, and keeps its scroll and its
 * surface's state, while the user moves between sibling threads.
 *
 * While the pane is maximized it takes the whole main area. The main pane
 * stays laid out under it, so the transcript keeps its place, and is inert,
 * so the keyboard cannot reach what it hides. Esc, the menu's Maximize Side
 * Pane (⌘⇧M) and the pane's own button return it to the split, and so does a
 * page opened at a `position` (see `validateThreadSearch`), because the block
 * it opens at would otherwise land under the pane. The pane keeps its tabs.
 * The menu's
 * Toggle Changes (⌘⇧D) shows or hides the Changes of the thread's workspace
 * (`toggleChangesTab`), and does nothing for a thread with no workspace.
 *
 * The Thread Card sits at the main pane's top right while the main pane has
 * room for it and the side pane is closed (`decideThreadCardPlacement`);
 * the split then carries `has-inline-card`, by which the transcript and the
 * composer keep clear of it (thread-card.css). Otherwise the dock pill's
 * Thread Card toggle floats it over the chat. A subagent's page draws
 * neither the card nor its toggle.
 *
 * The session is in the cache before the split renders: the thread's loader
 * reads it. Only its work key is selected, so the session's frequent
 * updates do not render the split again. The split's width is kept only as
 * whether it has room for the card, so a resize renders it again only when
 * that changes.
 */
export function ThreadSplit({
  sessionId,
  children,
}: {
  readonly sessionId: string;
  readonly children: ReactNode;
}): JSX.Element {
  const { controller, bridge } = useRouteContext({ from: "/_connected" });
  const queryClient = useQueryClient();
  const workKey = useSuspenseQuery({
    ...sessionQuery(controller.client, sessionId),
    select: resolveWorkKey,
  }).data;
  const { layout } = useSidePaneLayout(workKey);
  const maximized = layout.open && layout.maximized;
  const splitRef = useRef<HTMLDivElement>(null);
  const [hasCardRoom, setHasCardRoom] = useState(false);
  const [hasInlineCard, setHasInlineCard] = useState(false);
  useLayoutEffect(() => {
    const split = splitRef.current!;
    // With the side pane closed, the main pane is as wide as the split.
    const measure = (): void => {
      setHasCardRoom(hasThreadCardRoom(split.offsetWidth, TRANSCRIPT_COLUMN_WIDTH));
    };
    measure();
    // Moving the card inside the observer's callback would resize what other
    // observers watch, such as the transcript, in the same pass, which the
    // browser reports as a loop. So the change waits for the next frame.
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    });
    observer.observe(split);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, []);
  // The subagent whose page is open, so the side pane can mark its row.
  const subagentId = useMatch({
    from: "/_connected/_shell/threads/$sessionId/subagents/$subagentId",
    shouldThrow: false,
  })?.params.subagentId;
  // The card draws on the thread's own page; the side pane offers the entities it promotes
  // on any page, so the card's reads run while either needs them.
  const showsCard = subagentId === undefined;
  const card = useThreadCard(sessionId, showsCard || layout.open);
  // Both panes show artifacts in this thread: it decides whether a page may send.
  const artifactHost = {
    sessionId,
    openInPane: (artifactId: string) => {
      showPaneArtifact(workKey, artifactId);
      changeSidePaneLayout(workKey, (current) => openSidePaneTab(current, ARTIFACTS_TAB));
    },
  };

  useEffect(
    () =>
      bridge.menu.onCommand((command) => {
        if (command === "toggleSidePaneMaximized") {
          changeSidePaneLayout(workKey, toggleSidePaneMaximized);
        }
        if (command === "toggleChanges") {
          // Both reads are in the cache: the thread's loader reads the session, the shell the workspaces.
          const workspaceId = queryClient.getQueryData(
            sessionQuery(controller.client, sessionId).queryKey,
          )?.workspaceId;
          const workspace = queryClient
            .getQueryData(workspacesQuery(controller.client).queryKey)
            ?.find((each) => each.id === workspaceId);
          changeSidePaneLayout(workKey, (current) => toggleChangesTab(current, workspace));
        }
      }),
    [bridge, controller, queryClient, sessionId, workKey],
  );

  const askedPosition = useSearch({ strict: false, select: (search) => search.position });
  useEffect(() => {
    if (askedPosition !== undefined) changeSidePaneLayout(workKey, leaveMaximized);
  }, [askedPosition, workKey]);

  useEffect(() => {
    if (!maximized) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!leavesMaximize(event)) return;
      event.preventDefault();
      changeSidePaneLayout(workKey, leaveMaximized);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [maximized, workKey]);

  return (
    <SidePaneHostContext value>
      <ArtifactHostContext value={artifactHost}>
        <div
          ref={splitRef}
          className={
            maximized
              ? "thread-split is-pane-open is-maximized"
              : layout.open
                ? "thread-split is-pane-open"
                : hasInlineCard
                  ? "thread-split has-inline-card"
                  : "thread-split"
          }
        >
          <div key={sessionId} className="thread-split-main" inert={maximized}>
            <MainPaneCoveredContext value={maximized}>{children}</MainPaneCoveredContext>
          </div>
          {layout.open ? (
            // Nothing is drawn while the pane's code loads, which happens once.
            <Suspense fallback={null}>
              <SidePane
                workKey={workKey}
                sessionId={sessionId}
                openSubagentId={subagentId}
                promoted={card.promoted}
              />
            </Suspense>
          ) : null}
          <SplitCorner
            card={card}
            sessionId={sessionId}
            workKey={workKey}
            placement={decideThreadCardPlacement(hasCardRoom, layout.open)}
            paneSurface={layout.open ? JSON.stringify(layout.shown ?? null) : null}
            showsCard={showsCard}
            onInlineChange={setHasInlineCard}
          />
        </div>
      </ArtifactHostContext>
    </SidePaneHostContext>
  );
}

/**
 * Renders the pane drawn in place of the side pane of the work `workKey`
 * when the pane's code failed with `error`: as wide as the pane would be,
 * or covering the split while the layout is maximized, so the main pane is
 * never left inert behind nothing. Its Close side pane closes the pane and
 * moves the focus to the dock pill's Side Pane toggle, as closing the last
 * tab does.
 */
function FailedSidePane({
  workKey,
  error,
}: {
  readonly workKey: string;
  readonly error: unknown;
}): JSX.Element {
  const { layout } = useSidePaneLayout(workKey);
  const [storedWidth] = useSidePaneWidth();
  const paneRef = useRef<HTMLElement>(null);
  const width = storedWidth ?? findDefaultSidePaneWidth(layout.shown);
  const close = (): void => {
    const split = paneRef.current!.parentElement!;
    flushSync(() => {
      changeSidePaneLayout(workKey, closeSidePane);
    });
    split.querySelector<HTMLElement>('.header-end button[aria-label="Side pane"]')?.focus();
  };
  return (
    <aside
      ref={paneRef}
      aria-label="Side pane"
      className={layout.maximized ? "side-pane-failed is-maximized" : "side-pane-failed"}
      style={
        layout.maximized
          ? undefined
          : {
              // The fit the side pane's own width gets (side-pane.tsx).
              width: `max(${String(MIN_SIDE_PANE_WIDTH)}px, min(${String(width)}px, 100% - ${String(MIN_MAIN_PANE_WIDTH)}px))`,
            }
      }
    >
      <SurfaceLoadFailure part="pane" error={error} onClose={close} />
    </aside>
  );
}

/**
 * Renders the thread's card and the header's right end with its dock pill,
 * whose Thread Card toggle shows and hides the card:
 *
 * - `inline`, the card sits at the main pane's top right while the user
 *   shows it, a choice kept on this machine (`useThreadCardShown`), and
 *   `onInlineChange` says whether it does;
 * - `floating`, it is the browser's popover over the chat, with the toggle
 *   as its invoker. The browser closes it on Esc and on a press outside it,
 *   before Esc can leave a maximized pane (`leavesMaximize`), and a row that
 *   opens a surface, a thread or a page closes it, and so does the side pane
 *   opening or showing another tab from the menu or a key, which no press
 *   outside it closed. Its rows are drawn only while it is open.
 *
 * Without `showsCard`, on a subagent's page, neither the card nor its toggle
 * is drawn. A card with no row is not drawn either, and its toggle is
 * disabled. `card` is built from selected fields only (`useThreadCard`), so
 * the session's once-a-second push draws none of it.
 */
function SplitCorner({
  card,
  sessionId,
  workKey,
  placement,
  paneSurface,
  showsCard,
  onInlineChange,
}: {
  readonly card: ThreadCardModel;
  readonly sessionId: string;
  readonly workKey: string;
  readonly placement: "inline" | "floating";
  /** What the side pane shows, as text: null while it is closed. */
  readonly paneSurface: string | null;
  readonly showsCard: boolean;
  readonly onInlineChange: (inline: boolean) => void;
}): JSX.Element {
  const [shown, setShown] = useThreadCardShown();
  const popoverId = useId();
  const popoverRef = useRef<HTMLElement>(null);
  const [floatingOpen, setFloatingOpen] = useState(false);
  const drawn = showsCard && !card.isEmpty;
  const inline = drawn && placement === "inline" && shown;
  const floating = drawn && placement === "floating";
  // A floating card that leaves the page closes with it, so it is closed
  // when it comes back.
  const [wasFloating, setWasFloating] = useState(floating);
  if (wasFloating !== floating) {
    setWasFloating(floating);
    setFloatingOpen(false);
  }
  useLayoutEffect(() => {
    onInlineChange(inline);
  }, [inline, onInlineChange]);
  useEffect(() => {
    popoverRef.current?.hidePopover();
  }, [paneSurface]);
  const toggle: ThreadCardToggle | undefined = showsCard
    ? {
        disabled: card.isEmpty,
        pressed: placement === "inline" ? shown : floatingOpen,
        popoverTarget: floating ? popoverId : undefined,
        onPress: () => {
          setShown(!shown);
        },
      }
    : undefined;
  return (
    <>
      {inline ? (
        <aside className="thread-card" aria-label="Thread card">
          <ThreadCard
            card={card}
            sessionId={sessionId}
            workKey={workKey}
            onOpened={() => undefined}
          />
        </aside>
      ) : null}
      {floating ? (
        <aside
          ref={popoverRef}
          id={popoverId}
          popover="auto"
          className="thread-card thread-card--floating"
          aria-label="Thread card"
          onToggle={(event) => {
            setFloatingOpen(event.newState === "open");
          }}
        >
          {floatingOpen ? (
            <ThreadCard
              card={card}
              sessionId={sessionId}
              workKey={workKey}
              onOpened={() => {
                popoverRef.current?.hidePopover();
              }}
            />
          ) : null}
        </aside>
      ) : null}
      <SplitHeaderEnd sessionId={sessionId} card={toggle} />
    </>
  );
}

/**
 * Renders the header's right end of the thread `sessionId`, with the dock
 * pill, and keeps its width in the split's `--header-end-room`, which the
 * page's header and the pane's tab bar keep free for it (thread-split.css,
 * side-pane.css). The width is written straight into the split's style,
 * with no React render, before the first paint and whenever it changes,
 * such as when the thread is archived, and never otherwise, because the
 * write restyles the whole split.
 */
function SplitHeaderEnd({
  sessionId,
  card,
}: {
  readonly sessionId: string;
  readonly card: ThreadCardToggle | undefined;
}): JSX.Element {
  const { controller } = useRouteContext({ from: "/_connected" });
  const session = useSuspenseQuery(sessionQuery(controller.client, sessionId)).data;
  const endRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const end = endRef.current!;
    const split = end.parentElement!;
    let room: number | undefined;
    // Every element of the split inherits the property, so a write restyles them all: only a
    // width that changed is written.
    const measure = (): void => {
      if (end.offsetWidth === room) return;
      room = end.offsetWidth;
      split.style.setProperty("--header-end-room", `${String(room)}px`);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(end);
    return () => {
      observer.disconnect();
    };
  }, []);
  return <HeaderEnd ref={endRef} session={session} docked card={card} />;
}
