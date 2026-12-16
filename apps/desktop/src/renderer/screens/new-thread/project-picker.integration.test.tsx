/**
 * Tests the project picker as the sidebar's New thread opens it: its rows,
 * the keys that move between them and pick one, and the ways it closes.
 */
import { describe, expect, it } from "vitest";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { DesktopPlatform } from "../../../ipc/platform/desktop-platform";
import {
  buildSidebarHandlers,
  CONTROLLER_URL,
  createFakeBridge,
  FIXTURE_THREAD_IDS,
  readFieldText,
  renderApp,
  SIDEBAR_FIXTURE,
  stubApi,
} from "../../app/testing";

const [WEBSHOP, OPS] = SIDEBAR_FIXTURE.projects;

/** Where the tests start: a thread, so a draft that opens is the picker's doing. */
const THREAD_PATH = `/threads/${FIXTURE_THREAD_IDS.flaky}`;

/**
 * Opens the app signed in at a thread, presses New thread, and returns the
 * picker's dialog and its rows with the app.
 */
const openPicker = async (platform: DesktopPlatform = "mac") => {
  stubApi(buildSidebarHandlers(SIDEBAR_FIXTURE));
  const app = await renderApp(
    createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer", platform }),
    { path: THREAD_PATH },
  );
  const newThread = platform === "mac" ? "New thread ⌘N" : "New thread Ctrl+N";
  await userEvent.click(await screen.findByRole("button", { name: newThread }));
  const dialog = await screen.findByRole<HTMLDialogElement>("dialog", { name: "New thread in" });
  const rows = within(dialog).getAllByRole("button");
  return { dialog, rows, ...app };
};

describe("the project picker", () => {
  it("lists projects with shortcuts, wraps arrow focus, opens on Enter, and opens New project from the last row", async () => {
    const { rows, router } = await openPicker();
    expect(rows.map((row) => row.textContent)).toEqual([
      "webshop" + "1 repo · webshop · 3 threads · 1 workspace" + "⌘1",
      "ops" + "2 repos · ops-infra, ops-runbooks · 1 thread · 0 workspaces" + "⌘2",
      "New project",
    ]);
    expect(document.activeElement).toBe(rows[0]);

    await userEvent.keyboard("{ArrowDown}{ArrowDown}");
    expect(document.activeElement).toBe(rows[2]);
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(rows[0]);
    await userEvent.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(rows[2]);
    await userEvent.keyboard("{ArrowUp}{Enter}");

    await waitFor(() => {
      expect(router.state.location.href).toBe(`/?project=${OPS!.id}`);
    });
    expect(screen.queryByRole("dialog", { name: "New thread in" })).toBeNull();

    // Last row opens New project dialog.
    await userEvent.click(screen.getByRole("button", { name: "New thread ⌘N" }));
    const dialog = await screen.findByRole("dialog", { name: "New thread in" });
    await userEvent.click(within(dialog).getByRole("button", { name: "New project" }));
    expect(await screen.findByRole("dialog", { name: "New project" })).toBeTruthy();
  });

  it("offers No project when there are no projects and opens / on Enter", async () => {
    stubApi(buildSidebarHandlers({ ...SIDEBAR_FIXTURE, projects: [] }));
    const { router } = await renderApp(
      createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" }),
      { path: THREAD_PATH },
    );
    await userEvent.click(await screen.findByRole("button", { name: "New thread ⌘N" }));
    const dialog = await screen.findByRole("dialog", { name: "New thread in" });
    const rows = within(dialog).getAllByRole("button");

    expect(rows.map((row) => row.textContent)).toEqual(["No project", "New project"]);
    expect(document.activeElement).toBe(rows[0]);
    await userEvent.keyboard("{Enter}");

    await waitFor(() => {
      expect(router.state.location.href).toBe("/");
    });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("handles Mac ⌘n and swallows stray ⌘ keys, while Linux uses Ctrl+n", async () => {
    const { dialog, router } = await openPicker("mac");
    const row = document.activeElement!;

    // Mac ignores Ctrl+1 and unused Meta+3, and swallows Meta+3 / Meta+Enter.
    await userEvent.keyboard("{Control>}1{/Control}");
    expect(fireEvent.keyDown(row, { key: "3", metaKey: true })).toBe(false);
    expect(fireEvent.keyDown(row, { key: "Enter", metaKey: true })).toBe(false);
    expect(dialog.open).toBe(true);
    expect(router.state.location.pathname).toBe(THREAD_PATH);

    await userEvent.keyboard("{Meta>}1{/Meta}");
    await waitFor(() => {
      expect(router.state.location.href).toBe(`/?project=${WEBSHOP!.id}`);
    });

    // Linux uses Ctrl+n and ignores Meta+n.
    cleanup();
    const linux = await openPicker("linux");
    await userEvent.keyboard("{Meta>}2{/Meta}");
    expect(linux.router.state.location.pathname).toBe(THREAD_PATH);
    await userEvent.keyboard("{Control>}2{/Control}");
    await waitFor(() => {
      expect(linux.router.state.location.href).toBe(`/?project=${OPS!.id}`);
    });
  });

  it("returns focus to the message field without losing text when picking the open draft's project", async () => {
    stubApi(buildSidebarHandlers(SIDEBAR_FIXTURE));
    const { router } = await renderApp(
      createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" }),
      { path: `/?project=${WEBSHOP!.id}` },
    );
    const field = await screen.findByRole("textbox", { name: "Message" });
    await userEvent.type(field, "Look at checkout");
    await userEvent.click(screen.getByRole("button", { name: "New thread ⌘N" }));
    await screen.findByRole("dialog", { name: "New thread in" });

    await userEvent.keyboard("{Meta>}1{/Meta}");

    await waitFor(() => {
      expect(document.activeElement).toBe(field);
    });
    expect(router.state.location.href).toBe(`/?project=${WEBSHOP!.id}`);
    expect(readFieldText(field)).toBe("Look at checkout");
  });

  it("dismisses on Escape or scrim click, and stays open on inside click or inside-to-scrim drag", async () => {
    const { dialog, router } = await openPicker();

    await userEvent.click(within(dialog).getByText("New thread in"));
    await userEvent.pointer([
      { keys: "[MouseLeft>]", target: within(dialog).getByText("New thread in") },
      { target: dialog },
      { keys: "[/MouseLeft]" },
    ]);
    expect(dialog.open).toBe(true);

    await userEvent.click(dialog);
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "New thread in" })).toBeNull();
    });
    expect(router.state.location.pathname).toBe(THREAD_PATH);

    await userEvent.click(screen.getByRole("button", { name: "New thread ⌘N" }));
    await screen.findByRole("dialog", { name: "New thread in" });
    await userEvent.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "New thread in" })).toBeNull();
    });
  });
});
