/**
 * What every screen that shows an artifact shares, loaded with the first
 * screen rather than with the artifacts' own chunk (spec 14 §Artifacts):
 *
 * - the thread an artifact is shown in, which the thread's layout route
 *   provides: a frame sends to it, when it may, and opens the artifact in its
 *   work's side pane. Markdown outside a thread, such as a notification's,
 *   has none;
 * - which artifact each work's Artifacts surface shows;
 * - the line a block shows while its revision is read.
 */
import { createContext, useSyncExternalStore, type JSX } from "react";
import { ARTIFACTS_TAB, openSidePaneTab } from "@hercule/client-core";
import {
  changeSidePaneLayout,
  createStoredValue,
  MAX_KEPT_LAYOUTS,
} from "../side-pane/use-side-pane";

/** The thread an artifact is shown in: its session, and the work whose side pane it opens in. */
export interface ArtifactViewer {
  readonly sessionId: string;
  readonly workKey: string;
}

export const ArtifactViewerContext = createContext<ArtifactViewer | undefined>(undefined);

/**
 * The artifact each work's Artifacts surface shows, by work key, kept beside
 * the pane's layouts: in `sessionStorage` when the browser allows it, in
 * memory when it does not, so a refused write still shows the artifact the
 * user opened. At most `MAX_KEPT_LAYOUTS` works are kept, the one opened
 * longest ago dropped first.
 */
const shownArtifacts = createStoredValue<Readonly<Record<string, string>>>(
  () => sessionStorage,
  "hercule.side-pane.artifacts",
  (raw) => {
    try {
      const value: unknown = JSON.parse(raw ?? "{}");
      return typeof value === "object" && value !== null && !Array.isArray(value)
        ? Object.fromEntries(
            Object.entries(value).filter(
              (entry): entry is [string, string] => typeof entry[1] === "string",
            ),
          )
        : {};
    } catch {
      return {};
    }
  },
  (value) => JSON.stringify(value),
);

/** Opens the side pane of the work `workKey` on its Artifacts tab, showing `artifactId`. */
export const openArtifactInPane = (workKey: string, artifactId: string): void => {
  const kept = Object.entries(shownArtifacts.read())
    .filter(([key]) => key !== workKey)
    .slice(-(MAX_KEPT_LAYOUTS - 1));
  shownArtifacts.write({ ...Object.fromEntries(kept), [workKey]: artifactId });
  changeSidePaneLayout(workKey, (layout) => openSidePaneTab(layout, ARTIFACTS_TAB));
};

/** Returns the artifact the Artifacts surface of `workKey` was last asked to show, if any. */
export const useArtifactInPane = (workKey: string): string | undefined =>
  useSyncExternalStore(shownArtifacts.subscribe, () => shownArtifacts.read()[workKey]);

/** The line in an artifact's place while its revision is read: "Drawing" and its title. */
export function ArtifactDrawing({ title }: { readonly title: string }): JSX.Element {
  return (
    <p className="mt-3 text-row text-muted first:mt-0">
      Drawing {title === "" ? "the artifact" : title}…
    </p>
  );
}
