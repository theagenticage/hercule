/**
 * An artifact inside a message, where its reference `![title](artifact:<id>@<revision>)`
 * stands (spec 17 §Artifacts). The markdown loads this module on demand, so
 * a thread with no artifact never loads it.
 */
import { useContext, type JSX } from "react";
import { useQuery } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { readErrorMessage } from "@hercule/client-core";
import { artifactRevisionQuery } from "../../app/queries";
import { AlertIcon } from "../../icons/alert";
import { SidebarIcon } from "../../icons/sidebar";
import { ArtifactHostContext } from "./artifact-host";
import { ArtifactView } from "./artifact-view";
import "./artifacts.css";

/**
 * Renders `revision` of the artifact `artifactId`, whose reference names it
 * `title`. While it is read, it shows "Drawing" and that title, as the
 * markdown does while this module loads.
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
  const { client } = useRouteContext({ from: "/_connected" }).controller;
  const host = useContext(ArtifactHostContext);
  const read = useQuery(artifactRevisionQuery(client, artifactId, revision));
  if (read.isPending) return <div className="artifact-note">Drawing {title}…</div>;
  if (read.isError)
    return (
      <div className="artifact-note artifact-note--failed" role="alert">
        <AlertIcon size={14} />
        Could not show {title}: {readErrorMessage(read.error)}
      </div>
    );
  return (
    <ArtifactView
      artifact={read.data}
      place="inline"
      title={<span className="artifact-title">{read.data.revision.title}</span>}
      actions={
        host === undefined ? null : (
          <button
            type="button"
            className="icon-btn icon-btn--sm"
            aria-label="Open in the side pane"
            title="Open in the side pane"
            onClick={() => {
              host.openInPane(artifactId);
            }}
          >
            <SidebarIcon size={14} />
          </button>
        )
      }
    />
  );
}
