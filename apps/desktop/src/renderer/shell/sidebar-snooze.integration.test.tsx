/**
 * Tests the Snoozed shelf as the signed-in app renders it: snoozing from a
 * row's context menu, the shelf and its second line, Unsnooze, a row that
 * wakes when its time passes, and a row that waits, which offers no Snooze.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Session } from "@hercule/contract";
import { threadAndAgentSessionsQuery } from "../app/queries";
import type { RouterContext } from "../app/context";
import {
  buildErrorBody,
  buildSidebarHandlers,
  buildThreadHandlers,
  CONTROLLER_URL,
  createFakeBridge,
  FIXTURE_THREAD_IDS,
  type Call,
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

afterEach(() => {
  vi.useRealTimers();
});

const SETTINGS_PATH = "/api/v1/settings";
const SNOOZE_PATH = "/api/v1/sessions/snooze";
const UNSNOOZE_PATH = "/api/v1/sessions/unsnooze";
const BUN = FIXTURE_THREAD_IDS.bunPin;

/** Starts the app with the threads `changed` (the Bun pin thread) as `change` makes them, and `handlers` answering the snooze calls. */
const start = async (
  change: (session: Session) => Session,
  handlers: Readonly<Record<string, Handler>> = {},
  changed: readonly string[] = [BUN],
  path?: string,
) => {
  // What the controller holds: a test changes it to say what the reads after a write find.
  const server = {
    threads: SIDEBAR_FIXTURE.threads.map((thread) =>
      changed.includes(thread.id) ? change(thread) : thread,
    ),
  };
  const { threads } = server;
  const listed = async (call: Parameters<Extract<Handler, (...args: never[]) => unknown>>[0]) => {
    const answer = buildSidebarHandlers({ ...SIDEBAR_FIXTURE, threads: server.threads })[
      "GET /api/v1/sessions"
    ]!;
    return typeof answer === "function" ? answer(call) : answer;
  };
  const calls = stubApi({
    ...buildSidebarHandlers({ ...SIDEBAR_FIXTURE, threads }),
    "GET /api/v1/sessions": listed,
    ...buildThreadHandlers({
      ...THREAD_FIXTURES.finished,
      session: threads.find((thread) => thread.id === THREAD_FIXTURES.finished.session.id)!,
    }),
    [`POST ${SNOOZE_PATH}`]: () => ({ body: { snoozedAt: new Date().toISOString() } }),
    [`POST ${UNSNOOZE_PATH}`]: () => ({ body: {} }),
    ...handlers,
  });
  const { context } = await renderApp(
    createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" }),
    path === undefined ? {} : { path },
  );
  const nav = await screen.findByRole("navigation", { name: "Threads" });
  return { calls, nav, context, server };
};

/** Returns the bodies of the calls to `path`. */
const readBodies = (calls: readonly Call[], path: string, method = "POST"): unknown[] =>
  calls.filter((call) => call.path === path && call.method === method).map((call) => call.body);

/** Opens the context menu of the row named like `name`, and waits for it. */
const openRowMenu = async (nav: HTMLElement, name: RegExp): Promise<void> => {
  fireEvent.contextMenu(within(nav).getByRole("link", { name }), { clientX: 40, clientY: 90 });
  await waitFor(() => {
    expect(document.querySelector(".session-menu")).not.toBeNull();
  });
};

/** Presses the menu item `item` of the open row menu. */
const pressItem = async (item: string): Promise<void> => {
  const button = document.querySelector<HTMLElement>(`.session-menu [data-item='${item}']`);
  expect(button).not.toBeNull();
  await userEvent.click(button!);
};

const BUN_ROW = /^Bump the Bun pin/;

/** Returns `session` with no snooze, as the controller holds it once the snooze ended. */
const unsnoozed = ({ snoozedAt, snoozedUntil, snoozeId, ...session }: Session): Session => {
  void snoozedAt;
  void snoozedUntil;
  void snoozeId;
  return session;
};

describe("snoozing from a row's context menu", () => {
  it("moves the row to the folded Snoozed shelf, saves shelf toggle, and omits Snooze on waiting rows", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    vi.setSystemTime(new Date(2026, 11, 2, 10));
    const held = holdAnswer();
    const { calls, nav, server } = await start((session) => session, {
      [`POST ${SNOOZE_PATH}`]: held.handler,
    });
    expect(within(nav).queryByRole("button", { name: /^Snoozed/ })).toBeNull();

    // Waiting row offers no Snooze.
    const waitingRow = within(nav)
      .getAllByRole("link")
      .find((link) => /^Fix flaky webhook tests/.test(link.getAttribute("aria-label") ?? ""))!;
    fireEvent.contextMenu(waitingRow, { clientX: 40, clientY: 90 });
    expect(document.querySelector(".session-menu [data-item='snooze']")).toBeNull();

    await openRowMenu(nav, BUN_ROW);
    await pressItem("snooze");
    expect(
      [...document.querySelectorAll(".session-menu [role='menuitem']")].map(
        (item) => item.querySelector(".snooze-name")?.textContent ?? item.textContent,
      ),
    ).toEqual([
      "Snooze",
      "Until there's news",
      "In 1 hour",
      "In 3 hours",
      "This evening",
      "Tomorrow",
      "Next week",
    ]);
    await pressItem("snooze:news");

    const shelfBtn = await within(nav).findByRole("button", { name: "Snoozed 1" });
    expect(shelfBtn.getAttribute("aria-expanded")).toBe("false");
    expect(within(nav).queryByRole("link", { name: BUN_ROW })).toBeNull();
    await waitFor(() => {
      expect(readBodies(calls, SNOOZE_PATH)).toEqual([{ sessionIds: [BUN] }]);
    });

    server.threads = server.threads.map((s) =>
      s.id === BUN ? { ...s, snoozedAt: ANSWERED_AT, snoozeId: "call-1" } : s,
    );
    held.answer({ body: { snoozedAt: ANSWERED_AT } });

    await userEvent.click(shelfBtn);
    await waitFor(() => {
      expect(readBodies(calls, SETTINGS_PATH, "PATCH")).toEqual([
        { user: { "ui.sidebar.snoozedOpen": true } },
      ]);
    });
  });

  it("shows wake time and aria-describedby on an unfolded snoozed busy row, and Unsnooze brings it back", async () => {
    const held = holdAnswer();
    const { calls, nav, context, server } = await start(
      (session) => ({
        ...session,
        status: "busy",
        snoozedAt: ANSWERED_AT,
        snoozeId: "call-1",
      }),
      { ...SETTINGS_OPEN, [`POST ${UNSNOOZE_PATH}`]: held.handler },
    );
    const row = await within(nav).findByRole("link", { name: BUN_ROW });
    expect(row.closest(".side-item")!.textContent).toContain("Until news");
    const described = row
      .getAttribute("aria-describedby")!
      .split(" ")
      .map((id) => document.getElementById(id)?.textContent ?? "");
    expect(described.join(" ")).toContain("Until news");

    await openRowMenu(nav, BUN_ROW);
    expect(document.querySelector(".session-menu [data-item='unsnooze']")).not.toBeNull();
    await pressItem("unsnooze");

    await waitFor(() => {
      expect(within(nav).queryByRole("button", { name: /^Snoozed/ })).toBeNull();
    });
    expect(context.controller!.pendingSessionChanges.getSnapshot()).toHaveLength(1);

    server.threads = server.threads.map(unsnoozed);
    held.answer({ body: {} });
    await waitFor(() => {
      expect(context.controller!.pendingSessionChanges.getSnapshot()).toHaveLength(0);
    });
    expect(readBodies(calls, UNSNOOZE_PATH)).toEqual([{ sessionIds: [BUN] }]);
  });

  it("puts the row back and says why when the controller refuses", async () => {
    const { nav, context } = await start((session) => session, {
      [`POST ${SNOOZE_PATH}`]: () => ({
        status: 409,
        body: buildErrorBody("invalid_state", "The thread has an open Request."),
      }),
    });

    await openRowMenu(nav, BUN_ROW);
    await pressItem("snooze");
    await pressItem("snooze:news");

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't snooze: The thread has an open Request.");
    await waitFor(() => {
      expect(within(nav).getByRole("link", { name: BUN_ROW })).toBeTruthy();
    });
    expect(within(nav).queryByRole("button", { name: /^Snoozed/ })).toBeNull();
    expect(context.controller!.pendingSessionChanges.getSnapshot()).toHaveLength(0);
  });
});

/** The snooze's answer time, which an acknowledging copy holds. */
const ANSWERED_AT = "2026-12-05T10:00:00.000Z";

describe("a pending snooze", () => {
  const pending = (context: RouterContext) => context.controller!.pendingSessionChanges;
  const settle = (): Promise<void> =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

  it("retires pending change on ordered read, waking row if controller already woke it", async () => {
    const held = holdAnswer();
    const { nav, context } = await start((session) => session, {
      [`POST ${SNOOZE_PATH}`]: held.handler,
    });
    await openRowMenu(nav, BUN_ROW);
    await pressItem("snooze");
    await pressItem("snooze:news");
    await waitFor(() => {
      expect(within(nav).getByRole("button", { name: "Snoozed 1" })).toBeTruthy();
    });
    expect(pending(context).getSnapshot()).toHaveLength(1);

    // Server holds the session awake (e.g. a Request opened and resolved).
    held.answer({ body: { snoozedAt: ANSWERED_AT } });
    await waitFor(() => {
      expect(pending(context).getSnapshot()).toHaveLength(0);
    });
    expect(within(nav).queryByRole("button", { name: /^Snoozed/ })).toBeNull();
    expect(within(nav).getByRole("link", { name: BUN_ROW })).toBeTruthy();
  });

  it("queues Unsnooze behind an in-flight Snooze and uses the click's sessionIds even if a member leaves", async () => {
    const held = holdAnswer();
    const bunWorkspace = SIDEBAR_FIXTURE.threads.find((thread) => thread.id === BUN)!.workspaceId;
    const { calls, context } = await start(
      (session) => ({ ...session, status: "idle", openRequests: [], workspaceId: bunWorkspace }),
      { [`POST ${SNOOZE_PATH}`]: held.handler, ...SETTINGS_OPEN },
      [BUN, FIXTURE_THREAD_IDS.runbook],
      `/threads/${BUN}`,
    );
    const end = await screen.findByRole("group", { name: "Thread actions" });
    const more = () => userEvent.click(within(end).getByRole("button", { name: "More" }));
    const press = (item: string) =>
      userEvent.click(document.querySelector<HTMLElement>(`.more-menu [data-item='${item}']`)!);
    await more();
    await press("snooze");
    await press("snooze:news");
    await waitFor(() => {
      expect(readBodies(calls, SNOOZE_PATH)).toHaveLength(1);
    });
    await more();
    await press("unsnooze");
    await settle();
    expect(readBodies(calls, UNSNOOZE_PATH)).toHaveLength(0);

    act(() => {
      context.queryClient.setQueryData(
        threadAndAgentSessionsQuery(context.controller!.client).queryKey,
        (sessions) => sessions?.filter((session) => session.id !== FIXTURE_THREAD_IDS.runbook),
      );
    });
    held.answer({ body: { snoozedAt: ANSWERED_AT } });
    await waitFor(() => {
      expect(readBodies(calls, UNSNOOZE_PATH)).toHaveLength(1);
    });
    const [sent] = readBodies(calls, UNSNOOZE_PATH) as { sessionIds: string[] }[];
    expect(sent!.sessionIds.toSorted()).toEqual([BUN, FIXTURE_THREAD_IDS.runbook].toSorted());
  });
});

const SETTINGS_OPEN = {
  [`GET ${SETTINGS_PATH}`]: () => ({
    body: { controller: {}, user: { "ui.sidebar.snoozedOpen": true } },
  }),
};

describe("the choices follow the row", () => {
  const approval = SIDEBAR_FIXTURE.threads.find(
    (thread) => thread.id === FIXTURE_THREAD_IDS.runbook,
  )!.openRequests[0]!;
  const setRequests = (context: RouterContext, openRequests: Session["openRequests"]): void => {
    context.queryClient.setQueryData(
      threadAndAgentSessionsQuery(context.controller!.client).queryKey,
      (sessions) =>
        sessions?.map((session) => (session.id === BUN ? { ...session, openRequests } : session)),
    );
  };
  const snoozeElsewhere = (context: RouterContext): void => {
    context.queryClient.setQueryData(
      threadAndAgentSessionsQuery(context.controller!.client).queryKey,
      (sessions) =>
        sessions?.map((session) =>
          session.id === BUN
            ? { ...session, snoozedAt: ANSWERED_AT, snoozeId: "other-window" }
            : session,
        ),
    );
  };

  it("closes choices back to remaining items on Request arrival, and switches to Unsnooze if snoozed elsewhere", async () => {
    const { nav, context } = await start(
      (session) => ({
        ...session,
        createdAt: "2026-01-01T00:00:00.000Z",
        lastTurnEndedAt: "2026-09-01T00:00:00.000Z",
      }),
      SETTINGS_OPEN,
    );
    await openRowMenu(nav, BUN_ROW);
    await pressItem("snooze");
    expect(document.querySelector("[data-item='snooze:news']")).not.toBeNull();

    // Request arrives: closes choices back to Mark as unread, keeping focus inside menu.
    act(() => {
      setRequests(context, [approval]);
    });
    await waitFor(() => {
      expect(document.querySelector("[data-item='snooze:news']")).toBeNull();
    });
    expect(document.querySelector(".session-menu [data-item='mark-unread']")).not.toBeNull();
    expect(document.querySelector(".session-menu")!.contains(document.activeElement)).toBe(true);

    // Request clears: Snooze returns, choices stay closed.
    act(() => {
      setRequests(context, []);
    });
    await waitFor(() => {
      expect(document.querySelector(".session-menu [data-item='snooze']")).not.toBeNull();
    });
    expect(document.querySelector("[data-item='snooze:news']")).toBeNull();

    // Another window snoozes the row while choices are open -> switches to Unsnooze.
    await pressItem("snooze");
    act(() => {
      snoozeElsewhere(context);
    });
    await waitFor(() => {
      expect(document.querySelector("[data-item='snooze:news']")).toBeNull();
    });
    expect(document.querySelector(".session-menu [data-item='unsnooze']")).not.toBeNull();
  });

  it("ends the menu when the row is marked done elsewhere, and does not bring it back on reopen", async () => {
    const { nav, context } = await start((session) => session);
    await openRowMenu(nav, BUN_ROW);
    await pressItem("snooze");

    const { queryKey } = threadAndAgentSessionsQuery(context.controller!.client);
    const live = context.queryClient.getQueryData(queryKey);
    act(() => {
      context.queryClient.setQueryData(queryKey, (sessions) =>
        sessions?.map((session) =>
          session.id === BUN ? { ...session, done: { at: ANSWERED_AT, by: "user" } } : session,
        ),
      );
    });
    await waitFor(() => {
      expect(document.querySelector(".session-menu")).toBeNull();
    });
    act(() => {
      context.queryClient.setQueryData(queryKey, live);
    });
    expect(await within(nav).findByRole("link", { name: BUN_ROW })).toBeTruthy();
    expect(document.querySelector(".session-menu")).toBeNull();
  });
});

describe("time-sensitive choices and wake timer", () => {
  it("recomputes tomorrow across midnight and keeps label and sent until in sync as minutes pass", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    vi.setSystemTime(new Date(2026, 11, 2, 23, 59, 30));
    const { calls, nav } = await start((session) => session);
    await openRowMenu(nav, BUN_ROW);
    await pressItem("snooze");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    await pressItem("snooze:tomorrow");
    await waitFor(() => {
      expect(readBodies(calls, SNOOZE_PATH)).toEqual([
        { sessionIds: [BUN], until: new Date(2026, 11, 4, 9).toISOString() },
      ]);
    });
  });

  it("drops expired choices while open and moves keyboard focus to the replacement choice", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    vi.setSystemTime(new Date(2026, 11, 2, 16, 30));
    const { nav } = await start((session) => session);
    await openRowMenu(nav, BUN_ROW);
    await pressItem("snooze");
    const evening = document.querySelector<HTMLElement>("[data-item='snooze:evening']")!;
    act(() => {
      evening.focus();
    });

    // Past 17:00, "This evening" drops out; focus moves to "Tomorrow" and ArrowDown reaches "Next week".
    for (let minute = 0; minute < 45; minute += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
    }
    expect(document.querySelector("[data-item='snooze:evening']")).toBeNull();
    expect(document.activeElement?.getAttribute("data-item")).toBe("snooze:tomorrow");
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement?.getAttribute("data-item")).toBe("snooze:nextWeek");
  });

  it("wakes a snoozed row when its time passes and turns open Unsnooze into Snooze while keeping focus", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    const until = new Date(Date.now() + 60_000).toISOString();
    const { nav } = await start(
      (session) => ({
        ...session,
        snoozedAt: new Date().toISOString(),
        snoozeId: "call-1",
        snoozedUntil: until,
      }),
      {},
      [BUN],
      `/threads/${BUN}`,
    );
    expect(within(nav).getByRole("button", { name: "Snoozed 1" })).toBeTruthy();

    const end = await screen.findByRole("group", { name: "Thread actions" });
    await userEvent.click(within(end).getByRole("button", { name: "More" }));
    const toggle = document.querySelector<HTMLElement>(".more-menu [data-item='unsnooze']")!;
    act(() => {
      toggle.focus();
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(61_000);
    });

    expect(within(nav).queryByRole("button", { name: /^Snoozed/ })).toBeNull();
    expect(within(nav).getByRole("link", { name: BUN_ROW })).toBeTruthy();
    const after = document.querySelector<HTMLElement>(".more-menu [data-item='snooze']")!;
    expect(after).toBe(toggle);
    expect(document.activeElement).toBe(after);
  });
});
