/**
 * Tests `compareSubagentStarts`, `compareSubagentActivity`, `buildSubagentTree`,
 * `listSubagentAncestors` and `listSubagentDescendants`, which arrange a session's subagents by who
 * started whom.
 */
import { describe, expect, it } from "vitest";
import type { Subagent } from "@hercule/contract";
import { buildSubagent } from "./subagents.testing";
import {
  buildSubagentTree,
  compareSubagentActivity,
  compareSubagentStarts,
  listSubagentAncestors,
  listSubagentDescendants,
  type SubagentNode,
} from "./tree";

// Three levels under the main agent, listed out of start order:
//
// - a (09:00)
//   - a2 (09:03)
//   - a1 (09:02)
//     - a1x (09:04)
// - b (09:01)
const A = buildSubagent({ id: "a", startedAt: "2026-10-05T09:00:00.000Z" });
const B = buildSubagent({ id: "b", startedAt: "2026-10-05T09:01:00.000Z" });
const A1 = buildSubagent({
  id: "a1",
  parentSubagentId: "a",
  startedAt: "2026-10-05T09:02:00.000Z",
});
const A2 = buildSubagent({
  id: "a2",
  parentSubagentId: "a",
  startedAt: "2026-10-05T09:03:00.000Z",
});
const A1X = buildSubagent({
  id: "a1x",
  parentSubagentId: "a1",
  startedAt: "2026-10-05T09:04:00.000Z",
});
const ALL: readonly Subagent[] = [A2, B, A1X, A1, A];

/** Returns the tree as nested ids, which reads more easily in a failure. */
const readIds = (nodes: readonly SubagentNode[]): unknown[] =>
  nodes.map((node) =>
    node.children.length === 0 ? node.subagent.id : [node.subagent.id, readIds(node.children)],
  );

describe("compareSubagentStarts", () => {
  it("orders subagents by start, and a tie in start time by id", () => {
    const at = "2026-10-05T09:00:00.000Z";
    const sorted = [
      buildSubagent({ id: "c", startedAt: at }),
      B,
      buildSubagent({ id: "b0", startedAt: at }),
    ].sort(compareSubagentStarts);
    expect(sorted.map((each) => each.id)).toEqual(["b0", "c", "b"]);
  });
});

describe("compareSubagentActivity", () => {
  it("puts running subagents first, newest start first, then ended ones, newest end first", () => {
    const sorted = [
      buildSubagent({
        id: "old-end",
        status: "completed",
        startedAt: "2026-10-05T09:05:00.000Z",
        endedAt: "2026-10-05T09:06:00.000Z",
      }),
      buildSubagent({ id: "run-old", startedAt: "2026-10-05T09:01:00.000Z" }),
      buildSubagent({
        id: "late-end",
        status: "failed",
        startedAt: "2026-10-05T09:00:00.000Z",
        endedAt: "2026-10-05T09:30:00.000Z",
      }),
      buildSubagent({ id: "run-new", startedAt: "2026-10-05T09:20:00.000Z" }),
      buildSubagent({ id: "no-end", status: "stopped", startedAt: "2026-10-05T09:10:00.000Z" }),
    ].sort(compareSubagentActivity);
    expect(sorted.map((each) => each.id)).toEqual([
      "run-new",
      "run-old",
      "late-end",
      "no-end",
      "old-end",
    ]);
  });

  it("breaks a tie by id", () => {
    const sorted = [buildSubagent({ id: "b" }), buildSubagent({ id: "a" })].sort(
      compareSubagentActivity,
    );
    expect(sorted.map((each) => each.id)).toEqual(["a", "b"]);
  });
});

describe("buildSubagentTree", () => {
  it("sorts each level by the comparator it is given", () => {
    expect(readIds(buildSubagentTree(ALL, compareSubagentActivity))).toEqual([
      "b",
      ["a", ["a2", ["a1", ["a1x"]]]],
    ]);
  });

  it("nests each subagent under the one that started it, siblings oldest first", () => {
    expect(readIds(buildSubagentTree(ALL))).toEqual([["a", [["a1", ["a1x"]], "a2"]], "b"]);
  });

  it("makes a subagent whose parent is not in the list a root, so it is never left out", () => {
    expect(readIds(buildSubagentTree([A1X, B]))).toEqual(["b", "a1x"]);
  });

  it("breaks a tie in start time by id, as the controller lists them", () => {
    const at = "2026-10-05T09:00:00.000Z";
    const tree = buildSubagentTree([
      buildSubagent({ id: "c", startedAt: at }),
      buildSubagent({ id: "a", startedAt: at }),
      buildSubagent({ id: "b", startedAt: at }),
    ]);
    expect(tree.map((node) => node.subagent.id)).toEqual(["a", "b", "c"]);
  });

  it("returns no roots for no subagents", () => {
    expect(buildSubagentTree([])).toEqual([]);
  });
});

describe("listSubagentAncestors", () => {
  it("lists the subagents above it, the outermost first, without itself", () => {
    expect(listSubagentAncestors(A1X, ALL).map((each) => each.id)).toEqual(["a", "a1"]);
  });

  it("returns an empty list for a subagent the main agent started", () => {
    expect(listSubagentAncestors(A, ALL)).toEqual([]);
  });
});

describe("listSubagentDescendants", () => {
  it("lists every subagent below it, at any depth, in tree order", () => {
    expect(listSubagentDescendants(A, ALL).map((each) => each.id)).toEqual(["a1", "a1x", "a2"]);
  });

  it("returns an empty list for a subagent that started none", () => {
    expect(listSubagentDescendants(B, ALL)).toEqual([]);
  });
});
