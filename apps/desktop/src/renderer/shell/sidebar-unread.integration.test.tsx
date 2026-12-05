/**
 * Tests the sidebar's unread mark as the signed-in app renders it: a row
 * whose session ended a turn the user has not seen is marked and says
 * "unread" to assistive technology, and the open row is not.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Session } from "@hercule/contract";
import {
  buildSidebarHandlers,
  buildThreadHandlers,
  CONTROLLER_URL,
  createFakeBridge,
  FIXTURE_THREAD_IDS,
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
