/**
 * Tests the seen tracker as the thread's page mounts it: an unread session
 * that stays on screen, in a window that has the focus, is marked seen once
 * through the end of its latest turn; a session that does not stay, a window
 * without the focus and a session already seen cost no write.
 *
 * The clock is faked after the app has loaded, with the focus held away, so
 * the 250 ms the tracker waits starts exactly when the test gives the focus.
 */
import { act, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "@hercule/contract";
import {
  buildSidebarHandlers,
  buildThreadHandlers,
  CONTROLLER_URL,
  createFakeBridge,
  renderApp,
  SIDEBAR_FIXTURE,
  stubApi,
  stubElementSize,
  stubIntersectionObserver,
  THREAD_FIXTURES,
} from "../../app/testing";

const THREAD = THREAD_FIXTURES.finished;
const SESSION_ID = THREAD.session.id;
const SEEN_PATH = `/api/v1/sessions/${SESSION_ID}/seen`;
const TURN_ENDED_AT = "2026-09-10T09:10:00.000Z";

/** The session as the controller holds it: its agent ended a turn the user has not seen. */
const UNSEEN: Session = {
  ...THREAD.session,
  createdAt: "2026-09-10T08:00:00.000Z",
  seenThroughAt: "2026-09-10T09:00:00.000Z",
  lastTurnEndedAt: TURN_ENDED_AT,
};

let hasFocus = false;

beforeEach(() => {
  stubElementSize(800, 800);
  stubIntersectionObserver();
  hasFocus = false;
  vi.spyOn(document, "hasFocus").mockImplementation(() => hasFocus);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** Moves the keyboard focus into or out of the window, as the system does. */
const setWindowFocus = (focused: boolean): void => {
  hasFocus = focused;
  act(() => {
    window.dispatchEvent(new Event(focused ? "focus" : "blur"));
  });
};

/** Moves the clock on by `ms` and lets what it wakes finish. */
const wait = async (ms: number): Promise<void> => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};

/**
 * Opens the thread with `session` held by the controller, in a window with no
 * focus, then puts the clock in the test's hands. Returns the bodies of the
 * `markSeen` calls the controller received, and the router.
 */
const openThread = async (session: Session) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
  const written: unknown[] = [];
  stubApi({
    ...buildSidebarHandlers({
      ...SIDEBAR_FIXTURE,
      threads: SIDEBAR_FIXTURE.threads.map((each) => (each.id === SESSION_ID ? session : each)),
    }),
    ...buildThreadHandlers({ ...THREAD, session }),
    [`POST ${SEEN_PATH}`]: (call) => {
      written.push(call.body);
      const { through } = call.body as { through: string };
      return { body: { ...session, seenThroughAt: through } };
    },
  });
  const fake = createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" });
  const { router } = await renderApp(fake, { path: `/threads/${SESSION_ID}` });
  await screen.findByRole("textbox");
  vi.setTimerTickMode("manual");
  return { written, router };
};

describe("the seen tracker", () => {
  it("marks an unread session seen through its latest turn, once, after it stays 250 ms", async () => {
    const { written } = await openThread(UNSEEN);

    setWindowFocus(true);
    await wait(249);
    expect(written).toEqual([]);
    await wait(1);
    expect(written).toEqual([{ through: TURN_ENDED_AT }]);

    // The answer is in the cache, so a second render has nothing left to write.
    setWindowFocus(false);
    setWindowFocus(true);
    await wait(1000);
    expect(written).toHaveLength(1);
  });

  it("writes nothing while the window has no focus, and writes when it gets it", async () => {
    const { written } = await openThread(UNSEEN);

    await wait(1000);
    expect(written).toEqual([]);

    setWindowFocus(true);
    await wait(250);
    expect(written).toEqual([{ through: TURN_ENDED_AT }]);
  });

  it("writes nothing when the window loses the focus within 250 ms", async () => {
    const { written } = await openThread(UNSEEN);

    setWindowFocus(true);
    await wait(100);
    setWindowFocus(false);
    await wait(1000);

    expect(written).toEqual([]);
  });

  it("writes nothing when the user moves to another screen within 250 ms", async () => {
    const { written, router } = await openThread(UNSEEN);

    setWindowFocus(true);
    await wait(100);
    await act(async () => {
      await router.navigate({ to: "/" });
    });
    await wait(1000);

    expect(written).toEqual([]);
  });

  it("writes nothing for a session the user has already seen", async () => {
    const { written } = await openThread({ ...UNSEEN, seenThroughAt: TURN_ENDED_AT });

    setWindowFocus(true);
    await wait(1000);

    expect(written).toEqual([]);
  });
});
