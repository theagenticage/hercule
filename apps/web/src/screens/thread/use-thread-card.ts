/**
 * Reads what the Thread Card of one thread draws, and builds it with
 * `buildThreadCard` (spec 14 §Change views on the thread surface).
 */
import { useCallback } from "react";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import type { HerculeClient } from "@hercule/client-core";
import {
  DEFAULT_THREAD_CARD_SETTINGS,
  buildThreadCard,
  pickCardSession,
  pickCardWorkspace,
  pickWaitingComments,
  selectWorkSessions,
  type CardSession,
  type CardWaitingComment,
  type ThreadCard,
  type ThreadCardSettings,
} from "@hercule/client-core/thread-card";
import type {
  Resource,
  Runner,
  Session,
  SettingsState,
  Task,
  TaskLinkedEntity,
  Workspace,
} from "@hercule/contract";
import { settingsQuery } from "../../app/queries";
import { useDocumentVisible } from "../use-document-visible";
import {
  resourcesQuery,
  reviewCommentsQuery,
  runnersQuery,
  sessionQuery,
  sessionsQuery,
  taskLinkedEntitiesQuery,
  taskQuery,
  workspacesQuery,
} from "../../app/screen-queries";

/** A page of a list read, of which the card reads only the items. */
interface Listed<Item> {
  readonly items: readonly Item[];
}

/** What a thread whose work's sessions are not read yet sees of them. */
const NO_SESSIONS: readonly CardSession[] = [];

/** What a thread with no Task, or whose Task's links are not read yet, links. */
const NO_ENTITIES: readonly TaskLinkedEntity[] = [];

/** What waits on the user before the thread's Review Comments are read. */
const NO_WAITING_COMMENTS: readonly CardWaitingComment[] = [];

/** What the card names repositories by before the resources are read. */
const NO_RESOURCES: readonly Resource[] = [];

/** Keeps the fields of a Task the card draws. */
const pickTask = ({ id, title, stage }: Task): Pick<Task, "id" | "title" | "stage"> => ({
  id,
  title,
  stage,
});

/** Keeps the resources of a page of them. */
const pickResources = (page: Listed<Resource>): readonly Resource[] => page.items;

/** Keeps the user's choices for the card, each at its default when unset. */
const pickSettings = ({ user }: SettingsState): ThreadCardSettings => ({
  hiddenKinds: user["ui.threadCard.hiddenKinds"] ?? DEFAULT_THREAD_CARD_SETTINGS.hiddenKinds,
  hideLinked: user["ui.threadCard.hideLinked"] ?? DEFAULT_THREAD_CARD_SETTINGS.hideLinked,
  subagents: user["ui.threadCard.subagents"] ?? DEFAULT_THREAD_CARD_SETTINGS.subagents,
});

/**
 * Returns the Thread Card of the thread `sessionId`.
 *
 * Every read is narrowed by a `select` that keeps only the fields the card
 * draws, and a select's result keeps its identity while those fields stay
 * equal (Query shares its structure). So the session's once-a-second push
 * (usage, tool calls, last activity), a runner's metrics and a workspace's
 * observation time return the same card, and the caller does not render
 * again.
 *
 * The thread's loader has read the session and the runners, and has started
 * the reads of the sessions, the workspaces and the resources; the thread's
 * own page's loader waits a moment for the Task and what it links. The card
 * draws without whatever has not answered and fills in when it does. Without
 * `reads`, on a subagent's page, which draws no card, the Task, what it
 * links, the Review Comments and the settings are not read at all. While the
 * page cannot be seen (`useDocumentVisible`), those four keep what they last
 * read and read nothing, and they read again what went stale once it shows.
 */
export function useThreadCard(
  client: HerculeClient,
  sessionId: string,
  reads: boolean,
): ThreadCard {
  const visible = useDocumentVisible();
  const session = useSuspenseQuery({
    ...sessionQuery(client, sessionId),
    select: pickCardSession,
  }).data;
  const { taskId, workspaceId } = session;

  const selectSessions = useCallback(
    (page: Listed<Session>) =>
      selectWorkSessions(page.items, { id: sessionId, taskId, workspaceId }),
    [sessionId, taskId, workspaceId],
  );
  const sessions = useQuery({ ...sessionsQuery(client), select: selectSessions }).data;

  const selectWorkspace = useCallback(
    (workspaces: readonly Workspace[]) => {
      const workspace = workspaces.find((each) => each.id === workspaceId);
      return workspace === undefined ? undefined : pickCardWorkspace(workspace);
    },
    [workspaceId],
  );
  const workspace = useQuery({ ...workspacesQuery(client), select: selectWorkspace }).data;

  const runnerId = workspace?.runnerId;
  const selectRunner = useCallback(
    (page: Listed<Runner>) => {
      const runner = page.items.find((each) => each.id === runnerId);
      return runner === undefined
        ? undefined
        : { id: runner.id, name: runner.name, connectivity: runner.connectivity };
    },
    [runnerId],
  );
  const runner = useQuery({ ...runnersQuery(client), select: selectRunner }).data;
  const resources = useQuery({ ...resourcesQuery(client), select: pickResources }).data;

  const hasTask = taskId !== undefined;
  const readsTask = reads && hasTask;
  const task = useQuery({
    ...taskQuery(client, taskId ?? ""),
    select: pickTask,
    enabled: readsTask,
    subscribed: visible,
  }).data;
  const entities = useQuery({
    ...taskLinkedEntitiesQuery(client, taskId ?? ""),
    enabled: readsTask,
    subscribed: visible,
  }).data;
  const waitingComments = useQuery({
    ...reviewCommentsQuery(client, sessionId),
    select: pickWaitingComments,
    enabled: reads,
    subscribed: visible,
  }).data;
  const settings = useQuery({
    ...settingsQuery(client),
    select: pickSettings,
    enabled: reads,
    subscribed: visible,
  }).data;

  return buildThreadCard(
    {
      session,
      sessions: sessions ?? NO_SESSIONS,
      workspace,
      runner,
      resources: resources ?? NO_RESOURCES,
      task: hasTask ? task : undefined,
      entities: hasTask ? (entities ?? NO_ENTITIES) : NO_ENTITIES,
      waitingComments: waitingComments ?? NO_WAITING_COMMENTS,
    },
    settings ?? DEFAULT_THREAD_CARD_SETTINGS,
  );
}
