import { useEffect, type JSX } from "react";
import { Outlet, createFileRoute, useMatch } from "@tanstack/react-router";
import { useSuspenseQuery } from "@tanstack/react-query";
import { findAnsweredAssistantId, resolveWorkKey } from "@hercule/client-core";
import type { Session } from "@hercule/contract";
import {
  useLiveInvalidation,
  useWorkspaceLiveInvalidation,
} from "../../../../app/live-invalidation";
import { useEntityAttention } from "../../../../app/entity-attention";
import {
  answeredAssistantQuery,
  localRunnerQuery,
  projectsQuery,
  ensureProviderAccountReads,
  resourcesQuery,
  runnersQuery,
  sessionQuery,
  sessionsQuery,
  subagentsQuery,
  workspacesQuery,
} from "../../../../app/screen-queries";
import { SidePaneSlot } from "../../../../app/side-pane-slot";
import { ArtifactViewerContext } from "../../../../screens/artifacts/artifact-host";
import { useSourceStaleness } from "../../../../screens/entity/use-source-staleness";
import { ThreadDraftsProvider } from "../../../../app/thread-drafts";
import { hasOpenOverlay } from "../../../../screens/side-pane/has-open-overlay";
import { SidePane } from "../../../../screens/side-pane/side-pane";
import {
  changeSidePaneLayout,
  useSidePaneLayout,
} from "../../../../screens/side-pane/use-side-pane";
import { ThreadCardHost } from "../../../../screens/thread/thread-card-host";
import { useDocumentVisible } from "../../../../screens/use-document-visible";

/**
 * The thread: the layout around the page of each of its agents, the
 * session's own agent's page (`index.tsx`) and each subagent's page
 * (`subagents/$subagentId.tsx`). Moving between those pages keeps this
 * layout, its live subscriptions and the side pane it puts in the shell's
 * slot.
 *
 * The loader fetches what every agent's page shows before the route renders,
 * so the first paint is never a spinner over an empty column: the session,
 * its subagents, and the accounts and the runners, because the
 * composer needs them for its model menu and its locked fields as soon as
 * the thread shows. For an assistant's session it fetches the assistant,
 * whose name the card in the composer's place shows. An assistant deleted
 * since the session ran reads as null rather than failing the load, so its
 * sessions stay readable. Each page's own loader fetches its transcript.
 */
export const Route = createFileRoute("/_shell/threads/$sessionId")({
  loader: async ({ context, params }) => {
    const [session, , runners] = await Promise.all([
      context.queryClient.ensureQueryData(sessionQuery(context.client, params.sessionId)),
      context.queryClient.ensureQueryData(subagentsQuery(context.client, params.sessionId)),
      context.queryClient.ensureQueryData(runnersQuery(context.client)),
      ensureProviderAccountReads(context.queryClient, context.client),
      // The header shows the thread's project and the other threads in its
      // workspace. These lists are prefetched rather than ensured: if the
      // controller cannot list them, the header is plainer, but the screen
      // still opens. They are still fetched here so the breadcrumb and the
      // tabs are there at the first paint instead of popping in later.
      context.queryClient.prefetchQuery(projectsQuery(context.client)),
      context.queryClient.prefetchQuery(resourcesQuery(context.client)),
      context.queryClient.prefetchQuery(workspacesQuery(context.client)),
      context.queryClient.prefetchQuery(sessionsQuery(context.client)),
    ]);
    const assistantId = findAnsweredAssistantId(session);
    await Promise.all([
      context.queryClient.ensureQueryData(
        localRunnerQuery(context.detectLocalRunner, runners.items),
      ),
      assistantId === null
        ? null
        : context.queryClient.ensureQueryData(answeredAssistantQuery(context.client, assistantId)),
    ]);
  },
  component: ThreadLayout,
});

/** Keeps the fields of the session the layout reads, so its other pushes render nothing here. */
const pickLayoutSession = (session: Session) => ({
  openRequests: session.openRequests,
  workKey: resolveWorkKey(session),
});

/**
 * Returns whether a press of Esc should leave the maximized side pane: one
 * that nothing else took, such as a menu of the `@hercule/ui` primitives,
 * which closes first, while nothing is open over the page
 * (`hasOpenOverlay`), such as the floating Thread Card, which the browser
 * closes first.
 */
const leavesMaximize = (event: KeyboardEvent): boolean =>
  event.key === "Escape" && !event.defaultPrevented && !hasOpenOverlay();

/**
 * Keeps the thread's records current while any of its pages is open, fills
 * the shell's side-pane slot with the side pane of the thread's work, draws
 * the Thread Card beside the thread's own page (`ThreadCardHost`), and
 * renders the open agent's page with the thread's drafts, so what the user
 * typed and has not sent survives a move between the thread's pages.
 *
 * - `session` refetches the session when it changes elsewhere, such as a
 *   queued input being delivered, a turn finishing or a Request opening.
 * - `subagent` refetches the session's subagents when one starts or changes.
 * - `artifact` refetches the artifacts the thread's pages and its side pane
 *   show when one is put, while the page can be seen.
 * - On the thread's own page, which draws the Thread Card, `task`,
 *   `externalEntity` and `reviewComment` read again what the card draws,
 *   while the page can be seen (`useDocumentVisible`). They are held too
 *   while the side pane is open, on any of the thread's pages: it offers the
 *   entities the card promotes, and its tabs draw the comments.
 *
 * While the page can be seen, a push that names a linked thing marks what a
 * closed Entity tab read of its source stale, so the tab reads it again when
 * it opens (`useSourceStaleness`).
 *
 * While the tab can be seen, it also reports attention to the thread, so the
 * things its Task links and the pull requests of its branches are read again
 * at their source, even when the thread is archived (`useEntityAttention`).
 *
 * The thread's pages and its side pane show artifacts as viewed from this
 * thread (`ArtifactViewerContext`): a page sends only to it.
 *
 * The side pane belongs to the work (`resolveWorkKey`), not the thread, so
 * it stays mounted, and keeps its scroll and its surface's state, while the
 * user moves between sibling threads. Maximized, it covers the main column
 * (`SidePaneSlot`), and Esc returns it to the split (`leavesMaximize`).
 */
function ThreadLayout(): JSX.Element {
  const { client, queryClient, live } = Route.useRouteContext();
  const { sessionId } = Route.useParams();
  const { openRequests, workKey } = useSuspenseQuery({
    ...sessionQuery(client, sessionId),
    select: pickLayoutSession,
  }).data;
  const { layout } = useSidePaneLayout(workKey);
  const maximized = layout.open && layout.maximized;

  // The subagent whose page is open, so the side pane can mark its row.
  const subagentId = useMatch({
    from: "/_shell/threads/$sessionId/subagents/$subagentId",
    shouldThrow: false,
  })?.params.subagentId;
  // A subagent's page draws no Thread Card, so it makes none of the card's reads.
  const showsCard = subagentId === undefined;

  useLiveInvalidation(live, queryClient, "session");
  useWorkspaceLiveInvalidation(live, queryClient, client);
  useLiveInvalidation(live, queryClient, "subagent");
  // The card's own pushes are held only while someone can see the card, or the side pane,
  // which offers the entities the card promotes and draws the comments on its tabs' diffs, on
  // a subagent's page as well.
  const visible = useDocumentVisible();
  const cardLive = (showsCard || layout.open) && visible;
  useLiveInvalidation(live, queryClient, "task", cardLive);
  useLiveInvalidation(live, queryClient, "externalEntity", cardLive);
  useLiveInvalidation(live, queryClient, "reviewComment", cardLive);
  useLiveInvalidation(live, queryClient, "artifact", visible);
  // What closed Entity tabs read from a source goes stale on a push that names it.
  useSourceStaleness(live, queryClient, visible);
  useEntityAttention(client, { kind: "thread", id: sessionId });

  useEffect(() => {
    if (!maximized) return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!leavesMaximize(event)) return;
      event.preventDefault();
      changeSidePaneLayout(workKey, (current) => ({ ...current, maximized: false }));
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [maximized, workKey]);

  return (
    <ArtifactViewerContext value={{ sessionId, workKey }}>
      <SidePaneSlot covers={maximized}>
        <SidePane workKey={workKey} sessionId={sessionId} openSubagentId={subagentId} />
      </SidePaneSlot>
      <ThreadCardHost
        client={client}
        sessionId={sessionId}
        workKey={workKey}
        showsCard={showsCard}
        paneSurface={layout.open ? JSON.stringify(layout.shown ?? null) : null}
      >
        {/* Keyed by the session, so one thread's drafts never show on another:
            the router keeps this layout when only the session id changes. */}
        <ThreadDraftsProvider key={sessionId} openRequests={openRequests}>
          <Outlet />
        </ThreadDraftsProvider>
      </ThreadCardHost>
    </ArtifactViewerContext>
  );
}
