import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { WaitingRequest } from "../ipc/contract";
import {
  type FakeMainWindow,
  type FakeNotification,
  makeFakeMainWindow,
  makeFakeNotificationClass,
} from "./testing";
import { makeWaitingNotificationsLayer, WaitingNotifications } from "./waiting-notifications";

/** What the fakes of the platform and the window saw. */
interface Seen {
  /** Each notification created, in order. */
  readonly notifications: Array<FakeNotification>;
  /** Each count the badge was set to, in order. */
  readonly badgeCounts: Array<number>;
  /** How many times the service asked to notify. */
  asks: number;
  /** The fake window, with each call made to it; a test may change whether it has the focus. */
  readonly window: FakeMainWindow;
}

/**
 * Runs `use` against the service built on fakes of the platform and of a
 * window that starts with the focus when `focused` is true. Returns what the
 * fakes saw.
 */
const runWithNotifications = async (
  focused: boolean,
  use: (notifications: WaitingNotifications["Service"], seen: Seen) => Effect.Effect<unknown>,
): Promise<Seen> => {
  const window = makeFakeMainWindow();
  window.focused = focused;
  const { Notification, notifications } = makeFakeNotificationClass();
  const seen: Seen = { notifications, badgeCounts: [], asks: 0, window };
  const layer = makeWaitingNotificationsLayer({
    Notification,
    setBadgeCount: (count) => seen.badgeCounts.push(count),
    askToNotify: () => {
      seen.asks += 1;
    },
  }).pipe(Layer.provide(window.layer));
  await Effect.runPromise(
    Effect.provide(
      WaitingNotifications.use((notifications) => use(notifications, seen)),
      layer,
    ),
  );
  return seen;
};

/** Returns the title, body and state of each notification created, in order. */
const describeNotifications = (seen: Seen) =>
  seen.notifications.map(({ title, body, state }) => ({ title, body, state }));

const LOGIN: WaitingRequest = {
  destination: { kind: "thread", sessionId: "session-1" },
  requestId: "request-1",
  openRequestIds: ["request-1"],
  title: "Fix the login bug",
  body: "Run the migration?",
};
const CHECKOUT: WaitingRequest = {
  destination: { kind: "thread", sessionId: "session-2" },
  requestId: "request-2",
  openRequestIds: ["request-2"],
  title: "Speed up checkout",
  body: "Run pnpm test?",
};
const ADA: WaitingRequest = {
  destination: { kind: "assistant", assistantId: "assistant-1" },
  requestId: "request-5",
  openRequestIds: ["request-5"],
  title: "Ada",
  body: "Book the train to Utrecht?",
};

/**
 * Returns `waiting` once it waits on the Requests `openRequestIds`, oldest
 * first, with a notification about the newest, whose text is `body`.
 */
const waitOn = (
  waiting: WaitingRequest,
  openRequestIds: readonly string[],
  body: string,
): WaitingRequest => ({ ...waiting, requestId: openRequestIds.at(-1)!, openRequestIds, body });

describe("WaitingNotifications", () => {
  it("badges silently on first list, notifies only while unfocused, and does not duplicate after reload", async () => {
    const initial = await runWithNotifications(false, (notifications) =>
      Effect.all([notifications.setSignedIn(true), notifications.setWaitingRequests([LOGIN])]),
    );
    expect(initial.badgeCounts).toEqual([1]);
    expect(initial.notifications).toEqual([]);

    const focused = await runWithNotifications(true, (notifications) =>
      Effect.all([
        notifications.setSignedIn(true),
        notifications.setWaitingRequests([]),
        notifications.setWaitingRequests([LOGIN]),
      ]),
    );
    expect(focused.badgeCounts).toEqual([0, 1]);
    expect(focused.notifications).toEqual([]);

    const unfocused = await runWithNotifications(false, (notifications) =>
      Effect.all([
        notifications.setSignedIn(true),
        notifications.setWaitingRequests([]),
        notifications.setWaitingRequests([LOGIN]),
        notifications.setSignedIn(true),
        notifications.setWaitingRequests([LOGIN, CHECKOUT]),
      ]),
    );
    expect(describeNotifications(unfocused)).toEqual([
      { title: "Fix the login bug", body: "Run the migration?", state: "shown" },
      { title: "Speed up checkout", body: "Run pnpm test?", state: "shown" },
    ]);
  });

  it("replaces a thread's notification on a new Request, closes it when resolved or focused", async () => {
    const replaced = await runWithNotifications(false, (notifications) =>
      Effect.all([
        notifications.setSignedIn(true),
        notifications.setWaitingRequests([]),
        notifications.setWaitingRequests([LOGIN, CHECKOUT]),
        notifications.setWaitingRequests([waitOn(LOGIN, ["request-3"], "Deploy it?"), CHECKOUT]),
        notifications.setWaitingRequests([CHECKOUT]),
      ]),
    );
    expect(replaced.badgeCounts).toEqual([0, 2, 2, 1]);
    expect(describeNotifications(replaced).map(({ body, state }) => [body, state])).toEqual([
      ["Run the migration?", "closed"],
      ["Run pnpm test?", "shown"],
      ["Deploy it?", "closed"],
    ]);

    const whileFocused = await runWithNotifications(false, (notifications, seen) =>
      Effect.all([
        notifications.setSignedIn(true),
        notifications.setWaitingRequests([]),
        notifications.setWaitingRequests([LOGIN]),
        Effect.sync(() => {
          seen.window.focused = true;
        }),
        notifications.setWaitingRequests([waitOn(LOGIN, ["request-3"], "Deploy it?")]),
      ]),
    );
    expect(describeNotifications(whileFocused).map(({ state }) => state)).toEqual(["closed"]);
  });

  it("opens destination on active notification click and ignores clicks on removed notifications", async () => {
    const active = await runWithNotifications(false, (notifications, seen) =>
      Effect.all([
        notifications.setSignedIn(true),
        notifications.setWaitingRequests([]),
        notifications.setWaitingRequests([LOGIN]),
        Effect.sync(() => seen.notifications[0]?.click()),
      ]),
    );
    expect(active.window.calls).toEqual([
      'showAndSend destination.open {"kind":"thread","sessionId":"session-1"}',
    ]);

    const removed = await runWithNotifications(false, (notifications, seen) =>
      Effect.all([
        notifications.setSignedIn(true),
        notifications.setWaitingRequests([]),
        notifications.setWaitingRequests([LOGIN]),
        notifications.setWaitingRequests([]),
        Effect.sync(() => seen.notifications[0]?.click()),
      ]),
    );
    expect(removed.window.calls).toEqual([]);
  });

  it("asks to notify once per sign-in, ignores updates while signed out, and clears everything on sign-out", async () => {
    const signedOut = await runWithNotifications(false, (notifications) =>
      Effect.all([
        notifications.setSignedIn(false),
        notifications.setWaitingRequests([]),
        notifications.setWaitingRequests([LOGIN]),
      ]),
    );
    expect(signedOut.asks).toBe(0);
    expect(signedOut.badgeCounts).toEqual([]);
    expect(signedOut.notifications).toEqual([]);

    const cycle = await runWithNotifications(false, (notifications) =>
      Effect.all([
        notifications.setSignedIn(true),
        notifications.setSignedIn(true),
        notifications.setWaitingRequests([]),
        notifications.setWaitingRequests([LOGIN, CHECKOUT]),
        notifications.setSignedIn(false),
        notifications.setWaitingRequests([LOGIN]),
        notifications.setSignedIn(true),
        notifications.setWaitingRequests([LOGIN, CHECKOUT]),
      ]),
    );
    expect(cycle.asks).toBe(2);
    expect(cycle.badgeCounts).toEqual([0, 2, 0, 2]);
    expect(describeNotifications(cycle).map(({ state }) => state)).toEqual(["closed", "closed"]);
  });

  it("handles assistant notifications: shows, replaces on new Request, and opens assistant on click", async () => {
    const seen = await runWithNotifications(false, (notifications, s) =>
      Effect.all([
        notifications.setSignedIn(true),
        notifications.setWaitingRequests([LOGIN]),
        notifications.setWaitingRequests([LOGIN, ADA]),
        notifications.setWaitingRequests([LOGIN, ADA]),
        notifications.setWaitingRequests([LOGIN, waitOn(ADA, ["request-6"], "Book a hotel?")]),
        Effect.sync(() => s.notifications[1]?.click()),
      ]),
    );
    expect(seen.badgeCounts).toEqual([1, 2, 2, 2]);
    expect(describeNotifications(seen)).toEqual([
      { title: "Ada", body: "Book the train to Utrecht?", state: "closed" },
      { title: "Ada", body: "Book a hotel?", state: "shown" },
    ]);
    expect(seen.window.calls).toEqual([
      'showAndSend destination.open {"kind":"assistant","assistantId":"assistant-1"}',
    ]);
  });

  describe("with several Requests open on one destination", () => {
    const LOGIN_TWO = waitOn(LOGIN, ["request-1", "request-3"], "Deploy it?\n+1 more waiting");
    const LOGIN_THREE = waitOn(LOGIN, ["request-3"], "Deploy it?");
    const LOGIN_ONE = waitOn(LOGIN, ["request-1"], "Run the migration?");

    it("replaces on a newer Request, keeps it when an older one closes, and closes without re-notifying when the newest closes", async () => {
      const olderClosed = await runWithNotifications(false, (notifications) =>
        Effect.all([
          notifications.setSignedIn(true),
          notifications.setWaitingRequests([]),
          notifications.setWaitingRequests([LOGIN]),
          notifications.setWaitingRequests([LOGIN_TWO]),
          notifications.setWaitingRequests([LOGIN_THREE]),
        ]),
      );
      expect(olderClosed.badgeCounts).toEqual([0, 1, 1, 1]);
      expect(describeNotifications(olderClosed).map(({ body, state }) => [body, state])).toEqual([
        ["Run the migration?", "closed"],
        ["Deploy it?\n+1 more waiting", "shown"],
      ]);

      const newestClosed = await runWithNotifications(false, (notifications) =>
        Effect.all([
          notifications.setSignedIn(true),
          notifications.setWaitingRequests([]),
          notifications.setWaitingRequests([LOGIN]),
          notifications.setWaitingRequests([LOGIN_TWO]),
          notifications.setWaitingRequests([LOGIN_ONE]),
        ]),
      );
      expect(describeNotifications(newestClosed).map(({ body, state }) => [body, state])).toEqual([
        ["Run the migration?", "closed"],
        ["Deploy it?\n+1 more waiting", "closed"],
      ]);
    });

    it("closes without re-notifying when another Request opens while focused, and follows the same rules for assistants", async () => {
      const focused = await runWithNotifications(false, (notifications, seen) =>
        Effect.all([
          notifications.setSignedIn(true),
          notifications.setWaitingRequests([]),
          notifications.setWaitingRequests([LOGIN]),
          Effect.sync(() => {
            seen.window.focused = true;
          }),
          notifications.setWaitingRequests([LOGIN_TWO]),
        ]),
      );
      expect(describeNotifications(focused).map(({ body, state }) => [body, state])).toEqual([
        ["Run the migration?", "closed"],
      ]);

      const assistant = await runWithNotifications(false, (notifications) =>
        Effect.all([
          notifications.setSignedIn(true),
          notifications.setWaitingRequests([]),
          notifications.setWaitingRequests([ADA]),
          notifications.setWaitingRequests([
            waitOn(ADA, ["request-5", "request-6"], "Book a hotel?\n+1 more waiting"),
          ]),
          notifications.setWaitingRequests([waitOn(ADA, ["request-6"], "Book a hotel?")]),
          notifications.setWaitingRequests([
            waitOn(ADA, ["request-6", "request-7"], "Pay the bill?\n+1 more waiting"),
          ]),
          notifications.setWaitingRequests([waitOn(ADA, ["request-6"], "Book a hotel?")]),
        ]),
      );
      expect(describeNotifications(assistant).map(({ body, state }) => [body, state])).toEqual([
        ["Book the train to Utrecht?", "closed"],
        ["Book a hotel?\n+1 more waiting", "closed"],
        ["Pay the bill?\n+1 more waiting", "closed"],
      ]);
    });
  });
});
