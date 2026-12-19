/**
 * Reads the lists behind the sessions the sidebar shows and prepares them
 * once (`prepareSessionPresentation`), for every part of the shell that shows
 * a session: the sidebar and its foot, Waiting on you (and with it the Go
 * menu, the dock badge and the notifications), and the routing of a
 * destination. They all read the one result, so they always agree on what
 * exists, and the preparation runs once for all of them.
 */
import {
  createContext,
  use,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from "react";
import { replaceEqualDeep, useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { useMatch, useRouteContext } from "@tanstack/react-router";
import {
  countRowsByProject,
  indexRowMembers,
  prepareSessionPresentation,
  type ProjectRowCounts,
  type RowMember,
  type SessionPresentation,
} from "@hercule/client-core";
import {
  applyPendingChanges,
  applyPendingSessionChanges,
  usePendingSessionChanges,
} from "./pending-session-changes";
import { recordThreadOpen } from "./recent-threads";
import { useRelatedReads } from "./related-reads";
import {
  projectsQuery,
  providerAccountsQuery,
  resourcesQuery,
  runnersQuery,
  sessionQuery,
  threadAndAgentSessionsQuery,
  workspacesQuery,
} from "./queries";

const SessionPresentationContext = createContext<SessionPresentation | null>(null);

/** The sidebar's rows by member session, which keeps its identity while equal. */
const RowMembersContext = createContext<Readonly<Record<string, RowMember>> | null>(null);

/** The counts of the sidebar's rows by project, which keep their identity while equal. */
const ProjectRowCountsContext = createContext<Readonly<Record<string, ProjectRowCounts>> | null>(
  null,
);

/** Holds a function that returns the latest presentation, which keeps its identity. */
const ReadSessionPresentationContext = createContext<(() => SessionPresentation) | null>(null);

/**
 * Returns the id of the session the user has open: the one on its own
 * screen, or the one in the Office's drawer, or `null` when none is open.
 */
export function useOpenSessionId(): string | null {
  // Each match is read through `select`, so a caller draws again only when the id changes.
  const threadId = useMatch({
    from: "/_connected/_shell/threads/$sessionId",
    shouldThrow: false,
    select: (match) => match.params.sessionId,
  });
  const officeId = useMatch({
    from: "/_connected/_shell/office",
    shouldThrow: false,
    select: (match) => match.search.session,
  });
  return threadId ?? officeId ?? null;
}

/**
 * Prepares the session presentation from the cached reads and offers it to
 * `children`, which read it with `useSessionPresentation`. It prepares again
 * only when one of the reads changes, not for a push that changes none.
 *
 * The open session's record is read from the cache the thread screen filled
 * and never fetched here, so this adds no read. The empty id of no open
 * session names no record.
 *
 * It also reads the projects, workspaces and resources again when a session
 * names one the cache does not hold (`useRelatedReads`).
 *
 * It offers the rows' members (`useRowMembers`) and the counts of the rows by
 * project (`useProjectRowCounts`) beside the presentation. The
 * presentation is prepared again on every session push, but the members only
 * hold strings, so the object keeps its identity until a row's key, title or
 * lead, or a member's label, changes.
 */
export function SessionPresentationProvider({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  const { client, url, pendingSessionChanges } = useRouteContext({
    from: "/_connected",
  }).controller;
  const pending = usePendingSessionChanges(pendingSessionChanges);
  const listedRead = useSuspenseQuery(threadAndAgentSessionsQuery(client)).data;
  const openId = useOpenSessionId();
  const openRead = useQuery({ ...sessionQuery(client, openId ?? ""), enabled: false }).data ?? null;
  // The user's changes the controller has not answered yet show over what it sent.
  const listedSessions = useMemo(
    () => applyPendingChanges(listedRead, pending),
    [listedRead, pending],
  );
  const openSession = useMemo(
    () => (openRead === null ? null : applyPendingSessionChanges(openRead, pending)),
    [openRead, pending],
  );
  const projects = useSuspenseQuery(projectsQuery(client)).data;
  const workspaces = useSuspenseQuery(workspacesQuery(client)).data;
  const resources = useSuspenseQuery(resourcesQuery(client)).data;
  const runners = useSuspenseQuery(runnersQuery(client)).data;
  const accounts = useSuspenseQuery(providerAccountsQuery(client)).data;
  const presentation = useMemo(
    () =>
      prepareSessionPresentation({
        listedSessions,
        openSession,
        projects,
        workspaces,
        resources,
        runners,
        accounts,
      }),
    [listedSessions, openSession, projects, workspaces, resources, runners, accounts],
  );
  useRelatedReads(presentation.sessions, projects, workspaces);

  // The palette lists the threads opened last first, so each thread the user
  // opens is recorded here, on its own screen or in the Office's drawer. This
  // provider already reads the open id, so recording adds no read. Only
  // threads count: the list is capped, and agent or run sessions opened in the
  // Office would push real threads out of it.
  const openKind = presentation.sessions.find((session) => session.id === openId)?.kind;
  useEffect(() => {
    if (openId === null || openKind !== "thread") return;
    // The list is a convenience; a full storage must not break the shell.
    try {
      recordThreadOpen(url, openId, Date.now());
    } catch (error) {
      console.error("Could not record the thread open", error);
    }
  }, [url, openId, openKind]);
  const latest = useRef(presentation);
  useEffect(() => {
    latest.current = presentation;
  }, [presentation]);
  const readLatest = useCallback(() => latest.current, []);

  const indexed = useMemo(() => indexRowMembers(presentation.groupRows), [presentation]);
  // Keeping the last shared object in state, and replacing it while rendering, is how a value
  // keeps its identity without writing a ref during render. A render that finds an equal value
  // sets nothing.
  const [shared, setShared] = useState(indexed);
  const rowMembers = replaceEqualDeep(shared, indexed);
  if (rowMembers !== shared) setShared(rowMembers);
  // The same for the counts by project, so the rail draws again only when a count changes.
  const counted = useMemo(() => countRowsByProject(presentation.groupRows), [presentation]);
  const [sharedCounts, setSharedCounts] = useState(counted);
  const projectRowCounts = replaceEqualDeep(sharedCounts, counted);
  if (projectRowCounts !== sharedCounts) setSharedCounts(projectRowCounts);

  return (
    <ReadSessionPresentationContext value={readLatest}>
      <SessionPresentationContext value={presentation}>
        <RowMembersContext value={rowMembers}>
          <ProjectRowCountsContext value={projectRowCounts}>{children}</ProjectRowCountsContext>
        </RowMembersContext>
      </SessionPresentationContext>
    </ReadSessionPresentationContext>
  );
}

/** Returns the session presentation, and draws again each time it is prepared again. */
export function useSessionPresentation(): SessionPresentation {
  const presentation = use(SessionPresentationContext);
  if (presentation === null) throw new Error("No SessionPresentationProvider above this component");
  return presentation;
}

/**
 * Returns a function that returns the latest session presentation. The
 * function keeps its identity and the component that calls this does not
 * draw again when the presentation changes, so an event handler can read
 * the state of the moment it runs.
 */
export function useReadSessionPresentation(): () => SessionPresentation {
  const read = use(ReadSessionPresentationContext);
  if (read === null) throw new Error("No SessionPresentationProvider above this component");
  return read;
}

/**
 * Returns every session of the sidebar's rows (exited ones included) with its
 * row's key, title and lead and its own label, by session id. A component that
 * reads it draws again only when one of those changes, not when a session's
 * usage or last activity does.
 */
export function useRowMembers(): Readonly<Record<string, RowMember>> {
  const members = use(RowMembersContext);
  if (members === null) throw new Error("No SessionPresentationProvider above this component");
  return members;
}

/**
 * Returns how many of the sidebar's rows each project has, and how many of
 * them wait on the user, keyed by the project's rail tile (`pickProjectRailTile`). A
 * component that reads it draws again only when a count changes, not on each
 * push of a streaming session.
 */
export function useProjectRowCounts(): Readonly<Record<string, ProjectRowCounts>> {
  const counts = use(ProjectRowCountsContext);
  if (counts === null) throw new Error("No SessionPresentationProvider above this component");
  return counts;
}
