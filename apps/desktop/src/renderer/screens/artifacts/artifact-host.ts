/**
 * What a thread tells the artifacts drawn inside it (spec 17 §Artifacts):
 * which thread they are shown in, which decides whether a page may send input
 * and where "Ask agent to fix" sends, and how to show one in the side pane.
 * The thread's split provides it. An artifact drawn anywhere else, such as in
 * the Office's drawer, has no host: it sends nothing and has no side pane.
 */
import { createContext } from "react";

export interface ArtifactHost {
  /** The thread the artifact is shown in. */
  readonly sessionId: string;
  /** Opens the side pane on the Artifacts tab, showing the artifact `artifactId`. */
  readonly openInPane: (artifactId: string) => void;
}

export const ArtifactHostContext = createContext<ArtifactHost | undefined>(undefined);
