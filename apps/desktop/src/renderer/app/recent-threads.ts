/**
 * When the user last opened each thread, in `localStorage`, one list per
 * controller URL because a session id means nothing to another controller.
 * The command palette lists the threads opened last first.
 *
 * The list holds at most `MAX_THREAD_OPENS` threads, newest first. It is
 * written when a thread opens, never while one is drawn.
 */

/** How many threads the list keeps. The palette shows a handful; the rest is slack for threads that are gone. */
const MAX_THREAD_OPENS = 50;

/** Returns the `localStorage` key that holds the thread opens for `controllerUrl`. */
const buildStorageKey = (controllerUrl: string): string => `recent-threads:${controllerUrl}`;

/**
 * Returns when each thread was last opened for `controllerUrl`, as epoch
 * milliseconds by session id, newest first. Returns an empty map when none
 * is stored or the stored text cannot be read, and skips an entry that is
 * not a session id with a time, because the text is ordinary data that
 * another build or the user may have changed.
 */
export const readThreadOpens = (controllerUrl: string): ReadonlyMap<string, number> => {
  const opens = new Map<string, number>();
  let stored: unknown;
  try {
    stored = JSON.parse(localStorage.getItem(buildStorageKey(controllerUrl)) ?? "[]");
  } catch {
    return opens;
  }
  if (!Array.isArray(stored)) return opens;
  for (const entry of stored as unknown[]) {
    if (!Array.isArray(entry)) continue;
    const [sessionId, at] = entry as unknown[];
    if (typeof sessionId === "string" && typeof at === "number" && Number.isFinite(at)) {
      opens.set(sessionId, at);
    }
  }
  return opens;
};

/**
 * Stores that the user opened the thread `sessionId` at `at`, epoch
 * milliseconds, for `controllerUrl`. The thread moves to the front of the
 * list, and the oldest thread drops off when the list is over its cap.
 */
export const recordThreadOpen = (controllerUrl: string, sessionId: string, at: number): void => {
  const others = [...readThreadOpens(controllerUrl)].filter(([id]) => id !== sessionId);
  const next = [[sessionId, at], ...others].slice(0, MAX_THREAD_OPENS);
  localStorage.setItem(buildStorageKey(controllerUrl), JSON.stringify(next));
};
