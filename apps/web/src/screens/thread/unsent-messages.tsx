/**
 * What a thread whose workspace could not be made never sent, and why. Such a
 * thread reached no runner, so its transcript holds no message: without this
 * the user's prompt would be gone from the page.
 */
import { useEffect, useRef, useState, type JSX } from "react";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import {
  describeWorkspaceFailure,
  findWorkspaceFailure,
  pickUnsentInputs,
  readInputSender,
  splitSendingTexts,
  type HerculeClient,
  type SentText,
} from "@hercule/client-core";
import type { Input } from "@hercule/contract";
import { sessionQuery, transcriptQuery, unsentInputsQuery } from "../../app/screen-queries";
import { MessageBubble } from "../bubble";
import { copyText } from "../clipboard";
import { useAttachmentImages } from "../use-attachment-images";
import { AgentSentMessage } from "./agent-sent-message";
import { WithMessageContext } from "./message-context";
import { RuntimeNoteLine } from "./runtime-note-line";

/** How long the copy button shows its result before it returns to "Copy". */
const COPY_RESULT_MS = 1500;

/**
 * Draws, for the thread `sessionId` whose workspace could not be made before
 * any message reached it, each message it never sent, marked "not sent" with
 * a Copy button, then the line that says why. Draws nothing for any other
 * thread, and reads the inputs only for such a thread. Until they are read,
 * or when the read fails, it draws the line alone.
 */
export function UnsentMessages({
  client,
  sessionId,
}: {
  readonly client: HerculeClient;
  readonly sessionId: string;
}): JSX.Element | null {
  const session = useSuspenseQuery(sessionQuery(client, sessionId)).data;
  const rows = useQuery(transcriptQuery(client, sessionId)).data;
  const failure =
    session.status === "exited" && rows !== undefined ? findWorkspaceFailure(rows) : null;
  const inputs = useQuery({
    ...unsentInputsQuery(client, sessionId),
    enabled: failure !== null,
  }).data;
  if (failure === null || rows === undefined) return null;
  const unsent = pickUnsentInputs(inputs ?? [], failure);
  const sentTexts = splitSendingTexts(rows, unsent);
  return (
    <div className="flex flex-col gap-2">
      {unsent.map((input, index) => (
        <UnsentMessage key={input.id} input={input} sent={sentTexts[index]!} />
      ))}
      <RuntimeNoteLine
        note={{
          key: "workspace-failed",
          severity: "error",
          message: describeWorkspaceFailure(failure),
          at: failure.at,
        }}
      />
    </div>
  );
}

/** Draws one message that was never sent, with "not sent" and a Copy button under its bubble. */
function UnsentMessage({
  input,
  sent,
}: {
  readonly input: Input;
  /** The message's text, split as for a message still sending. */
  readonly sent: SentText;
}): JSX.Element | null {
  const { images, observe } = useAttachmentImages(input.attachments);
  const senderSessionId = readInputSender(input);
  const { text, context, review, artifact } = sent;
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
  const note = (
    <>
      not sent
      {text === "" ? null : (
        <>
          {" · "}
          <CopyTextButton text={text} />
        </>
      )}
    </>
  );
  if (senderSessionId !== undefined) {
    return (
      <AgentSentMessage senderSessionId={senderSessionId} note={note}>
        {bubble}
      </AgentSentMessage>
    );
  }
  return (
    <div className="flex flex-col items-end gap-1">
      {bubble}
      <p className="text-meta text-faint">{note}</p>
    </div>
  );
}

/** A text button that copies `text`, then reads "Copied" or "Copy failed" for a moment. */
function CopyTextButton({ text }: { readonly text: string }): JSX.Element {
  // A new object on every click, so a second click restarts the timer.
  const [copyResult, setCopyResult] = useState<{ readonly copied: boolean } | null>(null);
  // Counts clicks, so a copy that finishes after a newer click is ignored.
  const latestCopy = useRef(0);
  useEffect(() => {
    if (copyResult === null) return;
    const timer = setTimeout(() => {
      setCopyResult(null);
    }, COPY_RESULT_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [copyResult]);
  return (
    <button
      type="button"
      onClick={() => {
        // `copyText` must start inside the click, so only its result waits.
        const thisCopy = ++latestCopy.current;
        void copyText(text).then((copied) => {
          if (thisCopy === latestCopy.current) setCopyResult({ copied });
        });
      }}
      className="cursor-pointer text-muted underline-offset-2 hover:text-ink hover:underline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-live"
    >
      {copyResult === null ? "Copy" : copyResult.copied ? "Copied" : "Copy failed"}
    </button>
  );
}
