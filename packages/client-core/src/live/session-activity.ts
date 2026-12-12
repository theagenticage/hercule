/**
 * Keeps the last activity of the sessions a client holds current from a
 * counts-only `session` push, without reading them again.
 *
 * A working agent moves its session's last activity with every event, and the
 * controller announces it about once a second, on a push that says only the
 * session's counts changed (`Invalidate.countsOnly`). Reading every session
 * list again for it would fetch the same rows, so the push carries each named
 * session's new last activity, and this module writes it into the copies the
 * cache holds: the session lists and a conversation's current session. An
 * assistant's "Last active" and the web app's recency follow from it.
 */
import type { Query, QueryClient } from "@tanstack/query-core";
import type { Session } from "@hercule/contract";
import { queryKeys } from "./keys";

/** Each session's new last activity, by session id, as a counts-only push carries it. */
type Activity = Readonly<Record<string, string>>;

/** Returns `session` with its last activity from `activity`, or itself when that would not move it forward. */
const moveSession = (session: Session, activity: Activity): Session => {
  const at = activity[session.id];
  return at === undefined || Date.parse(at) <= Date.parse(session.lastActivityAt)
    ? session
    : { ...session, lastActivityAt: at };
};

/** Returns `sessions` with each moved, or undefined when none moved. */
const moveSessions = (
  sessions: readonly Session[],
  activity: Activity,
): readonly Session[] | undefined => {
  const moved = sessions.map((session) => moveSession(session, activity));
  return moved.some((session, index) => session !== sessions[index]) ? moved : undefined;
};

/**
 * Returns `data` with the sessions it holds moved, or undefined when nothing
 * moved. A cached read under the session prefixes is one of three shapes: a
 * list of sessions (the desktop's reads that follow every page), a page of
 * them (the web app's), or one session or none (a conversation's current
 * session).
 */
const moveData = (data: unknown, activity: Activity): unknown => {
  if (data === null || typeof data !== "object") return undefined;
  if (Array.isArray(data)) return moveSessions(data as readonly Session[], activity);
  if ("items" in data && Array.isArray(data.items)) {
    const items = moveSessions(data.items as readonly Session[], activity);
    return items === undefined ? undefined : { ...data, items };
  }
  if ("lastActivityAt" in data && "id" in data) {
    const session = data as Session;
    const moved = moveSession(session, activity);
    return moved === session ? undefined : moved;
  }
  return undefined;
};

/** Returns `held` with each session of `next` at the later of its two last activities. */
const mergeActivity = (held: Activity, next: Activity): Activity => {
  const merged: Record<string, string> = { ...held };
  for (const [id, at] of Object.entries(next)) {
    const before = merged[id];
    if (before === undefined || Date.parse(at) > Date.parse(before)) merged[id] = at;
  }
  return merged;
};

/**
 * Writes `activity` into what `query` holds. A query marked out of date is
 * left alone: writing into it would clear the mark, and its next use reads it
 * anyway.
 */
const writeInto = (queryClient: QueryClient, query: Query, activity: Activity): void => {
  if (query.state.isInvalidated) return;
  const moved = moveData(query.state.data, activity);
  if (moved !== undefined) queryClient.setQueryData(query.queryKey, moved);
};

/**
 * The activity each query is to have written once more when the read it is
 * running answers, with that read. Holding one entry per read keeps many
 * pushes during a long read, such as one paused while offline, to one
 * callback.
 */
const writesAfterRead = new WeakMap<
  Query,
  { readonly read: Promise<unknown>; activity: Activity }
>();

/**
 * Writes `activity` into `query` once more when the read it is running
 * answers. That read may have run on the controller before the change the
 * push reports, and its answer replaces whatever was written meanwhile. The
 * write is skipped when the read fails or is cancelled: a read that replaces
 * it starts after the push. It is also skipped when the query has left the
 * cache, as on sign-out, or was replaced under its key, because writing by
 * key would create it again.
 */
const writeAfterRead = (queryClient: QueryClient, query: Query, activity: Activity): void => {
  const read = query.promise;
  if (query.state.fetchStatus === "idle" || read === undefined) return;
  const held = writesAfterRead.get(query);
  if (held?.read === read) {
    held.activity = mergeActivity(held.activity, activity);
    return;
  }
  const entry = { read, activity };
  writesAfterRead.set(query, entry);
  const settle = (answered: boolean): void => {
    if (writesAfterRead.get(query) === entry) writesAfterRead.delete(query);
    if (answered && queryClient.getQueryCache().get(query.queryHash) === query) {
      writeInto(queryClient, query, entry.activity);
    }
  };
  read.then(
    () => settle(true),
    () => settle(false),
  );
};

/**
 * Writes `activity` into every session list and conversation session the
 * cache holds, and again into each of them that is being read once its read
 * answers. A held last activity only moves forward, because a read can be
 * newer than a push that arrives after it.
 */
export const writeSessionActivity = (queryClient: QueryClient, activity: Activity): void => {
  for (const queryKey of [queryKeys.sessions(), queryKeys.conversationSession()]) {
    for (const query of queryClient.getQueryCache().findAll({ queryKey })) {
      writeInto(queryClient, query, activity);
      writeAfterRead(queryClient, query, activity);
    }
  }
};
