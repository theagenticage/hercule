import type { Trigger } from "@hercule/contract";

/**
 * Checks whether a start trigger is paused and holds events. Only then can
 * it be resumed with its held events discarded, and only then does its row
 * on the workflow's page list the oldest of them. An active trigger that
 * still holds events is starting them already, so its row only counts them.
 */
export const isPausedWithHeldEvents = (trigger: Pick<Trigger, "status" | "heldCount">): boolean =>
  trigger.status === "paused" && (trigger.heldCount ?? 0) > 0;
