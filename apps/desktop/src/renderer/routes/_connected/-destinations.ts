/**
 * What the shell exchanges with main about destinations, the threads,
 * assistants and signals main can ask the page to open: the waiting Requests the shell
 * sends for the dock badge and the notifications, and the hook that opens
 * the destination main names.
 */
import { useCallback } from "react";
import type { QueryClient } from "@tanstack/react-query";
import { useMatch, useNavigate, useRouteContext } from "@tanstack/react-router";
import {
  decideThreadPose,
  isSessionSeated,
  type AppLink,
  type HerculeClient,
  type Waiting,
} from "@hercule/client-core";
import { CORE_SAVED_QUERY_IDS } from "@hercule/contract";
import type { Destination, WaitingRequest } from "../../../ipc/contract";
import { runnersQuery, sessionQuery } from "../../app/queries";
import { useReadSessionPresentation } from "../../app/session-presentation";

/**
 * A passage of a thread's transcript to open the thread at: the `position` of
 * its row, and the `subagentId` when the row is in a subagent's transcript
 * rather than the session's own. A transcript search names one for each hit.
 */
export interface ThreadPassage {
  readonly position: number;
  readonly subagentId?: string | undefined;
}

/**
 * Returns what main is sent of an entry of Waiting on you: where its
 * notification opens, its open Requests, the newest of which the
 * notification shows, and the notification's title and text. An assistant's
 * notification is titled with its name.
 */
export const buildWaitingRequest = (waiting: Waiting): WaitingRequest => {
  const fields = {
    requestId: waiting.newestRequestId,
    openRequestIds: waiting.openRequestIds,
    body: waiting.notificationBody,
  };
  switch (waiting.kind) {
    case "session":
      return {
        destination: { kind: "thread", sessionId: waiting.sessionId },
        title: waiting.title,
        ...fields,
      };
    case "assistant":
      return {
        destination: { kind: "assistant", assistantId: waiting.assistantId },
        title: waiting.name,
        ...fields,
      };
  }
};

/**
 * Checks whether the session `sessionId` has a colleague in the Office,
 * from its own cached record and its runner, for a session the presentation
 * does not hold. Returns false when the cache holds no record of it.
 */
const isSeatedByCachedRecord = (
  queryClient: QueryClient,
  client: HerculeClient,
  sessionId: string,
): boolean => {
  const record = queryClient.getQueryData(sessionQuery(client, sessionId).queryKey);
  if (record === undefined) return false;
  const runner = queryClient
    .getQueryData(runnersQuery(client).queryKey)
    ?.find((each) => each.id === record.runnerId);
  return isSessionSeated(record, decideThreadPose(record, runner));
};

/**
 * Returns a function that opens a destination main names, from the Go menu
 * or a notification:
 *
 * - a thread, or an Agent's session, opens in the Office's drawer while the
 *   Office is open and the session has a colleague there
 *   (`SessionPresentation.seatedIds`), as its sidebar row does, and on its own
 *   screen otherwise;
 * - an assistant opens its Conversation, where its Request is answered: in
 *   the Office's drawer while the Office is open, because an assistant
 *   always has a colleague there, and on its own screen otherwise;
 * - an External Entity opens the Inbox's Everything list, which holds every
 *   thing on the Inbox, newest first, with the thing in its pane, as an
 *   urgent signal's notification asks.
 *
 * A thread opened at a `passage` always opens on its own screen, the
 * subagent's page for a passage of a subagent, because the Office's drawer
 * has no page to scroll to the passage on. The page opens at the passage's
 * block and then removes the `position` it was given.
 *
 * The function returns when the navigation has settled. The seats are read
 * when the destination is opened, so the function keeps
 * its identity while the threads change. A session the presentation does not
 * hold is asked from its own cached record and its runner.
 */
export function useOpenDestination(): (
  destination: Destination,
  passage?: ThreadPassage,
) => Promise<void> {
  const { controller, queryClient } = useRouteContext({ from: "/_connected/_shell" });
  const navigate = useNavigate();
  const readPresentation = useReadSessionPresentation();
  const officeOpen =
    useMatch({ from: "/_connected/_shell/office", shouldThrow: false }) !== undefined;
  return useCallback(
    (destination: Destination, passage?: ThreadPassage) => {
      switch (destination.kind) {
        case "thread": {
          const { sessionId } = destination;
          if (passage !== undefined) {
            const search = { position: passage.position };
            return passage.subagentId === undefined
              ? navigate({ to: "/threads/$sessionId", params: { sessionId }, search })
              : navigate({
                  to: "/threads/$sessionId/subagents/$subagentId",
                  params: { sessionId, subagentId: passage.subagentId },
                  search,
                });
          }
          const { sessions, seatedIds } = readPresentation();
          // A session the presentation holds has its answer, also when it is
          // "not seated"; only one it does not hold is asked from the cache.
          const seated = sessions.some((each) => each.id === sessionId)
            ? seatedIds.has(sessionId)
            : isSeatedByCachedRecord(queryClient, controller.client, sessionId);
          if (officeOpen && seated) {
            return navigate({ to: "/office", search: { session: sessionId } });
          }
          return navigate({ to: "/threads/$sessionId", params: { sessionId } });
        }
        case "assistant": {
          const { assistantId } = destination;
          if (officeOpen) return navigate({ to: "/office", search: { assistant: assistantId } });
          return navigate({ to: "/assistants/$assistantId", params: { assistantId } });
        }
        case "entity":
          return navigate({
            to: "/inbox",
            search: { list: CORE_SAVED_QUERY_IDS.everything, thing: destination.ref },
          });
      }
    },
    [controller, navigate, officeOpen, queryClient, readPresentation],
  );
}

/**
 * Returns a function that opens an internal `hercule://` link inside the
 * desktop app. Reuses `useOpenDestination` for threads, assistants and Inbox
 * items, and routes the remaining kinds directly. A `project` link has no
 * detail screen yet and does nothing.
 */
export function useOpenAppLinkDestination(): (link: AppLink) => void {
  const { controller, queryClient } = useRouteContext({ from: "/_connected/_shell" });
  const navigate = useNavigate();
  const openDestination = useOpenDestination();
  return useCallback(
    (link: AppLink) => {
      switch (link.kind) {
        case "session": {
          const cached = queryClient.getQueryData(
            sessionQuery(controller.client, link.target).queryKey,
          );
          if (cached?.kind === "assistant" && cached.agentId !== null) {
            void openDestination({ kind: "assistant", assistantId: cached.agentId });
          } else {
            void openDestination({ kind: "thread", sessionId: link.target });
          }
          return;
        }
        case "assistant":
          void openDestination({ kind: "assistant", assistantId: link.target });
          return;
        case "inbox":
          void openDestination({ kind: "entity", ref: link.target });
          return;
        case "workflow":
          void navigate({ to: "/workflows/$workflowId", params: { workflowId: link.target } });
          return;
        case "run":
          void navigate({ to: "/runs/$runId", params: { runId: link.target } });
          return;
        case "task":
          void navigate({ to: "/work", search: { task: link.target } });
          return;
        case "discussion":
          void navigate({
            to: "/discussions/$discussionId",
            params: { discussionId: link.target },
          });
          return;
        case "wiki":
          void navigate({ to: "/wiki/$pageId", params: { pageId: link.target } });
          return;
        case "machine":
          void navigate({ to: "/fleet/$runnerId", params: { runnerId: link.target } });
          return;
        case "project":
          return;
      }
    },
    [controller, navigate, openDestination, queryClient],
  );
}
