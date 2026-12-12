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
 */
export const readPaletteCorpus = async (client: HerculeClient): Promise<PaletteCorpus> => {
  const [threads, projects] = await Promise.all([
    readEveryPage((page) =>
      client.session.query({ query: { kind: "thread", archived: false, ...page } }),
    ),
    readEveryPage((page) => client.project.query({ query: page })),
  ]);
  return { threads, projects };
};
