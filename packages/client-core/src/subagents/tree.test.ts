/**
 * Tests `compareSubagentStarts`, `compareSubagentActivity`, `buildSubagentTree`,
 * `listSubagentAncestors` and `listSubagentDescendants`.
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

const readIds = (nodes: readonly SubagentNode[]): unknown[] =>
  nodes.map((node) =>
    node.children.length === 0 ? node.subagent.id : [node.subagent.id, readIds(node.children)],
  );

describe("subagent tree and comparators", () => {
  it("orders subagents by start time or activity, breaking ties by id", () => {
    const at = "2026-10-05T09:00:00.000Z";
    expect(
      [buildSubagent({ id: "c", startedAt: at }), B, buildSubagent({ id: "b0", startedAt: at })]
        .sort(compareSubagentStarts)
        .map((each) => each.id),
    ).toEqual(["b0", "c", "b"]);

    expect(
      [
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
      ]
        .sort(compareSubagentActivity)
        .map((each) => each.id),
    ).toEqual(["run-new", "run-old", "late-end", "no-end", "old-end"]);

    expect(
      [buildSubagent({ id: "b" }), buildSubagent({ id: "a" })]
        .sort(compareSubagentActivity)
        .map((each) => each.id),
    ).toEqual(["a", "b"]);
  });

  it("builds nested trees, promotes orphans, and lists ancestors and descendants", () => {
    expect(readIds(buildSubagentTree(ALL))).toEqual([["a", [["a1", ["a1x"]], "a2"]], "b"]);
    expect(readIds(buildSubagentTree(ALL, compareSubagentActivity))).toEqual([
      "b",
      ["a", ["a2", ["a1", ["a1x"]]]],
    ]);
    expect(readIds(buildSubagentTree([A1X, B]))).toEqual(["b", "a1x"]);
    expect(buildSubagentTree([])).toEqual([]);

    const at = "2026-10-05T09:00:00.000Z";
    expect(
      buildSubagentTree([
        buildSubagent({ id: "c", startedAt: at }),
        buildSubagent({ id: "a", startedAt: at }),
        buildSubagent({ id: "b", startedAt: at }),
      ]).map((node) => node.subagent.id),
    ).toEqual(["a", "b", "c"]);

    expect(listSubagentAncestors(A1X, ALL).map((each) => each.id)).toEqual(["a", "a1"]);
    expect(listSubagentAncestors(A, ALL)).toEqual([]);
    expect(listSubagentDescendants(A, ALL).map((each) => each.id)).toEqual(["a1", "a1x", "a2"]);
    expect(listSubagentDescendants(B, ALL)).toEqual([]);
  });
});
