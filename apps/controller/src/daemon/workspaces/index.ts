/**
 * Workspaces on the fleet: the provision and dispose operations, resending
 * pending provisioning to a runner that has just connected, the sweep that
 * removes workspaces nothing needs any more, the reads of a checkout's
 * changes from its runner, and the branches of a repo read live from a runner.
 */
export { RepositoryBranches, RepositoryBranchesLayer } from "./branches";
export { WorkspaceDiffs, WorkspaceDiffsLayer } from "./diffs";
export { Provisioning, ProvisioningLayer, WorkspaceSweepInterval } from "./provisioning";
export { makeRemovalSender } from "./removal";
