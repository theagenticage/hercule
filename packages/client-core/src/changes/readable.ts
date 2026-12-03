/**
 * Whether a checkout's changes can be read now, and why not when they cannot
 * (spec 17 §Change views, Failure). The changes are read from the runner, so
 * a workspace that is gone, not ready, or on a runner that is offline has
 * none to show, and the surface says so in words instead of waiting on a
 * read that fails.
 */
import type { Runner, Workspace, WorkspaceChanges } from "@hercule/contract";

/**
 * Returns why the changes of a checkout of `workspace` on `runner` cannot be
 * read, as a sentence for the user, or undefined when they can be:
 *
 * - a workspace missing from the workspace read, or deleted, being removed
 *   or lost, is gone;
 * - a workspace still being made, or one that failed to be made, has no
 *   checkout to read;
 * - a runner known to be offline cannot answer. A runner missing from the
 *   runners read counts as online, because a read that has not caught up is
 *   no evidence the machine is gone.
 */
export const explainUnreadableChanges = (
  workspace: Pick<Workspace, "status"> | undefined,
  runner: Pick<Runner, "name" | "connectivity"> | undefined,
): string | undefined => {
  if (
    workspace === undefined ||
    workspace.status === "deleted" ||
    workspace.status === "disposing" ||
    workspace.status === "lost"
  ) {
    return "This workspace was removed, so it has no changes to show.";
  }
  if (workspace.status === "provisioning") {
    return "This workspace is still being made. Its changes show once it is ready.";
  }
  if (workspace.status === "failed") {
    return "This workspace could not be made, so it has no changes to show.";
  }
  if (runner !== undefined && runner.connectivity !== "online") {
    return `${runner.name} is offline. Its changes show again once it reconnects.`;
  }
  return undefined;
};

/**
 * Checks whether `read`, the changes of one checkout of `workspace` read at
 * `readAt` (milliseconds since the epoch), may be behind the checkout: the
 * runner observed the workspace after the read, and the observation's
 * Change Totals do not match the read. Totals are of the checkout's default
 * scope, so they are compared only when `read` is of that scope
 * (`isDefaultScope`); a read of another scope, a cut read, or a checkout
 * with no totals is behind whenever the observation is newer.
 */
export const isChangesReadBehind = (
  read: WorkspaceChanges,
  readAt: number,
  workspace: Pick<Workspace, "observedAt" | "checkouts">,
  isDefaultScope: boolean,
): boolean => {
  if (workspace.observedAt === null || Date.parse(workspace.observedAt) <= readAt) return false;
  const totals = workspace.checkouts.find(
    (checkout) => checkout.checkoutId === read.checkoutId,
  )?.changeTotals;
  if (!isDefaultScope || read.truncated || totals === null || totals === undefined) return true;
  return (
    totals.files !== read.files.length ||
    totals.additions !== read.additions ||
    totals.deletions !== read.deletions
  );
};
