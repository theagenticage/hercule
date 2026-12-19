import type { JSX } from "react";
import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import {
  canEditQueuedInputs,
  canSteerOrCancelQueuedInputs,
  canSteerQueuedInput,
  describeQueuedInputStatus,
  queryKeys,
  type HerculeClient,
  readErrorMessage,
  readInputSender,
  splitQueuedInputs,
} from "@hercule/client-core";
import { listCarriedCommentIds } from "@hercule/client-core/changes";
import type { Input, Session } from "@hercule/contract";
import { Button, cn, useBlobImageSource, type LightboxImage } from "@hercule/ui";
import { inputsQuery, sessionQuery } from "../../app/screen-queries";
import { ActorLink } from "../actor-link";
import { QueuedReviewChips } from "../review/review-chips";
import { useAttachmentImages } from "../use-attachment-images";
import { startWebQueuedEdit, useQueuedEditSlot } from "./use-queued-edit";
import { useSenderReading } from "./use-sender-reading";

/**
 * The list of waiting messages above the composer, each with Edit, Cancel,
 * and Steer while a turn runs (`canSteerQueuedInput`), or Resume when paused
 * elsewhere, with small thumbnails of its images before its text and a quiet
 * chip under it for each Review Comment it carries. A message another
 * session's agent queued starts with "From" and its sender, set apart from
 * the message by a "·", so it never looks like one the owner queued; the
 * owner can edit, steer or cancel it all the same.
 * The query returns the session's queued inputs; this component shows only
 * the ones that wait (`splitQueuedInputs`). One on its way into the session
 * shows under the transcript instead (`SendingMessages`).
 *
 * On a session that answers an assistant's conversation, the rows have no
 * Edit, Steer or Cancel: each queued input is a message the conversation
 * already shows as the owner's, and the controller refuses to change it.
 */
export function QueuedInputs({
  client,
  sessionId,
}: {
  readonly client: HerculeClient;
  readonly sessionId: string;
}): JSX.Element | null {
  const queryClient = useQueryClient();
  const session = useSuspenseQuery(sessionQuery(client, sessionId)).data;
  const rows = useQuery(inputsQuery(client, sessionId)).data ?? [];
  const { waiting } = splitQueuedInputs(session, rows);
  const editSlot = useQueuedEditSlot(sessionId);

  const reread = (): Promise<void> =>
    queryClient.invalidateQueries({ queryKey: queryKeys.inputs(sessionId) });

  if (waiting.length === 0) return null;

  const offersEdit = canEditQueuedInputs(session) && editSlot.draft === null;
  const offersCancel = canSteerOrCancelQueuedInputs(session);

  return (
    <div className="flex flex-col gap-1.5">
      {waiting.map((row, index) => (
        <QueuedRow
          key={row.id}
          client={client}
          session={session}
          row={row}
          runsNext={index === 0}
          offersEdit={offersEdit}
          offersCancel={offersCancel}
          editing={editSlot.draft?.inputId === row.id}
          startingEdit={editSlot.startingId === row.id}
          startFailure={
            editSlot.startFailure?.inputId === row.id ? editSlot.startFailure.message : null
          }
          onEdit={() => {
            startWebQueuedEdit({ client, queryClient, session, input: row });
          }}
          onDone={reread}
        />
      ))}
    </div>
  );
}

function QueuedRow({
  client,
  session,
  row,
  runsNext,
  offersEdit,
  offersCancel,
  editing,
  startingEdit,
  startFailure,
  onEdit,
  onDone,
}: {
  readonly client: HerculeClient;
  readonly session: Session;
  readonly row: Input;
  readonly runsNext: boolean;
  readonly offersEdit: boolean;
  readonly offersCancel: boolean;
  readonly editing: boolean;
  readonly startingEdit: boolean;
  readonly startFailure: string | null;
  readonly onEdit: () => void;
  readonly onDone: () => Promise<void>;
}): JSX.Element {
  const queryClient = useQueryClient();
  const sessionId = session.id;
  const steer = useMutation({
    mutationFn: () => client.input.steer({ params: { id: sessionId, inputId: row.id } }),
    onSuccess: onDone,
  });
  const resume = useMutation({
    mutationFn: () =>
      client.input.update({
        params: { id: sessionId, inputId: row.id },
        payload: { paused: false },
      }),
    onSuccess: async () => {
      await Promise.all([
        onDone(),
        queryClient.invalidateQueries({ queryKey: queryKeys.session(sessionId) }),
      ]);
    },
  });
  const cancel = useMutation({
    mutationFn: () => client.input.cancel({ params: { id: sessionId, inputId: row.id } }),
    onSuccess: onDone,
  });
  const running = steer.isPending || cancel.isPending || resume.isPending || startingEdit;
  const failure = steer.error ?? cancel.error ?? resume.error;
  const failureMessage = failure !== null ? readErrorMessage(failure) : startFailure;
  const { images, observe } = useAttachmentImages(row.attachments);
  const senderSessionId = readInputSender(row);
  const carried = listCarriedCommentIds(row);
  const offersSteer = !editing && canSteerQueuedInput(session, row);
  const offersResume = !editing && row.paused && canEditQueuedInputs(session);
  const statusLabel = describeQueuedInputStatus(row, {
    runsNext,
    editing,
    sessionStatus: session.status,
  });

  return (
    <div
      data-editing={editing ? "true" : undefined}
      data-paused={row.paused ? "true" : undefined}
      className={cn(
        "flex flex-col gap-1 rounded-control border px-3 py-2",
        editing ? "border-live bg-raised" : "border-line-soft bg-surface",
      )}
    >
      <div className="flex items-center gap-2">
        {senderSessionId === undefined ? null : <QueuedSender senderSessionId={senderSessionId} />}
        {images.length === 0 ? null : (
          <span
            ref={observe}
            className="flex shrink-0 gap-1"
            aria-label={`${String(images.length)} ${images.length === 1 ? "image" : "images"}`}
          >
            {images.map((image) => (
              <QueuedThumbnail key={image.key} image={image} />
            ))}
          </span>
        )}
        {offersEdit && !editing ? (
          <button
            type="button"
            disabled={running}
            onClick={onEdit}
            title={row.text}
            className="min-w-0 flex-1 cursor-pointer truncate text-left text-row text-ink hover:underline disabled:cursor-default"
          >
            {row.text}
          </button>
        ) : (
          <span className="min-w-0 flex-1 truncate text-row text-ink" title={row.text}>
            {row.text}
          </span>
        )}
        {editing || row.paused ? (
          <span className="shrink-0 font-mono text-[11px] text-live">{statusLabel}</span>
        ) : null}
        {offersEdit && !editing ? (
          <Button
            variant="quiet"
            aria-label="Edit queued message"
            title="Edit"
            disabled={running}
            onClick={onEdit}
          >
            <svg
              viewBox="0 0 16 16"
              width={13}
              height={13}
              fill="none"
              stroke="currentColor"
              strokeWidth={1.4}
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M7.4 2.8H4.2a1.4 1.4 0 0 0-1.4 1.4v7.6a1.4 1.4 0 0 0 1.4 1.4h7.6a1.4 1.4 0 0 0 1.4-1.4V8.6" />
              <path d="M11.6 2.4l2 2-5.4 5.4-2.6.6.6-2.6z" />
            </svg>
          </Button>
        ) : null}
        {offersResume ? (
          <Button disabled={running} onClick={() => resume.mutate()}>
            Resume
          </Button>
        ) : offersSteer ? (
          <Button disabled={running} onClick={() => steer.mutate()}>
            Steer
          </Button>
        ) : null}
        {offersCancel && !editing ? (
          <Button disabled={running} onClick={() => cancel.mutate()}>
            Cancel
          </Button>
        ) : null}
      </div>
      {/* Only a row that carries comments reads the thread's comments. */}
      {carried.length === 0 ? null : <QueuedReviewChips sessionId={sessionId} ids={carried} />}
      {row.reason === null ? null : <p className="text-fine text-faint">{row.reason}</p>}
      {failureMessage === null ? null : (
        <p className="text-fine text-fail" role="alert">
          {failureMessage}
        </p>
      )}
    </div>
  );
}

/**
 * Shows "From", the sender of a message another session's agent queued, and
 * a "·" that parts the sender from the message, so the name never reads as
 * the message's first words. A long name is cut with an ellipsis and shows
 * whole as a tooltip. Every row from one sender shares one cached read, so a
 * long queue reads each sender once.
 *
 * While the sender is still being read, a faint "…" holds the name's place,
 * rather than a name that may be wrong. "From" shows from the first paint,
 * so the row never looks like one the owner queued, and the row keeps its
 * height when the name arrives.
 */
function QueuedSender({ senderSessionId }: { readonly senderSessionId: string }): JSX.Element {
  const sender = useSenderReading(senderSessionId);
  return (
    <>
      <span className="flex min-w-0 max-w-[40%] shrink-0 gap-1 text-row text-muted">
        {/* The space keeps "From" apart from the name in the text a screen
            reader reads; on screen, the gap does that. */}
        <span className="shrink-0">{"From "}</span>
        {sender === "loading" ? (
          <span className="text-faint">…</span>
        ) : (
          <ActorLink actor={sender} plainClassName="text-muted" truncates />
        )}
      </span>
      <span aria-hidden="true" className="shrink-0 text-row text-faint">
        {" · "}
      </span>
    </>
  );
}

/** Shows one image of a queued message at 24px; the name is its tooltip. */
function QueuedThumbnail({ image }: { readonly image: LightboxImage }): JSX.Element {
  const source = useBlobImageSource(image.blob);
  return (
    <img
      ref={source}
      alt={image.name}
      title={image.name}
      decoding="async"
      className="size-6 rounded-control border border-line bg-raised object-cover"
    />
  );
}
