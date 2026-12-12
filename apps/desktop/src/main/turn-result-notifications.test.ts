import { beforeEach, describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { TurnResult } from "../ipc/contract";
import { AppSettings } from "./app-settings";
import {
  type FakeMainWindow,
  type FakeNotification,
  makeFakeMainWindow,
  makeFakeNotificationClass,
  makeTemporarySettingsFile,
  type TemporarySettingsFile,
} from "./testing";
import {
  makeTurnResultNotificationsLayer,
  TurnResultNotifications,
} from "./turn-result-notifications";

/** What the fakes of the platform and the window saw. */
interface Seen {
  /** Each notification created, in order. */
  readonly notifications: Array<FakeNotification>;
  /** The fake window, with each call made to it; a test may change whether it has the focus. */
  readonly window: FakeMainWindow;
}

let settingsFile: TemporarySettingsFile;

beforeEach(() => {
  settingsFile = makeTemporarySettingsFile();
  return settingsFile.remove;
});

/**
 * Runs `use` against the service built on a fake `Notification` class, a
 * fake window without the focus, and a settings file of its own, which `use`
 * can change. Returns what the fakes saw.
 */
const runWithNotifications = async (
  use: (
    notifications: TurnResultNotifications["Service"],
    seen: Seen,
  ) => Effect.Effect<unknown, unknown, AppSettings>,
): Promise<Seen> => {
  const window = makeFakeMainWindow();
  window.focused = false;
  const { Notification, notifications } = makeFakeNotificationClass();
  const seen: Seen = { notifications, window };
  const layer = makeTurnResultNotificationsLayer({ Notification }).pipe(
    Layer.provide(window.layer),
    Layer.provideMerge(settingsFile.layer),
  );
  await Effect.runPromise(
    Effect.provide(
      TurnResultNotifications.use((notifications) => use(notifications, seen)),
      layer,
    ),
  );
  return seen;
};

/** Returns the title, body and state of each notification created, in order. */
const describeNotifications = (seen: Seen) =>
  seen.notifications.map(({ title, body, state }) => [title, body, state]);

const FIRST_END = "2026-12-12T09:05:00.000Z";
const SECOND_END = "2026-12-12T09:20:00.000Z";

/** A Thread whose last turn completed at `FIRST_END`, seen by the user. */
const UPLOAD: TurnResult = {
  sessionId: "s-upload",
  title: "Fix the flaky upload test",
  lastTurn: { endedAt: FIRST_END, state: "completed" },
  seen: true,
  snooze: null,
};
const EFFECT: TurnResult = {
  sessionId: "s-effect",
  title: "Upgrade Effect",
  lastTurn: { endedAt: FIRST_END, state: "completed" },
  seen: true,
  snooze: null,
};

/** Returns `thread` after its next turn ended as `state` at `SECOND_END`, which the user has not seen. */
const endTurn = (
  thread: TurnResult,
  state: "completed" | "failed" | "interrupted",
): TurnResult => ({
  ...thread,
  lastTurn: { endedAt: SECOND_END, state },
  seen: false,
  snooze: null,
});

describe("TurnResultNotifications", () => {
  it("shows no notification for the first list after signing in, so turns that ended before do not flood the user", async () => {
    const seen = await runWithNotifications((notifications) =>
      Effect.all([
        notifications.setSignedIn(true),
        notifications.setTurnResults([endTurn(UPLOAD, "completed"), endTurn(EFFECT, "failed")]),
      ]),
    );
    expect(seen.notifications).toEqual([]);
  });

  it("shows Finished or Failed under the Thread's title for each turn that has just completed or failed, once however often the list is sent again", async () => {
    const ended = [endTurn(UPLOAD, "completed"), endTurn(EFFECT, "failed")];
    const seen = await runWithNotifications((notifications) =>
      Effect.all([
        notifications.setSignedIn(true),
        notifications.setTurnResults([UPLOAD, EFFECT]),
        notifications.setTurnResults(ended),
        notifications.setTurnResults(ended),
        // A reload of the page signs in again and sends the same list.
        notifications.setSignedIn(true),
        notifications.setTurnResults(ended),
      ]),
    );
    expect(describeNotifications(seen)).toEqual([
      ["Fix the flaky upload test", "Finished", "shown"],
      ["Upgrade Effect", "Failed", "shown"],
    ]);
  });

  it("notifies a Thread's first turn end, from a list where the Thread had none", async () => {
    const started: TurnResult = { ...UPLOAD, lastTurn: null };
    const seen = await runWithNotifications((notifications) =>
      Effect.all([
        notifications.setSignedIn(true),
        notifications.setTurnResults([started]),
        notifications.setTurnResults([endTurn(UPLOAD, "completed")]),
      ]),
    );
    expect(describeNotifications(seen)).toEqual([
      ["Fix the flaky upload test", "Finished", "shown"],
    ]);
  });

  it("shows nothing for a stopped turn, a turn already seen, a Thread new to the list, or a turn that ends while the window is focused", async () => {
    const seen = await runWithNotifications((notifications, { window }) =>
      Effect.gen(function* () {
        yield* notifications.setSignedIn(true);
        yield* notifications.setTurnResults([UPLOAD, EFFECT]);
        yield* notifications.setTurnResults([
          endTurn(UPLOAD, "interrupted"),
          { ...endTurn(EFFECT, "completed"), seen: true },
          // Listed again after it was archived elsewhere, say.
          { ...endTurn(UPLOAD, "completed"), sessionId: "s-new" },
        ]);
        window.focused = true;
        yield* notifications.setTurnResults([
          {
            ...endTurn(UPLOAD, "completed"),
            lastTurn: { endedAt: "2026-12-12T09:30:00.000Z", state: "completed" },
          },
        ]);
      }),
    );
    expect(seen.notifications).toEqual([]);
  });

  it("shows nothing for a Thread snoozed when its turn ended, until news or until after the turn end on the controller's clock, however late the list arrives, but notifies a turn end after the snooze", async () => {
    // Long past, so every timed snooze below is over by the time the list arrives.
    const endedAt = "2001-01-01T09:59:00.000Z";
    const snoozed = (until: string | null): TurnResult => ({ ...UPLOAD, snooze: { until } });
    const seen = await runWithNotifications((notifications) =>
      Effect.all(
        [
          snoozed(null),
          snoozed("2001-01-01T10:00:00.000Z"),
          snoozed("2001-01-01T09:58:00.000Z"),
        ].flatMap((before) => [
          notifications.setSignedIn(false),
          notifications.setSignedIn(true),
          notifications.setTurnResults([before]),
          // The controller ends the snooze when the turn ends.
          notifications.setTurnResults([
            { ...UPLOAD, lastTurn: { endedAt, state: "completed" }, seen: false, snooze: null },
          ]),
        ]),
      ),
    );
    expect(describeNotifications(seen)).toEqual([
      ["Fix the flaky upload test", "Finished", "shown"],
    ]);
  });

  it("shows nothing for the first list after the page reloads, keeps the notifications shown before it once, and removes those no longer news", async () => {
    const seen = await runWithNotifications((notifications) =>
      Effect.gen(function* () {
        yield* notifications.setSignedIn(true);
        yield* notifications.setTurnResults([UPLOAD, EFFECT]);
        yield* notifications.setTurnResults([endTurn(UPLOAD, "completed"), EFFECT]);
        // The reloaded page reads the token, which signs the user in again.
        // The Effect Thread's turn failed while it reloaded; the upload
        // Thread's notification is still news.
        yield* notifications.setSignedIn(true);
        yield* notifications.setTurnResults([
          endTurn(UPLOAD, "completed"),
          endTurn(EFFECT, "failed"),
        ]);
        // The page reloads again, and meanwhile the user read the upload Thread elsewhere.
        yield* notifications.setSignedIn(true);
        yield* notifications.setTurnResults([
          { ...endTurn(UPLOAD, "completed"), seen: true },
          endTurn(EFFECT, "failed"),
        ]);
      }),
    );
    expect(describeNotifications(seen)).toEqual([
      ["Fix the flaky upload test", "Finished", "closed"],
    ]);
  });

  it("removes a notification once its turn end is seen, replaced by the next turn end, or its Thread leaves the list", async () => {
    const third = "2026-12-12T09:40:00.000Z";
    const seen = await runWithNotifications((notifications) =>
      Effect.gen(function* () {
        yield* notifications.setSignedIn(true);
        yield* notifications.setTurnResults([UPLOAD, EFFECT]);
        yield* notifications.setTurnResults([
          endTurn(UPLOAD, "completed"),
          endTurn(EFFECT, "failed"),
        ]);
        // The user reads the upload Thread; the Effect Thread is archived.
        yield* notifications.setTurnResults([{ ...endTurn(UPLOAD, "completed"), seen: true }]);
        // The upload Thread fails a later turn, which replaces nothing now.
        const failed: TurnResult = {
          ...UPLOAD,
          lastTurn: { endedAt: third, state: "failed" },
          seen: false,
        };
        yield* notifications.setTurnResults([failed]);
        // Its next turn is stopped: the failure's notification goes, and none takes its place.
        yield* notifications.setTurnResults([
          { ...failed, lastTurn: { endedAt: "2026-12-12T09:50:00.000Z", state: "interrupted" } },
        ]);
      }),
    );
    expect(describeNotifications(seen)).toEqual([
      ["Fix the flaky upload test", "Finished", "closed"],
      ["Upgrade Effect", "Failed", "closed"],
      ["Fix the flaky upload test", "Failed", "closed"],
    ]);
  });

  it("opens the Thread in the shown window when its notification is clicked, and does nothing for a notification already removed", async () => {
    const seen = await runWithNotifications((notifications, { notifications: shown }) =>
      Effect.gen(function* () {
        yield* notifications.setSignedIn(true);
        yield* notifications.setTurnResults([UPLOAD, EFFECT]);
        yield* notifications.setTurnResults([
          endTurn(UPLOAD, "completed"),
          endTurn(EFFECT, "failed"),
        ]);
        yield* notifications.setTurnResults([
          endTurn(UPLOAD, "completed"),
          { ...endTurn(EFFECT, "failed"), seen: true },
        ]);
        shown[0]!.click();
        shown[1]!.click();
        yield* Effect.yieldNow;
      }),
    );
    expect(seen.window.calls).toEqual([
      `showAndSend destination.open ${JSON.stringify({ kind: "thread", sessionId: "s-upload" })}`,
    ]);
  });

  it("shows nothing while the user has turned these notifications off, and nothing for the turns that ended meanwhile once they turn them on again", async () => {
    const third = "2026-12-12T09:40:00.000Z";
    const seen = await runWithNotifications((notifications) =>
      Effect.gen(function* () {
        const setOn = (on: boolean) =>
          AppSettings.use((settings) => settings.saveTurnResultNotifications(on));
        yield* notifications.setSignedIn(true);
        yield* notifications.setTurnResults([UPLOAD, EFFECT]);
        yield* setOn(false);
        yield* notifications.setTurnResults([endTurn(UPLOAD, "completed"), EFFECT]);
        yield* setOn(true);
        yield* notifications.setTurnResults([endTurn(UPLOAD, "completed"), EFFECT]);
        yield* notifications.setTurnResults([
          endTurn(UPLOAD, "completed"),
          { ...EFFECT, lastTurn: { endedAt: third, state: "failed" }, seen: false },
        ]);
      }),
    );
    expect(describeNotifications(seen)).toEqual([["Upgrade Effect", "Failed", "shown"]]);
  });

  it("removes every notification when the user signs out, ignores lists until they sign in again, and then shows nothing for the first list", async () => {
    const seen = await runWithNotifications((notifications) =>
      Effect.gen(function* () {
        yield* notifications.setSignedIn(true);
        yield* notifications.setTurnResults([UPLOAD]);
        yield* notifications.setTurnResults([endTurn(UPLOAD, "completed")]);
        // Switching to another controller signs the user out first.
        yield* notifications.setSignedIn(false);
        yield* notifications.setTurnResults([EFFECT]);
        yield* notifications.setTurnResults([endTurn(EFFECT, "failed")]);
        yield* notifications.setSignedIn(true);
        yield* notifications.setTurnResults([endTurn(EFFECT, "failed")]);
      }),
    );
    expect(describeNotifications(seen)).toEqual([
      ["Fix the flaky upload test", "Finished", "closed"],
    ]);
  });
});
