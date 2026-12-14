/**
 * How the app tells the user, outside its window, that a Thread has finished
 * its turn: a turn of a Thread's own agent that completes or fails while the
 * window is not focused shows a native notification (#1566).
 *
 * The page holds the Threads, so it sends main every Thread with its last
 * turn end each time that list changes. Main keeps everything else: the
 * notifications it has shown, the last list it was sent, whether the window
 * is focused, and whether the user is signed in. Main's state outlives a
 * reload of the page, and main learns of a sign-out, which switching to
 * another controller also is, before the page can send another list.
 *
 * This is a service of its own, beside WaitingNotifications and
 * UrgentSignalNotifications, because a turn end is neither an agent waiting
 * on the user nor a signal:
 *
 * - it never counts on the dock badge, which means only that an agent is
 *   blocked on the user;
 * - its notification is keyed by the Thread, and replaced by the Thread's
 *   next turn end;
 * - it does not ask macOS whether the app may notify: WaitingNotifications
 *   asks when the user signs in;
 * - the user can turn it off on this device, in Settings > System, without
 *   losing the notifications of a waiting Request or an urgent Signal.
 *
 * These are not the Notifications of Hercule's domain, the messages the
 * controller records for its user.
 *
 * This module imports no Electron: the layer is given Electron's
 * `Notification` class, so the service is unit tested with a fake.
 */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import type { PlatformError } from "effect/PlatformError";
import type { TurnResult } from "../ipc/contract";
import { AppSettings } from "./app-settings";
import { MainWindow } from "./main-window";
import type { NativeNotification, WaitingNotificationPlatform } from "./waiting-notifications";

/** What the service needs from the platform: only Electron's `Notification` class, or a fake. */
export type TurnResultNotificationPlatform = Pick<WaitingNotificationPlatform, "Notification">;

/** The text of a turn end's notification, by how the turn ended. Nothing the agent wrote. */
const BODY_BY_STATE = { completed: "Finished", failed: "Failed" } as const;

/** The native notifications of the Threads' turns that have just completed or failed. */
export class TurnResultNotifications extends Context.Service<
  TurnResultNotifications,
  {
    /**
     * Records whether the user is signed in. Signing out removes every
     * notification, because they are about Threads the app can no longer
     * open. Until the user signs in again, the service ignores the lists it
     * is sent.
     *
     * The page reads the token once each time it loads, which signs the user
     * in, so being signed in again while signed in is a reload of the page.
     * The list after it is a first list too: see `setTurnResults`.
     */
    readonly setSignedIn: (signedIn: boolean) => Effect.Effect<void>;

    /**
     * Saves whether these notifications show on this device, in main's
     * settings file, and then follows it. A save that fails changes nothing.
     *
     * Turned back on, they show only a turn that ended at or after that
     * moment. A turn that ended while they were off is not news, even when
     * its list arrives later, as after the app was offline. The turn's end is
     * on the controller's clock and that moment on this device's, so a clock
     * skew of a few seconds can show a turn that ended just before, or hide
     * one that ended just after.
     */
    readonly saveEnabled: (enabled: boolean) => Effect.Effect<void, PlatformError>;

    /**
     * Takes `results`, every Thread that is not archived with its last turn
     * end, and brings the notifications in line with them. A Thread has at
     * most one notification, about its last turn end:
     *
     * - a Thread whose last turn end differs from the one in the last list
     *   has just ended a turn. Its notification is removed, and a new one is
     *   shown while the window is not focused, when that turn completed or
     *   failed, the user has not seen it yet, and the Thread was not snoozed
     *   when the turn ended, and these notifications were on when it ended
     *   (see `saveEnabled`). A user who has the window in front sees it in the
     *   sidebar; a turn someone stopped is not news; a snoozed Thread was put
     *   away by the user;
     * - a Thread that was not in the last list is only recorded: its turns
     *   ended where the app did not see them, as for a Thread archived
     *   elsewhere and listed again;
     * - a notification whose Thread left the list, or whose turn end the
     *   user has seen, is removed.
     *
     * The first list after signing in, and after a reload of the page, shows
     * no notification, so that launching the app, signing in, reconnecting or
     * reloading does not repeat every turn that ended meanwhile. It still
     * removes the notifications shown before a reload that are no longer
     * news, and those that are stay, shown once.
     *
     * The controller ends a snooze when a turn ends, so whether the Thread
     * was snoozed is read from the last list's snooze, against when the turn
     * ended on the controller's clock: a list that arrives after a timed
     * snooze is over still reads as snoozed when the turn ended before.
     *
     * Clicking a notification shows and focuses the window, and asks the page
     * to open the Thread.
     */
    readonly setTurnResults: (results: ReadonlyArray<TurnResult>) => Effect.Effect<void>;
  }
>()("hercule/desktop/TurnResultNotifications") {}

/** A Thread whose last turn has just completed or failed. */
type NotifiedTurnResult = TurnResult & {
  readonly lastTurn: { readonly endedAt: string; readonly state: keyof typeof BODY_BY_STATE };
};

/** Checks whether `snooze` held at `at`: it lasts until news, or ended later. */
const heldSnoozeAt = (snooze: TurnResult["snooze"], at: string): boolean =>
  snooze !== null && (snooze.until === null || Date.parse(snooze.until) > Date.parse(at));

/**
 * Checks whether `result` is a turn end to notify, given the Thread as the
 * last list had it, `before`, and when the user last turned these
 * notifications on, `enabledAt`, or null when they have been on since main
 * started: see `setTurnResults`.
 */
const isNotifiedTurnEnd = (
  result: TurnResult,
  before: TurnResult | undefined,
  enabledAt: number | null,
): result is NotifiedTurnResult =>
  before !== undefined &&
  result.lastTurn !== null &&
  result.lastTurn.endedAt !== before.lastTurn?.endedAt &&
  result.lastTurn.state !== "interrupted" &&
  !result.seen &&
  !heldSnoozeAt(before.snooze, result.lastTurn.endedAt) &&
  (enabledAt === null || Date.parse(result.lastTurn.endedAt) >= enabledAt);

/**
 * Builds the service on `platform`. A notification is kept by its Thread
 * until it is removed: macOS removes a notification whose object Electron has
 * garbage collected, and its click would then do nothing.
 */
export const makeTurnResultNotificationsLayer = (
  platform: TurnResultNotificationPlatform,
): Layer.Layer<TurnResultNotifications, never, MainWindow | AppSettings> =>
  Layer.effect(TurnResultNotifications)(
    Effect.gen(function* () {
      const window = yield* MainWindow;
      const settings = yield* AppSettings;
      let enabled = yield* settings.readTurnResultNotifications;
      // When the user last turned these notifications on, on main's clock, or
      // null when they have been on since main started.
      let enabledAt: number | null = null;
      const runFork = yield* FiberSet.makeRuntime();
      // Each notification shown, and the turn end it shows, keyed by its
      // Thread's session id.
      const shown = new Map<
        string,
        { readonly notification: NativeNotification; readonly endedAt: string }
      >();
      // Signed out until the page's first token read signs the user in, as
      // WaitingNotifications is: the page sends no list before that read.
      let signedIn = false;
      // The last list since the user signed in or the page loaded, keyed by
      // session id, or null before the first list.
      let lastResults: ReadonlyMap<string, TurnResult> | null = null;

      const closeNotification = (sessionId: string): void => {
        shown.get(sessionId)?.notification.close();
        shown.delete(sessionId);
      };

      const showNotification = ({ sessionId, title, lastTurn }: NotifiedTurnResult): void => {
        const notification = new platform.Notification({
          title,
          body: BODY_BY_STATE[lastTurn.state],
        });
        notification.once("click", () => {
          // A notification already removed can still be clicked on screen:
          // its turn end was seen or replaced, or the user signed out.
          if (shown.get(sessionId)?.notification !== notification) return;
          shown.delete(sessionId);
          runFork(window.showAndSend("destination.open", { kind: "thread", sessionId }));
        });
        // A notification macOS refuses, because the user has not allowed the
        // app's notifications, fails with no sign on screen.
        notification.once("failed", (_event, error) => {
          runFork(Effect.logWarning(`A turn end's notification did not show: ${error}`));
        });
        shown.set(sessionId, { notification, endedAt: lastTurn.endedAt });
        notification.show();
      };

      return {
        setSignedIn: (next) =>
          Effect.sync(() => {
            signedIn = next;
            lastResults = null;
            if (!next) for (const sessionId of [...shown.keys()]) closeNotification(sessionId);
          }),
        saveEnabled: (next) =>
          Effect.gen(function* () {
            yield* settings.saveTurnResultNotifications(next);
            if (next && !enabled) enabledAt = yield* Clock.currentTimeMillis;
            enabled = next;
          }),
        setTurnResults: (results) =>
          Effect.gen(function* () {
            if (!signedIn) return;
            const previous = lastResults;
            const resultsById = new Map(results.map((result) => [result.sessionId, result]));
            lastResults = resultsById;
            for (const [sessionId, { endedAt }] of [...shown]) {
              const result = resultsById.get(sessionId);
              if (result === undefined || result.seen || result.lastTurn?.endedAt !== endedAt) {
                closeNotification(sessionId);
              }
            }
            if (previous === null) return;
            const ended = results.filter((result) =>
              isNotifiedTurnEnd(result, previous.get(result.sessionId), enabledAt),
            );
            // Turned off, the lists are still recorded, so turning it on
            // again shows nothing for the turns that ended meanwhile.
            if (ended.length === 0 || !enabled || (yield* window.isFocused)) return;
            for (const result of ended) showNotification(result);
          }),
      };
    }),
  );
