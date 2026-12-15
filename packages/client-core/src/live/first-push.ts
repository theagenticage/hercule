/**
 * Which subscriptions to a mutable topic still wait for the controller's first
 * push. The controller answers each new subscription, on each connection, with
 * a push that says every record may have changed. A screen that read a topic's
 * records before it subscribed cannot trust that read until that push has
 * arrived: a record changed in between is not in it, and the push marks the
 * read stale. The web app and the desktop app both hold their composer's Send
 * until the thread's `reviewComment` subscription has had its first push.
 */
import type { MutableLiveTopic } from "@hercule/contract";
import type { Live, LiveInvalidateHandler } from "./live";

/**
 * For each live connection, how many subscriptions made with
 * `subscribeAwaitingFirstPush` on each topic still wait for the first push,
 * and who listens for a change.
 */
const awaitingByLive = new WeakMap<
  Live,
  { readonly counts: Map<MutableLiveTopic, number>; readonly listeners: Set<() => void> }
>();

const readAwaiting = (live: Live) => {
  let awaiting = awaitingByLive.get(live);
  if (awaiting === undefined) {
    awaiting = { counts: new Map(), listeners: new Set() };
    awaitingByLive.set(live, awaiting);
  }
  return awaiting;
};

/**
 * Subscribes `handler` to `topic`, and counts the subscription as awaiting the
 * controller's first push while it does: from when it is made, and from each
 * new connection, until its first push arrives. While the connection is down,
 * from a drop until the next connection, it awaits nothing, as no push can
 * come. The handler runs before the subscription stops awaiting, so whatever
 * it marks stale is stale by the time `isAwaitingFirstPush` says false.
 * Returns a function that ends the subscription.
 */
export const subscribeAwaitingFirstPush = (
  live: Live,
  topic: MutableLiveTopic,
  handler: LiveInvalidateHandler,
): (() => void) => {
  const { counts, listeners } = readAwaiting(live);
  let awaiting = false;
  const setAwaiting = (next: boolean): void => {
    if (next === awaiting) return;
    awaiting = next;
    counts.set(topic, (counts.get(topic) ?? 0) + (next ? 1 : -1));
    for (const listener of listeners) listener();
  };
  let down = false;
  const stopFollowingStatus = live.onStatus((status) => {
    if (status === "connected") down = false;
    else if (status !== "idle" && status !== "connecting") down = true;
    setAwaiting(!down);
  });
  const unsubscribe = live.subscribe(topic, (keys, push) => {
    handler(keys, push);
    setAwaiting(false);
  });
  return () => {
    unsubscribe();
    stopFollowingStatus();
    setAwaiting(false);
  };
};

/**
 * Checks whether a subscription to `topic` made with
 * `subscribeAwaitingFirstPush` still awaits the controller's first push.
 */
export const isAwaitingFirstPush = (live: Live, topic: MutableLiveTopic): boolean =>
  (readAwaiting(live).counts.get(topic) ?? 0) > 0;

/**
 * Calls `listener` whenever what `isAwaitingFirstPush` answers for `live` may
 * have changed. Returns a function that removes the listener.
 */
export const onAwaitingFirstPushChange = (live: Live, listener: () => void): (() => void) => {
  const { listeners } = readAwaiting(live);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
