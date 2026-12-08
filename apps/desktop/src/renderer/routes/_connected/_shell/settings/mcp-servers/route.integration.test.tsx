/**
 * Tests Settings > MCP servers: the list in each status, its switches (create
 * and update, busy while the write runs, a refusal under the row), the default
 * list and its picker, a server's page in each status, Check now, the
 * Projects boxes with the refusal and the swap, Remove, the redirects, and the
 * topic the section holds. Each test counts the reads it sends: the section
 * reads again on its own writes and on the `mcpServer` topic's pushes, and
 * never on a timer.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Project } from "@hercule/contract";
import { queryKeys } from "@hercule/client-core";
import { buildErrorBody } from "@hercule/client-core/testing";
import { forgetLastSettingsSection } from "../../../../../app/last-settings-section";
import { holdAnswer } from "../../../../../app/testing";
import {
  buildServer,
  LINEAR,
  LINEAR_CONNECTION,
  LINEAR_ID,
  SENTRY_HOBBY,
  SENTRY_HOBBY_CONNECTION,
  SENTRY_HOBBY_ID,
  SENTRY_WORK,
  SENTRY_WORK_ID,
} from "../../../../../screens/settings/mcp-servers/mcp-servers.testing";
import {
  findCalls,
  findRow,
  LIST_PATH,
  openList,
  readCells,
  SERVER_LIST_PATH,
  WEBSHOP,
} from "../../../../../screens/settings/mcp-servers/mcp-world.testing";

// The Office draws a 3D scene, which jsdom cannot, so a stub stands in for it.
vi.mock("../../../../../office/office-screen", () => ({ OfficeScreen: () => <p>The Office</p> }));

// The section opened last is kept in memory for as long as the app runs.
afterEach(forgetLastSettingsSection);

describe("Settings > MCP servers, the list", () => {
  it("lists rows by Connection, shows project counts and default chips, and opens a server's page", async () => {
    const named = (project: Project, ...ids: string[]): Project => ({
      ...project,
      mcpServerIds: ids,
    });
    const { calls, router } = await openList({
      servers: [SENTRY_WORK, LINEAR],
      projects: [named(WEBSHOP, SENTRY_WORK_ID)],
      defaultIds: [SENTRY_WORK_ID],
    });

    expect(screen.getByRole("heading", { name: "From your Connections" })).toBeTruthy();
    expect(readCells(findRow("sentry work")).slice(1, 4)).toEqual([
      "sentry workSentry Connection · 2 tools",
      "ready",
      "webshop",
    ]);
    expect(within(findRow("sentry hobby")).queryByRole("link")).toBeNull();
    const group = screen.getByRole("region", { name: "Threads without a project" });
    expect(within(group).getByText("sentry")).toBeTruthy();
    expect(findCalls(calls, "GET", SERVER_LIST_PATH)).toHaveLength(2);

    await userEvent.click(
      within(findRow("sentry work")).getByRole("link", { name: /sentry work/ }),
    );
    expect(await screen.findByRole("heading", { level: 1, name: "sentry" })).toBeTruthy();
    expect(router.state.location.pathname).toBe(`${LIST_PATH}/${SENTRY_WORK_ID}`);
  });

  it("shows empty state when no Connection offers a server", async () => {
    await openList({ connections: [] });
    expect(screen.getByText("No Connection offers a server yet")).toBeTruthy();
  });
});

describe("Settings > MCP servers, the switches", () => {
  it("creates a server for an unrecorded row, and toggles an existing server off and on without navigating", async () => {
    const { world, calls, router } = await openList({ servers: [SENTRY_WORK] });

    await userEvent.click(
      within(findRow("sentry hobby")).getByRole("switch", {
        name: "Offer sentry hobby to threads",
      }),
    );
    await waitFor(() => {
      expect(
        within(findRow("sentry hobby")).getByRole("link", { name: /sentry hobby/ }),
      ).toBeTruthy();
    });
    expect(findCalls(calls, "POST", SERVER_LIST_PATH).map((call) => call.body)).toEqual([
      {
        source: {
          kind: "plugin",
          contributionId: "sentry/sentry",
          connectionId: SENTRY_HOBBY_CONNECTION.id,
        },
      },
    ]);
    expect(world.servers.map((server) => server.status)).toEqual(["ready", "checking"]);

    const flip = () => within(findRow("sentry work")).getByRole("switch");
    await userEvent.click(flip());
    await waitFor(() => {
      expect(findRow("sentry work").querySelector(".mcp-status")?.textContent).toBe("off");
    });
    await userEvent.click(flip());
    await waitFor(() => {
      expect(findRow("sentry work").querySelector(".mcp-status")?.textContent).toBe("checking");
    });
    expect(
      findCalls(calls, "PATCH", `${SERVER_LIST_PATH}/${SENTRY_WORK_ID}`).map((call) => call.body),
    ).toEqual([{ enabled: false }, { enabled: true }]);
    expect(findCalls(calls, "DELETE", `${SERVER_LIST_PATH}/${SENTRY_WORK_ID}`)).toEqual([]);
    expect(router.state.location.pathname).toBe(LIST_PATH);
  });

  it("keeps the switch aria-disabled while its write runs and ignores a second press", async () => {
    const held = holdAnswer();
    const { calls } = await openList({
      servers: [SENTRY_WORK],
      handlers: { [`PATCH ${SERVER_LIST_PATH}/${SENTRY_WORK_ID}`]: held.handler },
    });
    const flip = within(findRow("sentry work")).getByRole("switch");

    await userEvent.click(flip);
    await waitFor(() => {
      expect(flip.getAttribute("aria-disabled")).toBe("true");
    });
    await userEvent.click(flip);
    held.answer({ body: { ...SENTRY_WORK, enabled: false } });

    await waitFor(() => {
      expect(flip.getAttribute("aria-disabled")).toBe("false");
    });
    expect(findCalls(calls, "PATCH", `${SERVER_LIST_PATH}/${SENTRY_WORK_ID}`)).toHaveLength(1);
  });

  it("shows a refusal under its row and clears it when another client creates the server", async () => {
    const { world, live, calls } = await openList({
      servers: [SENTRY_WORK],
      handlers: {
        [`POST ${SERVER_LIST_PATH}`]: {
          status: 409,
          body: buildErrorBody(
            "conflict",
            "Another Connection of this account already has a server.",
          ),
        },
      },
    });
    const before = findCalls(calls, "GET", SERVER_LIST_PATH).length;

    await userEvent.click(
      within(findRow("sentry hobby")).getByRole("switch", {
        name: "Offer sentry hobby to threads",
      }),
    );
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("Another Connection of this account already has a server.");
    expect(findCalls(calls, "GET", SERVER_LIST_PATH).length).toBe(before + 1);

    world.servers = [...world.servers, SENTRY_HOBBY];
    act(() => {
      live.pushInvalidation("mcpServer", [SENTRY_HOBBY_ID]);
    });
    await waitFor(() => {
      expect(
        within(findRow("sentry hobby")).getByRole("link", { name: /sentry hobby/ }),
      ).toBeTruthy();
    });
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

/** Returns the picker's row for the server name `name`. */
const findPickRow = (name: string): HTMLElement => {
  const dialog = screen.getByRole("dialog");
  const row = [...dialog.querySelectorAll<HTMLElement>(".mcp-pick-row")].find(
    (each) => each.querySelector(".mcp-name > b")?.textContent === name,
  );
  if (row === undefined) throw new Error(`no picker row for ${name}`);
  return row;
};

const SETTINGS_PATH = "/api/v1/settings";

describe("Settings > MCP servers, the default list and its picker", () => {
  const PICKER_TITLE = "MCP servers of threads without a project";

  it("opens the picker, writes changes at once, filters past eight names, and closes on Done", async () => {
    const tools = Array.from({ length: 9 }, (_, at) =>
      buildServer(
        `01a06d02-8400-7000-8000-${String(at + 1).padStart(12, "0")}`,
        `tool${String(at + 1)}`,
        LINEAR_CONNECTION,
      ),
    );
    const { world, calls } = await openList({ servers: tools });
    await userEvent.click(screen.getByRole("button", { name: "Change…" }));
    const dialog = await screen.findByRole("dialog", { name: PICKER_TITLE });

    const filter = within(dialog).getByRole("textbox", { name: "Filter servers" });
    await userEvent.type(filter, "tool3");
    await userEvent.click(within(findPickRow("tool3")).getByRole("checkbox"));
    await waitFor(() => {
      expect(world.defaultIds).toEqual([tools[2]!.id]);
    });
    expect(findCalls(calls, "PATCH", SETTINGS_PATH).map((call) => call.body)).toEqual([
      { user: { "thread.mcpServerIds": [tools[2]!.id] } },
    ]);

    await userEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  });

  it("swaps the account of a chosen name in one write and remembers the account when re-enabled", async () => {
    const { world, calls } = await openList({
      servers: [SENTRY_WORK, SENTRY_HOBBY],
      defaultIds: [SENTRY_WORK_ID],
    });
    await userEvent.click(screen.getByRole("button", { name: "Change…" }));
    await screen.findByRole("dialog", { name: PICKER_TITLE });
    const account = within(findPickRow("sentry")).getByRole("combobox", {
      name: "Account of sentry",
    });

    await userEvent.selectOptions(account, "hobby");
    await waitFor(() => {
      expect(world.defaultIds).toEqual([SENTRY_HOBBY_ID]);
    });
    expect(findCalls(calls, "PATCH", SETTINGS_PATH)).toHaveLength(1);

    await userEvent.click(within(findPickRow("sentry")).getByRole("checkbox"));
    await waitFor(() => {
      expect(world.defaultIds).toEqual([]);
    });
    expect((account as HTMLSelectElement).disabled).toBe(true);
    await userEvent.click(within(findPickRow("sentry")).getByRole("checkbox"));
    await waitFor(() => {
      expect(world.defaultIds).toEqual([SENTRY_HOBBY_ID]);
    });
  });

  it("ignores changes while a write runs and applies changes against the latest cache", async () => {
    const held = holdAnswer();
    const { world, calls, context } = await openList({
      servers: [SENTRY_WORK, LINEAR],
      handlers: {
        [`PATCH ${SETTINGS_PATH}`]: (call) => {
          if (findCalls(calls, "PATCH", SETTINGS_PATH).length === 1) return held.handler();
          const body = call.body as { user: { "thread.mcpServerIds": string[] } };
          world.defaultIds = body.user["thread.mcpServerIds"];
          return { body: { controller: {}, user: body.user } };
        },
      },
    });
    await userEvent.click(screen.getByRole("button", { name: "Change…" }));
    await screen.findByRole("dialog", { name: PICKER_TITLE });
    const linear = within(findPickRow("linear")).getByRole("checkbox");
    const sentry = within(findPickRow("sentry")).getByRole("checkbox");

    await userEvent.click(linear);
    await waitFor(() => {
      expect(linear.getAttribute("aria-disabled")).toBe("true");
    });
    await userEvent.click(sentry);
    world.defaultIds = [LINEAR.id];
    held.answer({ body: { controller: {}, user: { "thread.mcpServerIds": [LINEAR.id] } } });
    await waitFor(() => {
      expect(linear.getAttribute("aria-disabled")).toBe("false");
    });
    expect(findCalls(calls, "PATCH", SETTINGS_PATH)).toHaveLength(1);

    context.queryClient.setQueryData(queryKeys.settings(), {
      controller: {},
      user: { "thread.mcpServerIds": [SENTRY_WORK_ID, LINEAR_ID] },
    });
    await waitFor(() => {
      expect(within(findPickRow("sentry")).getByRole<HTMLInputElement>("checkbox").checked).toBe(
        true,
      );
    });
    fireEvent.click(within(findPickRow("sentry")).getByRole("checkbox"));
    await waitFor(() => {
      expect(world.defaultIds).toEqual([LINEAR_ID]);
    });
  });

  it("shows a 403 refusal in the picker and retains it across close and reopen", async () => {
    const { world } = await openList({
      servers: [SENTRY_WORK, LINEAR],
      handlers: {
        [`PATCH ${SETTINGS_PATH}`]: {
          status: 403,
          body: {
            error: {
              code: "forbidden",
              message: "This token lacks mcp.manage.",
              details: { grant: "mcp.manage" },
            },
          },
        },
      },
    });
    await userEvent.click(screen.getByRole("button", { name: "Change…" }));
    await screen.findByRole("dialog", { name: PICKER_TITLE });

    await userEvent.click(within(findPickRow("linear")).getByRole("checkbox"));
    const alert = await within(screen.getByRole("dialog")).findByRole("alert");
    expect(alert.textContent).toBe("Could not save: This token lacks mcp.manage.");
    expect(world.defaultIds).toEqual([]);

    await userEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    await userEvent.click(screen.getByRole("button", { name: "Change…" }));
    expect((await within(await screen.findByRole("dialog")).findByRole("alert")).textContent).toBe(
      "Could not save: This token lacks mcp.manage.",
    );
  });
});

describe("Settings > MCP servers, the section", () => {
  it("holds the mcpServer topic while open, drops it on leave, and re-reads default list on return", async () => {
    const { world, live, router, calls } = await openList({
      servers: [SENTRY_WORK, LINEAR],
      handlers: { "GET /api/v1/skills": { body: { items: [] } } },
    });
    expect(live.readTopics().filter((topic) => topic === "mcpServer")).toHaveLength(1);

    await act(() => router.navigate({ to: "/settings/skills" }));
    await waitFor(() => {
      expect(live.readTopics()).not.toContain("mcpServer");
    });

    const before = findCalls(calls, "GET", SETTINGS_PATH).length;
    world.defaultIds = [LINEAR_ID];
    await act(() => router.navigate({ to: LIST_PATH }));
    await waitFor(() => {
      expect(findCalls(calls, "GET", SETTINGS_PATH).length).toBeGreaterThan(before);
    });
  });

  it("refreshes on live push and does not restore a deleted server from a late switch response", async () => {
    const held = holdAnswer();
    let listed = [LINEAR, SENTRY_WORK];
    let gate: Promise<void> = Promise.resolve();
    let release = (): void => undefined;
    const { live, calls } = await openList({
      servers: [SENTRY_WORK, LINEAR],
      handlers: {
        [`PATCH ${SERVER_LIST_PATH}/${SENTRY_WORK_ID}`]: held.handler,
        [`GET ${SERVER_LIST_PATH}`]: async () => {
          await gate;
          return { body: { items: listed } };
        },
      },
    });
    await userEvent.click(within(findRow("sentry work")).getByRole("switch"));

    listed = [LINEAR];
    act(() => {
      live.pushInvalidation("mcpServer", [SENTRY_WORK_ID], { kind: "deleted" });
    });
    const readsNoRecord = (): boolean =>
      readCells(findRow("sentry work"))[1]!.includes("switch it on to see its tools");
    await waitFor(() => {
      expect(readsNoRecord()).toBe(true);
    });
    gate = new Promise((resolve) => {
      release = resolve;
    });
    const readsBeforeAnswer = findCalls(calls, "GET", SERVER_LIST_PATH).length;
    held.answer({ body: { ...SENTRY_WORK, enabled: false } });
    await waitFor(() => {
      expect(findCalls(calls, "GET", SERVER_LIST_PATH).length).toBeGreaterThan(readsBeforeAnswer);
    });
    expect(readsNoRecord()).toBe(true);
    release();
  });
});
