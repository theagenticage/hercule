/**
 * When the Changes surface reads its list again, and what the Refresh button
 * shows of it (spec 17 §Change views, Refresh; spec 14 builds the same).
 */
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { readErrorMessage } from "@hercule/client-core";
import { isChangesReadBehind } from "@hercule/client-core/changes";
import type { DiffScope, Workspace, WorkspaceChanges } from "@hercule/contract";
import { keyQueryScope, workspaceChangesQuery } from "./changes-queries";
import { useRefreshOnFileChange } from "./use-refresh-on-file-change";

/** What the Refresh button started: which press, the scope it reads, whether it still runs, and why it failed. */
interface RefreshState {
  readonly id: number;
  readonly scopeKey: string;
  readonly running: boolean;
  readonly failure: string | undefined;
}

/** What the surface shows of its reads again. */
export interface ChangesRefresh {
  /** Whether a Refresh the user pressed still reads the scope shown. */
  readonly refreshing: boolean;
  /** Why the last Refresh the user pressed failed, for the scope shown; undefined otherwise. */
  readonly failure: string | undefined;
  /** Whether the runner observed other Change Totals after the list was read. */
  readonly observedBehind: boolean;
  /** Reads the scope's list again, as the Refresh button does. */
  readonly refresh: () => void;
}

/**
 * Reads the list of the checkout `checkoutId` under `scope` again:
 *
 * - at once when the user calls `refresh`, which alone shows why a read
 *   failed, and reads the default scope's commits again too;
 * - 2 seconds after the thread `sessionId` edits a file
 *   (`useRefreshOnFileChange`);
 * - once per workspace observation that saw other Change Totals than
 *   `read`, the list read at `listReadAt`, such as files a formatter wrote
 *   at the turn's end, so a read that fails is not sent again until the
 *   next one.
 *
 * Each read is of the shown scope's own query, so a scope picked meanwhile
 * is neither read nor reported on, and nothing is read while the workspace
 * is not `readable`. A read in the background clears a failure of its own
 * scope once it reads the list.
 */
export function useChangesRefresh({
  workspaceId,
  checkoutId,
  sessionId,
  scope,
  readable,
  read,
  listReadAt,
  workspace,
}: {
  readonly workspaceId: string;
  readonly checkoutId: string;
  readonly sessionId: string;
  readonly scope: DiffScope | undefined;
  readonly readable: boolean;
  readonly read: WorkspaceChanges | undefined;
  readonly listReadAt: number;
  readonly workspace: Workspace | undefined;
}): ChangesRefresh {
  const { client } = useRouteContext({ from: "/_shell" });
  const queryClient = useQueryClient();

  // What the Refresh button started, kept with the scope it read, so a scope picked
  // meanwhile never shows another scope's "Refreshing…" or failure.
  const [refreshState, setRefreshState] = useState<RefreshState | undefined>(undefined);
  const queryScopeKey = keyQueryScope(scope);
  const refreshing = refreshState?.scopeKey === queryScopeKey && refreshState.running;
  const failure = refreshState?.scopeKey === queryScopeKey ? refreshState.failure : undefined;

  // Counts the Refresh presses, so a press's answer writes its state only while it is the latest.
  const refreshCount = useRef(0);

  /**
   * Reads the list of the scope shown now again; each file then reads its
   * diff again if the list says it changed (`DiffFile`). `byUser` is true
   * for the Refresh button. Its state is written only while it is the
   * latest press.
   */
  const refresh = async (byUser: boolean): Promise<void> => {
    if (!readable) return;
    const scopeKey = queryScopeKey;
    const id = byUser ? (refreshCount.current += 1) : undefined;
    if (id !== undefined) setRefreshState({ id, scopeKey, running: true, failure: undefined });
    const readList = (options: ReturnType<typeof workspaceChangesQuery>) =>
      queryClient.fetchQuery({ ...options, staleTime: 0 });
    // The answer is the shown scope's failure, or undefined when its list was read.
    const readFailure = await Promise.all([
      readList(workspaceChangesQuery(client, workspaceId, checkoutId, scope)),
      // The default scope's commits are read again too, which only the scope menu uses: a
      // failure keeps the menu's last commits and is not the shown scope's failure.
      byUser && scope !== undefined
        ? readList(workspaceChangesQuery(client, workspaceId, checkoutId, undefined)).catch(
            () => undefined,
          )
        : undefined,
    ]).then(
      () => undefined,
      (error: unknown) => `Could not refresh: ${readErrorMessage(error)}`,
    );
    setRefreshState((current) => {
      if (id !== undefined) {
        return current?.id === id
          ? { id, scopeKey, running: false, failure: readFailure }
          : current;
      }
      // A read in the background clears a failure of its own scope once it reads the list.
      return readFailure === undefined && current?.scopeKey === scopeKey && !current.running
        ? undefined
        : current;
    });
  };
  useRefreshOnFileChange(sessionId, () => {
    void refresh(false);
  });

  // The runner observed the workspace after the read and saw other changes, such as files a
  // formatter wrote at the turn's end: the list is read again, once per observation, so a
  // read that fails is not sent again until the next one.
  const observedBehind =
    read !== undefined &&
    workspace !== undefined &&
    isChangesReadBehind(read, listReadAt, workspace, scope === undefined);
  const observedAt = workspace?.observedAt ?? null;
  const refreshedForObservation = useRef<string | null>(null);
  const refreshForObservation = useEffectEvent(() => {
    void refresh(false);
  });
  useEffect(() => {
    if (!observedBehind || observedAt === refreshedForObservation.current) return;
    refreshedForObservation.current = observedAt;
    refreshForObservation();
  }, [observedBehind, observedAt]);

  return {
    refreshing,
    failure,
    observedBehind,
    refresh: () => {
      void refresh(true);
    },
  };
}
