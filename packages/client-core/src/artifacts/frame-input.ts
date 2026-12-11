import type { ArtifactRevisionSummary, ArtifactSummary, Id } from "@hercule/contract";

/**
 * Checks whether a frame showing `revision` of `artifact` may send input,
 * which is the `input` of its `render` message. It may when the revision
 * takes input and the frame is shown in the artifact's own thread, the one of
 * `viewingSessionId`. The same artifact shown in another thread never sends:
 * a send from there would reach a thread the user is not looking at.
 */
export const canFrameSend = (
  artifact: Pick<ArtifactSummary, "sessionId">,
  revision: Pick<ArtifactRevisionSummary, "takesInput">,
  viewingSessionId: Id | undefined,
): boolean => revision.takesInput && artifact.sessionId === viewingSessionId;
