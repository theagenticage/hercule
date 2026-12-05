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

/**
 * The fields a pending change overrides. A field set to `undefined` is
 * absent in the patched session: how an unsnooze shows before the controller
 * has answered.
 */
export type SessionPatch = { readonly [Field in keyof Session]?: Session[Field] | undefined };

/** One pending change of a session: the fields it overrides, and who owns it. */
export interface PendingSessionChange {
  readonly sessionId: string;
  readonly token: symbol;
  readonly patch: SessionPatch;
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
   * Adds `patch` to each of `sessionIds` and returns the one token that
   * removes them all, so a call that changes several sessions ends together.
   * A pending change of the same session over the same fields is replaced, so
   * two changes of different fields (unread, snooze) never remove each other.
   */
  readonly add: (sessionIds: string | readonly string[], patch: SessionPatch) => symbol;
  /** Removes the change `token` owns. Does nothing when it was replaced or is gone. */
  readonly remove: (token: symbol) => void;
}

const buildFieldsKey = (patch: SessionPatch): string => Object.keys(patch).sort().join(",");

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
    add: (sessionIds, patch) => {
      const ids = typeof sessionIds === "string" ? [sessionIds] : sessionIds;
      const token = Symbol(ids.join(","));
      const fields = buildFieldsKey(patch);
      set([
        ...changes.filter(
          (each) => !ids.includes(each.sessionId) || buildFieldsKey(each.patch) !== fields,
        ),
        ...ids.map((sessionId) => ({ sessionId, token, patch })),
      ]);
      return token;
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

/** Returns `session` with `patch` laid over it: a field the patch sets to `undefined` is left off. */
const patchSession = (session: Session, patch: SessionPatch): Session => {
  const next: Record<string, unknown> = { ...session };
  for (const [field, value] of Object.entries(patch)) {
    if (value === undefined) delete next[field];
    else next[field] = value;
  }
  return next as unknown as Session;
};

/** Returns `session` with each pending patch of it applied, or `session` itself when none is. */
export const applyPendingSessionChanges = (
  session: Session,
  changes: readonly PendingSessionChange[],
): Session =>
  changes.reduce(
    (patched, change) =>
      change.sessionId === session.id ? patchSession(patched, change.patch) : patched,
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
