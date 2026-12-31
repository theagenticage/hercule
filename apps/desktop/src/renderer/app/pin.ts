/**
 * Pinning a row (`session.pin`, `session.unpin`), from the sidebar row's
 * context menu and from the thread's More menu.
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { readErrorMessage, type GroupRow } from "@hercule/client-core";
import { useDoneMoves } from "./done-moves";
import { retireAfterOrderedRead } from "./retire-after-read";

/** What one call asks for, fixed at the click: the Threads of the row then, and whether to pin or unpin them. */
interface PinCall {
  readonly sessionIds: readonly string[];
  readonly pin: boolean;
}

/**
 * Returns the function that pins `row`, or unpins it while it is pinned:
 * every Thread of the row, as one call.
 *
 * The row moves at once, as a pending change of each Thread over what the
 * controller last sent (`PendingSessionChanges`), which ends once the
 * controller has answered and the caches have been read again
 * (`retireAfterOrderedRead`). When the call fails, the change ends and the
 * sidebar's toast says why.
 */
export function useTogglePin(row: GroupRow): () => void {
  const { client, pendingSessionChanges } = useRouteContext({ from: "/_connected" }).controller;
  const queryClient = useQueryClient();
  const { toasts } = useDoneMoves();
  const { mutate } = useMutation({
    // One row's requests go in the order they were made: a quick Unpin must not overtake its Pin.
    scope: { id: `pin:${row.key}` },
    mutationFn: ({ sessionIds, pin }: PinCall) =>
      pin
        ? client.session.pin({ payload: { sessionIds } })
        : client.session.unpin({ payload: { sessionIds } }),
    onMutate: ({ sessionIds, pin }) =>
      pendingSessionChanges.add(sessionIds, {
        pinnedAt: pin ? new Date().toISOString() : undefined,
      }),
    onSuccess: (_answer, { sessionIds }, token) => {
      void retireAfterOrderedRead(queryClient, pendingSessionChanges, client, sessionIds, token);
    },
    onError: (error, { pin }, token) => {
      if (token !== undefined) pendingSessionChanges.remove(token);
      toasts.showFailure(`Couldn't ${pin ? "pin" : "unpin"}: ${readErrorMessage(error)}`, null);
    },
  });
  return () => {
    mutate({ sessionIds: row.threadIds, pin: row.pinnedAt === null });
  };
}
