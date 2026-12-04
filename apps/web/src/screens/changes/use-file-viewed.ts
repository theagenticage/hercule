/**
 * Whether each Changed File of one list is marked Viewed, and the marking (spec
 * 14 §Change views on the thread surface, Viewed). The marks of files with a
 * revision are kept on this machine (use-viewed-files.ts); a file with none is
 * viewed only until the list is read again.
 */
import { useEffect, useState } from "react";
import { keyViewedFile } from "@hercule/client-core/changes";
import type { ChangedFile, Workspace } from "@hercule/contract";
import { markViewed, pruneViewed, useViewedFiles } from "./use-viewed-files";

/** The Viewed marks of files with no revision, which last only until the list is read again. */
interface UnkeptViewed {
  /** When the list they were marked in was read, as `dataUpdatedAt`. */
  readonly readAt: number;
  readonly paths: ReadonlySet<string>;
}

/** The Viewed marks of one list. */
export interface FileViewed {
  /** Checks whether the file at `path` is marked Viewed at `revision`. */
  readonly isViewedAt: (path: string, revision: ChangedFile["revision"]) => boolean;
  /** Marks the file at `path` Viewed at `revision`, or takes the mark off. */
  readonly setViewed: (path: string, revision: ChangedFile["revision"], viewed: boolean) => void;
}

/**
 * Returns the Viewed marks of the list of the checkout `checkoutId` under
 * the scope keyed `scopeKey`, read at `listReadAt`. With no `scopeKey`, while
 * no list is read, no file is viewed and nothing can be marked. The marks of
 * every workspace not in `workspaces` are dropped.
 */
export function useFileViewed({
  workspaceId,
  checkoutId,
  scopeKey,
  listReadAt,
  workspaces,
}: {
  readonly workspaceId: string;
  readonly checkoutId: string;
  readonly scopeKey: string | undefined;
  readonly listReadAt: number;
  readonly workspaces: readonly Workspace[];
}): FileViewed {
  useEffect(() => {
    pruneViewed(new Set(workspaces.map((each) => each.id)));
  }, [workspaces]);

  const viewedMarks = useViewedFiles();
  const [unkeptViewed, setUnkeptViewed] = useState<UnkeptViewed>({ readAt: 0, paths: new Set() });

  return {
    isViewedAt: (path, revision) => {
      if (scopeKey === undefined) return false;
      const key = keyViewedFile({ workspaceId, checkoutId, scopeKey, path }, revision);
      return key === undefined
        ? unkeptViewed.readAt === listReadAt && unkeptViewed.paths.has(path)
        : viewedMarks.has(key);
    },
    setViewed: (path, revision, viewed) => {
      if (scopeKey === undefined) return;
      const key = keyViewedFile({ workspaceId, checkoutId, scopeKey, path }, revision);
      if (key === undefined) {
        const paths = new Set(unkeptViewed.readAt === listReadAt ? unkeptViewed.paths : []);
        if (viewed) paths.add(path);
        else paths.delete(path);
        setUnkeptViewed({ readAt: listReadAt, paths });
      } else {
        markViewed(key, viewed);
      }
    },
  };
}
