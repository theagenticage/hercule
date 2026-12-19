/**
 * Settings.
 *
 * There are two scopes, each with a closed set of keys:
 *
 * - `controller` holds the controller's operational settings, seeded at first
 *   run;
 * - `user` holds the user settings store, which is keyed by user id, so adding
 *   multiple users later means a `WHERE` clause rather than a table rebuild.
 *
 * A key that is not set is absent rather than filled with its default, so the
 * default is defined in exactly one place.
 *
 * `SETTING_VALUES` is the only declaration of what each key holds: the two
 * structs here are derived from it, and the controller's settings store uses
 * the same map to encode a value into its JSON column. So a key cannot differ
 * between the wire and the database row.
 *
 * The schema itself rejects unknown keys; `closedStruct` explains why.
 */
import { PluginId, QualifiedContributionId } from "@hercule/plugin-host";
import { Schema } from "effect";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import { AccessMode, AutoCompactTokenLimit, MAX_FACT_LENGTH } from "@hercule/protocol";
import { closedStruct, optional } from "../closed";
import { Forbidden, Internal, Unauthenticated, Validation } from "../errors";
import { Id, Timestamp } from "../ids";
import { atMost, Timezone } from "../strings";
import { Authenticated } from "../security";
import { InboxBrowseValue } from "./external-entity";
import { McpServerIds } from "./mcp-server";
import { MuteKey } from "./notification";
import { SpawnBound } from "./workflow-definition";

/**
 * The session-level access mode a harness adapter enforces. Re-exported so
 * that the wire shape and the modes a harness declares support for
 * cannot drift apart.
 */
export { AccessMode };

/**
 * The longest list a single user setting may hold. The two that are lists, the
 * mutes and the onboarding steps, are both short by nature and are replaced
 * whole on every write, so one generous bound covers them.
 */
export const MAX_SETTING_LIST = 256;

/** The most pins or folded sources the Inbox's rail keeps. */
const MAX_INBOX_RAIL_ENTRIES = 50;

/** One source, or one account of it, as the Inbox's rail names it. */
const InboxRailSource = {
  source: PluginId,
  connectionId: Schema.optionalKey(Id),
};

/** A retention window or a snapshot count, in whole days or whole snapshots. */
const PositiveDays = Schema.Int.check(Schema.isGreaterThan(0));

/** An expiry window in whole hours. */
const PositiveHours = Schema.Int.check(Schema.isGreaterThan(0));

/** A session timeout, in whole minutes. It is converted to milliseconds before it is sent to a runner. */
const PositiveMinutes = Schema.Int.check(Schema.isGreaterThan(0));

/** A count of at least one. */
const PositiveCount = Schema.Int.check(Schema.isGreaterThan(0));

/**
 * A time of day, `HH:MM` on a 24-hour clock. The timezone it is read in is set
 * by the field that holds it, and documented there.
 */
export const TimeOfDay = Schema.String.check(Schema.isPattern(/^([01]\d|2[0-3]):[0-5]\d$/));

/**
 * The workspace a thread opens in, unless the draft chooses another. There are
 * two values, not three. A former third value, `none`, could never be read
 * back as itself: a project with repos does not offer "no workspace" at all,
 * and a project without repos offers nothing else.
 * So a stored `none` always behaved as unset. Nothing is migrated: a row that
 * still holds `none` fails to decode and is treated as unset, which is how it
 * already behaved.
 */
export const ThreadWorkspace = Schema.Literals(["primary", "ephemeral"]);

export type ThreadWorkspace = Schema.Schema.Type<typeof ThreadWorkspace>;

/** How a diff is drawn: old and new lines one under the other, or side by side. */
export const DiffLayout = Schema.Literals(["stacked", "split"]);

export type DiffLayout = Schema.Schema.Type<typeof DiffLayout>;

/** How much a thread row in the sidebar shows. */
export const ThreadRows = Schema.Literals(["meta", "plain"]);

export type ThreadRows = Schema.Schema.Type<typeof ThreadRows>;

/** How the desktop sidebar groups its rows: by what each needs from the user, or under its project. */
export const SidebarGrouping = Schema.Literals(["state", "project"]);

export type SidebarGrouping = Schema.Schema.Type<typeof SidebarGrouping>;

/**
 * Which rows the desktop sidebar shows: `all`, everything; `hideWorking`,
 * everything but the rows whose agents are only working; `needsMe`, only the
 * rows that wait on the user or hold a result the user has not seen.
 */
export const SidebarShow = Schema.Literals(["all", "hideWorking", "needsMe"]);

export type SidebarShow = Schema.Schema.Type<typeof SidebarShow>;

/** A Work page the desktop sidebar's rail can hold a tile for. */
export const RailPage = Schema.Literals([
  "inbox",
  "office",
  "notifications",
  "workflows",
  "discussions",
  "wiki",
  "fleet",
]);

export type RailPage = Schema.Schema.Type<typeof RailPage>;

/**
 * A tile the user pinned on the desktop sidebar's rail: `project:<id>` for a
 * project, `project:none` for the threads in no project, or `page:<page>`
 * for a Work page.
 */
export const RailTile = Schema.Union([
  Schema.TemplateLiteral(["project:", Id]),
  Schema.Literal("project:none"),
  Schema.TemplateLiteral(["page:", RailPage]),
]);

export type RailTile = Schema.Schema.Type<typeof RailTile>;

/**
 * The model's slug in a Provider Account's model list. It is at most as long
 * as the protocol allows a model name to be, so a name that fits here can
 * always be sent to a runner.
 */
export const ModelSlug = Schema.String.check(Schema.isBetweenLength(1, MAX_FACT_LENGTH));

/**
 * A model from a Provider Account, run in one harness. `harnessId` left out
 * means the account's default harness.
 */
export const ProviderAccountModel = closedStruct({
  providerAccountId: Id,
  harnessId: Schema.optionalKey(Schema.String),
  model: ModelSlug,
});

export type ProviderAccountModel = Schema.Schema.Type<typeof ProviderAccountModel>;

/** A model from a Provider Account in a named harness: `ProviderAccountModel` with the harness worked out. */
export const ProviderAccountHarnessModel = closedStruct({
  providerAccountId: Id,
  harnessId: Schema.String,
  model: ModelSlug,
});

export type ProviderAccountHarnessModel = Schema.Schema.Type<typeof ProviderAccountHarnessModel>;

/**
 * Which model makes text generations: small model calls such as naming a
 * Thread.
 *
 * - `automatic`: the first Provider Account whose Provider suggests a text
 *   generation model, and that can run somewhere now, in its default harness.
 *   With no such account, text generation is off.
 * - `off`: nothing makes text generations.
 * - an account, optionally a harness, and a model: that model from that
 *   account, and never another. A call that cannot run there fails rather
 *   than switching account.
 *
 * Unset reads as `automatic`.
 */
export const TextGenerationModel = Schema.Union([
  Schema.Literals(["automatic", "off"]),
  ProviderAccountModel,
]);

export type TextGenerationModel = Schema.Schema.Type<typeof TextGenerationModel>;

/** What every settings key holds, per scope. This is the only declaration of each key. */
export const SETTING_VALUES = {
  controller: {
    /** TTL for the event log and per-session streams, in days. */
    "retention.events": PositiveDays,
    /** Minimum retention for security events and actor-stamped mutations, in days. */
    "retention.security": PositiveDays,
    /** Retention for conversation messages, in days. */
    "retention.conversations": PositiveDays,
    /** How long the history of Runner Metrics is kept, in days. */
    "retention.runnerMetrics": PositiveDays,
    /** When the daily backup snapshot runs, in the user timezone setting. */
    "backup.time": TimeOfDay,
    /** How many daily snapshots to keep. */
    "backup.keep": PositiveDays,
    /** How long a session may sit with no event before the runner ends it. */
    "session.inactivityTimeoutMinutes": PositiveMinutes,
    /**
     * How long a session that unloads when idle may sit with no turn before
     * its runner stops it, to be resumed at the next message.
     */
    "session.idleUnloadMinutes": PositiveMinutes,
    /**
     * The context size, in tokens, at which a session's harness compacts its
     * context, so it caps the context of every session that compacts. From
     * 100,000 to 1,000,000, which are Claude Code's bounds. `null` or unset
     * leaves each harness at its own default.
     */
    "session.autoCompactTokenLimit": Schema.NullOr(AutoCompactTokenLimit),
    /**
     * How long a session that cannot be resumed keeps its ephemeral workspace
     * after it exits, in hours. Applies to sessions that exit after a change.
     */
    "workspace.orphanTtlHours": PositiveHours,
    /**
     * How long a session that can still be resumed keeps its ephemeral
     * workspace after it exits, in days. Applies to sessions that exit after
     * a change.
     */
    "workspace.idleTtlDays": PositiveDays,
    /**
     * How long a failed run, or a run cancelled with its workspace kept,
     * keeps its ephemeral workspace for inspection after it ends, in days.
     * Applies to runs that end after a change.
     */
    "workspace.inspectionTtlDays": PositiveDays,
    /**
     * How long an archived workspace is kept after its last session exits, in
     * days. Applies to workspaces that become archived after a change.
     */
    "workspace.archivedTtlDays": PositiveDays,
    /**
     * How deep runs may nest. A run started by hand or by a program is 1
     * deep, and a run that a step of another run starts is one deeper than
     * that run. A workflow that starts itself, directly or through another
     * workflow, stops here instead of starting runs without end.
     */
    "run.nestingLimit": PositiveCount,
    /**
     * The spawn bound of every start trigger whose source sets none. Unset
     * reads as `DEFAULT_SPAWN_BOUND`, 30 runs per hour.
     */
    "spawnBound.default": SpawnBound,
    /** Which model makes text generations. Unset reads as `automatic`. */
    "textGeneration.model": TextGenerationModel,
  },
  user: {
    /** The IANA zone the user reads times in, chosen during setup. */
    timezone: Timezone,
    "notifications.muted": atMost(MuteKey, MAX_SETTING_LIST),
    "lastChecked.checkin": Timestamp,
    "lastChecked.notifications": Timestamp,
    "onboarding.completedSteps": atMost(Schema.NonEmptyString, MAX_SETTING_LIST),
    "thread.providerAccountId": Id,
    /** `null` runs a new Thread in the account's default harness. */
    "thread.harnessId": Schema.NullOr(Schema.NonEmptyString),
    "thread.model": Schema.NonEmptyString,
    "thread.accessMode": AccessMode,
    "thread.profileId": Id,
    /**
     * The MCP Servers a Thread with no project starts with. Unset or empty
     * means none. Writing it needs `mcp.manage`. It is never rewritten when a
     * server is deleted: a read drops the ids that no longer exist.
     */
    "thread.mcpServerIds": McpServerIds,
    /**
     * What a thread opens in: the repo's main workspace or a worktree of its
     * own. When unset, the project decides: a project with one repo uses the
     * main workspace, and one with several uses a worktree. A project with no
     * repos opens with no workspace, whatever this setting holds.
     */
    "thread.workspace": ThreadWorkspace,
    /**
     * The GitHub Connection that a Thread with no workspace, and an
     * assistant's conversation session, act through.
     */
    "github.defaultConnectionId": Schema.NullOr(Id),
    /** The density of a thread row in the sidebar: `meta` unless set otherwise. */
    "ui.threadRows": ThreadRows,
    /** How the desktop sidebar groups its rows: `state` unless set otherwise. */
    "ui.sidebar.grouping": SidebarGrouping,
    /** Which rows the desktop sidebar shows: `all` unless set otherwise. */
    "ui.sidebar.show": SidebarShow,
    /**
     * The projects the desktop sidebar's thread rows are narrowed to, `null`
     * for the threads in no project. Unset or empty means every project. It
     * is never rewritten when a project is deleted: a read drops the ids that
     * no longer exist.
     */
    "ui.sidebar.projects": atMost(Schema.NullOr(Id), MAX_SETTING_LIST),
    /**
     * The tiles the user pinned on the desktop sidebar's rail, in their order.
     * Unset means the default: every project with a thread, then the Inbox. It
     * is never rewritten when a project is deleted: a read drops its tile.
     */
    "ui.sidebar.rail": atMost(RailTile, MAX_SETTING_LIST),
    /** Whether the sidebar's Working shelf is unfolded. Unset means `false`, so it starts folded. */
    "ui.sidebar.workingOpen": Schema.Boolean,
    /** Whether the sidebar's Snoozed shelf is unfolded. Unset means `false`, so it starts folded. */
    "ui.sidebar.snoozedOpen": Schema.Boolean,
    /**
     * The entity kinds, by qualified id such as `github/issue`, that a
     * thread's card never shows, promoted or under Linked. Unset means none.
     */
    "ui.threadCard.hiddenKinds": atMost(QualifiedContributionId, MAX_SETTING_LIST),
    /** Hides the Linked group of a thread's card. Unset means `false`. */
    "ui.threadCard.hideLinked": Schema.Boolean,
    /** Starts the own-subagents row of a thread's card unfolded. Unset means `false`. */
    "ui.threadCard.subagents": Schema.Boolean,
    /** How a diff is drawn: `stacked` unless set otherwise. The diff's toolbar toggles it. */
    "ui.diff.layout": DiffLayout,
    /**
     * The facet values the user pinned on the Inbox's rail, in the order
     * pinned: the value of the field `key` in `source`, optionally in one
     * account. The label is not stored, because the rail reads it live.
     */
    "inbox.pins": atMost(InboxBrowseValue, MAX_INBOX_RAIL_ENTRIES),
    /**
     * The sources, or accounts of a source, whose Browse section the user
     * folded on the Inbox's rail. Empty, or unset, means every source is
     * open.
     */
    "inbox.browseFolded": atMost(Schema.Struct(InboxRailSource), MAX_INBOX_RAIL_ENTRIES),
    /**
     * The workflow of the user's triage, which `triage.setUp` writes. A
     * deleted workflow reads as no triage.
     */
    "triage.workflowId": Id,
    /**
     * The Agent and the permission profile `triage.setUp` made, so setting up
     * again keeps them, and the user's Playbook and linking choice with them,
     * whatever became of the workflow.
     */
    "triage.agentId": Id,
    "triage.profileId": Id,
  },
} as const;

/** The controller's operational settings, edited in Settings > System. */
export const ControllerSettings = closedStruct(optional(SETTING_VALUES.controller));

/** The user settings store: preference and presentation state. */
export const UserSettings = closedStruct(optional(SETTING_VALUES.user));

/** Everything that is set, in both scopes. */
export const SettingsState = closedStruct({
  controller: ControllerSettings,
  user: UserSettings,
});

export type SettingsState = Schema.Schema.Type<typeof SettingsState>;

/** A partial write over the same closed key set. */
export const SettingsPatch = closedStruct({
  controller: Schema.optionalKey(ControllerSettings),
  user: Schema.optionalKey(UserSettings),
});

export type SettingsPatch = Schema.Schema.Type<typeof SettingsPatch>;

export const settings = HttpApiGroup.make("settings")
  .add(
    HttpApiEndpoint.get("read", "/settings", {
      success: SettingsState,
      error: [Unauthenticated, Forbidden, Internal],
    }),
    HttpApiEndpoint.patch("update", "/settings", {
      payload: SettingsPatch,
      success: SettingsState,
      error: [Unauthenticated, Forbidden, Validation, Internal],
    }),
  )
  .middleware(Authenticated);
