/**
 * The changes to sessions the user has made and the controller has not
 * answered yet, kept as patches over what the controller last sent. The
 * session presentation draws each session with its patches applied
 * (`applyPendingChanges`), so a change shows at once and no query cache is
 * written to. A patch is removed by the token of the change that added it, so
 * a late answer never removes a newer change.
 *
 * The store belongs to one controller (see `SavedController`). Nothing is
 * saved.
 */
import { useSyncExternalStore } from "react";
import type { Session } from "@hercule/contract";

/** One pending change of a session: the fields it overrides, and who owns it. */
export interface PendingSessionChange {
  readonly sessionId: string;
  readonly token: symbol;
  readonly patch: Partial<Session>;
}

export interface PendingSessionChanges {
  /**
   * Returns the pending changes, oldest first. The same array comes back
   * until the next change, as React's `useSyncExternalStore` requires.
   */
  readonly getSnapshot: () => readonly PendingSessionChange[];
  /** Calls `listener` after every change, until the returned function is called. */
  readonly subscribe: (listener: () => void) => () => void;
  /**
   * Adds `patch` to `sessionId` and returns the token that removes it. A
   * pending change of the same session over the same fields is replaced, so
   * two changes of different fields (unread, snooze) never remove each other.
   */
  readonly add: (sessionId: string, patch: Partial<Session>) => symbol;
  /** Replaces the patch the change `token` owns, keeping its token. Does nothing when it is gone. */
  readonly revise: (token: symbol, patch: Partial<Session>) => void;
  /** Removes the change `token` owns. Does nothing when it was replaced or is gone. */
  readonly remove: (token: symbol) => void;
}

const buildFieldsKey = (patch: Partial<Session>): string => Object.keys(patch).sort().join(",");

/** Creates a store with no pending changes. */
export const createPendingSessionChanges = (): PendingSessionChanges => {
  const none: readonly PendingSessionChange[] = [];
  let changes = none;
  const listeners = new Set<() => void>();
  const set = (next: readonly PendingSessionChange[]): void => {
    changes = next.length === 0 ? none : next;
    for (const listener of listeners) listener();
  };
  return {
    getSnapshot: () => changes,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    add: (sessionId, patch) => {
      const token = Symbol(sessionId);
      const fields = buildFieldsKey(patch);
      set([
        ...changes.filter(
          (each) => each.sessionId !== sessionId || buildFieldsKey(each.patch) !== fields,
        ),
        { sessionId, token, patch },
      ]);
      return token;
    },
    revise: (token, patch) => {
      set(changes.map((each) => (each.token === token ? { ...each, patch } : each)));
    },
    remove: (token) => {
      if (changes.some((each) => each.token === token)) {
        set(changes.filter((each) => each.token !== token));
      }
    },
  };
};

/** Returns the pending changes of `store`, and draws again when they change. */
export const usePendingSessionChanges = (
  store: PendingSessionChanges,
): readonly PendingSessionChange[] => useSyncExternalStore(store.subscribe, store.getSnapshot);

/** Returns `session` with each pending patch of it applied, or `session` itself when none is. */
export const applyPendingSessionChanges = (
  session: Session,
  changes: readonly PendingSessionChange[],
): Session =>
  changes.reduce(
    (patched, change) =>
      change.sessionId === session.id ? { ...patched, ...change.patch } : patched,
    session,
  );

/**
 * Returns `sessions` with each pending patch applied. With no pending change
 * it returns `sessions` itself, and a session with none keeps its identity.
 */
export const applyPendingChanges = (
  sessions: readonly Session[],
  changes: readonly PendingSessionChange[],
): readonly Session[] =>
  changes.length === 0
    ? sessions
    : sessions.map((session) => applyPendingSessionChanges(session, changes));
