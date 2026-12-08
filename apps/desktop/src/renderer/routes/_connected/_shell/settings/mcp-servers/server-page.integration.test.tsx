/**
 * Tests the page of one server in Settings > MCP servers: its heading and
 * chips, the status band for each status and its one button, the Server
 * section, Check now, Tools, the Projects boxes with the refusal and the
 * swap, Remove, and the redirects to the list.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Project } from "@hercule/contract";
import { queryKeys } from "@hercule/client-core";
import { buildErrorBody } from "@hercule/client-core/testing";
import {
  forgetLastSettingsSection,
  readLastSettingsSection,
} from "../../../../../app/last-settings-section";
import { holdAnswer } from "../../../../../app/testing";
import {
  buildConnection,
  buildServer,
  OFFERING_CONNECTIONS,
  SENTRY_HOBBY,
  SENTRY_HOBBY_ID,
  SENTRY_WORK,
  SENTRY_WORK_ID,
} from "../../../../../screens/settings/mcp-servers/mcp-servers.testing";
import {
  findCalls,
  LIST_PATH,
  openAt,
  openPage,
  OPS,
  SERVER_LIST_PATH,
  WEBSHOP,
} from "../../../../../screens/settings/mcp-servers/mcp-world.testing";

// The Office draws a 3D scene, which jsdom cannot, so a stub stands in for it.
vi.mock("../../../../../office/office-screen", () => ({ OfficeScreen: () => <p>The Office</p> }));

afterEach(forgetLastSettingsSection);

const WORK_URL = `${SERVER_LIST_PATH}/${SENTRY_WORK_ID}`;

/** Returns the section of the page headed `name`. */
const findSection = (name: string): HTMLElement =>
  screen.getByRole("heading", { level: 2, name: new RegExp(`^${name}`) }).closest("section")!;

/** Returns the Projects row of the project named `name`. */
const findProjectRow = (name: string): HTMLElement =>
  [...findSection("Projects").querySelectorAll<HTMLElement>(".mcp-proj-row")].find(
    (row) => row.querySelector(".proj-name")?.textContent === name,
  )!;

const named = (project: Project, ...ids: string[]): Project => ({ ...project, mcpServerIds: ids });

describe("a server's page", () => {
  it("draws the server details, remembers the list as last section, and links to Connections", async () => {
    const { router } = await openPage(SENTRY_WORK);

    expect(screen.getByRole("heading", { level: 2, name: "sentry work" })).toBeTruthy();
    expect(readLastSettingsSection()).toBe(LIST_PATH);
    const server = findSection("Server");
    expect(
      within(server)
        .getByRole("switch", { name: "Offered to threads" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    expect(within(server).getByText("Sentry · work")).toBeTruthy();
    expect(within(findSection("Tools")).getByText("search_issues")).toBeTruthy();
    expect(findSection("Remove sentry")).toBeTruthy();

    await userEvent.click(within(server).getByRole("link", { name: "Open" }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/settings/connections");
    });
  });

  it("shows checking state for an unchecked server and updates when the check finishes via push", async () => {
    const { world, live } = await openPage({
      ...SENTRY_WORK,
      status: "checking",
      tools: [],
      checkedAt: null,
    });

    expect(within(findSection("Server")).getByText("Not yet")).toBeTruthy();
    expect(
      within(findSection("Tools")).getByText("The tools show here once the check is done."),
    ).toBeTruthy();
    expect(
      within(findSection("Server"))
        .getByRole("button", { name: "Check now" })
        .getAttribute("aria-disabled"),
    ).toBe("true");

    world.servers = [{ ...SENTRY_WORK, tools: [{ name: "only_one", description: "One." }] }];
    act(() => {
      live.pushInvalidation("mcpServer", [SENTRY_WORK_ID]);
    });

    await waitFor(() => {
      expect(within(findSection("Tools")).getByText("only_one")).toBeTruthy();
    });
  });

  it("offers Reconnect in the status band when sign-in is needed and opens the Reconnect dialog", async () => {
    await openPage({ ...SENTRY_WORK, status: "needs-sign-in", statusDetail: "revoked 09:12" });

    expect(screen.getByText("revoked 09:12")).toBeTruthy();
    expect(within(findSection("Server")).queryByRole("link", { name: "Open" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Reconnect Sentry · work" }));

    expect(await screen.findByRole("dialog", { name: "Reconnect Sentry · work" })).toBeTruthy();
  });

  it("offers Check now in the status band for an unreachable server and triggers a check", async () => {
    const { world, calls } = await openPage({
      ...SENTRY_WORK,
      status: "unreachable",
      statusDetail: "Sentry's MCP server refused the Connection's token",
    });

    const band = document.querySelector<HTMLElement>(".mcp-band--fail")!;
    expect(band.textContent).toContain("Sentry's MCP server refused the Connection's token");
    await userEvent.click(within(band).getByRole("button", { name: "Check now" }));

    await waitFor(() => {
      expect(world.checked).toEqual([SENTRY_WORK_ID]);
    });
    expect(findCalls(calls, "POST", `${WORK_URL}/check`)).toHaveLength(1);
    await waitFor(() => {
      expect(screen.getByText("Checking: asking the server for its tools.")).toBeTruthy();
    });
  });
});

describe("a server's page, Check now and the switch", () => {
  it("ignores double-press on Check now while running and shows a 409 refusal", async () => {
    const held = holdAnswer();
    const { calls } = await openPage(SENTRY_WORK, {
      handlers: { [`POST ${WORK_URL}/check`]: held.handler },
    });
    const check = within(findSection("Server")).getByRole("button", { name: "Check now" });

    await userEvent.click(check);
    await waitFor(() => {
      expect(check.getAttribute("aria-disabled")).toBe("true");
    });
    await userEvent.click(check);
    held.answer({
      status: 409,
      body: buildErrorBody("invalid_state", "The server is switched off."),
    });

    expect((await screen.findByRole("alert")).textContent).toBe("The server is switched off.");
    expect(findCalls(calls, "POST", `${WORK_URL}/check`)).toHaveLength(1);
  });

  it("ignores double-press while toggling, then switches the server off and on", async () => {
    const held = holdAnswer();
    let holdFirst = true;
    let current = { ...SENTRY_WORK };
    const { calls } = await openPage(SENTRY_WORK, {
      handlers: {
        [`GET ${SERVER_LIST_PATH}`]: () => ({ body: { items: [current] } }),
        [`GET ${WORK_URL}`]: () => ({ body: current }),
        [`PATCH ${WORK_URL}`]: (call) => {
          current = { ...current, ...(call.body as object) };
          if (holdFirst) {
            holdFirst = false;
            return held.handler();
          }
          return { body: current };
        },
      },
    });
    const flip = () =>
      within(findSection("Server")).getByRole("switch", { name: "Offered to threads" });

    await userEvent.click(flip());
    await waitFor(() => {
      expect(flip().getAttribute("aria-disabled")).toBe("true");
    });
    await userEvent.click(flip());
    held.answer({ body: current });

    await waitFor(() => {
      expect(flip().getAttribute("aria-disabled")).toBe("false");
      expect(flip().getAttribute("aria-checked")).toBe("false");
    });
    expect(findCalls(calls, "PATCH", WORK_URL)).toHaveLength(1);

    await userEvent.click(flip());
    await waitFor(() => {
      expect(findCalls(calls, "PATCH", WORK_URL).map((call) => call.body)).toEqual([
        { enabled: false },
        { enabled: true },
      ]);
    });
  });

  it("disables the switch with a reason while the page's own read is behind the list", async () => {
    const held = holdAnswer();
    let holding = false;
    const { calls } = await openPage(SENTRY_WORK, {
      handlers: {
        [`GET ${WORK_URL}`]: () => (holding ? held.handler() : { body: SENTRY_WORK }),
      },
    });
    const flip = () =>
      within(findSection("Server")).getByRole("switch", { name: "Offered to threads" });
    holding = true;

    await userEvent.click(flip());

    await waitFor(() => {
      expect(flip().getAttribute("aria-checked")).toBe("false");
    });
    expect(flip().getAttribute("aria-disabled")).toBe("true");
    expect(within(findSection("Server")).getByRole("alert").textContent).toBe(
      "This page is reading the server again, so the switch waits.",
    );
    await userEvent.click(flip());
    expect(findCalls(calls, "PATCH", WORK_URL)).toHaveLength(1);

    held.answer({ body: { ...SENTRY_WORK, enabled: false } });
    await waitFor(() => {
      expect(flip().getAttribute("aria-disabled")).toBe("false");
    });
    expect(within(findSection("Server")).queryByRole("alert")).toBeNull();
  });
});

describe("a server's page, Projects", () => {
  it("toggles a project's box and writes the default list for threads without a project", async () => {
    const { world, calls } = await openPage(SENTRY_WORK);

    await userEvent.click(within(findProjectRow("webshop")).getByRole("checkbox"));
    await waitFor(() => {
      expect(world.projects[0]!.mcpServerIds).toEqual([SENTRY_WORK_ID]);
    });
    await userEvent.click(within(findProjectRow("webshop")).getByRole("checkbox"));
    await waitFor(() => {
      expect(world.projects[0]!.mcpServerIds).toEqual([]);
    });
    expect(
      findCalls(calls, "PATCH", `/api/v1/projects/${WEBSHOP.id}`).map((call) => call.body),
    ).toEqual([{ mcpServerIds: [SENTRY_WORK_ID] }, { mcpServerIds: [] }]);

    await userEvent.click(
      within(findProjectRow("Threads without a project")).getByRole("checkbox"),
    );
    await waitFor(() => {
      expect(world.defaultIds).toEqual([SENTRY_WORK_ID]);
    });
    expect(findCalls(calls, "PATCH", "/api/v1/settings").map((call) => call.body)).toEqual([
      { user: { "thread.mcpServerIds": [SENTRY_WORK_ID] } },
    ]);
  });

  it("refuses ticking a conflicting server name, dismisses on Keep, and swaps in one write on Use", async () => {
    const { world, calls } = await openPage(SENTRY_WORK, {
      servers: [SENTRY_WORK, SENTRY_HOBBY],
      projects: [named(WEBSHOP, SENTRY_HOBBY_ID), OPS],
    });
    const row = findProjectRow("webshop");

    await userEvent.click(within(row).getByRole("checkbox"));
    expect(within(row).getByRole("alert").textContent).toContain(
      "webshop already uses sentry hobby.",
    );
    expect(within(row).getByRole("checkbox").getAttribute("aria-checked")).toBe("mixed");
    expect(findCalls(calls, "PATCH", `/api/v1/projects/${WEBSHOP.id}`)).toEqual([]);

    await userEvent.click(within(row).getByRole("button", { name: "Keep sentry hobby" }));
    expect(within(row).queryByRole("alert")).toBeNull();

    await userEvent.click(within(row).getByRole("checkbox"));
    await userEvent.click(within(row).getByRole("button", { name: "Use sentry work" }));
    await waitFor(() => {
      expect(world.projects[0]!.mcpServerIds).toEqual([SENTRY_WORK_ID]);
    });
    expect(
      findCalls(calls, "PATCH", `/api/v1/projects/${WEBSHOP.id}`).map((call) => call.body),
    ).toEqual([{ mcpServerIds: [SENTRY_WORK_ID] }]);
    expect(within(findProjectRow("webshop")).getByRole("checkbox", { checked: true })).toBeTruthy();
  });

  it("refuses a stale-cache tick without writing, and swaps the latest occupant after a cache update", async () => {
    const sideConnection = buildConnection(
      "01a06d02-8100-7000-8000-000000000004",
      "sentry/sentry",
      "side",
    );
    const side = buildServer("01a06d02-8200-7000-8000-000000000004", "sentry", sideConnection);
    const { world, calls, context } = await openPage(SENTRY_WORK, {
      servers: [SENTRY_WORK, SENTRY_HOBBY, side],
      connections: [...OFFERING_CONNECTIONS, sideConnection],
      projects: [WEBSHOP, OPS],
    });
    const row = findProjectRow("webshop");

    world.projects = [named(WEBSHOP, SENTRY_HOBBY_ID), OPS];
    context.queryClient.setQueryData(queryKeys.projects(), world.projects);
    fireEvent.click(within(row).getByRole("checkbox"));
    await waitFor(() => {
      expect(within(findProjectRow("webshop")).getByRole("alert").textContent).toContain(
        "webshop already uses sentry hobby",
      );
    });
    expect(findCalls(calls, "PATCH", `/api/v1/projects/${WEBSHOP.id}`)).toEqual([]);

    context.queryClient.setQueryData(queryKeys.projects(), [named(WEBSHOP, side.id), OPS]);
    await waitFor(() => {
      expect(within(findProjectRow("webshop")).getByRole("alert").textContent).toContain(
        "webshop already uses sentry side",
      );
    });
    world.projects = [named(WEBSHOP, side.id), OPS];
    await userEvent.click(
      within(findProjectRow("webshop")).getByRole("button", { name: "Use sentry work" }),
    );
    await waitFor(() => {
      expect(world.projects[0]!.mcpServerIds).toEqual([SENTRY_WORK_ID]);
    });
  });

  it("ignores presses while a project write runs and shows a 403 refusal under the row", async () => {
    const held = holdAnswer();
    const { calls } = await openPage(SENTRY_WORK, {
      handlers: { [`PATCH /api/v1/projects/${WEBSHOP.id}`]: held.handler },
    });
    const box = within(findProjectRow("webshop")).getByRole("checkbox");

    await userEvent.click(box);
    await waitFor(() => {
      expect(box.getAttribute("aria-disabled")).toBe("true");
    });
    await userEvent.click(box);
    held.answer({
      status: 403,
      body: {
        error: {
          code: "forbidden",
          message: "This token lacks mcp.manage.",
          details: { grant: "mcp.manage" },
        },
      },
    });

    const alert = await within(findProjectRow("webshop")).findByRole("alert");
    expect(alert.textContent).toBe("Could not save: This token lacks mcp.manage.");
    expect(findCalls(calls, "PATCH", `/api/v1/projects/${WEBSHOP.id}`)).toHaveLength(1);
    expect((box as HTMLInputElement).checked).toBe(false);
  });
});

describe("a server's page, Remove", () => {
  it("cancels without deleting, then confirms, deletes, and returns to the list", async () => {
    const { world, router, calls } = await openPage(SENTRY_WORK, {
      projects: [named(WEBSHOP, SENTRY_WORK_ID), named(OPS, SENTRY_WORK_ID)],
      defaultIds: [SENTRY_WORK_ID],
    });

    await userEvent.click(screen.getByRole("button", { name: "Remove server…" }));
    const first = await screen.findByRole("dialog", { name: "Remove sentry work?" });
    expect(first.textContent).toContain("webshop, ops and threads without a project name it.");
    await userEvent.click(within(first).getByRole("button", { name: "Cancel" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(findCalls(calls, "DELETE", WORK_URL)).toEqual([]);

    await userEvent.click(screen.getByRole("button", { name: "Remove server…" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove sentry work?" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Remove" }));

    await waitFor(() => {
      expect(router.state.location.pathname).toBe(LIST_PATH);
    });
    expect(world.servers).toEqual([]);
    expect(world.projects.map((project) => project.mcpServerIds)).toEqual([[], []]);
  });

  it("keeps a 403 refusal in the dialog and redirects to the list on 404", async () => {
    let refuse = true;
    const { router } = await openPage(SENTRY_WORK, {
      handlers: {
        [`DELETE ${WORK_URL}`]: () => {
          if (refuse) {
            refuse = false;
            return {
              status: 403,
              body: {
                error: {
                  code: "forbidden",
                  message: "This token lacks mcp.manage.",
                  details: { grant: "mcp.manage" },
                },
              },
            };
          }
          return { status: 404, body: buildErrorBody("not_found", "no server") };
        },
      },
    });
    await userEvent.click(screen.getByRole("button", { name: "Remove server…" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove sentry work?" });

    await userEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe(
      "Could not remove: This token lacks mcp.manage.",
    );

    await userEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(LIST_PATH);
    });
  });
});

describe("a server's page, redirects and live topic", () => {
  it("redirects to the list for an unknown server id", async () => {
    const { router } = await openAt(`${LIST_PATH}/01a06d02-8200-7000-8000-0000000000ff`);

    expect(await screen.findByRole("heading", { level: 1, name: "MCP servers" })).toBeTruthy();
    expect(router.state.location.pathname).toBe(LIST_PATH);
    expect(router.history.length).toBeLessThanOrEqual(2);
  });

  it("keeps one mcpServer subscription across list and page, redirects on live delete, and drops on leave", async () => {
    const HELD = "mcpServer";
    const { world, live, router } = await openAt(LIST_PATH, {
      servers: [SENTRY_WORK],
      handlers: { "GET /api/v1/skills": { body: { items: [] } } },
    });
    expect(live.readTopics().filter((topic) => topic === HELD)).toHaveLength(1);

    await act(() =>
      router.navigate({ to: "/settings/mcp-servers/$id", params: { id: SENTRY_WORK_ID } }),
    );
    await screen.findByRole("heading", { level: 1, name: "sentry" });
    expect(live.readTopics().filter((topic) => topic === HELD)).toHaveLength(1);

    world.servers = [];
    act(() => {
      live.pushInvalidation("mcpServer", [SENTRY_WORK_ID], { kind: "deleted" });
    });
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(LIST_PATH);
    });

    await act(() => router.navigate({ to: "/settings/skills" }));
    await waitFor(() => {
      expect(live.readTopics()).not.toContain(HELD);
    });
  });
});
