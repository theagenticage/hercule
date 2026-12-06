/**
 * The error envelope.
 *
 * Every failed operation responds with `{ error: { code, message, details? } }`
 * and nothing else:
 *
 * - `code` is a closed enum, and the HTTP status is derived from it;
 * - `details` has a type per code;
 * - `message` is for people and is never parsed.
 *
 * The wire contract does not depend on a schema library: the transport
 * converts a decode failure into the library-neutral `issues` list of a
 * `validation` error.
 *
 * A response carries one error. The service layer and the request middleware
 * decide the order of the checks, not this module: the promotion gate
 * (`controller_sealed`, `promotion_in_progress`), `unauthenticated`, the
 * static grant check, `validation`, `not_found`, entity-dependent `forbidden`,
 * business rules (`conflict`, `invalid_state`, `cap_exceeded`,
 * `shrink_rejected`), then `internal`.
 */
import { Schema, SchemaIssue } from "effect";
import { GrantSchema, type Grant } from "./grants";
import { Id } from "./ids";

/** The closed code enum, extended additively. */
export const ERROR_CODES = [
  "unauthenticated",
  "forbidden",
  "validation",
  "not_found",
  "conflict",
  "invalid_state",
  "controller_sealed",
  "promotion_in_progress",
  "cap_exceeded",
  "shrink_rejected",
  "internal",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

/** The HTTP status each code renders as. Three codes share 409 by design. */
export const ERROR_STATUS = {
  unauthenticated: 401,
  forbidden: 403,
  validation: 400,
  not_found: 404,
  conflict: 409,
  invalid_state: 409,
  controller_sealed: 503,
  promotion_in_progress: 409,
  cap_exceeded: 422,
  shrink_rejected: 422,
  internal: 500,
} as const satisfies Record<ErrorCode, number>;

/** One thing wrong with an input, in terms that do not depend on a schema library. */
export const Issue = Schema.Struct({
  path: Schema.Array(Schema.String),
  message: Schema.String,
});

export type Issue = Schema.Schema.Type<typeof Issue>;

/** The details of a `cap_exceeded` error: a byte size or an item count, and its cap. */
export const CapDetails = Schema.Union([
  Schema.Struct({ size: Schema.Int, cap: Schema.Int }),
  Schema.Struct({ count: Schema.Int, cap: Schema.Int }),
]);

export type CapDetails = Schema.Schema.Type<typeof CapDetails>;

/**
 * The details of a `shrink_rejected` error: the document's size before the
 * write and the size the write would leave, both in characters.
 */
export const ShrinkDetails = Schema.Struct({ previousSize: Schema.Int, size: Schema.Int });

export type ShrinkDetails = Schema.Schema.Type<typeof ShrinkDetails>;

/** No credential, or one that does not resolve. */
export class Unauthenticated extends Schema.Error<Unauthenticated>("hercule/Unauthenticated")(
  {
    error: Schema.Struct({
      code: Schema.Literal("unauthenticated"),
      message: Schema.String,
    }),
  },
  { description: "Unauthenticated", httpApiStatus: ERROR_STATUS.unauthenticated },
) {}

/** The caller's permission profile lacks the grant the operation requires. */
export class Forbidden extends Schema.Error<Forbidden>("hercule/Forbidden")(
  {
    error: Schema.Struct({
      code: Schema.Literal("forbidden"),
      message: Schema.String,
      details: Schema.Struct({ grant: GrantSchema }),
    }),
  },
  { description: "Forbidden", httpApiStatus: ERROR_STATUS.forbidden },
) {}

/** The input is invalid. The only error that reports every problem at once. */
export class Validation extends Schema.Error<Validation>("hercule/Validation")(
  {
    error: Schema.Struct({
      code: Schema.Literal("validation"),
      message: Schema.String,
      details: Schema.Struct({ issues: Schema.Array(Issue) }),
    }),
  },
  { description: "Validation", httpApiStatus: ERROR_STATUS.validation },
) {}

/** No such entity, for a caller already known to hold the grant. */
export class NotFound extends Schema.Error<NotFound>("hercule/NotFound")(
  {
    error: Schema.Struct({
      code: Schema.Literal("not_found"),
      message: Schema.String,
    }),
  },
  { description: "NotFound", httpApiStatus: ERROR_STATUS.not_found },
) {}

/**
 * The details of a `conflict` error, present only when a client can act on
 * the reason, not just show the message. A client shows the message as it is
 * and never matches its text.
 *
 * - `mcp-server-exists`: the MCP Server to create exists already, and
 *   `mcpServerId` is that server. One address is one server, and so is one
 *   plugin contribution with one external account. A client points at the
 *   existing server instead of offering the create again.
 * - `mcp-server-on-plugin-origin`: the address to add as an MCP Server is one
 *   a plugin offers a server for, and a server for it is made from the
 *   plugin's Connection, never by address. `contributionId` is the plugin's
 *   MCP server contribution. `connectionId` is one of the user's Connections
 *   of the type that contribution is reached with, or `null` when the user
 *   has none, so the user connects the plugin first. A connected Connection
 *   is preferred, then one that needs to sign in again, then a switched-off
 *   one, and only the first can serve the server at once. `pluginState` is
 *   `active` when the plugin runs, `switched-off` when the user switched it
 *   off, and `failed-to-start` when it is on but did not start: a client
 *   offers to switch a plugin on only in the second case.
 */
export const ConflictDetails = Schema.Union([
  Schema.Struct({ reason: Schema.Literal("mcp-server-exists"), mcpServerId: Id }),
  Schema.Struct({
    reason: Schema.Literal("mcp-server-on-plugin-origin"),
    contributionId: Schema.String,
    connectionId: Schema.NullOr(Id),
    pluginState: Schema.Literals(["active", "switched-off", "failed-to-start"]),
  }),
]);

export type ConflictDetails = Schema.Schema.Type<typeof ConflictDetails>;

/** The write collides with something that already exists. */
export class Conflict extends Schema.Error<Conflict>("hercule/Conflict")(
  {
    error: Schema.Struct({
      code: Schema.Literal("conflict"),
      message: Schema.String,
      details: Schema.optionalKey(ConflictDetails),
    }),
  },
  { description: "Conflict", httpApiStatus: ERROR_STATUS.conflict },
) {}

/**
 * The details of an `invalid_state` error, present only when a client can act
 * on the reason, not just show the message:
 *
 * - `request-closed`: the Request that a decision or an answer was for is
 *   not open (the session waits on no Request, waits on another, or has
 *   exited). A client that sent the answer before may find it was taken.
 * - `blocker-cycle`: the write would make Tasks wait on each other in a loop
 *   (a blocker added, or two Tasks merged). The message names the path. A
 *   client shows the message as it is and never matches its text.
 * - `source-unreadable`: the system the thing lives in could not be read, or
 *   answered something this contract does not accept. Trying again later may
 *   work. The message is safe to show.
 * - `rate-limited`: the system the thing lives in asked to wait before it is
 *   read again, such as GitHub's rate limit. The message says how long.
 *   Trying again after that works.
 * - `publish-timed-out`: the system a comment was posted to did not answer in
 *   time, so the comment may already be posted there. Posting again is safe:
 *   it first looks for the same comment by the same account and does not post
 *   it again when it finds it.
 * - `no-change-review`: the thing is not a change someone reviews (its kind
 *   does not declare `changeReview`, or its plugin is not active), so it has
 *   no files or review threads to read.
 * - `sign-in-unsupported`: an MCP server added by address offers no sign-in
 *   through the browser (it publishes no OAuth metadata), or its authorization
 *   server issued an access token that cannot be sent as a bearer token. A
 *   client offers the token field instead.
 * - `sign-in-expired`: a sign-in that was started cannot be finished, because
 *   it ran out (it lives ten minutes), a newer sign-in replaced it, the server
 *   was given another sign-in meanwhile, or the controller restarted. A start
 *   that a newer start or another sign-in overtook while it was discovering
 *   fails with it too. A client starts the sign-in again and does not retry
 *   the same answer.
 * - `sign-in-refused`: the answer of the browser or of the provider says the
 *   sign-in did not happen: the user said no, the provider refused the code,
 *   or the answer was not the one the sign-in waits for. The message names
 *   the provider's error code only when it is a standard one. A client may
 *   start the sign-in again.
 * - `diff-read-failed`: the runner read the diffs of several files in one
 *   read and failed as a whole: a file changed while it was read, or the read
 *   ran out of its time. Reading fewer files at once may succeed. A runner
 *   that did not answer, or is offline, has no such reason.
 */
export const InvalidStateDetails = Schema.Struct({
  reason: Schema.Literals([
    "request-closed",
    "blocker-cycle",
    "source-unreadable",
    "rate-limited",
    "publish-timed-out",
    "no-change-review",
    "sign-in-unsupported",
    "sign-in-expired",
    "sign-in-refused",
    "diff-read-failed",
  ]),
});

export type InvalidStateDetails = Schema.Schema.Type<typeof InvalidStateDetails>;

/** The entity is in a state that does not allow the operation. */
export class InvalidState extends Schema.Error<InvalidState>("hercule/InvalidState")(
  {
    error: Schema.Struct({
      code: Schema.Literal("invalid_state"),
      message: Schema.String,
      details: Schema.optionalKey(InvalidStateDetails),
    }),
  },
  { description: "InvalidState", httpApiStatus: ERROR_STATUS.invalid_state },
) {}

/**
 * The controller is sealed: it has promoted its data to another machine. The
 * message names the new address.
 */
export class ControllerSealed extends Schema.Error<ControllerSealed>("hercule/ControllerSealed")(
  {
    error: Schema.Struct({
      code: Schema.Literal("controller_sealed"),
      message: Schema.String,
      details: Schema.Struct({
        newAddress: Schema.NonEmptyString,
      }),
    }),
  },
  { description: "ControllerSealed", httpApiStatus: ERROR_STATUS.controller_sealed },
) {}

/**
 * The controller is frozen for a live promotion: mutating operations are
 * refused until the switch or until the promotion token expires.
 */
export class PromotionInProgress extends Schema.Error<PromotionInProgress>(
  "hercule/PromotionInProgress",
)(
  {
    error: Schema.Struct({
      code: Schema.Literal("promotion_in_progress"),
      message: Schema.String,
    }),
  },
  { description: "PromotionInProgress", httpApiStatus: ERROR_STATUS.promotion_in_progress },
) {}

/** A declared cap - a size or a count - would be exceeded. */
export class CapExceeded extends Schema.Error<CapExceeded>("hercule/CapExceeded")(
  {
    error: Schema.Struct({
      code: Schema.Literal("cap_exceeded"),
      message: Schema.String,
      details: CapDetails,
    }),
  },
  { description: "CapExceeded", httpApiStatus: ERROR_STATUS.cap_exceeded },
) {}

/**
 * A write would discard most of a large document. The caller repeats it with
 * the shrink confirmed when the loss is intended.
 */
export class ShrinkRejected extends Schema.Error<ShrinkRejected>("hercule/ShrinkRejected")(
  {
    error: Schema.Struct({
      code: Schema.Literal("shrink_rejected"),
      message: Schema.String,
      details: ShrinkDetails,
    }),
  },
  { description: "ShrinkRejected", httpApiStatus: ERROR_STATUS.shrink_rejected },
) {}

/** Something went wrong that the caller cannot act on. */
export class Internal extends Schema.Error<Internal>("hercule/Internal")(
  {
    error: Schema.Struct({
      code: Schema.Literal("internal"),
      message: Schema.String,
    }),
  },
  { description: "Internal", httpApiStatus: ERROR_STATUS.internal },
) {}

/** Every error the API can return. */
export type ApiError =
  | Unauthenticated
  | Forbidden
  | Validation
  | NotFound
  | Conflict
  | InvalidState
  | ControllerSealed
  | PromotionInProgress
  | CapExceeded
  | ShrinkRejected
  | Internal;

const API_ERRORS = [
  Unauthenticated,
  Forbidden,
  Validation,
  NotFound,
  Conflict,
  InvalidState,
  ControllerSealed,
  PromotionInProgress,
  CapExceeded,
  ShrinkRejected,
  Internal,
];

/** Checks whether a value is one of the errors the API can return. */
export const isApiError = (error: unknown): error is ApiError =>
  API_ERRORS.some((constructor) => error instanceof constructor);

/** Creates the error for a missing credential, or for a credential that does not resolve. */
export const createUnauthenticatedError = (message: string): Unauthenticated =>
  new Unauthenticated({ error: { code: "unauthenticated", message } });

/** Creates the error for a caller who lacks the grant that the operation requires. */
export const createForbiddenError = (grant: Grant, message = `missing grant ${grant}`): Forbidden =>
  new Forbidden({ error: { code: "forbidden", message, details: { grant } } });

/** Creates the error for a request that fails validation, with one issue per problem. */
export const createValidationError = (
  issues: ReadonlyArray<Issue>,
  message = "the request is not valid",
): Validation => new Validation({ error: { code: "validation", message, details: { issues } } });

/** Creates the error for an entity that does not exist. */
export const createNotFoundError = (message: string): NotFound =>
  new NotFound({ error: { code: "not_found", message } });

/** Creates the error for a write that collides with something that already exists. */
export const createConflictError = (message: string, details?: ConflictDetails): Conflict =>
  new Conflict({
    error: { code: "conflict", message, ...(details === undefined ? {} : { details }) },
  });

/**
 * Creates the error for an entity whose state does not allow the operation.
 * `details` is set only for the reasons `InvalidStateDetails` lists.
 */
export const createInvalidStateError = (
  message: string,
  details?: InvalidStateDetails,
): InvalidState =>
  new InvalidState({
    error: { code: "invalid_state", message, ...(details === undefined ? {} : { details }) },
  });

/** Creates the error for a sealed controller, naming the new address. */
export const createControllerSealedError = (
  message: string,
  newAddress: string,
): ControllerSealed =>
  new ControllerSealed({ error: { code: "controller_sealed", message, details: { newAddress } } });

/** Creates the error for a mutating operation while a promotion transfer is in progress. */
export const createPromotionInProgressError = (message: string): PromotionInProgress =>
  new PromotionInProgress({ error: { code: "promotion_in_progress", message } });

/** Creates the error for a size or a count that is more than its cap. */
export const createCapExceededError = (details: CapDetails, message: string): CapExceeded =>
  new CapExceeded({ error: { code: "cap_exceeded", message, details } });

/** Creates the error for a write that would discard most of a large document. */
export const createShrinkRejectedError = (
  details: ShrinkDetails,
  message: string,
): ShrinkRejected => new ShrinkRejected({ error: { code: "shrink_rejected", message, details } });

/** Creates the error for a failure that the caller cannot fix. */
export const createInternalError = (message: string): Internal =>
  new Internal({ error: { code: "internal", message } });

/**
 * Formats an issue as one line: the path joined with dots, a colon, then the
 * message. An issue with an empty path formats as the message alone. The CLI
 * prints issues in this format, and the controller uses it when it reports a
 * field that a plugin registered wrongly, so issues look the same in both
 * places.
 */
export const formatIssue = (issue: Issue): string =>
  issue.path.length === 0 ? issue.message : `${issue.path.join(".")}: ${issue.message}`;

const formatStandardIssues = SchemaIssue.makeFormatterStandardSchemaV1();

/**
 * Flattens a Schema issue tree into a list of the contract's `Issue` entries,
 * one per problem, so a caller can fix every field in one retry. Path segments
 * are converted to strings, because JSON object keys are always strings.
 *
 * The function walks through pointers, encodings, composite issues and unions
 * whose members all failed, down to the leaf issues. Options:
 *
 * - `path`: the path of the decoded value. Every returned path starts with it.
 * - `describeIssue`: returns custom issues for one leaf, or for a union whose
 *   members all failed. Return `undefined` to keep the schema library's
 *   message for a leaf, or to walk into each member's issues for a union.
 *   Return an empty list to drop the issue.
 *
 * The workflow validators build their issues with this function, so they all
 * report decode failures the same way.
 */
export const listSchemaIssues = (
  issue: SchemaIssue.Issue,
  options: {
    readonly path?: ReadonlyArray<string>;
    readonly describeIssue?: (
      issue: SchemaIssue.Issue,
      path: ReadonlyArray<string>,
    ) => ReadonlyArray<Issue> | undefined;
  } = {},
): ReadonlyArray<Issue> => {
  const walk = (node: SchemaIssue.Issue, path: ReadonlyArray<string>): ReadonlyArray<Issue> => {
    if (node._tag === "Pointer") return walk(node.issue, [...path, ...node.path.map(String)]);
    if (node._tag === "Encoding") return walk(node.issue, path);
    if (node._tag === "Composite") return node.issues.flatMap((child) => walk(child, path));
    if (node._tag === "AnyOf" && node.issues.length > 0) {
      return (
        options.describeIssue?.(node, path) ?? node.issues.flatMap((child) => walk(child, path))
      );
    }
    return (
      options.describeIssue?.(node, path) ??
      formatStandardIssues(node).issues.map((formatted) => ({
        path: [...path, ...(formatted.path ?? []).map(String)],
        message: formatted.message,
      }))
    );
  };
  return walk(issue, options.path ?? []);
};

/**
 * Lists the issues of a Schema decode failure, one entry per problem, with the
 * schema library's messages.
 *
 * The wire contract does not depend on a schema library, and this function is
 * where the two connect. The transport uses it for a request, and a service
 * uses it for an in-process call, so the same invalid input produces the same
 * issues either way.
 */
export const listDecodeIssues = (error: Schema.SchemaError): ReadonlyArray<Issue> =>
  describeSecretInputIssues(listSchemaIssues(error.issue));

/**
 * The input fields that hold secrets the caller pasted, with the one message
 * that describes any problem with them. The schema library names the key of a
 * bad entry in the path and quotes the value in its message, and either may be
 * the secret itself (a token pasted where a name belongs), so a problem with
 * one of these fields is reported as one issue at the field, whatever the
 * problem is.
 */
const SECRET_INPUT_FIELDS: ReadonlyMap<string, string> = new Map([
  [
    "clientValues",
    "clientValues is not valid: give an object with one short text value for each field the " +
      "type declares. The values are not quoted here, because they may be secrets",
  ],
]);

/** Replaces every issue under a secret input field with the field's one fixed issue. */
const describeSecretInputIssues = (issues: ReadonlyArray<Issue>): ReadonlyArray<Issue> => {
  const described: Array<Issue> = [];
  const reported = new Set<string>();
  for (const issue of issues) {
    const field = issue.path[0];
    const message = field === undefined ? undefined : SECRET_INPUT_FIELDS.get(field);
    if (field === undefined || message === undefined) {
      described.push(issue);
    } else if (!reported.has(field)) {
      reported.add(field);
      described.push({ path: [field], message });
    }
  }
  return described;
};

/** Creates the validation error for a Schema decode failure, with one issue per problem. */
export const createDecodeValidationError = (error: Schema.SchemaError): Validation =>
  createValidationError(listDecodeIssues(error));
