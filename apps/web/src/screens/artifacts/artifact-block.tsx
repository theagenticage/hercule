/**
 * An Artifact Revision inside a message, in its own chunk, loaded the first
 * time a message shows one (spec 14 §Artifacts).
 */
import { useContext, useState, type JSX } from "react";
import { useQuery } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { readErrorMessage } from "@hercule/client-core";
import { artifactRevisionQuery } from "../../app/screen-queries";
import { ArtifactDrawing, ArtifactViewerContext, openArtifactInPane } from "./artifact-host";
import {
  ArtifactButton,
  ArtifactFrame,
  CanSendMark,
  FULL_SCREEN_ICON,
  FullScreenArtifact,
} from "./artifact-frame";

/**
 * Draws revision `revision` of the artifact `artifactId` as a block: a
 * header with its title, "can send to this thread" when its page may, and
 * the buttons that open it in the thread's side pane and full screen, over
 * its frame. While the revision is read it says "Drawing" and `title`, the
 * reference's own.
 */
export default function ArtifactBlock({
  artifactId,
  revision,
  title,
}: {
  readonly artifactId: string;
  readonly revision: number;
  readonly title: string;
}): JSX.Element {
  const { client } = useRouteContext({ from: "/_shell" });
  const viewer = useContext(ArtifactViewerContext);
  const [fullScreen, setFullScreen] = useState(false);
  const read = useQuery(artifactRevisionQuery(client, artifactId, revision));
  if (read.isError) {
    return (
      <p className="mt-3 text-row text-muted first:mt-0">
        Could not read the artifact {title}: {readErrorMessage(read.error)}
      </p>
    );
  }
  if (read.data === undefined) return <ArtifactDrawing title={title} />;
  const artifact = read.data;
  return (
    <figure className="mt-3 rounded-card border border-line-soft first:mt-0">
      <figcaption className="flex h-9 items-center gap-2 border-b border-line-soft pr-1.5 pl-3">
        <span className="min-w-0 truncate text-row font-emph text-ink">
          {artifact.revision.title}
        </span>
        <CanSendMark artifact={artifact} />
        <span className="ml-auto flex shrink-0 items-center gap-0.5">
          {viewer === undefined ? null : (
            <ArtifactButton
              label="Open in the side pane"
              onClick={() => {
                openArtifactInPane(viewer.workKey, artifactId);
              }}
            >
              <rect x="1.5" y="2" width="9" height="8" rx="1.5" />
              <path d="M7 2v8" />
            </ArtifactButton>
          )}
          <ArtifactButton
            label="Full screen"
            onClick={() => {
              setFullScreen(true);
            }}
          >
            {FULL_SCREEN_ICON}
          </ArtifactButton>
        </span>
      </figcaption>
      <div className="px-3 py-2.5">
        <ArtifactFrame artifact={artifact} place="inline" />
      </div>
      {fullScreen ? (
        <FullScreenArtifact
          artifact={artifact}
          onClose={() => {
            setFullScreen(false);
          }}
        />
      ) : null}
    </figure>
  );
}
