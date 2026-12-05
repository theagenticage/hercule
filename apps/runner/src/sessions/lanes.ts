/**
 * The session lanes of a runner: each session's frames run one at a time, in
 * the order they arrived.
 *
 * The lanes, and the work in them, belong to the runner, not to the
 * connection a frame came on. A start or an input hands its input to the
 * harness uninterruptibly, so a dropped connection cannot stop that part. If
 * the connection waited for it, the reconnect of the whole runner would wait
 * for the slowest harness call in flight. So the connection interrupts its
 * work without waiting, and what cannot be interrupted finishes here. A frame
 * of the same session on the next connection waits behind it, so a harness is
 * never handed two inputs of one session at once.
 */
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as Scope from "effect/Scope";

export interface SessionLanes {
  /**
   * Forks `work` to run after the work queued earlier for the same session,
   * and returns its fiber. The work joins the lane when this runs, so call it
   * in arrival order. Cannot be interrupted halfway: work that was forked is
   * always in the lane.
   */
  readonly queue: (
    sessionId: string,
    work: Effect.Effect<void>,
  ) => Effect.Effect<Fiber.Fiber<void>>;
}

/**
 * Makes the lanes of a runner. The work runs in the scope they are made in,
 * and closing it interrupts that work and waits for it.
 */
export const makeSessionLanes: Effect.Effect<SessionLanes, never, Scope.Scope> = Effect.map(
  Effect.scope,
  (scope) => {
    /** The fiber of the work queued last for each session, until it ends. */
    const lastBySession = new Map<string, Fiber.Fiber<void>>();
    return {
      queue: (sessionId, work) =>
        Effect.uninterruptible(
          Effect.suspend(() => {
            const previous = lastBySession.get(sessionId);
            // The fiber cannot be interrupted until its turn comes, so work
            // interrupted while it waits still waits for the work ahead of it,
            // which may be handing an input to the harness, and the work
            // behind it cannot overtake that. Once its turn comes, the
            // interrupt ends it before `work` begins.
            const queued = Effect.andThen(
              previous === undefined ? Effect.void : Fiber.await(previous),
              Effect.interruptible(work),
            );
            return Effect.tap(Effect.forkIn(queued, scope, { uninterruptible: true }), (fiber) =>
              Effect.sync(() => {
                lastBySession.set(sessionId, fiber);
                fiber.addObserver(() => {
                  if (lastBySession.get(sessionId) === fiber) lastBySession.delete(sessionId);
                });
              }),
            );
          }),
        ),
    };
  },
);
