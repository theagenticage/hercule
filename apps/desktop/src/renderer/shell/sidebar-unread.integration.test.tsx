/**
 * Tests the sidebar's unread mark as the signed-in app renders it: a row
 * whose session ended a turn the user has not seen is marked and says
 * "unread" to assistive technology, and the open row is not.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Session } from "@hercule/contract";
import { sessionQuery, threadAndAgentSessionsQuery } from "../app/queries";
import {
  buildErrorBody,
  buildSidebarHandlers,
  buildThreadHandlers,
  CONTROLLER_URL,
  createFakeBridge,
  FIXTURE_THREAD_IDS,
  type Handler,
  holdAnswer,
  renderApp,
  SIDEBAR_FIXTURE,
  stubApi,
  stubElementSize,
  THREAD_FIXTURES,
} from "../app/testing";

beforeEach(() => {
  stubElementSize(272, 800);
});

/** The fields of a session whose agent ended a turn after the user last saw it. */
const UNREAD: Partial<Session> = {
  createdAt: "2026-09-10T08:00:00.000Z",
  seenThroughAt: "2026-09-10T09:00:00.000Z",
  lastTurnEndedAt: "2026-09-10T09:10:00.000Z",
};

/** Starts the app at `path` with the threads of `unreadIds` unread, and returns the thread list and the router. */
const startWithUnread = async (unreadIds: readonly string[], path = "/") => {
  const threads = SIDEBAR_FIXTURE.threads.map((thread) =>
    unreadIds.includes(thread.id) ? { ...thread, ...UNREAD } : thread,
  );
  stubApi({
    ...buildSidebarHandlers({ ...SIDEBAR_FIXTURE, threads }),
    ...buildThreadHandlers({
      ...THREAD_FIXTURES.finished,
      session: threads.find((thread) => thread.id === THREAD_FIXTURES.finished.session.id)!,
    }),
  });
  const { router } = await renderApp(
    createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" }),
    { path },
  );
  return { nav: await screen.findByRole("navigation", { name: "Threads" }), router };
};

describe("the sidebar's unread mark", () => {
  it("marks a row whose session ended a turn the user has not seen, and says so", async () => {
    const { nav } = await startWithUnread([FIXTURE_THREAD_IDS.bunPin]);

    const row = within(nav).getByRole("link", { name: "Bump the Bun pin, idle, unread" });
    expect(row.parentElement!.querySelector(".side-unread")).not.toBeNull();
    expect(row.parentElement!.classList.contains("is-unread")).toBe(true);
    expect(nav.querySelectorAll(".side-unread")).toHaveLength(1);
    expect(
      within(nav).queryByRole("link", { name: "Rotate the backups key, can't be reached" }),
    ).not.toBeNull();
  });

  it("leaves the open row unmarked, because the user is looking at it", async () => {
    const { nav } = await startWithUnread(
      [FIXTURE_THREAD_IDS.bunPin],
      `/threads/${FIXTURE_THREAD_IDS.bunPin}`,
    );

    expect(within(nav).getByRole("link", { name: "Bump the Bun pin, idle" })).toBeTruthy();
    expect(nav.querySelector(".side-unread")).toBeNull();
    expect(nav.querySelector(".is-unread")).toBeNull();
  });

  it("ends the name of a row that is unread and holds unsent text with ', unread'", async () => {
    const { nav, router } = await startWithUnread([FIXTURE_THREAD_IDS.bunPin]);
    const { pendingSubmissions } = router.options.context.controller!;

    act(() => {
      pendingSubmissions.writeText(FIXTURE_THREAD_IDS.bunPin, "Also bump Node");
    });

    const row = within(nav).getByRole("link", { name: /^Bump the Bun pin/ });
    expect(row.getAttribute("aria-label")).toBe("Bump the Bun pin, idle, unsent message, unread");
    expect(row.parentElement!.querySelector(".side-unread")).not.toBeNull();
  });

  it("marks the unread line of an unfolded group, and only that line", async () => {
    const { nav } = await startWithUnread([FIXTURE_THREAD_IDS.flaky]);

    await userEvent.click(within(nav).getByRole("button", { name: /Unfold$/ }));

    const lines = [...nav.querySelectorAll(".side-member")];
    expect(lines).toHaveLength(2);
    const marked = lines.filter((line) => line.querySelector(".side-unread") !== null);
    expect(marked).toHaveLength(1);
    expect(
      within(marked[0] as HTMLElement)
        .getByRole("link")
        .getAttribute("aria-label"),
    ).toMatch(/^Fix flaky webhook tests.*, unread$/);
  });
});

/** The fields of a session the user has seen through its latest turn. */
const SEEN: Partial<Session> = {
  createdAt: "2026-09-10T08:00:00.000Z",
  seenThroughAt: "2026-09-10T09:10:00.000Z",
  lastTurnEndedAt: "2026-09-10T09:10:00.000Z",
};
/** The watermark the controller writes for a mark as unread of the fixture's session. */
const REWIND = "2026-09-10T09:09:59.999Z";
const UNREAD_PATH = `/api/v1/sessions/${FIXTURE_THREAD_IDS.bunPin}/unread`;

/**
 * Starts the app with the Bun pin thread as `change` makes it from a session
 * seen through its latest turn, and `handler` answering `session.markUnread`.
 * `held.threads` is what the controller lists; a test replaces it and pushes.
 */
const startWithSeen = async (
  change: (session: Session) => Session,
  handler: Handler,
  { record }: { readonly record?: Handler } = {},
) => {
  const held = {
    threads: SIDEBAR_FIXTURE.threads.map((thread) =>
      thread.id === FIXTURE_THREAD_IDS.bunPin ? change({ ...thread, ...SEEN }) : thread,
    ),
  };
  const listed = async (call: Parameters<Extract<Handler, (...args: never[]) => unknown>>[0]) => {
    const answer = buildSidebarHandlers({ ...SIDEBAR_FIXTURE, threads: held.threads })[
      "GET /api/v1/sessions"
    ]!;
    return typeof answer === "function" ? answer(call) : answer;
  };
  const calls = stubApi({
    ...buildSidebarHandlers({ ...SIDEBAR_FIXTURE, threads: held.threads }),
    "GET /api/v1/sessions": listed,
    ...buildThreadHandlers({
      ...THREAD_FIXTURES.finished,
      session: held.threads.find((thread) => thread.id === THREAD_FIXTURES.finished.session.id)!,
    }),
    ...(record === undefined
      ? {}
      : { [`GET /api/v1/sessions/${FIXTURE_THREAD_IDS.bunPin}`]: record }),
    [`POST ${UNREAD_PATH}`]: handler,
  });
  const { live, context, router } = await renderApp(
    createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" }),
  );
  const nav = await screen.findByRole("navigation", { name: "Threads" });
  const row = within(nav).getByRole("link", { name: /^Bump the Bun pin/ });
  return { calls, nav, row, held, live, context, router };
};

/** Returns the row context menu's item, or `null` when no menu is mounted. */
const findMarkUnread = (): HTMLElement | null =>
  document.querySelector<HTMLElement>(".session-menu [data-item='mark-unread']");

describe("a row's context menu", () => {
  it("marks the session the row opens unread at once, before the controller answers", async () => {
    const held = holdAnswer();
    const { calls, nav, row, context } = await startWithSeen((session) => session, held.handler);
    expect(nav.querySelector(".side-unread")).toBeNull();

    fireEvent.contextMenu(row, { clientX: 40, clientY: 90 });
    await waitFor(() => {
      expect(findMarkUnread()).not.toBeNull();
    });
    expect(findMarkUnread()!.textContent).toBe("Mark as unread");
    await userEvent.click(findMarkUnread()!);

    await waitFor(() => {
      expect(nav.querySelectorAll(".side-unread")).toHaveLength(1);
    });
    expect(within(nav).getByRole("link", { name: /^Bump the Bun pin.*, unread$/ })).toBeTruthy();
    await waitFor(() => {
      expect(calls.some((call) => call.path === UNREAD_PATH && call.method === "POST")).toBe(true);
    });
    // No transcript of the session is on screen, so there is no visit to latch.
    expect(context.controller!.unreadLatch.isUnreadLatched(FIXTURE_THREAD_IDS.bunPin)).toBe(false);
    held.answer({ body: { seenThroughAt: "2026-09-10T09:09:59.999Z" } });
  });

  it("puts the row back and says why when the controller refuses", async () => {
    const { nav, row } = await startWithSeen(
      (session) => session,
      () => ({
        status: 409,
        body: buildErrorBody("invalid_state", "The turn is too close to the start."),
      }),
    );

    fireEvent.contextMenu(row, { clientX: 40, clientY: 90 });
    await waitFor(() => {
      expect(findMarkUnread()).not.toBeNull();
    });
    await userEvent.click(findMarkUnread()!);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't mark as unread: The turn is too close");
    expect(nav.querySelector(".side-unread")).toBeNull();
  });

  /** The pending changes of the signed-in controller, which a mark adds to and retires from. */
  const pendingOf = (context: Awaited<ReturnType<typeof startWithSeen>>["context"]) =>
    context.controller!.pendingSessionChanges;

  /** Chooses the row's menu entry for the Bun pin thread. */
  const markFromMenu = async (link: HTMLElement) => {
    fireEvent.contextMenu(link, { clientX: 40, clientY: 90 });
    await waitFor(() => {
      expect(findMarkUnread()).not.toBeNull();
    });
    await userEvent.click(findMarkUnread()!);
  };
  /** The controller's `session.markedUnread` push, which the fake controller does not send by itself. */
  const pushMarked = (live: Awaited<ReturnType<typeof startWithSeen>>["live"]) => {
    act(() => {
      live.pushInvalidation("session", [FIXTURE_THREAD_IDS.bunPin]);
    });
  };
  const sleep = (ms: number) =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, ms));
    });
  const rewound = (threads: readonly Session[]) =>
    threads.map((thread) =>
      thread.id === FIXTURE_THREAD_IDS.bunPin ? { ...thread, seenThroughAt: REWIND } : thread,
    );

  it("keeps the dot through a read that still holds the old watermark and a manual write of the list, and retires it when the rewind arrives", async () => {
    const { row, held, live, context } = await startWithSeen(
      (session) => session,
      () => ({ body: { seenThroughAt: REWIND } }),
    );
    await markFromMenu(row);
    // The controller answered, and its push makes the list read again: it still shows the
    // watermark the mark replaced.
    pushMarked(live);
    await sleep(300);
    expect(pendingOf(context).getSnapshot()).toHaveLength(1);

    // A manual write of the list, as marking another thread Done makes, is not the rewind.
    act(() => {
      context.queryClient.setQueryData(
        threadAndAgentSessionsQuery(context.controller!.client).queryKey,
        (sessions) => sessions?.map((each) => ({ ...each })),
      );
    });
    await sleep(100);
    expect(pendingOf(context).getSnapshot()).toHaveLength(1);

    held.threads = rewound(held.threads);
    pushMarked(live);
    await waitFor(() => {
      expect(pendingOf(context).getSnapshot()).toHaveLength(0);
    });
  });

  it("retires the pending change of a thread that is not open, whose record is cached", async () => {
    const { nav, row, held, live, context, router } = await startWithSeen(
      (session) => session,
      () => ({ body: { seenThroughAt: REWIND } }),
      {
        record: () => ({
          body: { ...THREAD_FIXTURES.finished.session, ...SEEN, seenThroughAt: REWIND },
        }),
      },
    );
    // Opening the thread caches its record; leaving it makes the record inactive.
    await userEvent.click(row);
    await screen.findByRole("group", { name: "Thread actions" });
    await act(async () => {
      await router.navigate({ to: "/" });
    });
    held.threads = rewound(held.threads);
    await markFromMenu(within(nav).getByRole("link", { name: /^Bump the Bun pin/ }));
    pushMarked(live);
    await waitFor(() => {
      expect(pendingOf(context).getSnapshot()).toHaveLength(0);
    });
  });

  it("opens a thread whose first read is in flight while the mark is on its way", async () => {
    const posted = holdAnswer();
    const first = holdAnswer();
    let reads = 0;
    const { nav, row, held, live, context } = await startWithSeen(
      (session) => session,
      posted.handler,
      {
        record: () =>
          reads++ === 0
            ? first.handler()
            : { body: { ...THREAD_FIXTURES.finished.session, ...SEEN, seenThroughAt: REWIND } },
      },
    );
    await markFromMenu(row);
    await userEvent.click(within(nav).getByRole("link", { name: /^Bump the Bun pin/ }));
    await waitFor(() => {
      expect(reads).toBe(1);
    });
    held.threads = rewound(held.threads);
    posted.answer({ body: { seenThroughAt: REWIND } });
    pushMarked(live);
    await sleep(100);
    first.answer({ body: { ...THREAD_FIXTURES.finished.session, ...SEEN } });

    // The read in flight was not cancelled, so the thread opens.
    await screen.findByRole("group", { name: "Thread actions" });
    expect(screen.queryByText(/something went wrong/i)).toBeNull();
    // That read held the old watermark; the one after it brings the rewind.
    await waitFor(() => {
      expect(pendingOf(context).getSnapshot()).toHaveLength(0);
    });
  });

  it("stops waiting for a record that has not heard of the mark once it is removed from the cache", async () => {
    const { nav, row, held, live, context, router } = await startWithSeen(
      (session) => session,
      () => ({ body: { seenThroughAt: REWIND } }),
      { record: () => ({ body: { ...THREAD_FIXTURES.finished.session, ...SEEN } }) },
    );
    await userEvent.click(row);
    await screen.findByRole("group", { name: "Thread actions" });
    await act(async () => {
      await router.navigate({ to: "/" });
    });
    // The list has the rewind, the record keeps the old watermark.
    held.threads = rewound(held.threads);
    await markFromMenu(within(nav).getByRole("link", { name: /^Bump the Bun pin/ }));
    pushMarked(live);
    await sleep(300);
    expect(pendingOf(context).getSnapshot()).toHaveLength(1);

    act(() => {
      context.queryClient.removeQueries({
        queryKey: sessionQuery(context.controller!.client, FIXTURE_THREAD_IDS.bunPin).queryKey,
      });
    });
    await waitFor(() => {
      expect(pendingOf(context).getSnapshot()).toHaveLength(0);
    });
  });

  it("opens no menu on a row that is unread already", async () => {
    const { row } = await startWithSeen(
      (session) => ({ ...session, seenThroughAt: "2026-09-10T09:00:00.000Z" }),
      () => ({ body: {} }),
    );
    expect(fireEvent.contextMenu(row)).toBe(true);
    expect(findMarkUnread()).toBeNull();
  });

  it("opens no menu on a row whose session has no turn to mark", async () => {
    const { row } = await startWithSeen(
      ({ lastTurnEndedAt, ...noTurn }) => {
        void lastTurnEndedAt;
        return noTurn;
      },
      () => ({ body: {} }),
    );
    expect(fireEvent.contextMenu(row)).toBe(true);
    expect(findMarkUnread()).toBeNull();
  });

  it("does not bring the menu back at the old point when its session can be marked unread again", async () => {
    const { row, held, live } = await startWithSeen(
      (session) => session,
      () => ({ body: {} }),
    );
    fireEvent.contextMenu(row, { clientX: 40, clientY: 90 });
    await waitFor(() => {
      expect(findMarkUnread()).not.toBeNull();
    });

    const setSeen = async (seen: boolean) => {
      held.threads = held.threads.map((thread) =>
        thread.id === FIXTURE_THREAD_IDS.bunPin
          ? {
              ...thread,
              seenThroughAt: seen ? "2026-09-10T09:10:00.000Z" : "2026-09-10T09:00:00.000Z",
            }
          : thread,
      );
      act(() => {
        live.pushInvalidation("session", [FIXTURE_THREAD_IDS.bunPin]);
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
      });
    };
    // Another client marks it unread: the menu has nothing to offer and goes.
    await setSeen(false);
    await waitFor(() => {
      expect(findMarkUnread()).toBeNull();
    });
    // The session is seen again: the menu stays closed, the user did not ask again.
    await setSeen(true);
    expect(findMarkUnread()).toBeNull();
  });
});
