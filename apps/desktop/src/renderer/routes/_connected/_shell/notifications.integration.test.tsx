/**
 * Tests the Notifications screen: what needs the user first, the rest split
 * at the "last checked" marker, which the visit moves, answering a decision
 * once, an approval sent to its thread, where a row leads, the empty and the
 * failed screen, and that nothing is read while the screen is closed.
 */
import { afterEach, describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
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
  type Handler,
} from "../../../app/testing";

afterEach(() => {
  localStorage.clear();
});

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
 * every notification, newest first. Returns the calls the app made.
 */
const openApp = async ({
  path,
  open,
  listed,
  failing = false,
}: {
  readonly path: string;
  readonly open: readonly Notification[];
  readonly listed: readonly Notification[];
  readonly failing?: boolean;
}) => {
  let settings = { controller: {}, user: { "lastChecked.notifications": LAST_CHECKED } };
  const handlers: Readonly<Record<string, Handler>> = {
    ...buildSidebarHandlers(SIDEBAR_FIXTURE),
    "GET /api/v1/settings": () => ({ body: settings }),
    "PATCH /api/v1/settings": (call) => {
      const user = (call.body as { user: Record<string, string> }).user;
      settings = { ...settings, user: { ...settings.user, ...user } };
      return { body: settings };
    },
    "GET /api/v1/notifications": (call) => {
      if (failing) {
        return { status: 500, body: buildErrorBody("internal", "The database is locked.") };
      }
      const status = new URLSearchParams(call.search).get("status");
      return { body: { items: status === "open" ? open : listed } };
    },
    [`POST /api/v1/notifications/${BREAKER.id}/act`]: {
      body: { ...BREAKER, status: "resolved", actions: [] },
    },
  };
  const calls = stubApi(handlers);
  await renderApp(createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" }), {
    path,
    retryFailedReads: !failing,
  });
  return calls;
};

describe("the Notifications screen", () => {
  it("shows what needs the user first, then new and earlier, and moves the marker", async () => {
    const calls = await openApp({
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
    const calls = await openApp({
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
    const calls = await openApp({ path: "/inbox", open: [], listed: [OLD_REPORT] });
    const row = await screen.findByRole("link", { name: "Notifications" });
    expect(calls.some((call) => call.path.startsWith("/api/v1/notifications"))).toBe(false);

    await userEvent.click(row);
    expect(await screen.findByText("Three new issues triaged")).toBeTruthy();
  });
});
