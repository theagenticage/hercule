/**
 * Keeps a screen's data current through the live connection.
 *
 * Records change while a screen is open - an agent triages a task, a machine
 * goes quiet - so a screen should show the controller's current state, not the
 * state when the screen opened. Each push lists the query keys that changed,
 * and the cache fetches them again. The screen itself never deals with the
 * socket.
 *
 * A push never cancels a read that is already running:
 * `invalidateWithoutCancelling` explains why. A counts-only `session` push
 * carries the named sessions' last activity, which is written into the cached
 * sessions rather than read again (`writeSessionActivity`).
 */
import { useLayoutEffect, useSyncExternalStore } from "react";
import type { QueryClient } from "@tanstack/react-query";
import {
  invalidateForWorkspacePush,
  invalidateWithoutCancelling,
  isAwaitingFirstPush,
  onAwaitingFirstPushChange,
  subscribeAwaitingFirstPush,
  writeSessionActivity,
  type HerculeClient,
  type Live,
} from "@hercule/client-core";
import type { MutableLiveTopic } from "@hercule/contract";

/**
 * Subscribes to one topic while the calling component is mounted, and
 * invalidates the query keys each push lists. With `enabled` false it does
 * not subscribe, for a screen that needs the topic only for some records.
 * Until the controller's first push on the subscription, `useAwaitingFirstPush`
 * says so.
 */
export const useLiveInvalidation = (
  live: Live,
  queryClient: QueryClient,
  topic: MutableLiveTopic,
  enabled = true,
): void => {
  // A layout effect, so a component that reads `useAwaitingFirstPush` draws
  // again before the screen is painted, and never shows the time between.
  useLayoutEffect(() => {
    if (!enabled) return undefined;
    return subscribeAwaitingFirstPush(live, topic, (keys, push) => {
      if (push.lastActivityAt !== undefined) writeSessionActivity(queryClient, push.lastActivityAt);
      for (const queryKey of keys) invalidateWithoutCancelling(queryClient, queryKey);
    });
  }, [live, queryClient, topic, enabled]);
};

/**
 * Subscribes to the `workspace` topic while the calling component is
 * mounted, as `useLiveInvalidation` does, except that a push about one
 * updated workspace reads that workspace into the list instead of the whole
 * list (`invalidateForWorkspacePush`). A runner reports its workspace at
 * every turn a session completes.
 */
export const useWorkspaceLiveInvalidation = (
  live: Live,
  queryClient: QueryClient,
  client: HerculeClient,
): void => {
  useLayoutEffect(
    () =>
      subscribeAwaitingFirstPush(live, "workspace", (keys, push) => {
        invalidateForWorkspacePush(queryClient, client, keys, push);
      }),
    [live, queryClient, client],
  );
};

/**
 * Checks whether a subscription `useLiveInvalidation` holds on `topic` still
 * awaits the controller's first push (`isAwaitingFirstPush`). Until that push,
 * the reads the topic covers may miss a change made before the subscription,
 * and the push will mark them stale.
 */
export const useAwaitingFirstPush = (live: Live, topic: MutableLiveTopic): boolean =>
  useSyncExternalStore(
    (listener) => onAwaitingFirstPushChange(live, listener),
    () => isAwaitingFirstPush(live, topic),
  );
