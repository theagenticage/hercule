/**
 * Tests the side pane's layout changes, its work key and its width rules:
 * `resolveWorkKey`, opening, closing and toggling tabs and the pane,
 * maximizing it, `parseSidePaneLayout`, `findDefaultSidePaneWidth`,
 * `parseSidePaneWidth` and `fitSidePaneWidth`.
 */
import { describe, expect, it } from "vitest";
import {
  CLOSED_SIDE_PANE,
  SUBAGENTS_TAB,
  closeSidePane,
  closeSidePaneTab,
  findDefaultSidePaneWidth,
  fitSidePaneWidth,
  nameSidePaneTab,
  openSidePaneTab,
  parseSidePaneLayout,
  parseSidePaneWidth,
  resolveWorkKey,
  toggleChangesTab,
  toggleSidePane,
  toggleSidePaneMaximized,
  toggleSidePaneTab,
  toggleSidePaneWithoutChooser,
  type SidePaneLayout,
  type SidePaneTab,
  type SidePaneWorkspace,
} from "./side-pane";

const OPEN_ON_SUBAGENTS: SidePaneLayout = {
  open: true,
  tabs: [SUBAGENTS_TAB],
  shown: SUBAGENTS_TAB,
  maximized: false,
};

const CHANGES_TAB: SidePaneTab = { kind: "changes", workspaceId: "ws_1", checkoutId: "co_1" };
const PULL_REQUEST_TAB: SidePaneTab = { kind: "entity", entityId: "ent_1291" };
const ISSUE_TAB: SidePaneTab = { kind: "entity", entityId: "ent_142" };

const ONE_CHECKOUT: SidePaneWorkspace = {
  id: "ws_1",
  checkouts: [{ checkoutId: "co_1", resourceId: "res_web" }],
};

const TWO_CHECKOUTS: SidePaneWorkspace = {
  id: "ws_1",
  checkouts: [
    { checkoutId: "co_1", resourceId: "res_web" },
    { checkoutId: "co_2", resourceId: "res_api" },
  ],
};

describe("resolveWorkKey", () => {
  it("keys a session by its Task, else its workspace, else itself", () => {
    expect(resolveWorkKey({ id: "ses_1", taskId: "task_1", workspaceId: "ws_1" })).toBe("task_1");
    expect(resolveWorkKey({ id: "ses_1", workspaceId: "ws_1" })).toBe("ws_1");
    expect(resolveWorkKey({ id: "ses_1", workspaceId: null })).toBe("ses_1");
  });
});

describe("nameSidePaneTab", () => {
  it("names a tab by its kind", () => {
    expect(
      [SUBAGENTS_TAB, CHANGES_TAB, PULL_REQUEST_TAB].map((tab) => nameSidePaneTab(tab)),
    ).toEqual(["Subagents", "Changes", "Entity"]);
  });
});

describe("toggleChangesTab", () => {
  it("opens the first checkout's Changes, and closes the pane when it already shows them", () => {
    const opened = toggleChangesTab(CLOSED_SIDE_PANE, ONE_CHECKOUT);
    expect(opened).toEqual({
      open: true,
      tabs: [CHANGES_TAB],
      shown: CHANGES_TAB,
      maximized: false,
    });
    expect(toggleChangesTab(opened, ONE_CHECKOUT).open).toBe(false);
  });

  it("shows the workspace's Changes tab the pane already holds, whichever checkout it is", () => {
    const second: SidePaneTab = { ...CHANGES_TAB, checkoutId: "co_2" };
    const held = openSidePaneTab(openSidePaneTab(CLOSED_SIDE_PANE, second), SUBAGENTS_TAB);
    expect(toggleChangesTab(held, TWO_CHECKOUTS).shown).toEqual(second);
  });

  it("changes nothing for a thread without a workspace or a workspace without a checkout", () => {
    expect(toggleChangesTab(OPEN_ON_SUBAGENTS, undefined)).toBe(OPEN_ON_SUBAGENTS);
    expect(toggleChangesTab(OPEN_ON_SUBAGENTS, { id: "ws_1", checkouts: [] })).toBe(
      OPEN_ON_SUBAGENTS,
    );
  });
});

describe("side pane layout changes", () => {
  it("opens a tab, adding it once", () => {
    expect(openSidePaneTab(CLOSED_SIDE_PANE, SUBAGENTS_TAB)).toEqual(OPEN_ON_SUBAGENTS);
    expect(openSidePaneTab(OPEN_ON_SUBAGENTS, { kind: "subagents" })).toEqual(OPEN_ON_SUBAGENTS);
  });

  it("gives each entity its own tab, and focuses the one it already has", () => {
    const both = openSidePaneTab(openSidePaneTab(CLOSED_SIDE_PANE, PULL_REQUEST_TAB), ISSUE_TAB);
    expect(both.tabs).toEqual([PULL_REQUEST_TAB, ISSUE_TAB]);
    const refocused = openSidePaneTab(both, { kind: "entity", entityId: "ent_1291" });
    expect(refocused.tabs).toEqual([PULL_REQUEST_TAB, ISSUE_TAB]);
    expect(refocused.shown).toBe(PULL_REQUEST_TAB);
  });

  it("tells changes tabs apart by their checkout", () => {
    const other: SidePaneTab = { ...CHANGES_TAB, checkoutId: "co_2" };
    expect(openSidePaneTab(openSidePaneTab(CLOSED_SIDE_PANE, CHANGES_TAB), other).tabs).toEqual([
      CHANGES_TAB,
      other,
    ]);
  });

  it("shows the last tab left when the shown one closes, and closes the pane with the last", () => {
    const three = [SUBAGENTS_TAB, CHANGES_TAB, PULL_REQUEST_TAB].reduce(
      openSidePaneTab,
      CLOSED_SIDE_PANE,
    );
    const shown = openSidePaneTab(three, SUBAGENTS_TAB);
    expect(closeSidePaneTab(shown, SUBAGENTS_TAB).shown).toBe(PULL_REQUEST_TAB);
    expect(closeSidePaneTab(shown, CHANGES_TAB).shown).toBe(SUBAGENTS_TAB);
    expect(closeSidePaneTab({ ...OPEN_ON_SUBAGENTS, maximized: true }, SUBAGENTS_TAB)).toEqual(
      CLOSED_SIDE_PANE,
    );
  });

  it('opens a pane with no tab on "Open a surface", and keeps the tabs when it closes', () => {
    expect(toggleSidePane(CLOSED_SIDE_PANE)).toEqual({ ...CLOSED_SIDE_PANE, open: true });
    expect(toggleSidePane(OPEN_ON_SUBAGENTS)).toEqual({ ...OPEN_ON_SUBAGENTS, open: false });
    expect(toggleSidePane({ ...OPEN_ON_SUBAGENTS, open: false })).toEqual(OPEN_ON_SUBAGENTS);
  });

  it("opens a pane with no tab on Subagents where there is no chooser", () => {
    expect(toggleSidePaneWithoutChooser(CLOSED_SIDE_PANE)).toEqual(OPEN_ON_SUBAGENTS);
    expect(toggleSidePaneWithoutChooser(OPEN_ON_SUBAGENTS)).toEqual({
      ...OPEN_ON_SUBAGENTS,
      open: false,
    });
  });

  it("hides the pane when the tab is already shown, and shows it otherwise", () => {
    expect(toggleSidePaneTab(OPEN_ON_SUBAGENTS, SUBAGENTS_TAB)).toEqual({
      ...OPEN_ON_SUBAGENTS,
      open: false,
    });
    expect(toggleSidePaneTab(CLOSED_SIDE_PANE, SUBAGENTS_TAB)).toEqual(OPEN_ON_SUBAGENTS);
  });

  it("maximizes and returns to the split, opens a closed pane maximized, and forgets it on close", () => {
    const maximized = toggleSidePaneMaximized(OPEN_ON_SUBAGENTS);
    expect(maximized).toEqual({ ...OPEN_ON_SUBAGENTS, maximized: true });
    expect(toggleSidePaneMaximized(maximized)).toEqual(OPEN_ON_SUBAGENTS);
    expect(toggleSidePaneMaximized(CLOSED_SIDE_PANE)).toEqual({
      ...CLOSED_SIDE_PANE,
      open: true,
      maximized: true,
    });
    expect(closeSidePane(maximized)).toEqual({ ...OPEN_ON_SUBAGENTS, open: false });
    expect(toggleSidePane(maximized).maximized).toBe(false);
    expect(toggleSidePaneTab(maximized, SUBAGENTS_TAB).maximized).toBe(false);
  });
});

describe("parseSidePaneLayout", () => {
  it("reads back a stored layout", () => {
    const layout = [SUBAGENTS_TAB, CHANGES_TAB, PULL_REQUEST_TAB].reduce(
      openSidePaneTab,
      CLOSED_SIDE_PANE,
    );
    expect(parseSidePaneLayout(JSON.stringify(layout))).toEqual(layout);
    expect(parseSidePaneLayout(JSON.stringify({ ...layout, maximized: true }))).toEqual({
      ...layout,
      maximized: true,
    });
  });

  it("reads a layout an older version stored, with surface names for tabs", () => {
    expect(
      parseSidePaneLayout('{"open":true,"surfaces":["subagents"],"shown":"subagents"}'),
    ).toEqual(OPEN_ON_SUBAGENTS);
  });

  it.each([
    null,
    "not json",
    "[]",
    '{"open":true}',
    '{"open":true,"surfaces":["browser"]}',
    '{"open":true,"tabs":[{"kind":"changes","workspaceId":"ws_1"}]}',
  ])("reads %s as a closed pane", (raw) => {
    expect(parseSidePaneLayout(raw)).toEqual(CLOSED_SIDE_PANE);
  });

  it("shows the last known tab when the shown one is unknown, and drops unknown tabs", () => {
    expect(
      parseSidePaneLayout(
        '{"open":true,"tabs":[{"kind":"browser"},{"kind":"subagents"}],"shown":{"kind":"browser"}}',
      ),
    ).toEqual(OPEN_ON_SUBAGENTS);
  });

  it("keeps a tab stored twice once, where it first appears", () => {
    const raw = JSON.stringify({
      open: true,
      tabs: [PULL_REQUEST_TAB, SUBAGENTS_TAB, { ...PULL_REQUEST_TAB }, "subagents"],
      shown: SUBAGENTS_TAB,
    });
    expect(parseSidePaneLayout(raw).tabs).toEqual([PULL_REQUEST_TAB, SUBAGENTS_TAB]);
  });

  it("never reads a closed pane as maximized", () => {
    expect(
      parseSidePaneLayout('{"open":false,"tabs":[{"kind":"subagents"}],"maximized":true}')
        .maximized,
    ).toBe(false);
  });
});

describe("side pane width", () => {
  it("defaults to 420px for Subagents and the chooser, and 620px for diffs", () => {
    expect(findDefaultSidePaneWidth(undefined)).toBe(420);
    expect(findDefaultSidePaneWidth(SUBAGENTS_TAB)).toBe(420);
    expect(findDefaultSidePaneWidth(CHANGES_TAB)).toBe(620);
    expect(findDefaultSidePaneWidth(PULL_REQUEST_TAB)).toBe(620);
  });

  it("parses a stored width, and reads anything else as none stored", () => {
    expect(parseSidePaneWidth("512.4")).toBe(512);
    expect(parseSidePaneWidth(null)).toBeUndefined();
    expect(parseSidePaneWidth("wide")).toBeUndefined();
    expect(parseSidePaneWidth("120")).toBeUndefined();
  });

  it("keeps the pane at least 300px and the main pane at least 520px", () => {
    expect(fitSidePaneWidth(420, undefined)).toBe(420);
    expect(fitSidePaneWidth(200, 1200)).toBe(300);
    expect(fitSidePaneWidth(900, 1200)).toBe(680);
    // Too narrow a window for both: the pane keeps its own minimum.
    expect(fitSidePaneWidth(420, 700)).toBe(300);
  });
});
