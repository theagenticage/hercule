/**
 * Tests that one open thread owns the reads and the topic of its MCP servers
 * (see `ThreadServersProvider`), against the stubbed controller.
 */
import { describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { queryKeys } from "@hercule/client-core";
import { describeThreadStartFoot } from "@hercule/client-core/mcp-servers";
import { describeThreadServers } from "@hercule/client-core/mcp-servers/first-screen";
import { buildErrorBody } from "@hercule/client-core/testing";
import { buildDraftKey } from "../../app/pending-submissions";
import type { McpServer } from "@hercule/contract";
import { buildNextRows, THREAD_FIXTURES, type ThreadRecords } from "../../app/testing";
import {
  buildServer,
  LINEAR,
  LINEAR_CONNECTION,
  LINEAR_ID,
  OFFERING_CONNECTIONS,
  SENTRY_WORK,
  SENTRY_WORK_ID,
} from "../settings/mcp-servers/mcp-servers.testing";
import {
  findCalls,
  findPlusPopover,
  findSwitch,
  openComposerApp,
  openServersSubmenu,
  OPS,
  readListWrites,
  readSubmenuRows,
  toggleMenu,
  waitForTopicReads,
  WEBSHOP,
  withServers,
} from "./thread-servers.testing";

vi.mock("@hercule/client-core/mcp-servers/first-screen", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("@hercule/client-core/mcp-servers/first-screen")>();
  return { ...original, describeThreadServers: vi.fn(original.describeThreadServers) };
});

const foot = vi.hoisted(() => ({
  describe: undefined as unknown as typeof describeThreadStartFoot,
}));
vi.mock("@hercule/client-core/mcp-servers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@hercule/client-core/mcp-servers")>();
  foot.describe = original.describeThreadStartFoot;
  return { ...original, describeThreadStartFoot: vi.fn(original.describeThreadStartFoot) };
});

const SERVER_LIST = "/api/v1/mcp-servers";

const readClickHandler = (button: HTMLElement): (() => void) => {
  const key = Object.keys(button).find((each) => each.startsWith("__reactProps$"))!;
  return (button as unknown as Record<string, { onClick: () => void }>)[key]!.onClick;
};

const DELETED_ID = "01a06d02-8300-7000-8000-0000000000ff";

const threadWithLines = (mcpServerId: string, count: number): ThreadRecords => {
  const { session } = THREAD_FIXTURES.finished;
  let transcript = THREAD_FIXTURES.finished.transcript;
  for (let line = 0; line < count; line += 1) {
    transcript = [
      ...transcript,
      ...buildNextRows(session.id, transcript, {
        _tag: "runtime.warning",
        message: `The servers were not reached (${String(line + 1)}).`,
        mcpServers: [{ mcpServerId, reason: "unreachable" }],
      }),
    ];
  }
  return { ...THREAD_FIXTURES.finished, transcript };
};

const buildManyServers = (count: number) =>
  Array.from({ length: count }, (_, index) =>
    buildServer(
      `01a06d02-8400-7000-8000-${String(index + 1).padStart(12, "0")}`,
      `tool${String(index + 1).padStart(2, "0")}`,
      LINEAR_CONNECTION,
    ),
  );

describe("an open thread's reads of MCP servers", () => {
  it("reads nothing for an empty thread or Attach menu, and reads once for a thread with server warning lines", async () => {
    const empty = await openComposerApp(`/threads/${THREAD_FIXTURES.finished.session.id}`, {
      servers: [LINEAR],
    });
    const popover = await findPlusPopover();
    toggleMenu(popover, "open");
    expect(findCalls(empty.calls, "GET", SERVER_LIST)).toHaveLength(0);
    expect(empty.live.readTopics()).not.toContain("mcpServer");
    cleanup();

    const thread = threadWithLines(LINEAR_ID, 2);
    const withLines = await openComposerApp(`/threads/${thread.session.id}`, {
      thread,
      servers: [LINEAR],
    });
    await waitForTopicReads(withLines);
    expect(withLines.live.readTopics()).toContain("mcpServer");
    expect(findCalls(withLines.calls, "GET", SERVER_LIST)).toHaveLength(2);
  });

  it("keeps the subscription without refetching from submenu to picker, and drops it when the picker closes", async () => {
    const app = await openComposerApp(`/threads/${THREAD_FIXTURES.finished.session.id}`, {
      servers: [LINEAR, ...buildManyServers(9)],
    });
    const popover = await openServersSubmenu();
    await waitForTopicReads(app);
    const reads = findCalls(app.calls, "GET", SERVER_LIST).length;
    const subscriptions = app.live.countSubscriptions("mcpServer");
    expect(subscriptions).toBe(1);

    fireEvent.click(
      within(popover).getByRole("menuitem", { name: /more servers?…$/, hidden: true }),
    );
    const picker = await screen.findByRole("dialog", { name: "MCP servers of this thread" });
    toggleMenu(popover, "closed");
    await waitForTopicReads(app);

    expect(app.live.readTopics()).toContain("mcpServer");
    expect(app.live.countSubscriptions("mcpServer")).toBe(subscriptions);
    expect(findCalls(app.calls, "GET", SERVER_LIST)).toHaveLength(reads);
    expect(within(picker).getAllByRole("checkbox").length).toBeGreaterThan(8);

    fireEvent.click(within(picker).getByRole("button", { name: "Done" }));
    await waitFor(() => {
      expect(app.live.readTopics()).not.toContain("mcpServer");
    });
  });

  it("keeps the topic for a draft with a deleted server, and keeps switches usable when the thread's project is gone", async () => {
    const draft = await openComposerApp(`/?project=${WEBSHOP.id}`, {
      servers: [LINEAR, SENTRY_WORK],
      projects: [{ ...WEBSHOP, mcpServerIds: [] }, OPS],
    });
    const key = buildDraftKey(WEBSHOP.id, null);
    act(() => {
      draft.context.controller!.pendingSubmissions.writePicks(key, {
        mcpServers: { projectId: WEBSHOP.id, mcpServerIds: [DELETED_ID] },
      });
    });
    await waitForTopicReads(draft);
    expect(draft.live.readTopics()).toContain("mcpServer");
    expect(findCalls(draft.calls, "GET", SERVER_LIST)).toHaveLength(2);
    cleanup();

    const thread = withServers(THREAD_FIXTURES.finished, [LINEAR]);
    const orphaned = await openComposerApp(`/threads/${thread.session.id}`, {
      thread,
      servers: [LINEAR, SENTRY_WORK],
      projects: [OPS],
    });
    const popover = await openServersSubmenu();
    expect(readSubmenuRows(popover)).toContain("sentry work");
    expect(findSwitch("sentry").getAttribute("aria-disabled")).toBe("false");
    expect(popover.querySelector(".plus-foot .menu-note")?.textContent).toBe(
      "This thread's project no longer exists. Changes are for this thread only.",
    );
    expect(orphaned.live.readTopics()).toContain("mcpServer");
  });
});

describe("an open thread's start list", () => {
  const threadInNoProject = (servers: readonly McpServer[]): ThreadRecords => {
    const thread = withServers(THREAD_FIXTURES.finished, servers);
    return { ...thread, session: { ...thread.session, projectId: null } };
  };
  const READ_FAILURE = "The controller fell over.";

  it("hides the default-list reset when settings refresh fails while keeping switches usable", async () => {
    const thread = threadInNoProject([LINEAR]);
    let failing = false;
    const app = await openComposerApp(`/threads/${thread.session.id}`, {
      thread,
      servers: [LINEAR, SENTRY_WORK],
      handlers: {
        "GET /api/v1/settings": () =>
          failing
            ? { status: 500, body: buildErrorBody("internal", READ_FAILURE) }
            : { body: { controller: {}, user: { "thread.mcpServerIds": [SENTRY_WORK_ID] } } },
      },
    });
    const popover = await openServersSubmenu();
    const readFoot = (): string =>
      popover.querySelector(".plus-foot .menu-note")?.textContent ?? "";
    await waitFor(() => {
      expect(readFoot()).toContain("Back to the default list");
    });

    failing = true;
    await act(() => app.context.queryClient.invalidateQueries({ queryKey: queryKeys.settings() }));

    await waitFor(() => {
      expect(readFoot()).toContain(`could not be read (${READ_FAILURE})`);
    });
    expect(readFoot()).not.toContain("Back to the default list");
    expect(findSwitch("linear").getAttribute("aria-disabled")).toBe("false");
  });

  it("hides project-list reset on refresh failure, never renders stale reset, and ignores stale reset clicks", async () => {
    const thread = withServers(THREAD_FIXTURES.finished, [LINEAR]);
    let failing = false;
    const app = await openComposerApp(`/threads/${thread.session.id}`, {
      thread,
      servers: [LINEAR, SENTRY_WORK],
      projects: [{ ...WEBSHOP, mcpServerIds: [SENTRY_WORK_ID] }, OPS],
      handlers: {
        "GET /api/v1/projects": () =>
          failing
            ? { status: 500, body: buildErrorBody("internal", READ_FAILURE) }
            : { body: { items: [{ ...WEBSHOP, mcpServerIds: [SENTRY_WORK_ID] }, OPS] } },
      },
    });
    const popover = await openServersSubmenu();
    const earlierReset = readClickHandler(
      await within(popover).findByRole("button", { name: "Back to webshop's list", hidden: true }),
    );
    const seen: { kind: string; reads: string | undefined }[] = [];
    vi.mocked(describeThreadStartFoot).mockImplementation((decision, ids) => {
      seen.push({
        kind: decision.kind,
        reads: app.context.queryClient.getQueryState(queryKeys.projects())?.status,
      });
      return foot.describe(decision, ids);
    });

    failing = true;
    await act(() => app.context.queryClient.invalidateQueries({ queryKey: queryKeys.projects() }));
    await waitFor(() => {
      expect(popover.querySelector(".plus-foot .menu-note")?.textContent).toContain(
        `could not be read (${READ_FAILURE})`,
      );
    });
    expect(popover.querySelector(".plus-foot .menu-note")?.textContent).not.toContain(
      "Back to webshop's list",
    );
    expect(findSwitch("linear").getAttribute("aria-disabled")).toBe("false");
    expect(seen.filter(({ reads }) => reads === "error").map(({ kind }) => kind)).not.toContain(
      "start",
    );

    await act(async () => {
      earlierReset();
      await Promise.resolve();
    });
    expect(readListWrites(app.calls, thread.session.id)).toEqual([]);
  });

  it("says why the servers could not be read when a record they are joined with fails, with nothing cached", async () => {
    const thread = withServers(THREAD_FIXTURES.finished, [LINEAR]);
    let failing = false;
    const app = await openComposerApp(`/threads/${thread.session.id}`, {
      thread,
      servers: [LINEAR],
      handlers: {
        "GET /api/v1/connections": () =>
          failing
            ? { status: 500, body: buildErrorBody("internal", READ_FAILURE) }
            : { body: { items: OFFERING_CONNECTIONS } },
      },
    });
    failing = true;
    app.context.queryClient.removeQueries({ queryKey: queryKeys.connections() });
    const popover = await findPlusPopover();
    toggleMenu(popover, "open");

    fireEvent.click(within(popover).getByRole("menuitem", { name: /^MCP servers/, hidden: true }));

    const note = await within(popover).findByRole("alert", { hidden: true });
    expect(note.textContent).toBe(`Could not read the servers: ${READ_FAILURE}`);
  });
});

describe("what an open thread shares while its transcript grows", () => {
  it("describes the thread once, not again for each row the transcript gets", async () => {
    const thread = withServers(THREAD_FIXTURES.finished, [LINEAR]);
    const { session } = thread;
    const app = await openComposerApp(`/threads/${session.id}`, { thread, servers: [LINEAR] });
    await waitForTopicReads(app);
    const described = vi.mocked(describeThreadServers).mock.calls.length;

    let transcript = thread.transcript;
    for (const message of ["First.", "Second."]) {
      const rows = buildNextRows(session.id, transcript, { _tag: "runtime.warning", message });
      transcript = [...transcript, ...rows];
      act(() => {
        app.live.pushStreamRows(session.id, rows);
      });
      await screen.findByText(message);
    }

    expect(vi.mocked(describeThreadServers).mock.calls).toHaveLength(described);
  });
});
