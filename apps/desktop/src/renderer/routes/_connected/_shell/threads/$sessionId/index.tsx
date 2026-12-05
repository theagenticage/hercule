import type { JSX } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { waitForOptionalReads } from "@hercule/client-core";
import { sessionQuery, taskLinkedEntitiesQuery, taskQuery } from "../../../../../app/queries";
import { validateThreadSearch } from "../../../../../app/thread-search";
import { AgentPage } from "../../../../../screens/thread/agent-page";

/**
 * The thread's own page: the transcript of the session's own agent, with the
 * composer at the bottom. The thread's layout route reads everything the
 * page shows before it renders.
 *
 * This page's loader reads what the Thread Card draws on top: the session's
 * Task and what the Task links. A card that holds only them is otherwise
 * empty until they answer, and when it then shows inline, the transcript and
 * the composer move aside for it under the reader's eyes. So the loader
 * waits for them, after the layout's loader, at most `OPTIONAL_READ_WAIT_MS`
 * like a sender's read: a controller that never answers cannot keep the
 * thread from opening. When the thread opened from its saved copy, it waits
 * for no read, as the layout does not, and the card fills in when they
 * answer. A subagent's page draws no card and reads neither.
 *
 * The `position` search param opens the page at the block that draws that
 * transcript row (see `validateThreadSearch`). Once the page has landed there,
 * or the reader has scrolled away from it, the page removes the param with a
 * history replace, so Back, a reload and the stream's later rows do not jump
 * again.
 */
export const Route = createFileRoute("/_connected/_shell/threads/$sessionId/")({
  staticData: { title: "Thread" },
  validateSearch: validateThreadSearch,
  loader: async ({
    context: { controller, queryClient },
    params: { sessionId },
    parentMatchPromise,
  }) => {
    const { client } = controller;
    const { loaderData } = await parentMatchPromise;
    const taskId = queryClient.getQueryData(sessionQuery(client, sessionId).queryKey)?.taskId;
    if (taskId === undefined) return;
    const reads = [
      queryClient.prefetchQuery(taskQuery(client, taskId)),
      queryClient.prefetchQuery(taskLinkedEntitiesQuery(client, taskId)),
    ];
    if (loaderData?.openedFromCopy === false) await waitForOptionalReads(reads);
  },
  component: ThreadPage,
});

function ThreadPage(): JSX.Element {
  const { sessionId } = Route.useParams();
  const { position } = Route.useSearch();
  const navigate = Route.useNavigate();
  // Keyed by the session id, so another thread starts with fresh state: its
  // own live tail, scroll position and expanded work stretches. The router
  // does not mount the page again when only the param changes.
  return (
    <AgentPage
      key={sessionId}
      sessionId={sessionId}
      subagentId={undefined}
      inThreadRoute
      marksSeen
      position={position}
      onJumped={() => {
        void navigate({ search: { position: undefined }, replace: true });
      }}
    />
  );
}
