/**
 * Tests the content of a Draft Thread's lip menus: the workspace, branch and
 * machine menus. Each draws its rows, checks the current one, draws a row
 * that cannot be picked as text rather than a button, and hands a picked
 * row's value to `onPick`.
 */
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { BranchField, MachineRow, WorkspaceMenu, WorkspacePick } from "@hercule/client-core";
import type { StartingRevision } from "@hercule/contract";
import { readMenuLines } from "../thread/testing";
import {
  BranchMenuContent,
  MachineMenuContent,
  WorkspaceMenuContent,
  type BranchMenuSearch,
} from "./lip-menus";

describe("the workspace menu", () => {
  const NEW_WORKSPACE: WorkspacePick = {
    kind: "ephemeral",
    checkouts: [{ resourceId: "webshop-repo" }],
  };
  const MENU: WorkspaceMenu = {
    label: "Main workspace",
    rows: [
      {
        key: "primary",
        pick: { kind: "primary", resourceId: "webshop-repo" },
        name: "Main workspace",
        mono: false,
        note: "moss",
        sub: "shared with you",
        current: true,
      },
      {
        key: "ephemeral",
        pick: NEW_WORKSPACE,
        name: "New workspace",
        mono: false,
        note: null,
        sub: "its own branch",
        current: false,
      },
    ],
  };

  it("lists workspaces with reason, checks current, and picks the clicked row", async () => {
    const onPick = vi.fn<(pick: WorkspacePick) => void>();
    render(
      <WorkspaceMenuContent menu={MENU} reason="On moss, in a new workspace." onPick={onPick} />,
    );

    expect(document.querySelector(".pop-reason")?.textContent).toBe("On moss, in a new workspace.");
    expect(readMenuLines()).toEqual([
      ["Main workspace" + "shared with you" + "moss", true],
      ["New workspace" + "its own branch", false],
    ]);

    await userEvent.click(screen.getByRole("button", { name: /New workspace/ }));
    expect(onPick.mock.calls).toEqual([[NEW_WORKSPACE]]);
  });
});

describe("the branch menu", () => {
  const FIELD: BranchField = {
    header: "Starting revision",
    note: "the new workspace starts from it",
    label: "From local branch fix/cart",
    value: "local:fix/cart",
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
        dimmed: "Unavailable on this machine",
      },
    ],
    search: { resourceId: "webshop-repo", runnerId: "moss" },
    foot: [{ text: "Uncommitted changes in " }, { text: "main", mono: true }, { text: " stay." }],
  };
  const SEARCH: BranchMenuSearch = {
    text: "fix",
    listed: {
      rows: [
        {
          key: "local:fix/cart",
          label: "Local branch: fix/cart",
          startingRevision: { kind: "local", branch: "fix/cart" },
          badge: null,
          dimmed: null,
        },
      ],
      note: "More branches match. Type to narrow the list.",
    },
    onText: () => undefined,
  };

  it("renders fixed/searched rows, disables dimmed items, wires filter & pick, and omits filter when search is null", async () => {
    const onPick = vi.fn<(revision: StartingRevision) => void>();
    const onText = vi.fn<(text: string) => void>();
    const { rerender } = render(
      <BranchMenuContent field={FIELD} search={{ ...SEARCH, text: "", onText }} onPick={onPick} />,
    );

    expect(readMenuLines()).toEqual([
      ["Current working copy" + "current", false],
      ["Remote default" + "default · Unavailable on this machine", false],
      ["Local branch: fix/cart", true],
    ]);
    expect(screen.queryByRole("button", { name: /Remote default/ })).toBeNull();

    await userEvent.type(screen.getByRole("textbox", { name: "Filter branches" }), "c");
    await userEvent.click(screen.getByRole("button", { name: "Local branch: fix/cart" }));
    expect(onText.mock.calls).toEqual([["c"]]);
    expect(onPick.mock.calls).toEqual([[{ kind: "local", branch: "fix/cart" }]]);

    rerender(
      <BranchMenuContent field={{ ...FIELD, search: null }} search={null} onPick={onPick} />,
    );
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(readMenuLines()).toHaveLength(2);
  });
});

describe("the machine menu", () => {
  const ROWS: readonly MachineRow[] = [
    {
      runnerId: "moss",
      name: "moss",
      state: "online",
      isLocal: true,
      reserved: false,
      identity: null,
      planLabel: null,
      dimmed: null,
      current: true,
      isDefault: true,
      capacity: "1/4",
      notCloned: null,
    },
    {
      runnerId: "fern",
      name: "fern",
      state: "online",
      isLocal: false,
      reserved: false,
      identity: null,
      planLabel: null,
      dimmed: null,
      current: false,
      isDefault: false,
      capacity: "0/4",
      notCloned: "webshop is not cloned there · clones on first use",
    },
    {
      runnerId: "birch",
      name: "birch",
      state: "offline",
      isLocal: false,
      reserved: false,
      identity: null,
      planLabel: null,
      dimmed: "offline",
      current: false,
      isDefault: false,
      capacity: "0/4",
      notCloned: null,
    },
  ];

  it("lists machines, renders offline ones as non-buttons, and picks clicked online machines", async () => {
    const onPick = vi.fn<(runnerId: string) => void>();
    render(<MachineMenuContent rows={ROWS} onPick={onPick} />);

    expect(readMenuLines()).toEqual([
      ["moss" + "this machine · default" + "online 1/4", true],
      ["fern" + "webshop is not cloned there · clones on first use" + "online 0/4", false],
      ["birch" + "offline" + "offline 0/4", false],
    ]);
    expect(screen.queryByRole("button", { name: /birch/ })).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: /fern/ }));
    expect(onPick.mock.calls).toEqual([["fern"]]);
  });
});
