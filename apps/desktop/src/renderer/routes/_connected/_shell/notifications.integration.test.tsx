/**
 * Tests the Notifications screen: what needs the user first, page by page,
 * the rest split at the "last checked" marker, which each visit reads fresh
 * and then moves, answering a decision once, an approval sent to its thread,
 * where a row leads, a long body's "Show all" at any width, the empty and the
 * failed screen, that nothing is read while the screen is closed, and the
 * count beside the sidebar's row, which a hidden window does not read.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Notification } from "@hercule/contract";
import {
  buildErrorBody,
  buildSidebarHandlers,
  CONTROLLER_URL,
  createFakeBridge,
  renderApp,
  SIDEBAR_FIXTURE,
  stubApi,
  stubResizeObserver,
  type Handler,
} from "../../../app/testing";

let resize: (target?: Element) => void = () => {};
beforeEach(() => {
  resize = stubResizeObserver();
});
afterEach(() => {
  localStorage.clear();
  Reflect.deleteProperty(document, "visibilityState");
});

/** Hides or shows the window, as Electron does when it is hidden, minimized or shown again. */
const setWindowVisible = (visible: boolean): void => {
  act(() => {
    Object.defineProperty(document, "visibilityState", {
      value: visible ? "visible" : "hidden",
      configurable: true,
    });
    document.dispatchEvent(new Event("visibilitychange"));
  });
};

const SESSION_ID = SIDEBAR_FIXTURE.threads[0]!.id;
const RUN_ID = "01a06d02-9000-7000-8000-000000000001";
const WORKFLOW_ID = "01a06d02-9000-7000-8000-000000000002";

/** The marker of the user's previous visit. */
const LAST_CHECKED = "2026-10-11T08:00:00.000Z";

const buildNotification = (
  over: Partial<Notification> & Pick<Notification, "id" | "title" | "createdAt">,
): Notification => ({
  kind: "triage.fyi",
  producer: { type: "core" },
  subject: [],
  actions: [],
  status: "resolved",
  ...over,
});

const BREAKER = buildNotification({
  id: "01a06d02-9100-7000-8000-000000000001",
  kind: "core.breaker-tripped",
  title: "Trigger push of Bugfix paused",
  body: "The trigger matched more events than its spawn bound allows.",
  subject: [{ kind: "trigger", workflowId: WORKFLOW_ID, triggerId: "push" }],
  actions: [
    {
      id: "resume",
      label: "Resume",
      primary: true,
      operation: { op: "trigger.resume", input: {} },
      describeLine: [
        { kind: "text", text: "Resume the trigger " },
        { kind: "marked", text: "push" },
      ],
    },
    { id: "dismiss", label: "Dismiss", operation: null, describeLine: [] },
  ],
  status: "open",
  createdAt: "2026-10-11T09:30:00.000Z",
});
const APPROVAL = buildNotification({
  id: "01a06d02-9100-7000-8000-000000000002",
  kind: "core.approval",
  title: "Run `pnpm test`?",
  subject: [
    { kind: "session", id: SESSION_ID },
    { kind: "request", sessionId: SESSION_ID, requestId: "req-1" },
  ],
  actions: [{ id: "allow", label: "Allow", operation: null, describeLine: [] }],
  status: "open",
  createdAt: "2026-10-11T09:20:00.000Z",
});
const RUN_FAILED = buildNotification({
  id: "01a06d02-9100-7000-8000-000000000003",
  kind: "core.run-failed",
  title: "Run of Nightly failed",
  subject: [
    { kind: "run", id: RUN_ID },
    { kind: "workflow", id: WORKFLOW_ID },
  ],
  createdAt: "2026-10-11T09:00:00.000Z",
});
const OLD_REPORT = buildNotification({
  id: "01a06d02-9100-7000-8000-000000000004",
  title: "Three new issues triaged",
  createdAt: "2026-10-10T12:00:00.000Z",
});

/**
 * Opens the app at `path` with `open` as the open decisions and `listed` as
 * every notification, newest first, each list one page unless `openPages`
 * gives the open decisions' pages by cursor. Returns the calls the app made,
 * and a way to play another app: `moveMarker` moves the stored marker
 * without this window knowing, and `holdSettings` holds the next reads of the
 * settings until the function it returns is called. `holdWrite` does the same
 * for the next writes of the settings, which then fail when `fails`. The
 * count of new notifications fails when `countFailing`.
 */
const openApp = async ({
  path,
  open,
  listed,
  openPages,
  failing = false,
  countFailing = false,
}: {
  readonly path: string;
  readonly open: readonly Notification[];
  readonly listed: readonly Notification[];
  readonly openPages?: Readonly<Record<string, { items: Notification[]; nextCursor?: string }>>;
  readonly failing?: boolean;
  readonly countFailing?: boolean;
}) => {
  let settings = { controller: {}, user: { "lastChecked.notifications": LAST_CHECKED } };
  let held: Promise<void> | null = null;
  let heldWrite: { readonly until: Promise<void>; readonly fails: boolean } | null = null;
  const handlers: Readonly<Record<string, Handler>> = {
    ...buildSidebarHandlers(SIDEBAR_FIXTURE),
    "GET /api/v1/settings": async () => {
      if (held !== null) await held;
      return { body: settings };
    },
    "PATCH /api/v1/settings": async (call) => {
      if (heldWrite !== null) {
        const { until, fails } = heldWrite;
        await until;
        if (fails) return { status: 500, body: buildErrorBody("internal", "The disk is full.") };
      }
      const user = (call.body as { user: Record<string, string> }).user;
      settings = { ...settings, user: { ...settings.user, ...user } };
      return { body: settings };
    },
    "GET /api/v1/notifications": (call) => {
      if (failing) {
        return { status: 500, body: buildErrorBody("internal", "The database is locked.") };
      }
      const search = new URLSearchParams(call.search);
      if (search.get("status") !== "open") return { body: { items: listed } };
      const page = openPages?.[search.get("cursor") ?? "first"];
      return { body: page ?? { items: open } };
    },
    "GET /api/v1/notifications/count": (call) => {
      if (countFailing) {
        return { status: 500, body: buildErrorBody("internal", "The database is locked.") };
      }
      const since = new URLSearchParams(call.search).get("since");
      const count = listed.filter((item) => since === null || item.createdAt >= since).length;
      return { body: { count } };
    },
    [`POST /api/v1/notifications/${BREAKER.id}/act`]: {
      body: { ...BREAKER, status: "resolved", actions: [] },
    },
  };
  const calls = stubApi(handlers);
  const { live } = await renderApp(
    createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" }),
    { path, retryFailedReads: !failing },
  );
  return {
    calls,
    live,
    moveMarker: (marker: string) => {
      settings = { ...settings, user: { ...settings.user, "lastChecked.notifications": marker } };
    },
    holdWrite: (fails: boolean) => {
      let release = () => {};
      const until = new Promise<void>((resolve) => {
        release = () => {
          heldWrite = null;
          resolve();
        };
      });
      heldWrite = { until, fails };
      return release;
    },
    holdSettings: () => {
      let release = () => {};
      held = new Promise((resolve) => {
        release = () => {
          held = null;
          resolve();
        };
      });
      return release;
    },
  };
};

describe("the Notifications screen", () => {
  it("shows what needs the user first, then new and earlier, and moves the marker", async () => {
    const { calls } = await openApp({
      path: "/notifications",
      open: [BREAKER, APPROVAL],
      listed: [BREAKER, APPROVAL, RUN_FAILED, OLD_REPORT],
    });

    const needsYou = await screen.findByRole("region", { name: "Needs you" });
    expect(
      within(needsYou)
        .getAllByRole("heading", { level: 3 })
        .map((h) => h.textContent),
    ).toEqual(["Trigger push of Bugfix paused", "Run `pnpm test`?"]);
    // An open decision shows once, under Needs you.
    const fresh = screen.getByRole("region", { name: "New" });
    expect(
      within(fresh)
        .getAllByRole("heading", { level: 3 })
        .map((h) => h.textContent),
    ).toEqual(["Run of Nightly failed"]);
    const earlier = screen.getByRole("region", { name: "Earlier" });
    expect(within(earlier).getByText("Three new issues triaged")).toBeTruthy();

    // A failed run leads to the run, not to its workflow.
    expect(within(fresh).getByRole("link", { name: "Open run" }).getAttribute("href")).toBe(
      `/runs/${RUN_ID}`,
    );

    // The visit writes a new marker once, and keeps counting from the old one.
    await waitFor(() => expect(calls.filter((call) => call.method === "PATCH")).toHaveLength(1));
    expect(screen.getByRole("region", { name: "New" })).toBeTruthy();
  });

  it("takes one answer of a decision, and sends an approval to its thread", async () => {
    const { calls } = await openApp({
      path: "/notifications",
      open: [BREAKER, APPROVAL],
      listed: [BREAKER, APPROVAL],
    });
    const needsYou = await screen.findByRole("region", { name: "Needs you" });

    // The approval offers no answers of its own: the thread's dock answers it.
    const approvalRow = within(needsYou).getByText("Run `pnpm test`?").closest("li")!;
    expect(within(approvalRow).queryByRole("button", { name: "Allow" })).toBeNull();
    expect(
      within(approvalRow).getByRole("link", { name: "Answer in the thread" }).getAttribute("href"),
    ).toBe(`/threads/${SESSION_ID}`);

    const breakerRow = within(needsYou).getByText("Trigger push of Bugfix paused").closest("li")!;
    // What the primary answer does shows before any answer is pointed at.
    expect(within(breakerRow).getByText("push").tagName).toBe("B");
    await userEvent.click(within(breakerRow).getByRole("button", { name: "Resume" }));

    await waitFor(() =>
      expect(
        calls.filter((call) => call.path === `/api/v1/notifications/${BREAKER.id}/act`),
      ).toHaveLength(1),
    );
    const act = calls.find((call) => call.path.endsWith("/act"))!;
    expect(act.body).toEqual({ actionId: "resume" });
    // Locked until the read again replaces the open decision.
    expect(
      within(breakerRow)
        .getAllByRole("button")
        .every((button) => (button as HTMLButtonElement).disabled),
    ).toBe(true);
  });

  it("says when there is nothing, and when the notifications cannot be read", async () => {
    await openApp({ path: "/notifications", open: [], listed: [] });
    expect(await screen.findByText("Nothing needs you.")).toBeTruthy();
  });

  it("shows the failure with Retry", async () => {
    await openApp({ path: "/notifications", open: [], listed: [], failing: true });
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText("The notifications could not be read.")).toBeTruthy();
    expect(within(alert).getByText("The database is locked.")).toBeTruthy();
    expect(within(alert).getByRole("button", { name: "Retry" })).toBeTruthy();
  });

  it("reads no notification while the screen is closed, and opens from the sidebar", async () => {
    const { calls } = await openApp({ path: "/inbox", open: [], listed: [OLD_REPORT] });
    const row = await screen.findByRole("link", { name: "Notifications" });
    expect(calls.some((call) => call.path === "/api/v1/notifications")).toBe(false);

    await userEvent.click(row);
    expect(await screen.findByText("Three new issues triaged")).toBeTruthy();
  });

  it("counts from the marker another app moved, read fresh before the visit writes its own", async () => {
    const digest = buildNotification({
      id: "01a06d02-9100-7000-8000-000000000005",
      title: "Weekly digest sent",
      createdAt: "2026-10-11T09:40:00.000Z",
    });
    const app = await openApp({ path: "/inbox", open: [], listed: [digest, RUN_FAILED] });
    const row = await screen.findByRole("link", { name: /^Notifications/ });
    const readsOfSettings = () =>
      app.calls.filter((call) => call.method === "GET" && call.path === "/api/v1/settings");
    const readsBefore = readsOfSettings().length;

    // The web app's center was opened at 09:10; this window still holds 08:00.
    app.moveMarker("2026-10-11T09:10:00.000Z");
    const release = app.holdSettings();
    await userEvent.click(row);

    // While the marker is read, nothing is split at the stale one, and nothing is written.
    await waitFor(() => expect(readsOfSettings()).toHaveLength(readsBefore + 1));
    expect(screen.queryByRole("region", { name: "New" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Earlier" })).toBeNull();
    expect(app.calls.some((call) => call.method === "PATCH")).toBe(false);

    release();
    const fresh = await screen.findByRole("region", { name: "New" });
    expect(within(fresh).getByText("Weekly digest sent")).toBeTruthy();
    expect(within(fresh).queryByText("Run of Nightly failed")).toBeNull();
    expect(
      within(screen.getByRole("region", { name: "Earlier" })).getByText("Run of Nightly failed"),
    ).toBeTruthy();
    await waitFor(() =>
      expect(app.calls.filter((call) => call.method === "PATCH")).toHaveLength(1),
    );
  });

  it("pages the decisions, so one past the first page stays in reach", async () => {
    const proposal = buildNotification({
      id: "01a06d02-9100-7000-8000-000000000006",
      kind: "triage.proposal",
      title: "Start Bugfix for #412?",
      actions: [{ id: "start", label: "Start Bugfix", operation: null, describeLine: [] }],
      status: "open",
      createdAt: "2026-10-01T09:00:00.000Z",
    });
    await openApp({
      path: "/notifications",
      open: [],
      listed: [BREAKER, OLD_REPORT, proposal],
      openPages: {
        first: { items: [BREAKER], nextCursor: "page-2" },
        "page-2": { items: [proposal] },
      },
    });
    const needsYou = await screen.findByRole("region", { name: "Needs you" });
    expect(within(needsYou).getByRole("heading", { level: 2 }).textContent).toBe("Needs you1+");
    // It is open, so the list below leaves it out: only Needs you can show it.
    expect(screen.queryByText("Start Bugfix for #412?")).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Show more decisions" }));
    expect(await within(needsYou).findByText("Start Bugfix for #412?")).toBeTruthy();
    expect(within(needsYou).getByRole("heading", { level: 2 }).textContent).toBe("Needs you2");
    expect(screen.queryByRole("button", { name: "Show more decisions" })).toBeNull();
  });

  it("offers Show all once a resize pushes a body past three lines, and keeps Show less", async () => {
    const text = "Step e2e exited with code 1 after 14 minutes.";
    await openApp({
      path: "/notifications",
      open: [],
      listed: [{ ...RUN_FAILED, body: text }],
    });
    const body = (await screen.findByText(text)).closest(".notif-body")!;
    expect(screen.queryByRole("button", { name: "Show all" })).toBeNull();

    // A narrower window, or the sidebar opened: the body needs five lines of its three.
    Object.defineProperty(body, "scrollHeight", { configurable: true, value: 90 });
    Object.defineProperty(body, "clientHeight", { configurable: true, value: 54 });
    act(() => resize(body));
    await userEvent.click(await screen.findByRole("button", { name: "Show all" }));

    // Opened, it is no longer cut, and a resize keeps the way to cut it again.
    Object.defineProperty(body, "clientHeight", { configurable: true, value: 90 });
    act(() => resize(body));
    expect(screen.getByRole("button", { name: "Show less" })).toBeTruthy();
  });

  it.each([
    ["is answered", false],
    ["fails", true],
  ])(
    "leaves the next visit alone when a visit's write %s after the user left",
    async (_answer, fails) => {
      const app = await openApp({ path: "/notifications", open: [], listed: [RUN_FAILED] });
      const writes = () => app.calls.filter((call) => call.method === "PATCH");
      const readsOfSettings = () =>
        app.calls.filter((call) => call.method === "GET" && call.path === "/api/v1/settings");
      // Visit A sends its write, which waits, and the user leaves.
      const releaseWrite = app.holdWrite(fails);
      await screen.findByRole("region", { name: "New" });
      await waitFor(() => expect(writes()).toHaveLength(1));
      await userEvent.click(
        within(screen.getByRole("navigation", { name: "Work" })).getByRole("link", {
          name: /^Inbox/,
        }),
      );
      await screen.findByRole("heading", { name: "Inbox", level: 1 });

      // Visit B starts, and its fresh read waits; then A's write is answered.
      const readsBefore = readsOfSettings().length;
      const releaseRead = app.holdSettings();
      await userEvent.click(screen.getByRole("link", { name: /^Notifications/ }));
      await waitFor(() => expect(readsOfSettings()).toHaveLength(readsBefore + 1));
      releaseWrite();
      await waitFor(() => expect(writes()).toHaveLength(1));
      releaseRead();

      // B counts from what the controller holds: A's marker when A's write
      // was taken, so the run that was new for A is earlier for B, and the
      // stored one when it failed. B records itself, and says nothing failed.
      const region = fails ? "New" : "Earlier";
      expect(
        within(await screen.findByRole("region", { name: region })).getByText(
          "Run of Nightly failed",
        ),
      ).toBeTruthy();
      await waitFor(() => expect(writes()).toHaveLength(2));
      expect(screen.queryByText(/This visit could not be recorded/)).toBeNull();
    },
  );

  it("counts what is new beside the row, and a push reads only that number while closed", async () => {
    const app = await openApp({ path: "/inbox", open: [], listed: [RUN_FAILED, OLD_REPORT] });
    // Only the run failed after the marker of the last visit.
    const row = await screen.findByRole("link", { name: "Notifications, 1 new" });
    expect(within(row).getByText("1")).toBeTruthy();

    await app.live.waitForFirstPushes();
    const before = app.calls.length;
    app.live.pushInvalidation("notification", [RUN_FAILED.id], { kind: "created" });
    await waitFor(() =>
      expect(app.calls.slice(before).map((call) => call.path)).toContain(
        "/api/v1/notifications/count",
      ),
    );
    expect(app.calls.slice(before).some((call) => call.path === "/api/v1/notifications")).toBe(
      false,
    );

    // A visit moves the marker, and the count read under the new one is 0.
    await userEvent.click(row);
    await waitFor(() =>
      expect(screen.queryByRole("link", { name: /^Notifications, / })).toBeNull(),
    );
    expect(screen.getByRole("link", { name: "Notifications" })).toBeTruthy();
  });

  it("reads neither the count nor the open screen's lists while the window is hidden, and reads both when it shows", async () => {
    const app = await openApp({
      path: "/notifications",
      open: [BREAKER],
      listed: [BREAKER, RUN_FAILED, OLD_REPORT],
    });
    await screen.findByRole("region", { name: "Earlier" });
    await app.live.waitForFirstPushes();
    const reads = (from: number) =>
      app.calls
        .slice(from)
        .filter((call) => call.path.startsWith("/api/v1/notifications"))
        .map((call) => `${call.path}?${call.search}`);

    setWindowVisible(false);
    const hiddenFrom = app.calls.length;
    // The window holds no subscription to the topic, so the controller has
    // nowhere to push a notification created now.
    await waitFor(() => expect(app.live.readTopics()).not.toContain("notification"));
    expect(() => app.live.pushInvalidation("notification", [RUN_FAILED.id])).toThrow();
    expect(reads(hiddenFrom)).toEqual([]);

    // Shown again, it subscribes, and the controller's first push reads the
    // count and both lists again.
    setWindowVisible(true);
    await waitFor(() => {
      const shown = reads(hiddenFrom);
      expect(shown.some((read) => read.startsWith("/api/v1/notifications/count?"))).toBe(true);
      expect(shown.some((read) => read.includes("status=open"))).toBe(true);
      expect(shown.some((read) => read === "/api/v1/notifications?")).toBe(true);
    });
    expect(app.live.readTopics()).toContain("notification");
  });

  it("draws the shell with no count when the count cannot be read", async () => {
    await openApp({ path: "/inbox", open: [], listed: [RUN_FAILED], countFailing: true });
    const face = await screen.findByRole("navigation", { name: "Work" });
    expect(within(face).getByRole("link", { name: "Inbox" })).toBeTruthy();
    expect(within(face).getByRole("link", { name: "Notifications" })).toBeTruthy();
  });
});
