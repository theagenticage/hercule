/**
 * Notifications: the core's one record of something the user should know, or
 * decide.
 *
 * A notification with actions is a decision; one without is informational.
 * There is one status axis. A decision is created `open` and stays open until
 * it is resolved. An informational notification is created `resolved`, with no
 * resolution, because there is nothing to answer. Nothing but the resolution
 * ever changes: new facts are a new notification. There is no read state
 * either; a screen marks what is new with the user's "since you last checked"
 * marker (`lastChecked.notifications`).
 *
 * The core stamps the producer from the credential, never from the payload: a
 * session produces as itself and a workflow step as its run and step. The core
 * produces its own `core.*` kinds, which nobody else may use.
 *
 * Spec 10 §7 owns the record, its lifecycle and the router.
 */
import { DescribeLinePart, PluginId } from "@hercule/plugin-host";
import { Fact } from "@hercule/protocol";
import { Schema } from "effect";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import {
  CapExceeded,
  Conflict,
  Forbidden,
  Internal,
  InvalidState,
  NotFound,
  Unauthenticated,
  Validation,
} from "../errors";
import { Actor, Id, Timestamp } from "../ids";
import { page, pageParams } from "../pagination";
import { Authenticated } from "../security";
import { atMost, bounded } from "../strings";
import { EventId } from "./event-record";

/** The longest kind. A kind is a dotted name, not a sentence. */
export const MAX_NOTIFICATION_KIND_LENGTH = 128;

/** The longest title. A title is a line, not a paragraph. */
export const MAX_NOTIFICATION_TITLE_LENGTH = 512;

/** The longest body. It is markdown a producer writes. */
export const MAX_NOTIFICATION_BODY_LENGTH = 64 * 1024;

/**
 * The most subjects one notification lists. A triage offer groups a handful
 * of events; far more than that is a list the user cannot read at a glance.
 */
export const MAX_NOTIFICATION_SUBJECTS = 64;

/** The most answers one decision offers. More is a form, not a question. */
export const MAX_NOTIFICATION_ACTIONS = 16;

/** The longest answer id. */
export const MAX_ACTION_ID_LENGTH = 64;

/**
 * The longest answer label. A label is a button's text. The limit leaves room
 * for the label the core writes on a signal's Hand to action: "Hand to " and
 * a workflow name of up to 128 characters.
 */
export const MAX_ACTION_LABEL_LENGTH = 160;

/** The longest answer description. It is fine print under one answer. */
export const MAX_ACTION_DESCRIPTION_LENGTH = 4 * 1024;

/**
 * The most bytes a bound operation's input may take once written as JSON. The
 * input is stored as given and executed when the user answers, so it holds
 * ids and a few words, never a document.
 */
export const MAX_BOUND_INPUT_BYTES = 16 * 1024;

/**
 * The most levels of arrays and objects a bound operation's input may nest:
 * `"x"` nests 0 levels, `{ "ids": ["x"] }` nests 2. The input is stored in a
 * JSON column, and SQLite's JSON functions refuse JSON nested deeper than a
 * limit that depends on the SQLite build: 1000 levels in current SQLite, and
 * about 800 in the build Bun uses on macOS. Without this bound, an input a few
 * kilobytes long could pass the size check and then fail to be stored. 32
 * levels is far below either limit and far above anything an operation's
 * input needs.
 */
export const MAX_BOUND_INPUT_DEPTH = 32;

/**
 * Returns how many bytes `value` takes once written as JSON in UTF-8. A value
 * that JSON cannot write, such as `undefined`, takes none.
 */
export const countJsonBytes = (value: unknown): number =>
  new TextEncoder().encode(JSON.stringify(value) ?? "").byteLength;

/** The longest name of the input field a typed answer fills in. */
export const MAX_ACTION_FIELD_NAME_LENGTH = 64;

/** The longest placeholder of a typed answer's text box. It is one line. */
export const MAX_ACTION_FIELD_PLACEHOLDER_LENGTH = 256;

/** The longest withdrawal reason. It is one line under the notification. */
export const MAX_WITHDRAW_REASON_LENGTH = 256;

/**
 * A notification's kind: dotted, lowercase, namespaced by its producer:
 * `core.run-failed`, `triage.proposal`, `plugin.gmail.token-expiring`.
 */
export const NotificationKind = Schema.String.check(
  Schema.isMaxLength(MAX_NOTIFICATION_KIND_LENGTH),
  Schema.isPattern(/^[a-z0-9]+(-[a-z0-9]+)*(\.[a-z0-9]+(-[a-z0-9]+)*)+$/, {
    description: "dotted lowercase words, such as triage.proposal",
  }),
);

export type NotificationKind = Schema.Schema.Type<typeof NotificationKind>;

/** The prefix of the kinds only the core produces. */
export const CORE_KIND_PREFIX = "core.";

/**
 * The kinds the core produces about itself. Clients that treat one of them
 * specially, such as marking a failed run, name it from here. `core.approval`
 * is the decision raised while a session waits for approval to run a command,
 * change or read files, or use a tool. `core.permission-request` is the
 * decision raised when a session asks for a grant its profile lacks.
 * `core.signal-build-failed` is raised once for a plugin's signal kind whose
 * `build` failed, and stays open until a later `build` of the kind succeeds.
 * `core.breaker-tripped` is the decision raised when a start trigger spends
 * its spawn bound and pauses, and `core.workflow-invalid` is raised when a
 * stored workflow stops validating. `core.account-expiring` and
 * `core.account-failed` are informational: a Provider Account's credential
 * is about to expire, or the provider refused it. `core.shipped-workflow-failed`
 * is raised when a workflow that ships with Hercule fails validation at boot
 * and so is not installed. It names the workflow by its shipped key, and the
 * next boot that installs it withdraws it. `core.mcp-server-failed` is
 * informational: an MCP Server became unreachable or went to `error`, once
 * per episode. Spec 10 §7.2 owns the list.
 */
export const CORE_NOTIFICATION_KINDS = [
  "core.approval",
  "core.permission-request",
  "core.run-failed",
  "core.plugin-error",
  "core.connection-error",
  "core.runner-unreachable",
  "core.subscription-condition-error",
  "core.trigger-error",
  "core.signal-build-failed",
  "core.breaker-tripped",
  "core.workflow-invalid",
  "core.account-expiring",
  "core.account-failed",
  "core.shipped-workflow-failed",
  "core.mcp-server-failed",
] as const;

export type CoreNotificationKind = (typeof CORE_NOTIFICATION_KINDS)[number];

/** Open: still wants an answer from the user. Resolved: nothing left to answer. */
export const NotificationStatus = Schema.Literals(["open", "resolved"]);

export type NotificationStatus = Schema.Schema.Type<typeof NotificationStatus>;

/**
 * Who produced a notification. The core stamps it from the caller's
 * credential. `plugin` is part of the record's shape, but nothing produces it
 * until plugins can create notifications.
 */
export const NotificationProducer = Schema.Union([
  Schema.Struct({ type: Schema.Literal("core") }),
  Schema.Struct({ type: Schema.Literal("run"), runId: Id, stepId: Schema.String }),
  Schema.Struct({ type: Schema.Literal("plugin"), pluginId: PluginId }),
  Schema.Struct({ type: Schema.Literal("session"), sessionId: Id }),
]);

export type NotificationProducer = Schema.Schema.Type<typeof NotificationProducer>;

/**
 * The key a user mutes a producer by: `workflow:<id>`, `plugin:<id>` or
 * `assistant:<id>`. The user's `notifications.muted` setting lists them, and
 * each notification carries the one its producer resolves to.
 */
export const MuteKey = Schema.NonEmptyString.check(
  Schema.isPattern(/^(workflow|plugin|assistant):.+$/, {
    description: "`workflow:<id>`, `plugin:<id>` or `assistant:<id>`",
  }),
);

export type MuteKey = Schema.Schema.Type<typeof MuteKey>;

/** Returns the schema of a subject that names one thing by its id. */
const buildIdSubject = <const Kind extends string, Value extends Schema.Top>(
  kind: Kind,
  id: Value,
) => Schema.Struct({ kind: Schema.Literal(kind), id });

/**
 * One thing a notification is about. A trigger has no id of its own, so it is
 * named by its workflow and its id in that workflow's source. A request is
 * the approval a session waits on, named by its session and its own id, so
 * the core can resolve the decision about one request without touching other
 * decisions about the same session. A Permission Request has its own kind,
 * so its id is never read as an approval's. A signal kind is named by its
 * qualified name, such as `github/review-requested`. A Provider Account is
 * named by its id, for the notifications about its credential. An MCP Server
 * is named by its id. A workflow
 * that ships with Hercule is named by its stable shipped key, such as
 * `card-landed`, because it may have no workflow row to name.
 */
export const NotificationSubject = Schema.Union([
  buildIdSubject("task", Id),
  buildIdSubject("run", Id),
  buildIdSubject("session", Id),
  buildIdSubject("workflow", Id),
  buildIdSubject("connection", Id),
  buildIdSubject("runner", Id),
  buildIdSubject("subscription", Id),
  buildIdSubject("plugin", PluginId),
  buildIdSubject("event", EventId),
  buildIdSubject("permissionRequest", Id),
  buildIdSubject("providerAccount", Id),
  buildIdSubject("mcpServer", Id),
  buildIdSubject("signalKind", Schema.String),
  buildIdSubject("shippedWorkflow", Schema.String),
  Schema.Struct({ kind: Schema.Literal("trigger"), workflowId: Id, triggerId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("request"), sessionId: Id, requestId: Fact }),
]);

export type NotificationSubject = Schema.Schema.Type<typeof NotificationSubject>;

/**
 * Checks whether a JSON value nests arrays and objects more than `levels`
 * deep. It stops descending once it is past `levels`, so the check costs no
 * more for a very deep value than for one just past the limit.
 */
const isNestedDeeperThan = (value: unknown, levels: number): boolean => {
  if (typeof value !== "object" || value === null) return false;
  if (levels === 0) return true;
  return Object.values(value).some((child) => isNestedDeeperThan(child, levels - 1));
};

/**
 * The operation an answer runs when the user takes it: a contract operation
 * id or a plugin action's qualified id, the Connection it acts through, and
 * its whole input as one object.
 *
 * This schema only bounds the input's size and nesting. It does not check
 * that `op` names an operation, because that needs the operation table, and
 * a schema in the API's declaration reaches the web app's first paint with
 * the table in tow (about 3 kB gzipped). The core checks the rest when the
 * Notification or the Signal is written, and again before the operation
 * runs: that `op` is an operation or a plugin action (`permission.request`
 * checks this on its own), that the operation lists the place in its `usableIn`, that
 * the input fits the operation's schema (`decodeAnswerOperation` for a
 * contract operation), and that a named Connection fits the action. A stored
 * answer is read with this looser schema, so it stays readable after an
 * operation's `usableIn` or input schema changes.
 */
export const BoundOperation = Schema.Struct({
  op: Schema.String,
  /**
   * The Connection a plugin action acts through. Present exactly when the
   * action declares a Connection type; it stays out of `input`.
   */
  connectionId: Schema.optionalKey(Id),
  input: Schema.Unknown.check(
    Schema.makeFilter((input) =>
      isNestedDeeperThan(input, MAX_BOUND_INPUT_DEPTH)
        ? `The input nests arrays and objects more than ${MAX_BOUND_INPUT_DEPTH} levels deep, which cannot be stored. Send a flatter input, or leave out the operation.`
        : undefined,
    ),
    Schema.makeFilter((input) =>
      countJsonBytes(input) <= MAX_BOUND_INPUT_BYTES
        ? undefined
        : `The input is larger than ${MAX_BOUND_INPUT_BYTES} bytes of JSON. Bind ids, not documents.`,
    ),
  ),
});

export type BoundOperation = Schema.Schema.Type<typeof BoundOperation>;

/** One answer to a decision. */
export const BoundAction = Schema.Struct({
  id: Schema.String.check(
    Schema.isMaxLength(MAX_ACTION_ID_LENGTH),
    Schema.isPattern(/^[a-z0-9]+(-[a-z0-9]+)*$/, {
      description: "lowercase letters and digits, single dashes between them",
    }),
  ),
  /** The answer's text: "Start Bugfix", "Allow". */
  label: bounded(1, MAX_ACTION_LABEL_LENGTH),
  /** What choosing this answer means, in the producer's markdown. */
  description: Schema.optionalKey(bounded(1, MAX_ACTION_DESCRIPTION_LENGTH)),
  /** `null` resolves the decision and runs nothing: "Dismiss", "Neither". */
  operation: Schema.NullOr(BoundOperation),
  /** The quiet primary answer. At most one per notification or signal. */
  primary: Schema.optionalKey(Schema.Boolean),
  /**
   * Makes the answer a typed reply, on a Signal only. `name` is one top-level
   * text field of the operation's input, such as `body`, left empty until the
   * click; the text the user types fills it in. `placeholder` is the grey
   * text of the empty text box.
   */
  field: Schema.optionalKey(
    Schema.Struct({
      name: bounded(1, MAX_ACTION_FIELD_NAME_LENGTH),
      placeholder: bounded(1, MAX_ACTION_FIELD_PLACEHOLDER_LENGTH).check(
        Schema.isPattern(/^[^\r\n]*$/, { description: "one line" }),
      ),
    }),
  ),
});

export type BoundAction = Schema.Schema.Type<typeof BoundAction>;

/**
 * What taking an answer does, written by the core from the frozen operation
 * with the current names: "Start a run of Bugfix". The producer can neither
 * write nor hide it, so a label cannot mislead the user about the click. For
 * the same reason no value the operation sends is shortened. An answer that
 * runs nothing reads `NO_OPERATION_DESCRIBE_LINE`.
 */
export const DescribeLine = Schema.Array(DescribeLinePart);

export type DescribeLine = Schema.Schema.Type<typeof DescribeLine>;

/**
 * The describe line of an answer that runs nothing, such as a Dismiss or a
 * "Neither". Notifications and Signals share it, so both read the same.
 */
export const NO_OPERATION_DESCRIBE_LINE: DescribeLine = [{ kind: "text", text: "Does nothing" }];

/**
 * One answer of a stored decision. The core adds the describe line to the
 * answers of an open decision when it returns one to the user, the only
 * caller who can take an answer. A resolved decision's answers can no longer
 * be taken, so they carry none.
 */
export const NotificationAction = Schema.Struct({
  ...BoundAction.fields,
  describeLine: Schema.optionalKey(DescribeLine),
});

export type NotificationAction = Schema.Schema.Type<typeof NotificationAction>;

/**
 * Where a notification was resolved: `web` (the web app), `api` (a client
 * with an API key, such as the CLI), `core`, `connection:<id>` (a channel
 * click), `session:<id>` or `plugin:<id>`.
 */
export const ResolutionOrigin = Schema.String.check(
  Schema.isPattern(
    /^(web|api|core|(connection|session):[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|plugin:[a-z0-9][a-z0-9-]*)$/,
    {
      description: "web, api, core, connection:<id>, session:<id> or plugin:<id>",
    },
  ),
);

export type ResolutionOrigin = Schema.Schema.Type<typeof ResolutionOrigin>;

/**
 * How a decision was resolved:
 *
 * - `decided`: an answer was taken, here or wherever the question was answered.
 * - `handled`: an assistant covered it in a conversation.
 * - `withdrawn`: the question stopped existing. `reason` says why.
 */
export const Resolution = Schema.Struct({
  kind: Schema.Literals(["decided", "handled", "withdrawn"]),
  /** Set when `decided`: the answer taken. */
  actionId: Schema.optionalKey(Schema.String),
  /** Who resolved it. */
  actor: Actor,
  origin: ResolutionOrigin,
  /** Set when `handled`: the conversation whose assistant covered it. */
  conversationId: Schema.optionalKey(Id),
  /** Set when `withdrawn`: one line. */
  reason: Schema.optionalKey(Schema.String),
  at: Timestamp,
});

export type Resolution = Schema.Schema.Type<typeof Resolution>;

export const Notification = Schema.Struct({
  id: Id,
  kind: NotificationKind,
  title: bounded(1, MAX_NOTIFICATION_TITLE_LENGTH),
  /** Markdown. It frames the question on a decision. */
  body: Schema.optionalKey(bounded(1, MAX_NOTIFICATION_BODY_LENGTH)),
  producer: NotificationProducer,
  /** The key that mutes this notification's producer. Absent for the core, which cannot be muted. */
  muteKey: Schema.optionalKey(MuteKey),
  subject: Schema.Array(NotificationSubject),
  /** Set when the core derived the notification from exactly one event, such as `run.failed`. */
  eventId: Schema.optionalKey(EventId),
  /** Empty for an informational notification; the answers of a decision. */
  actions: Schema.Array(NotificationAction),
  status: NotificationStatus,
  /** Set once a decision is resolved. An informational notification never has one. */
  resolution: Schema.optionalKey(Resolution),
  createdAt: Timestamp,
  /**
   * On a `core.signal-build-failed` notification only: how many signals of
   * its kind were written from their event because `build` failed, from the
   * notification's event on. It is counted when the notification is read,
   * so the stored notification never changes.
   */
  failedBuildCount: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});

export type Notification = Schema.Schema.Type<typeof Notification>;

/**
 * Refuses a list of answers that repeats an id or marks more than one answer
 * primary. An answer is taken by its id, and the design shows one primary
 * answer at most.
 */
export const refuseAmbiguousActions = Schema.makeFilter((actions: ReadonlyArray<BoundAction>) => {
  const ids = actions.map((action) => action.id);
  const repeated = ids.find((id, index) => ids.indexOf(id) !== index);
  if (repeated !== undefined) {
    return `Two answers have the id ${JSON.stringify(repeated)}. Give each answer its own id.`;
  }
  return actions.filter((action) => action.primary === true).length > 1
    ? "More than one answer is marked primary. Mark at most one."
    : undefined;
});

/**
 * The payload of `notification.create`. The service decodes it too, so the
 * built-in action sends the same shape as a request. The producer is stamped
 * from the credential and is not part of the payload.
 */
export const NotificationCreateInput = Schema.Struct({
  kind: NotificationKind.check(
    Schema.makeFilter((kind) =>
      kind.startsWith(CORE_KIND_PREFIX)
        ? "Only the core produces core.* notifications. Use a kind in your own namespace, such as triage.fyi."
        : undefined,
    ),
  ),
  title: bounded(1, MAX_NOTIFICATION_TITLE_LENGTH),
  body: Schema.optionalKey(bounded(1, MAX_NOTIFICATION_BODY_LENGTH)),
  /** Answers make the notification a decision. Without them it is informational. */
  actions: Schema.optionalKey(
    atMost(BoundAction, MAX_NOTIFICATION_ACTIONS).check(
      refuseAmbiguousActions,
      // A decision answered in free text is answered by opening the session
      // and typing there; a typed answer exists on Signals only.
      Schema.makeFilter((actions: ReadonlyArray<BoundAction>) =>
        actions.flatMap((action, index) =>
          action.field === undefined
            ? []
            : [
                {
                  path: [index, "field"],
                  issue:
                    "A notification's answer cannot take typed text. Leave out field, and let the user answer in the session instead.",
                },
              ],
        ),
      ),
    ),
  ),
  subject: Schema.optionalKey(atMost(NotificationSubject, MAX_NOTIFICATION_SUBJECTS)),
});

export type NotificationCreateInput = Schema.Schema.Type<typeof NotificationCreateInput>;

/** What `notification.create` returns. */
export const NotificationCreateResult = Schema.Struct({ notificationId: Id });

export type NotificationCreateResult = Schema.Schema.Type<typeof NotificationCreateResult>;

/** The payload of `notification.withdraw`. */
export const NotificationWithdrawInput = Schema.Struct({
  /** One line the user reads under the notification: "answered in the session". */
  reason: bounded(1, MAX_WITHDRAW_REASON_LENGTH).check(
    Schema.isPattern(/^[^\r\n]*$/, { description: "one line" }),
  ),
});

export type NotificationWithdrawInput = Schema.Schema.Type<typeof NotificationWithdrawInput>;

/** The payload of `notification.act`: the answer the user takes. */
export const NotificationActInput = Schema.Struct({
  actionId: Schema.String.check(Schema.isMaxLength(MAX_ACTION_ID_LENGTH)),
});

export type NotificationActInput = Schema.Schema.Type<typeof NotificationActInput>;

/**
 * The filters of `notification.query`. A notification must match every field
 * given. `since` keeps notifications created at or after that instant.
 */
export const NotificationFilter = Schema.Struct({
  kind: Schema.optionalKey(NotificationKind),
  status: Schema.optionalKey(NotificationStatus),
  since: Schema.optionalKey(Timestamp),
});

export type NotificationFilter = Schema.Schema.Type<typeof NotificationFilter>;

/**
 * The most notifications `notification.count` counts. A count of this many
 * means this many or more: the sidebar shows "99+" above 99, so it needs to
 * tell 99 from more and nothing past that, and the read stays bounded however
 * many notifications match.
 */
export const NOTIFICATION_COUNT_CAP = 100;

/**
 * The filter of `notification.count`. `since` counts the notifications created
 * at or after that instant, as `notification.query`'s `since` keeps them;
 * without it, every notification counts.
 */
export const NotificationCountInput = Schema.Struct({
  since: Schema.optionalKey(Timestamp),
});

export type NotificationCountInput = Schema.Schema.Type<typeof NotificationCountInput>;

/** What `notification.count` returns: how many match, at most `NOTIFICATION_COUNT_CAP`. */
export const NotificationCount = Schema.Struct({
  count: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: NOTIFICATION_COUNT_CAP })),
});

export type NotificationCount = Schema.Schema.Type<typeof NotificationCount>;

/** What a notification listing may be sorted by. The default is newest first. */
export const NOTIFICATION_SORT_FIELDS = ["createdAt"] as const;

export const notification = HttpApiGroup.make("notification")
  .add(
    HttpApiEndpoint.get("query", "/notifications", {
      query: Schema.Struct({
        ...NotificationFilter.fields,
        ...pageParams(NOTIFICATION_SORT_FIELDS).fields,
      }),
      success: page(Notification),
      error: [Unauthenticated, Forbidden, Validation, Internal],
    }),
    HttpApiEndpoint.get("count", "/notifications/count", {
      query: NotificationCountInput,
      success: NotificationCount,
      error: [Unauthenticated, Forbidden, Validation, Internal],
    }),
    HttpApiEndpoint.get("read", "/notifications/:id", {
      params: { id: Id },
      success: Notification,
      error: [Unauthenticated, Forbidden, Validation, NotFound, Internal],
    }),
    HttpApiEndpoint.post("create", "/notifications", {
      payload: NotificationCreateInput,
      success: NotificationCreateResult,
      error: [Unauthenticated, Forbidden, Validation, Internal],
    }),
    HttpApiEndpoint.post("withdraw", "/notifications/:id/withdraw", {
      params: { id: Id },
      payload: NotificationWithdrawInput,
      success: Notification,
      error: [Unauthenticated, Forbidden, Validation, NotFound, InvalidState, Internal],
    }),
    // The errors include every error of the operations an answer may run,
    // because a failed operation's own error is returned unchanged.
    HttpApiEndpoint.post("act", "/notifications/:id/act", {
      params: { id: Id },
      payload: NotificationActInput,
      success: Notification,
      error: [
        Unauthenticated,
        Forbidden,
        Validation,
        NotFound,
        InvalidState,
        CapExceeded,
        Conflict,
        Internal,
      ],
    }),
  )
  .middleware(Authenticated);
