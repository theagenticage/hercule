/**
 * The Artifacts surface of the side pane (spec 14 §Artifacts): one artifact
 * of the thread's workspace at a time, its newest revision unless the
 * revision picker names another, with full screen and Download HTML. Its
 * title opens the browser of every artifact in the workspace, this thread's
 * first.
 */
import { useId, useState, type JSX, type ReactNode } from "react";
import { keepPreviousData, useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { formatAge, readErrorMessage } from "@hercule/client-core";
import { selectThreadArtifacts } from "@hercule/client-core/artifacts";
import type { ArtifactSummary, ArtifactWithRevision, Session } from "@hercule/contract";
import { Input, LaneLabel, Select, useMinuteClock } from "@hercule/ui";
import {
  artifactNewestQuery,
  artifactRevisionQuery,
  artifactsQuery,
  sessionQuery,
  sessionsQuery,
} from "../../app/screen-queries";
import { openArtifactInPane, useArtifactInPane } from "./artifact-host";
import {
  ArtifactButton,
  ArtifactFrame,
  CanSendMark,
  FULL_SCREEN_ICON,
  FullScreenArtifact,
} from "./artifact-frame";

/** Keeps the title of each session of a page of them, by id. */
const pickTitles = (page: { readonly items: readonly Session[] }): ReadonlyMap<string, string> =>
  new Map(page.items.map((session) => [session.id, session.title]));

/**
 * Reads the artifacts of the thread `sessionId` and of its workspace, sorted
 * by `selectThreadArtifacts`, with the error of each listing.
 */
const useThreadArtifacts = (sessionId: string, openedId: string | undefined) => {
  const { client } = useRouteContext({ from: "/_shell" });
  const workspaceId = useSuspenseQuery({
    ...sessionQuery(client, sessionId),
    select: (session) => session.workspaceId,
  }).data;
  const own = useQuery(artifactsQuery(client, "session", sessionId));
  const workspace = useQuery({
    ...artifactsQuery(client, "workspace", workspaceId ?? ""),
    enabled: workspaceId !== null,
  });
  return {
    ...selectThreadArtifacts({ sessionId, own: own.data, workspace: workspace.data, openedId }),
    ownError: own.error,
    othersError: workspace.error,
    pending: own.isPending || (workspaceId !== null && workspace.isPending),
  };
};

/**
 * Renders the Artifacts surface of the thread `sessionId`, in the side pane
 * of the work `workKey`. It shows the artifact last opened in the pane, else
 * the thread's newest, else the workspace's newest.
 */
export default function ArtifactsSurface({
  sessionId,
  workKey,
}: {
  readonly sessionId: string;
  readonly workKey: string;
}): JSX.Element {
  const { shownId, ownError, othersError, pending } = useThreadArtifacts(
    sessionId,
    useArtifactInPane(workKey),
  );
  // With nothing to show, the browser that would show the workspace's error is out of reach.
  const listError = ownError ?? (shownId === undefined ? othersError : null);
  if (listError !== null) {
    return <Notice>Could not list the artifacts: {readErrorMessage(listError)}</Notice>;
  }
  if (shownId === undefined) {
    return pending ? (
      <Notice>Reading the artifacts…</Notice>
    ) : (
      <Notice>No artifacts yet. An agent's artifacts show here once it puts one.</Notice>
    );
  }
  return (
    <ShownArtifact key={shownId} artifactId={shownId} sessionId={sessionId} workKey={workKey} />
  );
}

/** Renders a quiet line in the middle of the surface. */
function Notice({ children }: { readonly children: ReactNode }): JSX.Element {
  return (
    <p className="mx-auto mt-[18vh] max-w-[320px] px-4 text-center text-row text-muted">
      {children}
    </p>
  );
}

/**
 * Renders the artifact `artifactId` in the surface of the thread `sessionId`:
 * a toolbar with its title, which opens the browser, the revision picker,
 * "can send to this thread" when its page may, Download HTML and full
 * screen, over its frame or the browser.
 */
function ShownArtifact({
  artifactId,
  sessionId,
  workKey,
}: {
  readonly artifactId: string;
  readonly sessionId: string;
  readonly workKey: string;
}): JSX.Element {
  const { client } = useRouteContext({ from: "/_shell" });
  const [browsing, setBrowsing] = useState(false);
  // Undefined while the user has not picked one: the newest, which follows a new revision.
  const [picked, setPicked] = useState<number | undefined>();
  const [fullScreen, setFullScreen] = useState(false);
  // The newest read lists the revisions, and is read again when one is put.
  const newest = useQuery(artifactNewestQuery(client, artifactId));
  const read = useQuery({
    ...(picked === undefined
      ? artifactNewestQuery(client, artifactId)
      : artifactRevisionQuery(client, artifactId, picked)),
    placeholderData: keepPreviousData,
  });
  if (read.isError) {
    return <Notice>Could not read the artifact: {readErrorMessage(read.error)}</Notice>;
  }
  if (read.data === undefined) return <Notice>Reading the artifact…</Notice>;
  const artifact = read.data;
  const { revision } = artifact;
  return (
    <>
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-line-soft px-4">
        <button
          type="button"
          aria-expanded={browsing}
          title="Browse the artifacts"
          onClick={() => {
            setBrowsing((open) => !open);
          }}
          className="flex min-w-0 cursor-pointer items-center gap-1.5 rounded-control text-row font-emph text-ink hover:text-muted focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-live"
        >
          <span className="min-w-0 truncate">{revision.title}</span>
          <span aria-hidden="true" className="text-faint">
            ▾
          </span>
        </button>
        <div className="w-32 shrink-0">
          <Select
            aria-label="Revision"
            value={revision.revision}
            onChange={(event) => {
              setPicked(Number(event.target.value));
            }}
            className="py-0.5 text-meta"
          >
            {(newest.data ?? artifact).revisions.map((each) => (
              <option key={each.revision} value={each.revision}>
                Revision {each.revision}
              </option>
            ))}
          </Select>
        </div>
        <CanSendMark artifact={artifact} />
        <span className="ml-auto flex shrink-0 items-center gap-0.5">
          <ArtifactButton
            label="Download HTML"
            onClick={() => {
              downloadHtml(artifact);
            }}
          >
            <path d="M6 1.5v6.5M3.5 5.5 6 8l2.5-2.5M2 10.5h8" />
          </ArtifactButton>
          <ArtifactButton
            label="Full screen"
            onClick={() => {
              setFullScreen(true);
            }}
          >
            {FULL_SCREEN_ICON}
          </ArtifactButton>
        </span>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {browsing ? (
          <ArtifactBrowser
            sessionId={sessionId}
            onPick={(picked) => {
              openArtifactInPane(workKey, picked);
              setBrowsing(false);
            }}
          />
        ) : (
          <ArtifactFrame artifact={artifact} place="pane" />
        )}
      </div>
      {fullScreen ? (
        <FullScreenArtifact
          artifact={artifact}
          onClose={() => {
            setFullScreen(false);
          }}
        />
      ) : null}
    </>
  );
}

/** Saves the revision's HTML as it was put, as `<title>.html`: no theme, no data, no runtime. */
const downloadHtml = ({ revision }: ArtifactWithRevision): void => {
  const url = URL.createObjectURL(new Blob([revision.html], { type: "text/html" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `${revision.title}.html`;
  link.click();
  URL.revokeObjectURL(url);
};

/**
 * Renders the browser of the thread `sessionId`: a find field, then the
 * thread's artifacts, then the other threads' in its workspace (none for a
 * thread with no workspace), each a row of its title, thread, newest
 * revision and age, found by title. A click on a row calls `onPick`.
 */
function ArtifactBrowser({
  sessionId,
  onPick,
}: {
  readonly sessionId: string;
  readonly onPick: (artifactId: string) => void;
}): JSX.Element {
  const { client } = useRouteContext({ from: "/_shell" });
  const { own, others, ownError, othersError } = useThreadArtifacts(sessionId, undefined);
  const titles = useQuery({ ...sessionsQuery(client), select: pickTitles }).data;
  const [find, setFind] = useState("");
  const now = useMinuteClock();
  const found = (rows: readonly ArtifactSummary[]) =>
    rows.filter((row) => row.newest.title.toLowerCase().includes(find.trim().toLowerCase()));
  const drawSection = (heading: string, rows: readonly ArtifactSummary[], error: Error | null) => (
    <BrowserSection heading={heading} error={error}>
      {found(rows).map((row) => (
        <li key={row.id}>
          <button
            type="button"
            onClick={() => {
              onPick(row.id);
            }}
            className="flex w-full cursor-pointer flex-col rounded-control px-2 py-1.5 text-left hover:bg-line-soft focus-visible:outline-2 focus-visible:outline-live"
          >
            <span className="truncate text-row text-ink">{row.newest.title}</span>
            <span className="truncate text-meta text-faint">
              {titles?.get(row.sessionId) ?? "Another thread"} · revision {row.newest.revision} ·{" "}
              {formatAge(row.newest.at, now)}
            </span>
          </button>
        </li>
      ))}
    </BrowserSection>
  );
  return (
    <div className="flex flex-col gap-4">
      <Input
        type="search"
        aria-label="Find an artifact"
        placeholder="Find an artifact"
        autoFocus
        value={find}
        onChange={(event) => {
          setFind(event.target.value);
        }}
      />
      {drawSection("This thread", own ?? [], ownError)}
      {others === undefined && othersError === null
        ? null
        : drawSection("Other threads in this workspace", others ?? [], othersError)}
    </div>
  );
}

/** Renders a labelled list of the browser, its listing's `error`, or "None" when it lists nothing. */
function BrowserSection({
  heading,
  error,
  children,
}: {
  readonly heading: string;
  readonly error: Error | null;
  readonly children: readonly JSX.Element[];
}): JSX.Element {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId}>
      <LaneLabel id={headingId}>{heading}</LaneLabel>
      {error !== null ? (
        <p role="alert" className="px-2 text-row text-fail">
          Could not list them: {readErrorMessage(error)}
        </p>
      ) : children.length === 0 ? (
        <p className="px-2 text-row text-faint">None</p>
      ) : (
        <ul className="flex flex-col">{children}</ul>
      )}
    </section>
  );
}
