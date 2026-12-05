/**
 * Test support for the tracker of the folders the runner could not remove.
 * Tests of the tracker itself use `makeFolderProblems`.
 */
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as Scope from "effect/Scope";
import type { FolderProblem } from "@hercule/protocol";
import type { FolderProblems } from "./folder-problems";

/** A `FolderProblems` for tests that exercise a site that removes folders and do not look at the problems: it holds nothing and reports nothing. */
export const unobservedFolderProblems: FolderProblems = {
  removed: () => {},
  reused: () => {},
  couldNotRemove: () => {},
  reportTo: () => Effect.never,
};

/** Returns what `problems` reports to a connection that says hello now: the oldest 20 problems it holds. */
export const readReportedProblems = (
  problems: FolderProblems,
): Effect.Effect<ReadonlyArray<FolderProblem>, never, Scope.Scope> =>
  Effect.gen(function* () {
    const first = yield* Deferred.make<ReadonlyArray<FolderProblem>>();
    const fiber = yield* Effect.forkScoped(
      problems.reportTo((list) => Effect.asVoid(Deferred.succeed(first, list))),
    );
    const report = yield* Deferred.await(first);
    yield* Fiber.interrupt(fiber);
    return report;
  });
