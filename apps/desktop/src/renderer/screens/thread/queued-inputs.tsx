import type { JSX } from "react";
import { useMutation, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import {
  canSteerOrCancelQueuedInputs,
  canSteerQueuedInputs,
  queryKeys,
  readErrorMessage,
  readInputSender,
  splitQueuedInputs,
  type SenderReading,
} from "@hercule/client-core";
import { listCarriedCommentIds } from "@hercule/client-core/changes";
import type { Input } from "@hercule/contract";
import { queuedInputsQuery, sessionQuery } from "../../app/queries";
import { buildHueStyle } from "../../faces";
import { ClockIcon } from "../../icons/clock";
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
 * Each row offers Cancel, and Steer while a turn runs (`canSteerQueuedInputs`).
 * A session that answers an assistant's conversation offers neither: its
 * queued inputs are the owner's messages, which the conversation already
 * shows as sent, and the controller refuses to change them (see
 * `canSteerOrCancelQueuedInputs`).
 *
 * The inputs are in the cache before the thread screen renders, so nothing
 * here waits in practice. Renders nothing when no input waits.
 */
export function QueuedInputs({ sessionId }: { readonly sessionId: string }): JSX.Element {
  const { controller } = useRouteContext({ from: "/_connected" });
  const { client } = controller;
  const session = useSuspenseQuery(sessionQuery(client, sessionId)).data;
  const inputs = useSuspenseQuery(queuedInputsQuery(client, sessionId)).data;
  const { waiting } = splitQueuedInputs(session, inputs);
  const offersCancel = canSteerOrCancelQueuedInputs(session);
  const offersSteer = canSteerQueuedInputs(session);
  return (
    <>
      {waiting.map((input, index) => (
        <QueuedInputRow
          key={input.id}
          sessionId={sessionId}
          input={input}
          runsNext={index === 0}
          offersSteer={offersSteer}
          offersCancel={offersCancel}
        />
      ))}
    </>
  );
}

/**
 * Renders one queued input: the clock, its images, its text on one line
 * (with a chip for each skill it names, see `QueuedText`),
 * how soon it runs, then Steer when `offersSteer` is true and Cancel when
 * `offersCancel` is true. The Review Comments it carries show as chips on a
 * line under it (`QueuedReviewChips`). Below them, the row shows why its last delivery
 * failed, when one did, and why Steer or Cancel failed, when one does.
 *
 * An input another session's agent queued draws that agent's chip in place
 * of the clock, and the row takes the agent's hue (see `AgentQueuedInputRow`).
 *
 * Steer delivers the input into the running turn now, rather than after it;
 * Cancel drops the input. Either one, once it succeeds, reads the queue
 * again, so the row leaves the list. Both are disabled while either one
 * runs.
 */
function QueuedInputRow({
  sessionId,
  input,
  runsNext,
  offersSteer,
  offersCancel,
}: {
  readonly sessionId: string;
  readonly input: Input;
  readonly runsNext: boolean;
  readonly offersSteer: boolean;
  readonly offersCancel: boolean;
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
  const cancel = useMutation({
    mutationFn: () => client.input.cancel(address),
    onSuccess: readQueueAgain,
  });
  const running = steer.isPending || cancel.isPending;
  const carriedIds = listCarriedCommentIds(input);
  const failure = steer.error ?? cancel.error;
  // A runner that refuses a Steer records its refusal as the input's reason
  // and also fails the call with the same words. The row shows them once,
  // as the failure, which is the line drawn in the failure colour.
  const failureMessage = failure === null ? null : readErrorMessage(failure);
  const showsReason = input.reason !== null && input.reason !== failureMessage;

  // The row's markup is written once, for the owner's input and for an
  // agent's, whose sender is read first (see `AgentQueuedInputRow`).
  const renderRow = (sender?: SenderReading | "loading"): JSX.Element => {
    const agent = sender === undefined || sender === "loading" ? undefined : sender;
    return (
      <div
        className={agent === undefined ? "queued" : "queued queued--agent"}
        style={agent === undefined ? undefined : buildHueStyle(buildSenderLook(agent).hue)}
        role={agent === undefined ? undefined : "group"}
        aria-label={agent === undefined ? undefined : `Queued message from ${agent.label}`}
      >
        {sender === undefined ? (
          <ClockIcon size={14} />
        ) : agent === undefined ? (
          <SenderChipPlaceholder />
        ) : (
          <SenderChip sender={agent} />
        )}
        {input.attachments.length === 0 ? null : <QueuedImages attachments={input.attachments} />}
        <QueuedText sessionId={sessionId} text={input.text} />
        <span className="queued-status faint">{runsNext ? "queued · runs next" : "queued"}</span>
        {offersSteer ? (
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
        {offersCancel ? (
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
