import type { Project, Session } from "@hercule/contract";
import type { HerculeClient } from "../client";
import { readEveryPage } from "../read-every-page";

/** What the command palette finds Threads and projects in. */
export interface PaletteCorpus {
  /** Every Thread that is not archived, whatever its age. */
  readonly threads: readonly Session[];
  readonly projects: readonly Project[];
}

/**
 * Reads every Thread that is not archived and every project, each page by
 * page and the two side by side. The controller filters the Threads, so the
 * runs, agents and assistants a busy fleet holds cost no page here. Fails
 * when any page's read fails.
 *
 * Neither list asks for another page once `signal` aborts or the other list
 * has failed: the page in flight is aborted, and its answer, even one naming
 * a next page, is dropped.
 */
export const readPaletteCorpus = async (
  client: HerculeClient,
  signal: AbortSignal,
): Promise<PaletteCorpus> => {
  const failed = new AbortController();
  const options = { signal: AbortSignal.any([signal, failed.signal]) };
  try {
    const [threads, projects] = await Promise.all([
      readEveryPage((page) => {
        options.signal.throwIfAborted();
        return client.session.query(
          { query: { kind: "thread", archived: false, ...page } },
          options,
        );
      }),
      readEveryPage((page) => {
        options.signal.throwIfAborted();
        return client.project.query({ query: page }, options);
      }),
    ]);
    return { threads, projects };
  } catch (error) {
    failed.abort(error);
    throw error;
  }
};
