import type { ArtifactSummary, Id } from "@hercule/contract";

/** What a thread's Artifacts surface offers, and which artifact it shows. */
export interface ThreadArtifacts {
  /** The artifacts the thread put, newest first; undefined while they are read. */
  readonly own: readonly ArtifactSummary[] | undefined;
  /** The artifacts the workspace's other threads put, newest first; undefined while read, or with no workspace. */
  readonly others: readonly ArtifactSummary[] | undefined;
  /** The artifact shown: the one last opened, else the thread's newest, else the workspace's newest. */
  readonly shownId: Id | undefined;
}

/**
 * Sorts the artifacts of the thread `sessionId` from those of the other
 * threads in its workspace, and picks the one its surface shows. `own` is
 * the thread's listing and `workspace` the workspace's, which holds the
 * thread's too; `openedId` is the artifact last opened in the surface.
 */
export const selectThreadArtifacts = ({
  sessionId,
  own,
  workspace,
  openedId,
}: {
  readonly sessionId: Id;
  readonly own: readonly ArtifactSummary[] | undefined;
  readonly workspace: readonly ArtifactSummary[] | undefined;
  readonly openedId: Id | undefined;
}): ThreadArtifacts => {
  const others = workspace?.filter((artifact) => artifact.sessionId !== sessionId);
  return { own, others, shownId: openedId ?? own?.[0]?.id ?? others?.[0]?.id };
};
