/**
 * Tests what only the side pane draws: `listSidePaneSurfaces`,
 * `nameChangesCheckouts` with the Changes tab's name, and `keySidePaneTab`.
 */
import { describe, expect, it } from "vitest";
import type { Resource } from "@hercule/contract";
import {
  SUBAGENTS_TAB,
  nameSidePaneTab,
  type SidePaneTab,
  type SidePaneWorkspace,
} from "./side-pane";
import { keySidePaneTab, listSidePaneSurfaces, nameChangesCheckouts } from "./side-pane-surfaces";

const CHANGES_TAB: SidePaneTab = { kind: "changes", workspaceId: "ws_1", checkoutId: "co_1" };

const WEB_REPO = {
  id: "res_web",
  kind: "repo",
  remote: "git@github.com:acme/web.git",
  canonicalRemote: "github.com/acme/web",
  label: null,
  connectionId: null,
  setupCommand: null,
} as Resource;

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

describe("nameChangesCheckouts", () => {
  it("adds a Changes tab's checkout name when the work spans several checkouts", () => {
    const names = nameChangesCheckouts(TWO_CHECKOUTS, [
      { ...WEB_REPO, id: "res_web" },
      { ...WEB_REPO, id: "res_api", canonicalRemote: "github.com/acme/api" },
    ]);
    expect(nameSidePaneTab(CHANGES_TAB, names)).toBe("Changes · web");
    expect(nameSidePaneTab({ ...CHANGES_TAB, checkoutId: "co_2" }, names)).toBe("Changes · api");
    expect(nameChangesCheckouts(ONE_CHECKOUT, [WEB_REPO]).size).toBe(0);
    expect(nameChangesCheckouts(undefined, []).size).toBe(0);
  });
});

describe("listSidePaneSurfaces", () => {
  it("offers Changes per checkout, the first on C, before Subagents", () => {
    expect(listSidePaneSurfaces(TWO_CHECKOUTS)).toEqual([
      { tab: CHANGES_TAB, key: "C" },
      { tab: { ...CHANGES_TAB, checkoutId: "co_2" }, key: undefined },
      { tab: SUBAGENTS_TAB, key: "S" },
    ]);
  });

  it("offers no Changes to a thread without a workspace", () => {
    expect(listSidePaneSurfaces(undefined)).toEqual([{ tab: SUBAGENTS_TAB, key: "S" }]);
  });
});

describe("keySidePaneTab", () => {
  it("tells every tab of a pane apart, and the same tab by the same key", () => {
    const keys = [
      SUBAGENTS_TAB,
      CHANGES_TAB,
      { ...CHANGES_TAB, checkoutId: "co_2" },
      { kind: "entity", entityId: "ent_1" } as const,
    ].map(keySidePaneTab);
    expect(new Set(keys).size).toBe(4);
    expect(keySidePaneTab({ ...CHANGES_TAB })).toBe(keySidePaneTab(CHANGES_TAB));
  });
});
