/**
 * One turn of the transcript. It shows:
 *
 * - a centred time separator, when the screen passes one;
 * - each message sent into the turn, with its images, as its own
 *   right-aligned bubble in transcript order, with the Review Comments it
 *   carried folded under it, whichever message it is. `hidesOpeningMessage` leaves
 *   out the message that opened the turn, and only that one. A message
 *   steered into the running turn is marked "steered", and a message another
 *   session's agent sent names its sender under the bubble;
 * - one line per subagent the turn started;
 * - the assistant's prose at full width;
 * - the turn's runtime errors, warnings and notices, under the prose. A
 *   runtime note sits there whatever its place in the turn, because the prose
 *   is one block;
 * - the divider that shows how long the agent worked, or how the turn ended,
 *   when `showsTurnDivider` returns true.
 *
 * The messages and the agent's prose are rendered as markdown. While the
 * agent writes, only the prose's finished paragraphs are; the paragraph being
 * written shows as plain text until it finishes (`LiveProse`).
 */
import { useState, type JSX, type ReactNode } from "react";
import {
  showsTurnDivider,
  splitTurnProse,
  type ThreadTurn,
  type ThreadUserMessage,
} from "@hercule/client-core";
import { MessageBubble } from "../bubble";
import { useAttachmentImages } from "../use-attachment-images";
import { TimeSeparator } from "../time-separator";
import { Markdown, PARAGRAPH } from "../markdown";
import { TurnDivider } from "./turn-divider";
import { AgentSentMessage } from "./agent-sent-message";
import { WithMessageContext } from "./message-context";
import { NoteLine } from "./note-line";
import type { AttachLiveProse } from "./use-agent-live";

export function Turn({
  turn,
  spawnLines,
  live,
  attachLiveProse,
  stamp,
  hidesOpeningMessage = false,
}: {
  readonly turn: ThreadTurn;
  /** The lines of the subagents the turn started, drawn under the turn's messages. */
  readonly spawnLines: ReactNode;
  /** Whether the turn is running: the last turn of a busy session, with no `turn.completed` yet. */
  readonly live: boolean;
  /** Attaches the element the paragraph being written is painted into; set only on the live turn. */
  readonly attachLiveProse?: AttachLiveProse | undefined;
  /** The time separator to show above the turn; none when undefined. */
  readonly stamp: string | undefined;
  /**
   * Whether to leave out the message that opened the turn. A subagent's page
   * sets it on the first turn, whose opening message is the brief the page's
   * brief card already shows. A message steered into that turn later is not
   * part of the brief, so it still shows.
   */
  readonly hidesOpeningMessage?: boolean;
}): JSX.Element {
  return (
    <div className="flex flex-col gap-2">
      {stamp === undefined ? null : <TimeSeparator stamp={stamp} />}
      {(hidesOpeningMessage ? turn.userMessages.slice(1) : turn.userMessages).map((message) => (
        <UserMessage key={message.itemId} message={message} />
      ))}
      {spawnLines}
      {turn.assistantText === "" && !live ? null : (
        // Until the first word streams in, the prose is hidden, so the flex
        // gap above it does not count. The divider under the turn then sits
        // at the same height while the turn runs and after it ends.
        <div className="w-full text-row text-ink has-[>p:only-child:empty]:hidden">
          {attachLiveProse === undefined ? (
            <Markdown text={turn.assistantText} />
          ) : (
            <LiveProse
              storedText={turn.assistantText}
              endsOpen={turn.hasOpenMessage}
              attach={attachLiveProse}
            />
          )}
        </div>
      )}
      {turn.runtimeNotes.map((note) => (
        <NoteLine key={note.key} note={note} />
      ))}
      {showsTurnDivider(turn, live) ? <TurnDivider turn={turn} live={live} /> : null}
    </div>
  );
}

/**
 * Draws the prose of the live turn: its finished paragraphs as markdown, then
 * the paragraph being written as plain text, in an element the live hook
 * writes (`useAgentLive`). The hook hands this component each paragraph that
 * finishes, so it renders once per paragraph, not once per token.
 *
 * A paragraph is drawn as markdown only once it has finished, because the
 * text arrives cut anywhere: rows every 4 KB, even inside a word, and tokens
 * even inside a code block. Markdown drawn from a cut would end its paragraph
 * at the cut. A finished paragraph's code blocks are finished too, so they
 * are coloured at once.
 */
function LiveProse({
  storedText,
  endsOpen,
  attach,
}: {
  readonly storedText: string;
  readonly endsOpen: boolean;
  readonly attach: AttachLiveProse;
}): JSX.Element {
  const [settledText, setSettledText] = useState(
    () => splitTurnProse(storedText, endsOpen, "").settled,
  );
  return (
    <>
      <Markdown text={settledText} />
      {/* The live hook writes this paragraph's text, keeping its whitespace as
          sent; React keeps the element empty. An empty one is hidden, so it
          adds no gap under the finished paragraphs. */}
      <p
        className={`${PARAGRAPH} whitespace-pre-wrap empty:hidden`}
        ref={(element) =>
          attach(element, { storedText, endsOpen, settledText, onSettle: setSettledText })
        }
      />
    </>
  );
}

/**
 * Draws one message sent into a turn, on the right. The owner's message that
 * opened its turn is the bare bubble. Any other message has one line under
 * its bubble: "steered" for a message steered into the running turn, and
 * "Sent by" and its sender for a message another session's agent sent, both
 * on the line when both hold. A message with neither text nor images draws
 * nothing. A message of review comments alone draws only their fold.
 */
function UserMessage({ message }: { readonly message: ThreadUserMessage }): JSX.Element | null {
  const { images, observe } = useAttachmentImages(message.attachments);
  if (
    message.text === "" &&
    images.length === 0 &&
    message.context === undefined &&
    message.review === undefined
  )
    return null;
  const bubble = (
    <WithMessageContext
      context={message.context}
      review={message.review}
      artifact={message.artifact}
    >
      {message.text === "" && images.length === 0 ? null : (
        <MessageBubble
          text={message.text}
          images={images}
          imagesRef={observe}
          embeddedHtml={message.senderSessionId !== undefined}
        />
      )}
    </WithMessageContext>
  );
  if (message.senderSessionId !== undefined) {
    return (
      <AgentSentMessage
        senderSessionId={message.senderSessionId}
        note={message.steered ? "steered" : undefined}
      >
        {bubble}
      </AgentSentMessage>
    );
  }
  if (!message.steered) return <div className="flex justify-end">{bubble}</div>;
  return (
    <div className="flex flex-col items-end gap-1">
      {bubble}
      <p className="text-meta text-faint">steered</p>
    </div>
  );
}
