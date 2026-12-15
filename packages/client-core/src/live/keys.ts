/**
 * The query keys every read is cached under, and the keys a live push
 * invalidates.
 *
 * A key is a plain array, so this package can build keys without depending on
 * TanStack: the web app passes them straight to its query client. The key
 * builders and the push mapping live together because they must agree: a push
 * lists records, and the mapping must return the keys those records are cached
 * under. If the two were written apart they would drift, and the only symptom
 * would be a screen that silently stops updating.
 */
import type {
  Invalidate,
  MutableLiveTopic,
  NotificationFilter,
  RunFilter,
  Runner,
  SessionFilter,
  SignalFilter,
  SkillsPreviewFilter,
  TaskFilter,
} from "@hercule/contract";
import type { RunnerMetricsScope } from "../fleet/metrics-history";
import type { BranchSearch } from "../threads/branch-menu";
import { listLoopbackEndpoints } from "../local-runner";

/** A cache key. This package does not read it; the app's query client does. */
export type LiveQueryKey = ReadonlyArray<unknown>;

/**
 * The key builder for every read the app makes. The argument of a list or
 * record key is optional: without it, the key is a prefix that matches every
 * variant of that read at once, which is what an invalidation needs.
 */
export const queryKeys = {
  setup: (): LiveQueryKey => ["setup"],
  settings: (): LiveQueryKey => ["settings"],
  /** Not a live topic: the signed-in user's name never changes, since no operation renames a user. */
  user: (): LiveQueryKey => ["user"],
  tasks: (filter?: TaskFilter): LiveQueryKey =>
    filter === undefined ? ["tasks"] : ["tasks", filter],
  task: (id?: string): LiveQueryKey => (id === undefined ? ["task"] : ["task", id]),
  /**
   * The Work board's one read. It sits under the Tasks' key, so every ordinary
   * `task` push reads it again. A `derived` `task` push reads only this key
   * (see `buildQueryKeys`).
   */
  workBoard: (): LiveQueryKey => [...queryKeys.tasks(), "board"],
  /**
   * Whether any live Task has a failed run (`task.readAttention`), which the
   * sidebar draws as a dot on every screen. It sits under the Tasks' key, so
   * every ordinary `task` push reads it again. A `derived` `task` push does not:
   * the controller sends a plain push whenever a failure starts or ends.
   */
  taskAttention: (): LiveQueryKey => [...queryKeys.tasks(), "attention"],
  /**
   * What the details pane of one Task draws (`task.readDetail`). It sits under
   * `task(id)`, so an ordinary `task` push reads it again with the Task's
   * record. A `derived` `task` push names it too (see `buildQueryKeys`),
   * because a derived push is the one that a summary, a Thread or a run
   * causes, and the pane shows all three.
   */
  taskDetail: (id: string): LiveQueryKey => [...queryKeys.task(id), "detail"],
  /**
   * What `task.checkMerge` answers for one pair: whether the Task `sourceId`
   * could be merged into the Task `intoTaskId`. Without ids, the prefix of
   * every pair. Every `task` push, derived ones too, marks it out of date
   * (see `buildQueryKeys`): a blocker removed or added anywhere changes the
   * answer, and the push does not say which pair. The reads are made by
   * pointing at a card and have no screen watching them, so marking them
   * costs no request: the pair is asked again when it is next pointed at.
   */
  mergeCheck: (sourceId?: string, intoTaskId?: string): LiveQueryKey =>
    sourceId === undefined || intoTaskId === undefined
      ? ["mergeCheck"]
      : ["mergeCheck", sourceId, intoTaskId],
  /**
   * The Inbox's page reads (`externalEntity.queryInbox`). With a query, the
   * key of that query's pages; without one, the prefix of every page read,
   * which is what a push invalidates. Live topics: `externalEntity` reads it
   * again on every push, and `task`, `signal`, `connection` and `plugin` too,
   * because each can move a thing in or out, or change what a row shows (see
   * `buildQueryKeys`).
   */
  inbox: (query?: unknown): LiveQueryKey => (query === undefined ? ["inbox"] : ["inbox", query]),
  /**
   * The Inbox's counts alone (`externalEntity.countInbox`), which the sidebar
   * reads on every screen. It is apart from `inbox()` because the shell
   * holds this read while the Inbox is not open, and the two are read again
   * for the same pushes.
   */
  inboxCount: (): LiveQueryKey => ["inbox-count"],
  /**
   * What the Inbox's rail draws (`externalEntity.readInboxOutline`). It is
   * inside the `inbox()` prefix on purpose: every push that reads the pages
   * again reads the outline again, and only the Inbox screen holds it.
   */
  inboxOutline: (): LiveQueryKey => ["inbox", "outline"],
  /**
   * One External Entity (`externalEntity.read`), as an open pane draws it;
   * without the id, the prefix of every entity read. Live topics: every
   * `externalEntity`, `connection` and `plugin` push reads the prefix, and a
   * plain `task` push and a `signal` push too (a pane draws the entity's
   * signals; see `buildQueryKeys`). The prefix and not one id, because a pane
   * embeds its parents' records.
   */
  externalEntity: (id?: string): LiveQueryKey =>
    id === undefined ? ["external-entity"] : ["external-entity", id],
  /**
   * The External Entities one Task links (`externalEntity.listForTask`), which
   * a thread's card draws. It sits under `externalEntity()`, so every push
   * that reads that prefix reads it again: an `externalEntity` push (a linked
   * thing's status), and a plain `task` push (a link made or removed).
   */
  taskLinkedEntities: (taskId: string): LiveQueryKey => ["external-entity", "task", taskId],
  /**
   * The light cards of the things a message carried as context
   * (`externalEntity.readCards`), one read per message, keyed by its ids in the
   * order asked. Its own prefix, not under `externalEntity()`: a `task` or
   * `signal` push reads that prefix and can change nothing a card shows, which
   * is title, status, the face's values and whether the user can read the
   * thing. Live topics: exactly the ones of `ENTITY_SOURCE_KEYS`
   * (`externalEntity` for the values, `connection` for access, `plugin` for
   * face declarations).
   */
  entityCards: (ids?: ReadonlyArray<string>): LiveQueryKey =>
    ids === undefined ? ["entity-cards"] : ["entity-cards", ids],
  /**
   * Every suggestion list of the Add sheet (`externalEntity.listSuggestions`).
   * Live topics: `externalEntity` and a plain `task` push, which can give an
   * entity a live Task or take it away. A search of the source is not keyed
   * here: a poll cannot change what the source answers.
   */
  entitySuggestions: (): LiveQueryKey => ["entity-suggestions"],
  /**
   * The open Initiatives, every page (`initiative.query`). Live topic:
   * `initiative`. Work reads it beside the board; it is not shell data.
   */
  initiatives: (): LiveQueryKey => ["initiatives"],
  projects: (): LiveQueryKey => ["projects"],
  /**
   * One project read by its id. It sits under the `projects` prefix, so
   * invalidating the list reads the project again too.
   */
  project: (id: string): LiveQueryKey => ["projects", id],
  /**
   * No live topic yet: a resource changed elsewhere, such as from the CLI,
   * shows up on the next read.
   */
  resources: (): LiveQueryKey => ["resources"],
  /**
   * An assistant's memory: with `name`, one document; with the assistant's id
   * alone, its index, the list `memory.list` returns; with neither, the
   * prefix of every assistant's. The index's key is the prefix of its
   * documents' keys, so one invalidation after a write or a delete reads the
   * index and every document of that assistant again.
   *
   * No live topic yet: an assistant's write shows up on the next read.
   */
  memory: (assistantId?: string, name?: string): LiveQueryKey =>
    assistantId === undefined
      ? ["memory"]
      : name === undefined
        ? ["memory", assistantId]
        : ["memory", assistantId, name],
  workspaces: (): LiveQueryKey => ["workspaces"],
  workspace: (id?: string): LiveQueryKey => (id === undefined ? ["workspace"] : ["workspace", id]),
  /**
   * A checkout's Changed Files under one Diff Scope (`keyDiffScope`, or
   * `default` for the checkout's default scope), read from its runner on
   * demand. It sits outside the `workspace` prefix on purpose: a workspace
   * push never reads it again. The Changes surface reads it again after the
   * thread edits a file, and on Refresh (spec 17 §Change views).
   */
  workspaceChanges: (workspaceId: string, checkoutId: string, scopeKey: string): LiveQueryKey => [
    "workspace-changes",
    workspaceId,
    checkoutId,
    scopeKey,
  ],
  /** One Changed File's File Diff, kept like `workspaceChanges` and outside its key. */
  workspaceFileDiff: (
    workspaceId: string,
    checkoutId: string,
    scopeKey: string,
    path: string,
  ): LiveQueryKey => ["workspace-file-diff", workspaceId, checkoutId, scopeKey, path],
  connections: (): LiveQueryKey => ["connections"],
  /**
   * The Ignore Rules, with what each caught. Not a live topic: Settings >
   * Signals reads the list each time it opens, and after a delete.
   */
  ignoreRules: (): LiveQueryKey => ["ignore-rules"],
  /**
   * The events each Connection received in the last 24 hours. Not a live
   * topic: Settings > Connections reads the counts each time it opens.
   */
  eventCounts: (): LiveQueryKey => ["event-counts"],
  connection: (id?: string): LiveQueryKey =>
    id === undefined ? ["connection"] : ["connection", id],
  /**
   * The choices one config field of a connection loads from the account. Not a
   * live topic, and kept out of the `connection` prefix on purpose: the account
   * changes without telling Hercule, so a form reads them each time it opens,
   * and a connection push must not load them again while the user picks.
   */
  connectionChoices: (connectionId: string, field: string): LiveQueryKey => [
    "connection-choices",
    connectionId,
    field,
  ],
  runners: (): LiveQueryKey => ["runners"],
  runner: (id?: string): LiveQueryKey => (id === undefined ? ["runner"] : ["runner", id]),
  /**
   * One history of Runner Metrics a Fleet screen holds, keyed by its scope.
   *
   * The `runnerMetrics` topic maps to no key here, on purpose. A push says a
   * row was written, and the screens that draw metrics decide what to read on
   * it: each history is read again from the start of its newest point, or at
   * most once an hour. Its key is also outside the `runner` prefix: a push on
   * `runner` must not read any history.
   */
  runnerMetrics: (scope: RunnerMetricsScope): LiveQueryKey => ["runnerMetrics", scope],
  /**
   * A filtered listing is keyed on its filter, such as:
   *
   * - one runner's sessions, for its page;
   * - one run's sessions, the ones its agent steps started, for the run's page;
   * - `{ kind: "thread" }`, every Thread and no Agent's session, for the
   *   desktop app's sidebar;
   * - `{ kind: ["agent", "run", "assistant"], status: LIVE_SESSION_STATUSES,
   *   archived: false }`, the live sessions an Agent spawned that are not
   *   archived, which the desktop app's "From runs" and the Office read.
   *
   * Every variant keeps the `sessions` prefix, so a `session` push
   * invalidates them all.
   */
  sessions: (filter?: typeof SessionFilter.Type): LiveQueryKey =>
    filter === undefined ? ["sessions"] : ["sessions", filter],
  /**
   * The skills a started session has, for the composer's skill lists. Not a
   * live topic, and kept out of the `session` prefix on purpose: a `session`
   * push comes with every turn, and each read of this key makes the
   * controller ask the runner to scan the checkouts on its disk. The
   * composer reads it again each time a list opens instead. Without an id,
   * the prefix of every session's list.
   */
  sessionSkills: (sessionId?: string): LiveQueryKey =>
    sessionId === undefined ? ["session-skills"] : ["session-skills", sessionId],
  /**
   * The skills a Draft Thread would have, keyed on the runner and repos it
   * would use. Not a live topic, for the same reason as `sessionSkills`.
   * Without a filter, the prefix of every draft's list.
   */
  previewSkills: (filter?: SkillsPreviewFilter): LiveQueryKey =>
    filter === undefined ? ["preview-skills"] : ["preview-skills", filter],
  /**
   * The branches of one repo on one runner whose name contains `text`, which
   * the starting revision menu reads while it is open. Not a live topic: the
   * runner reads the branches from its disk, which no push covers, so the
   * menu reads them again each time it opens.
   */
  resourceBranches: (search: BranchSearch & { readonly text: string }): LiveQueryKey => [
    "resource-branches",
    search,
  ],
  /**
   * The work that ended in the last minute, which the desktop app's Office
   * reads each time it opens, so a colleague still walking out is seen. Not
   * a live topic, and kept out of the `sessions` and `runs` prefixes on
   * purpose: only the world the Office opens on reads it, so reading it
   * again on a push would be wasted.
   */
  endedWork: (): LiveQueryKey => ["ended-work"],
  /**
   * What the command palette finds Threads and projects in, read once for
   * each opening, which `openedAt` names. Not a live topic, and kept out of
   * the `sessions` and `projects` prefixes on purpose: an opening reads it
   * fresh and keeps it steady while it is open, so a push must not read it
   * again.
   */
  paletteCorpus: (openedAt: number): LiveQueryKey => ["palette-corpus", openedAt],
  /** Not a live topic: profiles change only through this browser's own writes. */
  profiles: (): LiveQueryKey => ["profiles"],
  /** The Skill Library's list. Live topic: `skill`. */
  skills: (): LiveQueryKey => ["skills"],
  /**
   * One skill's page, read by its name. Live topic: `skill`, whose pushes
   * name skills. Without a name, the prefix of every skill's page.
   */
  skill: (name?: string): LiveQueryKey => (name === undefined ? ["skill"] : ["skill", name]),
  /**
   * What the revision `revisionHash` of skill `name` changes, compared with
   * the skill's current revision when it is read. Under the skill's own key,
   * so every push naming the skill and every write to it read the diff again:
   * the current revision may have changed, and with it the answer.
   */
  skillDiff: (name: string, revisionHash: string): LiveQueryKey => [
    "skill",
    name,
    "diff",
    revisionHash,
  ],
  session: (id?: string): LiveQueryKey => (id === undefined ? ["session"] : ["session", id]),
  /**
   * The session of an agent that sent a message into a thread, read to name
   * the sender when the desktop app's session lists do not hold it (they
   * are read first, and follow `session` pushes). Not a live topic: the key
   * is kept out of the `session` prefix on purpose, so the `session` pushes
   * of a busy sender, which come as often as once a second, never read it
   * again. A title generated after this read is therefore not seen, which
   * is accepted for a session the lists do not hold.
   */
  sender: (sessionId: string): LiveQueryKey => ["sender", sessionId],
  /**
   * A conversation's current session: the newest session that answers it,
   * which an assistant's pose is drawn from. Without the id, the prefix of
   * every conversation's.
   *
   * It is kept out of the `sessions` prefix on purpose. A `session` push
   * reaches it only for the conversations the push names (see
   * `buildConversationSessionKeys`), rather than once per assistant on every
   * push.
   */
  conversationSession: (conversationId?: string): LiveQueryKey =>
    conversationId === undefined
      ? ["conversation-session"]
      : ["conversation-session", conversationId],
  /**
   * One agent's whole transcript, in ascending order: the session's own
   * agent's without `subagentId`, else that subagent's. A delta on the
   * agent's `:stream` topic is appended directly to this entry. Both kinds of
   * key have three parts, so the session's own agent's key is never a prefix
   * of a subagent's, and a prefix match on one never reaches the other.
   */
  transcript: (sessionId: string, subagentId?: string): LiveQueryKey => [
    "transcript",
    sessionId,
    subagentId ?? null,
  ],
  /**
   * The rows of one session's running turn, oldest first, which an
   * assistant's Conversation reads to draw the reply being written. A delta
   * on the session's `:stream` topic is appended directly to this entry, so,
   * like `transcript`, it is never invalidated: no push maps to it in
   * `buildQueryKeys`. The entry is read from the newest `turn.started` on,
   * and the Conversation trims it with `trimToRunningTurn` as rows are
   * appended, so a later `turn.started` drops the rows before it. Its prefix
   * `running-turn` is its own, so an invalidation of another key never
   * reaches it, and it is never the thread's `transcript` entry, which holds
   * the whole transcript. The Conversation removes it when it closes.
   */
  runningTurn: (sessionId: string): LiveQueryKey => ["running-turn", sessionId],
  /** Every page of one session's subagents, whatever the sort; without it, the prefix of all of them. */
  subagents: (sessionId?: string): LiveQueryKey =>
    sessionId === undefined ? ["subagents"] : ["subagents", sessionId],
  /**
   * Not a live topic: an uploaded image's bytes never change, so the cached
   * `Blob` is kept for as long as the page shows it.
   */
  attachmentContent: (id: string): LiveQueryKey => ["attachment-content", id],
  /** A session's input history, including queued inputs. The composer's queued list reads it. */
  inputs: (sessionId?: string): LiveQueryKey =>
    sessionId === undefined ? ["inputs"] : ["inputs", sessionId],
  /**
   * Every page of one session's Review Comments (`reviewComment.query`),
   * whatever the state filter; without the id, the prefix of every session's.
   * Live topic: `reviewComment`, whose push names the sessions.
   */
  reviewComments: (sessionId?: string): LiveQueryKey =>
    sessionId === undefined ? ["review-comments"] : ["review-comments", sessionId],
  joinTokens: (): LiveQueryKey => ["join-tokens"],
  plugins: (): LiveQueryKey => ["plugins"],
  /** Not a live topic: secret references change only through this browser's own writes. */
  secrets: (): LiveQueryKey => ["secrets"],
  /** The Provider Accounts with their snapshots. Pushed on the `provider` topic. */
  providerAccounts: (): LiveQueryKey => ["provider-accounts"],
  /**
   * The Model Profiles with every entry resolved, which the composer's model
   * menu reads. Pushed on the `provider` topic: a sign-in, a catalog change or
   * a runner coming or going changes what an entry can do.
   */
  modelProfiles: (): LiveQueryKey => ["model-profiles"],
  /** Not a live topic: the providers a build registers change only with the build. */
  providers: (): LiveQueryKey => ["providers"],
  /**
   * The harnesses a build registers, and for each runner whether it has the
   * harness installed and its version. The registered set changes only with
   * the build; the per-runner install state changes with a runner, so a push
   * on the `runner` topic refetches this read.
   */
  harnesses: (): LiveQueryKey => ["harnesses"],
  controller: (): LiveQueryKey => ["controller"],
  workflows: (): LiveQueryKey => ["workflows"],
  workflow: (id?: string): LiveQueryKey => (id === undefined ? ["workflow"] : ["workflow", id]),
  /**
   * The triggers of one workflow, keyed on its id. Without the id, it is both
   * the key of the desktop app's workflow list, which reads every trigger,
   * and the prefix of every trigger list. Triggers have no topic of their own: a
   * trigger is part of its workflow, so a change to one is pushed on
   * `workflow`.
   */
  triggers: (workflowId?: string): LiveQueryKey =>
    workflowId === undefined ? ["triggers"] : ["triggers", workflowId],
  /**
   * Every start trigger of every workflow, which Settings > Bounds reads for
   * each one's spawn bound and current window. It sits under the `triggers`
   * prefix, so every push that refetches trigger lists refetches it too.
   */
  startTriggers: (): LiveQueryKey => ["triggers", { kind: "start" }],
  /**
   * The oldest events one start trigger holds, which its row on the
   * workflow's page lists. It sits under the `triggers` prefix, so whatever
   * refetches the workflow's triggers, a push or a resume, refetches it too
   * and the list keeps up with the held count beside it.
   */
  heldEvents: (workflowId: string, triggerId: string): LiveQueryKey => [
    "triggers",
    workflowId,
    "held",
    triggerId,
  ],
  /**
   * Not a live topic. The key includes the source text, so validating the same
   * source again reads the cached result.
   */
  workflowValidation: (source: string): LiveQueryKey => ["workflow-validation", source],
  /**
   * Not live topics. The action and event kind catalogs change only when a
   * plugin is turned on or off, and the editor fetches them again each time it
   * opens.
   */
  workflowActions: (): LiveQueryKey => ["workflow-actions"],
  eventKinds: (): LiveQueryKey => ["event-kinds"],
  /** Not a live topic yet. A change to an Agent made elsewhere shows up on the next fetch. */
  agents: (): LiveQueryKey => ["agents"],
  assistants: (): LiveQueryKey => ["assistants"],
  assistant: (id?: string): LiveQueryKey => (id === undefined ? ["assistant"] : ["assistant", id]),
  /** Keyed on the assistant filter; without it, the prefix of every conversation list. */
  conversations: (filter?: { readonly assistantId: string }): LiveQueryKey =>
    filter === undefined ? ["conversations"] : ["conversations", filter],
  conversation: (id?: string): LiveQueryKey =>
    id === undefined ? ["conversation"] : ["conversation", id],
  /** Every page of one conversation's messages, whatever the sort. */
  conversationMessages: (conversationId?: string): LiveQueryKey =>
    conversationId === undefined
      ? ["conversation-messages"]
      : ["conversation-messages", conversationId],
  runs: (filter?: RunFilter): LiveQueryKey => (filter === undefined ? ["runs"] : ["runs", filter]),
  run: (id?: string): LiveQueryKey => (id === undefined ? ["run"] : ["run", id]),
  /**
   * The user's triage, with its last run. It sits under the `runs` prefix, so
   * a push on the `run` topic, such as its run ending, reads it again.
   */
  triage: (): LiveQueryKey => ["runs", "triage"],
  /** The notification center's pages, keyed on the filter. */
  notifications: (filter?: NotificationFilter): LiveQueryKey =>
    filter === undefined ? ["notifications"] : ["notifications", filter],
  /**
   * The sidebar's count of the notifications created since `since`. Its key
   * must differ from the center's pages, which it would otherwise share when
   * neither filters. It shares the `notifications` prefix, so an invalidation
   * reaches both.
   */
  unseenNotificationCount: (since: string | undefined): LiveQueryKey => [
    "notifications",
    "unseen-count",
    since ?? null,
  ],
  /**
   * The lists of signals, keyed on the filter. The `to-do` view is read
   * whole, so one entry holds every open signal.
   */
  signals: (filter?: SignalFilter): LiveQueryKey =>
    filter === undefined ? ["signals"] : ["signals", filter],
  /** One signal, as `signal.read` returns it, with the describe lines of its actions. */
  signal: (id?: string): LiveQueryKey => (id === undefined ? ["signal"] : ["signal", id]),
  /** Every page of the Discussion listing, newest first. */
  discussions: (): LiveQueryKey => ["discussions"],
  /** One Discussion, as `discussion.read` returns it; without the id, the prefix of every Discussion. */
  discussion: (id?: string): LiveQueryKey =>
    id === undefined ? ["discussion"] : ["discussion", id],
  /** Every MCP Server, as `mcpServer.query` returns them. Live topic: `mcpServer`. */
  mcpServers: (): LiveQueryKey => ["mcp-servers"],
  /** One MCP Server, as `mcpServer.read` returns it; without the id, the prefix of every server's page. */
  mcpServer: (id?: string): LiveQueryKey =>
    id === undefined ? ["mcp-server"] : ["mcp-server", id],
  /**
   * One listing of Artifacts (`artifact.query`), of a session's or of a
   * workspace's; with neither, the prefix of every listing. Live topic:
   * `artifact`, whose push names sessions, so every listing is read again.
   */
  artifacts: (scope?: "session" | "workspace", id?: string): LiveQueryKey =>
    scope === undefined ? ["artifacts"] : ["artifacts", scope, id],
  /**
   * The newest revision of one Artifact (`artifact.read` without a
   * revision), with the list of its revisions; without the id, the prefix of
   * every such read. A put changes both, so the `artifact` topic reads them
   * again.
   */
  artifactNewest: (id?: string): LiveQueryKey =>
    id === undefined ? ["artifact-newest"] : ["artifact-newest", id],
  /**
   * One revision of one Artifact (`artifact.read` with the revision). A
   * revision never changes, so no push reads it again; its list of revisions
   * may lag, and is read from `artifactNewest`.
   */
  artifactRevision: (id: string, revision: number): LiveQueryKey => ["artifact", id, revision],
  /** Every page of the Wiki Page listing, newest first. */
  wikiPages: (): LiveQueryKey => ["wiki-pages"],
  /**
   * One Wiki Page: with `revision`, that older revision; with the id alone,
   * the current page; with neither, the prefix of every page. The page's key
   * is the prefix of its revisions' keys, so invalidating the page reads its
   * older revisions again too.
   */
  wikiPage: (id?: string, revision?: number): LiveQueryKey =>
    id === undefined
      ? ["wiki-page"]
      : revision === undefined
        ? ["wiki-page", id]
        : ["wiki-page", id, revision],
  /**
   * Keyed on the loopback endpoints detection asks among `runners`, because
   * the result depends on them. The same runners read again, with the same
   * endpoints, gives the same key, so detection does not run again.
   */
  localRunner: (runners: ReadonlyArray<Runner>): LiveQueryKey => [
    "local-runner",
    listLoopbackEndpoints(runners).map(({ id, port }) => `${id}:${String(port)}`),
  ],
} as const;

/**
 * The keys of every signal read, the lists and each signal's own.
 *
 * A signal's actions carry describe lines, which the controller writes on
 * each read from the current names of the workflows and Connections they
 * name, and from the plugins that own their actions. A change to any of
 * these sends no `signal` push, so the pushes of those three topics make
 * every signal read stale as well.
 */
const SIGNAL_DESCRIBE_KEYS: ReadonlyArray<LiveQueryKey> = [queryKeys.signals(), queryKeys.signal()];

/**
 * The keys of the Inbox's two reads. A card's place on the Inbox depends on
 * records of other topics: a Task's existence and links decide who has it, a
 * Connection's status decides `stale`, and a plugin being enabled decides
 * `kindAvailable`. Those topics map to these keys, so the entity domain
 * never has to import them to announce a change.
 */
const INBOX_KEYS: ReadonlyArray<LiveQueryKey> = [queryKeys.inbox(), queryKeys.inboxCount()];

/**
 * The entity reads a plain `task` push makes stale, beyond the Inbox's: an
 * open entity pane shows which Task has the entity and whether you follow it,
 * and the Add sheet lists only the entities no live Task has. A Task
 * created, finished, deleted or linked from anywhere, the CLI included,
 * changes both and writes no entity row, so no `externalEntity` push comes.
 * A `derived` push never changes a Task's links or liveness, so it does not
 * read these, nor the Inbox's.
 */
const TASK_LINK_KEYS: ReadonlyArray<LiveQueryKey> = [
  queryKeys.externalEntity(),
  queryKeys.entitySuggestions(),
];

/**
 * The entity reads an `externalEntity`, `connection` or `plugin` push makes stale: every entity
 * pane (`kindAvailable`, `stale`, the context's completeness), the Work board
 * (the same facts on its cards, and the claims a deleted Connection takes
 * with it), every Task's details pane (it embeds the same entities, places
 * and edges, and sits under the `task` prefix) and the Add sheet's
 * suggestions (a deleted Connection takes the claims that made a thing concern
 * the user, so it stops qualifying). A `connection` or `plugin` change writes
 * no entity row, so it sends no `externalEntity` push of its own.
 */
const ENTITY_SOURCE_KEYS: ReadonlyArray<LiveQueryKey> = [
  queryKeys.externalEntity(),
  queryKeys.entityCards(),
  queryKeys.workBoard(),
  queryKeys.task(),
  queryKeys.entitySuggestions(),
];

/**
 * The entity reads a push that names a changed workflow makes stale: the
 * Inbox, whose cards hold the workflows they can be handed to, and every
 * entity pane, which holds the same offers. The Inbox's count does not depend
 * on a workflow, so it is left out: the shell holds it active.
 *
 * A `derived` workflow push (a trigger's counts, next fire time or health)
 * never changes an offer, so it reads none of these. A busy trigger or a
 * minute-by-minute cron causes such a push about every second.
 *
 * A push that names no workflow (the controller's first push on every
 * subscription) leaves them alone. Opening the Inbox reads it afresh already,
 * and reading it again at once would double the cost of every visit. An edit
 * missed while the connection was down shows when the next workflow push
 * comes, and the controller checks the offer again when a card is handed off.
 */
const WORKFLOW_ENTITY_KEYS: ReadonlyArray<LiveQueryKey> = [
  queryKeys.inbox(),
  queryKeys.externalEntity(),
];

/**
 * Returns the query keys to invalidate for a push on a mutable topic. A push
 * with no ids means every record of the topic may have changed (the
 * controller sends one first on every subscription), so it returns the list
 * and record prefixes rather than one key per record. `push` holds the
 * push's other fields: `conversationIds`, the map from each session to its
 * conversation, and `countsOnly`, which only a `session` push carries;
 * `derived`, which a `task` or a `workflow` push can carry; and `kind`.
 *
 * On a `session` push, `countsOnly` means the named sessions changed only
 * their Token Usage, tool calls and last activity, about once a second while
 * an agent works. Only a session's own record draws those counts (the
 * subagents pane's total), so the push reads the named records alone. The
 * lists the sidebar, the Office and Fleet read, and a conversation's current
 * session, show neither count; the last activity they show comes with the
 * push, and the handler writes it into them (`writeSessionActivity`), so
 * reading every page of them again would fetch the same rows. The queued
 * inputs do not change with them either.
 *
 * On a `task` push it means a Task's card changed because of its sessions,
 * runs or summary, and no field of the Task record changed. Only the Work
 * board and the details pane of the named Tasks draw that, so the push reads
 * the board and those details. The sidebar's failure dot is read again only
 * on a plain push, which the controller sends when a failure starts or ends.
 * The Inbox sorts a card by whether its Task is live and has it, which only a
 * plain `task` push (a Task created, edited, finished or deleted) or an
 * `externalEntity` push can change. The list and the Task's record read
 * fields of the Task itself, so reading them again would fetch the same data.
 * A busy agent causes this push every second, and the shell keeps the
 * Inbox's count active on every screen, so reading it here would cost a
 * request a second for nothing. Only the open pane has a detail mounted, so
 * the details of the other Tasks are marked out of date and cost no read.
 * Both kinds of `task` push mark every merge check out of date: a blocker
 * edge is announced as a derived push, and it decides the check. Those reads
 * have no screen watching them, so this costs no request.
 *
 * `linksNothing` is the `task` push's flag of the same name: the named Tasks
 * link no outside thing. Everything the Inbox, an entity pane or the Add
 * sheet shows of a Task hangs off its links, so the push reads the Tasks'
 * own reads (the board, the lists, the records, the failure dot) and the
 * merge checks, and leaves out the Inbox's reads and `TASK_LINK_KEYS`. A new
 * Thread's Task and a Task renamed, moved or reprioritised by hand cause
 * this push, and an open Inbox would otherwise read its whole first page and
 * every held row again for each one. A change that takes a link away also
 * names the thing on the `externalEntity` topic, which reads all of them.
 *
 * On a `workflow` push it means a trigger's counts, next fire time or health
 * changed, and no field of the definition did. Only the workflow screens draw
 * that, so the push reads the workflow lists, the named workflows and the
 * triggers. It leaves out the signal reads (their describe lines show a
 * workflow's name), the Inbox and the entity panes (their offers come from
 * the definitions).
 */
export const buildQueryKeys = (
  topic: MutableLiveTopic,
  ids: ReadonlyArray<string>,
  push: {
    readonly [Field in "conversationIds" | "derived" | "kind" | "countsOnly" | "linksNothing"]?:
      | Invalidate[Field]
      | undefined;
  } = {},
): ReadonlyArray<LiveQueryKey> => {
  const { conversationIds, derived, kind, countsOnly, linksNothing } = push;
  // A topic that no screen reads has no key to invalidate. Add a case here
  // when a screen starts reading a new topic.
  if (topic === "task") {
    if (derived === true) {
      return [
        queryKeys.workBoard(),
        ...ids.map((id) => queryKeys.taskDetail(id)),
        queryKeys.mergeCheck(),
      ];
    }
    if (linksNothing === true) {
      return [queryKeys.tasks(), ...ids.map((id) => queryKeys.task(id)), queryKeys.mergeCheck()];
    }
    return ids.length === 0
      ? [
          queryKeys.tasks(),
          queryKeys.task(),
          ...INBOX_KEYS,
          ...TASK_LINK_KEYS,
          queryKeys.mergeCheck(),
        ]
      : [
          queryKeys.tasks(),
          ...ids.map((id) => queryKeys.task(id)),
          ...INBOX_KEYS,
          ...TASK_LINK_KEYS,
          queryKeys.mergeCheck(),
        ];
  }
  // Work reads Initiatives as one small list, so the whole list is read
  // again whichever Initiative changed. The board is not read again: it
  // carries only each card's `initiativeId`, and a deletion that clears Tasks
  // announces each Task on the `task` topic.
  if (topic === "initiative") return [queryKeys.initiatives()];
  // Any runner change refetches the list. A runner's own page is refetched
  // only when the push lists its id, or when the push lists no ids.
  //
  // The controller's own read is refetched too, because whether a text
  // generation can run now depends on which runners are online and what they
  // can do. A push names no reason, so it cannot be narrowed to the changes
  // that matter. The cost stays small: the controller pushes on this topic
  // only when a runner connects or disconnects, says hello, reports new
  // facts, starts or stops accepting placements, or is changed by a user,
  // never on a timer. And only a screen that shows the controller's read
  // refetches it.
  //
  // The harness list is refetched too, because it holds each runner's install
  // state and version of every harness, which the runner's facts change.
  if (topic === "runner") {
    return ids.length === 0
      ? [queryKeys.runners(), queryKeys.runner(), queryKeys.harnesses(), queryKeys.controller()]
      : [
          queryKeys.runners(),
          ...ids.map((id) => queryKeys.runner(id)),
          queryKeys.harnesses(),
          queryKeys.controller(),
        ];
  }
  if (topic === "workspace") {
    return ids.length === 0
      ? [queryKeys.workspaces(), queryKeys.workspace()]
      : [queryKeys.workspaces(), ...ids.map((id) => queryKeys.workspace(id))];
  }
  // Any session change refetches the list that the sidebar and All sessions
  // read. A session's thread page and its queued-input list are refetched
  // only when the push lists the session's id, or when the push lists no ids.
  // The queued-input list is included because it changes whenever the session
  // does (an input is delivered or queued). The transcript is not listed: it
  // is never invalidated, only appended to from the `:stream` topic's deltas.
  // A conversation's current session is refetched only for the conversations
  // the push names, see `buildConversationSessionKeys`.
  if (topic === "session") {
    if (countsOnly === true) return ids.map((id) => queryKeys.session(id));
    return ids.length === 0
      ? [
          queryKeys.sessions(),
          queryKeys.session(),
          queryKeys.inputs(),
          queryKeys.conversationSession(),
        ]
      : [
          queryKeys.sessions(),
          ...ids.map((id) => queryKeys.session(id)),
          ...ids.map((id) => queryKeys.inputs(id)),
          ...buildConversationSessionKeys(ids, conversationIds),
        ];
  }
  // Any connection change refetches the list. A connection's own page is
  // refetched only when the push lists its id, or when the push lists no ids.
  // Every signal read is refetched too, see `SIGNAL_DESCRIBE_KEYS`, and so
  // are the Inbox's reads, because a card is stale while its Connection is.
  if (topic === "connection") {
    return ids.length === 0
      ? [
          queryKeys.connections(),
          queryKeys.connection(),
          ...SIGNAL_DESCRIBE_KEYS,
          ...INBOX_KEYS,
          ...ENTITY_SOURCE_KEYS,
        ]
      : [
          queryKeys.connections(),
          ...ids.map((id) => queryKeys.connection(id)),
          ...SIGNAL_DESCRIBE_KEYS,
          ...INBOX_KEYS,
          ...ENTITY_SOURCE_KEYS,
        ];
  }
  // Any workflow change refetches the listing and every trigger list. A
  // trigger's change, such as a pause or a failing filter, is pushed with its
  // workflow's id, and the read of every trigger holds that workflow's
  // triggers too, so the `triggers` prefix covers both it and the one
  // workflow's list. A workflow's own page is refetched only when the push
  // lists its id, or when the push lists no ids. Every signal read is
  // refetched too, see `SIGNAL_DESCRIBE_KEYS`, and so are the Inbox and the
  // entity panes when a push names a workflow, because the workflows a card
  // can be handed to are read from the workflows (see `WORKFLOW_ENTITY_KEYS`).
  // A `derived` push, which only a change of a trigger's counts, next fire
  // time or health causes, reads the workflow screens alone.
  if (topic === "workflow") {
    if (derived === true)
      return [
        queryKeys.workflows(),
        ...ids.map((id) => queryKeys.workflow(id)),
        queryKeys.triggers(),
      ];
    return ids.length === 0
      ? [queryKeys.workflows(), queryKeys.workflow(), queryKeys.triggers(), ...SIGNAL_DESCRIBE_KEYS]
      : [
          queryKeys.workflows(),
          ...ids.map((id) => queryKeys.workflow(id)),
          queryKeys.triggers(),
          ...SIGNAL_DESCRIBE_KEYS,
          ...WORKFLOW_ENTITY_KEYS,
        ];
  }
  // Any run change refetches the run list, whatever its filter. A run's own
  // page is refetched only when the push lists its id, or when the push
  // lists no ids.
  if (topic === "run") {
    return ids.length === 0
      ? [queryKeys.runs(), queryKeys.run()]
      : [queryKeys.runs(), ...ids.map((id) => queryKeys.run(id))];
  }
  // Any assistant change refetches the list. An assistant's own page is
  // refetched only when the push lists its id, or when the push lists no ids.
  if (topic === "assistant") {
    return ids.length === 0
      ? [queryKeys.assistants(), queryKeys.assistant()]
      : [queryKeys.assistants(), ...ids.map((id) => queryKeys.assistant(id))];
  }
  // A conversation push means the conversation was created or deleted, or a
  // message was stored in it. The list, the conversation and its messages are
  // refetched; the messages because a new one is the usual reason for the push.
  if (topic === "conversation") {
    return ids.length === 0
      ? [queryKeys.conversations(), queryKeys.conversation(), queryKeys.conversationMessages()]
      : [
          queryKeys.conversations(),
          ...ids.map((id) => queryKeys.conversation(id)),
          ...ids.map((id) => queryKeys.conversationMessages(id)),
        ];
  }
  // A subagent is read through its session, so a push lists the ids of the
  // sessions whose subagents changed, and those sessions' lists are
  // refetched.
  if (topic === "subagent") {
    return ids.length === 0
      ? [queryKeys.subagents()]
      : ids.map((sessionId) => queryKeys.subagents(sessionId));
  }
  // A Review Comment is read through its session, so a push lists the ids of
  // the sessions whose comments changed, and those sessions' lists are
  // refetched.
  if (topic === "reviewComment") {
    return ids.length === 0
      ? [queryKeys.reviewComments()]
      : ids.map((sessionId) => queryKeys.reviewComments(sessionId));
  }
  // Notifications are read only as lists: the notification center's pages
  // and the sidebar's count. Any change refetches both, whatever their filter.
  if (topic === "notification") return [queryKeys.notifications()];
  // Any signal change refetches every list, whatever its filter, because a
  // raised or resolved signal moves in or out of them. A signal's own read is
  // refetched only when the push lists its id, or when the push lists no ids.
  //
  // An open signal, or the end of one, also decides which cards the
  // Inbox holds and how many lines a card shows, so the Inbox's reads and the
  // open entity panes (which list the entity's signals) are read again. Not
  // the Add sheet's suggestions or the Work board: a signal changes neither.
  if (topic === "signal") {
    return [
      queryKeys.signals(),
      ...(ids.length === 0 ? [queryKeys.signal()] : ids.map((id) => queryKeys.signal(id))),
      ...INBOX_KEYS,
      queryKeys.externalEntity(),
    ];
  }
  // Any Discussion change refetches every page of the listing. A
  // Discussion's own page is refetched only when the push lists its id, or
  // when the push lists no ids.
  if (topic === "discussion") {
    return ids.length === 0
      ? [queryKeys.discussions(), queryKeys.discussion()]
      : [queryKeys.discussions(), ...ids.map((id) => queryKeys.discussion(id))];
  }
  // An Artifact push names the sessions whose artifacts changed, never the
  // artifacts, and a workspace's listing holds several sessions', so every
  // listing and every read of a newest revision is read again. A fixed
  // revision never changes.
  if (topic === "artifact") return [queryKeys.artifacts(), queryKeys.artifactNewest()];
  // Any Wiki Page change refetches every page of the listing. A page's own
  // read, and its older revisions under the same prefix, is refetched only
  // when the push lists its id, or when the push lists no ids.
  if (topic === "wikiPage") {
    return ids.length === 0
      ? [queryKeys.wikiPages(), queryKeys.wikiPage()]
      : [queryKeys.wikiPages(), ...ids.map((id) => queryKeys.wikiPage(id))];
  }
  // Any Skill change refetches the list. A skill's own page is refetched
  // only when the push names the skill, or when the push names no skill.
  if (topic === "skill") {
    return ids.length === 0
      ? [queryKeys.skills(), queryKeys.skill()]
      : [queryKeys.skills(), ...ids.map((name) => queryKeys.skill(name))];
  }
  // Any MCP Server change refetches the list. A server's own read is
  // refetched only when the push lists its id, or when the push lists no ids.
  // The projects and the settings are refetched only when a server is
  // deleted: that takes it out of every project's list, and a box that still
  // named it would send it and be refused. A status change, a creation or the
  // push that opens a subscription leaves them alone.
  if (topic === "mcpServer") {
    const own =
      ids.length === 0 ? [queryKeys.mcpServer()] : ids.map((id) => queryKeys.mcpServer(id));
    return kind === "deleted"
      ? [queryKeys.mcpServers(), ...own, queryKeys.projects(), queryKeys.settings()]
      : [queryKeys.mcpServers(), ...own];
  }
  // The plugin set is fixed at build time and read as one list, so the whole
  // list is refetched whichever plugin changed. Every signal read is
  // refetched too, see `SIGNAL_DESCRIBE_KEYS`. So is every Connection's own
  // page: a plugin-level write changes what every Connection of the plugin
  // resolves to. The Inbox's reads, the entity panes and the Work board are
  // refetched too: a card's kind is available only while its plugin is
  // enabled.
  if (topic === "plugin") {
    return [
      queryKeys.plugins(),
      queryKeys.connection(),
      ...SIGNAL_DESCRIBE_KEYS,
      ...INBOX_KEYS,
      ...ENTITY_SOURCE_KEYS,
    ];
  }
  // A poll, a claim, a place's title, status or progress, and the user's own
  // moves (take, add, dismiss, restore) all announce this topic. A card is
  // drawn by the Inbox, the sidebar's count, the Work board's marks and lanes,
  // an open pane, every Task's details pane (it shows the linked entities'
  // titles and statuses), and the Add sheet's suggestions, so every one of
  // them reads again. Every open pane reads again, not only the named
  // entities': a pane embeds its parents' records, so a change to a repository
  // changes the panes of the entities under it, and the push names only the
  // repository.
  // The signal lists are not read again here: when a thing becomes a full
  // record, which gives its open signals their `entity`, the controller
  // announces a `signal` push naming those signals.
  if (topic === "externalEntity") {
    return [...INBOX_KEYS, ...ENTITY_SOURCE_KEYS];
  }
  // Provider Accounts are read as one list, so the whole list is refetched
  // whichever account changed. The controller's own read is refetched too:
  // whether a text generation can run now depends on which runners are signed
  // in to which account. The harness list is refetched too: each runner's
  // version verdict for a harness comes from the probes, and a probe that
  // finishes announces this topic, so a harness upgraded after a "too old"
  // verdict must be read again to clear it. The Model Profiles are refetched
  // too: each entry carries whether it can run now, which every one of these
  // changes can alter.
  if (topic === "provider") {
    return [
      queryKeys.providerAccounts(),
      queryKeys.modelProfiles(),
      queryKeys.controller(),
      queryKeys.harnesses(),
    ];
  }
  return [];
};

/**
 * Returns the `conversationSession` keys a `session` push makes stale, from
 * the conversation it names for each session in `ids`.
 *
 * A conversation's current session is its newest session, so a push changes
 * it only when one of the conversation's sessions changed or a new one
 * started there. Either way the push names that conversation, so:
 *
 * - each conversation the push names is stale, once;
 * - a session in no conversation, such as a thread or a workflow run's
 *   session, makes nothing stale;
 * - a session the push names no conversation for, as from a controller that
 *   predates `conversationIds`, may be in any conversation, so every
 *   conversation is stale and the prefix is returned.
 */
const buildConversationSessionKeys = (
  ids: ReadonlyArray<string>,
  conversationIds: Invalidate["conversationIds"],
): ReadonlyArray<LiveQueryKey> => {
  const stale = new Set<string>();
  for (const id of ids) {
    const conversationId = conversationIds?.[id];
    if (conversationId === undefined) return [queryKeys.conversationSession()];
    if (conversationId !== null) stale.add(conversationId);
  }
  return [...stale].map((conversationId) => queryKeys.conversationSession(conversationId));
};
