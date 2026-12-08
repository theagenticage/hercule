/**
 * Tests the Permission Requests dock on a thread's main agent page: display,
 * paging, priority over/under agent Requests, click and keyboard decisions,
 * and profile-name gating for "Add to profile".
 */
import { describe, expect, it } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { QueryClient } from "@tanstack/react-query";
import { queryKeys } from "@hercule/client-core";
import type { PermissionRequest, Profile } from "@hercule/contract";
import {
  buildErrorBody,
  holdAnswer,
  THREAD_FIXTURES,
  type Call,
  type Handler,
  type ThreadRecords,
} from "../../app/testing";
import { AgentRequestDock } from "../thread/agent-request-dock";
import { renderThreadPart } from "../thread/testing";

const IDLE = THREAD_FIXTURES.finished;

const PROFILE: Profile = {
  id: IDLE.session.permissionProfileId,
  name: "worker",
  grants: [],
  shipped: false,
  createdAt: "2026-09-01T09:00:00.000Z",
  updatedAt: "2026-09-01T09:00:00.000Z",
};

const OTHER_PROFILE: Profile = {
  ...PROFILE,
  id: "01a06d02-9e00-7000-8000-0000000000ff",
  name: "reviewer",
};

const DELETE_TASK: PermissionRequest = {
  id: "01a06d02-9e00-7000-8000-000000000001",
  grant: "task.delete",
  reason: "The task duplicates another one.",
  operation: { op: "task.delete", input: { id: "task-7" } },
  createdAt: "2026-09-10T09:30:00.000Z",
};

const START_RUN: PermissionRequest = {
  id: "01a06d02-9e00-7000-8000-000000000002",
  grant: "run.start",
  reason: "The fix needs the release workflow.",
  createdAt: "2026-09-10T09:31:00.000Z",
};

const withPermissionRequests = (
  thread: ThreadRecords,
  openPermissionRequests: readonly PermissionRequest[],
): ThreadRecords => ({ ...thread, session: { ...thread.session, openPermissionRequests } });

const decidePath = (request: PermissionRequest): string =>
  `POST /api/v1/permissions/requests/${request.id}/decide`;

const renderDock = (thread: ThreadRecords, profiles: Handler = { body: { items: [PROFILE] } }) =>
  renderThreadPart(
    ({ sessionId }) => (
      <AgentRequestDock sessionId={sessionId} pageSubagentId={undefined} composerBelow />
    ),
    {
      thread,
      handlers: {
        "GET /api/v1/profiles": profiles,
        [decidePath(DELETE_TASK)]: { body: {} },
        [decidePath(START_RUN)]: { body: {} },
      },
    },
  );

const openPermissionRequest = (queryClient: QueryClient, request: PermissionRequest): void => {
  act(() => {
    queryClient.setQueryData(
      queryKeys.session(IDLE.session.id),
      withPermissionRequests(IDLE, [request]).session,
    );
  });
};

const readDock = (): HTMLElement => screen.getByRole("group", { name: "Grant this permission?" });
const readAddToProfile = (): HTMLElement =>
  within(readDock()).getByRole("button", { name: "Add to profile" });
const readOutcomes = (calls: readonly Call[]): readonly (readonly [string, unknown])[] =>
  calls
    .filter((call) => call.method === "POST" && call.path.endsWith("/decide"))
    .map((call) => [call.path, (call.body as { readonly outcome: unknown }).outcome] as const);
const readProfileReads = (calls: readonly Call[]): readonly Call[] =>
  calls.filter((call) => call.path === "/api/v1/profiles");

describe("AgentRequestDock for Permission Requests", () => {
  it("shows grant, reason, operation, three keyed answers, pages oldest-first, yields to agent Requests, and hides on subagent pages", async () => {
    // Lone request: no pager, profiles preloaded once.
    const single = await renderDock(withPermissionRequests(IDLE, [DELETE_TASK]));
    expect(readProfileReads(single.calls)).toHaveLength(1);
    const dock = readDock();
    expect(dock.querySelector("code")?.textContent).toBe("task.delete");
    expect(within(dock).getByText("The task duplicates another one.")).toBeTruthy();
    expect(within(dock).getByText(/Wants to call/)).toBeTruthy();
    for (const [label, description, key] of [
      ["This session only", "Lets this session use task.delete; other sessions still ask.", "↩"],
      [
        "Add to profile",
        "Adds task.delete to the profile worker; every session on it gains the grant.",
        "⌥↩",
      ],
      ["Deny", "Refuses task.delete; the agent is told and continues.", "esc"],
    ] as const) {
      const answer = within(dock).getByRole("button", { name: label, description });
      expect(answer.querySelector("kbd")?.textContent).toBe(key);
    }
    expect(screen.queryByRole("button", { name: "Next Request" })).toBeNull();
    cleanup();

    // Multiple requests: pages oldest-first, omits operation line when absent.
    const user = userEvent.setup();
    await renderDock(withPermissionRequests(IDLE, [DELETE_TASK, START_RUN]));
    expect(screen.getByText("1 of 2")).toBeTruthy();
    expect(readDock().querySelector("code")?.textContent).toBe("task.delete");
    await user.click(screen.getByRole("button", { name: "Next Request" }));
    expect(screen.getByText("2 of 2")).toBeTruthy();
    expect(readDock().querySelector("code")?.textContent).toBe("run.start");
    expect(within(readDock()).getByText("The fix needs the release workflow.")).toBeTruthy();
    expect(within(readDock()).queryByText(/Wants to call/)).toBeNull();
    cleanup();

    // Agent Request takes priority over Permission Request.
    await renderDock(withPermissionRequests(THREAD_FIXTURES.waiting, [DELETE_TASK]));
    expect(screen.getByRole("group", { name: "Run this command?" })).toBeTruthy();
    expect(screen.queryByRole("group", { name: "Grant this permission?" })).toBeNull();
    cleanup();

    // Hidden on subagent pages.
    await renderThreadPart(
      ({ sessionId }) => (
        <AgentRequestDock sessionId={sessionId} pageSubagentId="sub-1" composerBelow={false} />
      ),
      { thread: withPermissionRequests(IDLE, [DELETE_TASK]) },
    );
    expect(screen.queryByRole("group")).toBeNull();
  });

  it("sends click and keyboard outcomes via permission.decide and locks all answers once sent", async () => {
    const user = userEvent.setup();

    for (const [label, outcome] of [
      ["This session only", "session"],
      ["Add to profile", "profile"],
      ["Deny", "deny"],
    ] as const) {
      const { calls } = await renderDock(withPermissionRequests(IDLE, [DELETE_TASK]));
      await user.click(within(readDock()).getByRole("button", { name: label }));
      await waitFor(() => {
        expect(readOutcomes(calls)).toEqual([[decidePath(DELETE_TASK).slice(5), outcome]]);
      });
      // Every answer is locked and further clicks/keys send nothing.
      expect(
        within(readDock())
          .getAllByRole("button")
          .every((answer) => answer.getAttribute("aria-disabled") === "true"),
      ).toBe(true);
      fireEvent.keyDown(readDock(), { key: "Enter" });
      await user.click(within(readDock()).getByRole("button", { name: "Deny" }));
      expect(readOutcomes(calls)).toHaveLength(1);
      cleanup();
    }

    for (const [key, outcome] of [
      [{ key: "Enter" }, "session"],
      [{ key: "Enter", altKey: true }, "profile"],
      [{ key: "Escape" }, "deny"],
    ] as const) {
      const { calls } = await renderDock(withPermissionRequests(IDLE, [DELETE_TASK]));
      const dock = readDock();
      act(() => {
        dock.focus();
      });
      fireEvent.keyDown(dock, key);
      await waitFor(() => {
        expect(readOutcomes(calls)).toEqual([[decidePath(DELETE_TASK).slice(5), outcome]]);
      });
      cleanup();
    }
  });

  it("gates Add to profile while profiles load or fail, keeping other answers usable", async () => {
    const user = userEvent.setup();

    // Does not read profiles when no Permission Request is open.
    const idle = await renderDock(IDLE);
    expect(readProfileReads(idle.calls)).toHaveLength(0);
    cleanup();

    // Pending profiles read: Add to profile disabled & unready until resolved.
    const profiles = holdAnswer();
    const loading = await renderDock(IDLE, profiles.handler);
    openPermissionRequest(loading.queryClient, DELETE_TASK);
    await screen.findByRole("group", { name: "Grant this permission?" });

    expect(readAddToProfile().getAttribute("aria-disabled")).toBe("true");
    expect(readAddToProfile().querySelector("[data-unready]")).not.toBeNull();
    await user.click(readAddToProfile());
    act(() => readDock().focus());
    fireEvent.keyDown(readDock(), { key: "Enter", altKey: true });
    expect(readOutcomes(loading.calls)).toEqual([]);
    expect(
      within(readDock())
        .getByRole("button", { name: "This session only" })
        .hasAttribute("aria-disabled"),
    ).toBe(false);

    profiles.answer({ body: { items: [PROFILE] } });
    await waitFor(() => {
      expect(readAddToProfile().hasAttribute("aria-disabled")).toBe(false);
    });
    expect(readAddToProfile().querySelector("[data-unready]")).toBeNull();
    fireEvent.keyDown(readDock(), { key: "Enter", altKey: true });
    await waitFor(() => {
      expect(readOutcomes(loading.calls)).toEqual([[decidePath(DELETE_TASK).slice(5), "profile"]]);
    });
    cleanup();

    // Failed profiles read: Add to profile stays disabled, Escape still denies.
    const failed = await renderDock(IDLE, {
      status: 403,
      body: buildErrorBody("forbidden", "You may not read the permission profiles."),
    });
    failed.queryClient.setQueryDefaults(queryKeys.profiles(), { retry: false });
    openPermissionRequest(failed.queryClient, DELETE_TASK);
    await waitFor(() => {
      expect(failed.queryClient.getQueryState(queryKeys.profiles())?.status).toBe("error");
    });
    expect(readAddToProfile().getAttribute("aria-disabled")).toBe("true");
    act(() => readDock().focus());
    fireEvent.keyDown(readDock(), { key: "Enter", altKey: true });
    expect(readOutcomes(failed.calls)).toEqual([]);
    fireEvent.keyDown(readDock(), { key: "Escape" });
    await waitFor(() => {
      expect(readOutcomes(failed.calls)).toEqual([[decidePath(DELETE_TASK).slice(5), "deny"]]);
    });
  });

  it("refreshes profiles once when cached list lacks the session profile, and does not loop if still missing", async () => {
    // Cached list lacks profile -> re-reads once and enables Add to profile.
    const refreshed = await renderDock(IDLE);
    refreshed.queryClient.setQueryData(queryKeys.profiles(), [OTHER_PROFILE]);
    openPermissionRequest(refreshed.queryClient, DELETE_TASK);
    await waitFor(() => {
      expect(readAddToProfile().hasAttribute("aria-disabled")).toBe(false);
    });
    expect(readProfileReads(refreshed.calls)).toHaveLength(1);
    cleanup();

    // Cached list lacks profile and refresh still lacks it -> only 1 read, stays disabled.
    const stillMissing = await renderDock(IDLE, { body: { items: [OTHER_PROFILE] } });
    stillMissing.queryClient.setQueryData(queryKeys.profiles(), [OTHER_PROFILE]);
    const countBefore = stillMissing.queryClient.getQueryState(
      queryKeys.profiles(),
    )!.dataUpdateCount;
    openPermissionRequest(stillMissing.queryClient, DELETE_TASK);
    await waitFor(() => {
      expect(stillMissing.queryClient.getQueryState(queryKeys.profiles())?.dataUpdateCount).toBe(
        countBefore + 1,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(readProfileReads(stillMissing.calls)).toHaveLength(1);
    expect(readAddToProfile().getAttribute("aria-disabled")).toBe("true");
    cleanup();

    // Fresh read lacks profile -> does not re-read a second time.
    const freshMissing = await renderDock(IDLE, { body: { items: [OTHER_PROFILE] } });
    openPermissionRequest(freshMissing.queryClient, DELETE_TASK);
    await waitFor(() => {
      expect(freshMissing.queryClient.getQueryState(queryKeys.profiles())?.status).toBe("success");
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(readProfileReads(freshMissing.calls)).toHaveLength(1);
    expect(readAddToProfile().getAttribute("aria-disabled")).toBe("true");
  });
});
