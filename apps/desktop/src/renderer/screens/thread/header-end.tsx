/**
 * The right end of a thread's header (spec 17 §The header's right end):
 * Copy link, the dock pill and More, in that order.
 */
import type { JSX, Ref } from "react";
import { findGroupRow, resolveWorkKey, toggleSidePane } from "@hercule/client-core";
import type { Session } from "@hercule/contract";
import { useSessionPresentation } from "../../app/session-presentation";
import { SidebarIcon } from "../../icons/sidebar";
import { CopyLinkButton } from "../copy-link-button";
import { useSidePaneLayout } from "../side-pane/use-side-pane";
import { ArchivedPill, ThreadMorePill } from "./archive-pills";
import { MorePill } from "./header-pills";
import "./header-end.css";

/**
 * Renders the right end of the header of the thread `session`:
 *
 * - Copy link, which copies a Markdown link to the thread, named after its
 *   row, or its own title when it has none;
 * - with `docked`, the dock pill, whose Side Pane toggle shows and hides the
 *   side pane of the thread's work. The thread's split draws the end with
 *   it; the Office's drawer and the screen shown while a thread opens have
 *   no side pane, and draw it without;
 * - More, with Mark done or Reopen above Archive… for the thread's row
 *   (`ThreadMorePill`). A session with no row, such as a run's step
 *   session, has a More that is drawn but does nothing. An archived thread
 *   shows "Archived 2 Nov" in More's place: it has no row in the sidebar's
 *   list, which no longer holds archived threads, so the session itself
 *   says it is archived.
 *
 * `ref` receives the end's element, which the thread's split measures.
 */
export function HeaderEnd({
  session,
  docked,
  ref,
}: {
  readonly session: Session;
  readonly docked: boolean;
  readonly ref?: Ref<HTMLDivElement>;
}): JSX.Element {
  const { groupRows } = useSessionPresentation();
  const row = findGroupRow(groupRows, session);
  const { archived } = session;
  return (
    <div ref={ref} role="group" aria-label="Thread actions" className="header-end">
      <span className="pill">
        <CopyLinkButton kind="session" target={session.id} label={row?.title ?? session.title} />
      </span>
      {docked ? <DockPill workKey={resolveWorkKey(session)} /> : null}
      {archived !== undefined ? (
        <ArchivedPill archivedAt={archived.at} />
      ) : row === undefined ? (
        <MorePill />
      ) : (
        <ThreadMorePill row={row} />
      )}
    </div>
  );
}

/**
 * Renders the dock pill of the work `workKey`: the Side Pane toggle, pressed
 * while the pane is open. The icon is the sidebar's, mirrored, because the
 * pane opens on the right.
 */
function DockPill({ workKey }: { readonly workKey: string }): JSX.Element {
  const { layout, changeLayout } = useSidePaneLayout(workKey);
  // One name, with the pressed state telling whether the pane is open. A name
  // that flipped as well would contradict the state: "Hide the side pane,
  // pressed". The tooltip says what a press does.
  return (
    <span className="pill">
      <button
        type="button"
        className={layout.open ? "icon-btn is-on" : "icon-btn"}
        aria-label="Side pane"
        title={layout.open ? "Hide the side pane" : "Show the side pane"}
        aria-pressed={layout.open}
        onClick={() => {
          changeLayout(toggleSidePane);
        }}
      >
        <span className="pane-toggle-icon">
          <SidebarIcon />
        </span>
      </button>
    </span>
  );
}
