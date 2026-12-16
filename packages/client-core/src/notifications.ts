/**
 * How the notification center shows a notification: who produced it, which
 * mark it gets, what each answer of a decision does, how a resolved decision
 * was resolved, how often a signal's build has failed, and whether its
 * producer is muted. Spec 10 §7 owns the record; spec 14 §Notification
 * center owns the screen.
 */
import {
  toIdTail,
  type CoreNotificationKind,
  type DescribeLine,
  type MuteKey,
  type Notification,
  type NotificationAction,
  type NotificationProducer,
  type NotificationSubject,
  type Resolution,
  type ResolutionOrigin,
} from "@hercule/contract";
import { MAX_SHOWN_COUNT } from "./read-limits";
import { formatMessageTime } from "./threads/message-time";

/**
 * Returns the label that says who produced a notification. The core is shown
 * as the product, and a plugin by its id, which is also its name.
 */
export const describeProducer = (producer: NotificationProducer): string => {
  switch (producer.type) {
    case "core":
      return "Hercule";
    case "run":
      return "Workflow run";
    case "session":
      return "Session";
    case "plugin":
      return producer.pluginId;
  }
};

/**
 * The mark a notification's row shows:
 *
 * - `decision`: a decision still waiting on the user.
 * - `failed`: the core's report that a run failed.
 * - `done`: a decision that was answered or handled.
 * - `withdrawn`: a decision that stopped existing before anyone answered it.
 * - `none`: any other informational notification.
 */
export type NotificationMark = "decision" | "failed" | "done" | "withdrawn" | "none";

/** The kind of the notification the core creates when a run fails. */
const RUN_FAILED_KIND: CoreNotificationKind = "core.run-failed";

/** Returns the mark for a notification's row. */
export const chooseNotificationMark = (notification: Notification): NotificationMark => {
  if (notification.status === "open") return "decision";
  if (notification.kind === RUN_FAILED_KIND) return "failed";
  if (notification.resolution === undefined) return "none";
  return notification.resolution.kind === "withdrawn" ? "withdrawn" : "done";
};

/**
 * Returns where a decision was answered, as the words after "decided": "in the
 * web app", "through the API" for a client with an API key such as the CLI,
 * "in a chat channel", "in session 7c82ebeb", "in the gmail plugin", or "by
 * Hercule" for the core. A chat channel is not named, because the resolution
 * holds only the Connection's id.
 */
const describeOrigin = (origin: ResolutionOrigin): string => {
  if (origin === "web") return "in the web app";
  if (origin === "api") return "through the API";
  if (origin.startsWith("connection:")) return "in a chat channel";
  if (origin.startsWith("session:"))
    return `in session ${toIdTail(origin.slice("session:".length))}`;
  if (origin.startsWith("plugin:")) return `in the ${origin.slice("plugin:".length)} plugin`;
  return "by Hercule";
};

/**
 * Returns the line a resolved decision shows under its title: "decided in the
 * web app", "handled by an assistant", or "withdrawn: token refreshed". The
 * record does not name the assistant or its channel, so a handled decision
 * says only that an assistant covered it.
 */
export const describeResolution = (resolution: Resolution): string => {
  switch (resolution.kind) {
    case "decided":
      return `decided ${describeOrigin(resolution.origin)}`;
    case "handled":
      return "handled by an assistant";
    case "withdrawn":
      return resolution.reason === undefined ? "withdrawn" : `withdrawn: ${resolution.reason}`;
  }
};

/**
 * Returns the line a `core.signal-build-failed` notification shows under its
 * title: how many signals of its kind failed to build since the notification
 * was created, such as "failed 14 times since 09:12", or "failed once since
 * 4 Sep 09:12" when it was created on another day. The time is in
 * `timezone`, and `now` decides which day is today. Returns `undefined` for a
 * notification with no count, which is every other kind, and leaves out
 * "since" when the time cannot be formatted.
 */
export const describeFailedBuildCount = (
  notification: Notification,
  timezone: string,
  now: Date,
): string | undefined => {
  const count = notification.failedBuildCount;
  if (count === undefined) return undefined;
  const times = count === 1 ? "once" : `${String(count)} times`;
  const since = formatMessageTime(new Date(notification.createdAt), timezone, now);
  return since === undefined ? `failed ${times}` : `failed ${times} since ${since}`;
};

/**
 * One answer of a decision as the answer ledger shows it: the label, what
 * taking the answer does, and the producer's description of it. Spec 14
 * §Answers as a ledger owns the layout.
 */
export interface BoundActionRow {
  /** The answer's id, which `notification.act` takes. */
  readonly id: string;
  readonly label: string;
  /** Whether this is the decision's primary answer, which the ledger sets apart. */
  readonly primary: boolean;
  /**
   * What taking the answer does, as the core wrote it, with the names of the
   * entities it acts on and the values it carries marked. Empty when the core
   * sent none, which it does only for a resolved decision.
   */
  readonly describeLine: DescribeLine;
  /** Whether the answer runs nothing. Its describe line then reads "Does nothing". */
  readonly runsNothing: boolean;
  /** The producer's description of the answer, when it wrote one. */
  readonly description: string | undefined;
}

/** Builds the ledger rows of a decision's answers, in the order the producer gave them. */
export const buildBoundActionRows = (
  actions: ReadonlyArray<NotificationAction>,
): ReadonlyArray<BoundActionRow> =>
  actions.map((action) => ({
    id: action.id,
    label: action.label,
    primary: action.primary === true,
    describeLine: action.describeLine ?? [],
    runsNothing: action.operation === null,
    description: action.description,
  }));

/**
 * Formats a describe line as plain text, such as "Start a run of «Bugfix»",
 * for places that cannot style parts, such as a terminal. Each marked part is
 * wrapped in guillemets. A marked part is a name or value someone else wrote,
 * often an agent, so without the marks a value such as "ok to session Chat"
 * could pass for the core's own words. The text parts already carry the
 * spaces between parts.
 */
export const formatDescribeLine = (line: DescribeLine): string =>
  line.map((part) => (part.kind === "marked" ? `«${part.text}»` : part.text)).join("");

/** The kind of producer a mute key names. */
export type MuteKind = "workflow" | "plugin" | "assistant";

/**
 * Parses the kind of producer out of a mute key: the part before the first
 * colon. The contract only accepts keys that start with one of the three
 * kinds, so the part before the colon is always one of them.
 */
export const parseMuteKind = (key: MuteKey): MuteKind => key.slice(0, key.indexOf(":")) as MuteKind;

/** Checks whether a notification's producer is in the user's mute list. */
export const isNotificationMuted = (
  notification: Notification,
  muted: ReadonlyArray<MuteKey>,
): boolean => notification.muteKey !== undefined && muted.includes(notification.muteKey);

/**
 * Returns the mute list with `key` removed when it is in the list, or added at
 * the end when it is not. The settings store takes the whole list, so a toggle
 * writes the list this returns.
 */
export const toggleMuteKey = (muted: ReadonlyArray<MuteKey>, key: MuteKey): MuteKey[] =>
  muted.includes(key) ? muted.filter((kept) => kept !== key) : [...muted, key];

/**
 * Formats the sidebar's count of new notifications: `undefined` for none, so
 * no count shows, "99+" above 99, and the number otherwise.
 */
export const formatUnseenCount = (count: number): string | undefined => {
  if (count === 0) return undefined;
  return count > MAX_SHOWN_COUNT ? `${MAX_SHOWN_COUNT}+` : String(count);
};

/**
 * Where a notification leads: the screen of the thing it is about, where the
 * user sees it whole or acts on it.
 */
export type NotificationDestination =
  | { readonly kind: "thread"; readonly sessionId: string }
  | { readonly kind: "run"; readonly runId: string }
  | { readonly kind: "task"; readonly taskId: string }
  | { readonly kind: "workflow"; readonly workflowId: string }
  | { readonly kind: "machine"; readonly runnerId: string }
  | { readonly kind: "mcpServer"; readonly mcpServerId: string }
  | { readonly kind: "providerAccounts" }
  | { readonly kind: "connections" };

/**
 * Returns the destination a subject names, or `undefined` for a subject with
 * no screen of its own, such as an event or a signal kind.
 */
const findSubjectDestination = (
  subject: NotificationSubject,
): NotificationDestination | undefined => {
  switch (subject.kind) {
    case "session":
      return { kind: "thread", sessionId: subject.id };
    case "request":
      return { kind: "thread", sessionId: subject.sessionId };
    case "run":
      return { kind: "run", runId: subject.id };
    case "task":
      return { kind: "task", taskId: subject.id };
    case "workflow":
      return { kind: "workflow", workflowId: subject.id };
    case "trigger":
      return { kind: "workflow", workflowId: subject.workflowId };
    case "runner":
      return { kind: "machine", runnerId: subject.id };
    case "mcpServer":
      return { kind: "mcpServer", mcpServerId: subject.id };
    case "providerAccount":
      return { kind: "providerAccounts" };
    case "connection":
      return { kind: "connections" };
    default:
      return undefined;
  }
};

/**
 * Which destination wins when a notification names several things: the most
 * specific first, so a failed run leads to the run, not to its workflow.
 */
const DESTINATION_ORDER: ReadonlyArray<NotificationDestination["kind"]> = [
  "thread",
  "run",
  "task",
  "workflow",
  "machine",
  "mcpServer",
  "providerAccounts",
  "connections",
];

/**
 * Returns where a notification leads: the most specific of its subjects that
 * has a screen, else the run or the session that produced it, else
 * `undefined`, for a notification about nothing an app can open.
 */
export const chooseNotificationDestination = (
  notification: Notification,
): NotificationDestination | undefined => {
  const found = notification.subject.flatMap((subject) => findSubjectDestination(subject) ?? []);
  const best = DESTINATION_ORDER.flatMap((kind) => found.filter((each) => each.kind === kind))[0];
  if (best !== undefined) return best;
  switch (notification.producer.type) {
    case "run":
      return { kind: "run", runId: notification.producer.runId };
    case "session":
      return { kind: "thread", sessionId: notification.producer.sessionId };
    default:
      return undefined;
  }
};

/**
 * The kinds whose question the thread asks too: the thread's dock answers an
 * approval and a Permission Request, so a list of notifications leads there
 * instead of offering a second set of answers.
 */
const ANSWERED_IN_THREAD_KINDS: ReadonlyArray<string> = [
  "core.approval",
  "core.permission-request",
] satisfies ReadonlyArray<CoreNotificationKind>;

/** Checks whether a notification's question is answered in its thread, not in the list. */
export const isAnsweredInThread = (notification: Notification): boolean =>
  ANSWERED_IN_THREAD_KINDS.includes(notification.kind);
