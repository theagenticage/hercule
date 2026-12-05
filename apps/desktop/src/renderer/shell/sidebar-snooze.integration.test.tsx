/**
 * Tests the Snoozed shelf as the signed-in app renders it: snoozing from a
 * row's context menu, the shelf and its second line, Unsnooze, a row that
 * wakes when its time passes, and a row that waits, which offers no Snooze.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Session } from "@hercule/contract";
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

/** Starts the app with the Bun pin thread as `change` makes it, and `handlers` answering the snooze calls. */
const start = async (
  change: (session: Session) => Session,
  handlers: Readonly<Record<string, Handler>> = {},
) => {
  const threads = SIDEBAR_FIXTURE.threads.map((thread) =>
    thread.id === BUN ? change(thread) : thread,
  );
  const calls = stubApi({
    ...buildSidebarHandlers({ ...SIDEBAR_FIXTURE, threads }),
    ...buildThreadHandlers({
      ...THREAD_FIXTURES.finished,
      session: threads.find((thread) => thread.id === THREAD_FIXTURES.finished.session.id)!,
    }),
    [`POST ${SNOOZE_PATH}`]: () => ({ body: { snoozedAt: new Date().toISOString() } }),
    [`POST ${UNSNOOZE_PATH}`]: () => ({ body: {} }),
    ...handlers,
  });
  await renderApp(createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" }));
  const nav = await screen.findByRole("navigation", { name: "Threads" });
  return { calls, nav };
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

describe("snoozing from a row's context menu", () => {
  it("moves the row to the folded Snoozed shelf at once and sends the members' ids", async () => {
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
      ...(document.querySelector("[data-item='snooze:evening']") === null ? [] : ["This evening"]),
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
    }));

    await userEvent.click(within(nav).getByRole("button", { name: "Snoozed 1" }));

    await waitFor(() => {
      expect(readBodies(calls, SETTINGS_PATH, "PATCH")).toEqual([
        { user: { "ui.sidebar.snoozedOpen": true } },
      ]);
    });
  });

  it("shows the unfolded shelf's row with its wake and project, and Unsnooze brings it back", async () => {
    const { calls, nav } = await start(
      (session) => ({ ...session, snoozedAt: "2026-09-10T09:00:00.000Z" }),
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
    await pressItem("unsnooze");

    await waitFor(() => {
      expect(within(nav).queryByRole("button", { name: /^Snoozed/ })).toBeNull();
    });
    expect(within(nav).getByRole("link", { name: BUN_ROW })).toBeTruthy();
    expect(readBodies(calls, UNSNOOZE_PATH)).toEqual([{ sessionIds: [BUN] }]);
  });

  it("puts the row back and says why when the controller refuses", async () => {
    const { nav } = await start((session) => session, {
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

describe("a snooze that ends", () => {
  it("wakes the row when its time passes, with no new read", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    const until = new Date(Date.now() + 60_000).toISOString();
    const { nav } = await start((session) => ({
      ...session,
      snoozedAt: new Date().toISOString(),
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
