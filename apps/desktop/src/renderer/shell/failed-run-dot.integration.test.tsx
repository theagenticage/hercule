/**
 * Tests the sidebar's failed-run dot as the signed-in app renders it: the dot
 * on the Overview row in the Hercule face and on the rail's Work tile in the
 * Threads face, that the Overview row opens what failed while the tile only
 * changes the face, and that the dot follows the controller's answer after a
 * push and after a reconnect.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { buildBoard, buildCard } from "@hercule/client-core/work/testing";
import {
  buildSidebarHandlers,
  CONTROLLER_URL,
  createFakeBridge,
  FIXTURE_THREAD_IDS,
  renderApp,
  SIDEBAR_FIXTURE,
  stubApi,
  stubElementSize,
  stubIntersectionObserver,
} from "../app/testing";

const FAILED_CARD_ID = "01a06d02-7e00-7000-8000-000000000002";
const QUIET_CARD_ID = "01a06d02-7e00-7000-8000-000000000003";

const BOARD = buildBoard(
  buildCard(QUIET_CARD_ID, { title: "Order history hides cancelled items" }),
  buildCard(FAILED_CARD_ID, {
    title: "Cache delivery slot lookups",
    stage: "in-review",
    failure: {
      runId: "01a06d02-7e00-7000-8000-000000000902",
      workflowName: "Review PR",
      cause: "the branch changed mid-run",
    },
  }),
);

beforeEach(() => {
  stubElementSize(272, 800);
  stubIntersectionObserver();
});

afterEach(() => {
  localStorage.clear();
});

/**
 * Starts the app signed in at `path`. `hasFailedRun` is a function so a test
 * can change what the controller answers to the sidebar's read.
 */
const startApp = async (hasFailedRun: () => boolean, path = "/") => {
  const calls = stubApi({
    ...buildSidebarHandlers(SIDEBAR_FIXTURE),
    "GET /api/v1/tasks/attention": () => ({ body: { anyFailure: hasFailedRun() } }),
    "GET /api/v1/tasks/board": { body: BOARD },
  });
  const app = await renderApp(
    createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" }),
    { path },
  );
  await screen.findByRole("navigation", { name: "Rail" });
  return { calls, ...app };
};

const getTile = (name: string): HTMLElement =>
  within(screen.getByRole("navigation", { name: "Rail" })).getByRole("button", { name });

/** Returns the Overview row, once the Hercule face is showing. */
const getOverviewRow = (): HTMLElement =>
  within(screen.getByRole("navigation", { name: "Work" })).getByRole("link", {
    name: /^Overview/,
  });

/** The name of the Work tile while it carries the dot. */
const WORK_WITH_DOT = "Work, a run failed";

describe("the failed-run dot", () => {
  it("shows no dot when no run has failed and opens Overview unfiltered", async () => {
    const { router } = await startApp(() => false, `/threads/${FIXTURE_THREAD_IDS.flaky}`);
    expect(getTile("Work").getAttribute("aria-label")).toBe("Work");

    await userEvent.click(getTile("Work"));
    expect(getOverviewRow().getAttribute("aria-label")).toBeNull();

    await userEvent.click(getOverviewRow());
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/work");
    });
    expect(
      await screen.findByRole("button", { name: /^Order history hides cancelled items/ }),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Remove filter Failed" })).toBeNull();
  });

  it("shows the dot on the Work tile on Threads, switches face on the tile, and opens Work filtered to Failed from Overview", async () => {
    const { router } = await startApp(() => true, `/threads/${FIXTURE_THREAD_IDS.flaky}`);
    expect(await screen.findByRole("button", { name: WORK_WITH_DOT })).toBeTruthy();

    // The Work tile switches face without navigating, and the dot moves to Overview.
    await userEvent.click(getTile(WORK_WITH_DOT));
    expect(router.state.location.pathname).toBe(`/threads/${FIXTURE_THREAD_IDS.flaky}`);
    expect(getTile("Work").getAttribute("aria-pressed")).toBe("true");
    expect(getOverviewRow().getAttribute("aria-label")).toBe("Overview, a run failed");

    await userEvent.click(getOverviewRow());
    expect(await screen.findByRole("button", { name: "Remove filter Failed" })).toBeTruthy();
    expect(router.state.location.pathname).toBe("/work");
    expect(getOverviewRow().getAttribute("aria-current")).toBe("page");
  });

  it("opens Work filtered to Failed from Overview even when Office was last used, and clears the search param", async () => {
    localStorage.setItem(`overview-view:${CONTROLLER_URL}`, "office");
    const { router } = await startApp(() => true, `/threads/${FIXTURE_THREAD_IDS.flaky}`);
    await userEvent.click(getTile(WORK_WITH_DOT));

    await userEvent.click(getOverviewRow());

    expect(
      await screen.findByRole("button", { name: /^Cache delivery slot lookups/ }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove filter Failed" })).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: /^Order history hides cancelled items/ }),
    ).toBeNull();
    expect(router.state.location.pathname).toBe("/work");
    await waitFor(() => {
      expect(router.state.location.search).toEqual({});
    });
  });

  it("follows task invalidation pushes and catches up after reconnect", async () => {
    let hasFailedRun = false;
    const { live } = await startApp(() => hasFailedRun, `/threads/${FIXTURE_THREAD_IDS.flaky}`);
    await live.waitForFirstPushes();
    expect(getTile("Work")).toBeTruthy();

    hasFailedRun = true;
    live.pushInvalidation("task", [FAILED_CARD_ID]);
    expect(await screen.findByRole("button", { name: WORK_WITH_DOT })).toBeTruthy();

    hasFailedRun = false;
    live.pushInvalidation("task", [FAILED_CARD_ID]);
    expect(await screen.findByRole("button", { name: "Work" })).toBeTruthy();

    hasFailedRun = true;
    live.drop();
    expect(await screen.findByRole("button", { name: WORK_WITH_DOT })).toBeTruthy();
  });
});
