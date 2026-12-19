/**
 * The inputs a session was given, as the API sees them.
 *
 * Every input a caller sends is stored as one of these before it goes
 * anywhere, so this listing is the session's whole input history and not only
 * what is still waiting. A row still `queued` is the part a caller can act on:
 * it can be rewritten or cancelled until the controller delivers it.
 *
 * An owned sub-resource of the session, so the path is the session's and the id
 * in `:inputId` is the row's.
 */
import { Schema } from "effect";
import { Delivery } from "@hercule/protocol";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import { closedStruct } from "../closed";
import {
  Forbidden,
  Internal,
  InvalidState,
  NotFound,
  Unauthenticated,
  Validation,
} from "../errors";
import { Id, Timestamp } from "../ids";
import { page, pageParams } from "../pagination";
import { Authenticated } from "../security";
import { atMost } from "../strings";
import { Attachment, AttachmentId, MAX_ATTACHMENTS_PER_INPUT } from "./attachment";
import { ContextReference, PromptText, SessionInputOutcome } from "./session";

/**
 * Where an input came from:
 *
 * - `user`: an input someone sent. That is a person, a session, or a workflow
 *   run sending an agent step's prompt; the input's actor names which one.
 * - `subscription`: an input a subscription match created.
 * - `heartbeat` and `reminder`: not written yet. They are already in the
 *   schema, so the scheduled-wake feature needs no migration.
 * - `discussion`: a Discussion Input, which the controller writes to tell a
 *   session about Discussions it takes part in.
 */
export const INPUT_SOURCES = [
  "user",
  "subscription",
  "heartbeat",
  "reminder",
  "discussion",
] as const;

export const InputSource = Schema.Literals(INPUT_SOURCES);

export type InputSource = Schema.Schema.Type<typeof InputSource>;

/**
 * The statuses of an input:
 *
 * - `queued`: the input waits to be sent, or is on its way to the runner. The
 *   queue is the set of rows still `queued`.
 * - `sent`: the input left the controller, and the runner never confirmed it.
 *   Only an agent step's prompt ends here: it is never sent again, because
 *   the runner may have run it, and the runner's answer about the step
 *   settles the step. A confirmation that arrives later still turns it
 *   `delivered`.
 * - `delivered`: the runner took the input. Final.
 * - `cancelled`: the input will never be sent. Final.
 */
export const INPUT_STATUSES = ["queued", "sent", "delivered", "cancelled"] as const;

export const InputStatus = Schema.Literals(INPUT_STATUSES);

export type InputStatus = Schema.Schema.Type<typeof InputStatus>;

/**
 * One input a session was given, whatever became of it. Queued Input is only
 * the rows still `queued` (GLOSSARY.md), which is a state of this row and not a
 * kind of its own.
 */
export const Input = Schema.Struct({
  id: Id,
  sessionId: Id,
  source: InputSource,
  /**
   * Who wrote the input's current text: the actor who sent it, or the one who
   * last changed it with `input.update`. A changed input's source is `user`.
   */
  actor: Schema.String,
  /** The words of the input. Review Comments it carries are in `context`, never in `text`. */
  text: Schema.String,
  /**
   * The references the input was sent with, as the caller gave them: the
   * things a `session.spawn` told its first input about, or the Review
   * Comments a `session.input` carried. Absent when it was sent with none.
   */
  context: Schema.optionalKey(Schema.Array(ContextReference)),
  /** The images sent with the text, in the order the user attached them. */
  attachments: Schema.Array(Attachment),
  status: InputStatus,
  /** What the runner reported this input did, once it was delivered. */
  delivery: Schema.NullOr(Delivery),
  createdAt: Timestamp,
  deliveredAt: Schema.NullOr(Timestamp),
  /**
   * When the input was sent, while the runner has not answered: on a `queued`
   * row on its way to the runner, and on a `sent` row. Null otherwise.
   */
  sentAt: Schema.NullOr(Timestamp),
  /** Why a delivery failed, on a row that is still queued or that the failure ended; null otherwise. */
  reason: Schema.NullOr(Schema.String),
  /**
   * Whether delivery of this queued input is held, such as while a client
   * edits it. A paused head of the queue waits until unpaused, and inputs
   * behind it wait for it.
   */
  paused: Schema.Boolean,
  /** The actor who paused delivery of this input; absent while not paused. */
  pausedBy: Schema.optionalKey(Schema.String),
});

export type Input = Schema.Schema.Type<typeof Input>;

/**
 * Declared separately from the payload, so a service can spread these fields
 * next to the two ids. Every field is optional, and the service refuses a
 * payload that changes none of them:
 *
 * - `text`, when given, replaces the input's words (may be empty if images or
 *   Review Comments remain, which the service checks against the stored row);
 * - `attachments`, when given, replaces the input's images; when left out, the
 *   input keeps them;
 * - `paused`, when given, holds or releases delivery of the queued input. A
 *   call that sets `paused` alone leaves `text`, `actor` and `source` as they
 *   were.
 */
export const INPUT_UPDATE_FIELDS = {
  text: Schema.optionalKey(PromptText),
  attachments: Schema.optionalKey(atMost(AttachmentId, MAX_ATTACHMENTS_PER_INPUT)),
  paused: Schema.optionalKey(Schema.Boolean),
} as const;

export const InputUpdatePayload = closedStruct(INPUT_UPDATE_FIELDS);

export type InputUpdatePayload = Schema.Schema.Type<typeof InputUpdatePayload>;

/** The only order of an input list: the order the inputs were sent in. */
export const INPUT_SORT_FIELDS = ["createdAt"] as const;

export const input = HttpApiGroup.make("input")
  .add(
    HttpApiEndpoint.get("query", "/sessions/:id/inputs", {
      params: { id: Id },
      query: Schema.Struct({
        /** Only the inputs in this status, such as `queued` for the queue alone. */
        status: Schema.optionalKey(InputStatus),
        ...pageParams(INPUT_SORT_FIELDS).fields,
      }),
      success: page(Input),
      error: [Unauthenticated, Forbidden, Validation, NotFound, Internal],
    }),
    HttpApiEndpoint.patch("update", "/sessions/:id/inputs/:inputId", {
      params: { id: Id, inputId: Id },
      payload: InputUpdatePayload,
      success: Input,
      error: [Unauthenticated, Forbidden, Validation, NotFound, InvalidState, Internal],
    }),
    HttpApiEndpoint.delete("cancel", "/sessions/:id/inputs/:inputId", {
      params: { id: Id, inputId: Id },
      success: Input,
      error: [Unauthenticated, Forbidden, Validation, NotFound, InvalidState, Internal],
    }),
    HttpApiEndpoint.post("steer", "/sessions/:id/inputs/:inputId/steer", {
      params: { id: Id, inputId: Id },
      success: SessionInputOutcome,
      error: [Unauthenticated, Forbidden, Validation, NotFound, InvalidState, Internal],
    }),
  )
  .middleware(Authenticated);
