/**
 * Workspaces on the fleet: the provision and dispose operations, resending
 * pending provisioning to a runner that has just connected, the sweep that
 * removes workspaces nothing needs any more, and the reads of a checkout's
 * changes from its runner.
 */
export { WorkspaceDiffs, WorkspaceDiffsLayer } from "./diffs";
export { Provisioning, ProvisioningLayer, WorkspaceSweepInterval } from "./provisioning";
export { makeRemovalSender } from "./removal";
