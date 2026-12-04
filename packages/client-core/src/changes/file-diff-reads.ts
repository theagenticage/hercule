/**
 * How a client reads the File Diffs of a checkout's Changed Files: at most a
 * few at a time, and again when the list says a file changed since its diff
 * was asked for (spec 17 §Change views; spec 14 builds the same). The desktop
 * app and the web app read through the same limit and the same check.
 */
import type { FileDiff } from "@hercule/contract";

/** The most file diffs read at once, so a long list does not queue up the runner. */
export const MAX_FILE_DIFF_READS = 4;

/**
 * Returns a function that runs the tasks it is given, at most `limit` at a
 * time, in the order they were given. Each call resolves or rejects as its
 * task does. A call whose `signal` aborts before its task starts leaves the
 * queue, or gives its turn on, and rejects with the signal's reason; its
 * task never starts. A task that has started stops itself on the same
 * signal. A turn that ends passes straight to the next call waiting, so no
 * other call can take it in between.
 */
export const createReadLimit = (limit: number) => {
  let running = 0;
  const waiting: (() => void)[] = [];
  /** Passes a turn that ends to the next call waiting, or frees it. */
  const release = (): void => {
    const next = waiting.shift();
    if (next === undefined) running -= 1;
    else next();
  };
  return async <Result>(task: () => Promise<Result>, signal: AbortSignal): Promise<Result> => {
    if (running < limit) {
      running += 1;
    } else {
      // The turn is counted in `running` already when `start` is called.
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
          reject(signal.reason as Error);
          return;
        }
        const start = (): void => {
          signal.removeEventListener("abort", leave);
          resolve();
        };
        const leave = (): void => {
          waiting.splice(waiting.indexOf(start), 1);
          reject(signal.reason as Error);
        };
        signal.addEventListener("abort", leave, { once: true });
        waiting.push(start);
      });
    }
    if (signal.aborted) {
      release();
      throw signal.reason as Error;
    }
    try {
      return await task();
    } finally {
      release();
    }
  };
};

/** A File Diff as the surface holds it: what the runner answered, and when it was asked. */
export type ReadFileDiff = FileDiff & {
  /** When the read was sent, in milliseconds since the epoch. */
  readonly requestedAt: number;
};

/**
 * Checks whether `diff` may be older than the list that lists its file as
 * `file`, read at `listReadAt` (milliseconds since the epoch): it was asked
 * for before that list arrived, and its revision differs from the list's,
 * or the file has no revision, which cannot tell whether it changed. A diff
 * asked for later is newer than the list, so it is kept whatever its
 * revision, and checking it cannot read the same file again and again.
 */
export const isFileDiffBehind = (
  diff: ReadFileDiff,
  file: Pick<FileDiff, "revision">,
  listReadAt: number,
): boolean => {
  if (diff.requestedAt >= listReadAt) return false;
  const revision = file.revision ?? null;
  return revision === null || (diff.revision ?? null) !== revision;
};
