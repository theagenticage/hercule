/**
 * Tests the Diff Scopes a checkout offers and their keys: `keyDiffScope`,
 * `buildChangesQuery`, `listDiffScopes` and `explainMissingBranch`.
 */
import { describe, expect, it } from "vitest";
import type { WorkspaceChanges } from "@hercule/contract";
import { buildChangesQuery, explainMissingBranch, keyDiffScope, listDiffScopes } from "./scope";

const SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);

const buildChanges = (overrides: Partial<WorkspaceChanges>): WorkspaceChanges => ({
  checkoutId: "checkout-1",
  scope: { kind: "branch" },
  base: SHA,
  head: OTHER_SHA,
  files: [],
  additions: 0,
  deletions: 0,
  truncated: false,
  commits: [],
  ...overrides,
});

describe("keyDiffScope", () => {
  it("names a scope by its kind, and a commit by its hash too", () => {
    expect(keyDiffScope({ kind: "branch" })).toBe("branch");
    expect(keyDiffScope({ kind: "uncommitted" })).toBe("uncommitted");
    expect(keyDiffScope({ kind: "commit", sha: SHA })).toBe(`commit:${SHA}`);
  });
});

describe("buildChangesQuery", () => {
  it("asks for the default scope without a scope, and names a commit's hash", () => {
    expect(buildChangesQuery("c1", undefined)).toEqual({ checkoutId: "c1" });
    expect(buildChangesQuery("c1", { kind: "uncommitted" })).toEqual({
      checkoutId: "c1",
      scope: "uncommitted",
    });
    expect(buildChangesQuery("c1", { kind: "commit", sha: SHA })).toEqual({
      checkoutId: "c1",
      scope: "commit",
      commit: SHA,
    });
  });
});

describe("listDiffScopes", () => {
  it("offers the branch, uncommitted, then each commit newest first when a base resolves", () => {
    const scopes = listDiffScopes(
      buildChanges({
        commits: [
          { sha: OTHER_SHA, subject: "Fix the total", authoredAt: "2026-12-03T10:00:00.000Z" },
          { sha: SHA, subject: "", authoredAt: "2026-12-03T09:00:00.000Z" },
        ],
      }),
    );
    expect(scopes.map((each) => [keyDiffScope(each.scope), each.label, each.detail])).toEqual([
      ["branch", "Branch", "Every change against the base"],
      ["uncommitted", "Uncommitted", "Not yet in a commit"],
      [`commit:${OTHER_SHA}`, "Fix the total", "bbbbbbb"],
      [`commit:${SHA}`, "aaaaaaa", "aaaaaaa"],
    ]);
    expect(explainMissingBranch(buildChanges({}))).toBeUndefined();
  });

  it("offers uncommitted only, and says why, when the default read fell back to it", () => {
    const defaults = buildChanges({ scope: { kind: "uncommitted" }, base: null });
    expect(listDiffScopes(defaults).map((each) => each.scope)).toEqual([{ kind: "uncommitted" }]);
    expect(explainMissingBranch(defaults)).toBe(
      "No base branch to compare with, so only uncommitted changes show.",
    );
  });
});
