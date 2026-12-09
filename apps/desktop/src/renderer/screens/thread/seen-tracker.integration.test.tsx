/**
 * Tests the seen tracker as the thread's page mounts it: an unread session
 * that stays on screen, in a window that has the focus, is marked seen once
 * through the end of its latest turn; a session that does not stay, a window
 * without the focus and a session already seen cost no write.
 *
 * Fake timers are installed after the app finishes its initial fetches, with
 * focus held away, so the 250 ms dwell starts deterministically on focus.
 */
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "@hercule/contract";
import {
  type Answer,
  buildErrorBody,
  buildSidebarHandlers,
  buildThreadHandlers,
  CONTROLLER_URL,
  createFakeBridge,
  holdAnswer,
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
  vi.useRealTimers();
  vi.restoreAllMocks();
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

/** Drains queued microtasks and 0ms timers from stubbed HTTP/Query notifications without real-time waits. */
const settle = async (): Promise<void> => {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(0);
    }
  });
};

/**
 * Opens the thread with `session` held by the controller, in a window with no
 * focus, then installs fake timers once initial reads settle.
 */
const openThread = async (
  session: Session,
  answerWrite: (seenThroughAt: string, nth: number) => Answer | Promise<Answer> = (
    seenThroughAt,
  ) => ({
    body: { seenThroughAt },
  }),
  answerUnread: () => Answer | Promise<Answer> = () => ({
    body: { seenThroughAt: new Date(Date.parse(TURN_ENDED_AT) - 1).toISOString() },
  }),
) => {
  vi.useRealTimers();
  hasFocus = false;
  const written: unknown[] = [];
  const unmarked: unknown[] = [];
  const held = { session };
  const gates = { record: null as Promise<void> | null, rewinds: true };
  const sidebar = () =>
    buildSidebarHandlers({
      ...SIDEBAR_FIXTURE,
      threads: SIDEBAR_FIXTURE.threads.map((each) =>
        each.id === SESSION_ID ? held.session : each,
      ),
    });
  stubApi({
    ...sidebar(),
    "GET /api/v1/sessions": (call) => {
      const answer = sidebar()["GET /api/v1/sessions"]!;
      return typeof answer === "function" ? answer(call) : answer;
    },
    ...buildThreadHandlers({ ...THREAD, session }),
    [`POST ${SEEN_PATH}`]: (call) => {
      written.push(call.body);
      const { seenThroughAt } = call.body as { seenThroughAt: string };
      held.session = { ...held.session, seenThroughAt };
      return answerWrite(seenThroughAt, written.length);
    },
    [`POST /api/v1/sessions/${SESSION_ID}/unread`]: async () => {
      unmarked.push(true);
      const answer = await answerUnread();
      if (gates.rewinds && (answer.status === undefined || answer.status < 400)) {
        held.session = {
          ...held.session,
          seenThroughAt: new Date(Date.parse(TURN_ENDED_AT) - 1).toISOString(),
        };
      }
      return answer;
    },
    [`GET /api/v1/sessions/${SESSION_ID}`]: async () => {
      await gates.record;
      return { body: held.session };
    },
  });
  const fake = createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" });
  const { router, live, context } = await renderApp(fake, { path: `/threads/${SESSION_ID}` });
  await screen.findByRole("textbox");
  await waitFor(() => {
    expect(live.isConnected()).toBe(true);
    expect(context.queryClient.isFetching()).toBe(0);
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  return { written, unmarked, router, live, held, fake, gates, context };
};

describe("the seen tracker", () => {
  it("marks an unread session seen once after 250 ms dwell, and skips already-seen sessions", async () => {
    const { written } = await openThread(UNSEEN);

    setWindowFocus(true);
    await wait(249);
    expect(written).toEqual([]);
    await wait(1);
    expect(written).toEqual([{ seenThroughAt: TURN_ENDED_AT }]);

    setWindowFocus(false);
    setWindowFocus(true);
    await wait(1000);
    expect(written).toHaveLength(1);
    cleanup();

    const seen = await openThread({ ...UNSEEN, seenThroughAt: TURN_ENDED_AT });
    setWindowFocus(true);
    await wait(1000);
    expect(seen.written).toEqual([]);
  });

  it("requires sustained focus for 250 ms (no write while unfocused, on early blur, or on late-blur race)", async () => {
    const { written } = await openThread(UNSEEN);

    // Unfocused: writes nothing.
    await wait(1000);
    expect(written).toEqual([]);

    // Blur within 250 ms: cancels dwell.
    setWindowFocus(true);
    await wait(100);
    setWindowFocus(false);
    await wait(1000);
    expect(written).toEqual([]);

    // Late-blur race: document.hasFocus() drops just before timer fires.
    setWindowFocus(true);
    await wait(249);
    hasFocus = false;
    await wait(1);
    expect(written).toEqual([]);

    // Blur arrives late, then refocusing completes dwell.
    setWindowFocus(false);
    setWindowFocus(true);
    await wait(250);
    expect(written).toEqual([{ seenThroughAt: TURN_ENDED_AT }]);
  });

  it("writes nothing when navigating away within 250 ms", async () => {
    const { written, router } = await openThread(UNSEEN);

    setWindowFocus(true);
    await wait(100);
    await act(async () => {
      await router.navigate({ to: "/" });
    });
    await wait(1000);

    expect(written).toEqual([]);
  });

  it("queues a later turn's dwell behind an in-flight write, and does not retry a failed write", async () => {
    const later = "2026-09-10T09:20:00.000Z";
    const first = holdAnswer();
    const { written, live, held } = await openThread(UNSEEN, (seenThroughAt, nth) =>
      nth === 1 ? first.handler() : { body: { seenThroughAt } },
    );
    setWindowFocus(true);
    await wait(250);
    expect(written).toEqual([{ seenThroughAt: TURN_ENDED_AT }]);

    held.session = { ...UNSEEN, lastTurnEndedAt: later };
    act(() => {
      live.pushInvalidation("session", [SESSION_ID]);
    });
    await wait(1000);
    expect(written).toHaveLength(1);

    first.answer({ body: { seenThroughAt: TURN_ENDED_AT } });
    await settle();
    await wait(10);
    expect(written).toEqual([{ seenThroughAt: TURN_ENDED_AT }, { seenThroughAt: later }]);
    cleanup();

    const failed = await openThread(UNSEEN, () => ({
      status: 500,
      body: buildErrorBody("internal", "boom"),
    }));
    setWindowFocus(true);
    await wait(2000);
    expect(failed.written).toEqual([{ seenThroughAt: TURN_ENDED_AT }]);
  });

  it("holds unread state while open after Mark as unread, prevents double-trigger in flight, and marks seen on revisit", async () => {
    const pending = holdAnswer();
    const { written, unmarked, router } = await openThread(
      { ...UNSEEN, seenThroughAt: TURN_ENDED_AT },
      undefined,
      pending.handler,
    );
    setWindowFocus(true);
    const nav = screen.getByRole("navigation", { name: "Threads" });
    expect(nav.querySelector(".side-unread")).toBeNull();

    const end = screen.getByRole("group", { name: "Thread actions" });
    fireEvent.click(within(end).getByRole("button", { name: "More" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Mark as unread", hidden: true }));
    await settle();
    expect(unmarked).toHaveLength(1);
    fireEvent.click(within(end).getByRole("button", { name: "More" }));
    expect(screen.queryByRole("menuitem", { name: "Mark as unread", hidden: true })).toBeNull();

    pending.answer({
      body: { seenThroughAt: new Date(Date.parse(TURN_ENDED_AT) - 1).toISOString() },
    });
    await settle();
    await wait(10);

    expect(nav.querySelectorAll(".side-unread")).toHaveLength(1);
    await wait(2000);
    expect(written).toEqual([]);

    await act(async () => {
      await router.navigate({ to: "/" });
    });
    await act(async () => {
      await router.navigate({ to: "/threads/$sessionId", params: { sessionId: SESSION_ID } });
    });
    await wait(250);
    expect(written).toEqual([{ seenThroughAt: TURN_ENDED_AT }]);
  });

  it("releases the unread latch on failure and flushes queued revisit seen writes once Mark as unread settles", async () => {
    const later = "2026-09-10T09:20:00.000Z";
    const refusal = holdAnswer();
    const first = await openThread(
      { ...UNSEEN, seenThroughAt: TURN_ENDED_AT },
      undefined,
      refusal.handler,
    );
    setWindowFocus(true);
    const end1 = screen.getByRole("group", { name: "Thread actions" });
    fireEvent.click(within(end1).getByRole("button", { name: "More" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Mark as unread", hidden: true }));
    await settle();

    first.held.session = { ...first.held.session, lastTurnEndedAt: later };
    act(() => {
      first.live.pushInvalidation("session", [SESSION_ID]);
    });
    await wait(1000);
    expect(first.written).toEqual([]);

    refusal.answer({ status: 409, body: buildErrorBody("invalid_state", "Too close.") });
    await settle();
    await wait(300);
    expect(first.written).toEqual([{ seenThroughAt: later }]);
    cleanup();

    // Revisit while Mark as unread is still in flight queues the seen write until it answers.
    const pending = holdAnswer();
    const second = await openThread(
      { ...UNSEEN, seenThroughAt: TURN_ENDED_AT },
      undefined,
      pending.handler,
    );
    setWindowFocus(true);
    const end2 = screen.getByRole("group", { name: "Thread actions" });
    fireEvent.click(within(end2).getByRole("button", { name: "More" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Mark as unread", hidden: true }));
    await settle();

    const visit = async (to: "/" | "/threads/$sessionId") => {
      await act(async () => {
        await second.router.navigate(
          to === "/" ? { to } : { to, params: { sessionId: SESSION_ID } },
        );
      });
    };
    await visit("/");
    await visit("/threads/$sessionId");
    await wait(300);
    await visit("/");
    expect(second.written).toEqual([]);

    pending.answer({
      body: { seenThroughAt: new Date(Date.parse(TURN_ENDED_AT) - 1).toISOString() },
    });
    await settle();
    await wait(10);
    expect(second.written).toEqual([{ seenThroughAt: TURN_ENDED_AT }]);
  });

  // Last: the split stays open after it, which the layout keeps for the rest of the file.
  it("writes nothing while a maximized side pane covers the transcript, and writes once the split returns", async () => {
    const { written, fake } = await openThread(UNSEEN);

    setWindowFocus(true);
    act(() => {
      fake.sendMenuCommand("toggleSidePaneMaximized");
    });
    await wait(1000);
    expect(written).toEqual([]);

    act(() => {
      fake.sendMenuCommand("toggleSidePaneMaximized");
    });
    await wait(249);
    expect(written).toEqual([]);
    await wait(1);
    expect(written).toEqual([{ seenThroughAt: TURN_ENDED_AT }]);
  });
});
