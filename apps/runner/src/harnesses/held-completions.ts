/**
 * Holds back the completion of a step whose tool returned an image, until the
 * image is uploaded, so the step completes with a reference to it. Only that
 * one event waits. Everything else the harness reports goes out at once, so a
 * slow upload never delays the session, and the held completion can come after
 * later events, the end of its turn included. Clients place a completion by
 * its item id, not by its position.
 */
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import type { HarnessEvent } from "@hercule/protocol";

export type ItemCompleted = Extract<HarnessEvent, { _tag: "item.completed" }>;

/**
 * The most completions of one session that are built at once. Each can hold
 * its image's bytes, up to 10 MB, until the controller answers, and an agent
 * can look at dozens of images in a row.
 */
const MAX_PARALLEL_BUILDS = 4;

/** The completions one session holds back. */
export interface HeldCompletions {
  /**
   * Holds a completion back until `build` returns it, and then emits it.
   * `build` gets a signal that is aborted when the session ends. The
   * completion `buildWithoutImages` returns is emitted instead when the session
   * ends first.
   */
  readonly hold: (
    build: (signal: AbortSignal) => Effect.Effect<ItemCompleted>,
    buildWithoutImages: () => ItemCompleted,
  ) => void;
  /**
   * Emits every completion still held, without its images, and aborts the
   * uploads. The adapter calls it right before it emits `session.exited`,
   * because no event may follow that one.
   */
  readonly releaseAll: () => void;
}

/** Creates the held completions of one session, which are emitted through `emit`. */
export const makeHeldCompletions = (emit: (event: HarnessEvent) => void): HeldCompletions => {
  const held = new Set<() => ItemCompleted>();
  const uploads = new AbortController();
  const builds = Semaphore.makeUnsafe(MAX_PARALLEL_BUILDS);
  return {
    hold: (build, buildWithoutImages) => {
      held.add(buildWithoutImages);
      Effect.runFork(
        Effect.map(builds.withPermit(build(uploads.signal)), (completed) => {
          // `releaseAll` may have emitted it already.
          if (held.delete(buildWithoutImages)) emit(completed);
        }),
        // Ends the builds that wait for their turn too, so none starts after the session ended.
        { signal: uploads.signal },
      );
    },
    releaseAll: () => {
      uploads.abort();
      const waiting = [...held];
      held.clear();
      for (const buildWithoutImages of waiting) emit(buildWithoutImages());
    },
  };
};
