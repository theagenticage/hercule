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
  it("moves the row to the folded Snoozed shelf at once and sends the members' ids", async () => {
    // A Wednesday morning, so every preset is offered: the list on a Sunday differs.
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    vi.setSystemTime(new Date(2026, 11, 2, 10));
    const held = holdAnswer();
    const { calls, nav } = await start((session) => session, {
      [`POST ${SNOOZE_PATH}`]: held.handler,
    });
    expect(within(nav).queryByRole("button", { name: /^Snoozed/ })).toBeNull();

    await openRowMenu(nav, BUN_ROW);
    await pressItem("snooze");
    // The choices replace the items, under a Back row.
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

    await waitFor(() => {
      expect(within(nav).getByRole("button", { name: "Snoozed 1" })).toBeTruthy();
    });
    expect(
      within(nav).getByRole("button", { name: "Snoozed 1" }).getAttribute("aria-expanded"),
    ).toBe("false");
    // Folded: the row is gone from the list, and only the heading shows.
    expect(within(nav).queryByRole("link", { name: BUN_ROW })).toBeNull();
    await waitFor(() => {
      expect(readBodies(calls, SNOOZE_PATH)).toEqual([{ sessionIds: [BUN] }]);
    });
    held.answer({ body: { snoozedAt: new Date().toISOString() } });
  });

  it("saves the shelf's fold as a setting", async () => {
    const { calls, nav } = await start((session) => ({
      ...session,
      snoozedAt: "2026-09-10T09:00:00.000Z",
      snoozeId: "call-1",
    }));

    await userEvent.click(within(nav).getByRole("button", { name: "Snoozed 1" }));

    await waitFor(() => {
      expect(readBodies(calls, SETTINGS_PATH, "PATCH")).toEqual([
        { user: { "ui.sidebar.snoozedOpen": true } },
      ]);
    });
  });

  it("shows the unfolded shelf's row with its wake and project, and Unsnooze brings it back", async () => {
    const { calls, nav, server } = await start(
      (session) => ({ ...session, snoozedAt: "2026-09-10T09:00:00.000Z", snoozeId: "call-1" }),
      {
        [`GET ${SETTINGS_PATH}`]: () => ({
          body: { controller: {}, user: { "ui.sidebar.snoozedOpen": true } },
        }),
      },
    );
    await waitFor(() => {
      expect(
        within(nav).getByRole("button", { name: "Snoozed 1" }).getAttribute("aria-expanded"),
      ).toBe("true");
    });
    const row = within(nav).getByRole("link", { name: BUN_ROW });
    expect(row.closest(".side-item")!.textContent).toContain("Until news");

    await openRowMenu(nav, BUN_ROW);
    expect(document.querySelector(".session-menu [data-item='unsnooze']")).not.toBeNull();
    // The controller ends the snooze, so the reads after the answer find the row awake.
    server.threads = server.threads.map(unsnoozed);
    await pressItem("unsnooze");

    await waitFor(() => {
      expect(within(nav).queryByRole("button", { name: /^Snoozed/ })).toBeNull();
    });
    expect(within(nav).getByRole("link", { name: BUN_ROW })).toBeTruthy();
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

  it("offers no Snooze on a row that waits on the user", async () => {
    const { nav } = await start((session) => session);

    // The runbook thread waits on an approval, in the group "Fix flaky webhook tests" leads.
    const waitingRow = within(nav)
      .getAllByRole("link")
      .find((link) => /^Fix flaky webhook tests/.test(link.getAttribute("aria-label") ?? ""))!;
    fireEvent.contextMenu(waitingRow, { clientX: 40, clientY: 90 });

    expect(document.querySelector(".session-menu [data-item='snooze']")).toBeNull();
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

  it("shows the row snoozed while the call is out, and what the controller holds once it has answered and been read", async () => {
    const held = holdAnswer();
    const { nav, context, server } = await start((session) => session, {
      [`POST ${SNOOZE_PATH}`]: held.handler,
    });
    await openRowMenu(nav, BUN_ROW);
    await pressItem("snooze");
    await pressItem("snooze:news");
    await waitFor(() => {
      expect(within(nav).getByRole("button", { name: "Snoozed 1" })).toBeTruthy();
    });
    expect(pending(context).getSnapshot()).toHaveLength(1);

    server.threads = server.threads.map((session) =>
      session.id === BUN ? { ...session, snoozedAt: ANSWERED_AT, snoozeId: "call-1" } : session,
    );
    held.answer({ body: { snoozedAt: ANSWERED_AT } });

    await waitFor(() => {
      expect(pending(context).getSnapshot()).toHaveLength(0);
    });
    expect(within(nav).getByRole("button", { name: "Snoozed 1" })).toBeTruthy();
  });

  it("shows the row awake after the ordered read when a Request opened and resolved before any read", async () => {
    // The controller woke the session on the Request, and the Request is answered: no copy ever showed the news.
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

    // The server still holds the session as awake, with nothing to see: no snooze, no open Request.
    held.answer({ body: { snoozedAt: ANSWERED_AT } });

    await waitFor(() => {
      expect(pending(context).getSnapshot()).toHaveLength(0);
    });
    expect(within(nav).queryByRole("button", { name: /^Snoozed/ })).toBeNull();
    expect(within(nav).getByRole("link", { name: BUN_ROW })).toBeTruthy();
  });

  it("opens a row's menu when the right button is released, not while it is down, which would dismiss it", async () => {
    const { nav } = await start((session) => session, SETTINGS_OPEN);
    const row = within(nav).getByRole("link", { name: BUN_ROW });

    // Linux and macOS raise the contextmenu on the press, with the button still down.
    fireEvent.contextMenu(row, { clientX: 40, clientY: 90, button: 2, buttons: 2 });
    await settle();
    expect(document.querySelector(".session-menu")).toBeNull();

    fireEvent.pointerUp(row, { button: 2 });
    await waitFor(() => {
      expect(document.querySelector(".session-menu")).not.toBeNull();
    });
  });

  it("sends an Unsnooze after the Snooze it follows, not before", async () => {
    const held = holdAnswer();
    const { nav, calls } = await start((session) => session, {
      [`POST ${SNOOZE_PATH}`]: held.handler,
      [`POST ${UNSNOOZE_PATH}`]: () => ({ body: {} }),
      ...SETTINGS_OPEN,
    });
    await openRowMenu(nav, BUN_ROW);
    await pressItem("snooze");
    await pressItem("snooze:news");
    await waitFor(() => {
      expect(readBodies(calls, SNOOZE_PATH)).toHaveLength(1);
    });

    // The row shows as snoozed at once, so the user can undo it while the call is out.
    await openRowMenu(nav, BUN_ROW);
    await pressItem("unsnooze");
    await settle();
    expect(readBodies(calls, UNSNOOZE_PATH)).toHaveLength(0);

    held.answer({ body: { snoozedAt: ANSWERED_AT } });
    await waitFor(() => {
      expect(readBodies(calls, UNSNOOZE_PATH)).toHaveLength(1);
    });
  });

  it("sends a queued Unsnooze to the sessions of the click, not those the row has when it is sent", async () => {
    const held = holdAnswer();
    // The runbook thread shares the open Bun thread's workspace, so the thread's row has two members.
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
    // The user undoes it from the same thread while the Snooze is out: the Unsnooze waits behind it.
    await more();
    await press("unsnooze");
    await settle();

    // A member leaves the row while the thread stays open, before the queued call is sent.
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

  it("shows an unsnooze at once and ends its change after the ordered read", async () => {
    const held = holdAnswer();
    const { nav, context, server } = await start(
      (session) => ({ ...session, snoozedAt: ANSWERED_AT, snoozeId: "call-1" }),
      { ...SETTINGS_OPEN, [`POST ${UNSNOOZE_PATH}`]: held.handler },
    );
    await openRowMenu(nav, BUN_ROW);
    await pressItem("unsnooze");
    await waitFor(() => {
      expect(within(nav).queryByRole("button", { name: /^Snoozed/ })).toBeNull();
    });
    expect(pending(context).getSnapshot()).toHaveLength(1);

    server.threads = server.threads.map(unsnoozed);
    held.answer({ body: {} });

    await waitFor(() => {
      expect(pending(context).getSnapshot()).toHaveLength(0);
    });
    expect(within(nav).queryByRole("button", { name: /^Snoozed/ })).toBeNull();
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
  /** Puts `openRequests` on the Bun pin thread in the cached list, as a push would. */
  const setRequests = (context: RouterContext, openRequests: Session["openRequests"]): void => {
    context.queryClient.setQueryData(
      threadAndAgentSessionsQuery(context.controller!.client).queryKey,
      (sessions) =>
        sessions?.map((session) => (session.id === BUN ? { ...session, openRequests } : session)),
    );
  };

  it("closes the choices back to the items when a Request arrives and Mark as unread remains", async () => {
    const { nav, context } = await start((session) => ({
      ...session,
      createdAt: "2026-01-01T00:00:00.000Z",
      lastTurnEndedAt: "2026-09-01T00:00:00.000Z",
    }));
    await openRowMenu(nav, BUN_ROW);
    expect(document.querySelector(".session-menu [data-item='mark-unread']")).not.toBeNull();
    await pressItem("snooze");
    expect(document.querySelector("[data-item='snooze:news']")).not.toBeNull();

    act(() => {
      setRequests(context, [approval]);
    });

    await waitFor(() => {
      expect(document.querySelector("[data-item='snooze:news']")).toBeNull();
    });
    expect(document.querySelector(".session-menu [data-item='mark-unread']")).not.toBeNull();
    expect(document.querySelector(".session-menu [data-item='snooze']")).toBeNull();
    // The focus moved to an item that is still there.
    expect(document.querySelector(".session-menu")!.contains(document.activeElement)).toBe(true);

    act(() => {
      setRequests(context, []);
    });

    // The Request is gone: the items are back, and the choices stay closed.
    await waitFor(() => {
      expect(document.querySelector(".session-menu [data-item='snooze']")).not.toBeNull();
    });
    expect(document.querySelector("[data-item='snooze:news']")).toBeNull();
  });

  /** Puts a snooze from another window on the Bun pin thread in the cached list. */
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

  it("offers Unsnooze instead of the row menu's choices once another window snoozed the row", async () => {
    const { nav, context } = await start((session) => session, SETTINGS_OPEN);
    await openRowMenu(nav, BUN_ROW);
    await pressItem("snooze");
    expect(document.querySelector("[data-item='snooze:news']")).not.toBeNull();

    act(() => {
      snoozeElsewhere(context);
    });

    await waitFor(() => {
      expect(document.querySelector("[data-item='snooze:news']")).toBeNull();
    });
    expect(document.querySelector(".session-menu [data-item='unsnooze']")).not.toBeNull();
  });

  it("offers Unsnooze instead of the More menu's choices once another window snoozed the row", async () => {
    const { context } = await start((session) => session, SETTINGS_OPEN, [BUN], `/threads/${BUN}`);
    const end = await screen.findByRole("group", { name: "Thread actions" });
    await userEvent.click(within(end).getByRole("button", { name: "More" }));
    await userEvent.click(document.querySelector<HTMLElement>(".more-menu [data-item='snooze']")!);
    expect(document.querySelector("[data-item='snooze:news']")).not.toBeNull();

    act(() => {
      snoozeElsewhere(context);
    });

    await waitFor(() => {
      expect(document.querySelector("[data-item='snooze:news']")).toBeNull();
    });
    expect(document.querySelector(".more-menu [data-item='unsnooze']")).not.toBeNull();
  });

  it("clears the menu request when no item remains, so it does not come back", async () => {
    const { nav, context } = await start((session) => session);
    await openRowMenu(nav, BUN_ROW);
    await pressItem("snooze");

    act(() => {
      setRequests(context, [approval]);
    });
    await waitFor(() => {
      expect(document.querySelector(".session-menu")).toBeNull();
    });
    act(() => {
      setRequests(context, []);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(document.querySelector(".session-menu")).toBeNull();
  });
});

describe("the choices are worked out when pressed", () => {
  it("shows and sends tomorrow's 09:00 of the day it is after midnight, not of the day the menu opened", async () => {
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

  it("shows a time that holds: the label and the time sent agree after minutes pass", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    vi.setSystemTime(new Date(2026, 11, 2, 16, 0, 30));
    const { calls, nav } = await start((session) => session);
    await openRowMenu(nav, BUN_ROW);
    await pressItem("snooze");

    for (let minute = 0; minute < 50; minute += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
    }
    const shown = document.querySelector("[data-item='snooze:hour'] small")!.textContent;
    // Opened at 16:00, the label would read 17:00; 50 minutes on it reads 17:50.
    expect(shown).toMatch(/^17:5\d$/);
    await pressItem("snooze:hour");

    await waitFor(() => {
      expect(readBodies(calls, SNOOZE_PATH)).toHaveLength(1);
    });
    const [{ until }] = readBodies(calls, SNOOZE_PATH) as [{ until: string }];
    const sent = new Date(until);
    expect(`${String(sent.getHours())}:${String(sent.getMinutes()).padStart(2, "0")}`).toBe(shown);
  });

  it("drops a choice that stops being offered while the menu is open", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    vi.setSystemTime(new Date(2026, 11, 2, 16, 30));
    const { nav } = await start((session) => session);
    await openRowMenu(nav, BUN_ROW);
    await pressItem("snooze");
    expect(document.querySelector("[data-item='snooze:evening']")).not.toBeNull();

    // From 17:00 the evening is under an hour away.
    for (let minute = 0; minute < 45; minute += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
    }

    expect(document.querySelector("[data-item='snooze:evening']")).toBeNull();
    expect(document.querySelector("[data-item='snooze:tomorrow']")).not.toBeNull();
  });
});

describe("keyboard focus in the choices", () => {
  it("moves to the choice that took its place when the focused one drops out, and arrows still work", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    vi.setSystemTime(new Date(2026, 11, 2, 16, 30));
    const { nav } = await start((session) => session);
    await openRowMenu(nav, BUN_ROW);
    await pressItem("snooze");
    const evening = document.querySelector<HTMLElement>("[data-item='snooze:evening']")!;
    act(() => {
      evening.focus();
    });
    expect(document.activeElement).toBe(evening);

    // From 17:00 the evening is under an hour away and drops out.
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
});

describe("a snoozed busy row", () => {
  it("describes the row with its wake time", async () => {
    const { nav } = await start(
      (session) => ({
        ...session,
        status: "busy",
        snoozedAt: "2026-09-10T09:00:00.000Z",
        snoozeId: "call-1",
      }),
      SETTINGS_OPEN,
    );
    const row = await within(nav).findByRole("link", { name: BUN_ROW });
    const described = row
      .getAttribute("aria-describedby")!
      .split(" ")
      .map((id) => document.getElementById(id)?.textContent ?? "");
    expect(described.join(" ")).toContain("Until news");
  });
});

describe("a snooze that ends", () => {
  it("keeps the highlight on the toggle when the wake turns Unsnooze into Snooze", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    const until = new Date(Date.now() + 60_000).toISOString();
    await start(
      (session) => ({
        ...session,
        snoozedAt: new Date().toISOString(),
        snoozeId: "call-1",
        snoozedUntil: until,
      }),
      SETTINGS_OPEN,
      [BUN],
      `/threads/${BUN}`,
    );
    const end = await screen.findByRole("group", { name: "Thread actions" });
    await userEvent.click(within(end).getByRole("button", { name: "More" }));
    const toggle = document.querySelector<HTMLElement>(".more-menu [data-item='unsnooze']")!;
    act(() => {
      toggle.focus();
    });
    expect(toggle.classList.contains("is-active")).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(61_000);
    });

    // The same button, now Snooze, still focused and drawn active.
    const after = document.querySelector<HTMLElement>(".more-menu [data-item='snooze']")!;
    expect(after).toBe(toggle);
    expect(after.textContent).toBe("Snooze");
    expect(document.activeElement).toBe(after);
    expect(after.classList.contains("is-active")).toBe(true);
  });

  it("stops offering Unsnooze in a menu left open across the wake time", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    const until = new Date(Date.now() + 60_000).toISOString();
    const { nav } = await start(
      (session) => ({
        ...session,
        snoozedAt: new Date().toISOString(),
        snoozeId: "call-1",
        snoozedUntil: until,
      }),
      SETTINGS_OPEN,
    );
    await openRowMenu(nav, BUN_ROW);
    expect(document.querySelector(".session-menu [data-item='unsnooze']")).not.toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(61_000);
    });

    expect(document.querySelector(".session-menu [data-item='unsnooze']")).toBeNull();
    expect(document.querySelector(".session-menu [data-item='snooze']")).not.toBeNull();
  });

  it("wakes the row when its time passes, with no new read", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    const until = new Date(Date.now() + 60_000).toISOString();
    const { nav } = await start((session) => ({
      ...session,
      snoozedAt: new Date().toISOString(),
      snoozeId: "call-1",
      snoozedUntil: until,
    }));
    expect(within(nav).getByRole("button", { name: "Snoozed 1" })).toBeTruthy();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(61_000);
    });

    expect(within(nav).queryByRole("button", { name: /^Snoozed/ })).toBeNull();
    expect(within(nav).getByRole("link", { name: BUN_ROW })).toBeTruthy();
  });
});
