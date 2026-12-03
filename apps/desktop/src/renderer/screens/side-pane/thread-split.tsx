/**
 * The thread's split: the main pane, which holds the open agent's page, and
 * the side pane of the thread's work beside it while that is open (spec 17
 * §Change views).
 */
import {
  Suspense,
  lazy,
  useEffect,
  useLayoutEffect,
  useRef,
  type JSX,
  type ReactNode,
} from "react";
import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useMatch, useRouteContext } from "@tanstack/react-router";
import { resolveWorkKey, toggleChangesTab, toggleSidePaneMaximized } from "@hercule/client-core";
import { sessionQuery, workspacesQuery } from "../../app/queries";
import { HeaderEnd } from "../thread/header-end";
import { SidePaneHostContext, changeSidePaneLayout, useSidePaneLayout } from "./use-side-pane";
import "./thread-split.css";

/**
 * The side pane, loaded the first time a thread's pane opens, so its code
 * and its surfaces' code stay out of the first screen's chunk (spec 17
 * §What subagents cost).
 */
const SidePane = lazy(() => import("./side-pane").then((module) => ({ default: module.SidePane })));

/**
 * Returns whether a press of Esc should leave the maximized pane: one that
 * nothing else took, while no popover and no dialog is open, which Esc
 * closes first.
 */
const leavesMaximize = (event: KeyboardEvent): boolean =>
  event.key === "Escape" &&
  !event.defaultPrevented &&
  document.querySelector(":popover-open, dialog[open]") === null;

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
 * Pane (⌘⇧M) and the pane's own button return it to the split. The menu's
 * Toggle Changes (⌘⇧D) shows or hides the Changes of the thread's workspace
 * (`toggleChangesTab`), and does nothing for a thread with no workspace.
 *
 * The session is in the cache before the split renders: the thread's loader
 * reads it. Only its work key is selected, so the session's frequent
 * updates do not render the split again.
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
  // The subagent whose page is open, so the side pane can mark its row.
  const subagentId = useMatch({
    from: "/_connected/_shell/threads/$sessionId/subagents/$subagentId",
    shouldThrow: false,
  })?.params.subagentId;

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

  useEffect(() => {
    if (!maximized) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!leavesMaximize(event)) return;
      event.preventDefault();
      changeSidePaneLayout(workKey, (current) => ({ ...current, maximized: false }));
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [maximized, workKey]);

  return (
    <SidePaneHostContext value>
      <div
        className={
          maximized
            ? "thread-split is-pane-open is-maximized"
            : layout.open
              ? "thread-split is-pane-open"
              : "thread-split"
        }
      >
        <div key={sessionId} className="thread-split-main" inert={maximized}>
          {children}
        </div>
        {layout.open ? (
          // Nothing is drawn while the pane's code loads, which happens once.
          <Suspense fallback={null}>
            <SidePane workKey={workKey} sessionId={sessionId} openSubagentId={subagentId} />
          </Suspense>
        ) : null}
        <SplitHeaderEnd sessionId={sessionId} />
      </div>
    </SidePaneHostContext>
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
function SplitHeaderEnd({ sessionId }: { readonly sessionId: string }): JSX.Element {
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
  return <HeaderEnd ref={endRef} session={session} docked />;
}
