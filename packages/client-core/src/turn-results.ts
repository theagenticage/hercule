/**
 * Which turn ends the desktop app notifies natively: a Thread's own agent
 * ending a turn that completed or failed, while the window is not focused.
 * The renderer lists every Thread with its last turn end, and main compares
 * each list with the last one to find the turns that have just ended.
 */
import type { Session } from "@hercule/contract";
import { isSessionUnread } from "./threads/unread";

/** A Thread and its last turn end, as main needs them. The shape main takes on `turnResults.set`. */
export interface TurnResult {
  readonly sessionId: string;
  /** The notification's title: the Thread's title. */
  readonly title: string;
  /**
   * The Thread's last turn end: when its own agent ended the turn, on the
   * controller's clock, and how. `null` until a turn has ended, and while the
   * controller has not recorded how the last one ended. Main notifies only a
   * `completed` or `failed` turn end that differs from the last list's.
   */
  readonly lastTurn: {
    readonly endedAt: string;
    readonly state: "completed" | "failed" | "interrupted";
  } | null;
  /** Whether the user has seen the last turn end, so its notification is no longer news. */
  readonly seen: boolean;
  /**
   * The Thread's snooze, or `null` while it is not snoozed: `until` is when
   * it ends, or `null` for until the Thread has news. The controller ends the
   * snooze when a turn ends, so main reads the snooze of the last list to
   * tell whether the Thread was snoozed when its turn ended.
   */
  readonly snooze: { readonly until: string | null } | null;
}

/**
 * Returns every Thread in `sessions` with its last turn end, in the order
 * given. A Thread whose first turn has not ended is listed too, so that its
 * first turn end is a change main can see. An Agent's session, a run's
 * session and an assistant's session are left out: only a Thread is the
 * user's own conversation. An archived Thread is left out, because the user
 * put it away for good.
 *
 * Only facts of the session record are read, never its transcript, so the
 * notification can say nothing the agent wrote.
 */
export const listTurnResults = (sessions: ReadonlyArray<Session>): ReadonlyArray<TurnResult> =>
  sessions.flatMap((session) =>
    session.kind !== "thread" || session.archived !== undefined
      ? []
      : [
          {
            sessionId: session.id,
            title: session.title,
            lastTurn:
              session.lastTurnEndedAt === undefined || session.lastTurnState === undefined
                ? null
                : { endedAt: session.lastTurnEndedAt, state: session.lastTurnState },
            seen: session.seenThroughAt !== undefined && !isSessionUnread(session),
            snooze:
              session.snoozedAt === undefined ? null : { until: session.snoozedUntil ?? null },
          },
        ],
  );
