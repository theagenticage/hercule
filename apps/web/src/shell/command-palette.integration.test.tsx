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
import { renderApp, stubApi, type Call, type Handler } from "../app/testing";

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

/**
 * Returns a handler that answers a list as the controller does: the items
 * `keep` lets through for the request's query, `size` to a page, each page
 * naming the next by its cursor.
 */
const servePages =
  <Item,>(
    items: () => readonly Item[],
    size: number,
    keep: (item: Item, query: URLSearchParams) => boolean = () => true,
  ) =>
  (call: Call): { readonly body: unknown } => {
    const query = new URLSearchParams(call.search);
    const kept = items().filter((item) => keep(item, query));
    const start = Number(query.get("cursor") ?? "0");
    const end = start + size;
    return {
      body: {
        items: kept.slice(start, end),
        ...(end < kept.length ? { nextCursor: String(end) } : {}),
      },
    };
  };

/** Keeps a session as `session.query` does for the `kind` and `archived` filters. */
const keepSession = (session: Session, query: URLSearchParams): boolean =>
  (!query.has("kind") || query.getAll("kind").includes(session.kind)) &&
  (query.get("archived") !== "false" || session.archived === undefined);

/** The palette's reads of the sessions: the ones that ask for Threads alone. */
const readPaletteCalls = (calls: readonly Call[]): readonly Call[] =>
  calls.filter((call) => call.path === "/api/v1/sessions" && call.search.includes("kind=thread"));

const openApp = ({
  path = "/tasks",
  sessions = { body: { items: SESSIONS } },
  projects = { body: { items: [WEBSHOP] } },
}: {
  readonly path?: string;
  readonly sessions?: Handler;
  readonly projects?: Handler;
} = {}) => {
  const api = stubApi({
    "GET /api/v1/setup": { body: { complete: true } },
    "GET /api/v1/settings": {
      body: {
        controller: {},
        user: { "onboarding.completedSteps": ["timezone", "assistant"], timezone: "UTC" },
      },
    },
    "GET /api/v1/sessions": sessions,
    "GET /api/v1/projects": projects,
    "GET /api/v1/assistants": { body: { items: [] } },
  });
  return renderApp({ path, api: api.fetch, token: "held" }).then((app) => ({ ...app, api }));
};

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

  it("reads afresh on every opening, and never shows the last opening's rows meanwhile", async () => {
    const user = userEvent.setup();
    let threads: readonly Session[] = [SESSIONS[0]!];
    let held: Promise<void> = Promise.resolve();
    const { api } = await openApp({
      sessions: async (call) => {
        if (call.search.includes("kind=thread")) await held;
        return servePages(() => threads, 50, keepSession)(call);
      },
    });

    await pressChord(user);
    let palette = await findPalette();
    await waitFor(() => {
      expect(readOptions(palette)[0]).toMatch(/^Fix the login redirect/);
    });
    await user.keyboard("{Escape}");

    // Another client renames the thread, starts one and archives one.
    threads = [
      { ...SESSIONS[0]!, title: "Fix the SSO login redirect" },
      { ...SESSIONS[1]!, archived: { at: "2026-12-12T09:00:00.000Z", by: "user" } },
      buildSession({
        ...WIRE_IDS,
        id: "01a06d02-2000-7000-8000-000000000003",
        title: "Rotate the staging keys",
        lastActivityAt: "2026-12-12T09:30:00.000Z",
      }),
    ];
    let release = (): void => {};
    held = new Promise((resolve) => {
      release = resolve;
    });
    await pressChord(user);
    palette = await findPalette();
    await user.keyboard("login");
    // Until this opening's read answers, it finds commands alone.
    expect(within(palette).getByRole("status").textContent).toBe("Reading threads…");
    expect(readOptions(palette)).toEqual([]);

    release();
    await waitFor(() => {
      expect(readOptions(palette)).toEqual([expect.stringMatching(/^Fix the SSO login redirect/)]);
    });
    await user.clear(within(palette).getByRole("combobox"));
    expect(readOptions(palette).slice(0, 2)).toEqual([
      expect.stringMatching(/^Rotate the staging keys/),
      expect.stringMatching(/^Fix the SSO login redirect/),
    ]);
    // One read per opening, however much was typed.
    expect(readPaletteCalls(api.calls)).toHaveLength(2);
  });

  it("asks for no further page once it closes during its read", async () => {
    const user = userEvent.setup();
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let paletteReads = 0;
    const { api } = await openApp({
      sessions: async (call) => {
        if (!call.search.includes("kind=thread")) return { body: { items: SESSIONS } };
        paletteReads += 1;
        if (paletteReads > 1) return servePages(() => SESSIONS, 50, keepSession)(call);
        // The first opening's first page answers only once the palette is closed, naming a next page.
        await held;
        return { body: { items: [SESSIONS[1]], nextCursor: "1" } };
      },
    });

    await pressChord(user);
    await findPalette();
    await user.keyboard("{Escape}");
    release();

    // A later opening's read has answered by the time a page the first could still ask for is asked.
    await pressChord(user);
    const palette = await findPalette();
    await waitFor(() => {
      expect(readOptions(palette)[0]).toMatch(/^Write the changelog/);
    });
    expect(
      readPaletteCalls(api.calls).map((call) => new URLSearchParams(call.search).get("cursor")),
    ).toEqual([null, null]);
  });

  it("finds every open thread and project, past the pages that newer runs and assistants fill", async () => {
    const user = userEvent.setup();
    const agentId = "01a06d02-6000-7000-8000-000000000001";
    const steps = [1, 2, 3].map((n) =>
      buildSession({
        ...WIRE_IDS,
        id: `01a06d02-7000-7000-8000-00000000000${String(n)}`,
        title: `Triage step ${String(n)}`,
        agentId,
        runId: `01a06d02-8000-7000-8000-00000000000${String(n)}`,
      }),
    );
    const assistant = buildSession({
      ...WIRE_IDS,
      id: "01a06d02-7000-7000-8000-000000000009",
      title: "Morning login digest",
      agentId,
      conversationId: "01a06d02-9000-7000-8000-000000000001",
    });
    const old = (n: number, title: string, over: Partial<Session> = {}): Session =>
      buildSession({
        ...WIRE_IDS,
        id: `01a06d02-2000-7000-8000-00000000001${String(n)}`,
        title,
        createdAt: "2026-10-01T09:00:00.000Z",
        ...over,
      });
    // Newest first, as the controller orders them: the steps and the assistant
    // fill the first pages of an unfiltered read.
    const sessions = [
      ...steps,
      assistant,
      old(1, "Fix the old login form", {
        archived: { at: "2026-11-01T09:00:00.000Z", by: "user" },
      }),
      old(2, "Fix the login redirect", { lastActivityAt: "2026-12-12T10:00:00.000Z" }),
      old(3, "Write the changelog"),
      old(4, "Plan the login audit"),
    ];
    const projects = [
      WEBSHOP,
      buildProject("01a06d02-4000-7000-8000-000000000002", "Ops"),
      buildProject("01a06d02-4000-7000-8000-000000000003", "Billing"),
    ];
    const { api } = await openApp({
      sessions: servePages(() => sessions, 2, keepSession),
      projects: servePages(() => projects, 1),
    });

    await pressChord(user);
    const palette = await findPalette();
    await waitFor(() => {
      expect(readOptions(palette)[0]).toMatch(/^Fix the login redirect/);
    });
    await user.keyboard("login");
    expect(readOptions(palette)).toEqual([
      expect.stringMatching(/^Fix the login redirect/),
      expect.stringMatching(/^Plan the login audit/),
    ]);
    await user.clear(within(palette).getByRole("combobox"));
    await user.keyboard("billing");
    expect(readOptions(palette)).toEqual(["Billingnew thread"]);
    // The controller filters the threads, so no page carries a step or an assistant.
    expect(
      readPaletteCalls(api.calls).map((call) => new URLSearchParams(call.search).get("archived")),
    ).toEqual(["false", "false"]);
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
