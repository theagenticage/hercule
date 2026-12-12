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
import type { QueryClient } from "@tanstack/query-core";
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

/**
 * Writes `activity` into every session list and conversation session the
 * cache holds. A held last activity only moves forward, because a read can
 * be newer than a push that arrives after it. A query already marked out of
 * date is left alone: writing into it would clear the mark, and its next use
 * reads it anyway.
 */
export const writeSessionActivity = (queryClient: QueryClient, activity: Activity): void => {
  for (const queryKey of [queryKeys.sessions(), queryKeys.conversationSession()]) {
    for (const query of queryClient.getQueryCache().findAll({ queryKey })) {
      if (query.state.isInvalidated) continue;
      const moved = moveData(query.state.data, activity);
      if (moved !== undefined) queryClient.setQueryData(query.queryKey, moved);
    }
  }
};
