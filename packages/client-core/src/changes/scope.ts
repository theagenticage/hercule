/**
 * The Diff Scopes a checkout's Changes surface offers, and the key that
 * names one (spec 17 §Change views, spec 11 "Changes of a workspace, read on
 * demand").
 */
import type { DiffScope, WorkspaceChanges, WorkspaceChangesQuery } from "@hercule/contract";

/**
 * Returns the text that names `scope` among a checkout's scopes: `branch`,
 * `uncommitted`, or `commit:<sha>`. A Viewed mark and a read's cache key are
 * kept under it.
 */
export const keyDiffScope = (scope: DiffScope): string =>
  scope.kind === "commit" ? `commit:${scope.sha}` : scope.kind;

/**
 * Returns the query parameters of `workspace.readChanges` that ask for
 * `scope` of the checkout `checkoutId`. An undefined `scope` asks for the
 * checkout's default scope, which the runner picks.
 */
export const buildChangesQuery = (
  checkoutId: string,
  scope: DiffScope | undefined,
): WorkspaceChangesQuery =>
  scope === undefined
    ? { checkoutId }
    : scope.kind === "commit"
      ? { checkoutId, scope: "commit", commit: scope.sha }
      : { checkoutId, scope: scope.kind };

/** One scope the scope menu lists. */
export interface DiffScopeChoice {
  readonly scope: DiffScope;
  /** What the menu and the toolbar show, such as "Branch" or a commit's subject. */
  readonly label: string;
  /** The quieter line under the label, such as "Not yet in a commit". */
  readonly detail: string;
}

/** How many hex digits of a commit's hash a menu row shows. */
const SHORT_SHA_LENGTH = 7;

/**
 * Returns the scopes a checkout offers, in the menu's order, from its
 * default read `defaults` (a read without a scope):
 *
 * - `branch`, when the default read resolved it, which it does whenever a
 *   base resolves;
 * - `uncommitted`, always;
 * - one `commit` per commit of the branch, newest first, when `branch` is
 *   offered. Only a `branch` read lists commits.
 *
 * A checkout with no base, such as a main or adopted checkout with no
 * upstream, offers `uncommitted` only; `explainMissingBranch` says why.
 */
export const listDiffScopes = (defaults: WorkspaceChanges): readonly DiffScopeChoice[] => {
  const uncommitted: DiffScopeChoice = {
    scope: { kind: "uncommitted" },
    label: "Uncommitted",
    detail: "Not yet in a commit",
  };
  if (defaults.scope.kind !== "branch") return [uncommitted];
  return [
    { scope: { kind: "branch" }, label: "Branch", detail: "Every change against the base" },
    uncommitted,
    ...defaults.commits.map((commit) => ({
      scope: { kind: "commit" as const, sha: commit.sha },
      label: commit.subject === "" ? commit.sha.slice(0, SHORT_SHA_LENGTH) : commit.subject,
      detail: commit.sha.slice(0, SHORT_SHA_LENGTH),
    })),
  ];
};

/**
 * Returns why a checkout offers no `branch` scope, as the toolbar says it,
 * or undefined when it offers one. `defaults` is its default read.
 */
export const explainMissingBranch = (defaults: WorkspaceChanges): string | undefined =>
  defaults.scope.kind === "branch"
    ? undefined
    : "No base branch to compare with, so only uncommitted changes show.";
