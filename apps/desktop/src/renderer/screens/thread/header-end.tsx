/**
 * The right end of a thread's header (spec 17 §The header's right end):
 * Copy link, the dock pill and More, in that order.
 */
import type { JSX, Ref } from "react";
import { findGroupRow, resolveWorkKey, toggleSidePane } from "@hercule/client-core";
import type { Session } from "@hercule/contract";
import { useSessionPresentation } from "../../app/session-presentation";
import { CardIcon } from "../../icons/card";
import { SidebarIcon } from "../../icons/sidebar";
import { CopyLinkButton } from "../copy-link-button";
import { useSidePaneLayout } from "../side-pane/use-side-pane";
import { ArchivedPill, ThreadMorePill } from "./archive-pills";
import { MorePill } from "./header-pills";
import "./header-end.css";

/** The dock pill's Thread Card toggle, as the thread's split decides it (`ThreadSplit`). */
export interface ThreadCardToggle {
  /** True while the card has no row: there is nothing to show. */
  readonly disabled: boolean;
  /** Whether the card shows: inline, or floating while its popover is open. */
  readonly pressed: boolean;
  /**
   * The id of the floating card, which the toggle shows and hides as the
   * browser's popover, so a press on the toggle never counts as a press
   * outside it. Undefined while the card sits inline: the press then calls
   * `onPress`.
   */
  readonly popoverTarget: string | undefined;
  readonly onPress: () => void;
}

/**
 * Renders the right end of the header of the thread `session`:
 *
 * - Copy link, which copies a Markdown link to the thread, named after its
 *   row, or its own title when it has none;
 * - with `docked`, the dock pill, whose Side Pane toggle shows and hides the
 *   side pane of the thread's work, after the Thread Card toggle `card`
 *   when there is one (a subagent's page has none). The thread's split
 *   draws the end with it; the Office's drawer and the screen shown while a
 *   thread opens have no side pane, and draw it without;
 * - More, with Mark done or Reopen, then Mark as unread, above Archive… for the thread's row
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
  card,
  ref,
}: {
  readonly session: Session;
  readonly docked: boolean;
  readonly card?: ThreadCardToggle | undefined;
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
      {docked ? <DockPill workKey={resolveWorkKey(session)} card={card} /> : null}
      {archived !== undefined ? (
        <ArchivedPill archivedAt={archived.at} />
      ) : row === undefined ? (
        <MorePill />
      ) : (
        <ThreadMorePill row={row} session={session} />
      )}
    </div>
  );
}

/**
 * Renders the dock pill of the work `workKey`: the Thread Card toggle `card`,
 * when there is one, then the Side Pane toggle, each pressed while what it
 * toggles shows. The side pane's icon is the sidebar's, mirrored, because
 * the pane opens on the right.
 */
function DockPill({
  workKey,
  card,
}: {
  readonly workKey: string;
  readonly card: ThreadCardToggle | undefined;
}): JSX.Element {
  const { layout, changeLayout } = useSidePaneLayout(workKey);
  // One name each, with the pressed state telling whether what it toggles
  // shows. A name that flipped as well would contradict the state: "Hide the
  // side pane, pressed". The tooltip says what a press does.
  return (
    <span className="pill">
      {card === undefined ? null : (
        <button
          type="button"
          className={card.pressed ? "icon-btn is-on" : "icon-btn"}
          aria-label="Thread card"
          title={
            card.disabled
              ? "This thread has nothing to show on its card"
              : card.pressed
                ? "Hide the thread card"
                : "Show the thread card"
          }
          aria-pressed={card.pressed}
          disabled={card.disabled}
          popoverTarget={card.popoverTarget}
          onClick={card.popoverTarget === undefined ? card.onPress : undefined}
        >
          <CardIcon />
        </button>
      )}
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
