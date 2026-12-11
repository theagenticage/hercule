/**
 * An artifact as a reply and the side pane both show it: a header with its
 * title, the "can send to this thread" mark and its actions, then its frame,
 * with the page's error under it. Full screen shows the same frame in a
 * dialog over the window.
 */
import { useContext, useRef, useState, type JSX, type ReactNode } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { queryKeys, readErrorMessage } from "@hercule/client-core";
import {
  canFrameSend,
  formatArtifactFixRequest,
  type FramePlace,
} from "@hercule/client-core/artifacts";
import type { ArtifactWithRevision, SessionInputPayload } from "@hercule/contract";
import { AlertIcon } from "../../icons/alert";
import { CloseIcon } from "../../icons/close";
import { MaximizeIcon } from "../../icons/maximize";
import { SendIcon } from "../../icons/send";
import { GlassDialog } from "../glass-dialog";
import { ArtifactFrame } from "./artifact-frame";
import { ArtifactHostContext } from "./artifact-host";
import "./artifacts.css";

/**
 * Renders `artifact`'s revision in `place`. `title` is what the header shows
 * for it, and `actions` go before the full screen button.
 */
export function ArtifactView({
  artifact,
  place,
  title,
  actions,
}: {
  readonly artifact: ArtifactWithRevision;
  readonly place: FramePlace;
  readonly title: ReactNode;
  readonly actions?: ReactNode;
}): JSX.Element {
  const host = useContext(ArtifactHostContext);
  const input = canFrameSend(artifact, artifact.revision, host?.sessionId);
  const [fullScreen, setFullScreen] = useState(false);
  const dialogRef = useRef<HTMLDialogElement>(null);
  // A page drawn for one revision, or with one permission to send, never stays when either
  // changes: the frame, its height and its error start again.
  const bodyKey = `${artifact.id}@${String(artifact.revision.revision)}:${String(input)}`;
  const mark = input ? (
    <span className="artifact-can-send">
      <SendIcon size={12} />
      can send to this thread
    </span>
  ) : null;
  return (
    <div className="artifact">
      <div className="artifact-head">
        {title}
        {mark}
        <span className="artifact-actions">
          {actions}
          <button
            type="button"
            className="icon-btn icon-btn--sm"
            aria-label="Full screen"
            title="Full screen"
            onClick={() => {
              setFullScreen(true);
            }}
          >
            <MaximizeIcon size={14} />
          </button>
        </span>
      </div>
      <ArtifactBody key={bodyKey} artifact={artifact} place={place} input={input} />
      {fullScreen ? (
        <GlassDialog
          dialogRef={dialogRef}
          className="artifact-full"
          label={artifact.revision.title}
          onClose={() => {
            setFullScreen(false);
          }}
        >
          <div className="artifact-head">
            <span className="artifact-title">{artifact.revision.title}</span>
            {mark}
            <span className="artifact-actions">
              <button
                type="button"
                className="icon-btn icon-btn--sm"
                aria-label="Close full screen"
                title="Close full screen"
                onClick={() => dialogRef.current?.close()}
              >
                <CloseIcon size={14} />
              </button>
            </span>
          </div>
          <ArtifactBody key={bodyKey} artifact={artifact} place="fullScreen" input={input} />
        </GlassDialog>
      ) : null}
    </div>
  );
}

/**
 * Renders the frame and, once the page has failed, its error under it with
 * "Ask agent to fix", which sends the error to the thread the artifact is
 * shown in. What the page sends goes to the same thread, as the user's input
 * marked with the artifact.
 */
function ArtifactBody({
  artifact,
  place,
  input,
}: {
  readonly artifact: ArtifactWithRevision;
  readonly place: FramePlace;
  readonly input: boolean;
}): JSX.Element {
  const { client } = useRouteContext({ from: "/_connected" }).controller;
  const queryClient = useQueryClient();
  const host = useContext(ArtifactHostContext);
  const [error, setError] = useState<string>();
  const { revision } = artifact;
  const send = useMutation({
    mutationFn: (payload: SessionInputPayload) =>
      client.session.input({ params: { id: host!.sessionId }, payload }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.inputs(host!.sessionId) }),
  });
  return (
    <>
      <ArtifactFrame
        artifactId={artifact.id}
        revision={revision}
        input={input}
        place={place}
        onError={setError}
        onSend={(text) => {
          send.mutate({
            text,
            context: [{ kind: "artifact", artifactId: artifact.id, revision: revision.revision }],
          });
        }}
      />
      {error === undefined ? null : (
        <div className="artifact-error" role="alert">
          <AlertIcon size={14} />
          <span className="artifact-error-text">{error}</span>
          {host === undefined ? null : (
            <button
              type="button"
              className="btn btn--sm"
              disabled={send.isPending}
              onClick={() => {
                send.mutate({
                  text: formatArtifactFixRequest({
                    artifactId: artifact.id,
                    revision: revision.revision,
                    title: revision.title,
                    error,
                  }),
                });
              }}
            >
              Ask agent to fix
            </button>
          )}
        </div>
      )}
      {send.error === null ? null : (
        <p className="artifact-send-failure" role="alert">
          Could not send to the thread: {readErrorMessage(send.error)}
        </p>
      )}
    </>
  );
}
