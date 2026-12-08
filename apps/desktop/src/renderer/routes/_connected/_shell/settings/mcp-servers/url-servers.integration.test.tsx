/**
 * Tests the servers added by URL in Settings > MCP servers against the stubbed
 * controller: the group "Added by URL", the Add by URL dialog (a server that
 * needs no sign-in, the token step, each refusal and its button), the Replace
 * dialog with one candidate and with several, and the page of such a server
 * (its chips, the Sign-in row, the band's button and "Replace token…").
 * The thread's "Sign in…" is tested beside the thread's lines
 * (`mcp-lines.integration.test.tsx`, `plus-menu.integration.test.tsx`).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ADDRESS_FIELD_HINT } from "@hercule/client-core/mcp-servers";
import { readAuthorizationState } from "@hercule/contract";
import { forgetLastSettingsSection } from "../../../../../app/last-settings-section";
import {
  buildUrlServer,
  DOCS,
  DOCS_ID,
  NOTION,
  NOTION_ID,
  SENTRY_HOBBY_CONNECTION,
  SENTRY_WORK,
  SENTRY_WORK_ID,
} from "../../../../../screens/settings/mcp-servers/mcp-servers.testing";
import {
  findCalls,
  findRow,
  openList,
  openPage,
  readCells,
  SERVER_LIST_PATH,
  type McpWorld,
  type OpenedMcpApp,
} from "../../../../../screens/settings/mcp-servers/mcp-world.testing";

// The Office draws a 3D scene, which jsdom cannot, so a stub stands in for it.
vi.mock("../../../../../office/office-screen", () => ({ OfficeScreen: () => <p>The Office</p> }));

afterEach(forgetLastSettingsSection);

/** Lets everything that waits on a promise that already settled run. No time passes. */
const flushTasks = (): Promise<void> =>
  new Promise((done) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      done();
    };
    port2.postMessage(null);
  });

/** The id the stubbed controller gives the first server a test creates. */
const CREATED_ID = "01a06d02-8300-7000-8000-000000000001";
const DOCS_URL = "https://mcp.docs.example/mcp";
const TOKEN = "abcd1234efgh5678";

const SENTRY_ADDRESS = "https://mcp.sentry.example/mcp";
const SENTRY_DOCS_ID = "01a06d02-8200-7000-8000-000000000013";
const SENTRY_NOTES_ID = "01a06d02-8200-7000-8000-000000000014";
const SENTRY_DOCS = buildUrlServer(SENTRY_DOCS_ID, "sentrydocs", SENTRY_ADDRESS);
const SENTRY_NOTES = buildUrlServer(SENTRY_NOTES_ID, "sentrynotes", `${SENTRY_ADDRESS}/notes`);

/** Changes the server `id` in the controller's world and pushes the change, as the controller does when a check ends. */
const finishCheck = (
  app: OpenedMcpApp,
  id: string,
  change: Parameters<typeof buildUrlServer>[3],
): void => {
  app.world.servers = app.world.servers.map((server) =>
    server.id === id ? { ...server, ...change } : server,
  );
  act(() => {
    app.live.pushInvalidation("mcpServer", [id]);
  });
};

const READY = { status: "ready", statusDetail: null, checkedAt: DOCS.checkedAt } as const;

/** Presses "Add by URL" and returns the dialog it opens. */
const openAddDialog = async (): Promise<HTMLElement> => {
  await userEvent.click(screen.getByRole("button", { name: "Add by URL" }));
  return screen.findByRole("dialog", { name: "Add an MCP server" });
};

/** Types `address` in the open dialog's Address field and presses "Check server". */
const checkAddress = async (dialog: HTMLElement, address: string): Promise<void> => {
  await userEvent.type(within(dialog).getByLabelText("Address"), address);
  await userEvent.click(within(dialog).getByRole("button", { name: "Check server" }));
};

describe("Settings > MCP servers, the group Added by URL", () => {
  it("lists URL servers under their own heading and toggles them via PATCH", async () => {
    const { world, calls } = await openList({
      servers: [SENTRY_WORK, { ...DOCS, status: "needs-sign-in", statusDetail: "401" }, NOTION],
    });

    expect(screen.getByRole("heading", { name: "Added by URL" })).toBeTruthy();
    expect(readCells(findRow("docs")).slice(1, 4)).toEqual([
      `docs${DOCS_URL} · 2 tools`,
      "needs sign-in",
      "None",
    ]);
    expect(findRow("docs").querySelector("a")?.getAttribute("href")).toBe(
      `/settings/mcp-servers/${DOCS_ID}`,
    );

    const toggle = within(findRow("docs")).getByRole("switch", { name: "Offer docs to threads" });
    await userEvent.click(toggle);
    await waitFor(() => {
      expect(world.servers.find((s) => s.id === DOCS_ID)!.enabled).toBe(false);
    });
    expect(findCalls(calls, "PATCH", `${SERVER_LIST_PATH}/${DOCS_ID}`).map((c) => c.body)).toEqual([
      { enabled: false },
    ]);
  });

  it("says None added when no URL servers exist and still offers Add by URL", async () => {
    await openList({ servers: [SENTRY_WORK] });

    expect(screen.getByText("None added")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add by URL" })).toBeTruthy();
  });
});

describe("Add by URL", () => {
  it("creates a server that needs no sign-in, lists its tools on ready, and opens its page", async () => {
    const app = await openList({ servers: [] });
    const dialog = await openAddDialog();

    await userEvent.type(within(dialog).getByLabelText("Address"), DOCS_URL);
    expect(within(dialog).getByText(ADDRESS_FIELD_HINT)).toBeTruthy();
    expect(within(dialog).getByLabelText<HTMLInputElement>("Name").value).toBe("docs");
    await userEvent.click(within(dialog).getByRole("button", { name: "Check server" }));

    await within(dialog).findByText("Asking mcp.docs.example for its tools…");
    expect(findCalls(app.calls, "POST", SERVER_LIST_PATH).map((call) => call.body)).toEqual([
      { source: { kind: "url", url: DOCS_URL } },
    ]);
    finishCheck(app, CREATED_ID, { ...READY, tools: DOCS.tools });

    await within(dialog).findByText("ready · 2 tools");
    await userEvent.click(within(dialog).getByRole("button", { name: "Open docs" }));
    await waitFor(() => {
      expect(app.router.state.location.pathname).toBe(`/settings/mcp-servers/${CREATED_ID}`);
    });
  });

  it("validates token locally, discards a refused token, and finishes with a valid token", async () => {
    const app = await openList({ servers: [] });
    const dialog = await openAddDialog();
    await checkAddress(dialog, DOCS_URL);
    await within(dialog).findByText("Asking mcp.docs.example for its tools…");

    finishCheck(app, CREATED_ID, {
      status: "needs-sign-in",
      statusDetail: "401",
      source: { kind: "url", url: DOCS_URL, signIn: "none", signInOffered: "token" },
    });

    await within(dialog).findByText("This server needs a token.");
    await userEvent.type(within(dialog).getByLabelText("Token"), "short");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save token" }));
    expect((await within(dialog).findByRole("alert")).textContent).toMatch(
      /at least 8 printable characters/,
    );
    expect(app.world.tokens).toEqual([]);

    await userEvent.clear(within(dialog).getByLabelText("Token"));
    await userEvent.type(within(dialog).getByLabelText("Token"), TOKEN);
    await userEvent.click(within(dialog).getByRole("button", { name: "Save token" }));
    await waitFor(() => {
      expect(app.world.tokens).toEqual([{ id: CREATED_ID, token: TOKEN }]);
    });

    finishCheck(app, CREATED_ID, {
      status: "needs-sign-in",
      statusDetail: "docs.example refused the token (401).",
    });
    expect((await within(dialog).findByRole("alert")).textContent).toBe(
      "docs.example refused the token (401).",
    );
    expect(within(dialog).getByLabelText<HTMLInputElement>("Token").value).toBe("");
    expect(dialog.innerHTML).not.toContain(TOKEN);

    await userEvent.type(within(dialog).getByLabelText("Token"), "a-second-token-1");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save token" }));
    await waitFor(() => {
      expect(app.world.tokens).toHaveLength(2);
    });
    finishCheck(app, CREATED_ID, { ...READY, tools: DOCS.tools });
    await within(dialog).findByText("ready · 2 tools");
  });

  it("reports an unreachable check and checks again from the dialog", async () => {
    const app = await openList({ servers: [] });
    const dialog = await openAddDialog();
    await checkAddress(dialog, DOCS_URL);
    await within(dialog).findByText("Asking mcp.docs.example for its tools…");

    finishCheck(app, CREATED_ID, {
      status: "unreachable",
      statusDetail: "No answer in 10 seconds.",
    });

    await within(dialog).findByText("mcp.docs.example could not be reached.");
    await userEvent.click(within(dialog).getByRole("button", { name: "Check now" }));
    await waitFor(() => {
      expect(app.world.checked).toEqual([CREATED_ID]);
    });
    await within(dialog).findByText("Asking mcp.docs.example for its tools…");
  });

  it("refuses a duplicate address with a link to the existing server", async () => {
    const app = await openList({ servers: [DOCS] });
    const dialog = await openAddDialog();

    await checkAddress(dialog, DOCS_URL);
    await waitFor(() => {
      expect(dialog.textContent).toContain("You added this server before, as docs.");
    });
    await userEvent.click(within(dialog).getByRole("button", { name: "Open docs" }));
    await waitFor(() => {
      expect(app.router.state.location.pathname).toBe(`/settings/mcp-servers/${DOCS_ID}`);
    });
  });

  it("refuses a plugin-offered address and directs to Settings > Connections when unconnected", async () => {
    const app = await openList({
      servers: [],
      connections: [],
      handlers: {
        [`POST ${SERVER_LIST_PATH}`]: {
          status: 409,
          body: {
            error: {
              code: "conflict",
              message: "The Sentry plugin offers this server.",
              details: {
                reason: "mcp-server-on-plugin-origin",
                contributionId: "sentry/sentry",
                connectionId: null,
                pluginState: "active",
              },
            },
          },
        },
      },
    });
    const dialog = await openAddDialog();
    await checkAddress(dialog, SENTRY_ADDRESS);

    await within(dialog).findByText(/Connect Sentry first in Settings > Connections/);
    await userEvent.click(within(dialog).getByRole("button", { name: "Open Connections" }));
    await waitFor(() => {
      expect(app.router.state.location.pathname).toBe("/settings/connections");
    });
  });
});

describe("Replace", () => {
  it("confirms replacing one URL server on a plugin address, and migrates it with one PATCH", async () => {
    const app = await openList({ servers: [SENTRY_WORK, SENTRY_DOCS] });

    await userEvent.click(
      within(findRow("sentry hobby")).getByRole("switch", {
        name: "Offer sentry hobby to threads",
      }),
    );

    const dialog = await screen.findByRole("dialog", {
      name: "Replace the sentrydocs server you added?",
    });
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(findCalls(app.calls, "PATCH", `${SERVER_LIST_PATH}/${SENTRY_DOCS_ID}`)).toEqual([]);

    await userEvent.click(within(dialog).getByRole("button", { name: "Replace" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(
      findCalls(app.calls, "PATCH", `${SERVER_LIST_PATH}/${SENTRY_DOCS_ID}`).map(
        (call) => call.body,
      ),
    ).toEqual([
      {
        source: {
          kind: "plugin",
          contributionId: "sentry/sentry",
          connectionId: SENTRY_HOBBY_CONNECTION.id,
        },
        enabled: true,
      },
    ]);
    await waitFor(() => {
      expect(screen.getByText("None added")).toBeTruthy();
    });
  });

  it("lets the user choose among several URL servers, and shows a 409 conflict if the Connection already has one", async () => {
    let failConflict = true;
    await openList({
      servers: [SENTRY_WORK, SENTRY_DOCS, SENTRY_NOTES],
      handlers: {
        [`PATCH ${SERVER_LIST_PATH}/${SENTRY_NOTES_ID}`]: () => {
          if (failConflict) {
            failConflict = false;
            return {
              status: 409,
              body: {
                error: {
                  code: "conflict",
                  message: "This Connection has a server already.",
                  details: { reason: "mcp-server-exists", mcpServerId: SENTRY_WORK_ID },
                },
              },
            };
          }
          return {
            body: {
              ...SENTRY_NOTES,
              source: {
                kind: "plugin",
                contributionId: "sentry/sentry",
                connectionId: SENTRY_HOBBY_CONNECTION.id,
              },
            },
          };
        },
      },
    });
    await userEvent.click(
      within(findRow("sentry hobby")).getByRole("switch", {
        name: "Offer sentry hobby to threads",
      }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Which server do you replace?" });
    expect(
      within(dialog).getByRole("button", { name: "Replace" }).getAttribute("aria-disabled"),
    ).toBe("true");

    await userEvent.click(within(dialog).getByRole("radio", { name: /sentrynotes/ }));
    await screen.findByRole("dialog", { name: "Replace the sentrynotes server you added?" });
    await userEvent.click(screen.getByRole("button", { name: "Replace" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe(
      "Nothing was replaced. This Connection has a server already.",
    );
    expect(within(dialog).getByRole("button", { name: "Open sentry" })).toBeTruthy();
  });
});

describe("the page of a server added by URL", () => {
  it("replaces the token of a token-authenticated server from the Sign-in row", async () => {
    const app = await openPage(NOTION);
    const server = screen.getByRole("heading", { level: 2, name: "Server" }).closest("section")!;
    expect(within(server).queryByText("Connection")).toBeNull();
    expect(within(server).getByText("A token")).toBeTruthy();

    await userEvent.click(within(server).getByRole("button", { name: "Replace token…" }));
    const dialog = await screen.findByRole("dialog", { name: "Replace the token of notion" });
    await userEvent.type(within(dialog).getByLabelText("Token"), TOKEN);
    await userEvent.click(within(dialog).getByRole("button", { name: "Save token" }));

    await waitFor(() => {
      expect(app.world.tokens).toEqual([{ id: NOTION_ID, token: TOKEN }]);
    });
    await within(dialog).findByText("Asking mcp.notion.example for its tools…");
    finishCheck(app, NOTION_ID, READY);
    await within(dialog).findByText("ready · 2 tools");
    await userEvent.click(within(dialog).getByRole("button", { name: "Done" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  });

  it("opens Sign in… from the band when token sign-in is needed, and handles moving to a Connection", async () => {
    const app = await openPage({
      ...NOTION,
      status: "needs-sign-in",
      statusDetail: "notion.example refused the token (401).",
    });
    const band = document.querySelector<HTMLElement>(".mcp-band")!;
    const server = screen.getByRole("heading", { level: 2, name: "Server" }).closest("section")!;
    expect(within(server).queryByRole("button", { name: "Replace token…" })).toBeNull();

    await userEvent.click(within(band).getByRole("button", { name: "Sign in…" }));
    const dialog = await screen.findByRole("dialog", { name: "Sign in to notion" });

    finishCheck(app, NOTION_ID, {
      ...READY,
      enabled: true,
      source: {
        kind: "plugin",
        contributionId: "sentry/sentry",
        connectionId: SENTRY_HOBBY_CONNECTION.id,
      },
    });
    await within(dialog).findByText(/is reached with a Connection now/);
  });

  it("shows Sign in again… for an OAuth URL server and opens the browser-first sign-in dialog", async () => {
    await openPage({
      ...DOCS,
      source: { kind: "url", url: DOCS_URL, signIn: "oauth", signInOffered: "oauth" },
    });
    const server = screen.getByRole("heading", { level: 2, name: "Server" }).closest("section")!;
    expect(within(server).getByText("OAuth")).toBeTruthy();

    await userEvent.click(within(server).getByRole("button", { name: "Sign in again…" }));
    const dialog = await screen.findByRole("dialog", { name: "Sign in to docs" });
    expect(within(dialog).getByRole("button", { name: "Sign in with your browser" })).toBeTruthy();
    expect(within(dialog).queryByLabelText("Token")).toBeNull();
  });
});

/** Returns the address the fake controller's `startSignIn` answered for `serverId`, which the browser opens. */
const readAuthorizationUrl = (app: { readonly world: McpWorld }, serverId = DOCS_ID): string =>
  app.world.signIns.get(serverId)!.authorizationUrl;

/** Returns what the browser comes back with after the sign-in that waits on `serverId`: a code and its `state`. */
const buildCallbackQuery = (app: { readonly world: McpWorld }, serverId = DOCS_ID): string =>
  `code=the-code&state=${app.world.signIns.get(serverId)!.state}`;

type ReturnOutcome =
  | { readonly _tag: "received"; readonly callbackQuery: string }
  | { readonly _tag: "cancelled" }
  | { readonly _tag: "timed-out" };

/**
 * Plays main's `signInReturn`: a listener on `redirectUri` (or none when
 * `listens` is false), whose waits the test settles with `comeBack`, or that
 * the browser has come back to already when `returnsAtOnce` is true. The
 * browser's return carries the `state` of the authorization address the wait
 * was given, as a real browser's does.
 */
const buildSignInReturn = (listens = true, returnsAtOnce = false) => {
  const waits: ((outcome: ReturnOutcome) => void)[] = [];
  const callbackQueries: string[] = [];
  return {
    waits,
    callbackQueries,
    /** Settles the first wait with the browser's return. */
    comeBack: () => waits[0]!({ _tag: "received", callbackQuery: callbackQueries[0]! }),
    listen: vi.fn(() =>
      Promise.resolve(
        listens
          ? ({
              _tag: "listening",
              listenerId: "l-1",
              redirectUri: "http://127.0.0.1:4937/callback",
            } as const)
          : ({ _tag: "unavailable" } as const),
      ),
    ),
    wait: vi.fn(
      ({ authorizationUrl }: { readonly listenerId: string; readonly authorizationUrl: string }) =>
        new Promise<ReturnOutcome>((resolve) => {
          const callbackQuery = `code=the-code&state=${readAuthorizationState(authorizationUrl)}`;
          callbackQueries.push(callbackQuery);
          if (returnsAtOnce) resolve({ _tag: "received", callbackQuery });
          else waits.push(resolve);
        }),
    ),
    cancel: vi.fn(() => Promise.resolve(undefined)),
  };
};

/** Opens the page of a server added by URL that needs sign-in through the browser, and its dialog at the first step. */
const openSignInDialog = async (
  signInReturn: ReturnType<typeof buildSignInReturn>,
  openLink?: (
    url: string,
  ) => Promise<
    { readonly _tag: "Opened" } | { readonly _tag: "NotOpened"; readonly reason: string }
  >,
) => {
  const app = await openPage(
    {
      ...DOCS,
      status: "needs-sign-in",
      source: { kind: "url", url: DOCS_URL, signIn: "none", signInOffered: "oauth" },
    },
    {
      signInReturn,
      ...(openLink === undefined ? {} : { openLink }),
    },
  );
  const band = document.querySelector<HTMLElement>(".mcp-band")!;
  await userEvent.click(within(band).getByRole("button", { name: "Sign in…" }));
  const dialog = await screen.findByRole("dialog", { name: "Sign in to docs" });
  return { app, dialog };
};

describe("Signing in to a server added by URL through the browser", () => {
  it("listens first, shows approval host, opens browser on press, and finishes to ready", async () => {
    const signInReturn = buildSignInReturn();
    const { app, dialog } = await openSignInDialog(signInReturn);

    await userEvent.click(
      within(dialog).getByRole("button", { name: "Sign in with your browser" }),
    );
    await within(dialog).findByText("Sign in through your browser");
    expect(within(dialog).getByText("You will approve on auth.mcp.docs.example.")).toBeTruthy();
    expect(
      findCalls(app.calls, "POST", `${SERVER_LIST_PATH}/${DOCS_ID}/sign-in`).map((c) => c.body),
    ).toEqual([{ redirectUri: "http://127.0.0.1:4937/callback" }]);
    expect(app.openedLinks).toEqual([]);

    const open = within(dialog).getByRole("button", { name: "Open the browser" });
    expect(document.activeElement).toBe(open);
    await userEvent.click(open);
    await waitFor(() => {
      expect(app.openedLinks).toEqual([readAuthorizationUrl(app)]);
    });
    await within(dialog).findByText("Finish in your browser");

    await act(async () => {
      signInReturn.comeBack();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(
        findCalls(app.calls, "POST", `${SERVER_LIST_PATH}/${DOCS_ID}/sign-in/finish`).map(
          (c) => c.body,
        ),
      ).toEqual([{ callbackQuery: signInReturn.callbackQueries[0] }]);
    });
    finishCheck(app, DOCS_ID, READY);
    await within(dialog).findByText("ready · 2 tools");
  });

  it("reports browser open failure and timeout, and restarts on Start again", async () => {
    const signInReturn = buildSignInReturn();
    const { dialog } = await openSignInDialog(signInReturn, () =>
      Promise.resolve({
        _tag: "NotOpened",
        reason: "The system could not open your default browser.",
      }),
    );

    await userEvent.click(
      within(dialog).getByRole("button", { name: "Sign in with your browser" }),
    );
    await userEvent.click(await within(dialog).findByRole("button", { name: "Open the browser" }));
    expect((await within(dialog).findByRole("alert")).textContent).toContain(
      "The system could not open your default browser.",
    );

    await act(async () => {
      signInReturn.waits[0]!({ _tag: "timed-out" });
      await Promise.resolve();
    });
    await within(dialog).findByText(
      "The browser did not come back within 10 minutes. Start again.",
    );
    await userEvent.click(within(dialog).getByRole("button", { name: "Start again" }));
    await within(dialog).findByText("Sign in through your browser");
    expect(signInReturn.listen).toHaveBeenCalledTimes(2);
  });

  it("cancels the listener immediately on Esc before close event so a queued return finishes nothing", async () => {
    const signInReturn = buildSignInReturn();
    const { app, dialog } = await openSignInDialog(signInReturn);
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Sign in with your browser" }),
    );
    await within(dialog).findByText("Sign in through your browser");

    // oxlint-disable-next-line typescript/unbound-method
    const close = HTMLDialogElement.prototype.close;
    let closed = false;
    HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
      closed = true;
      this.open = false;
    };
    try {
      await act(async () => {
        fireEvent(dialog, new Event("cancel", { cancelable: true }));
        signInReturn.comeBack();
        await flushTasks();
      });
      expect(closed).toBe(true);
      expect(signInReturn.cancel).toHaveBeenCalledWith({ listenerId: "l-1" });
      expect(findCalls(app.calls, "POST", `${SERVER_LIST_PATH}/${DOCS_ID}/sign-in/finish`)).toEqual(
        [],
      );
      act(() => {
        dialog.dispatchEvent(new Event("close"));
      });
    } finally {
      HTMLDialogElement.prototype.close = close;
    }

    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  });

  it("supports pasting the browser's return address and cancels the listener", async () => {
    const signInReturn = buildSignInReturn();
    const { app, dialog } = await openSignInDialog(signInReturn);
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Sign in with your browser" }),
    );
    await userEvent.click(await within(dialog).findByRole("button", { name: "Open the browser" }));
    await userEvent.click(
      await within(dialog).findByRole("button", { name: "Paste the browser's address…" }),
    );
    const pasted = `http://127.0.0.1:4937/callback?${buildCallbackQuery(app)}`;
    await userEvent.type(within(dialog).getByLabelText("Address the browser ended on"), pasted);
    await userEvent.click(within(dialog).getByRole("button", { name: "Finish sign-in" }));

    await waitFor(() => {
      expect(
        findCalls(app.calls, "POST", `${SERVER_LIST_PATH}/${DOCS_ID}/sign-in/finish`).map(
          (c) => c.body,
        ),
      ).toEqual([{ callbackQuery: pasted }]);
    });
    expect(signInReturn.cancel).toHaveBeenCalledWith({ listenerId: "l-1" });
  });

  it("signs in a server the Add dialog just created, and ends on the new server's footer", async () => {
    const signInReturn = buildSignInReturn();
    const app = await openList({ servers: [], signInReturn });
    const dialog = await openAddDialog();
    await checkAddress(dialog, DOCS_URL);
    await within(dialog).findByText("Asking mcp.docs.example for its tools…");
    finishCheck(app, CREATED_ID, {
      status: "needs-sign-in",
      source: { kind: "url", url: DOCS_URL, signIn: "none", signInOffered: "oauth" },
    });

    await userEvent.click(
      await within(dialog).findByRole("button", { name: "Sign in with your browser" }),
    );
    await within(dialog).findByText("Sign in through your browser");
    await act(async () => {
      signInReturn.comeBack();
      await Promise.resolve();
    });
    await within(dialog).findByText("Asking mcp.docs.example for its tools…");
    finishCheck(app, CREATED_ID, { ...READY, tools: DOCS.tools });

    await within(dialog).findByText("ready · 2 tools");
    expect(within(dialog).getByRole("button", { name: "Open docs" })).toBeTruthy();
  });
});
