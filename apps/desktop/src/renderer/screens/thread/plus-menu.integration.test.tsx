/**
 * Tests the composer's `+` menu with the thread's MCP servers, on a Draft
 * Thread and on a started thread, against the stubbed controller: rows and
 * counts, sign-in indicators, submenu ordering and picker handoff, draft picks
 * vs started-thread updates, refusals, answer/non-resumable modes, and topic
 * lifecycle.
 *
 * jsdom has no popover API, so a test sends the `toggle` event the browser
 * sends when the popover opens.
 */
import { describe, expect, it, vi } from "vitest";
import type { McpServer, Session } from "@hercule/contract";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { queryKeys } from "@hercule/client-core";
import { buildErrorBody } from "@hercule/client-core/testing";
import { buildDraftKey } from "../../app/pending-submissions";
import { holdAnswer, THREAD_FIXTURES, type ThreadRecords } from "../../app/testing";
import {
  buildServer,
  LINEAR,
  LINEAR_CONNECTION,
  LINEAR_ID,
  NOTION,
  OFFERING_CONNECTIONS,
  SENTRY_HOBBY,
  SENTRY_HOBBY_ID,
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
  readServersRowWords,
  readSpawns,
  readSubmenuRows,
  toggleMenu,
  waitForTopicReads,
  WEBSHOP,
  withServers,
} from "./thread-servers.testing";

const SERVER_LIST = "/api/v1/mcp-servers";
const DELETED_ID = "01a06d02-8300-7000-8000-0000000000ff";

const webshopWith = (ids: readonly string[]) => ({ ...WEBSHOP, mcpServerIds: [...ids] });
const threadWith = (servers: Parameters<typeof withServers>[1]): ThreadRecords =>
  withServers(THREAD_FIXTURES.finished, servers);

const buildManyServers = (count: number) =>
  Array.from({ length: count }, (_, index) =>
    buildServer(
      `01a06d02-8400-7000-8000-${String(index + 1).padStart(12, "0")}`,
      `tool${String(index + 1).padStart(2, "0")}`,
      LINEAR_CONNECTION,
    ),
  );

const SENTRY_SIGNED_OUT = {
  ...SENTRY_WORK,
  status: "needs-sign-in",
  statusDetail: "The token was revoked.",
} as const;

describe("the + menu on a Draft Thread", () => {
  it("counts project servers, holds the topic while open, and drops it on leaving", async () => {
    const app = await openComposerApp(`/?project=${WEBSHOP.id}`, {
      servers: [SENTRY_WORK, LINEAR],
      projects: [webshopWith([SENTRY_WORK_ID, LINEAR_ID]), OPS],
    });
    const popover = await findPlusPopover();
    await waitForTopicReads(app);
    toggleMenu(popover, "open");

    expect(
      within(popover)
        .getAllByRole("menuitem", { hidden: true })
        .map((row) => row.textContent),
    ).toEqual(["Attach an image", "MCP servers2"]);
    expect(screen.getByRole("button", { name: "Add" })).toBeTruthy();
    const reads = findCalls(app.calls, "GET", SERVER_LIST).length;
    expect(reads).toBe(2);

    await act(async () => {
      await app.router.navigate({ to: "/settings/providers" });
    });
    await waitFor(() => {
      expect(app.live.readTopics()).not.toContain("mcpServer");
    });
    expect(findCalls(app.calls, "GET", SERVER_LIST)).toHaveLength(reads);
  });

  it("reads nothing for an empty draft until the MCP row opens, and attaches without loading servers", async () => {
    const click = vi.spyOn(HTMLInputElement.prototype, "click");
    try {
      const app = await openComposerApp(`/?project=${WEBSHOP.id}`, { servers: [SENTRY_WORK] });
      const popover = await findPlusPopover();
      toggleMenu(popover, "open");

      expect(readServersRowWords(popover)).toBe("none");
      fireEvent.click(
        within(popover).getByRole("menuitem", { name: "Attach an image", hidden: true }),
      );
      expect(click).toHaveBeenCalledTimes(1);
      expect(findCalls(app.calls, "GET", SERVER_LIST)).toHaveLength(0);
      expect(app.live.readTopics()).not.toContain("mcpServer");

      await openServersSubmenu();
      await waitForTopicReads(app);
      expect(readSubmenuRows(popover)).toEqual(["sentry work"]);
      expect(findCalls(app.calls, "GET", SERVER_LIST)).toHaveLength(2);
    } finally {
      click.mockRestore();
    }
  });

  it("announces servers needing sign-in and keeps submenu row order stable while toggling", async () => {
    await openComposerApp(`/?project=${WEBSHOP.id}`, {
      servers: [SENTRY_SIGNED_OUT, SENTRY_HOBBY, LINEAR],
      projects: [webshopWith([SENTRY_WORK_ID, LINEAR_ID]), OPS],
    });
    expect(await screen.findByRole("button", { name: "Add (1 needs sign-in)" })).toBeTruthy();
    const popover = await openServersSubmenu();
    expect(readServersRowWords(popover)).toBe("1 needs sign-in");
    expect(readSubmenuRows(popover)).toEqual(["linear acme", "sentry"]);

    fireEvent.click(findSwitch("linear"));
    await waitFor(() => {
      expect(findSwitch("linear").getAttribute("aria-checked")).toBe("false");
    });
    expect(readSubmenuRows(popover)).toEqual(["linear acme", "sentry"]);
  });

  it("caps non-own submenu rows at 8 with a 'more' picker row, while showing all 9 own servers", async () => {
    const nine = buildManyServers(9);
    await openComposerApp(`/?project=${WEBSHOP.id}`, { servers: nine });
    const popover = await openServersSubmenu();
    expect(readSubmenuRows(popover)).toHaveLength(8);
    fireEvent.click(
      within(popover).getByRole("menuitem", { name: "1 more server…", hidden: true }),
    );
    const picker = await screen.findByRole("dialog", { name: "MCP servers of this thread" });
    expect(within(picker).getAllByRole("checkbox")).toHaveLength(9);
    cleanup();

    await openComposerApp(`/?project=${WEBSHOP.id}`, {
      servers: nine,
      projects: [webshopWith(nine.map((server) => server.id)), OPS],
    });
    const ownPopover = await openServersSubmenu();
    expect(readSubmenuRows(ownPopover)).toHaveLength(9);
    expect(
      within(ownPopover).queryByRole("menuitem", { name: /more server/, hidden: true }),
    ).toBeNull();
  });

  it("omits mcpServerIds on untouched draft, sends toggled list (including empty) and works without cached connections", async () => {
    const untouched = await openComposerApp(`/?project=${WEBSHOP.id}`, {
      servers: [SENTRY_WORK, LINEAR],
      projects: [webshopWith([LINEAR_ID]), OPS],
    });
    await userEvent.type(screen.getByRole("textbox", { name: "Message" }), "First{Enter}");
    await waitFor(() => {
      expect(readSpawns(untouched.calls)).toHaveLength(1);
    });
    expect(readSpawns(untouched.calls)[0]!.body).not.toHaveProperty("mcpServerIds");
    cleanup();

    let connectionsFail = false;
    const edited = await openComposerApp(`/?project=${WEBSHOP.id}`, {
      servers: [SENTRY_WORK, LINEAR],
      projects: [webshopWith([LINEAR_ID]), OPS],
      handlers: {
        "GET /api/v1/connections": () =>
          connectionsFail
            ? new Promise<never>(() => {})
            : { body: { items: OFFERING_CONNECTIONS } },
      },
    });
    await openServersSubmenu();
    connectionsFail = true;
    edited.context.queryClient.removeQueries({ queryKey: queryKeys.connections() });
    fireEvent.click(findSwitch("sentry"));
    await userEvent.type(screen.getByRole("textbox", { name: "Message" }), "First{Enter}");
    await waitFor(() => {
      expect(readSpawns(edited.calls)).toHaveLength(1);
    });
    expect(readSpawns(edited.calls)[0]!.body).toMatchObject({
      mcpServerIds: [LINEAR_ID, SENTRY_WORK_ID],
    });
    cleanup();

    const cleared = await openComposerApp(`/?project=${WEBSHOP.id}`, {
      servers: [LINEAR],
      projects: [webshopWith([LINEAR_ID]), OPS],
    });
    await openServersSubmenu();
    fireEvent.click(findSwitch("linear"));
    await userEvent.type(screen.getByRole("textbox", { name: "Message" }), "First{Enter}");
    await waitFor(() => {
      expect(readSpawns(cleared.calls)).toHaveLength(1);
    });
    expect(readSpawns(cleared.calls)[0]!.body).toMatchObject({ mcpServerIds: [] });
  });

  it("disables account select when off, swaps account when on, ignores other-project picks, and drops deleted servers on edit/send", async () => {
    await openComposerApp(`/?project=${WEBSHOP.id}`, { servers: [SENTRY_WORK, SENTRY_HOBBY] });
    await openServersSubmenu();
    expect(
      screen.getByRole<HTMLSelectElement>("combobox", { name: "Account of sentry", hidden: true })
        .disabled,
    ).toBe(true);
    cleanup();

    const swapped = await openComposerApp(`/?project=${WEBSHOP.id}`, {
      servers: [SENTRY_WORK, SENTRY_HOBBY],
      projects: [webshopWith([SENTRY_WORK_ID]), OPS],
    });
    await openServersSubmenu();
    const select = screen.getByRole<HTMLSelectElement>("combobox", {
      name: "Account of sentry",
      hidden: true,
    });
    expect(select.value).toBe(SENTRY_WORK_ID);
    fireEvent.change(select, { target: { value: SENTRY_HOBBY_ID } });
    await userEvent.type(screen.getByRole("textbox", { name: "Message" }), "First{Enter}");
    await waitFor(() => {
      expect(readSpawns(swapped.calls)).toHaveLength(1);
    });
    expect(readSpawns(swapped.calls)[0]!.body).toMatchObject({ mcpServerIds: [SENTRY_HOBBY_ID] });
    cleanup();

    // Ignores another project's pick.
    const otherProj = await openComposerApp(`/?project=${WEBSHOP.id}`, {
      servers: [SENTRY_WORK, LINEAR],
      projects: [webshopWith([LINEAR_ID]), OPS],
    });
    const key = buildDraftKey(WEBSHOP.id, null);
    act(() => {
      otherProj.context.controller!.pendingSubmissions.writePicks(key, {
        mcpServers: { projectId: OPS.id, mcpServerIds: [SENTRY_WORK_ID] },
      });
    });
    const popover = await openServersSubmenu();
    expect(readServersRowWords(popover)).toBe("1");
    expect(findSwitch("linear").getAttribute("aria-checked")).toBe("true");
    cleanup();

    // Drops deleted server on send without mutating stored pick before edit.
    const deleted = await openComposerApp(`/?project=${WEBSHOP.id}`, {
      servers: [LINEAR, SENTRY_WORK],
      projects: [webshopWith([]), OPS],
    });
    act(() => {
      deleted.context.controller!.pendingSubmissions.writePicks(key, {
        mcpServers: { projectId: WEBSHOP.id, mcpServerIds: [LINEAR_ID, DELETED_ID] },
      });
    });
    await openServersSubmenu();
    expect(
      deleted.context.controller!.pendingSubmissions.read(key).picks.mcpServers?.mcpServerIds,
    ).toEqual([LINEAR_ID, DELETED_ID]);
    await userEvent.type(screen.getByRole("textbox", { name: "Message" }), "First{Enter}");
    await waitFor(() => {
      expect(readSpawns(deleted.calls)).toHaveLength(1);
    });
    expect(readSpawns(deleted.calls)[0]!.body).toMatchObject({ mcpServerIds: [LINEAR_ID] });
  });
});

describe("the + menu on a started thread", () => {
  it("writes one session.update for switch/account/reset changes and disables all controls while in flight", async () => {
    const thread = threadWith([SENTRY_WORK]);
    const held = holdAnswer();
    const { calls } = await openComposerApp(`/threads/${thread.session.id}`, {
      thread,
      servers: [SENTRY_WORK, SENTRY_HOBBY, LINEAR],
      projects: [webshopWith([LINEAR_ID]), OPS],
      holdWrite: held.handler,
    });
    const popover = await openServersSubmenu();
    const account = () =>
      screen.getByRole<HTMLSelectElement>("combobox", { name: "Account of sentry", hidden: true });
    const wayBack = () =>
      within(popover).getByRole("button", { name: "Back to webshop's list", hidden: true });

    fireEvent.change(account(), { target: { value: SENTRY_HOBBY_ID } });

    await waitFor(() => {
      expect(account().getAttribute("aria-disabled")).toBe("true");
    });
    expect(findSwitch("sentry").getAttribute("aria-disabled")).toBe("true");
    expect(findSwitch("linear").getAttribute("aria-disabled")).toBe("true");
    expect(wayBack().getAttribute("aria-disabled")).toBe("true");
    // Extra clicks while in flight do not start a second write.
    fireEvent.change(account(), { target: { value: SENTRY_WORK_ID } });
    fireEvent.click(wayBack());
    fireEvent.click(findSwitch("linear"));
    expect(readListWrites(calls, thread.session.id)).toHaveLength(1);
    expect(readListWrites(calls, thread.session.id)[0]!.body).toEqual({
      mcpServerIds: [SENTRY_HOBBY_ID],
    });

    held.answer({ body: {} });
    await waitFor(() => {
      expect(wayBack().getAttribute("aria-disabled")).toBe("false");
    });

    // Resetting to the project's list writes the project's server ids.
    fireEvent.click(wayBack());
    await waitFor(() => {
      expect(readListWrites(calls, thread.session.id)).toHaveLength(2);
    });
    expect(readListWrites(calls, thread.session.id)[1]!.body).toEqual({
      mcpServerIds: [LINEAR_ID],
    });
  });

  it("renders count immediately, keeps focus on + while submenu loads, holds topic, and drops it on leave", async () => {
    const thread = threadWith([SENTRY_WORK, LINEAR]);
    const app = await openComposerApp(`/threads/${thread.session.id}`, {
      thread,
      servers: [SENTRY_WORK, LINEAR],
    });
    const trigger = screen.getByRole("button", { name: "Add" });
    trigger.focus();
    const popover = document.querySelector<HTMLElement>("[popover][aria-label='Add']")!;
    toggleMenu(popover, "open");
    expect(readServersRowWords(popover)).toBe("2");
    expect(
      screen.queryByRole("group", { name: "Servers of this thread", hidden: true }),
    ).toBeNull();

    fireEvent.click(within(popover).getByRole("menuitem", { name: /^MCP servers/, hidden: true }));
    await within(popover).findByRole("group", { name: "Servers of this thread", hidden: true });
    await waitFor(() => {
      expect(popover.querySelector(".plus-row")).not.toBeNull();
    });
    expect(screen.getByRole("button", { name: "Add" })).toBe(trigger);
    expect(document.activeElement).toBe(trigger);

    await waitForTopicReads(app);
    const reads = findCalls(app.calls, "GET", SERVER_LIST).length;
    await act(async () => {
      await app.router.navigate({ to: "/settings/providers" });
    });
    await waitFor(() => {
      expect(app.live.readTopics()).not.toContain("mcpServer");
    });
    expect(findCalls(app.calls, "GET", SERVER_LIST)).toHaveLength(reads);
  });

  it("opens Reconnect for a signed-out Connection server and shows an alert if its Connection is deleted while open", async () => {
    const thread = threadWith([SENTRY_WORK]);
    const { context } = await openComposerApp(`/threads/${thread.session.id}`, {
      thread,
      servers: [SENTRY_SIGNED_OUT],
    });
    expect(await screen.findByRole("button", { name: "Add (1 needs sign-in)" })).toBeTruthy();
    const popover = await openServersSubmenu();
    expect(findSwitch("sentry").getAttribute("aria-checked")).toBe("true");
    fireEvent.click(
      within(popover).getByRole("button", { name: "Reconnect Sentry · work", hidden: true }),
    );
    await screen.findByRole("dialog", { name: "Reconnect Sentry · work" });

    act(() => {
      context.queryClient.setQueryData(queryKeys.connections(), []);
    });
    const dialog = await screen.findByRole("dialog", { name: "Reconnect" });
    expect(within(dialog).getByRole("alert").textContent).toBe(
      "This Connection was deleted elsewhere, so it cannot be reconnected.",
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Reconnect" })).toBeNull();
    });
  });

  it("saves token from Sign in… for a URL server and keeps the live topic alive after the menu closes until ready", async () => {
    const signedOut = { ...NOTION, status: "needs-sign-in" } as const;
    const app = await openComposerApp(`/?project=${WEBSHOP.id}`, { servers: [signedOut] });
    const popover = await openServersSubmenu();
    expect(readSubmenuRows(popover)).toEqual(["notion"]);
    fireEvent.click(within(popover).getByRole("button", { name: "Sign in…", hidden: true }));

    const dialog = await screen.findByRole("dialog", { name: "Sign in to notion" });
    await userEvent.type(within(dialog).getByLabelText("Token"), "abcd1234efgh5678");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save token" }));
    await waitFor(() => {
      expect(app.world.tokens).toEqual([{ id: NOTION.id, token: "abcd1234efgh5678" }]);
    });
    await within(dialog).findByText("Asking mcp.notion.example for its tools…");

    toggleMenu(popover, "closed");
    expect(app.live.readTopics()).toContain("mcpServer");
    app.world.servers = app.world.servers.map((server) =>
      server.id === NOTION.id ? { ...server, status: "ready" } : server,
    );
    act(() => {
      app.live.pushInvalidation("mcpServer", [NOTION.id]);
    });
    await within(dialog).findByText("ready · 2 tools");
  });

  it("cancels a waiting browser sign-in and ignores late callback when the server is deleted or moved onto a Connection", async () => {
    for (const [change, words] of [
      [
        (app: { world: { servers: McpServer[] } }) => {
          app.world.servers = [];
        },
        "notion was removed.",
      ],
      [
        (app: { world: { servers: McpServer[] } }) => {
          app.world.servers = app.world.servers.map((server) =>
            buildServer(server.id, "notion", LINEAR_CONNECTION),
          );
        },
        "notion is reached with a Connection now.",
      ],
    ] as const) {
      const returns: ((outcome: { _tag: "received"; callbackQuery: string }) => void)[] = [];
      const signInReturn = {
        listen: vi.fn(() =>
          Promise.resolve({
            _tag: "listening",
            listenerId: "l-1",
            redirectUri: "http://127.0.0.1:4937/callback",
          } as const),
        ),
        wait: vi.fn(
          () =>
            new Promise<{ _tag: "received"; callbackQuery: string }>((resolve) => {
              returns.push(resolve);
            }),
        ),
        cancel: vi.fn(() => Promise.resolve(undefined)),
      };
      const signedOut = {
        ...NOTION,
        status: "needs-sign-in",
        source: { ...NOTION.source, signIn: "none", signInOffered: "oauth" },
      } as McpServer;
      const app = await openComposerApp(`/?project=${WEBSHOP.id}`, {
        servers: [signedOut],
        signInReturn,
      });
      const popover = await openServersSubmenu();
      fireEvent.click(within(popover).getByRole("button", { name: "Sign in…", hidden: true }));
      const dialog = await screen.findByRole("dialog", { name: "Sign in to notion" });
      await userEvent.click(
        within(dialog).getByRole("button", { name: "Sign in with your browser" }),
      );
      await within(dialog).findByText("Sign in through your browser");

      change(app);
      act(() => {
        app.live.pushInvalidation("mcpServer", [NOTION.id]);
      });
      await within(dialog).findByText(words);
      await act(async () => {
        returns[0]!({ _tag: "received", callbackQuery: "code=the-code&state=abc123" });
        await Promise.resolve();
      });

      expect(signInReturn.cancel).toHaveBeenCalledWith({ listenerId: "l-1" });
      expect(findCalls(app.calls, "POST", `${SERVER_LIST}/${NOTION.id}/sign-in/finish`)).toEqual(
        [],
      );
      cleanup();
    }
  });

  it("disables Attach while keeping MCP servers editable in answer mode and on non-resumable exited threads", async () => {
    const asking: ThreadRecords = withServers(
      {
        ...THREAD_FIXTURES.waiting,
        session: {
          ...THREAD_FIXTURES.waiting.session,
          openRequests: [
            {
              requestId: "req-2",
              itemId: "tool-2",
              kind: "question",
              detail: {
                questions: [
                  {
                    question: "Which storage?",
                    header: "Storage",
                    options: [],
                    multiSelect: false,
                  },
                ],
              },
            },
          ],
        },
      },
      [LINEAR],
    );
    await openComposerApp(`/threads/${asking.session.id}`, { thread: asking, servers: [LINEAR] });
    const askPopover = await findPlusPopover();
    toggleMenu(askPopover, "open");
    expect(
      within(askPopover)
        .getByRole("menuitem", { name: "Attach an image", hidden: true })
        .getAttribute("aria-disabled"),
    ).toBe("true");
    fireEvent.click(
      within(askPopover).getByRole("menuitem", { name: /^MCP servers/, hidden: true }),
    );
    await within(askPopover).findByRole("group", { name: "Servers of this thread", hidden: true });
    cleanup();

    const exited = withServers(
      {
        ...THREAD_FIXTURES.finished,
        session: {
          ...THREAD_FIXTURES.finished.session,
          status: "exited",
          resumable: false,
          nativeSessionId: null,
          exitedAt: "2026-09-10T09:04:00.000Z",
        },
      },
      [LINEAR],
    );
    const { calls } = await openComposerApp(`/threads/${exited.session.id}`, {
      thread: exited,
      servers: [SENTRY_WORK, LINEAR],
    });
    const exitPopover = await findPlusPopover();
    toggleMenu(exitPopover, "open");
    expect(
      within(exitPopover)
        .getByRole("menuitem", { name: "Attach an image", hidden: true })
        .getAttribute("aria-disabled"),
    ).toBe("true");
    await openServersSubmenu();
    fireEvent.click(findSwitch("sentry"));
    await waitFor(() => {
      expect(readListWrites(calls, exited.session.id)).toHaveLength(1);
    });
  });
});

const buildForbiddenBody = (message: string) => ({
  error: { code: "forbidden", message, details: { grant: "mcp.manage" } },
});

describe("the + menu's writes that end badly", () => {
  const REFUSAL = "This session needs the grant mcp.manage.";

  it("disables switches when post-write session reread fails and recovers once a refetch succeeds", async () => {
    const thread = threadWith([LINEAR]);
    const sessionPath = `GET /api/v1/sessions/${thread.session.id}`;
    let failing = false;
    let readSession: () => Session = () => thread.session;
    const { calls, context, ...rest } = await openComposerApp(`/threads/${thread.session.id}`, {
      thread,
      servers: [SENTRY_WORK, LINEAR],
      handlers: {
        [sessionPath]: () =>
          failing
            ? { status: 500, body: buildErrorBody("internal", "The controller fell over.") }
            : { body: readSession() },
      },
    });
    readSession = rest.readSession;
    const popover = await openServersSubmenu();

    failing = true;
    fireEvent.click(findSwitch("sentry"));

    const note = await within(popover).findByRole("alert", { hidden: true });
    expect(note.textContent).toBe("Saved, but the list could not be read again.");
    expect(findSwitch("linear").getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(findSwitch("linear"));
    expect(readListWrites(calls, thread.session.id)).toHaveLength(1);

    failing = false;
    await act(() =>
      context.queryClient.invalidateQueries({ queryKey: queryKeys.session(thread.session.id) }),
    );
    await waitFor(() => {
      expect(findSwitch("linear").getAttribute("aria-disabled")).toBe("false");
    });
    expect(findSwitch("sentry").getAttribute("aria-checked")).toBe("true");
    expect(within(popover).queryByRole("alert", { hidden: true })).toBeNull();
  });

  it("shows a refusal (even if it arrives after close) and preserves it across menu reopen and picker handoff", async () => {
    const thread = threadWith([LINEAR]);
    const held = holdAnswer();
    const { calls } = await openComposerApp(`/threads/${thread.session.id}`, {
      thread,
      servers: [SENTRY_WORK, LINEAR, ...buildManyServers(9)],
      handlers: { [`PATCH /api/v1/sessions/${thread.session.id}`]: held.handler },
    });
    const popover = await openServersSubmenu();
    fireEvent.click(findSwitch("sentry"));
    await waitFor(() => {
      expect(findSwitch("linear").getAttribute("aria-disabled")).toBe("true");
    });
    toggleMenu(popover, "closed");

    held.answer({ status: 403, body: buildForbiddenBody(REFUSAL) });
    await openServersSubmenu();
    expect((await within(popover).findByRole("alert", { hidden: true })).textContent).toBe(REFUSAL);
    expect(findSwitch("sentry").getAttribute("aria-checked")).toBe("false");

    // Handoff to picker and back preserves the refusal without another write.
    fireEvent.click(
      within(popover).getByRole("menuitem", { name: /more servers?…$/, hidden: true }),
    );
    const picker = await screen.findByRole("dialog", { name: "MCP servers of this thread" });
    toggleMenu(popover, "closed");
    expect((await within(picker).findByRole("alert")).textContent).toBe(REFUSAL);

    fireEvent.click(within(picker).getByRole("button", { name: "Done" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "MCP servers of this thread" })).toBeNull();
    });
    await openServersSubmenu();
    expect((await within(popover).findByRole("alert", { hidden: true })).textContent).toBe(REFUSAL);
    expect(readListWrites(calls, thread.session.id)).toHaveLength(1);
  });

  it("keeps the picker's rows, account choice and way back off while a write runs, and ignores presses on them", async () => {
    const thread = threadWith([SENTRY_WORK]);
    const held = holdAnswer();
    const { calls } = await openComposerApp(`/threads/${thread.session.id}`, {
      thread,
      servers: [SENTRY_WORK, SENTRY_HOBBY, LINEAR, ...buildManyServers(9)],
      projects: [webshopWith([LINEAR_ID]), OPS],
      holdWrite: held.handler,
    });
    const popover = await openServersSubmenu();
    fireEvent.click(
      within(popover).getByRole("menuitem", { name: /more servers?…$/, hidden: true }),
    );
    const picker = await screen.findByRole("dialog", { name: "MCP servers of this thread" });
    const account = () =>
      within(picker).getByRole<HTMLSelectElement>("combobox", { name: "Account of sentry" });
    const wayBack = () => within(picker).getByRole("button", { name: "Back to webshop's list" });
    const linear = () => within(picker).getByRole("checkbox", { name: /linear/ });

    fireEvent.change(account(), { target: { value: SENTRY_HOBBY_ID } });

    await waitFor(() => {
      expect(account().getAttribute("aria-disabled")).toBe("true");
    });
    expect(linear().getAttribute("aria-disabled")).toBe("true");
    expect(wayBack().getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(linear());
    fireEvent.click(wayBack());
    expect(readListWrites(calls, thread.session.id)).toHaveLength(1);

    held.answer({ body: {} });
    await waitFor(() => {
      expect(wayBack().getAttribute("aria-disabled")).toBe("false");
    });
    expect(readListWrites(calls, thread.session.id)).toHaveLength(1);
  });
});
