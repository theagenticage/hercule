/**
 * Tests the thread's side pane, its Subagents surface, the tally pill that
 * opens it and the header row beside it, against a stubbed controller. The
 * tests drive the app only through `renderApp`, and never import the
 * screen's own modules.
 *
 * The pane's layout is kept in `sessionStorage`, which `renderApp` does not
 * replace, so every test clears it afterwards.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Session, Subagent } from "@hercule/contract";
import { renderApp, stubApi, type Call, type Handler } from "../../../../app/testing";
import { SESSION_ID, buildController, buildSession, buildSubagent } from "./-fixtures";

/** A thread whose harness has reported token usage. */
const REPORTED_SESSION = buildSession({ usage: { inputTokens: 40_000, outputTokens: 2_300 } });

/** A running subagent the session's own agent started, with one running child. */
const EXPLORER = buildSubagent({
  id: "toolu_explore_auth",
  description: "Explore the auth module",
  agentType: "Explore",
  toolCalls: 2,
  activity: "Reading src/auth/session.ts",
  startedAt: "2026-09-08T10:00:01.000Z",
});

const READER = buildSubagent({
  id: "toolu_read_tests",
  parentSubagentId: EXPLORER.id,
  description: "Read the auth tests",
  toolCalls: 1,
  startedAt: "2026-09-08T10:00:05.000Z",
});

const PLANNER = buildSubagent({
  id: "toolu_plan_fix",
  description: "Plan the fix",
  status: "completed",
  toolCalls: 4,
  result: "Change the cookie's SameSite flag.",
  startedAt: "2026-09-08T09:59:30.000Z",
  endedAt: "2026-09-08T10:00:00.000Z",
});

const SUBAGENTS: readonly Subagent[] = [PLANNER, EXPLORER, READER];

const openThread = async ({
  session = REPORTED_SESSION,
  subagents = SUBAGENTS,
  path = `/threads/${SESSION_ID}`,
  extra = {},
}: {
  readonly session?: Session;
  readonly subagents?: readonly Subagent[];
  readonly path?: string;
  readonly extra?: Readonly<Record<string, Handler>>;
} = {}) => {
  const api = stubApi(
    buildController(
      { session, subagents },
      { [`POST /api/v1/sessions/${SESSION_ID}/interrupt`]: { body: session }, ...extra },
    ),
  );
  const app = await renderApp({ path, api: api.fetch, token: "held" });
  return { ...app, api };
};

/**
 * Opens the pane with the header's toggle, then its Subagents surface from
 * "Open a surface", and returns the pane.
 */
const openPane = async (user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> => {
  await user.click(await screen.findByRole("button", { name: "Show the side pane" }));
  const pane = await screen.findByRole("complementary", { name: "Side pane" });
  const chooser = within(pane).getByRole("region", { name: "Open a surface" });
  await user.click(within(chooser).getByRole("button", { name: /Subagents/ }));
  return pane;
};

/** Returns the interrupt calls the app sent, by their payload. */
const readInterrupts = (calls: readonly Call[]): readonly unknown[] =>
  calls
    .filter(
      (call) => call.method === "POST" && call.path === `/api/v1/sessions/${SESSION_ID}/interrupt`,
    )
    .map((call) => call.body);

afterEach(() => {
  vi.restoreAllMocks();
  sessionStorage.clear();
});

describe("Side pane: opening and closing", () => {
  it(`is closed until the header's toggle opens it on "Open a surface"`, async () => {
    const user = userEvent.setup();
    await openThread();
    await user.click(await screen.findByRole("button", { name: "Show the side pane" }));

    const pane = await screen.findByRole("complementary", { name: "Side pane" });
    const chooser = within(pane).getByRole("region", { name: "Open a surface" });
    expect(within(chooser).getByRole("button", { name: /Subagents/ })).toBeDefined();
    // The chooser lists what the "+" would, so the "+" is left out while it shows.
    expect(within(pane).queryByRole("button", { name: "Open a surface" })).toBeNull();
    expect(within(pane).queryAllByRole("tab")).toHaveLength(0);
    expect(
      screen.getByRole("button", { name: "Hide the side pane" }).getAttribute("aria-pressed"),
    ).toBe("true");
  });

  it("opens a surface with its key while the chooser shows, but not from a text field", async () => {
    const user = userEvent.setup();
    await openThread();
    await user.click(await screen.findByRole("button", { name: "Show the side pane" }));
    const pane = await screen.findByRole("complementary", { name: "Side pane" });

    // Typed into the composer, the key stays the composer's.
    await user.click(await screen.findByRole("textbox"));
    await user.keyboard("s");
    expect(within(pane).queryAllByRole("tab")).toHaveLength(0);

    // Held with a modifier, it keeps the browser's meaning.
    await user.click(document.body);
    await user.keyboard("{Control>}s{/Control}");
    expect(within(pane).queryAllByRole("tab")).toHaveLength(0);

    await user.keyboard("s");
    const tab = await within(pane).findByRole("tab", { name: "Subagents" });
    expect(tab.getAttribute("aria-selected")).toBe("true");
    // The pane owned the focus, so it moves to the tab the key opened.
    expect(document.activeElement).toBe(tab);
  });

  it("closes when its last tab closes, and with its own close button", async () => {
    const user = userEvent.setup();
    await openThread();

    let pane = await openPane(user);
    await user.click(within(pane).getByRole("button", { name: "Close Subagents" }));
    await waitFor(() => {
      expect(screen.queryByRole("complementary", { name: "Side pane" })).toBeNull();
    });
    // The focus goes back to the toggle that opens the pane again.
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Show the side pane" }));

    pane = await openPane(user);
    await user.click(within(pane).getByRole("button", { name: "Close the side pane" }));
    await waitFor(() => {
      expect(screen.queryByRole("complementary", { name: "Side pane" })).toBeNull();
    });
  });

  it("maximizes over the main column, which Esc gives back once the menu above it is closed", async () => {
    const user = userEvent.setup();
    await openThread();
    const pane = await openPane(user);
    const main = screen.getByRole("main");
    expect(main.closest("[inert]")).toBeNull();

    await user.click(within(pane).getByRole("button", { name: "Maximize the side pane" }));

    const maximize = within(pane).getByRole("button", { name: "Maximize the side pane" });
    expect(maximize.getAttribute("aria-pressed")).toBe("true");
    expect(maximize.getAttribute("title")).toBe("Return to the split");
    // Covered, the main column stays laid out and the keyboard cannot reach it.
    expect(main.closest("[inert]")).not.toBeNull();
    expect(within(pane).queryByRole("separator")).toBeNull();

    // Esc first closes the menu over the pane, and only then leaves the maximized pane.
    await user.click(within(pane).getByRole("button", { name: "Open a surface" }));
    await screen.findByRole("menu", { name: "Open a surface" });
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByRole("menu", { name: "Open a surface" })).toBeNull();
    });
    expect(maximize.getAttribute("aria-pressed")).toBe("true");

    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(maximize.getAttribute("aria-pressed")).toBe("false");
    });
    expect(main.closest("[inert]")).toBeNull();
    expect(screen.getByRole("complementary", { name: "Side pane" })).toBe(pane);
  });

  it("lets Esc close the command palette before it leaves the maximized pane", async () => {
    const user = userEvent.setup();
    await openThread();
    const pane = await openPane(user);
    await user.click(within(pane).getByRole("button", { name: "Maximize the side pane" }));
    const maximize = within(pane).getByRole("button", { name: "Maximize the side pane" });

    await user.keyboard("{Control>}k{/Control}");
    await screen.findByRole("dialog", { name: "Search" });
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Search" })).toBeNull();
    expect(maximize.getAttribute("aria-pressed")).toBe("true");

    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(maximize.getAttribute("aria-pressed")).toBe("false");
    });
  });

  it("opens from the tally pill, which then hides it again", async () => {
    const user = userEvent.setup();
    await openThread();
    const tally = await screen.findByRole("button", { name: /^Subagents/ });
    expect(tally.getAttribute("aria-pressed")).toBe("false");

    await user.click(tally);

    const pane = await screen.findByRole("complementary", { name: "Side pane" });
    expect(within(pane).getByRole("tab", { name: "Subagents" })).toBeDefined();
    expect(tally.getAttribute("aria-pressed")).toBe("true");

    await user.click(tally);
    await waitFor(() => {
      expect(screen.queryByRole("complementary", { name: "Side pane" })).toBeNull();
    });
  });
});

describe("Side pane: the Subagents surface", () => {
  it("lists every subagent as a tree, with the footer's summary and total tokens", async () => {
    const user = userEvent.setup();
    await openThread();
    const pane = await openPane(user);

    const explorer = await within(pane).findByRole("link", { name: "Explore the auth module" });
    const row = explorer.closest("li");
    if (row === null) throw new Error("the subagent's link sits in no row");
    // The child sits in its parent's row, on the rail under it.
    expect(within(row).getByRole("link", { name: "Read the auth tests" })).toBeDefined();
    expect(within(row).getByText("Reading src/auth/session.ts")).toBeDefined();
    expect(within(pane).getByText("Change the cookie's SameSite flag.")).toBeDefined();
    expect(within(pane).getByText("2 running · 1 settled")).toBeDefined();
    expect(within(pane).getByText("Σ 42.3k tok")).toBeDefined();
  });

  it("opens a subagent's page from its row, and marks that row current", async () => {
    const user = userEvent.setup();
    const { router } = await openThread();
    const pane = await openPane(user);

    await user.click(await within(pane).findByRole("link", { name: "Read the auth tests" }));

    await waitFor(() => {
      expect(router.state.location.pathname).toBe(`/threads/${SESSION_ID}/subagents/${READER.id}`);
    });
    // The pane stays open across the move to the subagent's page.
    const stayed = screen.getByRole("complementary", { name: "Side pane" });
    await waitFor(() => {
      expect(
        within(stayed)
          .getByRole("link", { name: "Read the auth tests" })
          .getAttribute("aria-current"),
      ).toBe("page");
    });
    expect(
      within(stayed)
        .getByRole("link", { name: "Explore the auth module" })
        .getAttribute("aria-current"),
    ).toBeNull();
  });

  it("stops one running subagent from its row", async () => {
    const user = userEvent.setup();
    const { api } = await openThread();
    const pane = await openPane(user);

    const reader = await within(pane).findByRole("link", { name: "Read the auth tests" });
    const row = reader.closest("li");
    if (row === null) throw new Error("the subagent's link sits in no row");
    await user.click(within(row).getByRole("button", { name: "Stop" }));

    await waitFor(() => {
      expect(readInterrupts(api.calls)).toEqual([{ subagentId: READER.id }]);
    });
  });

  it("stops everything with Stop all", async () => {
    const user = userEvent.setup();
    const { api } = await openThread();
    const pane = await openPane(user);

    await user.click(await within(pane).findByRole("button", { name: "Stop all" }));

    await waitFor(() => {
      expect(readInterrupts(api.calls)).toEqual([{}]);
    });
  });
});
