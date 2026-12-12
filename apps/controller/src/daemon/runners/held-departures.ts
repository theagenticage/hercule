/**
 * The driver that writes what a promotion freeze held back about runners
 * (spec 03 section 8.2): their departures, and the folder problems and facts
 * they reported.
 *
 * A runner whose connection ends while the controller is frozen must not be
 * written off `online` then, because the copy the new machine takes would miss
 * the write. The runners domain holds the departure in memory and knows how to
 * write it. This module only waits for the controller to serve again, because
 * a fiber that runs for the life of the process belongs to the controller
 * daemon, not to a domain.
 */
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { PromotionState } from "../../promotion";
import { RunnerConnections } from "../../runners";
import { absorbFailures } from "../../absorbing";

/**
 * Writes the held runner departures, folder problems and facts each time the
 * controller starts serving again, after a freeze ends without a seal. Never returns. A write that fails
 * is logged, and its departures stay held for a later pass.
 *
 * The phase stream starts with the current phase, so the first pass runs at
 * once and finds nothing held. A sealed controller never serves again, so its
 * held departures are never written: its runners follow the forwarding
 * pointer to the new machine.
 */
export const recordDeparturesAfterThaws: Effect.Effect<
  never,
  never,
  RunnerConnections | PromotionState
> = Effect.gen(function* () {
  const connections = yield* RunnerConnections;
  const promotion = yield* PromotionState;
  yield* promotion.phaseChanges.pipe(
    Stream.filter((phase) => phase._tag === "Serving"),
    Stream.runForEach(() =>
      Effect.andThen(
        absorbFailures(
          "Moving runners that disconnected during a promotion freeze off online failed",
          connections.recordHeldDepartures,
        ),
        Effect.andThen(
          absorbFailures(
            "Storing the folder problems runners reported during a promotion freeze failed",
            connections.recordHeldFolderProblems,
          ),
          absorbFailures(
            "Storing the facts runners reported during a promotion freeze failed",
            connections.recordHeldFacts,
          ),
        ),
      ),
    ),
  );
  // The phase stream never ends, so neither does the driver.
  return yield* Effect.never;
});
