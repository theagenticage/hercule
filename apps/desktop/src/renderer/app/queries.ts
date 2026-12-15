/**
 * Every read the app makes, as query options.
 *
 * The query keys come from `client-core`, so the desktop app and the web app
 * key the same reads the same way, and a live push lists the keys the cache
 * uses.
 */
import {
  hashKey,
  infiniteQueryOptions,
  keepPreviousData,
  noop,
  queryOptions,
  skipToken,
  type EnsureInfiniteQueryDataOptions,
  type InfiniteData,
  type EnsureQueryDataOptions,
  type Query,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query";
import {
  ApiError,
  collectRunningTurnRows,
  collectSenderSessionIds,
  classifyTranscriptPage,
  collectLatestTurns,
  detectLocalRunner,
  findTranscriptAfterPosition,
  isNotFound,
  isBranchReadOf,
  MENU_BRANCHES_PER_KIND,
  mergeNewestMessagePage,
  mergeSentMessage,
  mergeTranscript,
  queryKeys,
  readEveryPage,
  readSenderSession,
  readUnseenNotificationCount,
  type BranchSearch,
  type HerculeClient,
  type MessagePage,
  type MessagePages,
  type ThreadCopy,
  type TranscriptExtent,
  waitForOptionalReads,
} from "@hercule/client-core";
import { WALK_CATCH_UP_SECONDS } from "../office/engine/contracts";
import { readRunSessions } from "@hercule/client-core/run-sessions";
import type { TimelineDay } from "@hercule/client-core/run-timeline";
import {
  DEFAULT_PAGE_LIMIT,
  CORE_SAVED_QUERY_IDS,
  LIVE_SESSION_STATUSES,
  MAX_INBOX_TEXT_LENGTH,
  MAX_PAGE_LIMIT,
  MAX_SEARCH_WORDS,
  type ConversationMessage,
  type EntityCard,
  type EntitySearchQuery,
  type InboxClause,
  type InboxList,
  type InboxValueQuery,
  type Input,
  type ReviewComment,
  type RunSummary,
  type Runner,
  type Session,
  type SkillsPreviewFilter,
  type Task,
  type TranscriptRow,
} from "@hercule/contract";
import type { Bridge } from "../../ipc/bridge";
import type { ThreadCopies } from "./thread-copies";
import { buildThumbnail, type ThumbnailFit } from "./thumbnails";

/**
 * Reads whether the controller's first run has been completed. Works without
 * a token. It is read once and then kept for the life of the window, because
 * setup happens only once. It is kept with `gcTime: Infinity`, because the
 * entry guard reads it on every navigation and no component keeps it
 * mounted: with Query's default `gcTime` the read is removed 5 minutes after
 * its last use, and the next navigation waits for a new read before any
 * loader starts. It never retries: an unreachable controller must lead to
 * the connect screen at once, not after several seconds of retries.
 */
export const setupQuery = (client: HerculeClient) =>
  queryOptions({
    queryKey: queryKeys.setup(),
    queryFn: () => client.setup.read(),
    staleTime: Infinity,
    gcTime: Infinity,
    retry: false,
  });

/**
 * The options of a read from main that the page reads once and then keeps:
 * main's answer changes only through this page's own writes, or after a
 * reload, which starts a new cache. It never retries, because main does not
 * fail on its own.
 */
const KEPT_BRIDGE_READ_OPTIONS = {
  staleTime: Infinity,
  gcTime: Infinity,
  retry: false,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
} as const;

/**
 * Reads what main keeps of the first run for the saved controller: the steps
 * the user put off, or null when no first run is in progress. The first run
 * writes the cached value each time it writes main's, so the entry guard
 * reads it from the cache.
 */
export const firstRunQuery = (bridge: Bridge) =>
  queryOptions({
    queryKey: ["first-run"],
    queryFn: () => bridge.firstRunProgress.read(),
    ...KEPT_BRIDGE_READ_OPTIONS,
  });

/**
 * Looks for Hercule on this Mac, once per launch with no saved controller,
 * and returns the address main found for it. Main saves nothing: the welcome
 * saves the address through `controllerUrl.save`.
 */
export const localControllerQuery = (bridge: Bridge) =>
  queryOptions({
    queryKey: ["local-controller"],
    queryFn: () => bridge.localController.find(),
    ...KEPT_BRIDGE_READ_OPTIONS,
  });

/**
 * Reads the saved controller's setup token from main. Main hands out a pasted
 * token only once, so the answer is kept until the first run invalidates it,
 * after the controller refuses the token.
 */
export const setupTokenQuery = (bridge: Bridge) =>
  queryOptions({
    queryKey: ["setup-token"],
    queryFn: () => bridge.setupToken.read(),
    ...KEPT_BRIDGE_READ_OPTIONS,
  });

/** Reads the name of the user's account on this Mac, which the first run offers as the username. */
export const macUserQuery = (bridge: Bridge) =>
  queryOptions({
    queryKey: ["mac-user"],
    queryFn: () => bridge.macUser.read(),
    ...KEPT_BRIDGE_READ_OPTIONS,
  });

/**
 * Reads whether this device notifies a Thread's turn that finishes or fails
 * while the window is not focused. Only Settings > System changes it, and it
 * writes the cached value after each save.
 */
export const turnResultNotificationsQuery = (bridge: Bridge) =>
  queryOptions({
    queryKey: ["turn-result-notifications"],
    queryFn: () => bridge.turnResultNotifications.read(),
    ...KEPT_BRIDGE_READ_OPTIONS,
  });

/**
 * The options of every read the live connection keeps current: the sidebar's
 * and the open thread's. Such a read is never fetched again because time
 * passed, the window got focus or the network came back. It is fetched again
 * only when a live push, a live reconnect, or a change in the thread list (see
 * `useRelatedReads`) marks it out of date. An app that is idle then makes no
 * requests at all.
 */
export const LIVE_KEPT_READ_OPTIONS = {
  staleTime: Infinity,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
} as const;

/**
 * The options of every read `ensureShellData` loads: the records the shell
 * shows on every screen. They are kept current like any live-kept read, and
 * kept in the cache for the life of the window, even while no component on
 * screen reads them.
 *
 * Without that, Query removes a read five minutes after the last component
 * reading it unmounts. A component that is not always on screen, such as a
 * section of one sidebar face, would then find the read gone and suspend the
 * whole app until it is read again. Keeping it here means no component has
 * to read a record it does not draw just to keep it cached. The records are
 * few and small, so keeping them costs little memory.
 */
const SHELL_READ_OPTIONS = {
  ...LIVE_KEPT_READ_OPTIONS,
  gcTime: Infinity,
} as const;

// The sidebar's list reads below follow the cursor to the last page, because
// the sidebar needs every record a label can come from. A list cut off after
// its first page would leave threads without their workspace's label and
// nothing would say so, and the workspace list grows with every thread that
// gets a worktree of its own.

/** How long a Thread stays in the sidebar's read after it is marked Done. */
const DONE_THREAD_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

const doneSinceByClient = new WeakMap<HerculeClient, string>();

/**
 * Returns the time before which a Thread marked Done leaves the sidebar's
 * read: 14 days before `client` first asks.
 *
 * The answer is kept per client, not worked out on each call. The time is
 * part of the query key, so a new time on each call would be a new key, and
 * every render would start a new read. A window left open for days keeps its
 * first cutoff, so the Threads marked Done since then stay in the read
 * instead of dropping out under the user. The next sign-in makes a new client
 * and a fresh cutoff.
 */
const readDoneSince = (client: HerculeClient): string => {
  const held = doneSinceByClient.get(client);
  if (held !== undefined) return held;
  const doneSince = new Date(Date.now() - DONE_THREAD_WINDOW_MS).toISOString();
  doneSinceByClient.set(client, doneSince);
  return doneSince;
};

/**
 * Reads the sidebar's sessions: the Threads and the Agent sessions outside
 * runs and assistants, except the Threads marked Done more than 14 days ago
 * and the archived ones, which have no list in the app. The 14 days are
 * fixed. Reading every Thread ever was about 500 KB of JSON for 292 Threads,
 * and every change read all of it again. The read follows the cursor to the
 * last page. Its key sits under the `sessions` prefix, so
 * a push on the `session` topic invalidates it.
 *
 * A component that wants the Threads alone reads `threadsQuery`, which shares
 * this read. The Done moves write their guesses into this one.
 */
export const threadAndAgentSessionsQuery = (client: HerculeClient) => {
  const filter = {
    kind: ["thread", "agent"],
    doneSince: readDoneSince(client),
    archived: false,
  } as const;
  return queryOptions({
    queryKey: queryKeys.sessions(filter),
    queryFn: () => readEveryPage((page) => client.session.query({ query: { ...filter, ...page } })),
    ...SHELL_READ_OPTIONS,
  });
};

/** Keeps the Threads among the sessions of `threadAndAgentSessionsQuery`. */
const selectThreads = (sessions: readonly Session[]): readonly Session[] =>
  sessions.filter((session) => session.kind === "thread");

/**
 * Reads the Threads the sidebar holds: those of `threadAndAgentSessionsQuery`,
 * so not the ones marked Done more than 14 days ago. It shares that read's
 * cache entry and narrows it with `select`. The result keeps its identity
 * while the Threads stay equal, even when a turn of an Agent session reads the
 * whole list again.
 */
export const threadsQuery = (client: HerculeClient) => ({
  ...threadAndAgentSessionsQuery(client),
  select: selectThreads,
});

/**
 * Reads every live session an Agent spawned that is not archived: the
 * sessions of runs' agent steps, the assistants' and any other that is not a
 * thread. "From runs" in Waiting on you, and the workflow list's Needs you,
 * keep those of a run that wait on the user (`listWaitingRunSessions`). The
 * controller has no filter for that, so the client keeps them. An archived
 * Agent session whose stop has not reached its runner yet is still live, but
 * it is gone for good, so the Office must not seat it. The read follows the
 * cursor to the last page, and its key sits under the `sessions` prefix, so a
 * push on the `session` topic invalidates it.
 */
export const liveAgentSessionsQuery = (client: HerculeClient) => {
  const filter = {
    kind: ["agent", "run", "assistant"],
    status: LIVE_SESSION_STATUSES,
    archived: false,
  } as const;
  return queryOptions({
    queryKey: queryKeys.sessions(filter),
    queryFn: () => readEveryPage((page) => client.session.query({ query: { ...filter, ...page } })),
    ...SHELL_READ_OPTIONS,
  });
};

/**
 * Reads every session that has not exited, of every kind and on every runner,
 * for the Fleet screens: what runs where, and how many sessions each machine
 * holds. A Fleet component never takes the list itself: it reads the counts of
 * this read (`useRunnerSessionCounts`). The read follows the cursor to the
 * last page, and its key sits under the `sessions` prefix, so a push on the
 * `session` topic, which the shell holds, reads it again while a Fleet screen
 * is open. A push about one session the list holds, such as a turn that
 * started or ended, reads that session alone and writes it into the list
 * (`invalidateForSessionPush`), so a working agent costs one small read per
 * change, not every open session.
 *
 * While no Fleet screen is open, a push only marks the read out of date and
 * sends no request (`invalidateWithoutCancelling` reads only active queries).
 * The same holds while the window is hidden: the shell keeps the `session`
 * topic then, but the Fleet screens stop observing the read
 * (`useRunnerSessionCounts`), so a push reads nothing, and showing the window
 * reads the list once if a push marked it out of date. The read keeps
 * `staleTime: Infinity`, so nothing else reads it either. The Fleet loaders
 * call `fetchQuery`, not `ensureQueryData`, so opening Fleet waits for a new
 * read exactly when a push marked the cached one out of date, and shows the
 * cached one at once otherwise. The default `gcTime` of five minutes only
 * bounds memory: after it, the next open reads the list again.
 */
export const fleetSessionsQuery = (client: HerculeClient) => {
  const filter = { status: LIVE_SESSION_STATUSES } as const;
  return queryOptions({
    queryKey: queryKeys.sessions(filter),
    queryFn: () => readEveryPage((page) => client.session.query({ query: { ...filter, ...page } })),
    ...LIVE_KEPT_READ_OPTIONS,
  });
};

/** Reads every project, for the sidebar's project headers. */
export const projectsQuery = (client: HerculeClient) =>
  queryOptions({
    queryKey: queryKeys.projects(),
    queryFn: () => readEveryPage((page) => client.project.query({ query: page })),
    ...SHELL_READ_OPTIONS,
  });

/**
 * Reads every workspace, disposed ones included, because a thread that ended
 * in one is still labelled with it.
 */
export const workspacesQuery = (client: HerculeClient) =>
  queryOptions({
    queryKey: queryKeys.workspaces(),
    queryFn: () => readEveryPage((page) => client.workspace.query({ query: page })),
    ...SHELL_READ_OPTIONS,
  });

/** Reads every resource. A main workspace is labelled with its repo's name. */
export const resourcesQuery = (client: HerculeClient) =>
  queryOptions({
    queryKey: queryKeys.resources(),
    queryFn: () => readEveryPage((page) => client.resource.query({ query: page })),
    ...SHELL_READ_OPTIONS,
  });

/** Reads every runner. A thread on a runner that is offline is drawn as away. */
export const runnersQuery = (client: HerculeClient) =>
  queryOptions({
    queryKey: queryKeys.runners(),
    queryFn: () => readEveryPage((page) => client.runner.query({ query: page })),
    ...SHELL_READ_OPTIONS,
  });

/** Reads every Provider Account with what each runner last learned about it. */
export const providerAccountsQuery = (client: HerculeClient) =>
  queryOptions({
    queryKey: queryKeys.providerAccounts(),
    queryFn: () => client.providerAccount.query(),
    ...SHELL_READ_OPTIONS,
  });

/**
 * Reads every Model Profile with each entry resolved: its model's name, its
 * options and whether it can run now. The composer's model menu and the
 * Settings pages that name a model are built from it, so opening the menu
 * reads nothing.
 */
export const modelProfilesQuery = (client: HerculeClient) =>
  queryOptions({
    queryKey: queryKeys.modelProfiles(),
    queryFn: () => client.modelProfile.query(),
    ...SHELL_READ_OPTIONS,
  });

/** Reads the providers the controller's plugins register, whose names name the accounts. */
export const providersQuery = (client: HerculeClient) =>
  queryOptions({
    queryKey: queryKeys.providers(),
    queryFn: () => client.provider.query(),
    ...SHELL_READ_OPTIONS,
  });

/** Reads the harnesses the controller's plugins register, with what each declares it can do. */
export const harnessesQuery = (client: HerculeClient) =>
  queryOptions({
    queryKey: queryKeys.harnesses(),
    queryFn: () => client.harness.query(),
    ...SHELL_READ_OPTIONS,
  });

/**
 * The options of a read that no live topic covers: the settings, the
 * permission profiles, the controller's record and the workflows. Such a read is fetched again each time a screen that
 * shows it opens, so a change made elsewhere, such as a default model set in
 * the web app, reaches the next Draft Thread and the next opening of
 * Settings > Profile. The screen's loader decides that, see `readOnOpen`.
 *
 * Nothing else fetches it: it never goes stale on its own, so a component
 * that starts reading it, such as the sidebar's draft row, finds it fresh.
 * Like every other read, it is not fetched again when the window gets focus
 * or the network comes back.
 */
const READ_ON_OPEN_OPTIONS = {
  staleTime: Infinity,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
} as const;

/**
 * Reads the controller's settings, whose user part holds the defaults of a new
 * thread and the user's sidebar choices. The shell loads it, because the
 * sidebar draws from it on every screen, so it is kept in the cache for the
 * life of the window like the other reads the shell loads.
 */
export const settingsQuery = (client: HerculeClient) =>
  queryOptions({
    queryKey: queryKeys.settings(),
    queryFn: () => client.settings.read(),
    ...READ_ON_OPEN_OPTIONS,
    gcTime: Infinity,
  });

/**
 * Reads every plain agent. `agent.query` does not list assistants;
 * `assistantsQuery` reads those. No live topic covers agents, so a screen
 * reads it with `readOnOpen`.
 */
export const agentsQuery = (client: HerculeClient) =>
  queryOptions({
    queryKey: queryKeys.agents(),
    queryFn: () => readEveryPage((page) => client.agent.query({ query: page })),
    ...READ_ON_OPEN_OPTIONS,
  });

/** Reads every permission profile, one of which a new thread runs under. */
export const profilesQuery = (client: HerculeClient) =>
  queryOptions({
    queryKey: queryKeys.profiles(),
    queryFn: () => readEveryPage((page) => client.profile.query({ query: page })),
    ...READ_ON_OPEN_OPTIONS,
  });

/**
 * Reads the Skill Library, sorted by name. Settings > Skills holds the
 * `skill` topic while it is open, which keeps the list current.
 */
export const skillsQuery = (client: HerculeClient) =>
  queryOptions({
    queryKey: queryKeys.skills(),
    queryFn: async () => (await client.skill.query()).items,
    ...READ_ON_OPEN_OPTIONS,
  });

/**
 * Reads every MCP Server, sorted by name. Settings > MCP servers and
 * Settings > Connections hold the `mcpServer` topic while they are open,
 * which keeps the list current.
 */
export const mcpServersQuery = (client: HerculeClient) =>
  queryOptions({
    queryKey: queryKeys.mcpServers(),
    queryFn: async () => (await client.mcpServer.query()).items,
    // A refusal, such as a token without `mcp.read`, never changes on a second
    // try, and Settings > Connections leaves its notes out at once.
    retry: isWorthRetrying,
    ...READ_ON_OPEN_OPTIONS,
  });

/**
 * Reads the MCP Server `id`, for its page. A read that fails is not tried
 * again: an id that names no server is an answer, not a fault, and the page
 * goes back to the list.
 */
export const mcpServerQuery = (client: HerculeClient, id: string) =>
  queryOptions({
    queryKey: queryKeys.mcpServer(id),
    queryFn: () => client.mcpServer.read({ params: { id } }),
    retry: false,
    ...READ_ON_OPEN_OPTIONS,
  });

/**
 * How long skills the composer has read count as current. Opening a list
 * reads the skills again only when they are older than this. Without the
 * window, typing a path such as `look at /src/foo` opens the commands list
 * at `/s`, and each opening would make the runner scan the checkouts again
 * (up to 10,000 entries).
 */
const SKILLS_CURRENT_FOR_MS = 5_000;

/**
 * The options of the composer's skill lists. The cached list is shown at
 * once, and read again when it is older than `SKILLS_CURRENT_FOR_MS` and a
 * component starts reading it, such as the composer when the thread opens.
 * The composer also reads it again by hand when a list opens
 * (`readSkillsIfStale`): the repository part comes live from the runner's
 * disk, and no live topic covers it. It is not read again on window focus
 * or reconnect, so an idle window makes no requests.
 *
 * A failed read is not retried: the list says so at once, with the reason,
 * and the next time a list opens reads again.
 */
const OPEN_LIST_READ_OPTIONS = {
  retry: false,
  staleTime: SKILLS_CURRENT_FOR_MS,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
} as const;

/**
 * Reads the skills a started session has: the library part it started with
 * and the repository part found in its checkouts. A session's library part is
 * fixed when it starts, so an edit of the Skill Library does not change it and
 * the `skill` topic does not cover this read.
 */
export const sessionSkillsQuery = (client: HerculeClient, sessionId: string) =>
  queryOptions({
    queryKey: queryKeys.sessionSkills(sessionId),
    queryFn: () => client.session.querySkills({ params: { id: sessionId } }),
    ...OPEN_LIST_READ_OPTIONS,
  });

/**
 * Reads the skills a Draft Thread would have on the runner in `filter`, with
 * the repos it would open. The library part is the library as it is now. The
 * empty filter, a draft that opens no repo, reads the library alone.
 */
export const previewSkillsQuery = (client: HerculeClient, filter: SkillsPreviewFilter) =>
  queryOptions({
    queryKey: queryKeys.previewSkills(filter),
    queryFn: () => client.session.previewSkills({ query: filter }),
    ...OPEN_LIST_READ_OPTIONS,
  });

/**
 * Reads the branches of `search`'s repo on its runner whose name contains
 * `text`, for the starting revision menu while it is open. The runner reads
 * them from its disk and no live topic covers them, so they are read again
 * each time the menu opens, never on window focus or reconnect. While a new
 * text is read, the menu keeps the previous answer of the same repo and
 * runner, never another runner's. A failed read is not
 * retried: the menu says so at once, and opening it again reads again.
 */
export const resourceBranchesQuery = (client: HerculeClient, search: BranchSearch, text: string) =>
  queryOptions({
    queryKey: queryKeys.resourceBranches({ ...search, text }),
    queryFn: () =>
      client.resource.listBranches({
        params: { id: search.resourceId },
        query: { runnerId: search.runnerId, text, maxBranches: MENU_BRANCHES_PER_KIND },
      }),
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    placeholderData: (previous, previousQuery) =>
      previousQuery !== undefined && isBranchReadOf(previousQuery.queryKey, search)
        ? previous
        : undefined,
  });

/**
 * Reads the skills of `options`, from `sessionSkillsQuery` or
 * `previewSkillsQuery`, again when the cached ones are older than
 * `SKILLS_CURRENT_FOR_MS` or there are none, and does nothing otherwise.
 * Returns at once; the read runs in the background and its result or failure
 * reaches the components that read the query. A failure is not thrown here.
 */
export const readSkillsIfStale = (
  queryClient: QueryClient,
  options: ReturnType<typeof sessionSkillsQuery>,
): void => {
  queryClient.fetchQuery(options).catch(() => undefined);
};

/**
 * Reads one skill of the library: its record, its current revision's files
 * and `SKILL.md`, and its history. The `skill` topic keeps it current while
 * its page is open. An error is not retried: a name that names no skill returns 404 on
 * every try, and the page goes back to the list at once.
 */
export const skillQuery = (client: HerculeClient, name: string) =>
  queryOptions({
    queryKey: queryKeys.skill(name),
    queryFn: () => client.skill.read({ params: { name } }),
    retry: false,
    ...READ_ON_OPEN_OPTIONS,
  });

/**
 * Reads what the revision `revisionHash` of skill `name` changes, compared
 * with the skill's current revision at the time of the read. The key sits
 * under the skill's own, so a push naming the skill, or one of the section's
 * own writes, reads it again with the skill: the current revision may have
 * changed since.
 */
export const skillDiffQuery = (client: HerculeClient, name: string, revisionHash: string) =>
  queryOptions({
    queryKey: queryKeys.skillDiff(name, revisionHash),
    queryFn: () => client.skill.diff({ params: { name, revisionHash } }),
    ...READ_ON_OPEN_OPTIONS,
  });

/**
 * Reads the Skill Library's list and every skill's page again, after one of
 * Settings > Skills' own writes. The `skill` topic would bring the change
 * too, but the section does not wait on a push to show what it just did.
 * Returns once the reads of the open screen have answered.
 */
export const readSkillsAgain = async (queryClient: QueryClient): Promise<void> => {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.skills() }),
    queryClient.invalidateQueries({ queryKey: queryKeys.skill() }),
  ]);
};

/**
 * Reads the index of an assistant's memory: `core` first, then each topic's
 * name, size and gist. Memory has no live topic, so a screen that shows it
 * reads it with `readOnOpen`.
 */
export const memoryIndexQuery = (client: HerculeClient, assistantId: string) =>
  queryOptions({
    queryKey: queryKeys.memory(assistantId),
    queryFn: () => client.memory.list({ params: { id: assistantId } }),
    ...READ_ON_OPEN_OPTIONS,
  });

/**
 * Reads one document of an assistant's memory, `core` or a topic, with its
 * body. Memory has no live topic, so a screen that shows it reads it with
 * `readOnOpen`. An error is not retried: a topic the assistant deleted
 * returns 404 on every try, and the page goes back to the section at once.
 * The web app reads it with the same setting.
 */
export const memoryDocumentQuery = (client: HerculeClient, assistantId: string, name: string) =>
  queryOptions({
    queryKey: queryKeys.memory(assistantId, name),
    queryFn: () => client.memory.read({ params: { id: assistantId, name } }),
    retry: false,
    ...READ_ON_OPEN_OPTIONS,
  });

/**
 * Reads `options` once for this opening of a screen, and returns its data.
 *
 * The first time, there is nothing to show, so the screen waits for the
 * read. After that, the data read last is returned at once and the read runs
 * in the background, so opening the screen waits on the controller only the
 * first time. The data never goes stale on its own, so marking it out of
 * date here is what makes it read again. A component that starts reading it
 * while that read runs joins it rather than sending a second one.
 *
 * A screen's loader calls it for each read that no live push keeps current.
 * Fails when the read fails and no earlier data is cached.
 */
export const readOnOpen = <Data>(
  queryClient: QueryClient,
  options: EnsureQueryDataOptions<Data, Error, Data, QueryKey>,
): Promise<Data> => {
  void queryClient.invalidateQueries({ queryKey: options.queryKey, refetchType: "none" });
  return queryClient.ensureQueryData({ ...options, revalidateIfStale: true });
};

/**
 * Finds which of `runners` runs on this Mac, and returns its id, or `null`
 * when none does. Main asks each identity port for the page: the page's
 * Content Security Policy lets it reach only the controller, and a runner
 * lets only the controller's origin read its identity.
 *
 * The key holds each online runner's identity port, so the probe runs again
 * only when those change: a runner comes online, goes away or moves port.
 * The runners read, which the live connection keeps current, decides that.
 * A probe that finds nothing is an answer, not a failure, so it never
 * retries.
 *
 * While a new probe runs, the query keeps the previous answer. Otherwise a
 * runner coming online would blank the draft's machine until the probe
 * returns, and a screen that suspends on the read would flash its fallback.
 */
export const localRunnerQuery = (bridge: Bridge, runners: ReadonlyArray<Runner>) =>
  queryOptions({
    queryKey: queryKeys.localRunner(runners),
    queryFn: () => detectLocalRunner(runners, (port) => bridge.runnerIdentity.read({ port })),
    retry: false,
    placeholderData: keepPreviousData,
    ...LIVE_KEPT_READ_OPTIONS,
  });

/** How many planned tasks a Draft Thread offers to start from. */
const START_TASK_COUNT = 3;

/**
 * The order of the start cards: highest priority first, and newest first among
 * tasks of the same priority. `priority` ascends low to urgent, so urgent
 * first is `desc`.
 */
const START_TASK_SORT = [
  { field: "priority", direction: "desc" },
  { field: "createdAt", direction: "desc" },
] as const;

/**
 * Reads the planned tasks of `projectId` a Draft Thread offers to start from:
 * the three most urgent, newest first within one priority. The key sits under
 * the `tasks` prefix, so a push on the `task` topic reads them again while a
 * Draft Thread shows them.
 *
 * It filters by stage, not status: a Thread's own task sits at `exploring`
 * and has the status `open`, so a status filter would fill the cards with the
 * user's running Threads.
 */
export const startTasksQuery = (client: HerculeClient, projectId: string) =>
  queryOptions({
    queryKey: [
      ...queryKeys.tasks({ projectId, stage: ["planned"] }),
      { sort: START_TASK_SORT, limit: START_TASK_COUNT },
    ],
    queryFn: async (): Promise<readonly Task[]> => {
      const page = await client.task.query({
        query: {
          projectId,
          stage: ["planned"],
          sort: START_TASK_SORT,
          limit: START_TASK_COUNT,
        },
      });
      return page.items;
    },
    ...LIVE_KEPT_READ_OPTIONS,
  });

/**
 * Reads the controller's own record. Its `localRunnerId` is the runner on the
 * controller's machine, or `null` when no runner runs there.
 *
 * Its text generation status can change with a runner or a Provider
 * Account, so pushes on the `runner` and `provider` topics, which the shell
 * holds, read it again. Its default runner and its text generation model
 * can change from the CLI or the web app with no push, so Settings > System
 * and a run's page read it with `readOnOpen`.
 */
export const controllerQuery = (client: HerculeClient) =>
  queryOptions({
    queryKey: queryKeys.controller(),
    queryFn: () => client.controller.read(),
    ...READ_ON_OPEN_OPTIONS,
  });

/**
 * Reads the join tokens that are still unused, for the Add a machine dialog.
 * No live topic covers them, and a token lasts an hour, so the dialog reads
 * them again whenever it creates or revokes one. The dialog creates one as it
 * opens, so every opening reads them, without `readOnOpen`.
 */
export const joinTokensQuery = (client: HerculeClient) =>
  queryOptions({
    queryKey: queryKeys.joinTokens(),
    queryFn: () => client.runner.queryJoinTokens(),
    ...READ_ON_OPEN_OPTIONS,
  });

/**
 * Reads every Connection: for the first run's GitHub step, the default
 * GitHub account on Settings > Profile, and the dot on the Settings list's
 * Connections row.
 */
export const connectionsQuery = (client: HerculeClient) =>
  queryOptions({
    queryKey: queryKeys.connections(),
    queryFn: () => readEveryPage((page) => client.connection.query({ query: page })),
    ...SHELL_READ_OPTIONS,
  });

/**
 * Reads the events each Connection received in the last 24 hours, for
 * Settings > Connections. No live topic covers the counts, and a push for
 * every event would cost more than the counts are worth, so the section reads
 * them each time it opens, see `readOnOpen`. That read is the only one: the
 * section does not read them again when it mounts, also not after the
 * loader's read failed, so the failure stays on screen and a controller that
 * refused once is not asked twice.
 */
export const eventCountsQuery = (client: HerculeClient) =>
  queryOptions({
    queryKey: queryKeys.eventCounts(),
    queryFn: () => client.event.countByConnection(),
    // The controller's refusal, such as an older controller's, never
    // changes on a second try; a dropped connection may.
    retry: isWorthRetrying,
    retryOnMount: false,
    refetchOnMount: false,
    ...READ_ON_OPEN_OPTIONS,
  });

/**
 * Reads one Connection with its intake settings, for the segment of Settings >
 * Signals that edits it. Unlike the listing, `connection.read` works out the
 * value in effect for every kind the Connection's plugin declares. A push on
 * the `connection` topic that names the Connection reads it again, and so
 * does a push on the `plugin` topic, which changes what every Connection of
 * the plugin resolves to. Fails with a `not_found` `ApiError` when no such
 * Connection exists.
 */
export const connectionQuery = (client: HerculeClient, id: string) =>
  queryOptions({
    queryKey: queryKeys.connection(id),
    queryFn: () => client.connection.read({ params: { id } }),
    retry: isWorthRetrying,
    ...LIVE_KEPT_READ_OPTIONS,
  });

/**
 * Reads the choices a Connection's setting offers, for the picker that draws
 * the setting in Settings > Connections. The choices come from the account
 * behind the Connection, so they are read each time the picker opens and
 * dropped as soon as it closes; a failed read is not tried again, because the
 * picker falls back to a plain field.
 */
export const connectionChoicesQuery = (
  client: HerculeClient,
  connectionId: string,
  field: string,
) =>
  queryOptions({
    queryKey: queryKeys.connectionChoices(connectionId, field),
    queryFn: async () =>
      (await client.connection.listChoices({ params: { id: connectionId, field } })).choices,
    gcTime: 0,
    retry: false,
    ...READ_ON_OPEN_OPTIONS,
  });

/**
 * Reads every assistant: for the sidebar, the assistant screen, and the one
 * the first run's room seats in the lobby.
 */
export const assistantsQuery = (client: HerculeClient) =>
  queryOptions({
    queryKey: queryKeys.assistants(),
    queryFn: () => readEveryPage((page) => client.assistant.query({ query: page })),
    ...SHELL_READ_OPTIONS,
  });

/**
 * Reads every open signal, read whole, for the urgent signals' native
 * notifications, which the shell sends main on every screen. A push on the
 * `signal` topic reads it again.
 */
export const openSignalsQuery = (client: HerculeClient) =>
  queryOptions({
    queryKey: queryKeys.signals({ view: "to-do" }),
    queryFn: async () => (await client.signal.query({ query: { view: "to-do" } })).items,
    ...SHELL_READ_OPTIONS,
  });

/**
 * Reads every Ignore Rule, with what each caught, for Settings > Signals. No
 * live topic covers the rules, so the section reads them each time it opens,
 * see `readOnOpen`.
 */
export const ignoreRulesQuery = (client: HerculeClient) =>
  queryOptions({
    queryKey: queryKeys.ignoreRules(),
    queryFn: () => client.ignoreRule.query({ query: {} }),
    ...READ_ON_OPEN_OPTIONS,
  });

/**
 * Reads every plugin, for the names the app gives each source. A push
 * on the `plugin` topic reads it again.
 */
export const pluginsQuery = (client: HerculeClient) =>
  queryOptions({
    queryKey: queryKeys.plugins(),
    queryFn: () => client.plugin.query(),
    ...SHELL_READ_OPTIONS,
  });

/**
 * Reads what the Inbox's rail, search and list head draw: the saved queries
 * with their counts, the Browse sources, the pins, the query fields and the
 * failing sources. It is not shell data: only the Inbox screen reads it, and
 * the route's loader prefetches it. Its key is inside the `inbox` prefix, so
 * the pushes that read the pages read it again.
 */
export const inboxOutlineQuery = (client: HerculeClient) =>
  queryOptions({
    queryKey: queryKeys.inboxOutline(),
    queryFn: () => client.externalEntity.readInboxOutline(),
    ...LIVE_KEPT_READ_OPTIONS,
  });

/**
 * What an Inbox list shows: the scope (a saved query or a Browse value), and
 * the search that narrows it. The same selection names a list to every read.
 */
export interface InboxSelection {
  readonly list: InboxList;
  readonly clauses: ReadonlyArray<InboxClause>;
  readonly text: string;
}

/**
 * Reads the first page of an Inbox list, for what only its size or its
 * facets are wanted (the size of a search in another list). The rows the
 * screen draws are never read through here: the Inbox visit reads them
 * (`buildInboxReader`), so a refetch cannot move a row under the user's eyes.
 */
export const inboxQuery = (client: HerculeClient, selection: InboxSelection) =>
  queryOptions({
    queryKey: queryKeys.inbox(selection),
    queryFn: async ({ signal }) => {
      const reply = await client.externalEntity.queryInbox(
        { payload: { mode: "first", ...selection } },
        { signal },
      );
      if (reply.mode !== "first")
        throw new Error(`The Inbox answered a first read in ${reply.mode} mode.`);
      return reply;
    },
    ...LIVE_KEPT_READ_OPTIONS,
  });

/**
 * Reads the group of linked things that the thing `ref` is in, in full, for
 * the pane of a group (`externalEntity.readInboxGroup`). The key is under the
 * Inbox's, so a push on the Inbox (a link, an unlink) reads it again.
 */
export const inboxGroupQuery = (client: HerculeClient, ref: string) =>
  queryOptions({
    queryKey: [...queryKeys.inbox(), "group", ref],
    queryFn: ({ signal }) => client.externalEntity.readInboxGroup({ payload: { ref } }, { signal }),
    ...LIVE_KEPT_READ_OPTIONS,
  });

/** Returns the cards of a reply by the id of their thing. Module level, so Query keeps the result of one reply. */
const indexCardsById = (reply: {
  readonly cards: ReadonlyArray<EntityCard>;
}): ReadonlyMap<string, EntityCard> => new Map(reply.cards.map((card) => [card.id, card]));

/**
 * Reads the light cards of the things `ids`, in one request
 * (`externalEntity.readCards`), for the cards under a message that carried
 * context. The data is the cards by thing id: a thing that names nothing is
 * not in it. The key holds `ids` in the order asked, under its own prefix
 * (`queryKeys.entityCards`), which a push on `externalEntity`, `connection` or
 * `plugin` reads again.
 */
export const entityCardsQuery = (client: HerculeClient, ids: ReadonlyArray<string>) =>
  queryOptions({
    queryKey: queryKeys.entityCards(ids),
    queryFn: ({ signal }) =>
      client.externalEntity.readCards({ payload: { ids: [...ids] } }, { signal }),
    select: indexCardsById,
    retry: isWorthRetrying,
    ...LIVE_KEPT_READ_OPTIONS,
  });

/**
 * Reads the values of one field among the things of a list, for the search's
 * suggestions. The key is under the Inbox's, so a push on the Inbox reads the
 * values again. `input` is `undefined` while no clause is being typed, and
 * then nothing is read. A newer input replaces an older one, which aborts.
 */
export const inboxValuesQuery = (client: HerculeClient, input: InboxValueQuery | undefined) =>
  queryOptions({
    queryKey: [...queryKeys.inbox(), "values", input ?? null],
    queryFn:
      input === undefined
        ? skipToken
        : ({ signal }) => client.externalEntity.suggestInboxValues({ payload: input }, { signal }),
    retry: false,
    ...LIVE_KEPT_READ_OPTIONS,
    gcTime: 30_000,
  });

/**
 * Reads one External Entity whole, as the open card of the Inbox draws it: the
 * card's own record with the places above it, its links, and whether its
 * plugin is still active. A push on the `externalEntity` topic reads it again.
 * It fails `NotFound` for a record that is not a full card.
 */
export const entityQuery = (client: HerculeClient, id: string) =>
  queryOptions({
    queryKey: queryKeys.externalEntity(id),
    queryFn: () => client.externalEntity.read({ params: { id } }),
    ...LIVE_KEPT_READ_OPTIONS,
  });

/**
 * Reads which Project the things `ids` point at (`externalEntity.matchProject`),
 * for the start-thread dialog. The key is under the entity prefix, so a push
 * about the things reads it again, and it is the same for any order of `ids`.
 */
export const projectMatchQuery = (client: HerculeClient, ids: readonly string[]) =>
  queryOptions({
    queryKey: [...queryKeys.externalEntity(), "project-match", [...ids].sort()],
    queryFn: ({ signal }) =>
      client.externalEntity.matchProject({ payload: { ids: [...ids] } }, { signal }),
    ...LIVE_KEPT_READ_OPTIONS,
    gcTime: 30_000,
  });

/**
 * Reads what the source of one External Entity shows of it in the Inbox's pane
 * (`externalEntity.readBlocks`): the plugin's own blocks. The read goes to the
 * source, so it never retries (a source that cannot be read answers with one
 * quiet line in the pane) and no push reads it again. It is never stale, so
 * an open pane sets no timer for it (the app is idle when nothing changes);
 * what was read is kept for a minute after the pane leaves the thing, so
 * walking back shows its blocks at once and a thing visited after longer reads
 * them again.
 */
export const entityBlocksQuery = (client: HerculeClient, id: string) =>
  queryOptions({
    queryKey: ["external-entity-blocks", id],
    queryFn: ({ signal }) => client.externalEntity.readBlocks({ params: { id } }, { signal }),
    retry: false,
    staleTime: Infinity,
    gcTime: 60_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

/**
 * Reads whether any live Task has a failed run, for the sidebar's dot, which
 * shows on every screen. The answer is one boolean, so the dot has no number.
 * A plain `task` push reads it again, and the controller sends one when a
 * failure starts or ends. A derived push does not (see `buildQueryKeys`).
 */
export const taskAttentionQuery = (client: HerculeClient) =>
  queryOptions({
    queryKey: queryKeys.taskAttention(),
    queryFn: () => client.task.readAttention(),
    ...SHELL_READ_OPTIONS,
  });

/**
 * Reads the sidebar's Inbox numbers: how many things wait, and the newest
 * arrival. It is shell data, drawn on every screen, so it stays small. A push
 * on `task`, `signal` or `externalEntity` reads it again.
 */
export const inboxCountQuery = (client: HerculeClient) =>
  queryOptions({
    queryKey: queryKeys.inboxCount(),
    queryFn: () => client.externalEntity.countInbox(),
    ...SHELL_READ_OPTIONS,
  });

/**
 * Counts the notifications created since `since`, the marker of the user's
 * last visit to the Notifications screen, or all of them without it, up to
 * the cap above which the sidebar reads "99+". The controller counts them
 * without sending them. A push on `notification` reads it again, and a visit,
 * which moves the marker, reads it under a new key.
 *
 * It is not shell data, though the sidebar draws it on every screen. The
 * Notifications row reads it without suspending and draws no count until it
 * answers, so the shell's first paint never waits on it and a failed read
 * never fails the shell. It keeps Query's usual lifetime, so the count under
 * a marker a visit has moved past leaves the cache five minutes later,
 * instead of one entry piling up per visit in a window left open for days.
 */
export const unseenNotificationCountQuery = (client: HerculeClient, since: string | undefined) =>
  queryOptions({
    queryKey: queryKeys.unseenNotificationCount(since),
    queryFn: () => readUnseenNotificationCount(client, since),
    ...LIVE_KEPT_READ_OPTIONS,
  });

/**
 * Reads what the Add to Work sheet lists before the user types: the things
 * that concern them and have no Task yet, under `contextRef` when the sheet
 * has a context chosen. A push on the `externalEntity` topic reads it again,
 * so a poll can add to the list while the sheet is open.
 */
export const entitySuggestionsQuery = (client: HerculeClient, contextRef: string | undefined) =>
  queryOptions({
    queryKey: [...queryKeys.entitySuggestions(), contextRef ?? null],
    queryFn: () =>
      client.externalEntity.listSuggestions({
        query: contextRef === undefined ? {} : { contextRef },
      }),
    retry: false,
    ...LIVE_KEPT_READ_OPTIONS,
  });

/**
 * Searches a source live, for the Add to Work sheet: `search` is the source,
 * the words (or one pasted link) and the context to search in. With no
 * `search`, nothing is read.
 *
 * Each search has its own key, so an answer belongs to the words it was asked
 * for. A newer search never shows an older answer, because the sheet reads
 * only the key of the newest, and no earlier answer stands in for it while
 * it waits (no placeholder). The answer is kept no longer than the sheet
 * shows it: a source's answer is never stored, and a thing that was added
 * since must read as added the next time.
 */
export const entitySearchQuery = (client: HerculeClient, search: EntitySearchQuery | undefined) =>
  queryOptions({
    queryKey: [
      "entity-search",
      search?.source ?? null,
      search?.text ?? null,
      search?.scopeRef ?? null,
    ],
    // The signal aborts the request once a newer search replaces this one.
    queryFn:
      search === undefined
        ? skipToken
        : ({ signal }) => client.externalEntity.search({ query: search }, { signal }),
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });

/** How many older threads the palette asks for; it shows at most 8 of them. */
const PALETTE_OLDER_THREADS_LIMIT = 20;

/** How many rows the palette asks for in each of its other server sections. */
const PALETTE_SECTION_LIMIT = 5;

/** The palette's server sections: the places its searches look in. */
export type PaletteSearchSource = "olderThreads" | "transcripts" | "tasks" | "inbox";

/**
 * The read of one of the command palette's server sections for `text`: it
 * reads nothing when `text` is undefined.
 *
 * The key sits outside every live prefix, so a push never reads it again, and
 * a query nobody observes any more, because the user typed on, aborts its
 * request through the signal. The answer is not kept (`gcTime: 0`): the
 * palette asks again each time it opens, and what it finds changes meanwhile.
 * It is not read again on a window focus or a reconnect either: with
 * `staleTime: 0` that would run the search anew and reorder the rows with no
 * keystroke. A failure is logged once, and not when the user's typing aborted
 * the request.
 */
const paletteSearchQuery = <Row>(
  source: PaletteSearchSource,
  text: string | undefined,
  read: (text: string, signal: AbortSignal) => Promise<readonly Row[]>,
) =>
  queryOptions({
    queryKey: ["palette-search", source, text ?? null],
    queryFn:
      text === undefined
        ? skipToken
        : async ({ signal }) => {
            try {
              return await read(text, signal);
            } catch (error) {
              if (!signal.aborted) console.error(`Could not search ${source}:`, error);
              throw error;
            }
          },
    retry: false,
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

/**
 * Searches the Threads the sidebar's read does not hold by `text`
 * (`session.query`), for the palette's "Older threads": the Threads marked
 * Done before the sidebar's cutoff (`readDoneSince`, the same one, so the two
 * reads split the Done Threads between them), not archived. Asking for exactly
 * the complement means the sidebar's own matches, however many, can never
 * crowd an older thread out of the answer.
 */
export const paletteOlderThreadsQuery = (client: HerculeClient, text: string | undefined) =>
  paletteSearchQuery("olderThreads", text, async (words, signal) => {
    const page = await client.session.query(
      {
        query: {
          kind: ["thread"],
          text: words,
          done: true,
          doneBefore: readDoneSince(client),
          archived: false,
          limit: PALETTE_OLDER_THREADS_LIMIT,
        },
      },
      { signal },
    );
    return page.items;
  });

/**
 * Searches what was said in Threads for `text` (`transcript.query`), for the
 * palette's "In transcripts": the best passage of each Thread that is not
 * archived, best first.
 */
export const paletteTranscriptsQuery = (client: HerculeClient, text: string | undefined) =>
  paletteSearchQuery("transcripts", text, async (words, signal) => {
    const page = await client.transcript.query(
      {
        query: {
          text: words,
          kind: ["thread"],
          archived: false,
          bestPerSession: true,
          limit: PALETTE_SECTION_LIMIT,
        },
      },
      { signal },
    );
    return page.items;
  });

/** Searches the Tasks by `text` (`task.query`), best first, for the palette's "Tasks". */
export const paletteTasksQuery = (client: HerculeClient, text: string | undefined) =>
  paletteSearchQuery("tasks", text, async (words, signal) => {
    const page = await client.task.query(
      { query: { text: words, limit: PALETTE_SECTION_LIMIT } },
      { signal },
    );
    return page.items;
  });

/**
 * Searches the Inbox's "Everything" list by `text` (`externalEntity.queryInbox`
 * in `find` mode), for the palette's "Inbox". `find` reads the matching things
 * and nothing else: no groups, no total, no facets. Text the Inbox's search
 * refuses, longer than 200 characters or of
 * more than 12 words, finds nothing.
 */
export const paletteInboxQuery = (client: HerculeClient, text: string | undefined) =>
  paletteSearchQuery("inbox", text, async (words, signal) => {
    if (words.length > MAX_INBOX_TEXT_LENGTH || words.split(/\s+/).length > MAX_SEARCH_WORDS)
      return [];
    const reply = await client.externalEntity.queryInbox(
      {
        payload: {
          mode: "find",
          list: { savedQuery: CORE_SAVED_QUERY_IDS.everything },
          text: words,
          limit: PALETTE_SECTION_LIMIT,
        },
      },
      { signal },
    );
    if (reply.mode !== "find")
      throw new Error(`The Inbox answered a find read in ${reply.mode} mode.`);
    return reply.things;
  });

/**
 * Reads every workflow: the workflow list's rows. The shell holds no
 * `workflow` topic, because the controller pushes on it at every cron fire.
 * The workflows page holds it while it is mounted and the window is visible
 * (`useScreenTopicsLive`), so a push reads the list again there.
 */
export const workflowsQuery = (client: HerculeClient) =>
  queryOptions({
    queryKey: queryKeys.workflows(),
    queryFn: () => readEveryPage((page) => client.workflow.query({ query: page })),
    ...READ_ON_OPEN_OPTIONS,
  });

/**
 * Reads every trigger of every workflow, for the workflow list's Starts on,
 * Next, and a trigger in error. A trigger is part of its workflow, so a push
 * on the `workflow` topic reads it again.
 */
export const triggersQuery = (client: HerculeClient) =>
  queryOptions({
    queryKey: queryKeys.triggers(),
    queryFn: () => readEveryPage((page) => client.trigger.query({ query: page })),
    ...LIVE_KEPT_READ_OPTIONS,
  });

/**
 * Reads the user's triage, with its last run (Settings > Triage). Its key
 * sits under the `runs` prefix, so a push on the `run` topic reads it again
 * while the section is open.
 */
export const triageQuery = (client: HerculeClient) =>
  queryOptions({
    queryKey: queryKeys.triage(),
    queryFn: () => client.triage.read(),
    ...READ_ON_OPEN_OPTIONS,
  });

/** How many of a workflow's newest runs its strip in the workflow list shows. */
export const STRIP_RUN_LIMIT = 20;

/**
 * Reads every workflow's newest runs, at most `STRIP_RUN_LIMIT` per workflow,
 * each workflow's newest first: the strips of the workflow list, in one read
 * rather than one per workflow. Its key sits under the `runs` prefix, so a
 * push on the `run` topic reads it again.
 */
export const newestRunsQuery = (client: HerculeClient) =>
  queryOptions({
    queryKey: queryKeys.runs({ newestPerWorkflow: STRIP_RUN_LIMIT }),
    queryFn: () =>
      readEveryPage((page) =>
        client.run.query({ query: { newestPerWorkflow: STRIP_RUN_LIMIT, ...page } }),
      ),
    ...LIVE_KEPT_READ_OPTIONS,
  });

/**
 * Reads every run with the status `status`. The workflow list reads the
 * `running` runs and the `pending` ones, which are its Running group: the
 * filter takes one status, so it takes two reads. Its key sits under the
 * `runs` prefix, so a push on the `run` topic reads it again.
 */
export const liveRunsQuery = (client: HerculeClient, status: "running" | "pending") =>
  queryOptions({
    queryKey: queryKeys.runs({ status }),
    queryFn: () => readEveryPage((page) => client.run.query({ query: { status, ...page } })),
    ...LIVE_KEPT_READ_OPTIONS,
  });

/**
 * Reads one workflow with its stored YAML source, for its page, which parses
 * the source to draw the graph. A push on the `workflow` topic that names the
 * workflow reads it again. A workflow that does not exist is not read again:
 * the page shows that it was not found.
 */
export const workflowQuery = (client: HerculeClient, workflowId: string) =>
  queryOptions({
    queryKey: queryKeys.workflow(workflowId),
    queryFn: () => client.workflow.read({ params: { id: workflowId } }),
    retry: isWorthRetrying,
    ...LIVE_KEPT_READ_OPTIONS,
  });

/**
 * Reads the workflow actions, whose names label a graph's action steps. No
 * topic covers them: they change only when a plugin is turned on or off, so
 * the open workflow reads them each time it opens, see `readOnOpen`.
 */
export const workflowActionsQuery = (client: HerculeClient) =>
  queryOptions({
    queryKey: queryKeys.workflowActions(),
    queryFn: () => client.workflowAction.query(),
    ...READ_ON_OPEN_OPTIONS,
  });

/**
 * Reads a workflow's runs, newest first, a page at a time, for the open
 * workflow's Runs list. A workflow can have thousands of runs, so the list
 * reads the next page only when the user scrolls to the end of the last. Its
 * key sits under the `runs` prefix, so a push on the `run` topic reads the
 * pages read so far again.
 */
export const workflowRunsQuery = (client: HerculeClient, workflowId: string) =>
  infiniteQueryOptions({
    queryKey: queryKeys.runs({ workflowId }),
    queryFn: ({ pageParam }) =>
      client.run.query({
        query: pageParam === undefined ? { workflowId } : { workflowId, cursor: pageParam },
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor,
    ...LIVE_KEPT_READ_OPTIONS,
  });

/**
 * Reads every run of a workflow that was live at some moment of `day`: one
 * day of the Runs tab's timeline. It reads the runs created before the day
 * ended that had not ended before it started, so a run that waits on the
 * user for days shows on each of them. Its key sits under the `runs`
 * prefix, so a push on the `run` topic reads it again.
 */
export const workflowDayRunsQuery = (
  client: HerculeClient,
  workflowId: string,
  day: TimelineDay,
) => {
  const activeSince = day.start.toISOString();
  const until = day.end.toISOString();
  return queryOptions({
    queryKey: queryKeys.runs({ workflowId, activeSince, until }),
    queryFn: () =>
      readEveryPage((page) =>
        client.run.query({ query: { workflowId, activeSince, until, ...page } }),
      ),
    ...LIVE_KEPT_READ_OPTIONS,
  });
};

/**
 * Reads one run with its plan and step records, for its page. A push on the
 * `run` topic that names the run reads it again. Fails with a `not_found`
 * `ApiError` when no run has the id, which is not tried again: the page shows
 * that the run was not found.
 */
export const runQuery = (client: HerculeClient, runId: string) =>
  queryOptions({
    queryKey: queryKeys.run(runId),
    queryFn: () => client.run.read({ params: { id: runId } }),
    retry: isWorthRetrying,
    ...LIVE_KEPT_READ_OPTIONS,
  });

/**
 * Reads the name of the workflow run `runId` was started from, and keeps
 * only that string, for a machine's Running here.
 *
 * A run's plan is frozen when the run starts, so the name never changes. A
 * name that was read successfully is kept for the life of the window and is
 * never read again (`staleTime` and `gcTime` are `Infinity`). The key is
 * outside the `run` and `runs` prefixes on purpose: a `run` push, which
 * comes with every step, would otherwise read the whole run again just to
 * find the same name. The cache holds the name only, not the run, whose step
 * records change.
 *
 * Fails like `runQuery` when no run has the id. A failed read is not retried
 * (`retry: false`) and leaves no data, so the caller draws the session's own
 * title instead. The read is tried again the next time the section mounts or
 * the page opens.
 */
export const runWorkflowNameQuery = (client: HerculeClient, runId: string) =>
  queryOptions({
    queryKey: ["run-workflow-name", runId],
    queryFn: async () => (await client.run.read({ params: { id: runId } })).plan.name,
    retry: false,
    staleTime: Infinity,
    gcTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

/**
 * Reads every session a run's agent steps started, for the run's page: what
 * a waiting step asks, and a step's model, tokens and tool calls. Its key
 * sits under the `sessions` prefix, so a push on the `session` topic, which
 * the shell holds, reads it again.
 */
export const runSessionsQuery = (client: HerculeClient, runId: string) =>
  queryOptions({
    queryKey: queryKeys.sessions({ runId }),
    queryFn: () => readEveryPage((page) => client.session.query({ query: { runId, ...page } })),
    ...LIVE_KEPT_READ_OPTIONS,
  });

/**
 * Starts reading the workflow `workflowId`, which a run was started from,
 * unless an earlier read found it gone. Resolves when the read ends, and
 * never fails: a deleted workflow answers `not_found`, which the run's page
 * and a step session's header show as "deleted" rather than as a failure.
 */
export const prefetchRunWorkflow = (
  queryClient: QueryClient,
  client: HerculeClient,
  workflowId: string,
): Promise<void> => {
  const workflow = workflowQuery(client, workflowId);
  if (isNotFound(queryClient.getQueryState(workflow.queryKey)?.error)) return Promise.resolve();
  return queryClient.prefetchQuery(workflow);
};

/**
 * Reads every session the agent steps of the runs `runIds` started, exited
 * ones included, for the Office: a run's sessions stay in the Office until
 * the run ends. The ids are sorted, so the same runs in another order share
 * one read, and no ids reads nothing. Its key sits under the `sessions`
 * prefix, so a push on the `session` topic, which the shell holds, reads it
 * again.
 */
export const liveRunSessionsQuery = (client: HerculeClient, runIds: readonly string[]) => {
  const sortedRunIds = [...runIds].sort();
  return queryOptions({
    queryKey:
      sortedRunIds.length === 0
        ? [...queryKeys.sessions(), "of no run"]
        : queryKeys.sessions({ runId: sortedRunIds }),
    queryFn: () => readRunSessions(client, sortedRunIds),
    ...LIVE_KEPT_READ_OPTIONS,
  });
};

/**
 * Reads what the Office draws beyond the shell's reads, so the Office opens
 * with every colleague in place: the runs that are pending or running, and
 * the sessions of those runs.
 *
 * `opening` is true when the Office opens, rather than when only its
 * drawer changes. It then also reads the work that ended a moment ago, and
 * reads the live runs afresh rather than from the cache: the Office holds
 * the `run` topic only while it is open, so the cached lists can still hold
 * a run that finished since it was last open.
 */
export const ensureOfficeData = async (
  queryClient: QueryClient,
  client: HerculeClient,
  opening: boolean,
): Promise<void> => {
  const readLiveRuns = (status: "running" | "pending") =>
    opening
      ? queryClient.fetchQuery({ ...liveRunsQuery(client, status), staleTime: 0 })
      : queryClient.ensureQueryData(liveRunsQuery(client, status));
  const [running, pending] = await Promise.all([
    readLiveRuns("running"),
    readLiveRuns("pending"),
    opening ? queryClient.fetchQuery({ ...endedWorkQuery(client), staleTime: 0 }) : undefined,
  ]);
  const runIds = [...running, ...pending].map((run) => run.id);
  await queryClient.ensureQueryData(liveRunSessionsQuery(client, runIds));
};

/** The records of the work that ended a moment ago, as `endedWorkQuery` reads them. */
export interface EndedWorkRecords {
  /** The earliest end read, as an ISO 8601 time. */
  readonly since: string;
  /** The runs that finished since `since`. */
  readonly runs: readonly RunSummary[];
  /**
   * The sessions an Agent spawned that exited since `since`, and every
   * session of the runs in `runs`.
   */
  readonly sessions: readonly Session[];
}

/**
 * Reads the work that ended in the last `WALK_CATCH_UP_SECONDS`, for the
 * world the Office opens on: a colleague whose work ended in that time may
 * still be walking out. It reads the runs that finished in that time with
 * their sessions, and the Agents' sessions that exited in that time, except
 * the archived ones, which have left the app. The Threads marked Done in the
 * last 14 days are in `threadsQuery` already.
 *
 * The data never goes stale on its own, and no push reads it again: only
 * the Office's first world reads it. `ensureOfficeData` reads it afresh
 * each time the Office opens.
 */
export const endedWorkQuery = (client: HerculeClient) =>
  queryOptions({
    queryKey: queryKeys.endedWork(),
    queryFn: async (): Promise<EndedWorkRecords> => {
      const since = new Date(Date.now() - WALK_CATCH_UP_SECONDS * 1000).toISOString();
      const [activeRuns, sessions] = await Promise.all([
        readEveryPage((page) => client.run.query({ query: { activeSince: since, ...page } })),
        readEveryPage((page) =>
          client.session.query({
            query: {
              kind: ["agent", "run", "assistant"],
              status: "exited",
              activeSince: since,
              archived: false,
              ...page,
            },
          }),
        ),
      ]);
      const runs = activeRuns.filter((run) => "finishedAt" in run);
      const runSessions = await readRunSessions(
        client,
        runs.map((run) => run.id),
      );
      return { since, runs, sessions: [...sessions, ...runSessions] };
    },
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

/**
 * Reads every re-run of a run, newest first, for the re-run links of its
 * page. Its key sits under the `runs` prefix, so a push on the `run` topic
 * reads it again, which also brings in a re-run started while the page is
 * open.
 */
export const rerunsQuery = (client: HerculeClient, runId: string) =>
  queryOptions({
    queryKey: queryKeys.runs({ originalRunId: runId }),
    queryFn: () =>
      readEveryPage((page) => client.run.query({ query: { originalRunId: runId, ...page } })),
    ...LIVE_KEPT_READ_OPTIONS,
  });

/**
 * Checks whether a failed read, such as a thread's records or an assistant's
 * current session, is worth trying again. Returns `true` for the first three
 * failures that got no answer from the controller, such as a dropped
 * connection, and `false` for an `ApiError`.
 *
 * An `ApiError` is the controller's answer, and asking again gets the same
 * answer: a thread that does not exist keeps not existing, and a read that is
 * forbidden stays forbidden. The not-found screen and the render failure then
 * show at once, rather than after several seconds of retries.
 */
const isWorthRetrying = (failureCount: number, error: Error): boolean =>
  !(error instanceof ApiError) && failureCount < 3;

/**
 * Reads a conversation's current session: the newest session that answers
 * it, or null when none has started yet. An assistant's pose is drawn from
 * the current session of its main conversation. The server picks the newest,
 * because a list filtered here could be cut off at its page size and then
 * return an older session.
 *
 * A push on the `session` topic reads it again only when the push names a
 * session of this conversation, since only such a session can be or replace
 * its current one. The web app keys the same read the same way.
 */
export const currentConversationSessionQuery = (client: HerculeClient, conversationId: string) =>
  queryOptions({
    queryKey: queryKeys.conversationSession(conversationId),
    queryFn: async (): Promise<Session | null> => {
      const page = await client.session.query({
        query: { conversationId, sort: [{ field: "createdAt", direction: "desc" }], limit: 1 },
      });
      return page.items[0] ?? null;
    },
    retry: isWorthRetrying,
    ...SHELL_READ_OPTIONS,
  });

/**
 * Reads one page of a conversation's messages, newest first: the newest page
 * when `cursor` is `undefined`, else the page the cursor points to, which
 * holds older messages.
 */
export const readMessagePage = (
  client: HerculeClient,
  conversationId: string,
  cursor: string | undefined,
) =>
  client.conversation.queryMessages({
    params: { id: conversationId },
    query: {
      sort: [{ field: "position", direction: "desc" }],
      limit: DEFAULT_PAGE_LIMIT,
      ...(cursor === undefined ? {} : { cursor }),
    },
  });

/**
 * Removes the query `queryKey` from `queryClient` once nothing observes it.
 * A screen that alone keeps a query current calls it from its effect
 * cleanup, so the cache does not hold the query out of date after the
 * screen unmounts.
 *
 * The check runs after the current commit, not at once. In development
 * React's StrictMode runs every effect's cleanup and then the effect again
 * when a component mounts, and the query's observers subscribe again in
 * between. Removed at once, the query would leave them reading an entry the
 * cache no longer holds, and the screen would read it again without end.
 */
export const removeQueryOnceUnobserved = (queryClient: QueryClient, queryKey: QueryKey): void => {
  setTimeout(() => {
    const query = queryClient.getQueryCache().find({ queryKey, exact: true });
    if (query !== undefined && query.getObserversCount() === 0) {
      queryClient.getQueryCache().remove(query);
    }
  }, 0);
};

/**
 * Reads a conversation's messages a page at a time, newest page first, for an
 * assistant's Conversation. The first read holds the newest page only; each
 * `fetchNextPage` adds the page of older messages before it, as the user
 * scrolls up.
 *
 * Nothing reads the pages again on its own. While the Conversation is open,
 * a push on the `conversation` topic reads the newest page and merges it into
 * the held pages (see `useConversationLive`), so the pages read earlier are
 * never read twice. The pages are dropped when the Conversation unmounts,
 * so opening it again reads the newest page afresh.
 */
export const conversationMessagesQuery = (client: HerculeClient, conversationId: string) =>
  infiniteQueryOptions({
    queryKey: queryKeys.conversationMessages(conversationId),
    queryFn: ({ pageParam }) => readMessagePage(client, conversationId, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor,
    retry: isWorthRetrying,
    ...LIVE_KEPT_READ_OPTIONS,
  });

/**
 * Replaces the pages of the conversation `conversationId` held in
 * `queryClient` with `update` applied to them. Resolves once the change is
 * in the cache. Does nothing while no pages are held: the user has left the
 * Conversation, and an entry created now would hold a newest page with no
 * history before it, which nothing would read again.
 *
 * While an earlier page is being read, the change is made twice: at once,
 * and again when that read ends. A read of a page writes back the pages it
 * found when it started, with the new page added, so it would undo a change
 * made in between. `update` must give the same pages when applied twice.
 */
const updateHeldMessages = async (
  queryClient: QueryClient,
  conversationId: string,
  update: (held: MessagePages) => MessagePages,
): Promise<void> => {
  const queryKey = queryKeys.conversationMessages(conversationId);
  const apply = (): void => {
    // An updater that returns undefined leaves the cache as it is, and
    // creates no entry.
    queryClient.setQueryData<MessagePages>(queryKey, (held) =>
      held === undefined ? undefined : update(held),
    );
  };
  apply();
  const query = queryClient.getQueryCache().find({ queryKey, exact: true });
  const reading = query?.state.fetchStatus === "fetching" ? query.promise : undefined;
  if (reading === undefined) return;
  await reading.catch(() => undefined);
  apply();
};

/**
 * Merges `newest`, a fresh read of the newest messages, into the pages of the
 * conversation `conversationId` held in `queryClient`, by
 * `mergeNewestMessagePage`. Resolves once the merge is in the cache. Does
 * nothing while no pages are held (see `updateHeldMessages`).
 */
export const storeNewestMessages = (
  queryClient: QueryClient,
  conversationId: string,
  newest: MessagePage,
): Promise<void> =>
  updateHeldMessages(queryClient, conversationId, (held) => mergeNewestMessagePage(held, newest));

/**
 * Stores `message`, which the user has just sent, in the pages of the
 * conversation `conversationId` held in `queryClient`, as
 * `mergeSentMessage` decides:
 *
 * - when it comes right after the newest message held, it is merged into
 *   the newest page;
 * - when more messages were stored since, the newest page is read and
 *   merged instead, because the message alone would leave a gap before it.
 *   When that read fails, nothing is stored: the `conversation` push that
 *   follows every stored message reads the newest page again;
 * - while no pages are held, because the user has left the Conversation,
 *   nothing is stored.
 *
 * Resolves once the message is in the cache, or nothing will be stored.
 */
export const storeSentMessage = async (
  queryClient: QueryClient,
  client: HerculeClient,
  conversationId: string,
  message: ConversationMessage,
): Promise<void> => {
  const held = queryClient.getQueryData<MessagePages>(
    queryKeys.conversationMessages(conversationId),
  );
  const merge = mergeSentMessage(held, message);
  if (merge.kind === "nothing-held") return;
  if (merge.kind === "merged") {
    await updateHeldMessages(queryClient, conversationId, (pages) => {
      const again = mergeSentMessage(pages, message);
      return again.kind === "merged" ? again.pages : pages;
    });
    return;
  }
  const newest = await readMessagePage(client, conversationId, undefined).catch(() => null);
  if (newest !== null) await storeNewestMessages(queryClient, conversationId, newest);
};

/**
 * Reads the rows of a session's running turn, oldest first: the rows from its
 * newest `turn.started` on, or every row when the session has none. An
 * assistant's Conversation draws the reply being written from them.
 *
 * The transcript is read newest first, a page at a time, and the read stops
 * at the page that holds the newest `turn.started`. A long conversation then
 * costs one or two pages, not its whole history.
 *
 * After this read, only the live connection changes the cached rows:
 * `useSessionLive` merges each row the session's stream delivers, trimmed by
 * `trimToRunningTurn` so the entry keeps holding the running turn alone
 * when the next turn starts, and reads the rows again when the stream
 * reports a reset. The rows are dropped when the Conversation showing the
 * session unmounts.
 */
export const runningTurnQuery = (client: HerculeClient, sessionId: string) =>
  queryOptions({
    queryKey: queryKeys.runningTurn(sessionId),
    queryFn: async (): Promise<readonly TranscriptRow[]> => {
      const rowsNewestFirst: TranscriptRow[] = [];
      let cursor: string | undefined;
      for (;;) {
        const page = await client.transcript.read({
          params: { id: sessionId },
          query: {
            sort: [{ field: "position", direction: "desc" }],
            limit: MAX_PAGE_LIMIT,
            ...(cursor === undefined ? {} : { cursor }),
          },
        });
        rowsNewestFirst.push(...page.items);
        const collected = collectRunningTurnRows(rowsNewestFirst);
        if (collected.reachedTurnStart || page.nextCursor === undefined) return collected.rows;
        cursor = page.nextCursor;
      }
    },
    retry: isWorthRetrying,
    ...LIVE_KEPT_READ_OPTIONS,
  });

/**
 * Reads the Review Comments of the session `sessionId` that the app draws:
 * the open, included and sent ones, oldest first, following the cursor to
 * the last page. A dismissed comment is drawn nowhere. The Changes margin,
 * the composer's chips, the queued inputs' chips and the Thread Card all
 * read it. A push on the `reviewComment` topic that names the session reads
 * it again.
 */
export const reviewCommentsQuery = (client: HerculeClient, sessionId: string) =>
  queryOptions({
    queryKey: queryKeys.reviewComments(sessionId),
    queryFn: async ({ signal }): Promise<readonly ReviewComment[]> => {
      const comments: ReviewComment[] = [];
      let cursor: string | undefined;
      for (;;) {
        // A cancelled read stops between pages too, and sends no more of them.
        signal.throwIfAborted();
        const page = await client.reviewComment.query(
          {
            params: { id: sessionId },
            query: {
              state: ["open", "included", "sent"],
              limit: MAX_PAGE_LIMIT,
              ...(cursor === undefined ? {} : { cursor }),
            },
          },
          { signal },
        );
        comments.push(...page.items);
        if (page.nextCursor === undefined) return comments;
        cursor = page.nextCursor;
      }
    },
    retry: isWorthRetrying,
    ...LIVE_KEPT_READ_OPTIONS,
  });

/** Reads the signed-in user's name, for the sidebar's foot and Settings > Profile. */
export const userQuery = (client: HerculeClient) =>
  queryOptions({
    queryKey: queryKeys.user(),
    queryFn: () => client.user.read(),
    ...SHELL_READ_OPTIONS,
  });

/**
 * Reads a stored image, one a user sent or one a tool returned, at full
 * size, as a `Blob`, for the lightbox. An image never changes once
 * uploaded, so the entry never goes stale. It is dropped a minute after the
 * lightbox closes, so a full-size image is not held after it is shown.
 *
 * An upload puts its file here as soon as it succeeds, so the image the user
 * just sent is not read back from the controller.
 */
export const attachmentContentQuery = (client: HerculeClient, id: string) =>
  queryOptions({
    queryKey: queryKeys.attachmentContent(id),
    queryFn: () => client.readAttachmentContent(id),
    staleTime: Infinity,
    gcTime: 60_000,
  });

/**
 * Builds a thumbnail of a stored image, at most `width` × `height` device
 * pixels and fitted to that box as `fit` says, for the images above a user's
 * bubble, in a queued input's row, and under a tool's step.
 * Only the small WebP is cached: the image's full bytes are taken from the
 * cache when an upload left them there, and read from the controller
 * otherwise, and are dropped once the thumbnail is built.
 *
 * Like the image, the thumbnail never goes stale, and it is dropped a minute
 * after no row shows it. A build that no row waits for any more is cancelled
 * before it decodes the image. A failed build is not tried again: an image
 * Chromium cannot decode does not change.
 */
export const attachmentThumbnailQuery = (
  client: HerculeClient,
  queryClient: QueryClient,
  id: string,
  width: number,
  height: number,
  fit: ThumbnailFit,
) =>
  queryOptions({
    queryKey: [...queryKeys.attachmentContent(id), "thumbnail", width, height, fit] as const,
    queryFn: async ({ signal }) => {
      const content =
        queryClient.getQueryData(attachmentContentQuery(client, id).queryKey) ??
        (await client.readAttachmentContent(id));
      return buildThumbnail(content, width, height, fit, signal);
    },
    staleTime: Infinity,
    gcTime: 60_000,
    retry: false,
  });

/**
 * Reads one thread's session, for the thread screen. A push on the `session`
 * topic that names the thread reads it again. Fails with a `not_found`
 * `ApiError` when no such session exists.
 */
export const sessionQuery = (client: HerculeClient, id: string) =>
  queryOptions({
    queryKey: queryKeys.session(id),
    queryFn: () => client.session.read({ params: { id } }),
    retry: isWorthRetrying,
    ...LIVE_KEPT_READ_OPTIONS,
  });

/**
 * Reads one Task: its title and stage, which a thread's card draws. A plain
 * `task` push that names it reads it again.
 */
export const taskQuery = (client: HerculeClient, taskId: string) =>
  queryOptions({
    queryKey: queryKeys.task(taskId),
    queryFn: () => client.task.read({ params: { id: taskId } }),
    retry: isWorthRetrying,
    ...LIVE_KEPT_READ_OPTIONS,
  });

/**
 * Reads the External Entities one Task links, in link order, for a thread's
 * card (`queryKeys.taskLinkedEntities` says which pushes read it again).
 */
export const taskLinkedEntitiesQuery = (client: HerculeClient, taskId: string) =>
  queryOptions({
    queryKey: queryKeys.taskLinkedEntities(taskId),
    queryFn: async () => (await client.externalEntity.listForTask({ params: { taskId } })).items,
    retry: isWorthRetrying,
    ...LIVE_KEPT_READ_OPTIONS,
  });

/**
 * Reads one signal for the Inbox's pane. Unlike the list of open signals,
 * `signal.read` carries the describe line of each action of an open signal. A push on the
 * `signal` topic that names the signal reads it again. Fails with a
 * `not_found` `ApiError` when no such signal exists.
 */
export const signalQuery = (client: HerculeClient, id: string) =>
  queryOptions({
    queryKey: queryKeys.signal(id),
    queryFn: () => client.signal.read({ params: { id } }),
    retry: isWorthRetrying,
    ...LIVE_KEPT_READ_OPTIONS,
  });

/**
 * Reads the first page of the infinite `options` once for this opening of a
 * screen, as `readOnOpen` does for a plain read, and resolves when it is
 * done.
 *
 * A listing already held starts again from its first page: later pages are
 * dropped, so the opening reads one page and not every page the last visit
 * scrolled through. The first page shows at once and is read again behind.
 *
 * Never fails. A listing that cannot be read is drawn by the screen as an
 * error of its own, with a way to try again, rather than failing the route,
 * which would replace the whole screen. The read is made once here; the screen
 * tries it again when it mounts.
 */
export const readInfiniteOnOpen = async <Page, PageParam>(
  queryClient: QueryClient,
  options: EnsureInfiniteQueryDataOptions<Page, Error, Page, QueryKey, PageParam>,
): Promise<void> => {
  queryClient.setQueryData(options.queryKey, (held: InfiniteData<Page, PageParam> | undefined) =>
    held === undefined || held.pages.length < 2
      ? held
      : { pages: held.pages.slice(0, 1), pageParams: held.pageParams.slice(0, 1) },
  );
  void queryClient.invalidateQueries({ queryKey: options.queryKey, refetchType: "none" });
  try {
    await queryClient.ensureInfiniteQueryData({
      ...options,
      revalidateIfStale: true,
      retry: false,
    });
  } catch {
    // The screen reads the failure from the query.
  }
};

/** How many audit entries the Activity page reads in one page. */
const MACHINE_ACTIVITY_PAGE_SIZE = 100;

/**
 * How many audit entries the machine page's Recent section reads. It shows
 * five entries, and folding turns up to a dozen log entries into one, so a
 * page of 50 fills five entries in practice. The oldest entry shown may be
 * the part of a fold that the page cut off, which is accepted.
 */
const MACHINE_RECENT_PAGE_SIZE = 50;

/**
 * Reads the first page of the audit entries about the machine `runnerId`,
 * newest first, for the machine page's Recent section. The Activity page
 * reads the same log with `machineActivityQuery`, as a read of its own.
 *
 * The key sits under the runner's own (`["runner", runnerId, ...]`), so a push
 * on the `runner` topic that names the machine, or names no runner, reads it
 * again: stopping new work, going offline and coming back all show at once.
 * No other topic does. Sessions and workspaces push about once a second while
 * agents work, so their entries show the next time the page opens, which
 * reads the log again (see `readOnOpen`).
 */
export const machineRecentActivityQuery = (client: HerculeClient, runnerId: string) =>
  queryOptions({
    queryKey: [...queryKeys.runner(runnerId), "recent-activity"] as QueryKey,
    queryFn: () => client.event.query({ query: { runnerId, limit: MACHINE_RECENT_PAGE_SIZE } }),
    retry: isWorthRetrying,
    ...READ_ON_OPEN_OPTIONS,
  });

/**
 * Reads the audit entries about the machine `runnerId`, newest first, a page
 * at a time, for its Activity page. The page reads the next one as the user
 * nears the end of what is loaded.
 *
 * The page reads the log when it opens and no other time: no push reads it
 * again. The key is kept out of the runner's own (`["runner", runnerId, ...]`)
 * on purpose, because a push on the `runner` topic would read every page
 * loaded so far again, and a machine that connects and goes away pushes often.
 * New entries show the next time the page opens: `readInfiniteOnOpen` starts
 * again from the first page.
 */
export const machineActivityQuery = (client: HerculeClient, runnerId: string) =>
  infiniteQueryOptions({
    queryKey: ["machine-activity", runnerId] as QueryKey,
    queryFn: ({ pageParam }) =>
      client.event.query({
        query: {
          runnerId,
          limit: MACHINE_ACTIVITY_PAGE_SIZE,
          ...(pageParam === undefined ? {} : { cursor: pageParam }),
        },
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor,
    retry: isWorthRetrying,
    ...READ_ON_OPEN_OPTIONS,
  });

/**
 * Reads the decisions that wait on the user, newest first, a page at a time,
 * for the top of the Notifications screen. The screen reads the next page
 * only when the user asks for more, so a large backlog stays reachable
 * without being read whole. A push on the `notification` topic reads the
 * pages read so far again.
 */
export const openNotificationsQuery = (client: HerculeClient) =>
  infiniteQueryOptions({
    queryKey: queryKeys.notifications({ status: "open" }),
    queryFn: ({ pageParam }) =>
      client.notification.query({
        query: pageParam === undefined ? { status: "open" } : { status: "open", cursor: pageParam },
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor,
    retry: isWorthRetrying,
    ...LIVE_KEPT_READ_OPTIONS,
  });

/**
 * Reads every notification, newest first, a page at a time, for the
 * Notifications screen. The screen reads the next page only when the user
 * scrolls to the end of the last. A push on the `notification` topic reads
 * the pages read so far again.
 */
export const notificationsQuery = (client: HerculeClient) =>
  infiniteQueryOptions({
    queryKey: queryKeys.notifications({}),
    queryFn: ({ pageParam }) =>
      client.notification.query({ query: pageParam === undefined ? {} : { cursor: pageParam } }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor,
    retry: isWorthRetrying,
    ...LIVE_KEPT_READ_OPTIONS,
  });

/**
 * Reads the Discussions, newest Post first, a page at a time, for the
 * Discussions list. The list reads the next page only when the user scrolls
 * to the end of the last. A push on the `discussion` topic, which the
 * Discussions pages hold while they are open, reads the pages read so far
 * again.
 */
export const discussionsQuery = (client: HerculeClient) =>
  infiniteQueryOptions({
    queryKey: queryKeys.discussions(),
    queryFn: ({ pageParam }) =>
      client.discussion.query({ query: pageParam === undefined ? {} : { cursor: pageParam } }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor,
    ...LIVE_KEPT_READ_OPTIONS,
  });

/**
 * Reads one Discussion with its Posts, oldest first, for the open
 * Discussion. A push on the `discussion` topic that names it reads it again.
 */
export const discussionQuery = (client: HerculeClient, discussionId: string) =>
  queryOptions({
    queryKey: queryKeys.discussion(discussionId),
    queryFn: () => client.discussion.read({ params: { id: discussionId }, query: {} }),
    retry: isWorthRetrying,
    ...LIVE_KEPT_READ_OPTIONS,
  });

/**
 * Reads the wiki pages, last changed first, a page at a time, for the Wiki
 * list. The list reads the next page only when the user scrolls to the end
 * of the last. A push on the `wikiPage` topic, which the Wiki pages hold
 * while they are open, reads the pages read so far again.
 */
export const wikiPagesQuery = (client: HerculeClient) =>
  infiniteQueryOptions({
    queryKey: queryKeys.wikiPages(),
    queryFn: ({ pageParam }) =>
      client.wikiPage.query({ query: pageParam === undefined ? {} : { cursor: pageParam } }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor,
    ...LIVE_KEPT_READ_OPTIONS,
  });

/**
 * Reads one wiki page with its newest revisions, for the open page: the
 * current page, or with `revision` that older revision of it. A push on the
 * `wikiPage` topic that names the page reads both again, because the
 * page's key is the prefix of its revisions' keys.
 */
export const wikiPageQuery = (client: HerculeClient, pageId: string, revision?: number) =>
  queryOptions({
    queryKey: queryKeys.wikiPage(pageId, revision),
    queryFn: () =>
      client.wikiPage.read({
        params: { id: pageId },
        query: revision === undefined ? {} : { revision },
      }),
    retry: isWorthRetrying,
    ...LIVE_KEPT_READ_OPTIONS,
  });

/**
 * Reads the Artifacts of one thread (`scope` "session") or of every thread
 * of one workspace ("workspace"), newest first, following the cursor to the
 * last page, for the Artifacts pane's browser. A push on the `artifact`
 * topic reads them again.
 */
export const artifactsQuery = (client: HerculeClient, scope: "session" | "workspace", id: string) =>
  queryOptions({
    queryKey: queryKeys.artifacts(scope, id),
    queryFn: () =>
      readEveryPage((page) =>
        client.artifact.query({
          query: { ...(scope === "session" ? { sessionId: id } : { workspaceId: id }), ...page },
        }),
      ),
    retry: isWorthRetrying,
    ...LIVE_KEPT_READ_OPTIONS,
  });

/**
 * Reads one Artifact at its newest revision, in full, with its revisions'
 * summaries, for the Artifacts pane and its revision picker. A push on the
 * `artifact` topic reads it again.
 */
export const artifactNewestQuery = (client: HerculeClient, artifactId: string) =>
  queryOptions({
    queryKey: queryKeys.artifactNewest(artifactId),
    queryFn: () => client.artifact.read({ params: { id: artifactId }, query: {} }),
    retry: isWorthRetrying,
    ...LIVE_KEPT_READ_OPTIONS,
  });

/**
 * Reads revision `revision` of one Artifact, in full: the one a reply names,
 * or the one the pane's picker chooses. A revision never changes, so nothing
 * reads it again; its list of revisions may lag the newest read's.
 */
export const artifactRevisionQuery = (
  client: HerculeClient,
  artifactId: string,
  revision: number,
) =>
  queryOptions({
    queryKey: queryKeys.artifactRevision(artifactId, revision),
    queryFn: () => client.artifact.read({ params: { id: artifactId }, query: { revision } }),
    retry: isWorthRetrying,
    ...LIVE_KEPT_READ_OPTIONS,
  });

/**
 * Reads the session whose agent sent a message into a thread, or queued one
 * there, so the message can name its sender. Holds null when the sender
 * cannot be read, as `readSenderSession` says; the message then shows as from
 * "Another agent". Any other error fails the read, and the screen shows the
 * same "Another agent".
 *
 * This is the read for a sender the shell's session lists do not hold, such
 * as an archived or deleted session (see `useSenderReading`). A sender in
 * those lists is read from them instead: they follow `session` pushes, so a
 * title generated after the session started shows up, and they cost no
 * request.
 *
 * This read is made once per sender and kept. It is not a live read: its
 * key, `queryKeys.sender`, is outside the `session` prefix, so no push reads
 * it again, and a sender's title may be generated after it was read. That
 * is accepted for a session the lists do not hold, which no longer changes
 * or is out of reach. Being fresh forever, it is not read again on focus or
 * reconnect either, once it holds data. The web app reads it the same way.
 *
 * A read that fails is not tried again, neither at once nor when the next
 * message from the same sender mounts: a read that fails for a network error
 * or a 5xx would otherwise be made again by every message and queued row that
 * shows the sender, each time one mounts. The thread's loader skips a sender
 * whose read failed, for the same reason.
 */
export const senderSessionQuery = (client: HerculeClient, id: string) =>
  queryOptions({
    queryKey: queryKeys.sender(id),
    queryFn: () => readSenderSession(client, id),
    staleTime: Infinity,
    retry: false,
    // Without data, a mounting component reads the query again whatever its
    // `staleTime`; this option alone stops that after an error.
    retryOnMount: false,
    // Without data the query is stale, so focus would read it again too.
    refetchOnWindowFocus: false,
  });

/**
 * How many rows the first page of a thread's first open reads, from the end
 * of the transcript. It holds the latest few turns of a typical thread, so
 * the page shows them after one small read. A turn longer than this costs
 * one more page per this many rows, until its `turn.started` is read.
 */
const LATEST_TURNS_PAGE_LIMIT = 200;

/**
 * The transcript queries whose cached rows are only their latest turns
 * (`TranscriptExtent`). `transcriptQuery` adds a query when it stores the
 * latest turns, and takes it out in the same step as it stores the whole
 * transcript, so a reader of the cache never sees the one without the other.
 * Rows a stream or a send adds to the latest turns leave the query in the
 * set. A query the cache dropped, such as at sign-out, leaves the set with it.
 */
const latestTurnsOnly = new WeakSet<Query>();

/**
 * Returns how much of the transcript of `sessionId`'s own agent, or of its
 * subagent `subagentId`, the cache holds: `latestTurns` from the moment a
 * first open has shown the latest turns until the whole transcript is
 * committed, else `whole`. A saved thread copy must never be built from the
 * latest turns alone, and the page tells the reader that the earlier turns
 * are still being read, or could not be. It changes only with a write to
 * the query, so a component follows it by subscribing to the query cache.
 */
export const readTranscriptExtent = (
  queryClient: QueryClient,
  sessionId: string,
  subagentId?: string,
): TranscriptExtent => {
  const query = queryClient
    .getQueryCache()
    .get(hashKey(queryKeys.transcript(sessionId, subagentId)));
  return query !== undefined && latestTurnsOnly.has(query) ? "latestTurns" : "whole";
};

/**
 * Reads one agent's transcript, oldest first, into a list of rows that holds
 * the whole transcript, because the thread screen draws every row. Without
 * `subagentId` it reads the session's own agent; with it, that subagent's
 * transcript. The read has three shapes:
 *
 * - When the cache holds no rows for the session's own agent, it reads from
 *   the end of the transcript, newest first. Once the rows read hold the
 *   latest whole turns, and nothing in them names an earlier turn
 *   (`collectLatestTurns`), it stores them, so the page shows them at once,
 *   and marks them (`readTranscriptExtent`), unless the query was cancelled
 *   or dropped meanwhile. Then it reads on, newest first, to the start of
 *   the transcript, and stores the whole transcript, unmarked, in the same
 *   step, under the same condition. The query is fetching until then, so the page does not
 *   follow the stream meanwhile and shows "Syncing…", as it does for a
 *   saved copy. A transcript that fits in the first page is the result at
 *   once and is never marked. A subagent's transcript, which is short, is
 *   read whole, page by page, oldest first.
 * - When the cache holds the latest turns only, because that read failed
 *   after storing them, it reads the whole transcript again, oldest first,
 *   merges what the cache holds into it, and stores it unmarked in the same
 *   way.
 * - When the cache holds rows, such as the ones a thread's saved copy put
 *   there, it reads only the rows written since. The read starts at the last
 *   row held, not after it, and the first row it returns must be that row
 *   (`classifyTranscriptPage`). Reading after the last row would not notice a
 *   controller log that was replaced since the rows were saved, such as one
 *   restored from a backup: once the new log is as long as the rows held, the
 *   rows after the last position belong to the new history, and merging them
 *   would store a transcript of two histories. So:
 *   - the rows continue the held ones: they are merged into the rows now in
 *     the cache (`mergeTranscript`);
 *   - the controller answered with the whole transcript, because one that
 *     predates the `after` position ignores it: the page is the result,
 *     with no second read;
 *   - the log was replaced: the rows in the cache are cleared to `[]`, then
 *     the whole transcript is read. This is the one write the read makes
 *     itself. The held rows are known to be wrong, and if the second read
 *     fails the stream must replay from the start, not follow on from a
 *     stale last row, and a copy saved meanwhile must hold no transcript, so
 *     the next open reads everything.
 *
 * When the read from held rows fails, the error is logged once and the rows
 * held are the result: the page's stream subscribes after them and its replay
 * fills the gap (see `useSessionLive`), so retrying would only hold the
 * stream back. The exception is `not_found`: the thread is gone, so the
 * query fails with it and the page shows that. A read of the whole transcript
 * is retried like the other reads of a thread. When the read of the older
 * rows fails for good, the latest turns stay in the cache, still marked, and
 * the page says that the earlier turns did not load.
 *
 * Reading the query again, with `fetchQuery` and a `staleTime` of 0 or
 * `invalidateQueries`, is how a transcript is brought up to date. Nothing
 * else reads it again: it is never fetched for time, focus or reconnect,
 * because a read that raced a stream merge could replace the cache with rows
 * older than the ones the merge had just added. The read merges into the
 * rows in the cache when it ends, so it keeps what arrived meanwhile.
 * Otherwise only the live connection changes the cached transcript:
 * `useSessionLive` merges each row the agent's `:stream` topic delivers, and
 * reads the transcript again when the stream reports a reset. The `session`
 * topic never invalidates it.
 */
export const transcriptQuery = (client: HerculeClient, sessionId: string, subagentId?: string) =>
  queryOptions({
    queryKey: queryKeys.transcript(sessionId, subagentId),
    queryFn: async ({ client: queryClient }): Promise<readonly TranscriptRow[]> => {
      const readRows = (after: number | undefined): Promise<readonly TranscriptRow[]> =>
        readEveryPage((page) =>
          client.transcript.read({
            params: { id: sessionId },
            query: {
              ...page,
              ...(subagentId === undefined ? {} : { subagentId }),
              ...(after === undefined ? {} : { after }),
            },
          }),
        );
      const key = queryKeys.transcript(sessionId, subagentId);
      const readCached = (): readonly TranscriptRow[] =>
        queryClient.getQueryData<readonly TranscriptRow[]>(key) ?? [];
      const heldRows = readCached();
      // The query this read runs for. The cache may drop it, or another
      // query may take its key, while the read runs.
      const query = queryClient.getQueryCache().get(hashKey(key));
      // A read that no longer runs for its query, cancelled or dropped with
      // the cache, writes nothing: the write would bring the query back.
      const isRunning = (running: Query): boolean =>
        queryClient.getQueryCache().get(running.queryHash) === running &&
        running.state.fetchStatus === "fetching";
      /** Stores `whole`, the whole transcript, in place of the latest turns, and unmarks them. */
      const replaceLatestTurns = (whole: readonly TranscriptRow[]): readonly TranscriptRow[] => {
        const rows = mergeTranscript(readCached(), whole);
        if (query !== undefined && isRunning(query)) {
          latestTurnsOnly.delete(query);
          queryClient.setQueryData<readonly TranscriptRow[]>(key, rows);
        }
        return rows;
      };
      if (heldRows.length > 0 && query !== undefined && latestTurnsOnly.has(query)) {
        return replaceLatestTurns(await readRows(undefined));
      }
      if (heldRows.length === 0) {
        if (subagentId !== undefined || query === undefined) return readRows(undefined);
        let shown = false;
        const whole = await readLatestTurnsFirst(client, sessionId, (latestTurns) => {
          if (!isRunning(query)) return;
          shown = true;
          latestTurnsOnly.add(query);
          queryClient.setQueryData<readonly TranscriptRow[]>(key, latestTurns);
        });
        return shown ? replaceLatestTurns(whole) : whole;
      }
      let page: readonly TranscriptRow[];
      try {
        page = await readRows(findTranscriptAfterPosition(heldRows));
      } catch (error) {
        if (isNotFound(error)) throw error;
        console.error("Could not bring the thread's saved transcript up to date:", error);
        return heldRows;
      }
      const pageKind = classifyTranscriptPage(heldRows, page);
      if (pageKind === "continuesHeldRows") {
        return mergeTranscript(
          queryClient.getQueryData<readonly TranscriptRow[]>(key) ?? heldRows,
          page,
        );
      }
      if (pageKind === "wholeTranscript") return page;
      queryClient.setQueryData<readonly TranscriptRow[]>(key, []);
      return readRows(undefined);
    },
    retry: isWorthRetrying,
    ...LIVE_KEPT_READ_OPTIONS,
  });

/**
 * Reads the whole transcript of `sessionId`'s own agent from its end, newest
 * first, and returns it oldest first. As soon as the rows read hold the
 * latest whole turns and nothing in them names an earlier turn, and older
 * rows remain, it calls `showLatestTurns` with them (`collectLatestTurns`),
 * once, before it reads the older rows. The first page is small
 * (`LATEST_TURNS_PAGE_LIMIT`), so the latest turns arrive quickly; the older
 * rows are read in pages of the largest size. Fails when a page fails.
 */
const readLatestTurnsFirst = async (
  client: HerculeClient,
  sessionId: string,
  showLatestTurns: (rows: readonly TranscriptRow[]) => void,
): Promise<readonly TranscriptRow[]> => {
  const rowsNewestFirst: TranscriptRow[] = [];
  let cursor: string | undefined;
  let shown = false;
  do {
    const page = await client.transcript.read({
      params: { id: sessionId },
      query: {
        sort: [{ field: "position", direction: "desc" }],
        limit: shown || rowsNewestFirst.length > 0 ? MAX_PAGE_LIMIT : LATEST_TURNS_PAGE_LIMIT,
        ...(cursor === undefined ? {} : { cursor }),
      },
    });
    rowsNewestFirst.push(...page.items);
    cursor = page.nextCursor;
    if (!shown && cursor !== undefined) {
      const latest = collectLatestTurns(rowsNewestFirst);
      if (latest.length > 0) {
        shown = true;
        showLatestTurns(latest);
      }
    }
  } while (cursor !== undefined);
  return rowsNewestFirst.reverse();
};

/**
 * Starts the read of the transcript of `sessionId`'s own agent, unless the
 * cache holds it, and resolves with the rows as soon as the cache holds any:
 * the latest turns of a long transcript (see `transcriptQuery`), or the
 * whole of a short one. `whole` resolves with the whole transcript once it
 * is read. Both fail when the read fails before any row is cached, such as
 * with `not_found`; `whole` also fails when the older rows cannot be read.
 */
const ensureTranscriptShown = (
  queryClient: QueryClient,
  client: HerculeClient,
  sessionId: string,
): {
  readonly shown: Promise<readonly TranscriptRow[]>;
  readonly whole: Promise<readonly TranscriptRow[]>;
} => {
  const options = transcriptQuery(client, sessionId);
  const whole = queryClient.ensureQueryData(options);
  const cached = queryClient.getQueryData(options.queryKey);
  if (cached !== undefined) return { shown: Promise.resolve(cached), whole };
  const queryHash = hashKey(options.queryKey);
  let unsubscribe: () => void = noop;
  const firstRows = new Promise<readonly TranscriptRow[]>((resolve) => {
    unsubscribe = queryClient.getQueryCache().subscribe((event) => {
      if (event.query.queryHash !== queryHash) return;
      const rows = queryClient.getQueryData(options.queryKey);
      if (rows === undefined) return;
      unsubscribe();
      resolve(rows);
    });
  });
  whole.then(unsubscribe, unsubscribe);
  return { shown: Promise.race([firstRows, whole]), whole };
};

/**
 * Handles a thread that the controller says no longer exists, such as when
 * its stream reports `gone`: reads the session again so its query holds the
 * `not_found`, then deletes the thread's saved copy. Never fails.
 *
 * The order matters. Once the session's query holds the `not_found`, the
 * saving of a copy when a page closes deletes the copy instead of saving it.
 * Deleting first would leave a window in which the page closes, finds a
 * session that still exists, and saves the copy again with nothing left to
 * delete it. A save that is already waiting when the delete runs is dropped
 * by the store.
 */
export const forgetGoneThread = async (
  queryClient: QueryClient,
  client: HerculeClient,
  threadCopies: ThreadCopies,
  sessionId: string,
): Promise<void> => {
  await queryClient
    .fetchQuery({ ...sessionQuery(client, sessionId), staleTime: 0 })
    .then(noop, noop);
  await threadCopies.delete(sessionId);
};

/**
 * Reads every subagent of one session, oldest first. Every page is read,
 * because the Subagents surface draws the whole tree and a list cut short
 * would hide subagents without telling the user. While a thread is open, the
 * `subagent` live topic reads it again whenever one of its subagents changes
 * (see `useSubagentsLive`).
 */
export const subagentsQuery = (client: HerculeClient, sessionId: string) =>
  queryOptions({
    queryKey: queryKeys.subagents(sessionId),
    queryFn: () =>
      readEveryPage((page) =>
        client.session.querySubagents({ params: { id: sessionId }, query: page }),
      ),
    retry: isWorthRetrying,
    ...LIVE_KEPT_READ_OPTIONS,
  });

/**
 * Reads a thread's queued inputs, oldest first: the inputs the controller
 * still holds for delivery when the running turn ends. A push on the
 * `session` topic that names the thread reads them again, unless it says
 * only the thread's counts changed.
 *
 * It asks for the queued inputs alone, in one page of the newest. The whole
 * history would be read again on every turn of a long thread, every message
 * text included, to find what is usually nothing. A controller older than the
 * `status` filter ignores it and answers with the newest inputs of any status,
 * so the read keeps the queued ones itself: against such a controller it costs
 * what it cost before the filter, one page, and never the whole history. A
 * queue drains oldest first, so the queued inputs are always among the newest.
 */
export const queuedInputsQuery = (client: HerculeClient, sessionId: string) =>
  queryOptions({
    queryKey: queryKeys.inputs(sessionId),
    queryFn: async (): Promise<readonly Input[]> => {
      const page = await client.input.query({
        params: { id: sessionId },
        query: {
          status: "queued",
          limit: MAX_PAGE_LIMIT,
          sort: [{ field: "createdAt", direction: "desc" }],
        },
      });
      return page.items.filter((input) => input.status === "queued").reverse();
    },
    retry: isWorthRetrying,
    ...LIVE_KEPT_READ_OPTIONS,
  });

/**
 * Reads the inputs of a thread whose workspace could not be made, oldest
 * first, so its page can show what was never sent (`pickUnsentInputs`).
 * Only that page reads it: such a thread reached no runner, so it had few
 * inputs, and its first is on the first page. Its inputs never change after
 * the failure, so it is never stale and no push reads it again.
 */
export const unsentInputsQuery = (client: HerculeClient, sessionId: string) =>
  queryOptions({
    queryKey: ["unsent-inputs", sessionId],
    queryFn: async ({ signal }): Promise<readonly Input[]> =>
      (
        await client.input.query(
          {
            params: { id: sessionId },
            query: { limit: MAX_PAGE_LIMIT, sort: [{ field: "createdAt", direction: "asc" }] },
          },
          { signal },
        )
      ).items,
    retry: isWorthRetrying,
    staleTime: Infinity,
  });

/**
 * Reads everything the shell shows into `queryClient`: the sidebar's records,
 * the live sessions an Agent spawned, for "From runs" in Waiting on you, the
 * assistants and the current session of each one's main conversation, the
 * Connections, the signed-in user, the settings, whose sidebar choices decide
 * the sidebar's grouping and filter, the open signals, whose urgent ones the
 * app notifies, the Inbox's counts, which the Work segment and the Inbox's
 * row show, whether a run failed on a live Task, for the sidebar's dot, and
 * the plugins that name each signal's source.
 * Resolves once every read is cached,
 * and fails with the first read that fails.
 *
 * The current sessions can only be read once the assistants are, because
 * each read names an assistant's main conversation. They start as soon as
 * the assistants arrive, without waiting for the other reads.
 *
 * The New project form and the starter threads read the Connections, to know
 * whether a GitHub Connection exists, and the sidebar's System section reads
 * them for the Connections row's red dot, so none of them waits for them.
 *
 * Every read it loads uses `SHELL_READ_OPTIONS`, so it stays cached for the
 * life of the window, whichever screens and sidebar face are showing.
 *
 * The shell's loader calls it, and so does a test that renders one part of a
 * screen alone, so the part finds the same records cached as in the app.
 */
export const ensureShellData = async (
  queryClient: QueryClient,
  client: HerculeClient,
): Promise<void> => {
  await Promise.all([
    queryClient.ensureQueryData(threadAndAgentSessionsQuery(client)),
    queryClient.ensureQueryData(liveAgentSessionsQuery(client)),
    queryClient.ensureQueryData(projectsQuery(client)),
    queryClient.ensureQueryData(workspacesQuery(client)),
    queryClient.ensureQueryData(resourcesQuery(client)),
    queryClient.ensureQueryData(runnersQuery(client)),
    queryClient.ensureQueryData(providerAccountsQuery(client)),
    queryClient.ensureQueryData(modelProfilesQuery(client)),
    queryClient.ensureQueryData(providersQuery(client)),
    queryClient.ensureQueryData(harnessesQuery(client)),
    queryClient.ensureQueryData(connectionsQuery(client)),
    queryClient.ensureQueryData(userQuery(client)),
    queryClient.ensureQueryData(settingsQuery(client)),
    queryClient.ensureQueryData(openSignalsQuery(client)),
    queryClient.ensureQueryData(inboxCountQuery(client)),
    queryClient.ensureQueryData(taskAttentionQuery(client)),
    queryClient.ensureQueryData(pluginsQuery(client)),
    queryClient
      .ensureQueryData(assistantsQuery(client))
      .then((assistants) =>
        Promise.all(
          assistants.map(({ mainConversationId }) =>
            queryClient.ensureQueryData(
              currentConversationSessionQuery(client, mainConversationId),
            ),
          ),
        ),
      ),
  ]);
};

/**
 * Reads everything the first run shows once the user has an account into
 * `queryClient`: the records its steps and its room are drawn from, the
 * signed-in user and their settings, and what main keeps of the first run.
 * Resolves once every read is cached, and fails with the first read that
 * fails.
 *
 * The first run's loader calls it when it resumes a first run, and its
 * account step calls it right after setup, so the next step never waits.
 */
export const ensureFirstRunData = async (
  queryClient: QueryClient,
  client: HerculeClient,
  bridge: Bridge,
): Promise<void> => {
  await Promise.all([
    queryClient.ensureQueryData(controllerQuery(client)),
    queryClient.ensureQueryData(runnersQuery(client)),
    queryClient.ensureQueryData(providerAccountsQuery(client)),
    queryClient.ensureQueryData(providersQuery(client)),
    queryClient.ensureQueryData(harnessesQuery(client)),
    queryClient.ensureQueryData(connectionsQuery(client)),
    queryClient.ensureQueryData(projectsQuery(client)),
    queryClient.ensureQueryData(assistantsQuery(client)),
    queryClient.ensureQueryData(resourcesQuery(client)),
    queryClient.ensureQueryData(userQuery(client)),
    queryClient.ensureQueryData(settingsQuery(client)),
    queryClient.ensureQueryData(firstRunQuery(bridge)),
  ]);
};

/**
 * Reads the permission profiles once for this opening of a screen, as
 * `readOnOpen` does, when `session` has an open Permission Request, and
 * does nothing otherwise. The Requests dock names the session's profile in
 * the "Add to profile" answer, and the read lets it do so at the first paint.
 * A screen with no Permission Request open makes no read: the dock reads the
 * profiles itself when one opens later.
 *
 * Never fails. A failed read must not keep the thread or the Conversation
 * from opening: the dock then shows the answer without its line.
 */
const readProfilesForPermissionRequests = async (
  queryClient: QueryClient,
  client: HerculeClient,
  session: Session,
): Promise<void> => {
  if (session.openPermissionRequests.length === 0) return;
  await readOnOpen(queryClient, profilesQuery(client)).catch(() => {});
};

/**
 * Reads what a step session's header draws of its run into `queryClient`: the
 * run, its workflow and the settings, whose time zone the run's start time
 * is shown in. Resolves when the reads end.
 *
 * Never fails. A run that cannot be read, such as one that was deleted, must
 * not keep the session from opening: its header then shows only the
 * Workflows crumb.
 */
const prefetchRunCrumbData = async (
  queryClient: QueryClient,
  client: HerculeClient,
  runId: string,
): Promise<void> => {
  const run = runQuery(client, runId);
  await Promise.all([
    queryClient.prefetchQuery(run),
    queryClient.prefetchQuery(settingsQuery(client)),
  ]);
  const workflowId = queryClient.getQueryData(run.queryKey)?.workflowId;
  if (workflowId !== undefined && workflowId !== null) {
    await prefetchRunWorkflow(queryClient, client, workflowId);
  }
};

/**
 * Reads everything the thread's own agent's page shows of the thread
 * `sessionId` into `queryClient`: its session, its subagents, its whole
 * transcript and its queued inputs, and the session of each agent that sent
 * a message into the transcript or queued one, once per sender. Resolves once
 * the thread's own four reads are cached, and fails with the first of them
 * that fails, such as a `not_found` `ApiError` when no such session exists.
 * The transcript counts as cached as soon as its latest turns are: a long
 * transcript's older rows are read after (see `transcriptQuery`), and the
 * senders of the messages in them are read when they arrive.
 *
 * The senders' reads start as soon as the transcript and the queued inputs
 * have arrived, and the returned promise waits for them for at most
 * `OPTIONAL_READ_WAIT_MS`, so a sender that answers in time is named at the
 * first paint, and a controller that never answers a sender's read cannot
 * keep the thread from opening. A sender whose read is still running after
 * that is named when it answers; until then its messages and queued rows
 * hold the sender's place (see `useSenderReading`). A sender's read never
 * fails the thread, and a sender whose read already failed is not read
 * again. The assistants a sender may answer for are shell data, already
 * cached.
 *
 * When the session has an open Permission Request, it also reads the
 * permission profiles, for the name the dock's "Add to profile" answer
 * shows (see `readProfilesForPermissionRequests`). When it is a run's step
 * session, it reads the run and its workflow for the header's crumb (see
 * `prefetchRunCrumbData`), waiting for them at most `OPTIONAL_READ_WAIT_MS`
 * like the senders: the crumbs fill in when the reads answer.
 *
 * The thread's loader calls it, and so do the Office, whose drawer shows the
 * thread's page outside the thread's route, and a test that renders one
 * part of the page alone.
 */
export const ensureThreadData = async (
  queryClient: QueryClient,
  client: HerculeClient,
  sessionId: string,
): Promise<void> => {
  const { shown: transcript, whole } = ensureTranscriptShown(queryClient, client, sessionId);
  const inputs = queryClient.ensureQueryData(queuedInputsQuery(client, sessionId));
  const senders = Promise.all([transcript, inputs]).then(
    ([rows, queued]) => readSenders(queryClient, client, collectSenderSessionIds(rows, queued)),
    // The thread's own reads fail through the promises awaited below.
    () => {},
  );
  // The senders of the earlier turns, once a first open has read them.
  void Promise.all([whole, inputs]).then(
    ([rows, queued]) => readSenders(queryClient, client, collectSenderSessionIds(rows, queued)),
    () => {},
  );
  await Promise.all([
    queryClient
      .ensureQueryData(sessionQuery(client, sessionId))
      .then((session) =>
        Promise.all([
          readProfilesForPermissionRequests(queryClient, client, session),
          session.runId === null
            ? undefined
            : waitForOptionalReads([prefetchRunCrumbData(queryClient, client, session.runId)]),
        ]),
      ),
    queryClient.ensureQueryData(subagentsQuery(client, sessionId)),
    transcript,
    inputs,
    senders,
    // The comments add chips to the composer and its queued inputs; the thread opens without them.
    waitForOptionalReads([queryClient.prefetchQuery(reviewCommentsQuery(client, sessionId))]),
  ]);
};

/**
 * Puts the saved copy `copy` of a thread into `queryClient`, so the thread's
 * page renders from it at once, and starts the reads that bring it up to
 * date. Returns without waiting for any of them, and never fails.
 *
 * The copy's session, subagents, queued inputs, transcript and the
 * transcript of each subagent it holds are stored under the keys the page
 * reads. A record the cache already holds is kept, as it is newer. Then, in
 * the background:
 *
 * - the session, the subagents and the queued inputs are read again, and the
 *   page updates when they answer. A failure stays in the query, and the page
 *   keeps showing the copy;
 * - the senders of the messages, the permission profiles of an open
 *   Permission Request and, for a run's step session, the run's crumb data
 *   are read, as `ensureThreadData` reads them;
 * - the rows of the session's own transcript written after the copy's last
 *   row are read and merged (`transcriptQuery` with rows held). Until that
 *   read has ended, the page does not subscribe to the stream. A subagent's
 *   route reads its own transcript the same way when it opens.
 *
 * How the copy of a thread that no longer exists gets deleted, by the moment
 * the app finds out:
 *
 * - The transcript read fails with `not_found`, whether the page is open or already
 *   closed: the handler below calls `forgetGoneThread`. A page that is open
 *   shows the not-found screen at once, and closing it saves the copy once
 *   more; the delete runs after that save, so it wins.
 * - The page's stream reports `gone`: `AgentPage` calls `forgetGoneThread`.
 * - Another read, such as the session's own, fails with `not_found` before
 *   the page closes: the session's query then holds the error, and the
 *   thread's saving of copies deletes the copy when the page closes instead
 *   of saving it (`useKeepThreadCopy`).
 */
export const showThreadCopy = (
  queryClient: QueryClient,
  client: HerculeClient,
  threadCopies: ThreadCopies,
  copy: ThreadCopy,
): void => {
  const sessionId = copy.session.id;
  const seed = <Data>(options: { readonly queryKey: QueryKey }, data: Data): void => {
    if (queryClient.getQueryData(options.queryKey) === undefined) {
      queryClient.setQueryData(options.queryKey, data);
    }
  };
  const session = sessionQuery(client, sessionId);
  const subagents = subagentsQuery(client, sessionId);
  const queuedInputs = queuedInputsQuery(client, sessionId);
  seed(session, copy.session);
  seed(subagents, copy.subagents);
  seed(queuedInputs, copy.queuedInputs);
  seed(transcriptQuery(client, sessionId), copy.transcript);
  for (const [subagentId, rows] of Object.entries(copy.subagentTranscripts)) {
    seed(transcriptQuery(client, sessionId, subagentId), rows);
  }

  // Stale at once, so the query reads again from the rows just seeded.
  queryClient
    .fetchQuery({ ...transcriptQuery(client, sessionId), staleTime: 0 })
    .catch((error: unknown) => {
      if (isNotFound(error)) void forgetGoneThread(queryClient, client, threadCopies, sessionId);
    });
  void readOnOpen(queryClient, session);
  void readOnOpen(queryClient, subagents);
  void readOnOpen(queryClient, queuedInputs);
  void readSenders(
    queryClient,
    client,
    collectSenderSessionIds(copy.transcript, copy.queuedInputs),
  );
  void readProfilesForPermissionRequests(queryClient, client, copy.session);
  if (copy.session.runId !== null) {
    void prefetchRunCrumbData(queryClient, client, copy.session.runId);
  }
};

/**
 * Reads the session of each agent in `senderSessionIds` that the shell's
 * session lists do not hold, once per sender, so the screen can name it (see
 * `useSenderReading`). A sender in those lists needs no read: the screen
 * names it from the list. Resolves when the reads settle, or after
 * `OPTIONAL_READ_WAIT_MS` (`waitForOptionalReads`), and never fails. A sender
 * whose read already failed is not read again.
 *
 * The lists are awaited first, because a route's loader may run before the
 * shell's loader has cached them. Awaiting shares the shell's read instead
 * of starting another. If a list cannot be read, its sessions are read one
 * by one.
 *
 * A thread, an open Discussion and an open wiki page wait here before they
 * render, so the agents they show are named at the first paint, and a
 * controller that never answers cannot keep them from opening.
 */
export const readSenders = (
  queryClient: QueryClient,
  client: HerculeClient,
  senderSessionIds: readonly string[],
): Promise<void> =>
  waitForOptionalReads([
    (async () => {
      const lists = await Promise.all([
        queryClient
          .ensureQueryData(threadAndAgentSessionsQuery(client))
          .catch((): readonly Session[] => []),
        queryClient
          .ensureQueryData(liveAgentSessionsQuery(client))
          .catch((): readonly Session[] => []),
      ]);
      const listedIds = new Set(lists.flat().map((session) => session.id));
      await Promise.allSettled(
        senderSessionIds
          .filter((id) => !listedIds.has(id))
          .map((id) => senderSessionQuery(client, id))
          .filter((sender) => queryClient.getQueryState(sender.queryKey)?.status !== "error")
          .map((sender) => queryClient.prefetchQuery(sender)),
      );
    })(),
  ]);

/**
 * Reads what the Conversation of the assistant `assistantId` draws, unless
 * the cache holds it already: the assistants, the runners, the current
 * session of its main conversation, the newest page of its messages and,
 * when a session has started, the rows of its running turn.
 *
 * Returns false, after reading the assistants, when no assistant has the
 * id. Fails when one of the reads fails.
 *
 * The assistant's route calls it, and so does the Office, whose drawer shows
 * the Conversation outside that route, so neither suspends while it draws.
 */
export const ensureConversationData = async (
  queryClient: QueryClient,
  client: HerculeClient,
  assistantId: string,
): Promise<boolean> => {
  const [assistants] = await Promise.all([
    queryClient.ensureQueryData(assistantsQuery(client)),
    queryClient.ensureQueryData(runnersQuery(client)),
  ]);
  const assistant = assistants.find((each) => each.id === assistantId);
  if (assistant === undefined) return false;
  const conversationId = assistant.mainConversationId;
  const [session] = await Promise.all([
    queryClient.ensureQueryData(currentConversationSessionQuery(client, conversationId)),
    queryClient.ensureInfiniteQueryData(conversationMessagesQuery(client, conversationId)),
  ]);
  if (session !== null) {
    await Promise.all([
      queryClient.ensureQueryData(runningTurnQuery(client, session.id)),
      readProfilesForPermissionRequests(queryClient, client, session),
    ]);
  }
  return true;
};
