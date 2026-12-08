/**
 * Tests for Settings > MCP servers: the list with its switches and the default
 * list, one server's page, and the picker. What the words and the buttons
 * mean is decided in `@hercule/client-core/mcp-servers`, which has its own
 * tests. These tests drive the screens through the real app and check what the
 * user sees and what is sent to the controller.
 *
 * Two Sentry servers are both named `sentry` (a work and a hobby account), the
 * case the screens exist to handle: a list holds only one of them.
 */
import { describe, expect, it } from "vitest";
import type { McpServer } from "@hercule/contract";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  buildConnection as buildSharedConnection,
  buildMcpControllerHandlers,
  buildMcpWorld,
  buildPlugin as buildSharedPlugin,
} from "@hercule/client-core/mcp-servers/testing";
import {
  buildErrorBody,
  readPageText,
  renderApp,
  stubApi,
  type Call,
  type Handler,
} from "../../../../app/testing";

const makeId = (kind: string, n: number): string =>
  `0199c0ff-${kind.repeat(4)}-7000-8000-${String(n).padStart(12, "0")}`;

const AT = "2026-11-20T09:00:00.000Z";

type ServerFixture = McpServer;

interface ProjectFixture {
  readonly id: string;
  readonly name: string;
  readonly mcpServerIds: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

const PLUGINS = [
  buildSharedPlugin("sentry", "Sentry"),
  buildSharedPlugin("linear", "Linear"),
  buildSharedPlugin("notion", "Notion"),
  buildSharedPlugin("github", "GitHub"),
  buildSharedPlugin("grafana", "Grafana"),
  buildSharedPlugin("context7", "Context7"),
];

const buildConnection = (id: string, slug: string, label: string) =>
  buildSharedConnection(id, `${slug}/${slug}`, label, `acct:${label}`);

const C_WORK = makeId("c", 1);
const C_HOBBY = makeId("c", 2);
const C_LINEAR = makeId("c", 3);
const C_NOTION = makeId("c", 4);
const C_GITHUB = makeId("c", 5);
const C_GRAFANA = makeId("c", 6);
const C_CONTEXT = makeId("c", 7);

const CONNECTIONS = [
  buildConnection(C_WORK, "sentry", "work"),
  buildConnection(C_HOBBY, "sentry", "hobby"),
  buildConnection(C_LINEAR, "linear", "acme"),
  buildConnection(C_NOTION, "notion", "wiki"),
  buildConnection(C_GITHUB, "github", "rogier"),
  buildConnection(C_GRAFANA, "grafana", "ops"),
  buildConnection(C_CONTEXT, "context7", "docs"),
];

const buildServer = (
  n: number,
  slug: string,
  connectionId: string,
  overrides: Partial<ServerFixture> = {},
): ServerFixture => ({
  id: makeId("5", n),
  name: slug,
  source: { kind: "plugin", contributionId: `${slug}/${slug}`, connectionId },
  enabled: true,
  status: "ready",
  statusDetail: null,
  tools: [
    { name: "search_issues", description: "Search issues in plain words." },
    { name: "whoami", description: "Who the Connection is signed in as." },
  ],
  checkedAt: AT,
  createdAt: AT,
  updatedAt: AT,
  ...overrides,
});

const S_WORK = buildServer(1, "sentry", C_WORK);
const S_HOBBY = buildServer(2, "sentry", C_HOBBY, { enabled: false });
const S_LINEAR = buildServer(3, "linear", C_LINEAR, {
  status: "needs-sign-in",
  statusDetail: "Linear revoked the token",
});
const S_NOTION = buildServer(4, "notion", C_NOTION, {
  status: "unreachable",
  statusDetail: "mcp.notion.example did not answer",
});
const S_GITHUB = buildServer(5, "github", C_GITHUB, {
  status: "error",
  statusDetail: "GitHub's MCP server refused the Connection's token",
});
const S_CONTEXT = buildServer(6, "context7", C_CONTEXT, {
  status: "checking",
  checkedAt: null,
  tools: [],
});
const NEW_SERVER_ID = makeId("5", 90);

const P_WEBSHOP = makeId("a", 1);
const P_PAYMENTS = makeId("a", 2);
const P_OPS = makeId("a", 3);
const buildProject = (
  id: string,
  name: string,
  mcpServerIds: readonly string[],
): ProjectFixture => ({
  id,
  name,
  mcpServerIds,
  createdAt: AT,
  updatedAt: AT,
});

const buildWorld = () =>
  buildMcpWorld<ProjectFixture>({
    servers: [S_WORK, S_HOBBY, S_LINEAR, S_NOTION, S_GITHUB, S_CONTEXT],
    // The webshop project also names Linear, so a change to its Sentry choice
    // must keep it.
    projects: [
      buildProject(P_WEBSHOP, "webshop", [S_WORK.id, S_LINEAR.id]),
      buildProject(P_PAYMENTS, "payments", []),
      buildProject(P_OPS, "ops", [S_HOBBY.id]),
    ],
    defaultIds: [S_GITHUB.id],
    plugins: PLUGINS,
    connections: CONNECTIONS,
  });

type World = ReturnType<typeof buildWorld>;

const FAKE_OPTIONS = {
  createdIds: [NEW_SERVER_ID],
  // The app shows its first-run steps unless these are set.
  otherUserSettings: {
    "onboarding.completedSteps": ["timezone", "assistant"],
    timezone: "Europe/Amsterdam",
  },
};

/** Returns the answer the shared fake controller gives `call`, for a test that holds the request first. */
const answerAsFake = (world: World, route: string, call: Call) => {
  const handler = buildMcpControllerHandlers(world, FAKE_OPTIONS)[route]!;
  return typeof handler === "function" ? handler(call) : handler;
};

/** Builds a stub controller over `world`: the shared fake, and the setup state, the plugins and the Connections. */
const buildController = (
  world: World,
  extra: Readonly<Record<string, Handler>> = {},
): Readonly<Record<string, Handler>> => ({
  "GET /api/v1/setup": { body: { complete: true } },
  "GET /api/v1/plugins": { body: PLUGINS },
  "GET /api/v1/connections": { body: { items: CONNECTIONS } },
  ...buildMcpControllerHandlers(world, FAKE_OPTIONS),
  ...extra,
});

const openApp = async (
  path: string,
  { world = buildWorld(), extra = {} }: { world?: World; extra?: Record<string, Handler> } = {},
) => {
  const api = stubApi(buildController(world, extra));
  const app = await renderApp({ path, api: api.fetch, token: "held" });
  return { ...app, api, world };
};

const openList = (options?: Parameters<typeof openApp>[1]) =>
  openApp("/settings/mcp-servers", options);
const openPage = (server: ServerFixture, options?: Parameters<typeof openApp>[1]) =>
  openApp(`/settings/mcp-servers/${server.id}`, options);

/** Returns the writes the screen made, in order. The live connection's ticket request is not one. */
const listWrites = (api: {
  readonly calls: readonly { method: string; path: string; body: unknown }[];
}) => api.calls.filter((call) => call.method !== "GET" && !call.path.endsWith("/auth/ws-ticket"));

const readCalls = (api: { readonly calls: readonly { path: string }[] }, path: string) =>
  api.calls.filter((call) => call.path === path).length;

/** Finds the row of "From your Connections" whose switch is named `name`. */
const findRow = async (name: string): Promise<HTMLElement> => {
  const row = (await screen.findByRole("switch", { name })).closest("li");
  if (row === null) throw new Error(`${name} has no row`);
  return row;
};

/** Returns the answer of a controller that refuses the write because the token lacks `mcp.manage`. */
const refuseForMissingGrant = (message: string) => ({
  status: 403,
  body: { error: { code: "forbidden", message, details: { grant: "mcp.manage" } } },
});

/** Returns a promise a test settles by hand, to hold a request pending. */
const buildGate = () => {
  let release: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { opened, release };
};

describe("Settings > MCP servers > the list", () => {
  it("opens with the lead and one row for every Connection a plugin offers a server on", async () => {
    await openList();

    await findRow("Offer sentry work to threads");
    const text = readPageText();
    expect(text).toContain(
      "An MCP server gives agents tools from another service. Set one up here once and every runner has it: the sign-in stays on the controller. A project names the servers its threads start with.",
    );
    expect(text).toContain("From your Connections");
    expect(text).toContain("No second sign-in: the server is reached with the Connection");
    // Rows follow the Connection type's name, then the account's label.
    const switches = screen.getAllByRole("switch").map((each) => each.getAttribute("aria-label"));
    expect(switches).toEqual([
      "Offer context7 docs to threads",
      "Offer github rogier to threads",
      "Offer grafana ops to threads",
      "Offer linear acme to threads",
      "Offer notion wiki to threads",
      "Offer sentry hobby to threads",
      "Offer sentry work to threads",
    ]);
  });

  it("shows each server's second line, status and the projects that name it", async () => {
    await openList();

    const work = readPageText(await findRow("Offer sentry work to threads"));
    expect(work).toContain("sentry work");
    expect(work).toContain("Sentry Connection · 2 tools");
    expect(work).toContain("ready");
    expect(work).toContain("webshop");
    expect(readPageText(await findRow("Offer sentry hobby to threads"))).toMatch(/off.*ops/);
    expect(readPageText(await findRow("Offer github rogier to threads"))).toContain("None");

    const checking = await findRow("Offer context7 docs to threads");
    expect(readPageText(checking)).toContain("checking");
    expect(checking.querySelector("[data-mark=working]")).not.toBeNull();
  });

  it("creates the server when a Connection's switch is turned on, and keeps the switch still while it writes", async () => {
    const user = userEvent.setup();
    const gate = buildGate();
    const world = buildWorld();
    const { api } = await openList({
      world,
      extra: {
        "POST /api/v1/mcp-servers": async (call) => {
          await gate.opened;
          return answerAsFake(world, "POST /api/v1/mcp-servers", call);
        },
      },
    });

    const toggle = within(await findRow("Offer grafana ops to threads")).getByRole("switch");
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    await user.click(toggle);

    await waitFor(() => {
      expect(toggle.getAttribute("aria-disabled")).toBe("true");
    });
    // A second press while the write runs sends nothing.
    await user.click(toggle);
    expect(listWrites(api)).toEqual([
      expect.objectContaining({
        method: "POST",
        path: "/api/v1/mcp-servers",
        body: {
          source: { kind: "plugin", contributionId: "grafana/grafana", connectionId: C_GRAFANA },
        },
      }),
    ]);

    gate.release();
    // The row now has a record: it is on, checking, and has a page.
    await waitFor(() => {
      expect(toggle.getAttribute("aria-disabled")).not.toBe("true");
    });
    const row = await findRow("Offer grafana ops to threads");
    expect(within(row).getByRole("switch").getAttribute("aria-checked")).toBe("true");
    expect(readPageText(row)).toContain("checking");
    expect(within(row).getByRole("link").getAttribute("href")).toBe(
      `/settings/mcp-servers/${NEW_SERVER_ID}`,
    );
  });

  it("writes `enabled` when a server that has a record is switched off", async () => {
    const user = userEvent.setup();
    const { api } = await openList();

    await user.click(within(await findRow("Offer sentry work to threads")).getByRole("switch"));

    await waitFor(() => {
      expect(listWrites(api)).toEqual([
        expect.objectContaining({
          method: "PATCH",
          path: `/api/v1/mcp-servers/${S_WORK.id}`,
          body: { enabled: false },
        }),
      ]);
    });
    // The row shows the server as the controller holds it once the list is read again.
    await waitFor(() => {
      expect(
        screen
          .getByRole("switch", { name: "Offer sentry work to threads" })
          .getAttribute("aria-checked"),
      ).toBe("false");
    });
    expect(readPageText(await findRow("Offer sentry work to threads"))).toContain("off");
  });

  it("shows a refusal under the row that made it, and reads the list again", async () => {
    const user = userEvent.setup();
    const message = "Another server already reaches this account.";
    const { api } = await openList({
      extra: {
        "POST /api/v1/mcp-servers": {
          status: 409,
          body: buildErrorBody("conflict", message),
        },
      },
    });
    const reads = () => readCalls(api, "/api/v1/mcp-servers");
    await findRow("Offer grafana ops to threads");
    const before = reads();

    await user.click(within(await findRow("Offer grafana ops to threads")).getByRole("switch"));

    const row = await findRow("Offer grafana ops to threads");
    await waitFor(() => {
      expect(within(row).getByRole("alert").textContent).toBe(message);
    });
    expect(reads()).toBeGreaterThan(before);
    // No other row carries the refusal.
    expect(screen.getAllByRole("alert")).toHaveLength(1);
  });

  it("shows a status that changes elsewhere, and holds the mcpServer topic only while it is open", async () => {
    const { world, live, router, api } = await openList();
    const status = async () => within(await findRow("Offer context7 docs to threads"));
    expect((await status()).getByText("checking")).toBeTruthy();
    await waitFor(() => {
      expect(live.topics()).toContain("mcpServer");
    });

    world.servers = world.servers.map((server) =>
      server.id === S_CONTEXT.id
        ? { ...server, status: "ready", checkedAt: AT, tools: S_WORK.tools }
        : server,
    );
    act(() => {
      live.push("mcpServer", { _tag: "invalidate", ids: [S_CONTEXT.id], kind: "updated" });
    });
    await waitFor(async () => {
      expect(readPageText((await status()).getByText("ready").closest("li"))).toContain(
        "Context7 Connection · 2 tools",
      );
    });
    expect(readCalls(api, "/api/v1/mcp-servers")).toBeGreaterThan(1);

    await act(() => router.navigate({ to: "/settings/plugins" }));
    await waitFor(() => {
      expect(live.topics()).not.toContain("mcpServer");
    });
  });
});

describe("Settings > MCP servers > threads without a project", () => {
  it("shows the default list as chips and its group's line", async () => {
    await openList();

    const group = (await screen.findByText("Threads without a project")).closest("section")!;
    expect(readPageText(group)).toContain("A thread in no project starts with these servers");
    expect(readPageText(group)).toContain("github");
    expect(readPageText(group)).toContain("rogier");
  });

  it("opens the picker from Change… and writes each change at once", async () => {
    const user = userEvent.setup();
    const { api, world } = await openList();

    await user.click(await screen.findByRole("button", { name: "Change…" }));

    const dialog = await screen.findByRole("dialog", {
      name: "MCP servers of threads without a project",
    });
    expect(readPageText(dialog)).toContain("1 chosen");
    expect(readPageText(dialog)).toContain(
      "Threads started in no project from now on. A thread can still change its own.",
    );
    // Two Sentry accounts are one row, with a choice of account.
    const sentry = within(dialog).getByRole("checkbox", { name: "sentry" });
    expect(readPageText(dialog)).toContain("Sentry Connection · 2 accounts");
    expect(within(dialog).getAllByRole("checkbox")).toHaveLength(5);

    await user.click(sentry);

    await waitFor(() => {
      expect(listWrites(api)).toEqual([
        expect.objectContaining({
          method: "PATCH",
          path: "/api/v1/settings",
          body: { user: { "thread.mcpServerIds": [S_GITHUB.id, S_HOBBY.id] } },
        }),
      ]);
    });
    // The first account of the name, by its label, is the one a tick picks.
    expect(world.defaultIds).toEqual([S_GITHUB.id, S_HOBBY.id]);
    await waitFor(() => {
      expect(readPageText(dialog)).toContain("2 chosen");
    });

    // The choice of account swaps the server in one write.
    await user.selectOptions(within(dialog).getByLabelText("Account of sentry"), "work");
    await waitFor(() => {
      expect(world.defaultIds).toEqual([S_GITHUB.id, S_WORK.id]);
    });
    expect(listWrites(api)).toHaveLength(2);

    await user.click(within(dialog).getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    const group = screen.getByText("Threads without a project").closest("section")!;
    await waitFor(() => {
      expect(readPageText(group)).toContain("sentry");
    });
  });

  it("shows a refusal of the default list in the picker", async () => {
    const user = userEvent.setup();
    await openList({
      extra: {
        "PATCH /api/v1/settings": refuseForMissingGrant(
          "Changing the default list needs mcp.manage.",
        ),
      },
    });

    await user.click(await screen.findByRole("button", { name: "Change…" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("checkbox", { name: "linear" }));

    expect((await within(dialog).findByRole("alert")).textContent).toBe(
      "Changing the default list needs mcp.manage.",
    );
    // The list stays as the controller holds it.
    expect(readPageText(dialog)).toContain("1 chosen");
  });
});

describe("Settings > MCP servers > one server's page", () => {
  it("shows a ready server's heading, chips, sections and tools, with no band", async () => {
    await openPage(S_WORK);

    expect(await screen.findByRole("heading", { name: "sentry work" })).toBeTruthy();
    const text = readPageText();
    expect(text).toContain("From the Sentry plugin");
    expect(text).toContain("mcp.sentry.example");
    expect(screen.queryByRole("status")).toBeNull();
    expect(text).toContain("Off keeps the name, the sign-in and the projects that name it.");
    expect(text).toContain("Agents see its tools as mcp__tools__sentry__<tool>.");
    expect(text).toContain("The sign-in it acts through. No token leaves the controller.");
    expect(text).toContain("Sentry · work");
    expect(text).toContain(
      "Hercule lists the tools again once a day, and when the Connection or the sign-in changes.",
    );
    expect(text).toContain("search_issues");
    expect(text).toContain("Who the Connection is signed in as.");
    expect(screen.getByRole("link", { name: "Open" }).getAttribute("href")).toBe("/connections");
    expect(
      screen.getByRole("switch", { name: "Offered to threads" }).getAttribute("aria-checked"),
    ).toBe("true");
  });

  it("sends a server that needs sign-in to its Connection's Reconnect", async () => {
    const user = userEvent.setup();
    const { router } = await openPage(S_LINEAR);

    const band = await screen.findByRole("status");
    expect(readPageText(band)).toContain("Needs sign-in.");
    expect(readPageText(band)).toContain("Linear revoked the token");
    const reconnect = within(band).getByRole("link", { name: "Reconnect Linear · acme" });
    expect(reconnect.getAttribute("href")).toBe(`/connections?reconnect=${C_LINEAR}`);
    // The Connection row says the short word, not the band's sentence again,
    // and has no second button.
    expect(screen.getAllByText("Linear revoked the token")).toHaveLength(1);
    expect(screen.getByText("needs sign-in")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Open" })).toBeNull();

    await user.click(reconnect);
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/connections");
    });
  });

  it("shows an unreachable server's band and asks for a check", async () => {
    const user = userEvent.setup();
    const { api } = await openPage(S_NOTION);

    const band = await screen.findByRole("status");
    expect(readPageText(band)).toContain("Unreachable.");
    expect(readPageText(band)).toContain("Hercule asks again, with a longer wait each time.");
    expect(readPageText(band)).toContain("mcp.notion.example did not answer");

    await user.click(within(band).getByRole("button", { name: "Check now" }));

    await waitFor(() => {
      expect(listWrites(api)).toEqual([
        expect.objectContaining({
          method: "POST",
          path: `/api/v1/mcp-servers/${S_NOTION.id}/check`,
        }),
      ]);
    });
  });

  it("shows why a check was refused", async () => {
    const user = userEvent.setup();
    await openPage(S_NOTION, {
      extra: {
        [`POST /api/v1/mcp-servers/${S_NOTION.id}/check`]: {
          status: 409,
          body: buildErrorBody("invalid_state", "The server is switched off."),
        },
      },
    });

    await user.click(
      within(await screen.findByRole("status")).getByRole("button", { name: "Check now" }),
    );

    expect((await screen.findByText("The server is switched off.")).getAttribute("role")).toBe(
      "alert",
    );
  });

  it("writes `enabled` from the Offered to threads switch", async () => {
    const user = userEvent.setup();
    const { api } = await openPage(S_WORK);

    await user.click(await screen.findByRole("switch", { name: "Offered to threads" }));

    await waitFor(() => {
      expect(listWrites(api)).toEqual([
        expect.objectContaining({
          method: "PATCH",
          path: `/api/v1/mcp-servers/${S_WORK.id}`,
          body: { enabled: false },
        }),
      ]);
    });
    await waitFor(() => {
      expect(
        screen.getByRole("switch", { name: "Offered to threads" }).getAttribute("aria-checked"),
      ).toBe("false");
    });
    expect(readPageText(await screen.findByRole("status"))).toContain("Off.");
  });

  it("goes back to the list when the server is deleted while the page is open", async () => {
    const { world, live, router } = await openPage(S_WORK);
    await screen.findByRole("heading", { name: /sentry/ });
    await waitFor(() => {
      expect(live.topics()).toContain("mcpServer");
    });

    world.servers = world.servers.filter((server) => server.id !== S_WORK.id);
    act(() => {
      live.push("mcpServer", { _tag: "invalidate", ids: [S_WORK.id], kind: "deleted" });
    });

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/settings/mcp-servers");
    });
    expect(await screen.findByText("From your Connections")).toBeTruthy();
  });
});

describe("Settings > MCP servers > one server's page > Projects", () => {
  /** Returns the box of one project, or of the threads without a project, as its list item. */
  const findBox = async (name: string): Promise<HTMLElement> => {
    const heading = await screen.findByText(name, { selector: "span.font-emph" });
    const box = heading.closest("li");
    if (box === null) throw new Error(`${name} has no box`);
    return box;
  };

  it("draws a box for every project and for the threads without a project, ticked while the list names the server", async () => {
    await openPage(S_WORK);

    const webshop = await findBox("webshop");
    const payments = await findBox("payments");
    expect(within(webshop).getByRole("checkbox")).toHaveProperty("checked", true);
    expect(within(payments).getByRole("checkbox")).toHaveProperty("checked", false);
    expect(readPageText(payments)).not.toContain("uses");
    // The default list names the GitHub server, not this one.
    expect(within(await findBox("Threads without a project")).getByRole("checkbox")).toHaveProperty(
      "checked",
      false,
    );
    const card = webshop.closest("section")!;
    expect(readPageText(card)).toContain("1 of 4");
    expect(readPageText(card)).toContain(
      "A thread starts with this server when its project names it. A thread can still change its own list, under the plus of its composer.",
    );
  });

  it("names the server in a free project with one project.update", async () => {
    const user = userEvent.setup();
    const { api } = await openPage(S_WORK);

    await user.click(within(await findBox("payments")).getByRole("checkbox"));

    await waitFor(() => {
      expect(listWrites(api)).toEqual([
        expect.objectContaining({
          method: "PATCH",
          path: `/api/v1/projects/${P_PAYMENTS}`,
          body: { mcpServerIds: [S_WORK.id] },
        }),
      ]);
    });
    await waitFor(() => {
      expect(
        within(
          screen.getByText("payments", { selector: "span.font-emph" }).closest("li")!,
        ).getByRole("checkbox"),
      ).toHaveProperty("checked", true);
    });
  });

  it("removes only this server from a project's list", async () => {
    const user = userEvent.setup();
    const { api } = await openPage(S_WORK);

    await user.click(within(await findBox("webshop")).getByRole("checkbox"));

    // The webshop project also names Linear, which the write keeps.
    await waitFor(() => {
      expect(listWrites(api)).toEqual([
        expect.objectContaining({
          path: `/api/v1/projects/${P_WEBSHOP}`,
          body: { mcpServerIds: [S_LINEAR.id] },
        }),
      ]);
    });
  });

  it("shows a refusal from the controller under its box", async () => {
    const user = userEvent.setup();
    await openPage(S_WORK, {
      extra: {
        [`PATCH /api/v1/projects/${P_PAYMENTS}`]: refuseForMissingGrant(
          "Changing a project's servers needs mcp.manage.",
        ),
      },
    });

    await user.click(within(await findBox("payments")).getByRole("checkbox"));

    const box = await findBox("payments");
    expect((await within(box).findByRole("alert")).textContent).toBe(
      "Changing a project's servers needs mcp.manage.",
    );
    expect(within(box).getByRole("checkbox")).toHaveProperty("checked", false);
  });

  it("writes the default list from the box of the threads without a project", async () => {
    const user = userEvent.setup();
    const { api } = await openPage(S_WORK);

    await user.click(within(await findBox("Threads without a project")).getByRole("checkbox"));

    await waitFor(() => {
      expect(listWrites(api)).toEqual([
        expect.objectContaining({
          method: "PATCH",
          path: "/api/v1/settings",
          body: { user: { "thread.mcpServerIds": [S_GITHUB.id, S_WORK.id] } },
        }),
      ]);
    });
  });

  describe("a project that names the other server of the name", () => {
    it("swaps the two servers in one project.update with Use", async () => {
      const user = userEvent.setup();
      const { api } = await openPage(S_HOBBY);

      await user.click(within(await findBox("webshop")).getByRole("checkbox"));
      await user.click(
        within(await findBox("webshop")).getByRole("button", { name: "Use sentry hobby" }),
      );

      // The swap puts the new server where the old one was and keeps Linear.
      await waitFor(() => {
        expect(listWrites(api)).toEqual([
          expect.objectContaining({
            method: "PATCH",
            path: `/api/v1/projects/${P_WEBSHOP}`,
            body: { mcpServerIds: [S_HOBBY.id, S_LINEAR.id] },
          }),
        ]);
      });
      await waitFor(() => {
        expect(
          within(
            screen.getByText("webshop", { selector: "span.font-emph" }).closest("li")!,
          ).getByRole("checkbox"),
        ).toHaveProperty("checked", true);
      });
      expect(screen.queryByRole("button", { name: "Use sentry hobby" })).toBeNull();
    });
  });
});

describe("Settings > MCP servers > one server's page > Remove", () => {
  it("asks first, naming the projects that name the server, and does nothing on Cancel", async () => {
    const user = userEvent.setup();
    const { api } = await openPage(S_WORK);

    expect(
      await screen.findByText(
        "Deletes the server. Projects that name it stop naming it. The Connection Sentry · work stays.",
      ),
    ).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Remove server…" }));

    const question = screen.getByRole("group", { name: "Remove sentry work?" });
    expect(readPageText(question)).toContain("webshop names it.");
    expect(readPageText(question)).toContain(
      "Every project's list and every thread's list drops it, and a running thread loses its tools at once.",
    );

    await user.click(within(question).getByRole("button", { name: "Cancel" }));

    expect(screen.queryByRole("group", { name: "Remove sentry work?" })).toBeNull();
    expect(listWrites(api)).toEqual([]);
  });

  it("deletes the server and goes back to the list", async () => {
    const user = userEvent.setup();
    const { api, router } = await openPage(S_WORK);

    await user.click(await screen.findByRole("button", { name: "Remove server…" }));
    await user.click(
      within(screen.getByRole("group", { name: "Remove sentry work?" })).getByRole("button", {
        name: "Remove",
      }),
    );

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/settings/mcp-servers");
    });
    expect(listWrites(api).map((call) => `${call.method} ${call.path}`)).toEqual([
      `DELETE /api/v1/mcp-servers/${S_WORK.id}`,
    ]);
    // The row is back to a Connection with no server.
    const row = await findRow("Offer sentry work to threads");
    expect(readPageText(row)).toContain("switch it on to see its tools");
  });

  it("shows why the controller refused the removal, and stays on the page", async () => {
    const user = userEvent.setup();
    const { router } = await openPage(S_WORK, {
      extra: {
        [`DELETE /api/v1/mcp-servers/${S_WORK.id}`]: refuseForMissingGrant(
          "Removing a server needs mcp.manage.",
        ),
      },
    });

    await user.click(await screen.findByRole("button", { name: "Remove server…" }));
    await user.click(
      within(screen.getByRole("group", { name: "Remove sentry work?" })).getByRole("button", {
        name: "Remove",
      }),
    );

    expect(
      (await screen.findByText("Removing a server needs mcp.manage.")).getAttribute("role"),
    ).toBe("alert");
    expect(router.state.location.pathname).toBe(`/settings/mcp-servers/${S_WORK.id}`);
  });
});

describe("Settings > MCP servers > one server's page > the server leaves the list while the page's own read is held", () => {
  it("makes the switch unavailable with the reason, and sends neither a create nor an update", async () => {
    const user = userEvent.setup();
    const gate = buildGate();
    const world = buildWorld();
    let holding = false;
    // The hobby server is a plugin server that is off, the one a stale press would create again.
    const { api, live } = await openPage(S_HOBBY, {
      world,
      extra: {
        [`GET /api/v1/mcp-servers/${S_HOBBY.id}`]: async () => {
          if (holding) await gate.opened;
          const found = world.servers.find((each) => each.id === S_HOBBY.id);
          return found === undefined
            ? { status: 404, body: buildErrorBody("not_found", "no such server") }
            : { body: found };
        },
      },
    });
    const offered = await screen.findByRole("switch", { name: "Offered to threads" });
    await waitFor(() => {
      expect(live.topics()).toContain("mcpServer");
    });
    holding = true;

    world.servers = world.servers.filter((each) => each.id !== S_HOBBY.id);
    act(() => {
      live.push("mcpServer", { _tag: "invalidate", ids: [S_HOBBY.id], kind: "deleted" });
    });

    expect(
      await screen.findByText(
        "This server is not in the list of servers any more, so the switch waits.",
      ),
    ).toBeDefined();
    expect(offered.getAttribute("aria-disabled")).toBe("true");
    await user.click(offered);
    expect(listWrites(api)).toEqual([]);
    gate.release();
  });
});
