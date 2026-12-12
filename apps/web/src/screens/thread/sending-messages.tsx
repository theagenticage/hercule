/**
 * The messages on their way into a session, drawn under its last turn until
 * the transcript holds them or their inputs read `delivered`.
 */
import type { JSX } from "react";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import {
  dropInputsInTranscript,
  readInputSender,
  splitQueuedInputs,
  splitSendingTexts,
  type HerculeClient,
  type SentText,
} from "@hercule/client-core";
import type { Input } from "@hercule/contract";
import { inputsQuery, sessionQuery, transcriptQuery } from "../../app/screen-queries";
import { MessageBubble } from "../bubble";
import { useAttachmentImages } from "../use-attachment-images";
import { AgentSentMessage } from "./agent-sent-message";
import { WithMessageContext } from "./message-context";

/**
 * Draws each message on its way into the session `sessionId`, oldest first:
 * one the runner was handed, or the one the session's start will carry
 * (`splitQueuedInputs`), whose message the transcript does not hold yet
 * (`dropInputsInTranscript`). Each is a right-aligned bubble with "sending…"
 * under it, so a message the user expects to go straight in never shows as
 * queued. A message another session's agent sent names its sender on that
 * line, as in the transcript (`AgentSentMessage`). Draws nothing when no
 * message is on its way.
 */
export function SendingMessages({
  client,
  sessionId,
}: {
  readonly client: HerculeClient;
  readonly sessionId: string;
}): JSX.Element | null {
  const session = useSuspenseQuery(sessionQuery(client, sessionId)).data;
  const inputs = useQuery(inputsQuery(client, sessionId)).data?.items ?? [];
  const transcript = useQuery(transcriptQuery(client, sessionId)).data;
  const rows = transcript ?? [];
  const sending = dropInputsInTranscript(splitQueuedInputs(session, inputs).sending, rows);
  if (sending.length === 0) return null;
  const sentTexts = splitSendingTexts(rows, sending);
  return (
    <div className="flex flex-col gap-2">
      {sending.map((input, index) => (
        <SendingMessage
          key={input.id}
          input={input}
          text={sentTexts[index]!.text}
          context={sentTexts[index]!.context}
          review={sentTexts[index]!.review}
          artifact={sentTexts[index]!.artifact}
        />
      ))}
    </div>
  );
}

/** Draws one message on its way into the session, with "sending…" under its bubble. */
function SendingMessage({
  input,
  text,
  context,
  review,
  artifact,
}: {
  readonly input: Input;
  /** The user's words, apart from the context block. */
  readonly text: string;
  /** The context block the controller appended to the session's first message, when there is one. */
  readonly context: SentText["context"];
  /** The Review Comments the message carries, when its text ends in their block. */
  readonly review: SentText["review"];
  /** The Artifact Revision whose page sent the message, when one did. */
  readonly artifact: SentText["artifact"];
}): JSX.Element | null {
  const { images, observe } = useAttachmentImages(input.attachments);
  const senderSessionId = readInputSender(input);
  if (text === "" && images.length === 0 && context === undefined && review === undefined)
    return null;
  const bubble = (
    <WithMessageContext context={context} review={review} artifact={artifact}>
      {text === "" && images.length === 0 ? null : (
        <MessageBubble
          text={text}
          images={images}
          imagesRef={observe}
          embeddedHtml={senderSessionId !== undefined}
        />
      )}
    </WithMessageContext>
  );
  if (senderSessionId !== undefined) {
    return (
      <AgentSentMessage senderSessionId={senderSessionId} note="sending…">
        {bubble}
      </AgentSentMessage>
    );
  }
  return (
    <div className="flex flex-col items-end gap-1">
      {bubble}
      <p className="text-meta text-faint">sending…</p>
    </div>
  );
}
