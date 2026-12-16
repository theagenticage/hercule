/**
 * The pieces of a message that the thread's transcript and an assistant's
 * Conversation both draw, as the Bureau book's session page draws them: the
 * user's bubble, the agent's face beside a message, and the text of a
 * message the agent is still writing. The agent's message itself differs
 * between the two: the thread's is in `../thread/blocks`, the Conversation's
 * reply in `../assistant/conversation-messages`.
 *
 * Every piece is presentational, apart from the finished paragraphs an open
 * message keeps. The user's bubble is `memo`: one whose props did not change
 * is skipped when the list around it draws again.
 *
 * Times are drawn by `formatMessageTime` against `today`, the start of the
 * current day, so every message draws again when the day changes and "09:04"
 * becomes "4 Sep 09:04".
 */
import { memo, useLayoutEffect, useMemo, useRef, useState, type JSX, type ReactNode } from "react";
import { flushSync } from "react-dom";
import {
  formatMessageTime,
  splitStreamingText,
  type Pose,
  type SenderReading,
} from "@hercule/client-core";
import type {
  ArtifactContextLine,
  Attachment,
  PromptContextBlock,
  ReviewContextBlock,
} from "@hercule/contract";
import { buildHueStyle, Face, type Look } from "../../faces";
import { CheckIcon } from "../../icons/check";
import { CopyIcon } from "../../icons/copy";
import { PaletteIcon } from "../../icons/palette";
import { SentImages } from "../attachments/sent-images";
import { ReviewFold } from "../review/review-fold";
import { useCopyResult } from "../use-copy-result";
import { Markdown } from "./markdown";
import { MessageContext } from "./message-context";
import { HOLDS_PLACE_PROPS } from "./message-list";
import { buildSenderLook, SenderChip, SenderChipPlaceholder } from "./sender-chip";
import { useSessionSkills } from "./use-session-skills";
import type { AttachOpenParagraph } from "./use-session-live";
import "./messages.css";

/** The size of a face beside a message, in CSS pixels: the book's `data-size="34"`. */
const FACE_SIZE = 34;

/**
 * Formats the time of `at` for a message: "09:04" when it falls on the day
 * that starts at `today` (milliseconds since the epoch), else "4 Sep 09:04".
 * Returns `undefined` when `at` is not a valid time.
 */
export const formatBlockTime = (at: string, timezone: string, today: number): string | undefined =>
  formatMessageTime(new Date(at), timezone, new Date(today));

/**
 * Renders the agent's face beside a message, with `look`, in `pose`, moving
 * only while working. The face is decorative, because the meta line beside it
 * names the agent.
 */
export function AgentFace({
  look,
  pose,
}: {
  readonly look: Look;
  readonly pose: Pose;
}): JSX.Element {
  return <Face look={look} pose={pose} size={FACE_SIZE} animated={pose === "working"} />;
}

/**
 * The height of a long message's text while it is collapsed, in CSS pixels:
 * 7 lines of the bubble's 14px type at a line height of 1.55, plus one gap
 * between paragraphs. That is about one and a half paragraphs.
 */
const COLLAPSED_TEXT_HEIGHT = 162;

/**
 * The height above which a message's text is collapsed, in CSS pixels: 10
 * lines. A message only a line or two taller than the collapsed height is
 * drawn in full, because collapsing it would hide almost nothing.
 */
const COLLAPSE_ABOVE_HEIGHT = 217;

/**
 * Renders the text of a bubble, collapsed when it is long: cut to
 * `COLLAPSED_TEXT_HEIGHT`, fading out, with "Show full message" under it.
 * Clicked, the button opens the text in full and reads "Show less".
 *
 * Whether the text is long is decided when it mounts, before the first
 * paint, so a long message is never painted in full first. It depends on
 * the text's width, so a `ResizeObserver` decides it again each time the
 * text changes size, as when the window is resized. The observer reports
 * after layout and before paint, and its decision is drawn at once with
 * `flushSync`. The open state lives in this component, so a
 * message the virtualized list unmounts is collapsed again when it returns.
 */
function BubbleText({ children }: { readonly children: ReactNode }): JSX.Element {
  const textRef = useRef<HTMLDivElement>(null);
  const [long, setLong] = useState(false);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const text = textRef.current!;
    // The text's `scrollHeight` is the height of all of it, collapsed or not.
    // The first decision is made here, before the first paint, and not in the
    // observer's first report: collapsing the text inside that report resizes
    // what it reports on, so Chromium reports a resize loop and the list's
    // own observers learn the new heights a frame late.
    setLong(text.scrollHeight > COLLAPSE_ABOVE_HEIGHT);
    const observer = new ResizeObserver(() => {
      flushSync(() => setLong(text.scrollHeight > COLLAPSE_ABOVE_HEIGHT));
    });
    observer.observe(text);
    return () => observer.disconnect();
  }, []);
  const collapsed = long && !open;
  return (
    <>
      <div
        ref={textRef}
        className="bubble-text"
        data-collapsed={collapsed ? "" : undefined}
        style={collapsed ? { maxHeight: COLLAPSED_TEXT_HEIGHT } : undefined}
        onFocus={(event) => {
          // A link or a code block's button below the cut can still take the
          // keyboard focus, and the browser then scrolls the clipped text to
          // show it, which hides the start of the message while the bubble
          // reads as collapsed. So focus that arrives by keyboard opens the
          // bubble, as "Show full message" does, and the focused control is
          // brought into view in the opened text. A click does not open it:
          // the reader only clicked what the cut left visible.
          if (!collapsed || !event.target.matches(":focus-visible")) return;
          flushSync(() => setOpen(true));
          event.currentTarget.scrollTop = 0;
          event.target.scrollIntoView({ block: "nearest" });
        }}
      >
        {children}
      </div>
      {long ? (
        <button
          type="button"
          className="bubble-toggle"
          {...HOLDS_PLACE_PROPS}
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {open ? "Show less" : "Show full message"}
        </button>
      ) : null}
    </>
  );
}

/**
 * Renders the button under a message that copies `text`, the message as it
 * was written: its Markdown, its line breaks and its `$name` Skill References,
 * also the part a collapsed bubble hides. Pasted into the composer, the
 * references become chips again.
 *
 * For a moment after a click the button shows a check mark and reads
 * "Copied", or reads "Copy failed" when the browser refused, so the user
 * knows to select the text by hand.
 */
function MessageCopyButton({ text }: { readonly text: string }): JSX.Element {
  const { result, copy } = useCopyResult();
  const label =
    result === "copied" ? "Copied" : result === "failed" ? "Copy failed" : "Copy message";
  return (
    <button
      type="button"
      className="icon-btn icon-btn--sm bubble-copy"
      aria-label={label}
      title={label}
      data-result={result}
      onClick={() => {
        copy(text);
      }}
    >
      {result === "copied" ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
    </button>
  );
}

/** The skills of a message that used none. One shared array, so the bubble's props do not change. */
const NO_SKILLS: readonly string[] = [];

/**
 * Renders the text of a message that translated skills as markdown, with a
 * chip for each `$name` in `skills`. It is a component of its own because
 * only a message with skills reads the session's skills, and a hook cannot
 * be called on a condition.
 *
 * It reads the session's skills here, once for the message and not once per
 * chip, and passes them to the chips for their hover cards. While the read
 * is under way, or if it fails, the chips are drawn with no card.
 *
 * The runner's names are keyed by their text, because the transcript builds
 * a new array of them each time it is grouped again, and a new set would
 * make the markdown parse the message again.
 */
function SkillMessageText({
  sessionId,
  text,
  skills,
  embeddedHtml,
}: {
  readonly sessionId: string;
  readonly text: string;
  readonly skills: readonly string[];
  readonly embeddedHtml: boolean;
}): JSX.Element {
  const skillsByName = useSessionSkills(sessionId);
  const skillsKey = skills.join("\n");
  // The set is rebuilt only when the names change, not when `skills` is a new
  // array of the same names. A skill name holds no line break.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const skillNames = useMemo(() => new Set(skills), [skillsKey]);
  return (
    <Markdown
      text={text}
      breaks
      embeddedHtml={embeddedHtml}
      skillNames={skillNames}
      skillsByName={skillsByName}
    />
  );
}

/** Returns `artifact` as one text, which tells two artifact lines apart. */
const formatArtifactLine = (artifact: ArtifactContextLine | undefined): string | undefined =>
  artifact && `${artifact.artifactId}@${String(artifact.revision)} ${artifact.title}`;

/**
 * Checks whether a message's props are the same as before, for `memo`. Props
 * are compared one by one, except two that the transcript builds again each
 * time it groups its rows: the context block (read out of the message's text)
 * counts as the same when its text is, the artifact that sent it when its
 * line is, and the attachments when their ids are.
 */
export const hasSameMessageProps = <
  Props extends {
    readonly context?: PromptContextBlock | undefined;
    readonly review?: ReviewContextBlock | undefined;
    readonly artifact?: ArtifactContextLine | undefined;
    readonly attachments: readonly Attachment[];
  },
>(
  previous: Props,
  next: Props,
): boolean => {
  for (const key of new Set([...Object.keys(previous), ...Object.keys(next)])) {
    const isSame =
      key === "context"
        ? previous.context?.text === next.context?.text
        : key === "review"
          ? previous.review?.text === next.review?.text
          : key === "artifact"
            ? formatArtifactLine(previous.artifact) === formatArtifactLine(next.artifact)
            : key === "attachments"
              ? previous.attachments.length === next.attachments.length &&
                previous.attachments.every(
                  (attachment, index) => attachment.id === next.attachments[index]?.id,
                )
              : Object.is(previous[key as keyof Props], next[key as keyof Props]);
    if (!isSame) return false;
  }
  return true;
};

/**
 * Renders a message sent into the session: the images sent with it, then
 * the bubble, as markdown with its line breaks kept, and its time under it,
 * with a button before the time that copies the message (`MessageCopyButton`).
 * What the user typed shows HTML tags as typed: `<b>x</b>` reads `<b>x</b>`,
 * not a bold x. A message another agent sent is markdown with embedded HTML,
 * as an agent's own message is.
 * `skills` are the names the runner translated for the harness. Each `$name`
 * in the text that is in the list is drawn as a chip, and the hover card of the
 * chip comes from the skills of session `sessionId`, which a message with
 * skills must be given. Any other `$name` stays text.
 * Text taller than 10 lines is collapsed, with a button that shows it in
 * full (`BubbleText`).
 * `text` is the user's words. When the message carried a `context` block, the
 * things it names hang under the bubble as live cards, with the block folded
 * under them (`MessageContext`), and the message is 88% of the column.
 * When it carried Review Comments, `review` folds them under the bubble
 * (`ReviewFold`), and the message is 88% of the column too.
 * A message an artifact's page sent reads "From" and the artifact's title
 * above the bubble (`artifact`), the title it had when it sent.
 * A message sent with images and no text draws no bubble. A message steered
 * into the running turn reads "Steered" before its time. A message still on
 * its way into the session reads "Sending…" in place of its time, and one
 * that was never sent reads "Not sent".
 *
 * `sender` is left out for a message the user sent. For a message another
 * session's agent sent, it is how to show that agent: a chip with its face
 * and name above the bubble, and the bubble tinted in its hue. The message is
 * then a group named "Message from" and the agent's name, so a screen reader
 * never takes it for the user's. While the agent is still being read,
 * `sender` is `"loading"`: the chip's row is held empty, so the bubble does
 * not move when the name arrives, and nothing names a sender that may be
 * wrong.
 */
export const UserMessage = memo(function UserMessage({
  text,
  context,
  review,
  artifact,
  attachments,
  at,
  timezone,
  today,
  steered: steeredProp,
  sending: sendingProp,
  unsent,
  sender,
  skills: skillsProp,
  sessionId,
}: {
  readonly text: string;
  readonly context?: PromptContextBlock | undefined;
  readonly review?: ReviewContextBlock | undefined;
  readonly artifact?: ArtifactContextLine | undefined;
  readonly attachments: readonly Attachment[];
  readonly at: string;
  readonly timezone: string;
  readonly today: number;
  readonly steered?: boolean;
  readonly sending?: boolean;
  readonly unsent?: boolean | undefined;
  readonly sender?: SenderReading | "loading";
  readonly skills?: readonly string[];
  readonly sessionId?: string;
}): JSX.Element {
  const steered = steeredProp ?? false;
  const sending = sendingProp ?? false;
  const skills = skillsProp ?? NO_SKILLS;
  const time = formatBlockTime(at, timezone, today);
  const agent = sender === undefined || sender === "loading" ? undefined : sender;
  return (
    <div
      className={
        (agent === undefined ? "msg--me" : "msg--me msg--agent") +
        (context === undefined && review === undefined ? "" : " msg--context")
      }
      style={agent === undefined ? undefined : buildHueStyle(buildSenderLook(agent).hue)}
      role={agent === undefined ? undefined : "group"}
      aria-label={agent === undefined ? undefined : `Message from ${agent.label}`}
    >
      <div>
        {sender === undefined ? null : (
          <div className="msg-sender">
            {agent === undefined ? <SenderChipPlaceholder /> : <SenderChip sender={agent} />}
          </div>
        )}
        {artifact === undefined ? null : (
          <div className="msg-from">
            <PaletteIcon size={12} />
            From {artifact.title}
          </div>
        )}
        {attachments.length === 0 ? null : <SentImages attachments={attachments} />}
        {text === "" ? null : (
          <div className="bubble">
            <BubbleText>
              {skills.length === 0 || sessionId === undefined ? (
                <Markdown text={text} breaks embeddedHtml={sender !== undefined} />
              ) : (
                <SkillMessageText
                  sessionId={sessionId}
                  text={text}
                  skills={skills}
                  embeddedHtml={sender !== undefined}
                />
              )}
            </BubbleText>
          </div>
        )}
        {context === undefined ? null : <MessageContext context={context} />}
        {review === undefined ? null : <ReviewFold review={review} />}
        <div className="bubble-meta">
          {text === "" ? null : <MessageCopyButton text={text} />}
          {unsent === true
            ? "Not sent"
            : sending
              ? "Sending…"
              : steered
                ? time === undefined
                  ? "Steered"
                  : `Steered · ${time}`
                : time}
        </div>
      </div>
    </div>
  );
}, hasSameMessageProps);

/**
 * Renders the text of a message the agent is still writing: its finished
 * paragraphs as markdown, then the paragraph being written as plain text.
 * `storedText` is the text the transcript's rows hold.
 *
 * The live hook paints the paragraph being written, from the stored text and
 * the tail that streamed in after it, and hands the message each paragraph
 * that finishes. A paragraph is drawn as markdown only once it has finished,
 * because the text arrives cut anywhere: rows every 4 KB, even inside a word,
 * and tokens even inside a code block. Markdown drawn from a cut would end
 * its paragraph at the cut.
 */
export function OpenMessageText({
  itemId,
  storedText,
  attachOpenParagraph,
}: {
  readonly itemId: string;
  readonly storedText: string;
  readonly attachOpenParagraph: AttachOpenParagraph;
}): JSX.Element {
  const [settledText, setSettledText] = useState(() => splitStreamingText(storedText).settled);
  return (
    <>
      <Markdown text={settledText} />
      {/* The live hook writes this paragraph's text; React keeps the element empty. */}
      <p
        className="streaming"
        ref={(element) =>
          attachOpenParagraph(element, {
            itemId,
            storedText,
            settledText,
            onSettle: setSettledText,
          })
        }
      />
    </>
  );
}
