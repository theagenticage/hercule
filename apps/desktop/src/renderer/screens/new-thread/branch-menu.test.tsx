/**
 * Tests the starting revision menu's reads: the branches are read when the
 * menu opens, a search is sent once the typing pauses, and the menu says why
 * the list is short.
 */
import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { createClient, MENU_BRANCHES_PER_KIND, type BranchField } from "@hercule/client-core";
import { createQueryClient } from "../../app/query-client";
import { CONTROLLER_URL, stubApi, type Handler } from "../../app/testing";
import { BranchMenu } from "./branch-menu";

const route = vi.hoisted(() => ({ client: undefined as unknown }));

// The menu reads its client from the route's context, which these tests do
// not render a router for.
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useRouteContext: () => ({ controller: { client: route.client } }),
}));

const REPO_ID = "01a06d02-7100-7000-8000-000000000001";
const RUNNER_ID = "01a06d02-5000-7000-8000-000000000001";
const OTHER_RUNNER_ID = "01a06d02-5000-7000-8000-000000000002";
const BRANCHES_PATH = `GET /api/v1/resources/${REPO_ID}/branches`;

const FIELD: BranchField = {
  header: "Starting revision",
  note: "the new workspace starts from it",
  label: "From remote default",
  value: "remote:",
  glyph: false,
  locked: null,
  rows: [
    {
      key: "current",
      label: "Current working copy",
      startingRevision: { kind: "current" },
      badge: "current",
      dimmed: null,
    },
    {
      key: "remote:",
      label: "Remote default",
      startingRevision: { kind: "remote" },
      badge: "default",
      dimmed: null,
    },
  ],
  search: { resourceId: REPO_ID, runnerId: RUNNER_ID },
  foot: null,
};

/** Opens the menu over a controller that answers the branch read with `answer`. */
const openMenu = (answer: Handler, field: BranchField = FIELD) => {
  const calls = stubApi({ [BRANCHES_PATH]: answer });
  route.client = createClient({ baseUrl: CONTROLLER_URL, token: "bearer" });
  const onPick = vi.fn();
  render(
    <QueryClientProvider client={createQueryClient()}>
      <BranchMenu field={field} onPick={onPick} />
    </QueryClientProvider>,
  );
  const searches = () =>
    calls.filter((call) => call.path.endsWith("/branches")).map((call) => call.search);
  return { onPick, searches };
};

describe("the starting revision menu's branch list", () => {
  it("reads the newest branches when it opens and lists them below the fixed rows", async () => {
    const { onPick, searches } = openMenu({
      body: { local: ["fix/cart", "main"], remote: ["main"], truncated: false },
    });

    await userEvent.click(await screen.findByRole("button", { name: "Remote branch: main" }));

    expect(searches()).toEqual([
      `?runnerId=${RUNNER_ID}&text=&maxBranches=${String(MENU_BRANCHES_PER_KIND)}`,
    ]);
    expect(screen.getByRole("button", { name: "Local branch: fix/cart" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Current working copy/ })).toBeTruthy();
    expect(onPick.mock.calls).toEqual([[{ kind: "remote", branch: "main" }]]);
  });

  it("sends one search for the typed text once the typing pauses, and keeps the fixed rows", async () => {
    const { searches } = openMenu((call) => ({
      body: call.search.includes("text=fix")
        ? { local: ["fix/cart"], remote: [], truncated: false }
        : { local: ["main"], remote: [], truncated: true },
    }));
    expect(await screen.findByText("More branches match. Type to narrow the list.")).toBeTruthy();

    await userEvent.type(screen.getByRole("textbox", { name: "Filter branches" }), "fix");

    expect(await screen.findByRole("button", { name: "Local branch: fix/cart" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Local branch: main" })).toBeNull();
    expect(screen.queryByText(/More branches match/)).toBeNull();
    expect(searches()).toEqual([
      `?runnerId=${RUNNER_ID}&text=&maxBranches=${String(MENU_BRANCHES_PER_KIND)}`,
      `?runnerId=${RUNNER_ID}&text=fix&maxBranches=${String(MENU_BRANCHES_PER_KIND)}`,
    ]);
    expect(screen.getByRole("button", { name: /^Current working copy/ })).toBeTruthy();
  });

  it("says no branch matches when the search finds none", async () => {
    openMenu({ body: { local: [], remote: [], truncated: false } });
    await userEvent.type(await screen.findByRole("textbox", { name: "Filter branches" }), "zz");

    expect(await screen.findByText('No branch name contains "zz".')).toBeTruthy();
  });

  it("says it is reading, not that nothing matches, while a new search is on its way", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    openMenu(async (call) => {
      if (call.search.includes("text=main")) await gate;
      return {
        body: call.search.includes("text=main")
          ? { local: ["main"], remote: [], truncated: false }
          : { local: [], remote: [], truncated: false },
      };
    });
    const filter = await screen.findByRole("textbox", { name: "Filter branches" });
    await userEvent.type(filter, "zz");
    expect(await screen.findByText('No branch name contains "zz".')).toBeTruthy();

    await userEvent.clear(filter);
    await userEvent.type(filter, "main");

    expect(await screen.findByText("Reading branches…")).toBeTruthy();
    expect(screen.queryByText(/No branch name contains/)).toBeNull();
    release();
    expect(await screen.findByRole("button", { name: "Local branch: main" })).toBeTruthy();
    expect(screen.queryByText("Reading branches…")).toBeNull();
  });

  it("drops the rows of the previous runner while the new runner's branches are read", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls = stubApi({
      [BRANCHES_PATH]: async (call) => {
        if (call.search.includes(`runnerId=${OTHER_RUNNER_ID}`)) {
          await gate;
          return { body: { local: ["other"], remote: [], truncated: false } };
        }
        return { body: { local: ["main"], remote: [], truncated: false } };
      },
    });
    route.client = createClient({ baseUrl: CONTROLLER_URL, token: "bearer" });
    const tree = (runnerId: string) => (
      <QueryClientProvider client={queryClient}>
        <BranchMenu
          field={{ ...FIELD, search: { resourceId: REPO_ID, runnerId } }}
          onPick={vi.fn()}
        />
      </QueryClientProvider>
    );
    const queryClient = createQueryClient();
    const { rerender } = render(tree(RUNNER_ID));
    expect(await screen.findByRole("button", { name: "Local branch: main" })).toBeTruthy();

    rerender(tree(OTHER_RUNNER_ID));

    expect(await screen.findByText("Reading branches…")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Local branch: main" })).toBeNull();
    release();
    expect(await screen.findByRole("button", { name: "Local branch: other" })).toBeTruthy();
    expect(calls.length).toBeGreaterThan(1);
  });

  it("says why the runner could not list branches", async () => {
    openMenu({
      body: {
        local: [],
        remote: [],
        truncated: false,
        unavailableReason: "moss is too old to list branches",
      },
    });

    expect(await screen.findByText("moss is too old to list branches")).toBeTruthy();
  });

  it("says that reading failed, once, without retrying", async () => {
    const { searches } = openMenu({
      status: 500,
      body: { error: { code: "internal", message: "boom" } },
    });

    await waitFor(() => {
      expect(screen.getByText(/^Branches could not be read/)).toBeTruthy();
    });
    expect(searches()).toHaveLength(1);
  });

  it("draws no filter and reads nothing when the field has no repo to search", () => {
    const { searches } = openMenu({ body: {} }, { ...FIELD, search: null });

    expect(screen.queryByRole("textbox")).toBeNull();
    expect(searches()).toEqual([]);
  });
});
