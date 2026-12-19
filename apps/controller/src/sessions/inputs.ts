/**
 * The repository for a session's inputs. Inputs belong to a session, so this
 * lives beside the session repository rather than in a domain of its own.
 *
 * Nothing here decides whether an input is sent or held; the service does.
 * The queue is simply the rows whose status is still `queued`.
 *
 * The statements that cancel inputs are in `inputCancels`, and each goes
 * through `cancelInputs`, which tells `SessionInputObserver` about the
 * cancelled inputs that carried Review Comments, in the same transaction.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type { AttachmentReference, Delivery } from "@hercule/protocol";
import type { ContextReference, InputSource, InputStatus, SortDirection } from "@hercule/contract";
import {
  decodeCursor,
  encodeCursor,
  buildKeyset,
  mintUuid,
  buildPage,
  uuidFromString,
  uuidToString,
  type CursorError,
  type CursorScope,
  type Page,
} from "../db";
import { listInputAttachments } from "../attachments";
import { SessionInputObserver } from "./input-observer";

export interface StoredInput {
  readonly id: string;
  readonly sessionId: string;
  readonly source: InputSource;
  readonly actor: string;
  /** The words of the input, never the review block (`renderedContext`). */
  readonly text: string;
  /**
   * The references the input was sent with, as the caller gave them, or null
   * when it was sent with none: a spawn's things, or the Review Comments a
   * `session.input` carried.
   */
  readonly context: ReadonlyArray<ContextReference> | null;
  /**
   * The review block written from the Review Comments the input carried, or
   * the artifact line of a message an artifact's page sent
   * (`formatArtifactContext`), or null for neither. The agent gets
   * `composePrompt(text, renderedContext)`.
   */
  readonly renderedContext: string | null;
  /** The images the input carries, in the order the user attached them. */
  readonly attachments: ReadonlyArray<AttachmentReference>;
  readonly status: InputStatus;
  readonly delivery: Delivery | null;
  readonly createdAt: string;
  readonly deliveredAt: string | null;
  /**
   * When the input was sent, while the runner has not answered: on a `queued`
   * row on its way to the runner, and on a `sent` row. Null otherwise.
   */
  readonly sentAt: string | null;
  /** Why a delivery failed, on a row still queued or cancelled because of it; null otherwise. */
  readonly reason: string | null;
  /**
   * The iteration of the agent step this input is the prompt for; null for
   * any input that is not a step's prompt. The step's run and step id are on
   * the session.
   */
  readonly stepIteration: number | null;
  /** Whether delivery of this queued input is held, such as while someone edits it. */
  readonly paused: boolean;
  /** The actor who paused delivery of this input, or null while not paused. */
  readonly pausedBy: string | null;
}

export interface NewInput {
  readonly sessionId: string;
  readonly source: InputSource;
  readonly actor: string;
  readonly text: string;
  /** See `StoredInput.context`; absent for none. */
  readonly context?: ReadonlyArray<ContextReference>;
  /** See `StoredInput.renderedContext`; absent for none. */
  readonly renderedContext?: string;
  readonly at: string;
  /**
   * Set to claim the row in the same insert, for an input sent to an idle
   * session. No separate claim can lose a race, because nothing else can see
   * the row before this transaction commits.
   */
  readonly sentAt?: string;
  /** Set for the prompt of an agent step's iteration; see `StoredInput.stepIteration`. */
  readonly stepIteration?: number;
}

/**
 * What `cancelQueued` does with a reason a waiting input already has:
 *
 * - `replace`: the cancel's reason replaces it. Most reasons on a waiting
 *   input are notes the controller wrote for itself, such as "waiting to be
 *   sent again", which are no longer true once the input is cancelled.
 * - `keep`: the input keeps it, and the cancel's reason is stored only on an
 *   input with none. This is for a session that exited after the runner
 *   refused the input: the runner's message says why the session failed,
 *   which the exit's reason does not.
 */
export type EarlierReason = "replace" | "keep";

/** What `cancelQueued` cancelled. */
export interface CancelledInputs {
  /** How many inputs were cancelled. */
  readonly count: number;
  /** The iteration of each agent step prompt among them, which no runner ever saw. */
  readonly stepIterations: ReadonlyArray<number>;
}

/** A wake-up that was sent, never acknowledged, and cannot be stored again. */
export interface LostWakeUp {
  readonly subscriptionId: string;
  readonly eventId: number;
}

/** An input created by a subscription match, with the subscription and event it came from. */
export interface NewMatchedInput {
  readonly sessionId: string;
  readonly subscriptionId: string;
  /** The position in the log of the event that matched. */
  readonly eventId: number;
  readonly actor: string;
  readonly text: string;
  readonly at: string;
}

export interface InputPageRequest {
  readonly sessionId: string;
  /** Only the inputs in this status; every input when undefined. */
  readonly status: InputStatus | undefined;
  readonly limit: number;
  readonly cursor: string | undefined;
  readonly direction: SortDirection;
}

interface InputRow {
  readonly id: Uint8Array;
  readonly session_id: Uint8Array;
  readonly source: string;
  readonly actor: string;
  readonly text: string;
  readonly context: string | null;
  readonly rendered_context: string | null;
  readonly status: string;
  readonly delivery: string | null;
  readonly created_at: string;
  readonly delivered_at: string | null;
  readonly sent_at: string | null;
  readonly reason: string | null;
  readonly step_iteration: number | null;
  readonly paused: number;
  readonly paused_by: string | null;
}

const COLUMNS =
  "id, session_id, source, actor, text, context, rendered_context, status, delivery, created_at, " +
  "delivered_at, sent_at, reason, step_iteration, paused, paused_by";

const toInput = (row: InputRow, attachments: ReadonlyArray<AttachmentReference>): StoredInput => ({
  id: uuidToString(row.id),
  sessionId: uuidToString(row.session_id),
  source: row.source as InputSource,
  actor: row.actor,
  text: row.text,
  context:
    row.context === null ? null : (JSON.parse(row.context) as ReadonlyArray<ContextReference>),
  renderedContext: row.rendered_context,
  attachments,
  status: row.status as InputStatus,
  delivery: row.delivery as Delivery | null,
  createdAt: row.created_at,
  deliveredAt: row.delivered_at,
  sentAt: row.sent_at,
  reason: row.reason,
  stepIteration: row.step_iteration,
  paused: row.paused === 1,
  pausedBy: row.paused_by,
});

/**
 * Builds the cursor scope for one session's input list. The list is per
 * session, so the session id is part of the scope. Without it, a cursor from
 * one session's list would silently skip rows on another session's list. A
 * list of one status is a different listing, so its status is part of the
 * scope too.
 */
const buildCursorScope = (
  sessionId: string,
  status: InputStatus | undefined,
  direction: SortDirection,
): CursorScope => ({
  op: "input.query",
  sort: [
    {
      field: status === undefined ? `createdAt:${sessionId}` : `createdAt:${sessionId}:${status}`,
      direction,
    },
  ],
});

/**
 * What every statement that cancels inputs returns about each row it
 * cancelled: its id, and whether it carried Review Comments.
 */
interface CancelledRow {
  readonly id: Uint8Array;
  readonly carries_review: number;
}

/** The columns a cancelling statement returns for `cancelInputs`. */
const CANCELLED_COLUMNS =
  "id, coalesce(json_extract(context, '$[0].kind') = 'reviewComment', 0) AS carries_review";

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  /** Builds the inputs from their rows, reading the images of all of them in one query. */
  const buildInputs = (
    rows: ReadonlyArray<InputRow>,
  ): Effect.Effect<ReadonlyArray<StoredInput>, SqlError> =>
    rows.length === 0
      ? Effect.succeed([])
      : listInputAttachments(rows.map((row) => uuidToString(row.id))).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.map((byInput) =>
            rows.map((row) => toInput(row, byInput.get(uuidToString(row.id)) ?? [])),
          ),
        );

  /** Builds the input from the first row, or returns `none` when there is no row. */
  const buildFirstInput = (
    rows: ReadonlyArray<InputRow>,
  ): Effect.Effect<Option.Option<StoredInput>, SqlError> =>
    Effect.map(buildInputs(rows.slice(0, 1)), (found) => Option.fromNullishOr(found[0]));

  return {
    insert: (input: NewInput): Effect.Effect<StoredInput, SqlError> =>
      Effect.gen(function* () {
        const id = mintUuid();
        const sentAt = input.sentAt ?? null;
        const stepIteration = input.stepIteration ?? null;
        const context = input.context ?? null;
        const renderedContext = input.renderedContext ?? null;
        yield* sql`
          INSERT INTO session_inputs
            (id, session_id, source, actor, text, context, rendered_context, status, created_at,
             sent_at, step_iteration)
          VALUES (${id}, ${uuidFromString(input.sessionId)}, ${input.source}, ${input.actor},
                  ${input.text}, ${context === null ? null : JSON.stringify(context)},
                  ${renderedContext}, 'queued', ${input.at}, ${sentAt}, ${stepIteration})
        `;
        return {
          id: uuidToString(id),
          sessionId: input.sessionId,
          source: input.source,
          actor: input.actor,
          text: input.text,
          context,
          renderedContext,
          attachments: [],
          status: "queued",
          delivery: null,
          createdAt: input.at,
          deliveredAt: null,
          sentAt,
          reason: null,
          stepIteration,
          paused: false,
          pausedBy: null,
        };
      }),

    /**
     * Stores the input created by one match. Returns `none` and writes nothing
     * when the same subscription and event already have a row.
     *
     * An event log consumer that committed its rows but stopped before saving
     * how far it had read will read those events again. So the unique
     * (subscription, event) pair, not the caller, guarantees one input per
     * match. The row is never claimed in the insert: the input is sent to the
     * session only after the write is durable.
     */
    insertMatched: (input: NewMatchedInput): Effect.Effect<Option.Option<StoredInput>, SqlError> =>
      Effect.gen(function* () {
        const id = mintUuid();
        const written = yield* sql<{ readonly id: Uint8Array }>`
          INSERT INTO session_inputs
            (id, session_id, source, actor, text, status, created_at, subscription_id, event_id)
          VALUES (${id}, ${uuidFromString(input.sessionId)}, 'subscription', ${input.actor},
                  ${input.text}, 'queued', ${input.at},
                  ${uuidFromString(input.subscriptionId)}, ${input.eventId})
          ON CONFLICT (subscription_id, event_id) WHERE subscription_id IS NOT NULL
            DO NOTHING
          RETURNING id
        `;
        if (written.length === 0) return Option.none();
        return Option.some({
          id: uuidToString(id),
          sessionId: input.sessionId,
          source: "subscription",
          actor: input.actor,
          text: input.text,
          context: null,
          renderedContext: null,
          attachments: [],
          status: "queued",
          delivery: null,
          createdAt: input.at,
          deliveredAt: null,
          sentAt: null,
          reason: null,
          stepIteration: null,
          paused: false,
          pausedBy: null,
        });
      }),

    /**
     * Returns the ids of the sessions that have a queued input not yet sent,
     * whoever created it. The rows record what still has to be sent, so
     * nothing needs to be remembered across a restart. The next caller picks
     * up both of these:
     *
     * - a row the controller stopped on between the commit and the send;
     * - a row whose session went idle without the controller noticing.
     *
     * This holds for a person's typed input as well as for a match's.
     *
     * A session that already has an input sent and unanswered is left out.
     * The runner takes one input per turn boundary, so a second input sent
     * before the first one's turn has started would have to be held by the
     * runner. A step prompt marked `sent` does not count as unanswered here
     * (see `holdsInputOnTheWire`).
     */
    listSessionsAwaitingInput: (): Effect.Effect<ReadonlyArray<string>, SqlError> =>
      Effect.map(
        sql<{ readonly session_id: Uint8Array }>`
          SELECT DISTINCT waiting.session_id FROM session_inputs AS waiting
          WHERE waiting.status = 'queued' AND waiting.sent_at IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM session_inputs AS onTheWire
              WHERE onTheWire.session_id = waiting.session_id
                AND onTheWire.status = 'queued' AND onTheWire.sent_at IS NOT NULL
            )
        `,
        (rows) => rows.map((row) => uuidToString(row.session_id)),
      ),

    /**
     * Checks whether this session has an input that was sent and not yet
     * answered.
     *
     * The runner takes one input per turn boundary. A second input sent before
     * the first one's turn has started would have to be held by the runner, so
     * a caller with an input still out sends nothing more until the runner
     * reports what happened to it.
     *
     * Only a `queued` row with `sentAt` set counts. A step prompt marked
     * `sent` no longer counts, even though the runner may still hold it, so
     * another input can be sent after it. An ordinary input put back to
     * waiting after no answer came leaves the same gap.
     */
    holdsInputOnTheWire: (sessionId: string): Effect.Effect<boolean, SqlError> =>
      Effect.map(
        sql<{ readonly id: Uint8Array }>`
          SELECT id FROM session_inputs
          WHERE session_id = ${uuidFromString(sessionId)}
            AND status = 'queued' AND sent_at IS NOT NULL
          LIMIT 1
        `,
        (rows) => rows.length > 0,
      ),

    /** Returns an input by its id alone, or `none` when there is no such input. */
    read: (id: string): Effect.Effect<Option.Option<StoredInput>, SqlError> =>
      Effect.flatMap(
        sql<InputRow>`
          SELECT ${sql.literal(COLUMNS)} FROM session_inputs WHERE id = ${uuidFromString(id)}
        `,
        buildFirstInput,
      ),

    /** Returns one input of a session. An input id that belongs to another session returns `none`. */
    one: (sessionId: string, id: string): Effect.Effect<Option.Option<StoredInput>, SqlError> =>
      Effect.flatMap(
        sql<InputRow>`
          SELECT ${sql.literal(COLUMNS)} FROM session_inputs
          WHERE id = ${uuidFromString(id)} AND session_id = ${uuidFromString(sessionId)}
        `,
        buildFirstInput,
      ),

    list: (request: InputPageRequest): Effect.Effect<Page<StoredInput>, CursorError | SqlError> =>
      Effect.gen(function* () {
        const scope = buildCursorScope(request.sessionId, request.status, request.direction);
        const after =
          request.cursor === undefined
            ? undefined
            : yield* decodeCursor(request.cursor, scope, ["string"]);
        const { keyset, order } = buildKeyset(
          sql,
          [{ column: "created_at", direction: request.direction }],
          ["id"],
          after === undefined ? undefined : [...after.values, uuidFromString(after.id)],
        );
        const rows = yield* sql<InputRow>`
          SELECT ${sql.literal(COLUMNS)} FROM session_inputs
          WHERE ${sql.and([
            sql`session_id = ${uuidFromString(request.sessionId)}`,
            ...(request.status === undefined ? [] : [sql`status = ${request.status}`]),
            keyset,
          ])}
          ${order} LIMIT ${request.limit + 1}
        `;
        return yield* buildPage(rows, request.limit, buildInputs, (last) =>
          encodeCursor(scope, [last.createdAt], last.id),
        );
      }),

    /**
     * Returns the session's oldest input that is queued and not yet sent, or
     * `none` when there is none. It is the next input any send claims: a
     * start, a flush at the end of a turn, or a resume.
     */
    oldestWaiting: (sessionId: string): Effect.Effect<Option.Option<StoredInput>, SqlError> =>
      Effect.flatMap(
        sql<InputRow>`
          SELECT ${sql.literal(COLUMNS)} FROM session_inputs
          WHERE session_id = ${uuidFromString(sessionId)} AND status = 'queued' AND sent_at IS NULL
          ORDER BY created_at, id LIMIT 1
        `,
        buildFirstInput,
      ),

    /**
     * Claims an input for one send, just before its frame goes out to the
     * runner: the row stays `queued` and records when it was sent.
     * Returns the row as the update found it, not a copy read earlier, which
     * an edit in between could have changed. Returns `none` when the input was
     * already sent, already answered, or already cancelled. A second caller
     * racing to claim the same input always gets `none`.
     *
     * An input of an exited session is never claimed, and returns `none`. A
     * caller that read the session as idle can race the runner's report that
     * it exited. The input then stays waiting, and the resume that follows
     * the exit sends it to the new process. Claimed, it would go to a process
     * that is gone.
     */
    claim: (id: string, at: string): Effect.Effect<Option.Option<StoredInput>, SqlError> =>
      Effect.flatMap(
        sql<InputRow>`
          UPDATE session_inputs SET sent_at = ${at}, reason = NULL
          WHERE id = ${uuidFromString(id)} AND status = 'queued' AND sent_at IS NULL
            AND paused = 0
            AND EXISTS (
              SELECT 1 FROM sessions
              WHERE sessions.id = session_inputs.session_id AND sessions.status <> 'exited'
            )
          RETURNING ${sql.literal(COLUMNS)}
        `,
        buildFirstInput,
      ),

    /**
     * Claims the oldest input still waiting on an idle session, as `claim`
     * does for one input. Returns the claimed row, or `none` when:
     *
     * - no input is waiting;
     * - another input of the session is already sent and unanswered, where a
     *   step prompt marked `sent` does not count (see `holdsInputOnTheWire`);
     * - the session is not `idle`.
     *
     * The runner takes one input per turn. A second input sent before the
     * first one's turn has started would have to be held by the runner. The
     * checks and the claim are one statement, so two callers that both read
     * the session as idle cannot each claim a different row.
     */
    claimOldestUnlessOneIsOnTheWire: (
      sessionId: string,
      at: string,
    ): Effect.Effect<Option.Option<StoredInput>, SqlError> =>
      Effect.flatMap(
        sql<InputRow>`
          UPDATE session_inputs SET sent_at = ${at}, reason = NULL
          WHERE id = (
              SELECT id FROM session_inputs
              WHERE session_id = ${uuidFromString(sessionId)}
                AND status = 'queued' AND sent_at IS NULL
              ORDER BY created_at, id LIMIT 1
            )
            AND paused = 0
            AND NOT EXISTS (
              SELECT 1 FROM session_inputs
              WHERE session_id = ${uuidFromString(sessionId)}
                AND status = 'queued' AND sent_at IS NOT NULL
            )
            AND EXISTS (
              SELECT 1 FROM sessions
              WHERE sessions.id = ${uuidFromString(sessionId)} AND sessions.status = 'idle'
            )
          RETURNING ${sql.literal(COLUMNS)}
        `,
        buildFirstInput,
      ),

    /**
     * Records the delivery the runner reported for this input. Only a row
     * still `queued` or `sent` changes, because a caller may have cancelled it
     * while the frame was in flight. A `sent` row is an agent step's prompt
     * the controller stopped waiting for, and a late confirmation is still
     * true: the runner took the prompt.
     *
     * `sentAt` is when the send being answered claimed the row, and works as
     * for `requeue`: the row changes only while it still holds that claim. A
     * late answer to a send that was given up must not mark as delivered a
     * row that was sent again since.
     *
     * Returns whether the row changed, so the caller knows whether it was the
     * one that recorded the delivery.
     */
    markDelivered: (
      id: string,
      sentAt: string | null,
      delivery: Delivery,
      at: string,
    ): Effect.Effect<boolean, SqlError> =>
      Effect.map(
        sql<{ readonly id: Uint8Array }>`
          UPDATE session_inputs SET status = 'delivered', delivery = ${delivery},
                                    delivered_at = ${at}, sent_at = NULL
          WHERE id = ${uuidFromString(id)} AND status IN ('queued', 'sent')
            AND sent_at IS ${sentAt}
          RETURNING id
        `,
        (rows) => rows.length > 0,
      ),

    /**
     * Puts a claimed input back to waiting, so the next send claims it again.
     * `reason` is stored for a reader to see why the input was not delivered.
     * It is `null` when nothing failed that a reader needs to know about, such
     * as a frame that never left the controller because the runner was not
     * connected.
     *
     * `sentAt` is when the send being undone claimed the row. The row changes
     * only while it still holds that claim: a row that was put back to waiting
     * in the meantime may have been sent again, and that newer send must not
     * be undone.
     *
     * Returns whether the row changed. It does not when a concurrent path
     * already settled the input (marked it delivered, or cancelled it), so a
     * caller that tells anyone the input is waiting again checks the result.
     */
    requeue: (
      id: string,
      sentAt: string | null,
      reason: string | null,
    ): Effect.Effect<boolean, SqlError> =>
      Effect.map(
        sql<{ readonly id: Uint8Array }>`
          UPDATE session_inputs SET sent_at = NULL, reason = ${reason}
          WHERE id = ${uuidFromString(id)} AND status = 'queued' AND sent_at IS ${sentAt}
          RETURNING id
        `,
        (rows) => rows.length > 0,
      ),

    /**
     * Replaces the text of an input still waiting, and makes it the input of
     * the actor who wrote the new text: the actor is replaced, and the source
     * becomes `user`, even on an input a subscription created. The receiving
     * agent is told which session sent an input, and that sender is read from
     * a `user` input's actor. Keeping the old actor would let one caller's
     * text pass as another's, and keeping the `subscription` source would let
     * it pass as a subscription's notice, with no sender named.
     *
     * `renderedContext` is the input's review block or artifact line, which changes only when
     * its boundary token was rotated for the new text; null for an input with
     * none. The input's `context` is never changed.
     *
     * The subscription and event an input came from are kept, so the event
     * still cannot create a second input, and the input is still cancelled
     * when its subscription ends.
     */
    rewrite: (
      id: string,
      text: string,
      actor: string,
      renderedContext: string | null,
      paused: boolean,
      pausedBy: string | null,
    ): Effect.Effect<void, SqlError> =>
      Effect.asVoid(sql`
        UPDATE session_inputs
        SET text = ${text}, actor = ${actor}, source = 'user', rendered_context = ${renderedContext},
            paused = ${paused ? 1 : 0}, paused_by = ${pausedBy}
        WHERE id = ${uuidFromString(id)} AND status = 'queued' AND sent_at IS NULL
      `),

    /**
     * Holds or releases delivery of a waiting input without touching its text,
     * actor or source, stamping `pausedBy` with who paused it (or null on resume).
     */
    setPaused: (
      id: string,
      paused: boolean,
      pausedBy: string | null,
    ): Effect.Effect<void, SqlError> =>
      Effect.asVoid(sql`
        UPDATE session_inputs
        SET paused = ${paused ? 1 : 0}, paused_by = ${pausedBy}
        WHERE id = ${uuidFromString(id)} AND status = 'queued' AND sent_at IS NULL
      `),

    /**
     * Marks an agent step's prompt the runner never answered as `sent`, and
     * keeps when it was sent. The prompt left the controller and the runner
     * may have run it, so it is never sent again. Returns whether the row
     * changed. `sentAt` works as for `requeue`: the row changes only while it
     * still holds the unanswered send's claim.
     */
    markSent: (id: string, sentAt: string | null): Effect.Effect<boolean, SqlError> =>
      Effect.map(
        sql<{ readonly id: Uint8Array }>`
          UPDATE session_inputs SET status = 'sent', reason = NULL
          WHERE id = ${uuidFromString(id)} AND status = 'queued' AND sent_at IS ${sentAt}
          RETURNING id
        `,
        (rows) => rows.length > 0,
      ),

    /**
     * Marks `sent` every agent step's prompt that was sent but unanswered when
     * the controller restarted, as `markSent` does for one prompt. The runner
     * may have run the prompt, so it is never sent again, and the runner's
     * answer about the step settles the step.
     */
    markStrandedStepPromptsSent: (): Effect.Effect<void, SqlError> =>
      Effect.asVoid(sql`
        UPDATE session_inputs SET status = 'sent', reason = NULL
        WHERE status = 'queued' AND sent_at IS NOT NULL AND step_iteration IS NOT NULL
      `),

    /**
     * Checks whether a Subscription delivered the event `eventId` to a
     * session, whatever became of the input since.
     */
    hasInputForEvent: (eventId: number): Effect.Effect<boolean, SqlError> =>
      Effect.map(
        sql`SELECT 1 FROM session_inputs WHERE event_id = ${eventId} LIMIT 1`,
        (rows) => rows.length > 0,
      ),
  };
});

/**
 * The statements that cancel inputs. They are apart from `inputRepository`
 * because every cancel tells `SessionInputObserver` which cancelled inputs
 * carried Review Comments, in the same transaction, so only the code that
 * cancels inputs needs that port.
 */
const makeCancels = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const observer = yield* SessionInputObserver;

  /**
   * Runs one statement that cancels inputs, and returns the rows it
   * returned. Each must return `CANCELLED_COLUMNS`. The inputs that carried
   * Review Comments are passed to `SessionInputObserver` in the same
   * transaction, oldest first, so their comments are given back with the
   * cancel or not at all. Every statement below goes through here.
   */
  const cancelInputs = <Row extends CancelledRow>(
    statement: Effect.Effect<ReadonlyArray<Row>, SqlError>,
  ): Effect.Effect<ReadonlyArray<Row>, SqlError> =>
    Effect.tap(statement, (rows) => {
      // A UUIDv7 sorts in the order it was made, so the inputs are given in the order they were sent.
      const carried = rows
        .filter((row) => row.carries_review === 1)
        .map((row) => uuidToString(row.id))
        .sort();
      return carried.length === 0 ? Effect.void : observer.inputsCancelled(carried);
    });

  return {
    /**
     * Cancels every input from one subscription that is still waiting, with
     * the reason the subscription ended. Returns the ids of the sessions whose
     * inputs were cancelled. An input already sent is left alone, for the
     * reason given on `cancelQueued`.
     */
    cancelQueuedForSubscription: (
      subscriptionId: string,
      reason: string,
    ): Effect.Effect<ReadonlyArray<string>, SqlError> =>
      Effect.map(
        cancelInputs(sql<CancelledRow & { readonly session_id: Uint8Array }>`
          UPDATE session_inputs SET status = 'cancelled', reason = ${reason}
          WHERE subscription_id = ${uuidFromString(subscriptionId)}
            AND status = 'queued' AND sent_at IS NULL
          RETURNING session_id, ${sql.literal(CANCELLED_COLUMNS)}
        `),
        (rows) => [...new Set(rows.map((row) => uuidToString(row.session_id)))],
      ),

    cancel: (id: string): Effect.Effect<void, SqlError> =>
      Effect.asVoid(
        cancelInputs(sql<CancelledRow>`
          UPDATE session_inputs SET status = 'cancelled'
          WHERE id = ${uuidFromString(id)} AND status = 'queued' AND sent_at IS NULL
          RETURNING ${sql.literal(CANCELLED_COLUMNS)}
        `),
      ),

    /**
     * Cancels an input whose session exited before the runner answered for it.
     * Nothing waits on a harness that has exited. The reason is stored so a
     * caller reading the input later can see why it was never delivered.
     * `sentAt` works as for `requeue`: the row changes only while it still
     * holds the failed send's claim. Returns whether the row changed, so a
     * caller that tells anyone the input was dropped knows it was the one that
     * cancelled it.
     */
    cancelWithReason: (
      id: string,
      sentAt: string | null,
      reason: string,
    ): Effect.Effect<boolean, SqlError> =>
      Effect.map(
        cancelInputs(sql<CancelledRow>`
          UPDATE session_inputs SET status = 'cancelled', sent_at = NULL, reason = ${reason}
          WHERE id = ${uuidFromString(id)} AND status = 'queued' AND sent_at IS ${sentAt}
          RETURNING ${sql.literal(CANCELLED_COLUMNS)}
        `),
        (rows) => rows.length > 0,
      ),

    /**
     * Cancels the agent step prompts not yet sent to any session of a run,
     * exited sessions included, storing `reason` on them. Returns the ids of
     * the sessions that had one.
     */
    cancelStepPromptsOfRun: (
      runId: string,
      reason: string,
    ): Effect.Effect<ReadonlyArray<string>, SqlError> =>
      Effect.map(
        cancelInputs(sql<CancelledRow & { readonly session_id: Uint8Array }>`
          UPDATE session_inputs SET status = 'cancelled', reason = ${reason}
          WHERE status = 'queued' AND sent_at IS NULL AND step_iteration IS NOT NULL
            AND session_id IN (SELECT id FROM sessions WHERE run_id = ${uuidFromString(runId)})
          RETURNING session_id, ${sql.literal(CANCELLED_COLUMNS)}
        `),
        (rows) => [...new Set(rows.map((row) => uuidToString(row.session_id)))],
      ),

    /**
     * Cancels every input of a session that is still waiting, because nothing
     * waits on a harness that has exited, and returns what it cancelled. An
     * input already sent is left alone: the runner has its text, so
     * recording it as cancelled would be wrong.
     *
     * `reason` is stored on each cancelled input. `earlierReason` decides
     * what happens to a reason the input already has (see `EarlierReason`).
     * With no `reason`, every input keeps the reason it has.
     */
    cancelQueued: (
      sessionId: string,
      reason?: string,
      earlierReason: EarlierReason = "replace",
    ): Effect.Effect<CancelledInputs, SqlError> =>
      Effect.map(
        cancelInputs(sql<CancelledRow & { readonly step_iteration: number | null }>`
          UPDATE session_inputs SET status = 'cancelled', reason = CASE
            WHEN ${earlierReason === "keep" ? 1 : 0} = 1 THEN COALESCE(reason, ${reason ?? null})
            ELSE COALESCE(${reason ?? null}, reason)
          END
          WHERE session_id = ${uuidFromString(sessionId)} AND status = 'queued' AND sent_at IS NULL
          RETURNING step_iteration, ${sql.literal(CANCELLED_COLUMNS)}
        `),
        (rows) => ({
          count: rows.length,
          stepIterations: rows.flatMap((row) =>
            row.step_iteration === null ? [] : [row.step_iteration],
          ),
        }),
      ),

    /**
     * Cancels every queued input of every session that answers the
     * conversation, sent or not, with `reason`. Returns the ids of the
     * sessions whose inputs were cancelled.
     *
     * An input sent and unanswered is cancelled too. Its session has exited
     * by the time this runs, so no harness holds the text any more, and an
     * input left queued would bring the session back to run it.
     */
    cancelForConversation: (
      conversationId: string,
      reason: string,
    ): Effect.Effect<ReadonlyArray<string>, SqlError> =>
      Effect.map(
        cancelInputs(sql<CancelledRow & { readonly session_id: Uint8Array }>`
          UPDATE session_inputs SET status = 'cancelled', sent_at = NULL, reason = ${reason}
          WHERE status = 'queued'
            AND session_id IN (
              SELECT id FROM sessions WHERE conversation_id = ${uuidFromString(conversationId)}
            )
          RETURNING session_id, ${sql.literal(CANCELLED_COLUMNS)}
        `),
        (rows) => [...new Set(rows.map((row) => uuidToString(row.session_id)))],
      ),

    /**
     * Cancels every input that was sent but unanswered when the controller
     * restarted, except an agent step's prompt (`markStrandedStepPromptsSent`).
     * Nobody knows whether the harness received the input before the
     * connection dropped, so it is neither marked delivered nor sent again:
     * sending it again could deliver the message twice.
     *
     * Returns the wake-ups lost with those inputs. An input created by a match
     * stores the subscription and event it came from, and that pair can never
     * be stored again, so the caller needs to know which subscription lost a
     * wake-up.
     */
    cancelStranded: (reason: string): Effect.Effect<ReadonlyArray<LostWakeUp>, SqlError> =>
      Effect.map(
        cancelInputs(sql<
          CancelledRow & {
            readonly subscription_id: Uint8Array | null;
            readonly event_id: number | null;
          }
        >`
          UPDATE session_inputs SET status = 'cancelled', sent_at = NULL, reason = ${reason}
          WHERE status = 'queued' AND sent_at IS NOT NULL AND step_iteration IS NULL
          RETURNING subscription_id, event_id, ${sql.literal(CANCELLED_COLUMNS)}
        `),
        (rows) =>
          rows.flatMap((row) =>
            row.subscription_id === null || row.event_id === null
              ? []
              : [{ subscriptionId: uuidToString(row.subscription_id), eventId: row.event_id }],
          ),
      ),
  };
});

export const inputRepository = make;

export const inputCancels = makeCancels;
