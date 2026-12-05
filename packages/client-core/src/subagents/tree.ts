/**
 * Arranges a session's subagents by who started whom. A subagent is started
 * by the session's own agent or by another subagent, so the subagents of one
 * session form a tree, and every screen that draws them follows that tree.
 */
import type { Subagent, SubagentId } from "@hercule/contract";

/** One subagent and the subagents it started, oldest first. */
export interface SubagentNode {
  readonly subagent: Subagent;
  readonly children: readonly SubagentNode[];
}

/**
 * Compares two subagents by when they started, oldest first, and by id when
 * they started in the same millisecond. An agent can start several subagents
 * in one message, so ties are common; breaking them by id, as the controller
 * lists them, keeps every screen in one order.
 */
export const compareSubagentStarts = (a: Subagent, b: Subagent): number =>
  Date.parse(a.startedAt) - Date.parse(b.startedAt) || compareIds(a.id, b.id);

/** Compares two ids, the smaller first, as the tie-break of every subagent order. */
export const compareIds = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Compares two subagents by how recently they were active, the most recent
 * first: the running ones, newest start first, then the ended ones, newest
 * end first (a subagent with no end yet counts from its start). Ties break by
 * id.
 */
export const compareSubagentActivity = (a: Subagent, b: Subagent): number => {
  const aRunning = a.status === "running";
  if (aRunning !== (b.status === "running")) return aRunning ? -1 : 1;
  const moment = (subagent: Subagent): number =>
    Date.parse(aRunning ? subagent.startedAt : (subagent.endedAt ?? subagent.startedAt));
  return moment(b) - moment(a) || compareIds(a.id, b.id);
};

/**
 * Returns the subagents `parentId` started, in the order of `compare`.
 * `parentId` undefined returns the ones the session's own agent started.
 */
const listChildren = (
  subagents: readonly Subagent[],
  parentId: SubagentId | undefined,
  compare: (a: Subagent, b: Subagent) => number,
): readonly Subagent[] =>
  subagents.filter((subagent) => subagent.parentSubagentId === parentId).sort(compare);

/**
 * Builds the tree of `subagents`. Its roots are the subagents the session's
 * own agent started, and also any subagent whose parent is not in
 * `subagents`, so no subagent is ever left out. Siblings are sorted by
 * `compare`, by default when they started, oldest first.
 */
export const buildSubagentTree = (
  subagents: readonly Subagent[],
  compare: (a: Subagent, b: Subagent) => number = compareSubagentStarts,
): readonly SubagentNode[] => {
  const ids = new Set(subagents.map((subagent) => subagent.id));
  const buildNode = (subagent: Subagent): SubagentNode => ({
    subagent,
    children: listChildren(subagents, subagent.id, compare).map(buildNode),
  });
  return subagents
    .filter(
      (subagent) => subagent.parentSubagentId === undefined || !ids.has(subagent.parentSubagentId),
    )
    .sort(compare)
    .map(buildNode);
};

/**
 * Returns the subagents above `subagent`, from the one the session's own
 * agent started down to its parent. `subagent` itself is not in the list.
 * Returns an empty list for a subagent the session's own agent started.
 */
export const listSubagentAncestors = (
  subagent: Subagent,
  subagents: readonly Subagent[],
): readonly Subagent[] => {
  const parent = subagents.find((each) => each.id === subagent.parentSubagentId);
  return parent === undefined ? [] : [...listSubagentAncestors(parent, subagents), parent];
};

/**
 * Returns every subagent below `subagent`, at any depth, in tree order: each
 * child, oldest first, followed by the subagents below that child.
 */
export const listSubagentDescendants = (
  subagent: Subagent,
  subagents: readonly Subagent[],
): readonly Subagent[] =>
  listChildren(subagents, subagent.id, compareSubagentStarts).flatMap((child) => [
    child,
    ...listSubagentDescendants(child, subagents),
  ]);
