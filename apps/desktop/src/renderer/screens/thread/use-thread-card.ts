/**
 * Reads what the Thread Card of one thread draws, and builds it with
 * `buildThreadCard` (spec 17 §Change views).
 */
import { useCallback } from "react";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import {
  DEFAULT_THREAD_CARD_SETTINGS,
  buildThreadCard,
  pickCardSession,
  pickCardWorkspace,
  pickWaitingComments,
  selectWorkSessions,
  type CardWaitingComment,
  type ThreadCard,
  type ThreadCardSettings,
} from "@hercule/client-core/thread-card";
import type {
  Runner,
  Session,
  SettingsState,
  Task,
  TaskLinkedEntity,
  Workspace,
} from "@hercule/contract";
import {
  resourcesQuery,
  reviewCommentsQuery,
  runnersQuery,
  sessionQuery,
  settingsQuery,
  taskLinkedEntitiesQuery,
  taskQuery,
  threadAndAgentSessionsQuery,
  workspacesQuery,
} from "../../app/queries";
import { useWindowVisible } from "../../app/window-visibility";

/** What a thread with no Task, or whose Task's links are not read yet, links. */
const NO_ENTITIES: readonly TaskLinkedEntity[] = [];

/** What waits on the user before the thread's Review Comments are read. */
const NO_WAITING_COMMENTS: readonly CardWaitingComment[] = [];

/** Keeps the fields of a Task the card draws. */
const pickTask = ({ id, title, stage }: Task): Pick<Task, "id" | "title" | "stage"> => ({
  id,
  title,
  stage,
});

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
 * again. Each select is the same function from one render to the next:
 * module functions, or ones made once per work.
 *
 * The session, the sessions, the workspaces, the runners and the resources
 * are in the cache before the thread renders (the thread's and the shell's
 * loaders), and so, on the thread's own page, are the Task and what it links
 * when they answer within the page loader's wait. Here those two and the
 * settings are read without waiting: the card draws without them and fills
 * in when they answer.
 * While the window is hidden, those reads draw nothing (`subscribed`).
 * Without `reads`, such as on a subagent's page, which draws no card, those
 * three are not read at all.
 */
export function useThreadCard(sessionId: string, reads: boolean): ThreadCard {
  const { client } = useRouteContext({ from: "/_connected" }).controller;
  const visible = useWindowVisible();
  const session = useSuspenseQuery({
    ...sessionQuery(client, sessionId),
    select: pickCardSession,
  }).data;
  const { taskId, workspaceId } = session;

  const selectSessions = useCallback(
    (sessions: readonly Session[]) =>
      selectWorkSessions(sessions, { id: sessionId, taskId, workspaceId }),
    [sessionId, taskId, workspaceId],
  );
  const sessions = useSuspenseQuery({
    ...threadAndAgentSessionsQuery(client),
    select: selectSessions,
  }).data;

  const selectWorkspace = useCallback(
    (workspaces: readonly Workspace[]) => {
      const workspace = workspaces.find((each) => each.id === workspaceId);
      return workspace === undefined ? undefined : pickCardWorkspace(workspace);
    },
    [workspaceId],
  );
  const workspace = useSuspenseQuery({ ...workspacesQuery(client), select: selectWorkspace }).data;

  const runnerId = workspace?.runnerId;
  const selectRunner = useCallback(
    (runners: readonly Runner[]) => {
      const runner = runners.find((each) => each.id === runnerId);
      return runner === undefined
        ? undefined
        : { id: runner.id, name: runner.name, connectivity: runner.connectivity };
    },
    [runnerId],
  );
  const runner = useSuspenseQuery({ ...runnersQuery(client), select: selectRunner }).data;
  const resources = useSuspenseQuery(resourcesQuery(client)).data;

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
      sessions,
      workspace,
      runner,
      resources,
      task: hasTask ? task : undefined,
      entities: hasTask ? (entities ?? NO_ENTITIES) : NO_ENTITIES,
      waitingComments: waitingComments ?? NO_WAITING_COMMENTS,
    },
    settings ?? DEFAULT_THREAD_CARD_SETTINGS,
  );
}
