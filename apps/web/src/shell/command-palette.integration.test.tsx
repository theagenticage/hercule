/**
 * Tests the command palette through the whole app: its chord, the sidebar's
 * Search, the keyboard inside it, where the focus goes, and what its rows do.
 * jsdom reports no Mac, so the chord is Ctrl+K.
 */
import { describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Project, Session } from "@hercule/contract";
import { buildProject, buildSession } from "@hercule/client-core/threads/testing";
import { renderApp, stubApi } from "../app/testing";

const WEBSHOP: Project = buildProject("01a06d02-4000-7000-8000-000000000001", "Webshop");

/** The ids the fixture names in words, as the UUIDv7 ids the contract accepts. */
const WIRE_IDS = {
  permissionProfileId: "01a06d02-3000-7000-8000-000000000001",
  providerAccountId: "01a06d02-1000-7000-8000-000000000001",
  runnerId: "01a06d02-5000-7000-8000-000000000001",
} as const;

const SESSIONS: readonly Session[] = [
  buildSession({
    ...WIRE_IDS,
    id: "01a06d02-2000-7000-8000-000000000001",
    title: "Fix the login redirect",
    projectId: WEBSHOP.id,
    lastActivityAt: "2026-12-11T09:00:00.000Z",
  }),
  buildSession({
    ...WIRE_IDS,
    id: "01a06d02-2000-7000-8000-000000000002",
    title: "Write the changelog",
    lastActivityAt: "2026-12-12T08:00:00.000Z",
  }),
];

const openApp = (path = "/tasks") =>
  renderApp({
    path,
    api: stubApi({
      "GET /api/v1/setup": { body: { complete: true } },
      "GET /api/v1/settings": {
        body: {
          controller: {},
          user: { "onboarding.completedSteps": ["timezone", "assistant"], timezone: "UTC" },
        },
      },
      "GET /api/v1/sessions": { body: { items: SESSIONS } },
      "GET /api/v1/projects": { body: { items: [WEBSHOP] } },
      "GET /api/v1/assistants": { body: { items: [] } },
    }).fetch,
    token: "held",
  });

const pressChord = (user: ReturnType<typeof userEvent.setup>) =>
  user.keyboard("{Control>}k{/Control}");

const findPalette = () => screen.findByRole("dialog", { name: "Search" });

const readOptions = (palette: HTMLElement): string[] =>
  within(palette)
    .queryAllByRole("option")
    .map((option) => option.textContent ?? "");

const readSelected = (palette: HTMLElement): string | undefined =>
  within(palette)
    .queryAllByRole("option")
    .find((option) => option.getAttribute("aria-selected") === "true")?.textContent ?? undefined;

describe("the command palette", () => {
  it("opens on Ctrl+K, lists recent threads first, and opens the one the arrows select", async () => {
    const user = userEvent.setup();
    const { router } = await openApp();

    await pressChord(user);
    const palette = await findPalette();
    const field = within(palette).getByRole("combobox", { name: "Search" });
    expect(document.activeElement).toBe(field);
    await waitFor(() => {
      expect(readOptions(palette)[0]).toMatch(/^Write the changelog/);
    });
    expect(readOptions(palette)[1]).toMatch(/^Fix the login redirect/);

    await user.keyboard("{ArrowDown}");
    expect(readSelected(palette)).toMatch(/^Fix the login redirect/);
    expect(field.getAttribute("aria-activedescendant")).toBe(
      within(palette).getAllByRole("option")[1]!.id,
    );
    await user.keyboard("{Enter}");

    await waitFor(() => {
      expect(router.state.location.pathname).toBe(`/threads/${SESSIONS[0]!.id}`);
    });
    expect(screen.queryByRole("dialog", { name: "Search" })).toBeNull();
  });

  it("finds a thread by its project's name, and a project that starts a draft", async () => {
    const user = userEvent.setup();
    const { router } = await openApp();

    await pressChord(user);
    const palette = await findPalette();
    await user.keyboard("webshop");

    await waitFor(() => {
      expect(readOptions(palette)).toEqual([
        "Webshopnew thread",
        expect.stringMatching(/^Fix the login redirectWebshop/),
      ]);
    });
    await user.keyboard("{Enter}");
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/threads/new");
    });
    expect(router.state.location.search).toEqual({ project: WEBSHOP.id });
  });

  it("opens from the sidebar's Search and gives the focus back on Esc and on the chord", async () => {
    const user = userEvent.setup();
    await openApp();
    const search = screen.getByRole("button", { name: /^Search/ });
    expect(search.getAttribute("aria-keyshortcuts")).toBe("Control+K");

    await user.click(search);
    await findPalette();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Search" })).toBeNull();
    expect(document.activeElement).toBe(search);

    await pressChord(user);
    await findPalette();
    await pressChord(user);
    expect(screen.queryByRole("dialog", { name: "Search" })).toBeNull();
    expect(document.activeElement).toBe(search);
  });

  it("runs a command found after >, and New thread asks for the project", async () => {
    const user = userEvent.setup();
    const { router } = await openApp();

    await pressChord(user);
    let palette = await findPalette();
    await user.keyboard(">secrets");
    expect(readOptions(palette)).toEqual(["Settings: Secrets"]);
    await user.keyboard("{Enter}");
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/settings/secrets");
    });

    await pressChord(user);
    palette = await findPalette();
    await user.keyboard(">nothing like this");
    expect(within(palette).getByRole("status").textContent).toBe("No commands match.");
    await user.clear(within(palette).getByRole("combobox"));
    await user.keyboard("new thread{Enter}");
    expect(await screen.findByRole("dialog", { name: "New thread in" })).toBeDefined();
    expect(screen.queryByRole("dialog", { name: "Search" })).toBeNull();
  });

  it("does not open over another overlay", async () => {
    const user = userEvent.setup();
    await openApp();

    await user.keyboard("?");
    expect(await screen.findByLabelText("Marks legend")).toBeDefined();
    await pressChord(user);

    // The legend is still open, so nothing has redrawn the page in between.
    expect(screen.getByLabelText("Marks legend")).toBeDefined();
    expect(screen.queryByRole("dialog", { name: "Search" })).toBeNull();
  });
});
