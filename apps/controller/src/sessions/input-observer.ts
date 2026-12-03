/**
 * The port through which the sessions domain tells another domain that
 * inputs carrying Review Comments were cancelled, so their comments can be
 * given back (spec 02, Review Comment, "Cancelling an input gives its
 * comments back").
 *
 * It is declared here, in the sessions domain's own words, and implemented by
 * the review comments domain, which imports this one. So this domain never
 * imports that domain. Boot provides the implementation.
 *
 * The inputs repository calls it from the one step every cancel goes
 * through, inside the transaction that cancels the inputs, so a cancel path
 * added later reaches the port without anyone remembering to call it. A
 * failure in the implementation rolls the cancel back, and the
 * implementation must not wait on anything outside the database.
 */
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type { SqlError } from "effect/sql/SqlError";

/** The party told which inputs that carried Review Comments were cancelled. */
export class SessionInputObserver extends Context.Service<
  SessionInputObserver,
  {
    /**
     * Handles inputs that were just cancelled, each of which carried Review
     * Comments, in the order they were cancelled. The list is never empty.
     */
    readonly inputsCancelled: (inputIds: ReadonlyArray<string>) => Effect.Effect<void, SqlError>;
  }
>()("hercule/controller/sessions/SessionInputObserver") {}
