/**
 * Tests `buildRequestDock` and `describeRequestAsker`.
 */
import { describe, expect, it } from "vitest";
import { buildRequestDock, describeRequestAsker } from "./request-dock";
import { buildRequest, buildSubagent } from "./subagents.testing";

const PARENT = buildSubagent({ id: "a", description: "Check the iDEAL redirect" });
const CHILD = buildSubagent({ id: "a1", parentSubagentId: "a", description: "Read the docs" });
const SUBAGENTS = [PARENT, CHILD];

const MAIN = buildRequest("r-main");
const FROM_CHILD = buildRequest("r-child", "a1");
const FROM_PARENT = buildRequest("r-parent", "a");

describe("request dock", () => {
  it("selects, pages, and resolves askers on the main page and subagent pages", () => {
    expect(buildRequestDock([], SUBAGENTS, undefined, undefined)).toBeNull();
    expect(buildRequestDock([MAIN], SUBAGENTS, undefined, undefined)).toEqual({
      request: MAIN,
      position: null,
      previousRequestId: undefined,
      nextRequestId: undefined,
      asker: { kind: "main agent" },
      showsAskerLine: false,
    });
    expect(buildRequestDock([FROM_CHILD], SUBAGENTS, undefined, undefined)).toMatchObject({
      position: null,
      asker: {
        kind: "subagent",
        subagentId: "a1",
        name: "Read the docs",
        parentName: "Check the iDEAL redirect",
      },
      showsAskerLine: true,
    });
    expect(buildRequestDock([FROM_PARENT], SUBAGENTS, undefined, undefined)).toMatchObject({
      asker: { parentName: "the main agent" },
    });

    expect(
      buildRequestDock([MAIN, FROM_CHILD, FROM_PARENT], SUBAGENTS, undefined, undefined),
    ).toMatchObject({
      request: MAIN,
      position: { at: 1, of: 3 },
      previousRequestId: undefined,
      nextRequestId: "r-child",
      asker: { kind: "main agent" },
      showsAskerLine: true,
    });
    expect(
      buildRequestDock([MAIN, FROM_CHILD, FROM_PARENT], SUBAGENTS, undefined, "r-child"),
    ).toMatchObject({
      request: FROM_CHILD,
      position: { at: 2, of: 3 },
      previousRequestId: "r-main",
      nextRequestId: "r-parent",
    });
    expect(buildRequestDock([MAIN, FROM_PARENT], SUBAGENTS, undefined, "r-child")?.request).toBe(
      MAIN,
    );

    const named = { ...FROM_CHILD, subagentName: "Read the docs" };
    expect(buildRequestDock([named], [], undefined, undefined)?.asker).toEqual({
      kind: "subagent",
      subagentId: "a1",
      name: "Read the docs",
      parentName: null,
    });
    expect(buildRequestDock([FROM_CHILD], [], undefined, undefined)?.asker).toEqual({
      kind: "subagent",
      subagentId: "a1",
      name: "A subagent",
      parentName: null,
    });

    const otherChild = buildRequest("r-child-2", "a1");
    expect(
      buildRequestDock([MAIN, FROM_CHILD, FROM_PARENT, otherChild], SUBAGENTS, "a1", undefined),
    ).toMatchObject({
      request: FROM_CHILD,
      position: { at: 1, of: 2 },
      nextRequestId: "r-child-2",
      asker: null,
      showsAskerLine: true,
    });
    expect(buildRequestDock([MAIN, FROM_CHILD], SUBAGENTS, "a1", undefined)).toMatchObject({
      request: FROM_CHILD,
      position: null,
      asker: null,
      showsAskerLine: false,
    });
    expect(buildRequestDock([MAIN, FROM_PARENT], SUBAGENTS, "a1", undefined)).toBeNull();
  });

  it("words main-agent, subagent-with-parent, and unloaded-subagent askers", () => {
    expect(describeRequestAsker({ kind: "main agent" })).toEqual({
      name: null,
      asks: "The main agent asks",
      parent: null,
    });
    expect(
      describeRequestAsker({
        kind: "subagent",
        subagentId: "a1",
        name: "Read the docs",
        parentName: "the main agent",
      }),
    ).toEqual({ name: "Read the docs", asks: "asks", parent: "subagent of the main agent" });
    expect(
      describeRequestAsker({
        kind: "subagent",
        subagentId: "a1",
        name: "A subagent",
        parentName: null,
      }),
    ).toEqual({ name: "A subagent", asks: "asks", parent: null });
  });
});
