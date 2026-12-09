/**
 * Tests for the servers added by URL in Settings > MCP servers: the group
 * "Added by URL", the Add by URL dialog (the check, the token step and the
 * refusals), the Replace dialog a plugin's switch opens, and a URL server's
 * page with its sign-in. The words and the rules are decided in
 * `@hercule/client-core/mcp-servers`, which has its own tests. These tests
 * drive the screens through the real app and check what the user sees and
 * what is sent to the controller.
 */
import { describe, expect, it } from "vitest";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Connection, McpServer, PluginDetail } from "@hercule/contract";
import {
  buildConnection,
  buildMcpControllerHandlers,
  buildMcpWorld,
  buildPlugin,
  type McpWorld,
} from "@hercule/client-core/mcp-servers/testing";
import {
  buildErrorBody,
  readPageText,
  renderApp,
  stubApi,
  type Call,
  type Handler,
} from "../../../../app/testing";
import { buildUrlServer } from "../../../../app/testing-mcp-servers";

const makeId = (kind: string, n: number): string =>
  `0199c0ff-${kind.repeat(4)}-7000-8000-${String(n).padStart(12, "0")}`;

const AT = "2026-11-20T09:00:00.000Z";
const TOOLS = [
  { name: "search_docs", description: "Search the documentation." },
  { name: "read_page", description: "Read one page." },
];

const SENTRY = buildPlugin("sentry", "Sentry");
const C_WORK = makeId("c", 1);
const CONNECTIONS = [buildConnection(C_WORK, "sentry/sentry", "work", "acct:work")];
const SENTRY_CONTRIBUTION = "sentry/sentry";

const S_DOCS = buildUrlServer(makeId("5", 1), "docs", "https://docs.acme.example/mcp");
const S_WIKI = buildUrlServer(makeId("5", 2), "wiki", "https://mcp.wiki.example/mcp", {
  status: "needs-sign-in",
  statusDetail: "The server asked for a sign-in",
  source: {
    kind: "url",
    url: "https://mcp.wiki.example/mcp",
    signIn: "none",
    signInOffered: "oauth",
  },
});
/** Two servers added by hand on the address the Sentry plugin offers. */
const S_HAND = buildUrlServer(makeId("5", 3), "sentry_hand", "https://mcp.sentry.example/mcp");
const S_HAND_TWO = buildUrlServer(
  makeId("5", 4),
  "sentry_two",
  "https://mcp.sentry.example/v2/mcp",
);
/** The server the stub controller creates for Add by URL. */
const NEW_ID = makeId("5", 90);
/** A server another client puts on the Sentry Connection while the user decides. */
const WINNER_ID = makeId("5", 91);

const P_WEBSHOP = makeId("a", 1);

/** What the stub controller holds. A test changes it to play a change made elsewhere. */
type World = McpWorld;

const buildWorld = (
  servers: readonly McpServer[],
  overrides: { plugins?: PluginDetail[]; connections?: Connection[] } = {},
): World =>
  buildMcpWorld({
    servers,
    projects: [],
    plugins: [SENTRY],
    connections: CONNECTIONS,
    ...overrides,
  });

const conflict = (message: string, details: unknown) => ({
  status: 409,
  body: { error: { code: "conflict", message, details } },
});

const replaceInWorld = (world: World, id: string, change: (server: McpServer) => McpServer) => {
  const index = world.servers.findIndex((server) => server.id === id);
  world.servers[index] = change(world.servers[index]!);
  return world.servers[index];
};

/** Builds the record `mcpServer.create` makes for `url`: still being checked. */
const buildCreated = (url: string, name: string): McpServer =>
  buildUrlServer(NEW_ID, name, url, { status: "checking", checkedAt: null, tools: [] });

/**
 * Returns the address the browser ends on after the user approves the sign-in
 * of the wiki server that waits in `world`: its redirect address, with a code
 * and the sign-in's `state`.
 */
const buildReturnAddress = (world: World): string => {
  const { redirectUri, state } = world.signIns.get(S_WIKI.id)!;
  return `${redirectUri}?code=the-code&state=${state}`;
};

/** Builds a stub controller over `world` that accepts the writes of these screens and applies them to `world`. */
const buildController = (
  world: World,
  extra: Readonly<Record<string, Handler>> = {},
): Readonly<Record<string, Handler>> => {
  const handlers: Record<string, Handler> = {
    // The fake serves the token and the sign-in; the handlers below answer for the rest.
    ...buildMcpControllerHandlers(world, { createdIds: [NEW_ID, WINNER_ID] }),
    "GET /api/v1/setup": { body: { complete: true } },
    "GET /api/v1/settings": {
      body: {
        controller: {},
        user: { "onboarding.completedSteps": ["timezone", "assistant"], "thread.mcpServerIds": [] },
      },
    },
    "GET /api/v1/plugins": () => ({ body: world.plugins }),
    "GET /api/v1/connections": () => ({ body: { items: world.connections } }),
    "GET /api/v1/projects": {
      body: {
        items: [
          {
            id: P_WEBSHOP,
            name: "webshop",
            mcpServerIds: [S_DOCS.id],
            createdAt: AT,
            updatedAt: AT,
          },
        ],
      },
    },
    "GET /api/v1/mcp-servers": () => ({ body: { items: world.servers } }),
    "POST /api/v1/mcp-servers": (call) => {
      const { source } = call.body as { source: { url: string } };
      const created = buildCreated(source.url, "created");
      world.servers.push(created);
      return { body: created };
    },
  };
  for (const id of [S_DOCS.id, S_WIKI.id, S_HAND.id, S_HAND_TWO.id, NEW_ID, WINNER_ID]) {
    const path = `/api/v1/mcp-servers/${id}`;
    handlers[`GET ${path}`] = () => {
      const found = world.servers.find((each) => each.id === id);
      return found === undefined
        ? { status: 404, body: buildErrorBody("not_found", "no such server") }
        : { body: found };
    };
    handlers[`PATCH ${path}`] = (call) => ({
      body: replaceInWorld(world, id, (server) => ({
        ...server,
        ...(call.body as Partial<McpServer>),
      })),
    });
    handlers[`POST ${path}/check`] = { body: {} };
  }
  return { ...handlers, ...extra };
};

const openApp = async (
  path: string,
  world: World,
  extra: Readonly<Record<string, Handler>> = {},
) => {
  const api = stubApi(buildController(world, extra));
  const app = await renderApp({ path, api: api.fetch, token: "held" });
  return { ...app, api, world };
};

const openList = (world: World, extra?: Readonly<Record<string, Handler>>) =>
  openApp("/settings/mcp-servers", world, extra);

const listWrites = (api: { readonly calls: readonly Call[] }) =>
  api.calls.filter((call) => call.method !== "GET" && !call.path.endsWith("/auth/ws-ticket"));

/** Finds the row of the group "Added by URL" or "From your Connections" whose switch is named `name`. */
const findRow = async (name: string): Promise<HTMLElement> =>
  (await screen.findByRole("switch", { name })).closest("li")!;

/** Pushes that the server `id` changed, once the screen holds the live topic. */
const pushChange = async (
  live: { topics(): readonly string[]; push(topic: string, message: unknown): void },
  id: string,
): Promise<void> => {
  await waitFor(() => {
    expect(live.topics()).toContain("mcpServer");
  });
  act(() => {
    live.push("mcpServer", { _tag: "invalidate", ids: [id], kind: "updated" });
  });
};

/** Opens the Add by URL dialog and returns it. */
const openAddDialog = async (user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> => {
  await user.click(await screen.findByRole("button", { name: "Add by URL" }));
  return screen.findByRole("dialog", { name: "Add an MCP server" });
};

describe("Settings > MCP servers > Added by URL", () => {
  it("lists each server with its whole address and tool count, its status and the projects that name it", async () => {
    await openList(buildWorld([S_WIKI, S_DOCS]));

    const docs = await findRow("Offer docs to threads");
    expect(readPageText(docs)).toContain("docs");
    expect(readPageText(docs)).toContain("https://docs.acme.example/mcp · 2 tools");
    expect(readPageText(docs)).toContain("ready");
    expect(readPageText(docs)).toContain("webshop");
    // The account of a server added by URL is its address: it is not printed beside the name.
    expect(readPageText(docs)).not.toMatch(/docs https:/);
    expect(docs.querySelector("svg")).not.toBeNull();

    const wiki = readPageText(await findRow("Offer wiki to threads"));
    expect(wiki).toContain("needs sign-in");
    expect(wiki).toContain("None");
    // Rows are ordered by name.
    expect(screen.getAllByRole("switch").map((each) => each.getAttribute("aria-label"))).toEqual([
      "Offer sentry work to threads",
      "Offer docs to threads",
      "Offer wiki to threads",
    ]);
    expect(readPageText()).toContain("Any remote MCP server, signed in once on the controller");
    expect(screen.getByRole("button", { name: "Add by URL" })).toBeTruthy();
  });

  it("switches a server added by URL with an update of its own", async () => {
    const user = userEvent.setup();
    const { api } = await openList(buildWorld([S_DOCS]));

    await user.click(within(await findRow("Offer docs to threads")).getByRole("switch"));

    await waitFor(() => {
      expect(listWrites(api).map((call) => [call.method, call.path, call.body])).toEqual([
        ["PATCH", `/api/v1/mcp-servers/${S_DOCS.id}`, { enabled: false }],
      ]);
    });
  });
});

describe("Settings > MCP servers > Add by URL", () => {
  it("suggests the name, sends only the address, and ends with the tools when no sign-in is needed", async () => {
    const user = userEvent.setup();
    const world = buildWorld([]);
    const { api, live } = await openList(world);

    const dialog = await openAddDialog(user);
    await user.type(within(dialog).getByLabelText("Address"), "https://mcp.deepwiki.example/mcp");
    expect(within(dialog).getByLabelText<HTMLInputElement>("Name").value).toBe("deepwiki");
    expect(readPageText(dialog)).toContain("Agents see its tools as mcp__tools__deepwiki__<tool>");
    // The address is shown whole everywhere, so the form says where a key goes before it is typed.
    expect(readPageText(dialog)).toContain(
      "If it needs a key, leave it out of the address: the next step asks for it in a token field.",
    );
    await user.click(within(dialog).getByRole("button", { name: "Check server" }));

    // The user did not change the suggestion, so the controller chooses the name.
    await waitFor(() => {
      expect(listWrites(api).map((call) => [call.method, call.path, call.body])).toEqual([
        [
          "POST",
          "/api/v1/mcp-servers",
          { source: { kind: "url", url: "https://mcp.deepwiki.example/mcp" } },
        ],
      ]);
    });
    await within(dialog).findByText("Asking mcp.deepwiki.example for its tools…");

    replaceInWorld(world, NEW_ID, (server) => ({
      ...server,
      name: "deepwiki",
      status: "ready",
      checkedAt: AT,
      tools: TOOLS,
    }));
    await pushChange(live, NEW_ID);

    await within(dialog).findByText(/ready · 2 tools/);
    expect(readPageText(dialog)).toContain("search_docs");
    expect(readPageText(dialog)).toContain("No project names it yet.");
    expect(within(dialog).getByRole("link", { name: "Open deepwiki" }).getAttribute("href")).toBe(
      `/settings/mcp-servers/${NEW_ID}`,
    );

    await user.click(within(dialog).getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(await findRow("Offer deepwiki to threads")).toBeTruthy();
  });

  it("asks for a token, refuses one that is too short before sending, and saves a good one", async () => {
    const user = userEvent.setup();
    const world = buildWorld([]);
    const { api, live } = await openList(world, {
      "POST /api/v1/mcp-servers": () => {
        const created = {
          ...buildCreated("https://docs.acme.example/mcp", "acme"),
          status: "needs-sign-in" as const,
          statusDetail: "The server wants a token",
          source: {
            kind: "url" as const,
            url: "https://docs.acme.example/mcp",
            signIn: "none" as const,
            signInOffered: "token" as const,
          },
        };
        world.servers.push(created);
        return { body: created };
      },
    });

    const dialog = await openAddDialog(user);
    await user.type(within(dialog).getByLabelText("Address"), "https://docs.acme.example/mcp");
    await user.click(within(dialog).getByRole("button", { name: "Check server" }));

    const field = await within(dialog).findByLabelText("Token");
    // The dialog's title does not name the server, so this step does, with its address.
    expect(readPageText(dialog)).toContain("acme");
    expect(readPageText(dialog)).toContain("https://docs.acme.example/mcp");
    expect(readPageText(dialog)).toContain("This server needs a token.");
    expect(readPageText(dialog)).toContain("Kept on the controller. It never reaches a runner.");
    expect(field.getAttribute("type")).toBe("password");

    await user.type(field, "short");
    await user.click(within(dialog).getByRole("button", { name: "Save token" }));
    expect(await within(dialog).findByText(/at least 8 printable characters/)).toBeTruthy();
    expect(listWrites(api).filter((call) => call.path.endsWith("/token"))).toHaveLength(0);

    await user.clear(field);
    await user.type(field, "abc12345-xyz");
    await user.click(within(dialog).getByRole("button", { name: "Save token" }));
    await waitFor(() => {
      expect(
        listWrites(api)
          .filter((call) => call.path.endsWith("/token"))
          .map((call) => call.body),
      ).toEqual([{ token: "abc12345-xyz" }]);
    });

    replaceInWorld(world, NEW_ID, (server) => ({
      ...server,
      status: "ready",
      statusDetail: null,
      checkedAt: AT,
      tools: TOOLS,
    }));
    await pushChange(live, NEW_ID);
    await within(dialog).findByText(/ready · 2 tools/);
    // The token lives in the form alone: it is not on the page any more.
    expect(readPageText()).not.toContain("abc12345-xyz");
    expect(within(dialog).queryByLabelText("Token")).toBeNull();
  });

  describe("the sign-in through the browser", () => {
    const WIKI_PATH = `/api/v1/mcp-servers/${S_WIKI.id}`;
    const invalidState = (reason: string, message: string) => ({
      status: 409,
      body: { error: { code: "invalid_state", message, details: { reason } } },
    });
    const signInCalls = (api: { readonly calls: readonly Call[] }, suffix: string) =>
      listWrites(api).filter((call) => call.path.endsWith(suffix));

    /** Opens the wiki page's dialog and starts the sign-in, and returns the dialog. */
    const startSignIn = async (
      user: ReturnType<typeof userEvent.setup>,
      extra: Readonly<Record<string, Handler>> = {},
      world = buildWorld([S_WIKI]),
    ) => {
      const opened = await openApp(`/settings/mcp-servers/${S_WIKI.id}`, world, extra);
      await user.click(await screen.findByRole("button", { name: "Sign in…" }));
      const dialog = await screen.findByRole("dialog", { name: "Sign in to wiki" });
      await user.click(within(dialog).getByRole("button", { name: "Sign in with your browser" }));
      await within(dialog).findByText("Sign in through your browser");
      return { ...opened, dialog };
    };

    it("starts with an address nothing listens on, names who approves, links the sign-in page, and finishes with the pasted address", async () => {
      const user = userEvent.setup();
      const world = buildWorld([S_WIKI]);
      const { api, dialog, live } = await startSignIn(user, {}, world);

      const [start] = signInCalls(api, "/sign-in");
      expect((start!.body as { redirectUri: string }).redirectUri).toMatch(
        /^http:\/\/127\.0\.0\.1:\d+\/callback$/,
      );
      expect(readPageText(dialog)).toContain("You will approve on auth.mcp.wiki.example.");
      const link = within(dialog).getByRole("link", { name: "Open the browser" });
      // The link takes the focus, so Enter opens the sign-in page.
      expect(document.activeElement).toBe(link);
      expect(link.getAttribute("href")).toBe(world.signIns.get(S_WIKI.id)!.authorizationUrl);
      expect(link.getAttribute("target")).toBe("_blank");
      expect(link.getAttribute("rel")).toContain("noopener");
      // The link is a boxed button, and the whole address is shown under it as a link too.
      expect(link.className).toContain("border-line");
      const authorizationUrl = world.signIns.get(S_WIKI.id)!.authorizationUrl;
      const addressLink = within(dialog).getByRole("link", { name: authorizationUrl });
      expect(addressLink.textContent).toBe(authorizationUrl);
      expect(addressLink.getAttribute("href")).toBe(authorizationUrl);

      const field = within(dialog).getByLabelText("Address the browser ended on");
      await user.type(field, "https://example.com/nothing");
      await user.click(within(dialog).getByRole("button", { name: "Finish sign-in" }));
      expect(await within(dialog).findByText(/That is not what the browser ended on/)).toBeTruthy();
      expect(signInCalls(api, "/sign-in/finish")).toHaveLength(0);

      await user.clear(field);
      const returned = buildReturnAddress(world);
      await user.type(field, returned);
      await user.click(within(dialog).getByRole("button", { name: "Finish sign-in" }));
      await waitFor(() => {
        expect(signInCalls(api, "/sign-in/finish").map((call) => call.body)).toEqual([
          { callbackQuery: returned },
        ]);
      });

      replaceInWorld(world, S_WIKI.id, (server) => ({
        ...server,
        status: "ready",
        statusDetail: null,
        checkedAt: AT,
        tools: TOOLS,
      }));
      await pushChange(live, S_WIKI.id);
      expect(await within(dialog).findByText(/ready · 2 tools/)).toBeTruthy();
      // Nothing of the sign-in stays on the page: not the code in its text, and not the pasted address in any field.
      expect(readPageText()).not.toContain("the-code");
      expect(
        [...document.querySelectorAll("input")].filter((input) => input.value.includes("the-code")),
      ).toEqual([]);
    });

    it("says why the controller refused a start, in its own words, and offers Start again", async () => {
      const user = userEvent.setup();
      const world = buildWorld([S_WIKI]);
      await openApp(`/settings/mcp-servers/${S_WIKI.id}`, world, {
        [`POST ${WIKI_PATH}/sign-in`]: invalidState(
          "source-unreadable",
          "The sign-in of wiki could not start: the protected resource metadata is not valid. Try again later.",
        ),
      });
      await user.click(await screen.findByRole("button", { name: "Sign in…" }));
      const dialog = await screen.findByRole("dialog", { name: "Sign in to wiki" });

      await user.click(within(dialog).getByRole("button", { name: "Sign in with your browser" }));

      expect((await within(dialog).findByRole("alert")).textContent).toBe(
        "The sign-in of wiki could not start: the protected resource metadata is not valid. Try again later.",
      );
      expect(within(dialog).getByRole("button", { name: "Start again" })).toBeTruthy();
    });
  });

  it("refuses an address that was added before, and leads to that server", async () => {
    const user = userEvent.setup();
    await openList(buildWorld([S_DOCS]), {
      "POST /api/v1/mcp-servers": conflict("That address is added already.", {
        reason: "mcp-server-exists",
        mcpServerId: S_DOCS.id,
      }),
    });

    const dialog = await openAddDialog(user);
    await user.type(within(dialog).getByLabelText("Address"), "https://docs.acme.example/mcp");
    await user.click(within(dialog).getByRole("button", { name: "Check server" }));

    const refusal = await within(dialog).findByRole("alert");
    await waitFor(() => {
      expect(readPageText(refusal)).toContain(
        "You added this server before, as docs. One address is one server.",
      );
    });
    const open = within(refusal).getByRole("link", { name: "Open docs" });
    expect(open.getAttribute("href")).toBe(`/settings/mcp-servers/${S_DOCS.id}`);

    // The refusal belongs to the address that was sent: another address clears it.
    await user.type(within(dialog).getByLabelText("Address"), "2");
    expect(within(dialog).queryByRole("alert")).toBeNull();
  });
});

describe("Settings > MCP servers > Replace", () => {
  const SENTRY_SOURCE = {
    kind: "plugin",
    contributionId: SENTRY_CONTRIBUTION,
    connectionId: C_WORK,
  };

  it("asks before it replaces the one server added by hand, then moves it onto the Connection in one write", async () => {
    const user = userEvent.setup();
    const world = buildWorld([S_HAND]);
    const { api } = await openList(world);

    await user.click(within(await findRow("Offer sentry work to threads")).getByRole("switch"));

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("heading").textContent).toBe(
      "Replace the sentry_hand server you added?",
    );
    expect(readPageText(dialog)).toContain(
      "You added https://mcp.sentry.example/mcp by hand, with a sign-in of its own. Sentry · work reaches the same server, and one address and account is one server.",
    );
    expect(readPageText(dialog)).toContain("Stays: the name and the projects that name it.");
    expect(readPageText(dialog)).toContain("Changes: it acts through the Connection.");
    expect(readPageText(dialog)).toContain("Goes: the sign-in made by hand.");
    // Asking writes nothing, and focus starts on Cancel, as a dialog that changes something does.
    expect(listWrites(api)).toHaveLength(0);
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Cancel" }));

    await user.click(within(dialog).getByRole("button", { name: "Replace" }));

    await waitFor(() => {
      expect(listWrites(api).map((call) => [call.method, call.path, call.body])).toEqual([
        ["PATCH", `/api/v1/mcp-servers/${S_HAND.id}`, { source: SENTRY_SOURCE, enabled: true }],
      ]);
    });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    // The server keeps its name and is the Connection's now: its row is switched on and the group of servers added by hand is empty.
    expect(
      (await findRow("Offer sentry_hand work to threads"))
        .querySelector("[role=switch]")!
        .getAttribute("aria-checked"),
    ).toBe("true");
    expect(await screen.findByText("None added")).toBeTruthy();
  });

  it("shows the refusal and a link to the winner when the controller says the Connection's server exists", async () => {
    const user = userEvent.setup();
    const { api } = await openList(buildWorld([S_HAND, S_DOCS]), {
      [`PATCH /api/v1/mcp-servers/${S_HAND.id}`]: conflict("Another server holds it.", {
        reason: "mcp-server-exists",
        mcpServerId: S_DOCS.id,
      }),
    });

    await user.click(within(await findRow("Offer sentry work to threads")).getByRole("switch"));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Replace" }));

    const alert = await within(dialog).findByRole("alert");
    expect(readPageText(alert)).toContain("Nothing was replaced.");
    expect(within(alert).getByRole("link", { name: "Open docs" }).getAttribute("href")).toBe(
      `/settings/mcp-servers/${S_DOCS.id}`,
    );
    expect(listWrites(api)).toHaveLength(1);
  });
});

describe("Settings > MCP servers > the page of a server added by URL", () => {
  it("shows the chips, the sign-in row and the remove words of a server added by URL", async () => {
    await openApp(`/settings/mcp-servers/${S_DOCS.id}`, buildWorld([S_DOCS]));

    const heading = await screen.findByRole("heading", { level: 2, name: /docs/ });
    // The heading names the server alone: its address is on the chip.
    expect(readPageText(heading)).toBe("docs");
    const text = readPageText();
    expect(text).toContain("Added by URL");
    expect(text).toContain("https://docs.acme.example/mcp");
    expect(text).not.toContain("plugin");
    expect(text).toContain("Sign-inA token");
    expect(screen.getByRole("button", { name: "Replace token…" })).toBeTruthy();
    expect(text).not.toContain("The sign-in it acts through");
    expect(text).toContain(
      "Deletes the server and its sign-in. Projects that name it stop naming it.",
    );
    expect(heading.querySelector("svg")).not.toBeNull();
  });

  it("replaces the token from the Sign-in row, and shows one button only while the server needs sign-in", async () => {
    const user = userEvent.setup();
    const world = buildWorld([S_DOCS]);
    const { api } = await openApp(`/settings/mcp-servers/${S_DOCS.id}`, world);

    await user.click(await screen.findByRole("button", { name: "Replace token…" }));
    const dialog = await screen.findByRole("dialog", { name: "Replace the token of docs" });
    expect(readPageText(dialog)).toContain(
      "Paste a new token. It replaces the one this server holds.",
    );
    await user.type(within(dialog).getByLabelText("Token"), "new-token-123");
    await user.click(within(dialog).getByRole("button", { name: "Save token" }));

    await waitFor(() => {
      expect(
        listWrites(api)
          .filter((call) => call.path.endsWith("/token"))
          .map((call) => call.body),
      ).toEqual([{ token: "new-token-123" }]);
    });
  });
});
