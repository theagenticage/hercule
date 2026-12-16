/**
 * Draws the app's real shell and sidebar from a fixture's records, for the
 * specimens that show the shell:
 *
 * - sidebar.tsx and sidebar-rows.tsx, which draw the sidebar;
 * - sidebar-states.tsx, which draws the sidebar states the book never draws;
 * - thread.tsx and thread-header.tsx, which also open a thread;
 * - draft.tsx, which opens a Draft Thread in a project;
 * - assistant-states.tsx, which draws the Assistants section and opens an
 *   assistant's page;
 * - settings-assistants.tsx, which opens Settings > Assistants;
 * - settings-profiles.tsx, which opens Settings > Permission profiles, the
 *   list or one profile's page;
 * - settings-providers.tsx, which opens Settings > Providers;
 * - workflows.tsx, which opens Workflows;
 * - fleet.tsx, which opens the Fleet page or a machine's page;
 * - work.tsx, which opens the Work board;
 * - run.tsx, which opens a run's page;
 * - discussions.tsx and wiki.tsx, which open Discussions and the Wiki, a
 *   list with an open Discussion or page;
 * - palette.tsx, which opens the command palette over the Draft Thread.
 *
 * The page builds a router whose routes have the app's route ids, so the
 * sidebar and the screens find the controller in their route context, and
 * the sidebar marks the open thread or draft as it does in the app. It does
 * not mount the app's own route tree, because the app's routes talk to the
 * controller even when the cache holds everything they read: the new-thread
 * route reads the settings and the profiles again each time it opens, and
 * the shell's route starts the live connection. The
 * query cache holds every record the page reads before the first render. The
 * client refuses every request, the bridge refuses every call, and no live
 * connection runs, so the page never talks to a controller or to main.
 *
 * The page takes its theme from `?theme=whitehaven` or `?theme=orient-express`.
 *
 * A page that shows ages must import ./fixed-clock before this module,
 * because the app's age clock reads the time as soon as its module loads.
 */
import "../styles/base-layer.css";
import { lazy, Suspense, useState, type JSX } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { hashKey, QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
  useParams,
  useRouteContext,
  useSearch,
} from "@tanstack/react-router";
import type {
  Agent,
  ArtifactSummary,
  ArtifactWithRevision,
  Assistant,
  Connection,
  ConversationMessage,
  DiffLayout,
  EntityBlocks,
  EntityChanges,
  EntityReviewThreads,
  EventCountsByConnection,
  FileDiff,
  Harness,
  InboxGroupQuery,
  InboxQuery,
  InboxThing,
  InboxValueQuery,
  Input,
  MemoryDocument,
  MemoryEntry,
  ModelCatalog,
  ModelProfile,
  Passage,
  PluginDetail,
  Profile,
  Project,
  Provider,
  ProviderAccount,
  Resource,
  ReviewComment,
  Runner,
  Session,
  SettingsState,
  SignedInUser,
  Skill,
  SkillDetail,
  SkillRevisionDiff,
  SkillsPreviewFilter,
  Subagent,
  Task,
  TaskLinkedEntity,
  TranscriptRow,
  Triage,
  Workspace,
  WorkspaceChanges,
} from "@hercule/contract";
import { CORE_SAVED_QUERY_IDS } from "@hercule/contract";
import {
  createClient,
  type FetchLike,
  type HerculeClient,
  type Live,
  queryKeys,
  type RecentModel,
  type ThreadPicks,
} from "@hercule/client-core";
import { computeDayStart } from "@hercule/client-core/list-time";
import {
  buildMachineFiveMinuteScope,
  FLEET_HOUR_METRICS_SCOPE,
} from "@hercule/client-core/metrics-history";
import { HARNESSES, PROVIDERS } from "@hercule/client-core/testing";
import type { Bridge } from "../../ipc/bridge";
import {
  agentsQuery,
  artifactNewestQuery,
  artifactRevisionQuery,
  artifactsQuery,
  assistantsQuery,
  connectionsQuery,
  controllerQuery,
  conversationMessagesQuery,
  currentConversationSessionQuery,
  discussionQuery,
  discussionsQuery,
  fleetSessionsQuery,
  liveAgentSessionsQuery,
  liveRunsQuery,
  localRunnerQuery,
  machineActivityQuery,
  machineRecentActivityQuery,
  memoryDocumentQuery,
  memoryIndexQuery,
  modelProfilesQuery,
  newestRunsQuery,
  pluginsQuery,
  previewSkillsQuery,
  profilesQuery,
  projectsQuery,
  harnessesQuery,
  inboxCountQuery,
  unseenNotificationCountQuery,
  inboxOutlineQuery,
  providerAccountsQuery,
  providersQuery,
  queuedInputsQuery,
  reviewCommentsQuery,
  rerunsQuery,
  resourcesQuery,
  runnersQuery,
  runningTurnQuery,
  runQuery,
  runSessionsQuery,
  runWorkflowNameQuery,
  senderSessionQuery,
  sessionQuery,
  sessionSkillsQuery,
  settingsQuery,
  skillDiffQuery,
  skillQuery,
  skillsQuery,
  taskAttentionQuery,
  startTasksQuery,
  subagentsQuery,
  taskLinkedEntitiesQuery,
  taskQuery,
  threadAndAgentSessionsQuery,
  transcriptQuery,
  triggersQuery,
  userQuery,
  wikiPageQuery,
  wikiPagesQuery,
  notificationsQuery,
  openNotificationsQuery,
  workflowActionsQuery,
  workflowDayRunsQuery,
  workflowQuery,
  workflowRunsQuery,
  workflowsQuery,
  workspacesQuery,
  triageQuery,
} from "../app/queries";
import {
  buildDraftKey,
  createPendingSubmissions,
  type PendingSubmissions,
} from "../app/pending-submissions";
import { createPendingSessionChanges } from "../app/pending-session-changes";
import { createUnreadLatch } from "../app/unread-latch";
import type { SavedController } from "../app/context";
import { createAppearanceStore } from "../app/appearance";
import { rememberRecentModel } from "../app/recent-models";
import { createQueryClient } from "../app/query-client";
import { createAccountScopes } from "../app/account-scope";
import { CleanupProvider } from "../app/cleanup";
import {
  decideStorageNow,
  listCleanupCandidateIds,
  negotiatedCapabilitiesQuery,
  writeIdleWorkspaceThreads,
} from "../app/machine-storage-queries";
import { DoneMovesProvider } from "../app/done-moves";
import { SessionPresentationProvider } from "../app/session-presentation";
import { AssistantScreen } from "../screens/assistant/assistant-screen";
import { DraftScreen } from "../screens/new-thread/draft-screen";
import { preloadHighlighter } from "@hercule/client-core/syntax";
import { useKeepRequestDrafts } from "../app/request-drafts";
import { AgentPage } from "../screens/thread/agent-page";
import { ThreadSplit } from "../screens/side-pane/thread-split";
import { Route as SettingsRoute } from "../routes/_connected/_shell/settings/route";
import { Route as AppearanceSettingsRoute } from "../routes/_connected/_shell/settings/appearance";
import { Route as ThreadCardSettingsRoute } from "../routes/_connected/_shell/settings/thread-card";
import { Route as TriageSettingsRoute } from "../routes/_connected/_shell/settings/triage";
import { Route as ConnectionsSettingsRoute } from "../routes/_connected/_shell/settings/connections";
import { Route as ProvidersSettingsRoute } from "../routes/_connected/_shell/settings/providers";
import { Route as AssistantsSettingsRoute } from "../routes/_connected/_shell/settings/assistants/index";
import { Route as PermissionProfilesSettingsRoute } from "../routes/_connected/_shell/settings/permission-profiles/index";
import { Route as PermissionProfileSettingsRoute } from "../routes/_connected/_shell/settings/permission-profiles/$id";
import { Route as SkillsSettingsRoute } from "../routes/_connected/_shell/settings/skills/index";
import { Route as SkillSettingsRoute } from "../routes/_connected/_shell/settings/skills/$name";
import { Route as InboxRoute } from "../routes/_connected/_shell/inbox";
import { Route as WorkRoute } from "../routes/_connected/_shell/work";
import { Route as FleetRoute } from "../routes/_connected/_shell/fleet/index";
import { Route as MachineRoute } from "../routes/_connected/_shell/fleet/$runnerId";
import { Route as MachineActivityRoute } from "../routes/_connected/_shell/fleet/$runnerId_.activity";
import { Route as WorkflowsRoute } from "../routes/_connected/_shell/workflows/route";
import { Route as OpenWorkflowRoute } from "../routes/_connected/_shell/workflows/$workflowId";
import { Route as RunRoute } from "../routes/_connected/_shell/runs/$runId";
import { Route as DiscussionsRoute } from "../routes/_connected/_shell/discussions/route";
import { Route as OpenDiscussionRoute } from "../routes/_connected/_shell/discussions/$discussionId";
import { Route as WikiRoute } from "../routes/_connected/_shell/wiki/route";
import { Route as OpenWikiPageRoute } from "../routes/_connected/_shell/wiki/$pageId";
import { Route as NotificationsRoute } from "../routes/_connected/_shell/notifications";
import {
  buildWorkViewKey,
  EMPTY_WORK_VIEW,
  writeSavedWorkView,
  type SavedWorkView,
} from "../screens/work/work-view-storage";
import { Shell } from "../shell";
import { applySheetAppearance, readSheetAppearance } from "./sheet-page";
import type { DiscussionsRecords } from "./discussions-fixture";
import type { RunRecords } from "./run-fixture";
import type { WikiRecords } from "./wiki-fixture";
import type { NotificationsRecords } from "./notifications-fixture";
import { createCleanupSession } from "./fleet-cleanup-fixture";
import type { FleetRecords } from "./fleet-fixture";
import type { InboxRecords } from "./inbox-fixture";
import type { WorkRecords } from "./work-fixture";
import type { WorkflowsRecords } from "./workflows-fixture";

/**
 * An assistant, the current session of its main conversation, or `null`
 * before its first, and what its Conversation shows.
 */
export interface SpecimenAssistant {
  readonly assistant: Assistant;
  readonly currentSession: Session | null;
  /** The messages of its main conversation, oldest first. None when left out. */
  readonly messages?: ReadonlyArray<ConversationMessage>;
  /** The rows of the current session's running turn, oldest first. None when left out. */
  readonly runningTurn?: ReadonlyArray<TranscriptRow>;
}

/** Every list the sidebar reads, as the controller would return it. */
export interface SidebarRecords {
  readonly threads: ReadonlyArray<Session>;
  /** The assistants, in the order the controller lists them. The sidebar sorts them by name. */
  readonly assistants: ReadonlyArray<SpecimenAssistant>;
  readonly projects: ReadonlyArray<Project>;
  readonly workspaces: ReadonlyArray<Workspace>;
  readonly resources: ReadonlyArray<Resource>;
  readonly runners: ReadonlyArray<Runner>;
  readonly accounts: ReadonlyArray<ProviderAccount>;
  /** The Model Profiles, whose entries the composer's model menu lists. None when left out. */
  readonly modelProfiles?: ReadonlyArray<ModelProfile>;
  readonly user: SignedInUser;
  /**
   * The Connections, which decide the red dot on the Connections row of the
   * Hercule face. None when left out. A screen that reads them too sets its own.
   */
  readonly connections?: ReadonlyArray<Connection>;
  /** The user's settings, such as the default GitHub account. None when left out. */
  readonly userSettings?: SettingsState["user"];
  /** The installed plugins, which name each source. None when left out. */
  readonly plugins?: ReadonlyArray<PluginDetail>;
  /**
   * The live sessions that are not threads. Those of a run with an open
   * Request show under "From runs" in Waiting on you, and put their
   * workflow in Needs you. None when left out.
   */
  readonly agentSessions?: ReadonlyArray<Session>;
  /** Whether a run failed on a live Task, which draws the sidebar's failed-run dot. False when left out. */
  readonly hasFailedRun?: boolean;
  /**
   * How many things someone waits on the user for, which the sidebar's Inbox
   * row counts. A specimen that opens the Inbox counts its own list instead.
   * 0 when left out.
   */
  readonly inboxWaiting?: number;
  /**
   * How many notifications are new since the user last opened Notifications,
   * which the sidebar's Notifications row counts. 0 when left out, so the row
   * shows no count.
   */
  readonly unseenNotifications?: number;
  /**
   * The Threads the stand-in controller answers the palette's text search
   * with, the Done ones from before the sidebar's 14 days. None when left out,
   * and the search is refused like every other request.
   */
  readonly olderThreads?: ReadonlyArray<Session>;
  /**
   * What the stand-in controller answers the palette's other three searches
   * with: the passages of `transcript.query`, the Tasks of `task.query` with
   * `text`, and the things of the Inbox's first page. None when left out.
   */
  readonly paletteSearch?: {
    readonly passages: ReadonlyArray<Passage>;
    readonly tasks: ReadonlyArray<Task>;
    readonly things: ReadonlyArray<InboxThing>;
  };
}

/** What the thread screen reads of the one thread it shows, as the thread route's loader reads it. */
export interface ThreadScreenRecords {
  readonly session: Session;
  /** The transcript's rows, in position order. */
  readonly transcript: ReadonlyArray<TranscriptRow>;
  /** The inputs still queued for the thread, oldest first. */
  readonly queuedInputs: ReadonlyArray<Input>;
  /**
   * The sessions of the agents that sent the thread a message or queued one,
   * each by its id, and `null` for one the user cannot read. None when left out.
   */
  readonly senders?: ReadonlyArray<{ readonly id: string; readonly session: Session | null }>;
  /**
   * The permission profiles, for the name a Permission Request's "Add to
   * profile" answer shows. None when left out. `null` stands for a read of
   * them that failed: the answer then names no profile, and the dock does not
   * read them again.
   */
  readonly profiles?: ReadonlyArray<Profile> | null;
  /**
   * Whether the thread was opened from its saved copy and the read that
   * brings its transcript up to date has not answered yet, so its header
   * says "Syncing…". False when left out.
   */
  readonly syncing?: boolean;
  /** The thread's subagents, oldest first. None when left out, as the Bureau book draws it. */
  readonly subagents?: ReadonlyArray<Subagent>;
  /** What the Changes tab of the thread's workspace reads. None when left out. */
  readonly changes?: ThreadChangesRecords;
  /** The thread's Task, which its card reads when the session names it. */
  readonly task?: Task;
  /** What the thread's Task links, in link order, which its card reads. None when left out. */
  readonly linkedEntities?: ReadonlyArray<TaskLinkedEntity>;
  /** The thread's Review Comments, oldest first. None when left out. */
  readonly reviewComments?: ReadonlyArray<ReviewComment>;
  /** What the sources of the things the Task links answer, by entity id. None when left out. */
  readonly entityReads?: ReadonlyMap<string, EntitySourceRecords>;
  /**
   * The artifacts the thread's replies and its side pane read. With them, the controller's
   * address is the specimen server's, which serves the real artifact frame. None when left out.
   */
  readonly artifacts?: ThreadArtifactsRecords;
  /**
   * The images the thread's steps returned, by attachment id: the address of
   * the image file the fake controller answers with, or `null` for an image
   * whose read the controller refuses. None when left out.
   */
  readonly toolImages?: ReadonlyMap<string, string | null>;
}

/** What the artifacts of a thread's replies and of its side pane read. */
export interface ThreadArtifactsRecords {
  /** The artifacts drawn, each read at its revision, which is also its newest. */
  readonly shown: ReadonlyArray<ArtifactWithRevision>;
  /** The revisions a reply names whose read never answers, so the reply shows "Drawing". */
  readonly reading: ReadonlyArray<{ readonly artifactId: string; readonly revision: number }>;
  /** The thread's artifacts and its workspace's, newest first, as the browser lists them. */
  readonly own: ReadonlyArray<ArtifactSummary>;
  readonly workspace: ReadonlyArray<ArtifactSummary>;
}

/**
 * What a linked thing's source answers the Entity surface and the Changes
 * overlay, which the specimen's fake controller answers: its blocks, its
 * change's files (one page) and its review threads, or `rate-limited` for a
 * source that asked Hercule to wait. A read left out is never answered.
 */
export interface EntitySourceRecords {
  readonly blocks?: EntityBlocks | "rate-limited";
  readonly changes?: EntityChanges;
  readonly threads?: EntityReviewThreads;
}

/**
 * What a Changes tab reads of one checkout, which the specimen's fake
 * controller answers: its default scope's file list and each file's diff.
 * The diff layout is saved in the user's settings.
 */
export interface ThreadChangesRecords {
  readonly workspaceId: string;
  readonly checkoutId: string;
  readonly changes: WorkspaceChanges;
  readonly diffs: ReadonlyArray<FileDiff>;
  /** The saved `ui.diff.layout`; unset, which draws stacked, when left out. */
  readonly layout?: DiffLayout;
}

/** What the draft screen reads of a Draft Thread in a project that joins no workspace. */
export interface DraftScreenRecords {
  readonly projectId: string;
  /** The project's planned tasks the start cards offer, most urgent first, as the start cards' query returns them. */
  readonly startTasks: ReadonlyArray<Task>;
  /** The Connections, which decide the line under the starters that show when there is no planned task. */
  readonly connections: ReadonlyArray<Connection>;
  /** What the user picked in the draft's composer, which the draft's pending submission holds. */
  readonly picks: ThreadPicks;
  /**
   * The entries the user picked lately, oldest first, which the composer's
   * model menu shows in its Recent lane. None when left out.
   */
  readonly recent?: ReadonlyArray<RecentModel>;
  /**
   * The filter the composer reads the draft's skills by: the runner and the
   * repos the picks open, or the empty filter when they open no repo. The
   * Bureau book draws no skill chip, so the list read by it is empty.
   */
  readonly skillsPreview: SkillsPreviewFilter;
  /** The message of a start that failed, which the composer shows under its row. None when left out. */
  readonly failure?: string;
}

/** What Settings > Assistants reads besides the sidebar's lists. */
export interface AssistantsSettingsRecords {
  /** The permission profiles the Permission profile row offers. */
  readonly profiles: ReadonlyArray<Profile>;
  /** The Connections the Settings list reads for its Connections row's dot. */
  readonly connections: ReadonlyArray<Connection>;
  /** The picked assistant's memory, which the Memory column shows: its index and its core note. */
  readonly memory: {
    readonly assistantId: string;
    readonly entries: ReadonlyArray<MemoryEntry>;
    readonly core: MemoryDocument;
  };
}

/** What Settings > Permission profiles reads besides the sidebar's lists. */
export interface PermissionProfilesSettingsRecords {
  /** Every permission profile, in the order the controller lists them. */
  readonly profiles: ReadonlyArray<Profile>;
  /** The plain agents, whose permission profiles the section shows. */
  readonly agents: ReadonlyArray<Agent>;
  /** The Connections the Settings list reads for its Connections row's dot. */
  readonly connections: ReadonlyArray<Connection>;
}

/** What Settings > Skills reads besides the sidebar's lists. */
export interface SkillsSettingsRecords {
  /** The Skill Library's list, sorted by name. */
  readonly skills: ReadonlyArray<Skill>;
  /** Each skill's page, by its name. */
  readonly details: ReadonlyMap<string, SkillDetail>;
  /** What each waiting revision changes, by `<skill name>/<revision hash>`. */
  readonly diffs: ReadonlyMap<string, SkillRevisionDiff>;
  /** The Connections the Settings list reads for its Connections row's dot. */
  readonly connections: ReadonlyArray<Connection>;
}

/**
 * The records Settings > Appearance reads. The section itself reads none:
 * it reads the Appearance from the bridge.
 */
export interface AppearanceSettingsRecords {
  /** The Connections the Settings list reads for its Connections row's dot. */
  readonly connections: ReadonlyArray<Connection>;
}

/** What Settings > Thread card reads beyond the plugins of `SidebarRecords`. */
export interface ThreadCardSettingsRecords {
  /** The Connections the Settings list reads for its Connections row's dot. */
  readonly connections: ReadonlyArray<Connection>;
  /** The saved `ui.threadCard.hiddenKinds`. */
  readonly hiddenKinds: ReadonlyArray<string>;
}

/** What Settings > Triage reads beyond the accounts of `SidebarRecords`. */
export interface TriageSettingsRecords {
  /** The Connections whose accounts triage reads. */
  readonly connections: ReadonlyArray<Connection>;
  /** The saved `thread.providerAccountId`, which setting up takes. */
  readonly providerAccountId: string;
  readonly triage: Triage;
}

/**
 * What Settings > Connections reads: the Connections, the plugins that
 * declare their types and marks, and the events each Connection received.
 */
export interface ConnectionsSettingsRecords {
  readonly connections: ReadonlyArray<Connection>;
  readonly plugins: ReadonlyArray<PluginDetail>;
  readonly counts: EventCountsByConnection;
}

/**
 * What Settings > Providers reads besides the shell's lists, which hold the
 * accounts, the providers, the harnesses, the runners and the plugins.
 */
export interface ProvidersSettingsRecords {
  /** The id of the runner on this Mac, which the account sheet draws as a laptop. */
  readonly thisMacRunnerId: string;
  /** The providers, with every kind of account each offers, which the add-account sheet draws. */
  readonly providers: ReadonlyArray<Provider>;
  /** The harnesses, when the accounts use a kind the shared ones do not run: the account sheet's Default harness lists them. */
  readonly harnesses?: ReadonlyArray<Harness>;
  /** The id of the runner on the machine that runs the controller, which the add-account sheet puts first. */
  readonly controllerRunnerId: string;
  /** The account `providerAccount.create` answers with. */
  readonly createdAccount: ProviderAccount;
  /** The Model Catalog `providerAccount.readCatalog` answers with, for the account it names. */
  readonly catalog: ModelCatalog;
}

/** The screens a shell specimen opens beside the sidebar. It opens at most one of them. */
interface OpenScreens {
  readonly thread?: ThreadScreenRecords;
  readonly draft?: DraftScreenRecords;
  readonly assistantsSettings?: AssistantsSettingsRecords;
  readonly permissionProfilesSettings?: PermissionProfilesSettingsRecords;
  readonly skillsSettings?: SkillsSettingsRecords;
  readonly appearanceSettings?: AppearanceSettingsRecords;
  readonly threadCardSettings?: ThreadCardSettingsRecords;
  readonly triageSettings?: TriageSettingsRecords;
  readonly providersSettings?: ProvidersSettingsRecords;
  readonly workflows?: WorkflowsRecords;
  readonly fleet?: FleetRecords;
  readonly work?: WorkRecords;
  readonly inbox?: InboxRecords;
  readonly run?: RunScreenRecords;
  readonly discussions?: DiscussionsRecords;
  readonly wiki?: WikiRecords;
  readonly notifications?: NotificationsRecords;
}

/**
 * The run a run's page opens, with its sessions, and the Workflows records
 * that hold its workflow, the triggers, the Agents and the workflow actions
 * the page reads besides.
 */
export interface RunScreenRecords {
  readonly records: RunRecords;
  readonly workflows: WorkflowsRecords;
}

/** An address that never answers. The client sends nothing to it. */
const CONTROLLER_URL = "http://controller.invalid";

/**
 * Fails every request. The query cache already holds every record the page
 * reads, so a request means the page read something the fixture does not
 * hold.
 */
const refuseRequest: FetchLike = (url) =>
  Promise.reject(
    new Error(
      `The shell specimen sends no request, but the page asked for ${url}. ` +
        "Add the record it reads to the specimen's fixture.",
    ),
  );

/** Returns an error for a bridge call the page made, naming `call`. */
const buildBridgeCallError = (call: string): Error =>
  new Error(
    `The shell specimen refuses ${call}, because the page reads everything from the ` +
      "specimen's query cache. Add the record the page needs there.",
  );

/**
 * The live connection the page passes to the app. It never connects: it
 * accepts every subscription and never pushes, so the reads stay as the
 * fixture seeded them. The Workflows page subscribes to its topics as it
 * opens, which is why the page needs one at all.
 */
const SILENT_LIVE: Live = {
  start: () => undefined,
  stop: () => Promise.resolve(),
  subscribe: () => () => undefined,
  onStatus: () => () => undefined,
  serverVersion: null,
};

/** The live connection of a page that shows the app offline: it reports the connection as lost the moment something listens. */
const OFFLINE_LIVE: Live = {
  ...SILENT_LIVE,
  onStatus: (listener) => {
    listener("disconnected");
    return () => undefined;
  },
};

/**
 * The bridge the page passes to the app. It refuses every call, for the same
 * reason the client refuses every request, except what the shell sends main
 * for the Go menu, the dock badge and the notifications: it accepts that,
 * and ignores it. It reads the Appearance as the defaults, so the page looks
 * as it does on a Mac where the user never changed them, and says the platform
 * is a Mac, so that the screenshots keep the Mac's look. It sends no menu
 * command and opens no thread or assistant.
 */
const REFUSING_BRIDGE: Bridge = {
  platform: "mac",
  hiddenWindowDraws: true,
  controllerUrl: {
    read: () => Promise.reject(buildBridgeCallError("controllerUrl.read")),
    save: () => Promise.reject(buildBridgeCallError("controllerUrl.save")),
  },
  token: {
    read: () => Promise.reject(buildBridgeCallError("token.read")),
    write: () => Promise.reject(buildBridgeCallError("token.write")),
  },
  runnerIdentity: {
    read: () => Promise.reject(buildBridgeCallError("runnerIdentity.read")),
  },
  firstScreen: {
    report: () => Promise.reject(buildBridgeCallError("firstScreen.report")),
  },
  goMenu: {
    set: () => Promise.resolve(undefined),
  },
  waiting: {
    set: () => Promise.resolve(undefined),
  },
  urgentSignals: {
    set: () => Promise.resolve(undefined),
  },
  turnResults: {
    set: () => Promise.resolve(undefined),
  },
  localController: {
    find: () => Promise.reject(buildBridgeCallError("localController.find")),
    start: () => Promise.reject(buildBridgeCallError("localController.start")),
  },
  logsFolder: {
    show: () => Promise.reject(buildBridgeCallError("logsFolder.show")),
  },
  setupToken: {
    read: () => Promise.reject(buildBridgeCallError("setupToken.read")),
  },
  macUser: {
    read: () => Promise.reject(buildBridgeCallError("macUser.read")),
  },
  folder: {
    pick: () => Promise.reject(buildBridgeCallError("folder.pick")),
  },
  skillFolders: {
    pick: () => Promise.reject(buildBridgeCallError("skillFolders.pick")),
  },
  skillArchive: {
    build: () => Promise.reject(buildBridgeCallError("skillArchive.build")),
  },
  firstRunProgress: {
    read: () => Promise.reject(buildBridgeCallError("firstRunProgress.read")),
    save: () => Promise.reject(buildBridgeCallError("firstRunProgress.save")),
  },
  appearance: {
    read: readSheetAppearance,
    save: () => Promise.reject(buildBridgeCallError("appearance.save")),
  },
  turnResultNotifications: {
    read: () => Promise.reject(buildBridgeCallError("turnResultNotifications.read")),
    save: () => Promise.reject(buildBridgeCallError("turnResultNotifications.save")),
  },
  link: {
    open: () => Promise.reject(buildBridgeCallError("link.open")),
  },
  signInReturn: {
    listen: () => Promise.reject(buildBridgeCallError("signInReturn.listen")),
    wait: () => Promise.reject(buildBridgeCallError("signInReturn.wait")),
    cancel: () => Promise.reject(buildBridgeCallError("signInReturn.cancel")),
  },
  menu: {
    onCommand: () => () => undefined,
  },
  destination: {
    onOpen: () => () => undefined,
  },
};

/**
 * The hashes of the reads a specimen keeps running on purpose, to draw what
 * the page shows while they wait. `assertShellDrawn` does not count them as
 * reads the cache should have answered.
 */
const keptReadingHashes = new Set<string>();

/**
 * Stores every list of `records` in the query cache, and the records of each
 * screen in `screens`, each under the key the page reads it by.
 *
 * At `/` the app shows a Draft Thread, which the sidebar draws as a row, so
 * the cache also holds what the draft is built from: no setting set, no
 * profile, and no runner on this Mac.
 */
const seedQueryCache = (
  queryClient: QueryClient,
  client: HerculeClient,
  records: SidebarRecords,
  {
    thread,
    draft,
    assistantsSettings,
    permissionProfilesSettings,
    skillsSettings,
    appearanceSettings,
    threadCardSettings,
    triageSettings,
    providersSettings,
    workflows,
    fleet,
    work,
    inbox,
    run,
    discussions,
    wiki,
    notifications,
  }: OpenScreens,
): void => {
  queryClient.setQueryData(threadAndAgentSessionsQuery(client).queryKey, records.threads);
  queryClient.setQueryData(projectsQuery(client).queryKey, records.projects);
  queryClient.setQueryData(workspacesQuery(client).queryKey, records.workspaces);
  queryClient.setQueryData(resourcesQuery(client).queryKey, records.resources);
  queryClient.setQueryData(runnersQuery(client).queryKey, records.runners);
  queryClient.setQueryData(providerAccountsQuery(client).queryKey, records.accounts);
  queryClient.setQueryData(modelProfilesQuery(client).queryKey, records.modelProfiles ?? []);
  // The providers and harnesses are what the plugins register, so every
  // specimen shows the same ones.
  queryClient.setQueryData(providersQuery(client).queryKey, PROVIDERS);
  queryClient.setQueryData(harnessesQuery(client).queryKey, HARNESSES);
  queryClient.setQueryData(userQuery(client).queryKey, records.user);
  queryClient.setQueryData(connectionsQuery(client).queryKey, records.connections ?? []);
  queryClient.setQueryData(pluginsQuery(client).queryKey, records.plugins ?? []);
  queryClient.setQueryData(liveAgentSessionsQuery(client).queryKey, records.agentSessions ?? []);
  queryClient.setQueryData(
    assistantsQuery(client).queryKey,
    records.assistants.map(({ assistant }) => assistant),
  );
  for (const { assistant, currentSession, messages = [], runningTurn = [] } of records.assistants) {
    queryClient.setQueryData(
      currentConversationSessionQuery(client, assistant.mainConversationId).queryKey,
      currentSession,
    );
    // One page holds every message, newest first, as the controller returns them.
    queryClient.setQueryData(
      conversationMessagesQuery(client, assistant.mainConversationId).queryKey,
      { pages: [{ items: messages.toReversed() }], pageParams: [undefined] },
    );
    if (currentSession !== null) {
      queryClient.setQueryData(runningTurnQuery(client, currentSession.id).queryKey, runningTurn);
    }
  }
  queryClient.setQueryData(settingsQuery(client).queryKey, {
    controller: {},
    user: records.userSettings ?? {},
  });
  queryClient.setQueryData(profilesQuery(client).queryKey, []);
  // The Inbox's start-thread dialog starts from the user's thread settings.
  if (inbox?.threadStart !== undefined) {
    queryClient.setQueryData(settingsQuery(client).queryKey, {
      controller: {},
      user: inbox.threadStart.settings,
    });
  }
  queryClient.setQueryData(localRunnerQuery(REFUSING_BRIDGE, records.runners).queryKey, null);
  if (draft !== undefined) {
    queryClient.setQueryData(startTasksQuery(client, draft.projectId).queryKey, draft.startTasks);
    queryClient.setQueryData(connectionsQuery(client).queryKey, draft.connections);
    queryClient.setQueryData(previewSkillsQuery(client, draft.skillsPreview).queryKey, {
      items: [],
      skipped: [],
    });
  } else {
    // A page opened on the Draft Thread screen with no draft of its own, such
    // as the sidebar states' Hercule face, still previews the draft's skills.
    queryClient.setQueryData(previewSkillsQuery(client, {}).queryKey, { items: [], skipped: [] });
  }
  if (assistantsSettings !== undefined) {
    queryClient.setQueryData(profilesQuery(client).queryKey, assistantsSettings.profiles);
    queryClient.setQueryData(connectionsQuery(client).queryKey, assistantsSettings.connections);
    const { assistantId, entries, core } = assistantsSettings.memory;
    queryClient.setQueryData(memoryIndexQuery(client, assistantId).queryKey, entries);
    queryClient.setQueryData(memoryDocumentQuery(client, assistantId, core.name).queryKey, core);
  }
  if (permissionProfilesSettings !== undefined) {
    queryClient.setQueryData(profilesQuery(client).queryKey, permissionProfilesSettings.profiles);
    queryClient.setQueryData(agentsQuery(client).queryKey, permissionProfilesSettings.agents);
    queryClient.setQueryData(
      connectionsQuery(client).queryKey,
      permissionProfilesSettings.connections,
    );
  }
  if (skillsSettings !== undefined) {
    queryClient.setQueryData(settingsQuery(client).queryKey, {
      controller: {},
      user: { timezone: "UTC" },
    });
    queryClient.setQueryData(connectionsQuery(client).queryKey, skillsSettings.connections);
    // A line names the session that proposed or applied a revision, which the
    // sidebar's lists do not hold for an assistant's conversation.
    for (const { currentSession } of records.assistants) {
      if (currentSession !== null) {
        queryClient.setQueryData(
          senderSessionQuery(client, currentSession.id).queryKey,
          currentSession,
        );
      }
    }
    queryClient.setQueryData(skillsQuery(client).queryKey, skillsSettings.skills);
    for (const [name, detail] of skillsSettings.details) {
      queryClient.setQueryData(skillQuery(client, name).queryKey, detail);
    }
    for (const [key, diff] of skillsSettings.diffs) {
      const [name, revisionHash] = key.split("/") as [string, string];
      queryClient.setQueryData(skillDiffQuery(client, name, revisionHash).queryKey, diff);
    }
  }
  if (appearanceSettings !== undefined) {
    queryClient.setQueryData(connectionsQuery(client).queryKey, appearanceSettings.connections);
  }
  if (threadCardSettings !== undefined) {
    queryClient.setQueryData(connectionsQuery(client).queryKey, threadCardSettings.connections);
    queryClient.setQueryData(settingsQuery(client).queryKey, {
      controller: {},
      user: { timezone: "UTC", "ui.threadCard.hiddenKinds": threadCardSettings.hiddenKinds },
    });
  }
  if (triageSettings !== undefined) {
    queryClient.setQueryData(connectionsQuery(client).queryKey, triageSettings.connections);
    queryClient.setQueryData(settingsQuery(client).queryKey, {
      controller: {},
      user: { timezone: "UTC", "thread.providerAccountId": triageSettings.providerAccountId },
    });
    queryClient.setQueryData(triageQuery(client).queryKey, triageSettings.triage);
    // No Agent is listed, so the section reads the harness's own declaration for its tools.
    queryClient.setQueryData(agentsQuery(client).queryKey, []);
  }
  if (providersSettings !== undefined) {
    queryClient.setQueryData(
      localRunnerQuery(REFUSING_BRIDGE, records.runners).queryKey,
      providersSettings.thisMacRunnerId,
    );
    queryClient.setQueryData(providersQuery(client).queryKey, providersSettings.providers);
    if (providersSettings.harnesses !== undefined) {
      queryClient.setQueryData(harnessesQuery(client).queryKey, providersSettings.harnesses);
    }
    queryClient.setQueryData(controllerQuery(client).queryKey, {
      id: "01a06d02-7800-7000-8000-000000000001",
      publicKey: "controller-key",
      version: "0.4.2",
      defaultRunnerId: null,
      localRunnerId: providersSettings.controllerRunnerId,
      textGeneration: { model: null, lastFailure: null, unavailableReason: null },
    });
  }
  if (run !== undefined) {
    const { workflow, agents, workflowActions } = run.workflows.openWorkflow;
    const runId = run.records.run.id;
    queryClient.setQueryData(runQuery(client, runId).queryKey, run.records.run);
    queryClient.setQueryData(runSessionsQuery(client, runId).queryKey, run.records.sessions);
    queryClient.setQueryData(rerunsQuery(client, runId).queryKey, []);
    queryClient.setQueryData(workflowsQuery(client).queryKey, run.workflows.workflows);
    queryClient.setQueryData(workflowQuery(client, workflow.id).queryKey, workflow);
    const ownWorkflow = run.records.workflow;
    if (ownWorkflow !== undefined) {
      queryClient.setQueryData(workflowQuery(client, ownWorkflow.id).queryKey, ownWorkflow);
    }
    const { textGeneration } = run.records;
    if (textGeneration !== undefined) {
      queryClient.setQueryData(controllerQuery(client).queryKey, {
        id: "01a06d02-7800-7000-8000-000000000001",
        publicKey: "controller-key",
        version: "0.4.2",
        defaultRunnerId: null,
        localRunnerId: null,
        textGeneration,
      });
    }
    queryClient.setQueryData(triggersQuery(client).queryKey, run.workflows.triggers);
    queryClient.setQueryData(agentsQuery(client).queryKey, agents);
    queryClient.setQueryData(workflowActionsQuery(client).queryKey, workflowActions);
    // The book's times are UTC, and so is the specimen's clock.
    queryClient.setQueryData(settingsQuery(client).queryKey, {
      controller: {},
      user: { timezone: "UTC" },
    });
  }
  if (fleet !== undefined) {
    // The runners and the accounts are the sidebar's lists, seeded above.
    queryClient.setQueryData(harnessesQuery(client).queryKey, fleet.harnesses);
    queryClient.setQueryData(fleetSessionsQuery(client).queryKey, fleet.sessions);
    // Running here names each run by its own read of the workflow's name.
    for (const [runId, workflowName] of Object.entries(fleet.workflowNames)) {
      queryClient.setQueryData(runWorkflowNameQuery(client, runId).queryKey, workflowName);
    }
    queryClient.setQueryData(controllerQuery(client).queryKey, fleet.controller);
    const { fiveMinutesByRunner, fleetHours } = fleet.metrics;
    queryClient.setQueryData(queryKeys.runnerMetrics(FLEET_HOUR_METRICS_SCOPE), fleetHours);
    for (const [runnerId, history] of Object.entries(fiveMinutesByRunner)) {
      queryClient.setQueryData(
        queryKeys.runnerMetrics(buildMachineFiveMinuteScope(runnerId)),
        history,
      );
    }
    for (const [runnerId, events] of Object.entries(fleet.activity)) {
      // Each log fits on one page of each read, so no read has a next page.
      queryClient.setQueryData(machineRecentActivityQuery(client, runnerId).queryKey, {
        items: events,
      });
      queryClient.setQueryData(machineActivityQuery(client, runnerId).queryKey, {
        pages: [{ items: events }],
        pageParams: [undefined],
      });
    }
    for (const run of fleet.runs) {
      queryClient.setQueryData(runQuery(client, run.id).queryKey, run);
    }
    // Storage reads what each runner negotiated, and the Threads of the workspaces
    // that are idle at the hour points' read time (see `decideStorageNow`).
    const clock = new Date();
    const storageNow = decideStorageNow(fleetHours.readAt, computeDayStart(clock, "UTC") ?? clock);
    for (const runner of records.runners) {
      queryClient.setQueryData(
        negotiatedCapabilitiesQuery(client, runner.id).queryKey,
        fleet.negotiatedCapabilities[runner.id] ?? null,
      );
      const idleIds = listCleanupCandidateIds(records.workspaces, runner.id, storageNow);
      writeIdleWorkspaceThreads(
        queryClient,
        runner.id,
        idleIds,
        fleet.cleanupThreads.filter(
          ({ workspaceId }) => workspaceId !== null && idleIds.includes(workspaceId),
        ),
      );
    }
  }
  if (work !== undefined) {
    queryClient.setQueryData(queryKeys.workBoard(), work.board);
    queryClient.setQueryData(queryKeys.initiatives(), work.initiatives ?? []);
    for (const detail of work.details ?? []) {
      queryClient.setQueryData(queryKeys.taskDetail(detail.task.id), detail);
    }
    // The board and the details read whether summaries are on.
    queryClient.setQueryData(controllerQuery(client).queryKey, {
      id: "01a06d02-7800-7000-8000-000000000001",
      publicKey: "controller-key",
      version: "0.4.2",
      defaultRunnerId: null,
      localRunnerId: null,
      textGeneration: { model: null, lastFailure: null, unavailableReason: null },
    });
  }
  // The sidebar's dot reads whether a run failed on a Task on every screen.
  queryClient.setQueryData(taskAttentionQuery(client).queryKey, {
    anyFailure: records.hasFailedRun ?? false,
  });
  // The sidebar's Inbox row reads its small counts on every screen. The Inbox counts its own
  // list; every other screen counts the workspace's.
  const waiting =
    inbox === undefined
      ? (records.inboxWaiting ?? 0)
      : (inbox.outline.savedQueries.find((query) => query.id === CORE_SAVED_QUERY_IDS.waits)
          ?.count ?? 0);
  queryClient.setQueryData(inboxCountQuery(client).queryKey, { waiting, newestArrival: 0 });
  // The Inbox screen reads its outline once, and the route's loader waits for it.
  if (inbox !== undefined)
    queryClient.setQueryData(inboxOutlineQuery(client).queryKey, inbox.outline);
  if (workflows !== undefined) {
    queryClient.setQueryData(workflowsQuery(client).queryKey, workflows.workflows);
    queryClient.setQueryData(triggersQuery(client).queryKey, workflows.triggers);
    queryClient.setQueryData(newestRunsQuery(client).queryKey, workflows.newestRuns);
    queryClient.setQueryData(liveRunsQuery(client, "running").queryKey, workflows.runningRuns);
    queryClient.setQueryData(liveRunsQuery(client, "pending").queryKey, []);
    const { workflow, runs, todayRuns, agents, workflowActions } = workflows.openWorkflow;
    queryClient.setQueryData(workflowQuery(client, workflow.id).queryKey, workflow);
    queryClient.setQueryData(workflowRunsQuery(client, workflow.id).queryKey, {
      pages: [{ items: runs }],
      pageParams: [undefined],
    });
    queryClient.setQueryData(
      workflowDayRunsQuery(client, workflow.id, {
        start: new Date(todayRuns.activeSince),
        end: new Date(todayRuns.until),
        isToday: true,
      }).queryKey,
      todayRuns.runs,
    );
    queryClient.setQueryData(agentsQuery(client).queryKey, agents);
    queryClient.setQueryData(workflowActionsQuery(client).queryKey, workflowActions);
    // The book's times are UTC, and so is the specimen's clock.
    queryClient.setQueryData(settingsQuery(client).queryKey, {
      controller: {},
      user: { timezone: "UTC" },
    });
  }
  if (discussions !== undefined) {
    // Each paged list fits on its one page.
    queryClient.setQueryData(discussionsQuery(client).queryKey, {
      pages: [{ items: discussions.discussions }],
      pageParams: [undefined],
    });
    const { discussion } = discussions.openDiscussion;
    queryClient.setQueryData(
      discussionQuery(client, discussion.id).queryKey,
      discussions.openDiscussion,
    );
    for (const sender of discussions.senders) {
      queryClient.setQueryData(senderSessionQuery(client, sender.id).queryKey, sender);
    }
    // The book's times are UTC, and so is the specimen's clock.
    queryClient.setQueryData(settingsQuery(client).queryKey, {
      controller: {},
      user: { timezone: "UTC" },
    });
  }
  if (notifications !== undefined) {
    // Failed reads are answered by the page's fetch, so a failing screen holds no notification.
    if (notifications.failure === undefined) {
      queryClient.setQueryData(openNotificationsQuery(client).queryKey, {
        pages: [{ items: [...notifications.open] }],
        pageParams: [undefined],
      });
      queryClient.setQueryData(notificationsQuery(client).queryKey, {
        pages: [{ items: [...notifications.listed] }],
        pageParams: [undefined],
      });
    }
    queryClient.setQueryData(settingsQuery(client).queryKey, {
      controller: {},
      user: { timezone: "UTC", "lastChecked.notifications": notifications.lastChecked },
    });
  }
  if (wiki !== undefined) {
    queryClient.setQueryData(wikiPagesQuery(client).queryKey, {
      pages: [{ items: wiki.pages }],
      pageParams: [undefined],
    });
    const { id } = wiki.openPage.page;
    queryClient.setQueryData(wikiPageQuery(client, id).queryKey, wiki.openPage);
    queryClient.setQueryData(
      wikiPageQuery(client, id, wiki.olderRevisionNumber).queryKey,
      wiki.olderRevision,
    );
    for (const sender of wiki.senders) {
      queryClient.setQueryData(senderSessionQuery(client, sender.id).queryKey, sender);
    }
    // The book's times are UTC, and so is the specimen's clock.
    queryClient.setQueryData(settingsQuery(client).queryKey, {
      controller: {},
      user: { timezone: "UTC" },
    });
  }
  // The Inbox's start-thread dialog shows the thread its fake controller starts, read from the same records.
  const opened = thread ?? inbox?.threadStart?.started;
  if (opened !== undefined) {
    const sessionId = opened.session.id;
    queryClient.setQueryData(sessionQuery(client, sessionId).queryKey, opened.session);
    queryClient.setQueryData(transcriptQuery(client, sessionId).queryKey, opened.transcript);
    queryClient.setQueryData(queuedInputsQuery(client, sessionId).queryKey, opened.queuedInputs);
    // The Bureau book draws a thread with no subagents.
    queryClient.setQueryData(subagentsQuery(client, sessionId).queryKey, opened.subagents ?? []);
    queryClient.setQueryData(
      reviewCommentsQuery(client, sessionId).queryKey,
      opened.reviewComments ?? [],
    );
    // The Bureau book draws no skill chip, so the thread has no skills.
    queryClient.setQueryData(sessionSkillsQuery(client, sessionId).queryKey, {
      items: [],
      skipped: [],
    });
    if (opened.profiles === null) {
      // A failed read keeps the list read before it, here an empty one, and
      // the dock reads the profiles again only after a read that succeeded.
      queryClient
        .getQueryCache()
        .find({ queryKey: profilesQuery(client).queryKey })
        ?.setState({
          status: "error",
          error: new Error("The permission profiles could not be read."),
        });
    } else if (opened.profiles !== undefined) {
      queryClient.setQueryData(profilesQuery(client).queryKey, opened.profiles);
    }
    if (opened.syncing === true) {
      // A read that never answers, on top of the rows just stored: the
      // marker watches the transcript's query while it reads.
      const { queryKey } = transcriptQuery(client, sessionId);
      keptReadingHashes.add(hashKey(queryKey));
      void queryClient.prefetchQuery({
        queryKey,
        queryFn: () => new Promise<never>(() => undefined),
        staleTime: 0,
      });
    }
    if (opened.artifacts !== undefined) {
      const { shown, reading, own, workspace } = opened.artifacts;
      for (const artifact of shown) {
        queryClient.setQueryData(artifactNewestQuery(client, artifact.id).queryKey, artifact);
        queryClient.setQueryData(
          artifactRevisionQuery(client, artifact.id, artifact.revision.revision).queryKey,
          artifact,
        );
      }
      for (const { artifactId, revision } of reading) {
        const { queryKey } = artifactRevisionQuery(client, artifactId, revision);
        keptReadingHashes.add(hashKey(queryKey));
        void queryClient.prefetchQuery({
          queryKey,
          queryFn: () => new Promise<never>(() => undefined),
        });
      }
      queryClient.setQueryData(artifactsQuery(client, "session", sessionId).queryKey, own);
      queryClient.setQueryData(
        artifactsQuery(client, "workspace", opened.session.workspaceId!).queryKey,
        workspace,
      );
    }
    for (const sender of opened.senders ?? []) {
      queryClient.setQueryData(senderSessionQuery(client, sender.id).queryKey, sender.session);
    }
    if (thread?.task !== undefined) {
      queryClient.setQueryData(taskQuery(client, thread.task.id).queryKey, thread.task);
      queryClient.setQueryData(
        taskLinkedEntitiesQuery(client, thread.task.id).queryKey,
        thread.linkedEntities ?? [],
      );
    }
    const layout = thread?.changes?.layout;
    if (layout !== undefined) {
      queryClient.setQueryData(settingsQuery(client).queryKey, {
        controller: {},
        user: { ...records.userSettings, "ui.diff.layout": layout },
      });
    }
  }
  // The sidebar's Notifications row counts the notifications new since the
  // marker in the settings, read under that marker, on every screen.
  const marker = queryClient.getQueryData(settingsQuery(client).queryKey)?.user[
    "lastChecked.notifications"
  ];
  queryClient.setQueryData(
    unseenNotificationCountQuery(client, marker).queryKey,
    records.unseenNotifications ?? 0,
  );
};

// Loaded the first time a dialog opens, as the app's shell loads them, so a specimen that opens
// one shows what the first open costs.
const Palette = lazy(() =>
  import("../screens/palette/palette").then((module) => ({ default: module.Palette })),
);
const ProjectPicker = lazy(() =>
  import("../screens/new-thread/project-picker").then((module) => ({
    default: module.ProjectPicker,
  })),
);

/** Does nothing, for the actions of a dialog that the page cannot carry out. */
const doNothing = (): void => undefined;

/**
 * Renders the shell around the matched screen, as the app's `_shell` layout
 * route does. The Search button opens the command palette and New thread the
 * project picker, which close again. What a row of either does is left out:
 * the page has no draft to open and no thread to start.
 */
function ShellLayout(): JSX.Element {
  const { client } = useRouteContext({ from: "/_connected" }).controller;
  const [dialog, setDialog] = useState<"palette" | "picker" | null>(null);
  return (
    <SessionPresentationProvider>
      <DoneMovesProvider client={client}>
        <CleanupProvider client={client}>
          <Shell
            onNewThread={() => {
              setDialog("picker");
            }}
            onSearch={() => {
              setDialog("palette");
            }}
          >
            <Outlet />
          </Shell>
          <Suspense fallback={null}>
            {dialog === "palette" ? (
              <Palette
                onNewThread={doNothing}
                onStartThread={doNothing}
                onOpenDraft={doNothing}
                onOpenThread={doNothing}
                onToggleSidebar={doNothing}
                onClose={() => {
                  setDialog((current) => (current === "palette" ? null : current));
                }}
              />
            ) : null}
            {dialog === "picker" ? (
              <ProjectPicker
                onPick={doNothing}
                onNewProject={doNothing}
                onClose={() => {
                  setDialog((current) => (current === "picker" ? null : current));
                }}
              />
            ) : null}
          </Suspense>
        </CleanupProvider>
      </DoneMovesProvider>
    </SessionPresentationProvider>
  );
}

/**
 * Renders the Draft Thread in the project and the workspace that the address
 * names, as the app's new-thread route does.
 */
function NewThreadScreen(): JSX.Element {
  const search = useSearch({ from: "/_connected/_shell/" });
  return <DraftScreen projectId={search.project ?? null} workspaceId={search.workspace ?? null} />;
}

/**
 * Renders the thread's page in the thread's split, with the side pane of its
 * work beside it while that is open, and keeps the thread's Request drafts
 * while it is shown, as the app's thread layout route does. Without the
 * drafts, an answer typed in the dock or the composer is dropped.
 */
function ThreadSpecimenPage({ sessionId }: { readonly sessionId: string }): JSX.Element {
  useKeepRequestDrafts(sessionId);
  return (
    <ThreadSplit sessionId={sessionId}>
      <AgentPage sessionId={sessionId} subagentId={undefined} inThreadRoute marksSeen />
    </ThreadSplit>
  );
}

/** Renders the page of the assistant the address names, as the app's assistant route does. */
function AssistantRoute(): JSX.Element {
  const { assistantId } = useParams({ from: "/_connected/_shell/assistants/$assistantId" });
  return <AssistantScreen key={assistantId} assistantId={assistantId} />;
}

/**
 * Builds the router: the root, the `_connected` and `_shell` layout routes,
 * the three screens the sidebar links to, `/`, `/threads/$sessionId` and
 * `/assistants/$assistantId`, Workflows, and Settings with its Appearance,
 * Connections, Assistants and Permission profiles sections, starting at `path`. The ids are the app's, because the sidebar and the
 * screens read their context, and the sidebar its selected thread or draft,
 * by route id.
 *
 * `/` draws the draft screen, as in the app. The thread's screen draws the
 * thread screen for `openThreadId`, when one is given, and nothing
 * otherwise. An assistant's address draws the assistant's page, which shows
 * that the assistant was not found when the fixture holds no assistant with
 * the address's id.
 *
 * Settings and its sections are the app's own routes, attached
 * under this router's `_shell`, because their components read their search
 * and their context through their own `Route`. The Assistants route is
 * attached without its loader: the loader reads the permission profiles and
 * the settings again each time the section opens, and the query cache
 * already holds both. The Permission profiles routes are attached the same
 * way, and so is Workflows, whose loader reads the lists the cache already
 * holds, and so is Settings > Connections, whose loader reads the
 * Connections and the plugins through a query client this router's context
 * does not have, and the cache already holds both.
 */
const buildRouter = (
  client: HerculeClient,
  queryClient: QueryClient,
  pendingSubmissions: PendingSubmissions,
  path: string,
  openThreadId: string | undefined,
  controllerUrl: string,
  live: Live = SILENT_LIVE,
) => {
  const rootRoute = createRootRoute();
  const accountScopes = createAccountScopes({
    controllerUrl: CONTROLLER_URL,
    client,
    queryClient,
    storage: localStorage,
  });
  // Every store the saved controller holds except the two no specimen reads
  // (`uploads`, `threadCopies`), so a store added to it and missing here is a
  // type error.
  const controller: Omit<SavedController, "uploads" | "threadCopies"> = {
    url: controllerUrl,
    client,
    live,
    pendingSubmissions,
    pendingSessionChanges: createPendingSessionChanges(),
    unreadLatch: createUnreadLatch(),
    accountScopes,
  };
  const connectedRoute = createRoute({
    getParentRoute: () => rootRoute,
    id: "_connected",
    // The live connection never connects, so nothing invalidates a seeded read.
    beforeLoad: () => ({
      bridge: REFUSING_BRIDGE,
      appearance: createAppearanceStore(REFUSING_BRIDGE),
      controller,
    }),
  });
  const shellRoute = createRoute({
    getParentRoute: () => connectedRoute,
    id: "_shell",
    // Opens the account scope of the signed-in user as the app's shell route
    // does. The cache already holds the user, so this sends no request.
    loader: async () => {
      const { username } = await queryClient.ensureQueryData(userQuery(client));
      accountScopes.open(username);
    },
    component: ShellLayout,
  });
  // `update` is typed for the options a route may change once it is built,
  // which leave out its id, its path and its parent. The router reads those
  // from the same options, and the generated route tree attaches every file
  // route to its parent this way, so the options are cast as it casts them.
  const settingsRoute = SettingsRoute.update({
    id: "/settings",
    path: "/settings",
    getParentRoute: () => shellRoute,
  } as never);
  const assistantsSettingsRoute = AssistantsSettingsRoute.update({
    id: "/assistants/",
    path: "/assistants/",
    getParentRoute: () => settingsRoute,
    loader: undefined,
  } as never);
  const permissionProfilesSettingsRoute = PermissionProfilesSettingsRoute.update({
    id: "/permission-profiles/",
    path: "/permission-profiles/",
    getParentRoute: () => settingsRoute,
    loader: undefined,
  } as never);
  const permissionProfileSettingsRoute = PermissionProfileSettingsRoute.update({
    id: "/permission-profiles/$id",
    path: "/permission-profiles/$id",
    getParentRoute: () => settingsRoute,
    loader: undefined,
  } as never);
  const skillsSettingsRoute = SkillsSettingsRoute.update({
    id: "/skills/",
    path: "/skills/",
    getParentRoute: () => settingsRoute,
    loader: undefined,
  } as never);
  const skillSettingsRoute = SkillSettingsRoute.update({
    id: "/skills/$name",
    path: "/skills/$name",
    getParentRoute: () => settingsRoute,
    loader: undefined,
  } as never);
  const appearanceSettingsRoute = AppearanceSettingsRoute.update({
    id: "/appearance",
    path: "/appearance",
    getParentRoute: () => settingsRoute,
  } as never);
  const threadCardSettingsRoute = ThreadCardSettingsRoute.update({
    id: "/thread-card",
    path: "/thread-card",
    getParentRoute: () => settingsRoute,
    loader: undefined,
  } as never);
  const triageSettingsRoute = TriageSettingsRoute.update({
    id: "/triage",
    path: "/triage",
    getParentRoute: () => settingsRoute,
    loader: undefined,
  } as never);
  const connectionsSettingsRoute = ConnectionsSettingsRoute.update({
    id: "/connections",
    path: "/connections",
    getParentRoute: () => settingsRoute,
    loader: undefined,
  } as never);
  const providersSettingsRoute = ProvidersSettingsRoute.update({
    id: "/providers",
    path: "/providers",
    getParentRoute: () => settingsRoute,
    loader: undefined,
  } as never);
  const workflowsRoute = WorkflowsRoute.update({
    id: "/workflows",
    path: "/workflows",
    getParentRoute: () => shellRoute,
    loader: undefined,
  } as never);
  const workRoute = WorkRoute.update({
    id: "/work",
    path: "/work",
    getParentRoute: () => shellRoute,
    // The real loader reads the Projects and starts the board's read, and the
    // cache already holds both.
    loader: undefined,
  } as never);
  const inboxRoute = InboxRoute.update({
    id: "/inbox",
    path: "/inbox",
    getParentRoute: () => shellRoute,
    // The real loader starts the list's first read through the route context's query client.
    // The screen reads the fake controller itself.
    loader: undefined,
  } as never);
  const fleetRoute = FleetRoute.update({
    id: "/fleet/",
    path: "/fleet/",
    getParentRoute: () => shellRoute,
    loader: undefined,
  } as never);
  const machineRoute = MachineRoute.update({
    id: "/fleet/$runnerId",
    path: "/fleet/$runnerId",
    getParentRoute: () => shellRoute,
    loader: undefined,
  } as never);
  const machineActivityRoute = MachineActivityRoute.update({
    id: "/fleet/$runnerId_/activity",
    path: "/fleet/$runnerId/activity",
    getParentRoute: () => shellRoute,
    loader: undefined,
  } as never);
  const openWorkflowRoute = OpenWorkflowRoute.update({
    id: "/$workflowId",
    path: "/$workflowId",
    getParentRoute: () => workflowsRoute,
    loader: undefined,
  } as never);
  const runRoute = RunRoute.update({
    id: "/runs/$runId",
    path: "/runs/$runId",
    getParentRoute: () => shellRoute,
    loader: undefined,
  } as never);
  const discussionsRoute = DiscussionsRoute.update({
    id: "/discussions",
    path: "/discussions",
    getParentRoute: () => shellRoute,
    loader: undefined,
  } as never);
  const openDiscussionRoute = OpenDiscussionRoute.update({
    id: "/$discussionId",
    path: "/$discussionId",
    getParentRoute: () => discussionsRoute,
    loader: undefined,
  } as never);
  const wikiRoute = WikiRoute.update({
    id: "/wiki",
    path: "/wiki",
    getParentRoute: () => shellRoute,
    loader: undefined,
  } as never);
  const openWikiPageRoute = OpenWikiPageRoute.update({
    id: "/$pageId",
    path: "/$pageId",
    getParentRoute: () => wikiRoute,
    loader: undefined,
  } as never);
  const notificationsRoute = NotificationsRoute.update({
    id: "/notifications",
    path: "/notifications",
    getParentRoute: () => shellRoute,
    loader: undefined,
  } as never);
  const routeTree = rootRoute.addChildren([
    connectedRoute.addChildren([
      shellRoute.addChildren([
        createRoute({ getParentRoute: () => shellRoute, path: "/", component: NewThreadScreen }),
        createRoute({
          getParentRoute: () => shellRoute,
          path: "threads/$sessionId",
          component: () =>
            openThreadId === undefined ? null : (
              <ThreadSpecimenPage key={openThreadId} sessionId={openThreadId} />
            ),
        }),
        createRoute({
          getParentRoute: () => shellRoute,
          path: "assistants/$assistantId",
          component: AssistantRoute,
        }),
        workflowsRoute.addChildren([openWorkflowRoute]),
        workRoute,
        inboxRoute,
        fleetRoute,
        machineRoute,
        machineActivityRoute,
        discussionsRoute.addChildren([openDiscussionRoute]),
        wikiRoute.addChildren([openWikiPageRoute]),
        notificationsRoute,
        runRoute,
        settingsRoute.addChildren([
          appearanceSettingsRoute,
          threadCardSettingsRoute,
          triageSettingsRoute,
          connectionsSettingsRoute,
          providersSettingsRoute,
          assistantsSettingsRoute,
          permissionProfilesSettingsRoute,
          permissionProfileSettingsRoute,
          skillsSettingsRoute,
          skillSettingsRoute,
        ]),
      ]),
    ]),
  ]);
  return createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [path] }),
  });
};

/**
 * Waits until the page holds an element that matches `selector`, checking
 * once a frame. Returns when it does, or after five seconds when it never
 * does, and leaves the failure to the check that follows.
 */
const waitForElement = async (selector: string): Promise<void> => {
  const deadline = performance.now() + 5000;
  while (document.querySelector(selector) === null && performance.now() < deadline) {
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
};

/**
 * Returns the selector of what Workflows draws last at `path`, the app's
 * address: the list's rows, or its empty line, at `/workflows`; and with a
 * workflow open, the Runs tab's rows or the timeline's bars, or their empty
 * line. The list and the Runs tab each draw their rows once they have
 * measured their height, after the first render, and the open workflow's
 * runs are measured after the list.
 */
const findWorkflowsDrawnSelector = (path: string): string => {
  if (!path.startsWith("/workflows/")) return ".table-row, .workflow-list-empty";
  return path.includes("runsView=timeline")
    ? ".open-pane .run-bar, .open-pane .lanes-empty"
    : ".open-pane .table-row, .open-pane .table-empty";
};

/**
 * Returns the selector of what the Fleet page draws last at `path`, the
 * app's address: a machine's card or row; on a machine's page, the Recent
 * section's last lines; on its Activity page, the first entry, which the
 * virtual list draws once it has measured its height.
 */
const findFleetDrawnSelector = (path: string): string => {
  if (path === "/fleet") return ".fleet-card, .fleet-row";
  return path.endsWith("/activity")
    ? ".machine-activity-row"
    : ".machine-page .machine-activity-row";
};

/** The selector of what the Inbox draws last: a row or an empty state, unless the fixture names another part. */
const INBOX_DRAWN_SELECTOR = ".ib-row, .ib-empty";

/** The selector of what the Work board draws last: a card, which the lanes draw after the first render. */
const WORK_DRAWN_SELECTOR = ".board-lanes .desk-card";

/**
 * Returns the selector of what Discussions or the Wiki draws last at `path`,
 * the app's address: the list's rows, or its empty line, unless the list is
 * hidden (`full=true`), and then the open Discussion's Posts or the open
 * page's body. The list draws its rows once it has measured its height,
 * after the first render, where the open Discussion or page draws at once.
 * `openPart` is the selector of the open one's last part.
 */
const findListDrawnSelector = (path: string, openPart: string): string =>
  path.includes("full=true") ? openPart : ".table-row, .column-row, .list-empty";

/** The part the open Discussion draws last: its Posts. */
const OPEN_DISCUSSION_PART = ".open-pane .posts";

/** The part the open wiki page draws last: its body. */
const OPEN_WIKI_PAGE_PART = ".open-pane .page-body";

/**
 * What the Notifications screen draws once it has read and its visit has read
 * the marker: the "Earlier" section, which the specimen's records always
 * fill, the empty line or the failure.
 */
const NOTIFICATIONS_DRAWN_SELECTOR =
  '.notif-col > .notif-sec[aria-label="Earlier"], .notif-col > .notif-empty';

/**
 * Returns the selector of what a run's page at `path` draws last: the
 * graph's nodes, or the timeline's axis ticks, which the timeline draws
 * once it has measured its axis, after the first render.
 */
const findRunDrawnSelector = (path: string): string =>
  path.includes("view=timeline") ? ".run-page .axis-tick" : ".run-page .node";

/**
 * Checks that the page drew the sidebar's thread rows, the transcript when
 * `screens` opens a thread, an assistant's settings when it opens Settings >
 * Assistants, the theme cards when it opens Settings > Appearance, a
 * Connection's row when it opens Settings > Connections, a
 * the list's rows or its empty line when it opens Workflows, a step
 * when it opens a run's page, and the start cards with the focus in the
 * message field when it opens a draft, and started no read. Fails with the keys of the
 * reads it started, or with what it did not draw, otherwise.
 */
const assertShellDrawn = (queryClient: QueryClient, screens: OpenScreens, path: string): void => {
  // A specimen may mark a read it keeps running on purpose, to draw what
  // the page shows while that read waits.
  const reads = queryClient
    .getQueryCache()
    .findAll({ fetchStatus: "fetching" })
    .filter((query) => !keptReadingHashes.has(query.queryHash));
  // The Inbox reads its pages and its open thing from the fixture's fake controller, which answers at once.
  if (reads.length > 0 && screens.inbox === undefined) {
    throw new Error(
      `The page read ${reads.map((query) => JSON.stringify(query.queryKey)).join(", ")} ` +
        "again. The specimen's query cache must hold every record it reads.",
    );
  }
  if (document.querySelector(".side-row") === null) {
    throw new Error("The sidebar drew no thread row. Check the page's console for the error.");
  }
  if (screens.thread !== undefined && document.querySelector(".tx-item") === null) {
    throw new Error("The thread screen drew no block. Check the page's console for the error.");
  }
  if (
    screens.assistantsSettings !== undefined &&
    document.querySelector(".assistant-record") === null
  ) {
    throw new Error(
      "Settings > Assistants drew no assistant's settings. Check the page's console for the error.",
    );
  }
  if (
    screens.permissionProfilesSettings !== undefined &&
    document.querySelector(".profile-list, .profile-record") === null
  ) {
    throw new Error(
      "Settings > Permission profiles drew no list and no profile. Check the page's console for the error.",
    );
  }
  if (
    screens.skillsSettings !== undefined &&
    document.querySelector(".skill-list, .skill-record") === null
  ) {
    throw new Error(
      "Settings > Skills drew no list and no skill. Check the page's console for the error.",
    );
  }
  if (
    screens.threadCardSettings !== undefined &&
    document.querySelector(".set-sec .toggle") === null
  ) {
    throw new Error(
      "Settings > Thread card drew no switch. Check the page's console for the error.",
    );
  }
  if (
    screens.triageSettings !== undefined &&
    document.querySelector('[aria-label="What triage uses"]') === null
  ) {
    throw new Error(
      "Settings > Triage drew nothing it uses. Check the page's console for the error.",
    );
  }
  if (screens.appearanceSettings !== undefined && document.querySelector(".themes") === null) {
    throw new Error(
      "Settings > Appearance drew no theme cards. Check the page's console for the error.",
    );
  }
  if (
    screens.providersSettings !== undefined &&
    document.querySelector(".pa-card, .pa-empty") === null
  ) {
    throw new Error(
      "Settings > Providers drew no account's card and no line saying there is none. Check the page's console for the error.",
    );
  }
  if (
    screens.workflows !== undefined &&
    document.querySelector(findWorkflowsDrawnSelector(path)) === null
  ) {
    throw new Error(
      "Workflows drew no row and no empty line. Check the page's console for the error.",
    );
  }
  if (
    screens.fleet !== undefined &&
    document.querySelector(findFleetDrawnSelector(path)) === null
  ) {
    throw new Error("Fleet drew no machine. Check the page's console for the error.");
  }
  if (screens.work !== undefined && document.querySelector(WORK_DRAWN_SELECTOR) === null) {
    throw new Error("Work drew no card. Check the page's console for the error.");
  }
  if (
    screens.discussions !== undefined &&
    document.querySelector(findListDrawnSelector(path, OPEN_DISCUSSION_PART)) === null
  ) {
    throw new Error(
      "Discussions drew no row and no empty line. Check the page's console for the error.",
    );
  }
  if (
    screens.wiki !== undefined &&
    document.querySelector(findListDrawnSelector(path, OPEN_WIKI_PAGE_PART)) === null
  ) {
    throw new Error(
      "The Wiki drew no row and no empty line. Check the page's console for the error.",
    );
  }
  if (screens.run !== undefined && document.querySelector(findRunDrawnSelector(path)) === null) {
    throw new Error("The run's page drew no step. Check the page's console for the error.");
  }
  if (screens.draft !== undefined) {
    if (document.querySelector(".start") === null) {
      throw new Error(
        "The draft screen drew no start card and no starter. Check the page's console for the error.",
      );
    }
    // The app's draft screen puts the focus in its message field as it opens,
    // and the book's draft does the same. The capture window is hidden and
    // never has the system's focus, so neither page draws the caret, and the
    // pixels cannot show whether the field has the focus. This check does.
    if (!(document.activeElement?.matches(".composer-input") ?? false)) {
      throw new Error(
        "The draft screen's message field does not have the focus, as it has in the app.",
      );
    }
  }
};

/**
 * Applies the URL's theme and draws the shell into `#root` from `records`,
 * with the app's address at `path`, and the records of each screen in
 * `screens`. A draft's picks, and a message in the composer of each thread in
 * `unsentThreadIds`, are written to their pending submissions before the
 * first render, as if the user had made them. Returns once the page is in the
 * document. Fails when the page has no `#root`, draws nothing, or tries to
 * read a record the cache does not hold.
 *
 * `pathOpenedAfterDrawn`, when given, is pushed to the address once the page
 * is drawn, as a click on a card would. Opening it that way leaves the board
 * where it is. An address that names a Task when the screen opens brings that
 * Task's card into view, which scrolls the board.
 */
async function mountShellSpecimen(
  records: SidebarRecords,
  path: string,
  screens: OpenScreens,
  unsentThreadIds: readonly string[] = [],
  pathOpenedAfterDrawn?: string,
): Promise<void> {
  applySheetAppearance();
  // The app loads the highlighter on the first code block, and draws the block plain until it
  // has. A specimen's pixels are compared, so its blocks are drawn coloured in their first render.
  await preloadHighlighter();
  const created = screens.providersSettings?.createdAccount;
  const catalog = screens.providersSettings?.catalog;
  const answerJson = (body: unknown): Promise<Response> =>
    Promise.resolve(
      new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } }),
    );
  const olderThreads = records.olderThreads;
  const fetchRecordsOnly: FetchLike =
    created !== undefined
      ? // The add-account sheet creates an account, and the page then reads the list again.
        // A model picker reads the account's catalog.
        (url, init) =>
          init?.method === "POST" && url.endsWith("/api/v1/provider-accounts")
            ? answerJson(created)
            : catalog !== undefined &&
                (init?.method ?? "GET") === "GET" &&
                url.endsWith(`/api/v1/provider-accounts/${catalog.providerAccountId}/catalog`)
              ? answerJson(catalog)
              : refuseRequest(url, init)
      : refuseRequest;
  // The palette's "Older threads" search is the one `session.query` with `text`.
  const fetchWithOlderThreads: FetchLike =
    olderThreads === undefined
      ? fetchRecordsOnly
      : (url, init) => {
          const address = new URL(url);
          return (init?.method ?? "GET") === "GET" &&
            address.pathname === "/api/v1/sessions" &&
            address.searchParams.has("text")
            ? answerJson({ items: olderThreads })
            : fetchRecordsOnly(url, init);
        };
  // The palette's other searches: the transcripts, the Tasks with `text`, and the Inbox's `find` read.
  const paletteSearch = records.paletteSearch;
  const fetchRecords: FetchLike =
    paletteSearch === undefined
      ? fetchWithOlderThreads
      : (url, init) => {
          const address = new URL(url);
          const isRead = (init?.method ?? "GET") === "GET";
          if (isRead && address.pathname === "/api/v1/transcripts")
            return answerJson({ items: paletteSearch.passages });
          if (isRead && address.pathname === "/api/v1/tasks" && address.searchParams.has("text"))
            return answerJson({ items: paletteSearch.tasks });
          if (
            init?.method === "POST" &&
            address.pathname === "/api/v1/external-entities/inbox/query"
          )
            return answerJson({ mode: "find", things: paletteSearch.things, offerSets: {} });
          return fetchWithOlderThreads(url, init);
        };
  const inbox = screens.inbox;
  const fetchWithInbox: FetchLike =
    inbox === undefined
      ? fetchRecords
      : async (url, init) => {
          // The Inbox reads its pages, the values of a field and the pane's thing from the fake controller.
          if (init?.method === "POST" && url.endsWith("/api/v1/external-entities/inbox/query")) {
            // The body may arrive as a stream, so it is read the way the controller reads it.
            const query = JSON.parse(await new Request(url, init).text()) as InboxQuery;
            const answer = inbox.answer(query);
            return answer === "never" ? new Promise(() => undefined) : answerJson(answer);
          }
          if (
            init?.method === "POST" &&
            url.endsWith("/api/v1/external-entities/inbox/group") &&
            inbox.answerGroup !== undefined
          ) {
            const query = JSON.parse(await new Request(url, init).text()) as InboxGroupQuery;
            return answerJson(inbox.answerGroup(query));
          }
          if (init?.method === "POST" && url.endsWith("/api/v1/external-entities/inbox/values")) {
            const query = JSON.parse(await new Request(url, init).text()) as InboxValueQuery;
            return answerJson(inbox.answerValues(query));
          }
          // The start-thread dialog matches its things to a Project, then starts the thread.
          if (init?.method === "POST" && inbox.threadStart !== undefined) {
            if (url.endsWith("/api/v1/external-entities/match-project")) {
              const { ids } = JSON.parse(await new Request(url, init).text()) as {
                ids: readonly string[];
              };
              return answerJson(inbox.threadStart.matchProject(ids));
            }
            if (url.endsWith("/api/v1/sessions"))
              return answerJson(inbox.threadStart.started.session);
          }
          // The cards under a message that carried context are read together, from the fixture things.
          if (init?.method === "POST" && url.endsWith("/api/v1/external-entities/cards")) {
            const { ids } = JSON.parse(await new Request(url, init).text()) as {
              ids: readonly string[];
            };
            const cards = ids.flatMap((id) => {
              const detail = inbox.details.get(id);
              return detail === undefined
                ? []
                : [
                    {
                      id,
                      ref: detail.ref,
                      kind: detail.kind,
                      noun: detail.noun,
                      card: detail.card,
                      identifier: detail.identifier,
                      title: detail.title,
                      ...(detail.status === undefined ? {} : { status: detail.status }),
                      face: detail.face ?? null,
                      restricted: false,
                    },
                  ];
            });
            return answerJson({ cards });
          }
          const isRead = (init?.method ?? "GET") === "GET";
          // The pane reads what the source shows of the open thing, and the open ask whole.
          const blocksPath = /\/api\/v1\/external-entities\/([^/]+)\/blocks$/.exec(url);
          if (isRead && blocksPath !== null) {
            const blocks = inbox.blocks.get(blocksPath[1]!) ?? { blocks: [] };
            return blocks === "fails"
              ? new Response(
                  JSON.stringify({ _tag: "Internal", message: "The source did not answer." }),
                  { status: 500, headers: { "content-type": "application/json" } },
                )
              : answerJson(blocks);
          }
          const signal = isRead
            ? inbox.signals.get(url.slice(url.lastIndexOf("/") + 1))
            : undefined;
          if (signal !== undefined && url.includes("/api/v1/signals/")) return answerJson(signal);
          const detail = inbox.details.get(url.slice(url.lastIndexOf("/") + 1));
          return isRead && url.includes("/api/v1/external-entities/") && detail !== undefined
            ? answerJson(detail)
            : fetchRecords(url, init);
        };
  // A Changes tab reads its checkout's list each time it opens, and each file's diff, from the
  // fake controller.
  const changes = screens.thread?.changes;
  const fetchWithChanges: FetchLike =
    changes === undefined
      ? fetchWithInbox
      : (url, init) => {
          const address = new URL(url);
          const base = `/api/v1/workspaces/${changes.workspaceId}`;
          if (address.pathname === `${base}/changes`) return answerJson(changes.changes);
          if (address.pathname === `${base}/file-diff`) {
            const path = address.searchParams.get("path");
            const diff = changes.diffs.find((each) => each.path === path);
            if (diff !== undefined) return answerJson(diff);
          }
          if (address.pathname === `${base}/file-diffs`) {
            return new Request(url, init).text().then((body) => {
              const { paths } = JSON.parse(body) as { readonly paths: readonly string[] };
              return answerJson({
                results: paths.map((path) => {
                  const file = changes.diffs.find((each) => each.path === path);
                  return file === undefined
                    ? { _tag: "failed", path, message: "It did not change in this scope." }
                    : { _tag: "read", file };
                }),
              });
            });
          }
          return fetchWithInbox(url, init);
        };
  // An Entity tab and the Changes overlay read what a linked thing's source shows.
  const entityReads = screens.thread?.entityReads;
  const fetchWithEntities: FetchLike =
    entityReads === undefined
      ? fetchWithChanges
      : (url, init) => {
          const read =
            /\/api\/v1\/external-entities\/([^/]+)\/(blocks|changes|review-threads)$/.exec(
              new URL(url).pathname,
            );
          const records = read === null ? undefined : entityReads.get(read[1]!);
          const answer =
            read === null || records === undefined
              ? undefined
              : read[2] === "blocks"
                ? records.blocks
                : read[2] === "changes"
                  ? records.changes
                  : records.threads;
          if (answer === "rate-limited") {
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  error: {
                    code: "invalid_state",
                    message: "Sentry asked to wait 40 seconds before it is read again.",
                    details: { reason: "rate-limited" },
                  },
                }),
                { status: 409, headers: { "content-type": "application/json" } },
              ),
            );
          }
          return answer === undefined ? fetchWithChanges(url, init) : answerJson(answer);
        };
  // An open step reads the images it returned, by attachment id.
  const toolImages = screens.thread?.toolImages;
  const fetchWithToolImages: FetchLike =
    toolImages === undefined
      ? fetchWithEntities
      : (url, init) => {
          const read = /\/api\/v1\/attachments\/([^/]+)\/content$/.exec(new URL(url).pathname);
          const image = read === null ? undefined : toolImages.get(read[1]!);
          if (image === undefined) return fetchWithEntities(url, init);
          return image === null
            ? Promise.resolve(
                new Response(
                  JSON.stringify({
                    error: { code: "internal", message: "The image file could not be read." },
                  }),
                  { status: 500, headers: { "content-type": "application/json" } },
                ),
              )
            : fetch(image);
        };
  const cleanupAnswers = screens.fleet?.cleanupAnswers;
  const cleanupSession =
    cleanupAnswers === undefined ? undefined : createCleanupSession(cleanupAnswers);
  // The Notifications screen writes its visit's marker, and its reads fail on the failing screen.
  const notifications = screens.notifications;
  const fetchWithNotifications: FetchLike =
    notifications === undefined
      ? fetchWithToolImages
      : (url, init) => {
          const address = new URL(url);
          // The visit reads the marker, then writes its own; both answer the seeded settings.
          if (address.pathname === "/api/v1/settings") {
            return answerJson(queryClient.getQueryData(settingsQuery(client).queryKey));
          }
          if (notifications.failure !== undefined && address.pathname === "/api/v1/notifications") {
            return Promise.resolve(
              new Response(
                JSON.stringify({ error: { code: "internal", message: notifications.failure } }),
                { status: 500, headers: { "content-type": "application/json" } },
              ),
            );
          }
          return fetchWithToolImages(url, init);
        };
  const client = createClient({
    baseUrl: CONTROLLER_URL,
    fetch: (url, init) => cleanupSession?.answer(url, init) ?? fetchWithNotifications(url, init),
  });
  const queryClient = createQueryClient();
  seedQueryCache(queryClient, client, records, screens);
  const pendingSubmissions = createPendingSubmissions();
  if (screens.draft !== undefined) {
    const key = buildDraftKey(screens.draft.projectId, null);
    pendingSubmissions.writePicks(key, screens.draft.picks);
    if (screens.draft.failure !== undefined) {
      pendingSubmissions.recordFailure(key, screens.draft.failure);
    }
  }
  for (const sessionId of unsentThreadIds) {
    pendingSubmissions.writeText(sessionId, "Also check the alt text on the gallery page");
  }
  const router = buildRouter(
    client,
    queryClient,
    pendingSubmissions,
    path,
    screens.thread?.session.id,
    // The artifact frame is served by the specimen server (scripts/sheet-server.ts).
    screens.thread?.artifacts === undefined ? CONTROLLER_URL : location.origin,
    screens.inbox?.isOffline === true ? OFFLINE_LIVE : SILENT_LIVE,
  );
  await router.load();

  const root = document.getElementById("root");
  if (root === null) throw new Error("The shell specimen's page is missing #root.");
  flushSync(() => {
    createRoot(root).render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
  });
  // The starters, which a draft shows in a project with no planned task, load
  // the first time they show, so they arrive after the first render.
  if (screens.draft !== undefined) await waitForElement(".start");
  if (screens.workflows !== undefined) {
    await waitForElement(findWorkflowsDrawnSelector(path));
  }
  if (screens.fleet !== undefined) await waitForElement(findFleetDrawnSelector(path));
  if (screens.work !== undefined) await waitForElement(WORK_DRAWN_SELECTOR);
  if (screens.inbox !== undefined) {
    await waitForElement(screens.inbox.drawn ?? INBOX_DRAWN_SELECTOR);
  }
  if (screens.discussions !== undefined) {
    await waitForElement(findListDrawnSelector(path, OPEN_DISCUSSION_PART));
  }
  if (screens.wiki !== undefined) {
    await waitForElement(findListDrawnSelector(path, OPEN_WIKI_PAGE_PART));
  }
  if (screens.notifications !== undefined) {
    await waitForElement(NOTIFICATIONS_DRAWN_SELECTOR);
    // The empty screen draws before the visit's read of the marker ends.
    const deadline = performance.now() + 5000;
    while (
      queryClient.isFetching({ queryKey: settingsQuery(client).queryKey }) > 0 &&
      performance.now() < deadline
    ) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
  }
  if (screens.run !== undefined) await waitForElement(findRunDrawnSelector(path));
  assertShellDrawn(queryClient, screens, path);
  if (pathOpenedAfterDrawn !== undefined) router.history.push(pathOpenedAfterDrawn);
}

/**
 * Applies the URL's theme and draws the shell into `#root`, from `records`,
 * with the app's address at `path`: `/threads/<id>` to select a thread in the
 * sidebar, where the screen stays empty, or `/` for a Draft Thread in no
 * project, which the sidebar draws as a row and the screen as the app does.
 * The composer of each thread in `unsentThreadIds` holds an unsent message.
 * Returns once the sidebar is in the document. Fails when the page has no
 * `#root`, the sidebar draws no row, or it tries to read a record the cache
 * does not hold.
 */
export async function mountSidebarSpecimen(
  records: SidebarRecords,
  path: string,
  unsentThreadIds: readonly string[] = [],
): Promise<void> {
  await mountShellSpecimen(records, path, {}, unsentThreadIds);
}

/**
 * Applies the URL's theme and draws the shell into `#root` from `records`,
 * with `thread` open: the sidebar shows it selected, and the main pane shows
 * the app's real thread screen. Returns once the transcript is in the
 * document. Fails when the page has no `#root`, draws no sidebar row or no
 * block, or tries to read a record the cache does not hold.
 */
export async function mountThreadSpecimen(
  records: SidebarRecords,
  thread: ThreadScreenRecords,
): Promise<void> {
  await mountShellSpecimen(records, `/threads/${thread.session.id}`, { thread });
}

/**
 * Applies the URL's theme and draws the shell into `#root` from `records`,
 * with the Draft Thread of `draft` open: the sidebar draws it as a row, and
 * the main pane shows the app's real draft screen, with `draft`'s picks made
 * and its project's start cards, or the starters when `draft` has no planned
 * task, and the focus in the message field, as the app puts it there.
 * Returns once the cards are in the document. Fails when the page has no
 * `#root`, draws no sidebar row or no card, leaves
 * the message field without the focus, or tries to read a record the cache
 * does not hold.
 */
export async function mountDraftSpecimen(
  records: SidebarRecords,
  draft: DraftScreenRecords,
): Promise<void> {
  for (const entry of draft.recent ?? []) rememberRecentModel(CONTROLLER_URL, entry);
  await mountShellSpecimen(records, `/?project=${draft.projectId}`, { draft });
}

/**
 * Applies the URL's theme and draws the shell into `#root` from `records`,
 * with Settings > Assistants open at `path`, such as
 * `/settings/assistants?assistant=<id>`: the main pane shows the app's real
 * Settings frame and Assistants section, which read the permission profiles
 * from `settings`. Returns once the section is in the document. Fails when
 * the page has no `#root`, draws no sidebar row or no assistant's settings,
 * or tries to read a record the cache does not hold.
 */
export async function mountAssistantsSettingsSpecimen(
  records: SidebarRecords,
  path: string,
  settings: AssistantsSettingsRecords,
): Promise<void> {
  await mountShellSpecimen(records, path, { assistantsSettings: settings });
}

/**
 * Applies the URL's theme and draws the shell into `#root` from `records`,
 * with Settings > Permission profiles open at `path`:
 * `/settings/permission-profiles` for the list, or
 * `/settings/permission-profiles/<id>` for one profile's page. The main pane
 * shows the app's real Settings frame and section, which read the profiles
 * and the agents from `settings`. Returns once the list or the profile is in
 * the document. Fails when the page has no `#root`, draws no sidebar row, no
 * list and no profile, or tries to read a record the cache does not hold.
 */
export async function mountPermissionProfilesSettingsSpecimen(
  records: SidebarRecords,
  path: string,
  settings: PermissionProfilesSettingsRecords,
): Promise<void> {
  await mountShellSpecimen(records, path, { permissionProfilesSettings: settings });
}

/**
 * Applies the URL's theme and draws the shell into `#root` from `records`,
 * with Settings > Skills open at `path`: `/settings/skills` for the list, or
 * `/settings/skills/<name>` for one skill's page. The main pane shows the
 * app's real Settings frame and section, which read the skills, their
 * pages and their diffs from `settings`. Returns once the list or the skill
 * is in the document. Fails when the page has no `#root`, draws no sidebar
 * row, no list and no skill, or tries to read a record the cache does not
 * hold.
 */
export async function mountSkillsSettingsSpecimen(
  records: SidebarRecords,
  path: string,
  settings: SkillsSettingsRecords,
): Promise<void> {
  await mountShellSpecimen(records, path, { skillsSettings: settings });
}

/**
 * Applies the URL's theme and draws the shell into `#root` from `records`,
 * with Settings > Appearance open: the main pane shows the app's real
 * Settings frame and Appearance section, with the Appearance's defaults, and
 * the Settings list reads the Connections from `settings`.
 * Returns once the theme cards are in the document. Fails when the page has
 * no `#root`, draws no sidebar row or no theme card, or tries to read a
 * record the cache does not hold.
 */
export async function mountAppearanceSettingsSpecimen(
  records: SidebarRecords,
  settings: AppearanceSettingsRecords,
): Promise<void> {
  await mountShellSpecimen(records, "/settings/appearance", { appearanceSettings: settings });
}

/**
 * Applies the URL's theme and draws the shell into `#root` from `records`,
 * with Settings > Thread card open: the main pane shows the app's real
 * Settings frame and section, which list the kinds of `records`' plugins,
 * with `settings`' saved hidden kinds. Returns once a switch is in the
 * document. Fails when the page has no `#root`, draws no sidebar row or no
 * switch, or tries to read a record the cache does not hold.
 */
export async function mountThreadCardSettingsSpecimen(
  records: SidebarRecords,
  settings: ThreadCardSettingsRecords,
): Promise<void> {
  await mountShellSpecimen(records, "/settings/thread-card", { threadCardSettings: settings });
}

/**
 * Applies the URL's theme and draws the shell into `#root` from `records`,
 * with Settings > Triage open: the main pane shows the app's real Settings
 * frame and Triage section, drawn from `settings`. Returns once what triage
 * uses is in the document. Fails when the page has no `#root`, draws no
 * sidebar row or nothing triage uses, or tries to read a record the cache
 * does not hold.
 */
export async function mountTriageSettingsSpecimen(
  records: SidebarRecords,
  settings: TriageSettingsRecords,
): Promise<void> {
  await mountShellSpecimen(records, "/settings/triage", { triageSettings: settings });
}

/**
 * Applies the URL's theme and draws the shell into `#root` from `records`,
 * with Settings > Providers open: the main pane shows the app's real
 * Settings frame and Providers section, with the accounts, the machines and
 * the plugins of `records`. Returns once the accounts' cards are in the
 * document. Fails when the page has no `#root`, draws no sidebar row or no
 * account's card, or tries to read a record the cache does not hold.
 */
export async function mountProvidersSettingsSpecimen(
  records: SidebarRecords,
  settings: ProvidersSettingsRecords,
): Promise<void> {
  await mountShellSpecimen(records, "/settings/providers", { providersSettings: settings });
}

/**
 * Applies the URL's theme and draws the shell into `#root` from `records`,
 * with Workflows open: the main pane shows the app's real workflow list,
 * built from `workflows`, at the width `view` names, as the book's `?view=`
 * names it:
 *
 * - `table`: no workflow is open, and the list fills the pane;
 * - `split`: Ship release is open beside the list, drawn as a column;
 * - `full`: Ship release fills the pane, and the list is hidden.
 *
 * An open workflow shows its Runs tab as a list, or as a timeline of today
 * when `runsView` is `timeline`. Returns once the list's rows, or the Runs
 * tab's, are in the document. Fails when the page has no `#root`, draws no
 * sidebar row and none of those rows, or tries to read a record the cache
 * does not hold.
 */
export async function mountWorkflowsSpecimen(
  records: SidebarRecords,
  workflows: WorkflowsRecords,
  view: "table" | "split" | "full",
  runsView: "list" | "timeline",
): Promise<void> {
  const search = new URLSearchParams();
  if (view === "full") search.set("full", "true");
  if (runsView === "timeline") search.set("runsView", "timeline");
  const path =
    view === "table"
      ? "/workflows"
      : `/workflows/${workflows.openWorkflow.workflow.id}` +
        (search.size === 0 ? "" : `?${search.toString()}`);
  await mountShellSpecimen(records, path, { workflows });
}

/**
 * Applies the URL's theme and draws the shell into `#root` from `records`,
 * with the Work board open: the main pane shows the app's real Work screen,
 * drawn from the board of `work`, with the lanes of `work.foldedLaneIds`
 * folded and the Initiative rows of `work.openedInitiativeIds` opened, as if
 * the user had done both, and the details of `openTaskId` open
 * beside it when one is given (`work.details` holds what they read), and the
 * choices of `view` laid over the default view. Returns
 * once a card is in the document. Fails when the page has no `#root`, draws no sidebar row and no
 * card, or tries to read a record the cache does not hold.
 */
export async function mountWorkSpecimen(
  records: SidebarRecords,
  work: WorkRecords,
  openTaskId?: string,
  view?: Partial<SavedWorkView>,
): Promise<void> {
  writeSavedWorkView(buildWorkViewKey(CONTROLLER_URL, records.user.username), {
    ...EMPTY_WORK_VIEW,
    foldedLaneIds: work.foldedLaneIds,
    openedInitiativeIds: work.openedInitiativeIds ?? [],
    ...view,
  });
  await mountShellSpecimen(
    records,
    "/work",
    { work },
    [],
    openTaskId === undefined ? undefined : `/work?task=${openTaskId}`,
  );
}

/**
 * Applies the URL's theme and draws the shell into `#root` from `records`,
 * with the Inbox open: the main pane shows the app's real Inbox screen, over
 * the fake controller `inbox` holds. `inbox.windowWidth` is written to
 * `data-window-width` on the page, for the capture script to size the window
 * to, and `inbox.paneWidth` is the width stored for the pane. Returns once a row, an empty state or the
 * loading shapes are in the document. Fails when the page has no `#root`, or
 * tries to read a record the fixture does not hold.
 */
export async function mountInboxSpecimen(
  records: SidebarRecords,
  inbox: InboxRecords,
): Promise<void> {
  if (inbox.paneWidth !== undefined) {
    localStorage.setItem("hercule.inbox.pane-width", String(inbox.paneWidth));
  }
  // The shell is as wide as the window (`100vw`), so the capture script sizes the window.
  if (inbox.windowWidth !== undefined) {
    document.documentElement.dataset.windowWidth = String(inbox.windowWidth);
  }
  await mountShellSpecimen(records, "/inbox", { inbox });
}

/**
 * Applies the URL's theme and draws the shell into `#root` from `records`,
 * with Fleet open at `path`: `/fleet` for the Fleet page, or `/fleet/<id>`
 * for the page of the machine with that id. The main pane shows the app's
 * real page, drawn from the machines in `records` and the sessions,
 * harnesses and controller of `fleet`. Returns once a machine's card or row,
 * or the machine page's Software rows, are in the document. Fails when the
 * page has no `#root`, draws no sidebar row and no machine, or tries to read
 * a record the cache does not hold.
 */
export async function mountFleetSpecimen(
  records: SidebarRecords,
  fleet: FleetRecords,
  path: string,
): Promise<void> {
  await mountShellSpecimen(records, path, { fleet });
}

/**
 * Applies the URL's theme and draws the shell into `#root` from `records`,
 * with the page of `run` open: the main pane shows the app's real run page,
 * with its steps as a graph, or on a timeline when `stepsView` is
 * `timeline`. Returns once the graph's nodes, or the timeline's ticks, are
 * in the document. Fails when the page has no `#root`, draws no sidebar row
 * and no step, or tries to read a record the cache does not hold.
 */
export async function mountRunSpecimen(
  records: SidebarRecords,
  run: RunScreenRecords,
  stepsView: "graph" | "timeline",
): Promise<void> {
  const path = `/runs/${run.records.run.id}` + (stepsView === "timeline" ? "?view=timeline" : "");
  await mountShellSpecimen(records, path, { run });
}

/**
 * Applies the URL's theme and draws the shell into `#root` from `records`,
 * with Discussions open: the main pane shows the app's real Discussion list,
 * built from `discussions`, at the width `view` names, as the book's `?view=`
 * names it:
 *
 * - `table`: no Discussion is open, and the list fills the pane;
 * - `split`: the open Discussion is beside the list, drawn as a column;
 * - `full`: the open Discussion fills the pane, and the list is hidden.
 *
 * Returns once the list's rows, or the open Discussion's Posts, are in the
 * document. Fails when the page has no `#root`, draws no sidebar row and none
 * of those, or tries to read a record the cache does not hold.
 */
export async function mountDiscussionsSpecimen(
  records: SidebarRecords,
  discussions: DiscussionsRecords,
  view: "table" | "split" | "full",
): Promise<void> {
  const path =
    view === "table"
      ? "/discussions"
      : `/discussions/${discussions.openDiscussion.discussion.id}` +
        (view === "full" ? "?full=true" : "");
  await mountShellSpecimen(records, path, { discussions });
}

/**
 * Applies the URL's theme and draws the shell into `#root` from `records`,
 * with the Wiki open: the main pane shows the app's real page list, built
 * from `wiki`, at the width `view` names, as `mountDiscussionsSpecimen`'s
 * views are. The open page is "Checkout architecture", as of its older
 * revision when `olderRevision` is true. Returns once the list's rows, or the
 * open page's body, are in the document. Fails when the page has no `#root`,
 * draws no sidebar row and none of those, or tries to read a record the cache
 * does not hold.
 */
export async function mountWikiSpecimen(
  records: SidebarRecords,
  wiki: WikiRecords,
  view: "table" | "split" | "full",
  olderRevision: boolean,
): Promise<void> {
  const search = new URLSearchParams();
  if (view === "full") search.set("full", "true");
  if (olderRevision) search.set("revision", String(wiki.olderRevisionNumber));
  const path =
    view === "table"
      ? "/wiki"
      : `/wiki/${wiki.openPage.page.id}` + (search.size === 0 ? "" : `?${search.toString()}`);
  await mountShellSpecimen(records, path, { wiki });
}

/**
 * Applies the URL's theme and draws the shell into `#root` from `records`,
 * with Notifications open, built from `notifications`. Returns once a
 * section, the empty line or the failure is in the document. Fails when the
 * page has no `#root`, draws none of those, or tries to read a record the
 * cache does not hold.
 */
export async function mountNotificationsSpecimen(
  records: SidebarRecords,
  notifications: NotificationsRecords,
): Promise<void> {
  await mountShellSpecimen(records, "/notifications", { notifications });
}
