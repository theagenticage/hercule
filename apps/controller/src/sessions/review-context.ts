/**
 * The grant rule for an input that carries Review Comments (spec 11,
 * `session.input`, "Grant"). The comments are part of the session they are
 * for, so a session that sends them, or that edits or steers an input that
 * carries them, needs `review.read` and `session.read` as well as the
 * `session.steer` its operation already needs.
 */
import * as Effect from "effect/Effect";
import type { Forbidden } from "@hercule/contract";
import { checkActorHoldsGrant, CurrentActor } from "../actor";

/** The message of the refusal, which names both grants the caller needs. */
const NEEDS_REVIEW_REACH =
  "An input that carries Review Comments needs review.read and session.read as well as session.steer; ask with `hercule permission request <grant>`.";

/**
 * Checks that the caller holds `review.read` and `session.read`, and fails
 * with `Forbidden` naming the first one it lacks. The user and a run hold
 * every grant. Call it after the operation's own grant check, and only for
 * an input that carries Review Comments.
 */
export const requireReviewContextGrants: Effect.Effect<void, Forbidden> = Effect.flatMap(
  CurrentActor,
  (actor) => {
    const refused =
      checkActorHoldsGrant("review.read", actor, NEEDS_REVIEW_REACH) ??
      checkActorHoldsGrant("session.read", actor, NEEDS_REVIEW_REACH);
    return refused === undefined ? Effect.void : Effect.fail(refused);
  },
);

/**
 * Returns whether a stored input carries Review Comments. An input sent by
 * an artifact's page also has a rendered context, the artifact line, which
 * needs no review grant and has no boundary to rotate.
 */
export const carriesReviewComments = (input: {
  readonly context: ReadonlyArray<{ readonly kind: string }> | null;
}): boolean => input.context?.[0]?.kind === "reviewComment";
