/**
 * Tests the seen tracker as the thread's page mounts it: an unread session
 * that stays on screen, in a window that has the focus, is marked seen once
 * through the end of its latest turn; a session that does not stay, a window
 * without the focus and a session already seen cost no write.
 *
 * The clock is faked after the app has loaded, with the focus held away, so
 * the 250 ms the tracker waits starts exactly when the test gives the focus.
 */
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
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

const realSetTimeout = globalThis.setTimeout;

/** Lets the stubbed controller's answers arrive, which takes real time the fake clock cannot move. */
const settle = async (ms = 50): Promise<void> => {
  await act(async () => {
    await new Promise((resolve) => realSetTimeout(resolve, ms));
  });
};

/**
 * Opens the thread with `session` held by the controller, in a window with no
 * focus, then puts the clock in the test's hands. Returns the bodies of the
 * `markSeen` calls the controller received, and the router.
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
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
  const written: unknown[] = [];
  const unmarked: unknown[] = [];
  // What the controller holds now; a test replaces it before it pushes.
  const held = { session };
  // While set, the session's own read waits for it.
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
    // The list shows what the controller holds now, as every read does.
    "GET /api/v1/sessions": (call) => {
      const answer = sidebar()["GET /api/v1/sessions"]!;
      return typeof answer === "function" ? answer(call) : answer;
    },
    ...buildThreadHandlers({ ...THREAD, session }),
    [`POST ${SEEN_PATH}`]: (call) => {
      written.push(call.body);
      const { seenThroughAt } = call.body as { seenThroughAt: string };
      // The controller keeps the mark, as later reads of the session show.
      held.session = { ...held.session, seenThroughAt };
      return answerWrite(seenThroughAt, written.length);
    },
    [`POST /api/v1/sessions/${SESSION_ID}/unread`]: async () => {
      unmarked.push(true);
      const answer = await answerUnread();
      // The controller rewinds the mark only when it accepts the request.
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
  // The app reads everything again once its live connection opens, which would
  // replace the session mid-test; let that finish first.
  await waitFor(() => {
    expect(live.isConnected()).toBe(true);
  });
  await settle(300);
  vi.setTimerTickMode("manual");
  return { written, unmarked, router, live, held, fake, gates, context };
};

describe("the seen tracker", () => {
  it("marks an unread session seen through its latest turn, once, after it stays 250 ms", async () => {
    const { written } = await openThread(UNSEEN);

    setWindowFocus(true);
    await wait(249);
    expect(written).toEqual([]);
    await wait(1);
    expect(written).toEqual([{ seenThroughAt: TURN_ENDED_AT }]);

    // A point that was written once is not written again.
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
    expect(written).toEqual([{ seenThroughAt: TURN_ENDED_AT }]);
  });

  it("writes nothing when the window loses the focus within 250 ms", async () => {
    const { written } = await openThread(UNSEEN);

    setWindowFocus(true);
    await wait(100);
    setWindowFocus(false);
    await wait(1000);

    expect(written).toEqual([]);
  });

  it("writes nothing when the window loses the focus just before the dwell ends, before React has heard of it", async () => {
    const { written } = await openThread(UNSEEN);

    setWindowFocus(true);
    await wait(249);
    // The timer fires before the blur event has reached React, so the effect's cleanup has not run.
    hasFocus = false;
    await wait(1);
    expect(written).toEqual([]);

    // The blur event arrives late, then the user comes back: the dwell starts again.
    setWindowFocus(false);
    setWindowFocus(true);
    await wait(250);
    expect(written).toEqual([{ seenThroughAt: TURN_ENDED_AT }]);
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

  it("writes the turn whose dwell passed while an earlier write was in flight as soon as that write settles", async () => {
    const later = "2026-09-10T09:20:00.000Z";
    const first = holdAnswer();
    const { written, live, held } = await openThread(UNSEEN, (seenThroughAt, nth) =>
      nth === 1 ? first.handler() : { body: { seenThroughAt } },
    );
    setWindowFocus(true);
    await wait(250);
    expect(written).toEqual([{ seenThroughAt: TURN_ENDED_AT }]);

    // Another turn ends, and its dwell passes, while the first write is out.
    held.session = { ...UNSEEN, lastTurnEndedAt: later };
    act(() => {
      live.pushInvalidation("session", [SESSION_ID]);
    });
    await wait(1000);
    expect(written).toHaveLength(1);

    // No further dwell: the turn was on screen for a second already.
    first.answer({ body: { seenThroughAt: TURN_ENDED_AT } });
    await settle();
    // Far less than the dwell: the query library hands its results on from a timer.
    await wait(10);

    expect(written).toEqual([{ seenThroughAt: TURN_ENDED_AT }, { seenThroughAt: later }]);
  });

  it("does not write a point again that failed", async () => {
    const { written } = await openThread(UNSEEN, () => ({
      status: 500,
      body: buildErrorBody("internal", "boom"),
    }));

    setWindowFocus(true);
    await wait(2000);

    expect(written).toEqual([{ seenThroughAt: TURN_ENDED_AT }]);
  });

  it("keeps the dot and writes nothing while the thread the user marked unread stays open, and marks it seen on the next visit", async () => {
    const { written, unmarked, router } = await openThread({
      ...UNSEEN,
      seenThroughAt: TURN_ENDED_AT,
    });
    setWindowFocus(true);
    const nav = screen.getByRole("navigation", { name: "Threads" });
    expect(nav.querySelector(".side-unread")).toBeNull();

    const end = screen.getByRole("group", { name: "Thread actions" });
    fireEvent.click(within(end).getByRole("button", { name: "More" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Mark as unread", hidden: true }));
    await settle();
    // The query library hands the new cache on from a timer.
    await wait(10);

    expect(unmarked).toHaveLength(1);
    expect(nav.querySelectorAll(".side-unread")).toHaveLength(1);
    await wait(2000);
    expect(written).toEqual([]);
    expect(nav.querySelectorAll(".side-unread")).toHaveLength(1);

    // Leaving ends the visit; coming back is a new one, which marks it seen as usual.
    await act(async () => {
      await router.navigate({ to: "/" });
    });
    await act(async () => {
      await router.navigate({ to: "/threads/$sessionId", params: { sessionId: SESSION_ID } });
    });
    await wait(250);
    expect(written).toEqual([{ seenThroughAt: TURN_ENDED_AT }]);
  });

  it("marks the turn that ended while a failing mark as unread held the latch, once the latch ends", async () => {
    const later = "2026-09-10T09:20:00.000Z";
    const refusal = holdAnswer();
    const { written, live, held } = await openThread(
      { ...UNSEEN, seenThroughAt: TURN_ENDED_AT },
      undefined,
      refusal.handler,
    );
    setWindowFocus(true);
    const end = screen.getByRole("group", { name: "Thread actions" });
    fireEvent.click(within(end).getByRole("button", { name: "More" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Mark as unread", hidden: true }));
    await settle();

    // Another turn ends and its dwell passes while the mark is out: the latch holds it back.
    held.session = { ...held.session, lastTurnEndedAt: later };
    act(() => {
      live.pushInvalidation("session", [SESSION_ID]);
    });
    await wait(1000);
    expect(written).toEqual([]);

    // The mark fails, the latch ends, and the turn is marked seen without a new push.
    refusal.answer({ status: 409, body: buildErrorBody("invalid_state", "Too close.") });
    await settle();
    await wait(300);
    expect(written).toEqual([{ seenThroughAt: later }]);
  });

  it("offers Mark as unread once while the first mark is on its way", async () => {
    const pending = holdAnswer();
    const { unmarked } = await openThread(
      { ...UNSEEN, seenThroughAt: TURN_ENDED_AT },
      undefined,
      pending.handler,
    );
    const end = screen.getByRole("group", { name: "Thread actions" });
    fireEvent.click(within(end).getByRole("button", { name: "More" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Mark as unread", hidden: true }));
    await settle();
    expect(unmarked).toHaveLength(1);

    fireEvent.click(within(end).getByRole("button", { name: "More" }));
    expect(screen.queryByRole("menuitem", { name: "Mark as unread", hidden: true })).toBeNull();
    pending.answer({ body: { seenThroughAt: TURN_ENDED_AT } });
  });

  it("marks the thread seen when it is reopened and left again before the mark as unread is answered", async () => {
    const pending = holdAnswer();
    const { written, router } = await openThread(
      { ...UNSEEN, seenThroughAt: TURN_ENDED_AT },
      undefined,
      pending.handler,
    );
    setWindowFocus(true);
    const end = screen.getByRole("group", { name: "Thread actions" });
    fireEvent.click(within(end).getByRole("button", { name: "More" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Mark as unread", hidden: true }));
    await settle();

    const visit = async (to: "/" | "/threads/$sessionId") => {
      await act(async () => {
        await router.navigate(to === "/" ? { to } : { to, params: { sessionId: SESSION_ID } });
      });
    };
    await visit("/");
    await visit("/threads/$sessionId");
    // The dwell passes on the revisit, which then ends before the controller answers the mark.
    await wait(300);
    await visit("/");
    expect(written).toEqual([]);

    // The seen write was queued behind the mark and goes out once it is answered.
    pending.answer({
      body: { seenThroughAt: new Date(Date.parse(TURN_ENDED_AT) - 1).toISOString() },
    });
    await settle();
    await wait(10);
    expect(written).toEqual([{ seenThroughAt: TURN_ENDED_AT }]);
  });

  it("marks the thread seen on a revisit while the mark's refresh of the session's own read is still out", async () => {
    const { written, router, gates } = await openThread({
      ...UNSEEN,
      seenThroughAt: TURN_ENDED_AT,
    });
    setWindowFocus(true);
    // The list answers at once; the session's own read is held.
    let release!: () => void;
    gates.record = new Promise<void>((resolve) => {
      release = resolve;
    });
    const end = screen.getByRole("group", { name: "Thread actions" });
    fireEvent.click(within(end).getByRole("button", { name: "More" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Mark as unread", hidden: true }));
    await settle();
    await wait(10);

    const visit = async (to: "/" | "/threads/$sessionId") => {
      await act(async () => {
        await router.navigate(to === "/" ? { to } : { to, params: { sessionId: SESSION_ID } });
      });
    };
    await visit("/");
    await visit("/threads/$sessionId");
    await wait(300);
    await visit("/");
    await settle();
    expect(written).toEqual([{ seenThroughAt: TURN_ENDED_AT }]);
    release();
  });

  /**
   * Marks the open thread unread, reopens it and leaves it again before the controller answers, so
   * the dwell of the revisit queues a seen write behind the mark. The controller's answer to the
   * mark says `rewind`, and its answer to the seen write is `answerSeen`. Returns once both answered.
   */
  const markThenSeeOnRevisit = async (
    answerSeen: (seenThroughAt: string) => Answer,
    {
      rewinds,
      rewind = new Date(Date.parse(TURN_ENDED_AT) - 1).toISOString(),
    }: { readonly rewinds: boolean; readonly rewind?: string },
  ) => {
    const pending = holdAnswer();
    const opened = await openThread(
      { ...UNSEEN, seenThroughAt: TURN_ENDED_AT },
      answerSeen,
      pending.handler,
    );
    opened.gates.rewinds = rewinds;
    setWindowFocus(true);
    const end = screen.getByRole("group", { name: "Thread actions" });
    fireEvent.click(within(end).getByRole("button", { name: "More" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Mark as unread", hidden: true }));
    await settle();
    const visit = async (to: "/" | "/threads/$sessionId") => {
      await act(async () => {
        await opened.router.navigate(
          to === "/" ? { to } : { to, params: { sessionId: SESSION_ID } },
        );
      });
    };
    await visit("/");
    await visit("/threads/$sessionId");
    await wait(300);
    await visit("/");
    pending.answer({ body: { seenThroughAt: rewind } });
    await settle();
    await wait(10);
    await settle();
    return { ...opened, pending: opened.context.controller!.pendingSessionChanges };
  };

  it("retires the mark when the seen write that follows it moves the watermark past the rewind", async () => {
    const { written, pending } = await markThenSeeOnRevisit(
      (seenThroughAt) => ({ body: { seenThroughAt } }),
      { rewinds: false },
    );
    expect(written).toEqual([{ seenThroughAt: TURN_ENDED_AT }]);
    // The controller never showed the rewind to a read; the seen write is what ends the mark.
    expect(pending.getSnapshot()).toHaveLength(0);
  });

  it("keeps the mark when the seen write that follows it moves nothing", async () => {
    const rewind = new Date(Date.parse(TURN_ENDED_AT) - 1).toISOString();
    const { pending } = await markThenSeeOnRevisit(() => ({ body: { seenThroughAt: rewind } }), {
      rewinds: false,
    });
    expect(pending.getSnapshot()).toHaveLength(1);
  });

  it("keeps the mark when the rewind the controller made is later than the one the app guessed and the seen write moves nothing", async () => {
    // A turn ended after the app last read the session, so the controller rewound further.
    const actual = "2026-09-10T09:19:59.999Z";
    const { written, pending } = await markThenSeeOnRevisit(
      () => ({ body: { seenThroughAt: actual } }),
      { rewinds: false, rewind: actual },
    );
    expect(written).toEqual([{ seenThroughAt: TURN_ENDED_AT }]);
    expect(pending.getSnapshot()).toHaveLength(1);
  });

  it("retires the mark once a read shows a later seen point, though the rewind was never read", async () => {
    const later = "2026-09-10T09:20:00.000Z";
    const { live, held, gates, context } = await openThread({
      ...UNSEEN,
      seenThroughAt: TURN_ENDED_AT,
    });
    gates.rewinds = false;
    const end = screen.getByRole("group", { name: "Thread actions" });
    fireEvent.click(within(end).getByRole("button", { name: "More" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Mark as unread", hidden: true }));
    await settle();
    const pending = context.controller!.pendingSessionChanges;

    // The controller still shows the point the mark replaced.
    act(() => {
      live.pushInvalidation("session", [SESSION_ID]);
    });
    await settle();
    await wait(10);
    expect(pending.getSnapshot()).toHaveLength(1);

    // A seen write moved it on, as the push of that write tells.
    held.session = { ...held.session, lastTurnEndedAt: later, seenThroughAt: later };
    act(() => {
      live.pushInvalidation("session", [SESSION_ID]);
    });
    await settle();
    await wait(10);
    expect(pending.getSnapshot()).toHaveLength(0);
  });

  it("keeps the mark while a read shows an older point than the mark replaced", async () => {
    const { live, held, gates, context } = await openThread({
      ...UNSEEN,
      seenThroughAt: TURN_ENDED_AT,
    });
    gates.rewinds = false;
    const end = screen.getByRole("group", { name: "Thread actions" });
    fireEvent.click(within(end).getByRole("button", { name: "More" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Mark as unread", hidden: true }));
    await settle();

    // A cache that never saw the answer holds an older point; it is not the rewind.
    held.session = { ...held.session, seenThroughAt: "2026-09-10T08:30:00.000Z" };
    act(() => {
      live.pushInvalidation("session", [SESSION_ID]);
    });
    await settle();
    await wait(10);
    expect(context.controller!.pendingSessionChanges.getSnapshot()).toHaveLength(1);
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
