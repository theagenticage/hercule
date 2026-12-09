/**
 * Tests a machine's Activity page (spec 17 §Fleet, Activity): its header, the
 * days and entries, the filters, an entry that unfolds, and reading older
 * pages as the user scrolls or filters.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ListedEvent } from "@hercule/contract";
import { stubElementSize, stubIntersectionObserver } from "../../../../app/testing";
import {
  ATLAS,
  buildCameOnline,
  buildSessionSpawned,
  buildStoppedNewWork,
  buildWentOffline,
  openMachineWithEvents,
} from "./-machine-activity.testing";

beforeEach(() => {
  stubIntersectionObserver();
  // jsdom lays nothing out, so without this the list would find no room for any line.
  stubElementSize(900, 700);
  vi.stubEnv("TZ", "UTC");
  vi.useFakeTimers({ now: new Date("2026-11-02T14:00:00.000Z"), toFake: ["Date"] });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  localStorage.clear();
});

const ACTIVITY_PATH = `/fleet/${ATLAS.id}/activity`;

/** Yesterday's two entries, then today's four, with three sessions spawned in one minute among them. */
const buildSixEntries = () => [
  buildWentOffline(1, 1000),
  buildCameOnline(2, 990),
  buildStoppedNewWork(3, 300),
  buildSessionSpawned(4, 120, "01a06d02-0000-7000-8000-0000000000a1"),
  buildSessionSpawned(5, 120, "01a06d02-0000-7000-8000-0000000000a2"),
  buildSessionSpawned(6, 120, "01a06d02-0000-7000-8000-0000000000a3"),
  buildWentOffline(7, 60),
];

/**
 * Builds `count` entries of the machine coming online, one every two minutes
 * going back from two minutes ago, so no two fold into one. The oldest has the
 * id `firstId`.
 */
const buildQuietEntries = (count: number, firstId = 1): ListedEvent[] =>
  Array.from({ length: count }, (_, index) =>
    buildCameOnline(firstId + index, (count - index) * 2),
  );

/** Builds `count` sessions spawned in one minute, by the same actor, which fold into one entry. The oldest has the id 1. */
const buildSpawnBurst = (count: number): ListedEvent[] =>
  Array.from({ length: count }, (_, index) =>
    buildSessionSpawned(index + 1, 5, `01a06d02-0000-7000-8000-${String(index).padStart(12, "0")}`),
  );

const openActivity = async (events: readonly ListedEvent[]) => {
  const opened = await openMachineWithEvents(ACTIVITY_PATH, events);
  await screen.findByRole("heading", { level: 2, name: "Activity" });
  // The controller's first push on each topic reads the shell's data again. Waiting for it
  // keeps it out of the requests a test counts.
  await opened.app.live.waitForFirstPushes();
  return opened;
};

/** Returns the text of each line of the list, in order: day headings, entries and details. */
const readLines = (): readonly string[] =>
  Array.from(
    document.querySelectorAll(
      ".machine-activity-day, .machine-activity-row, .machine-activity-detail",
    ),
    (line) => line.textContent,
  );

const readEventCalls = (calls: readonly { readonly path: string; readonly search: string }[]) =>
  calls.filter((call) => call.path === "/api/v1/events");

const getScrollArea = (): HTMLElement => document.querySelector<HTMLElement>(".fleet-scroll")!;

describe("the Activity page's header", () => {
  it("shows crumbs, navigates back to machine and Fleet, and opens Add a machine", async () => {
    const { app } = await openActivity(buildSixEntries());

    const crumbs = within(screen.getByRole("navigation", { name: "Fleet" }));
    expect(crumbs.getByText("Activity").getAttribute("aria-current")).toBe("page");
    await userEvent.click(screen.getByRole("button", { name: "Add a machine" }));
    expect(await screen.findByRole("dialog")).toBeTruthy();
    await userEvent.keyboard("{Escape}");

    await userEvent.click(crumbs.getByRole("link", { name: "atlas" }));
    expect(await screen.findByRole("heading", { level: 2, name: "atlas" })).toBeTruthy();
    expect(app.router.state.location.pathname).toBe(`/fleet/${ATLAS.id}`);

    await app.router.navigate({ to: "/fleet/$runnerId/activity", params: { runnerId: ATLAS.id } });
    await screen.findByRole("heading", { level: 2, name: "Activity" });
    await userEvent.click(
      within(screen.getByRole("navigation", { name: "Fleet" })).getByRole("link", {
        name: "Fleet",
      }),
    );
    await waitFor(() => expect(app.router.state.location.pathname).toBe("/fleet"));
  });

  it("shows the same screen as the machine's page for a machine that does not exist", async () => {
    await openMachineWithEvents(`/fleet/01a06d02-0000-7000-8000-00000000dead/activity`, []);

    expect(await screen.findByText("This machine was not found.")).toBeTruthy();
  });
});

describe("the Activity page's entries and filters", () => {
  it("lists days newest first, unfolds/folds burst entries, filters by category, and moves filter with arrows", async () => {
    await openActivity(buildSixEntries());
    await waitFor(() => expect(readLines()).not.toHaveLength(0));

    expect(readLines()).toEqual([
      "Today",
      "13:00Went offlineby Hercule",
      "12:003 sessions spawnedby HerculeShow 3",
      "09:00Set to take no new workby you",
      "Yesterday",
      "21:30Back onlineby Hercule",
      "21:20Went offlineby Hercule",
    ]);

    await userEvent.click(await screen.findByRole("button", { name: "Show 3" }));
    expect(document.querySelectorAll(".machine-activity-detail")).toHaveLength(3);
    await userEvent.click(screen.getByRole("button", { name: "Hide" }));
    expect(document.querySelectorAll(".machine-activity-detail")).toHaveLength(0);

    screen.getByRole("button", { name: "All" }).focus();
    await userEvent.keyboard("{ArrowRight}");
    expect(screen.getByRole("button", { name: "Problems" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(readLines()).toEqual([
      "Today",
      "13:00Went offlineby Hercule",
      "Yesterday",
      "21:20Went offlineby Hercule",
    ]);
  });

  it("virtualizes long lists and shows empty states for empty log or no matching filter", async () => {
    await openActivity(buildQuietEntries(100));
    await waitFor(() => expect(readLines()).not.toHaveLength(0));
    expect(document.querySelectorAll(".machine-activity-row").length).toBeLessThan(40);

    await userEvent.click(screen.getByRole("button", { name: "Problems" }));
    expect(await screen.findByText("No problems on atlas.")).toBeTruthy();
  });

  it("says that nothing has happened when the log is empty", async () => {
    await openActivity([]);

    expect(await screen.findByText("Nothing has happened on atlas yet.")).toBeTruthy();
  });
});

describe("reading older pages", () => {
  it("reads older pages on scroll and keeps reading while a filter finds no match up to 5 pages, then Read older", async () => {
    const { calls } = await openActivity(buildQuietEntries(700));
    await waitFor(() => expect(readLines()).not.toHaveLength(0));
    const countCursorReads = () =>
      readEventCalls(calls).filter((call) => call.search.includes("cursor=")).length;
    expect(countCursorReads()).toBe(0);

    await userEvent.click(screen.getByRole("button", { name: "Problems" }));
    expect(await screen.findByText("No problems in the latest 600 entries.")).toBeTruthy();
    expect(countCursorReads()).toBe(5);

    await userEvent.click(screen.getByRole("button", { name: "Read older" }));
    expect(await screen.findByText("No problems on atlas.")).toBeTruthy();
    expect(countCursorReads()).toBe(6);
  });

  it("keeps reading while folded burst entries grow across pages", async () => {
    const { calls } = await openActivity(buildSpawnBurst(700));
    const countCursorReads = () =>
      readEventCalls(calls).filter((call) => call.search.includes("cursor=")).length;

    expect(await screen.findByRole("button", { name: "Show 700" })).toBeTruthy();
    expect(countCursorReads()).toBe(6);
  });

  it("finds a matching entry on a later page when filtering", async () => {
    const oldestProblem = buildWentOffline(1, 700);
    const { calls } = await openActivity([oldestProblem, ...buildQuietEntries(150, 2)]);
    await waitFor(() => expect(readLines()).not.toHaveLength(0));

    await userEvent.click(screen.getByRole("button", { name: "Problems" }));

    expect(await screen.findByText("Went offline")).toBeTruthy();
    expect(readEventCalls(calls).filter((call) => call.search.includes("cursor="))).toHaveLength(1);
  });

  it("shows a failed page on scroll with a Retry that reads it again", async () => {
    let failing = false;
    const events = buildQuietEntries(150);
    const { app } = await openMachineWithEvents(ACTIVITY_PATH, events, {
      overrides: {
        "GET /api/v1/events": (call) => {
          const query = new URLSearchParams(call.search);
          if (query.has("cursor") && failing) {
            return { status: 500, body: { error: { code: "internal", message: "Down" } } };
          }
          const before = Number(query.get("cursor") ?? Infinity);
          const older = events.filter((event) => event.id < before).toSorted((a, b) => b.id - a.id);
          const items = older.slice(0, 100);
          return {
            body: {
              items,
              ...(older.length > 100 ? { nextCursor: String(items.at(-1)!.id) } : {}),
            },
          };
        },
      },
    });
    await screen.findByRole("heading", { level: 2, name: "Activity" });
    await app.live.waitForFirstPushes();
    await waitFor(() => expect(readLines()).not.toHaveLength(0));

    failing = true;
    const scroll = getScrollArea();
    scroll.scrollTop = 100_000;
    fireEvent.scroll(scroll);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't read older activity.");

    failing = false;
    await userEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });
});
