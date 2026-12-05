/**
 * The one client-side rule about a Runner Problem the whole app shares: the
 * sidebar's Fleet row reads it, and so do the Fleet page's card, row and lead.
 *
 * Keep this module small. The app's first screen imports it, so it holds no
 * more than the rule. The words of a problem are in `fleet/runner-problems.ts`,
 * which loads with the Fleet screens.
 */
import type { Runner } from "@hercule/contract";

/**
 * Checks whether the machine has a Runner Problem the user can fix. A retired
 * machine is not shown anywhere, so it never needs the user.
 */
export function runnerNeedsAttention(runner: Pick<Runner, "lifecycle" | "problems">): boolean {
  return runner.lifecycle !== "retired" && runner.problems.length > 0;
}
