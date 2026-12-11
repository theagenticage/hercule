/**
 * The side pane's Artifacts surface (spec 17 §Artifacts): one artifact at its
 * newest revision, with a revision picker, full screen and Download HTML.
 * Its title opens the browser, which finds any artifact of this thread and of
 * the other threads of its workspace by title. The side pane loads this
 * module the first time the tab opens.
 */
import { useId, useState, type JSX } from "react";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { readErrorMessage } from "@hercule/client-core";
import { selectThreadArtifacts } from "@hercule/client-core/artifacts";
import type { ArtifactSummary } from "@hercule/contract";
import {
  artifactNewestQuery,
  artifactRevisionQuery,
  artifactsQuery,
  sessionQuery,
  threadsQuery,
} from "../../app/queries";
import { AlertIcon } from "../../icons/alert";
import { ChevronDownIcon } from "../../icons/chevron-down";
import { DownloadIcon } from "../../icons/download";
import { AgeLabel } from "../age-label";
import { ArtifactView } from "./artifact-view";
import "./artifacts.css";

/** What a scope with no artifact, or no read yet, lists. */
const NONE: readonly ArtifactSummary[] = [];

/**
 * Renders the Artifacts surface of the thread `sessionId`, showing the
 * artifact `artifactId`, or without it the one `selectThreadArtifacts` picks:
 * this thread's newest, else the workspace's. `onShow` shows another one.
 */
export function ArtifactsSurface({
  sessionId,
  artifactId,
  onShow,
}: {
  readonly sessionId: string;
  readonly artifactId: string | undefined;
  readonly onShow: (artifactId: string) => void;
}): JSX.Element {
  const { client } = useRouteContext({ from: "/_connected" }).controller;
  const { workspaceId } = useSuspenseQuery(sessionQuery(client, sessionId)).data;
  const ownRead = useQuery(artifactsQuery(client, "session", sessionId));
  const workspaceRead = useQuery({
    ...artifactsQuery(client, "workspace", workspaceId ?? ""),
    enabled: workspaceId !== null,
  });
  const { own, others, shownId } = selectThreadArtifacts({
    sessionId,
    own: ownRead.data,
    workspace: workspaceRead.data,
    openedId: artifactId,
  });
  const failure = ownRead.error ?? workspaceRead.error;
  const [browsing, setBrowsing] = useState(false);
  return (
    <div className="artifacts-surface">
      {browsing || shownId === undefined ? (
        <ArtifactBrowser
          sessionId={sessionId}
          own={own ?? NONE}
          others={others ?? NONE}
          failure={failure === null ? undefined : readErrorMessage(failure)}
          onPick={(id) => {
            setBrowsing(false);
            onShow(id);
          }}
        />
      ) : (
        <ShownArtifact
          key={shownId}
          artifactId={shownId}
          onBrowse={() => {
            setBrowsing(true);
          }}
        />
      )}
    </div>
  );
}

/**
 * Renders the artifact `artifactId` at the revision its picker chooses, the
 * newest until it chooses an older one. The picker lists the newest read's revisions,
 * which a push keeps current. Its title opens the browser (`onBrowse`).
 */
function ShownArtifact({
  artifactId,
  onBrowse,
}: {
  readonly artifactId: string;
  readonly onBrowse: () => void;
}): JSX.Element | null {
  const { client } = useRouteContext({ from: "/_connected" }).controller;
  const [revision, setRevision] = useState<number>();
  const newestRead = useQuery(artifactNewestQuery(client, artifactId));
  const pickedRead = useQuery({
    ...artifactRevisionQuery(client, artifactId, revision ?? 0),
    enabled: revision !== undefined,
  });
  const failure = newestRead.error ?? pickedRead.error;
  if (failure !== null)
    return (
      <div className="artifact-note artifact-note--failed" role="alert">
        <AlertIcon size={14} />
        Could not show the artifact: {readErrorMessage(failure)}
      </div>
    );
  const newest = newestRead.data;
  const artifact = revision === undefined ? newest : pickedRead.data;
  if (newest === undefined || artifact === undefined) return null;
  const { title, html } = artifact.revision;
  return (
    <ArtifactView
      artifact={artifact}
      place="pane"
      title={
        <button
          type="button"
          className="artifact-browse"
          aria-haspopup="true"
          title="Find another artifact"
          onClick={onBrowse}
        >
          <span className="artifact-title">{title}</span>
          <ChevronDownIcon size={12} />
        </button>
      }
      actions={
        <>
          <select
            className="artifact-revision"
            aria-label="Revision"
            value={artifact.revision.revision}
            onChange={(event) => {
              // The newest is the newest read's, which follows the revisions still to come.
              const picked = Number(event.target.value);
              setRevision(picked === newest.revision.revision ? undefined : picked);
            }}
          >
            {newest.revisions.map((each) => (
              <option key={each.revision} value={each.revision}>
                {`Revision ${String(each.revision)}${each.note === undefined ? "" : ` · ${each.note}`}`}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="icon-btn icon-btn--sm"
            aria-label="Download HTML"
            title="Download HTML"
            onClick={() => {
              // The stored source as the agent put it: no theme, no data, no runtime.
              const link = document.createElement("a");
              link.href = URL.createObjectURL(new Blob([html], { type: "text/html" }));
              link.download = `${title}.html`;
              link.click();
              setTimeout(() => {
                URL.revokeObjectURL(link.href);
              });
            }}
          >
            <DownloadIcon size={14} />
          </button>
        </>
      }
    />
  );
}

/**
 * Renders the browser: a find field, then this thread's artifacts (`own`),
 * then those of the workspace's other threads (`others`), each newest first,
 * kept to those whose title holds what the field holds. `failure` is why a
 * listing could not be read, shown in place of the empty state.
 */
function ArtifactBrowser({
  sessionId,
  own,
  others,
  failure,
  onPick,
}: {
  readonly sessionId: string;
  readonly own: readonly ArtifactSummary[];
  readonly others: readonly ArtifactSummary[];
  readonly failure: string | undefined;
  readonly onPick: (artifactId: string) => void;
}): JSX.Element {
  const { client } = useRouteContext({ from: "/_connected" }).controller;
  const threads = useQuery(threadsQuery(client)).data;
  const [find, setFind] = useState("");
  const found = (artifacts: readonly ArtifactSummary[]): readonly ArtifactSummary[] =>
    artifacts.filter((artifact) =>
      artifact.newest.title.toLocaleLowerCase().includes(find.trim().toLocaleLowerCase()),
    );
  const nameThread = (id: string): string =>
    id === sessionId
      ? "This thread"
      : (threads?.find((thread) => thread.id === id)?.title ?? "Another thread");
  const alert =
    failure === undefined ? null : (
      <div className="artifact-note artifact-note--failed" role="alert">
        <AlertIcon size={14} />
        Could not read the artifacts: {failure}
      </div>
    );
  if (own.length === 0 && others.length === 0)
    return alert === null ? (
      <div className="artifacts-empty">
        <p className="artifacts-empty-title">No artifacts yet</p>
        <p>When an agent of this workspace shows a page in its reply, it is listed here.</p>
      </div>
    ) : (
      alert
    );
  const ownFound = found(own);
  const othersFound = found(others);
  return (
    <div className="artifacts-browser">
      <input
        className="field"
        type="search"
        aria-label="Find an artifact"
        placeholder="Find by title"
        autoFocus
        value={find}
        onChange={(event) => {
          setFind(event.target.value);
        }}
      />
      {alert}
      {ownFound.length === 0 && othersFound.length === 0 ? (
        <p className="artifacts-empty">No artifact has that in its title.</p>
      ) : null}
      <ArtifactSection
        name="This thread"
        artifacts={ownFound}
        nameThread={nameThread}
        onPick={onPick}
      />
      <ArtifactSection
        name="Other threads in this workspace"
        artifacts={othersFound}
        nameThread={nameThread}
        onPick={onPick}
      />
    </div>
  );
}

/** Renders one section of the browser: its name, then a row per artifact, or nothing with none. */
function ArtifactSection({
  name,
  artifacts,
  nameThread,
  onPick,
}: {
  readonly name: string;
  readonly artifacts: readonly ArtifactSummary[];
  readonly nameThread: (sessionId: string) => string;
  readonly onPick: (artifactId: string) => void;
}): JSX.Element | null {
  const headingId = useId();
  if (artifacts.length === 0) return null;
  return (
    <section aria-labelledby={headingId}>
      <h4 id={headingId} className="artifacts-section">
        {name}
      </h4>
      <ul className="artifacts-list">
        {artifacts.map((artifact) => (
          <li key={artifact.id}>
            <ArtifactRow
              artifact={artifact}
              thread={nameThread(artifact.sessionId)}
              onPick={onPick}
            />
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Renders a row of the browser: the title, then its thread, its revision and its age. */
function ArtifactRow({
  artifact,
  thread,
  onPick,
}: {
  readonly artifact: ArtifactSummary;
  readonly thread: string;
  readonly onPick: (artifactId: string) => void;
}): JSX.Element {
  const ageId = useId();
  return (
    <button
      type="button"
      className="artifacts-row"
      aria-describedby={ageId}
      onClick={() => {
        onPick(artifact.id);
      }}
    >
      <span className="artifacts-row-title">{artifact.newest.title}</span>
      <span className="artifacts-row-meta">
        <span className="artifacts-row-thread">{thread}</span>
        {` · Revision ${String(artifact.newest.revision)} · `}
        <AgeLabel at={artifact.newest.at} onScreen descriptionId={ageId} as="span" />
      </span>
    </button>
  );
}
