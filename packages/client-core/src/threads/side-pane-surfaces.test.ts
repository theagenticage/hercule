/**
 * Tests what only the side pane draws: `listSidePaneSurfaces`,
 * `nameChangesCheckouts` and `nameEntityTabs` with the tabs' names, and
 * `keySidePaneTab`.
 */
import { describe, expect, it } from "vitest";
import type { Resource } from "@hercule/contract";
import {
  ARTIFACTS_TAB,
  SIDE_PANE_SURFACES,
  SUBAGENTS_TAB,
  nameSidePaneTab,
  type SidePaneTab,
  type SidePaneWorkspace,
} from "./side-pane";
import {
  keySidePaneTab,
  listSidePaneSurfaces,
  nameChangesCheckouts,
  nameEntityTabs,
} from "./side-pane-surfaces";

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

describe("nameEntityTabs", () => {
  it("names an Entity tab after its entity's identifier, and Entity while it is not known", () => {
    const names = nameEntityTabs([{ id: "ent_1", identifier: "#1291" }]);
    expect(nameSidePaneTab({ kind: "entity", entityId: "ent_1" }, undefined, names)).toBe("#1291");
    expect(nameSidePaneTab({ kind: "entity", entityId: "ent_2" }, undefined, names)).toBe("Entity");
  });
});

describe("listSidePaneSurfaces", () => {
  it("offers Changes per checkout, the first on C, then the promoted entities, the first on P, before the surfaces every thread has", () => {
    expect(listSidePaneSurfaces(TWO_CHECKOUTS, [{ id: "ent_1" }, { id: "ent_2" }])).toEqual([
      { tab: CHANGES_TAB, key: "C" },
      { tab: { ...CHANGES_TAB, checkoutId: "co_2" }, key: undefined },
      { tab: { kind: "entity", entityId: "ent_1" }, key: "P" },
      { tab: { kind: "entity", entityId: "ent_2" }, key: undefined },
      ...SIDE_PANE_SURFACES,
    ]);
  });

  it("offers no Changes to a thread without a workspace", () => {
    expect(listSidePaneSurfaces(undefined, [])).toEqual(SIDE_PANE_SURFACES);
  });
});

describe("keySidePaneTab", () => {
  it("tells every tab of a pane apart, and the same tab by the same key", () => {
    const keys = [
      SUBAGENTS_TAB,
      CHANGES_TAB,
      { ...CHANGES_TAB, checkoutId: "co_2" },
      { kind: "entity", entityId: "ent_1" } as const,
      ARTIFACTS_TAB,
    ].map(keySidePaneTab);
    expect(new Set(keys).size).toBe(5);
    expect(keySidePaneTab({ ...CHANGES_TAB })).toBe(keySidePaneTab(CHANGES_TAB));
  });
});
