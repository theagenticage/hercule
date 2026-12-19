import type { JSX } from "react";
import { useMutation, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import {
  canEditQueuedInputs,
  canSteerOrCancelQueuedInputs,
  canSteerQueuedInput,
  describeQueuedInputStatus,
  queryKeys,
  readErrorMessage,
  readInputSender,
  splitQueuedInputs,
  type SenderReading,
} from "@hercule/client-core";
import { listCarriedCommentIds } from "@hercule/client-core/changes";
import type { Input, Session } from "@hercule/contract";
import { queuedInputsQuery, sessionQuery } from "../../app/queries";
import { buildHueStyle } from "../../faces";
import { ClockIcon } from "../../icons/clock";
import { ComposeIcon } from "../../icons/compose";
import { PauseIcon } from "../../icons/pause";
import { QueuedImages } from "../attachments/queued-images";
import { QueuedReviewChips } from "../review/review-chips";
import { buildSenderLook, SenderChip, SenderChipPlaceholder } from "../session/sender-chip";
import { QueuedText } from "./queued-text";
import { useSenderReading } from "./use-sender-reading";
import "./queued-inputs.css";

/**
 * Renders the thread's waiting inputs above the dock and the composer, one
 * row per input, oldest first, as the Bureau book's `.queued` draws them. The
 * first row runs next, and says so. An input on its way into the session is
 * not waiting: the transcript shows it as being sent (`splitQueuedInputs`).
 *
 * Each row offers Edit (when `onEdit` is given), Cancel, and Steer while a
 * turn runs and the input is not paused (`canSteerQueuedInput`). A row paused
 * elsewhere offers Resume in place of Steer. A session that answers an
 * assistant's conversation offers none of these (see
 * `canSteerOrCancelQueuedInputs`).
 *
 * The inputs are in the cache before the thread screen renders, so nothing
 * here waits in practice. Renders nothing when no input waits.
 */
export function QueuedInputs({
  sessionId,
  editingInputId,
  startingEditId,
  startFailure,
  onEdit,
}: {
  readonly sessionId: string;
  readonly editingInputId?: string | null | undefined;
  readonly startingEditId?: string | null | undefined;
  readonly startFailure?: { readonly inputId: string; readonly message: string } | null | undefined;
  readonly onEdit?: ((input: Input) => void) | undefined;
}): JSX.Element {
  const { controller } = useRouteContext({ from: "/_connected" });
  const { client } = controller;
  const session = useSuspenseQuery(sessionQuery(client, sessionId)).data;
  const inputs = useSuspenseQuery(queuedInputsQuery(client, sessionId)).data;
  const { waiting } = splitQueuedInputs(session, inputs);
  const offersCancel = canSteerOrCancelQueuedInputs(session);
  const hasActiveEdit = editingInputId !== undefined && editingInputId !== null;
  const offersEdit = onEdit !== undefined && canEditQueuedInputs(session) && !hasActiveEdit;
  return (
    <>
      {waiting.map((input, index) => (
        <QueuedInputRow
          key={input.id}
          sessionId={sessionId}
          session={session}
          input={input}
          runsNext={index === 0}
          offersEdit={offersEdit}
          offersCancel={offersCancel}
          editing={editingInputId === input.id}
          startingEdit={startingEditId === input.id}
          startFailure={startFailure?.inputId === input.id ? startFailure.message : null}
          onEdit={onEdit}
        />
      ))}
    </>
  );
}

/**
 * Renders one queued input: the clock (or pause icon when held), its images,
 * its text on one line (clickable to edit when `offersEdit` is true, with a
 * chip for each skill it names, see `QueuedText`), how soon it runs, then
 * Edit, Steer or Resume, and Cancel. While this row is open in the composer,
 * its action buttons hide so the eye goes straight to the composer card.
 */
function QueuedInputRow({
  sessionId,
  session,
  input,
  runsNext,
  offersEdit,
  offersCancel,
  editing,
  startingEdit,
  startFailure,
  onEdit,
}: {
  readonly sessionId: string;
  readonly session: Session;
  readonly input: Input;
  readonly runsNext: boolean;
  readonly offersEdit: boolean;
  readonly offersCancel: boolean;
  readonly editing: boolean;
  readonly startingEdit: boolean;
  readonly startFailure: string | null;
  readonly onEdit: ((input: Input) => void) | undefined;
}): JSX.Element {
  const { controller } = useRouteContext({ from: "/_connected" });
  const { client } = controller;
  const queryClient = useQueryClient();
  const readQueueAgain = (): Promise<void> =>
    queryClient.invalidateQueries({ queryKey: queryKeys.inputs(sessionId) });
  const address = { params: { id: sessionId, inputId: input.id } };
  const steer = useMutation({
    mutationFn: () => client.input.steer(address),
    onSuccess: readQueueAgain,
  });
  const resume = useMutation({
    mutationFn: () => client.input.update({ ...address, payload: { paused: false } }),
    onSuccess: async () => {
      await Promise.all([
        readQueueAgain(),
        queryClient.invalidateQueries({ queryKey: queryKeys.session(sessionId) }),
      ]);
    },
  });
  const cancel = useMutation({
    mutationFn: () => client.input.cancel(address),
    onSuccess: readQueueAgain,
  });
  const running = steer.isPending || cancel.isPending || resume.isPending || startingEdit;
  const carriedIds = listCarriedCommentIds(input);
  const failure = steer.error ?? cancel.error ?? resume.error;
  // A runner that refuses a Steer records its refusal as the input's reason
  // and also fails the call with the same words. The row shows them once,
  // as the failure, which is the line drawn in the failure colour.
  const failureMessage = failure !== null ? readErrorMessage(failure) : startFailure;
  const showsReason = input.reason !== null && input.reason !== failureMessage;
  const offersSteer = !editing && canSteerQueuedInput(session, input);
  const offersResume = !editing && input.paused && canEditQueuedInputs(session);
  const statusLabel = describeQueuedInputStatus(input, {
    runsNext,
    editing,
    sessionStatus: session.status,
  });

  // The row's markup is written once, for the owner's input and for an
  // agent's, whose sender is read first (see `AgentQueuedInputRow`).
  const renderRow = (sender?: SenderReading | "loading"): JSX.Element => {
    const agent = sender === undefined || sender === "loading" ? undefined : sender;
    const className = [
      "queued",
      agent === undefined ? null : "queued--agent",
      editing ? "queued--editing" : null,
    ]
      .filter((part) => part !== null)
      .join(" ");
    return (
      <div
        className={className}
        style={agent === undefined ? undefined : buildHueStyle(buildSenderLook(agent).hue)}
        role={agent === undefined ? undefined : "group"}
        aria-label={agent === undefined ? undefined : `Queued message from ${agent.label}`}
        data-editing={editing ? "true" : undefined}
        data-paused={input.paused ? "true" : undefined}
      >
        {sender === undefined ? (
          input.paused ? (
            <PauseIcon size={14} />
          ) : (
            <ClockIcon size={14} />
          )
        ) : agent === undefined ? (
          <SenderChipPlaceholder />
        ) : (
          <SenderChip sender={agent} />
        )}
        {input.attachments.length === 0 ? null : <QueuedImages attachments={input.attachments} />}
        <QueuedText
          sessionId={sessionId}
          text={input.text}
          onClick={
            offersEdit && !editing && onEdit !== undefined
              ? () => {
                  onEdit(input);
                }
              : undefined
          }
          disabled={running}
        />
        <span
          className={
            input.paused || editing ? "queued-status queued-status--paused" : "queued-status faint"
          }
        >
          {statusLabel}
        </span>
        {offersEdit && !editing && onEdit !== undefined ? (
          <button
            type="button"
            className="queued-edit btn btn--quiet btn--sm"
            aria-label="Edit queued message"
            title="Edit"
            aria-disabled={running || undefined}
            onClick={() => {
              if (!running) onEdit(input);
            }}
          >
            <ComposeIcon size={13} />
          </button>
        ) : null}
        {offersResume ? (
          <button
            type="button"
            className="queued-steer btn btn--quiet btn--sm"
            aria-disabled={running || undefined}
            onClick={() => {
              if (!running) resume.mutate();
            }}
          >
            Resume
          </button>
        ) : offersSteer ? (
          <button
            type="button"
            className="queued-steer btn btn--quiet btn--sm"
            aria-disabled={running || undefined}
            onClick={() => {
              if (!running) steer.mutate();
            }}
          >
            Steer
          </button>
        ) : null}
        {offersCancel && !editing ? (
          <button
            type="button"
            className="queued-cancel btn btn--quiet btn--sm"
            aria-disabled={running || undefined}
            onClick={() => {
              if (!running) cancel.mutate();
            }}
          >
            Cancel
          </button>
        ) : null}
        {carriedIds.length === 0 ? null : (
          <QueuedReviewChips sessionId={sessionId} ids={carriedIds} />
        )}
        {showsReason ? <span className="queued-note">{input.reason}</span> : null}
        {failureMessage === null ? null : (
          <span className="queued-note queued-error" role="alert">
            {failureMessage}
          </span>
        )}
      </div>
    );
  };

  const senderSessionId = readInputSender(input);
  return senderSessionId === undefined ? (
    renderRow()
  ) : (
    <AgentQueuedInputRow senderSessionId={senderSessionId} renderRow={renderRow} />
  );
}

/**
 * Reads the agent of session `senderSessionId`, which queued the input, and
 * returns `renderRow`'s row for it: the agent's chip in place of the clock,
 * on glass tinted in the agent's hue, as a group named "Queued message from"
 * and the agent's name. It is a component of its own because only an
 * agent's row reads a sender, and a hook cannot be called on a condition.
 *
 * While the agent is still being read, the chip's place is held empty, in
 * place of the clock, and the row is not tinted, rather than naming a sender
 * that may be wrong.
 */
function AgentQueuedInputRow({
  senderSessionId,
  renderRow,
}: {
  readonly senderSessionId: string;
  readonly renderRow: (sender: SenderReading | "loading") => JSX.Element;
}): JSX.Element {
  return renderRow(useSenderReading(senderSessionId));
}
