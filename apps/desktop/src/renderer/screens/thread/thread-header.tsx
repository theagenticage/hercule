import { lazy, memo, Suspense, type JSX } from "react";
import { useSuspenseQuery } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { findGroupRow, isJoinable, listWorkspaceSessionTabs } from "@hercule/client-core";
import type { Session } from "@hercule/contract";
import {
  liveAgentSessionsQuery,
  projectsQuery,
  providerAccountsQuery,
  runnersQuery,
  threadAndAgentSessionsQuery,
  workspacesQuery,
} from "../../app/queries";
import { useSessionPresentation } from "../../app/session-presentation";
import { useHasSidePane } from "../side-pane/use-side-pane";
import { HeaderEnd } from "./header-end";
import { ProjectCrumb, ThreadTabsPill } from "./header-pills";
import { TranscriptSyncMarker } from "./transcript-sync-marker";
import "../session/floating-header.css";
import "./thread-header.css";

/**
 * The crumbs of a step session's header, loaded the first time one opens, so
 * the run's code stays out of the thread's chunk.
 */
const RunSessionCrumbs = lazy(() =>
  import("./run-session-crumbs").then((module) => ({ default: module.RunSessionCrumbs })),
);

/**
 * Renders the header of the page of the thread `session`'s own agent:
 * pills that float over the transcript, with no bar behind them, as the
 * Bureau book's `.top` draws them. A subagent's page draws its own header,
 * `SubagentHeader`, which loads with that page.
 *
 * - The first pill (`ThreadTabsPill`) holds the place of the session, the
 *   name of the work, and one tab per line of the work's sidebar row: the
 *   Threads, the Agent sessions (ended ones too) and the Threads marked
 *   Done, in the row's order. A `+` follows them that opens a new thread in
 *   the workspace, in the work's project, so the new thread's crumb matches
 *   this one.
 * - A step session has no row, because a run's sessions stay out of the
 *   sidebar. Its place is Workflows, its run's workflow and its run, each a
 *   link, it has no work name, and its tabs are the sessions of its
 *   workspace, which read as their steps' ids. It has no `+`, because a new
 *   thread would not be a session of the run, and no Done.
 * - A session that has no row and is not a step session, such as an Agent
 *   session in a workspace with no Thread, is named by its own title.
 * - A thread in no workspace, or in one that is not ready, has no `+`,
 *   because a new thread could not join it.
 * - The free space after the pill holds "Syncing…" while the thread, opened
 *   from its saved copy, is brought up to date (`TranscriptSyncMarker`).
 * - The right end, Copy link, the dock pill and More (`HeaderEnd`), is drawn
 *   once by the thread's split, over the header, which keeps room for it.
 *   Outside a split, in the Office's drawer and on the screen shown while a
 *   thread opens, the header draws it itself, without the dock pill, which
 *   would open a pane those screens do not have.
 * - An archived thread's `+` starts a thread in the project without the
 *   workspace.
 *
 * It is memoized on `session`, because the page that draws it renders on
 * every stored transcript row, and the header, whose tabs measure the layout
 * (`useTabOverflow`), must not render again for each. It renders again when
 * `session`, or what it reads through its own hooks, changes.
 *
 * The lists it reads are shell data, in the cache before any thread renders,
 * so nothing here waits in practice. It takes the session record rather
 * than reading it, so the screen shown while a thread opens can draw it from
 * the sidebar's list before the session's own read has answered.
 */
export const ThreadHeader = memo(function ThreadHeader({
  session,
}: {
  readonly session: Session;
}): JSX.Element {
  const { controller } = useRouteContext({ from: "/_connected" });
  const { client } = controller;
  const { groupRows } = useSessionPresentation();
  const threadsAndPartners = useSuspenseQuery(threadAndAgentSessionsQuery(client)).data;
  const agentSessions = useSuspenseQuery(liveAgentSessionsQuery(client)).data;
  const projects = useSuspenseQuery(projectsQuery(client)).data;
  const workspaces = useSuspenseQuery(workspacesQuery(client)).data;
  const runners = useSuspenseQuery(runnersQuery(client)).data;
  const accounts = useSuspenseQuery(providerAccountsQuery(client)).data;
  const hasSidePane = useHasSidePane();

  const workspace = workspaces.find((each) => each.id === session.workspaceId);
  const isStepSession = session.kind === "run";
  const row = findGroupRow(groupRows, session);
  const tabs =
    row?.members ??
    listWorkspaceSessionTabs(session, [...threadsAndPartners, ...agentSessions], {
      workspaces,
      runners,
      accounts,
    });
  // The row's project is the work's project, and it may be null: a lead with no project. The
  // open session's own project must not stand in for it, or a partner in another project would
  // move the work under that project.
  const projectId = row === undefined ? session.projectId : row.projectId;
  const archived = session.archived;
  const canStartThread = !isStepSession && workspace !== undefined && isJoinable(workspace);
  // Archiving was the final act on the workspace, and a new thread joining it would make it
  // manual again, so an archived thread's "+" starts a thread in the project alone.
  const newThread =
    archived !== undefined
      ? { projectId, workspaceId: null }
      : canStartThread
        ? { projectId, workspaceId: workspace.id }
        : null;

  return (
    <header className="top">
      <ThreadTabsPill
        label="Sessions in this workspace"
        className={isStepSession ? "workflow-crumbs" : undefined}
        crumbs={
          // A step session always has a run id; the check narrows its type.
          isStepSession && session.runId !== null ? (
            // Nothing is drawn while the crumbs' code loads, which happens once.
            <Suspense fallback={null}>
              <RunSessionCrumbs runId={session.runId} />
            </Suspense>
          ) : (
            <ProjectCrumb projectId={projectId} projects={projects} />
          )
        }
        workName={isStepSession ? null : (row?.title ?? session.title)}
        tabs={tabs}
        open={{ kind: "session", sessionId: session.id }}
        newThread={newThread}
        freeSpace={<TranscriptSyncMarker sessionId={session.id} />}
      />
      {hasSidePane ? null : <HeaderEnd session={session} docked={false} />}
    </header>
  );
});
