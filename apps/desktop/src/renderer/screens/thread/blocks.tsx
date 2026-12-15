/**
 * The blocks of the thread's transcript that only a thread draws, one
 * component per kind of `ThreadBlock`, drawn as the Bureau book's session
 * page draws them. The pieces a message is made of, which an assistant's
 * Conversation draws too, are in `../session/messages`.
 *
 * Every block is presentational, apart from the finished paragraphs an open
 * message keeps and the shared age clock that `PendingLine`, `WorkDivider`
 * and `WaitingNote` read. Every block is `memo`: the transcript draws again each
 * time its visible range changes, and a block whose props did not change is
 * skipped. The props are the block from `buildThreadBlocks`, `Look`s from
 * `buildLook`, which returns the same object for the same seed, and plain
 * values.
 *
 * A block stays the same object while what it holds does not change, unless
 * a block before it appears or disappears: `AgentPage` builds the blocks in
 * the transcript query's `select`, and Query returns the previous block when
 * the new one in the same place is equal to it.
 *
 * Times are drawn by `formatMessageTime` against `today`, the start of the
 * current day, so every block draws again when the day changes and "09:04"
 * becomes "4 Sep 09:04".
 */
import { Fragment, memo, type JSX, type ReactNode } from "react";
import {
  buildWorkRows,
  describeMessageMeta,
  describePending,
  describeTurnEnding,
  describeWaitingNote,
  describeWorkStretch,
  findWorkClockStart,
  MAX_UNBROKEN_CODE_WORD,
  splitCodeSpans,
  summarizeWork,
  type EndingBlock,
  type Pose,
  type WorkBlock,
} from "@hercule/client-core";
import { useAgeLabel, useDurationText } from "../../app/age-clock";
import { ChevronRightIcon } from "../../icons/chevron-right";
import { InfoIcon } from "../../icons/info";
import type { Look } from "../../faces";
import { Mark } from "../../marks";
import { Markdown } from "../session/markdown";
import { AgentFace, formatBlockTime, OpenMessageText } from "../session/messages";
import type { AttachOpenParagraph } from "../session/use-session-live";
import { ReasoningText, WorkRowList } from "./work-rows";

/**
 * Renders a message the agent wrote: the face, then the meta line "Claude
 * Code · Opus 5.5 · 09:04", then the text as markdown.
 *
 * - `look` is the face's look, from `buildLook`.
 * - `agent` is the first part of the meta line, before the time: the
 *   harness and the model.
 * - `pose` is the face's pose: the session's pose while this message holds
 *   the working face, else `idle`.
 * - `text` is the text the transcript's rows hold. While the message is
 *   `open`, the agent is still writing it: see `OpenMessageText`.
 *
 * An open message has no text until its first word streams in, and a face
 * and meta line with no text beside them would look like a response that
 * has started. So until then the row is hidden and a "Writing…" line stands
 * in its place. Both switch on the paragraph being written: the live hook
 * fills it outside React, so only the stylesheet can see the first word land
 * (see `.msg-pending` in thread.css).
 */
export const AgentMessage = memo(function AgentMessage({
  look,
  itemId,
  agent,
  text,
  startedAt,
  timezone,
  today,
  pose,
  open,
  attachOpenParagraph,
}: {
  readonly look: Look;
  readonly itemId: string;
  readonly agent: string;
  readonly text: string;
  readonly startedAt: string;
  readonly timezone: string;
  readonly today: number;
  readonly pose: Pose;
  readonly open: boolean;
  readonly attachOpenParagraph: AttachOpenParagraph;
}): JSX.Element {
  const meta = describeMessageMeta(agent, formatBlockTime(startedAt, timezone, today));
  return (
    <>
      {open ? (
        <PendingNote label="Writing…" announcement="Writing" className="msg-pending" />
      ) : null}
      <div className="msg">
        <AgentFace look={look} pose={pose} />
        <div className="msg-body">
          <div className="msg-meta">{meta}</div>
          {open ? (
            <OpenMessageText
              itemId={itemId}
              storedText={text}
              attachOpenParagraph={attachOpenParagraph}
            />
          ) : (
            <Markdown text={text} />
          )}
        </div>
      </div>
    </>
  );
});

/**
 * Renders a status line in the divider's drawing: `label` on screen, and
 * `announcement` to a screen reader. The two differ because the label may
 * count up every second, and a live region would read each change out; the
 * announcement changes only when the state does. `className` adds to the
 * divider's own class.
 */
function PendingNote({
  label,
  announcement,
  className,
}: {
  readonly label: string;
  readonly announcement: string;
  readonly className?: string;
}): JSX.Element {
  return (
    <div className={className === undefined ? "worked" : `worked ${className}`} role="status">
      <b aria-hidden="true">{label}</b>
      <span className="visually-hidden">{announcement}</span>
    </div>
  );
}

/**
 * Renders the status line at the bottom of a running turn that has drawn
 * nothing yet: "Working for 12s", counted from `since`, or "Starting…" while
 * `since` is `null` because no turn has started. It stands where an agent
 * message will be, in the divider's drawing, so the thread never shows an
 * agent row with no text. The agent's face is drawn only beside text,
 * because the first thing the agent does may be a tool call, not a message.
 *
 * The count runs on the age clock while the line is `onScreen`.
 */
export const PendingLine = memo(function PendingLine({
  since,
  onScreen,
}: {
  readonly since: string | null;
  readonly onScreen: boolean;
}): JSX.Element {
  const label = useDurationText(since ?? "", since !== null && onScreen, (now) =>
    describePending(since, now),
  );
  return <PendingNote label={label} announcement={since === null ? "Starting" : "Working"} />;
});

/**
 * Renders a work stretch's divider: "Worked for 2m 14s ›" and the summary,
 * such as "ran 2 commands", as a button that expands the stretch's rows
 * below it (see `WorkRowList`).
 *
 * A stretch that still runs reads "Working for 12s ›" and counts on the age
 * clock while it is `onScreen`. `openKeys` holds the keys of the open
 * stretches and rows, and `onToggle` opens or closes the one with the key it
 * is passed. Both belong to the transcript, so a stretch and its rows stay
 * open while they scroll out of the mounted range and back.
 *
 * The rows are built only while the stretch is expanded, so a collapsed
 * stretch does no work for them.
 *
 * A stretch of reasoning alone (`WorkBlock.reasoningOnly`) reads "Thought
 * for 4s ›" once it ended, and opens straight to what the agent thought, with
 * no "Thought" row in between: the row would only repeat the divider.
 *
 * The button's name is its whole text, the summary included, with commas
 * where the book puts a gap and without the chevron, which a screen reader
 * would read out as a symbol.
 */
export const WorkDivider = memo(function WorkDivider({
  block,
  onScreen,
  openKeys,
  onToggle,
  timezone,
  today,
}: {
  readonly block: WorkBlock;
  readonly onScreen: boolean;
  readonly openKeys: ReadonlySet<string>;
  readonly onToggle: (key: string) => void;
  readonly timezone: string;
  readonly today: number;
}): JSX.Element {
  // The clock starts later by the time the turn sat parked, so it wakes when the shown seconds change.
  const label = useDurationText(
    findWorkClockStart(block.startedAt, block.waits),
    block.endedAt === null && onScreen,
    (now) => describeWorkStretch(block, now),
  );
  const summary = summarizeWork(block.items);
  const expanded = openKeys.has(block.key);
  return (
    <>
      <button
        type="button"
        className="worked"
        aria-expanded={expanded}
        aria-label={[label, ...summary].join(", ")}
        onClick={() => {
          onToggle(block.key);
        }}
      >
        {/* Shut, the label and its chevron are one text, as in the book: the
            browser rounds the width of each piece of text on its own, so a
            chevron of its own would move the summary by 1/128 px, which
            changes how its letters are drawn. Open, the chevron is the
            chevron icon turned to point down: the "›" glyph, turned, shrinks
            to a speck. */}
        {expanded ? (
          <b>
            {`${label} `}
            <span className="chevron">
              <ChevronRightIcon size={12} />
            </span>
          </b>
        ) : (
          <b>{`${label} ›`}</b>
        )}
        <span className="tools">
          {summary.map((phrase) => (
            <span key={phrase}>{phrase}</span>
          ))}
        </span>
      </button>
      {!expanded ? null : block.reasoningOnly ? (
        <div className="work-thought">
          <ReasoningText
            parts={block.items.map((item) => ({ key: item.itemId, text: item.reasoningText }))}
          />
        </div>
      ) : (
        <WorkRowList
          rows={buildWorkRows(block.items)}
          openKeys={openKeys}
          onToggle={onToggle}
          timezone={timezone}
          today={today}
        />
      )}
    </>
  );
});

/**
 * Renders the end of a turn that did not complete: "Stopped after 4s",
 * "Failed after 4s" or "Cut short". It is drawn as a divider with nothing to
 * expand, so it has no chevron and is not a button.
 */
export const TurnEnding = memo(function TurnEnding({
  block,
}: {
  readonly block: EndingBlock;
}): JSX.Element {
  return (
    <div className="worked">
      <b>{describeTurnEnding(block)}</b>
    </div>
  );
});

/**
 * Renders the note that the thread waits on the user: "Waiting on you since
 * 09:31 · 10m", from the time the Request opened. The age counts on the age
 * clock while the note is `onScreen`.
 */
export const WaitingNote = memo(function WaitingNote({
  openedAt,
  timezone,
  today,
  onScreen,
}: {
  readonly openedAt: string;
  readonly timezone: string;
  readonly today: number;
  readonly onScreen: boolean;
}): JSX.Element {
  const age = useAgeLabel(openedAt, onScreen);
  return (
    <div className="waiting-note">
      <Mark state="waiting" />
      {describeWaitingNote(formatBlockTime(openedAt, timezone, today), age)}
    </div>
  );
});

/** The kinds of block that `RuntimeNote` draws. */
type RuntimeNoteKind = "warning" | "runtime-notice" | "error";

const RUNTIME_NOTE_CLASS: Record<RuntimeNoteKind, string> = {
  warning: "warning-note",
  "runtime-notice": "runtime-notice-note",
  error: "error-note",
};

/**
 * Renders a note the runner or the harness reported about the
 * agent's work: a marker in the first column, the `message` as the runner wrote
 * it, and its time. The three `kind`s share the layout and differ in colour and
 * marker, so a note of any kind starts its words at the same edge:
 *
 * - `warning` is something like a retried request or an event too large to send
 *   whole. It is quiet, because the work went on: the dot and the message are in
 *   the muted ink, not in tomato, which means something failed. The dot is named
 *   "Warning".
 * - `runtime-notice` is something the harness reported that is neither a warning
 *   nor an error, such as "Conversation was cleared" or "Recalled 3 memories".
 *   It is the warning's neutral sibling, with the 14px info icon in the dot's
 *   column. The icon is named "Notice".
 * - `error` is a session that could not start, such as one whose skill could not
 *   be loaded, or a turn that failed, such as one whose context window is full.
 *   It is drawn in the failure colours: the book's tomato dot, the message in the
 *   failure ink, and the time in the muted ink. The dot is named "Error".
 *
 * The marker is named so a screen reader says what kind of note this is.
 *
 * `failing` draws the note in the failure colours whatever its kind, as an
 * `error` is drawn, while the marker keeps the kind's name: a warning the user
 * must act on. `actions`, such as the buttons that fix what the note says,
 * are drawn after the message and before the time.
 *
 * A command the runner wrote between backticks, such as the one that installs a missing
 * harness, is drawn as inline code in a note of any kind. A word of the command stays
 * whole, so the command wraps only at its spaces, never inside a flag or an id. A word
 * too long to always fit a line, such as a path, is left as plain text in the code, so it
 * breaks anywhere and the chip covers every line of it.
 */
export const RuntimeNote = memo(function RuntimeNote({
  kind,
  message,
  at,
  timezone,
  today,
  failing,
  actions,
}: {
  readonly kind: RuntimeNoteKind;
  readonly message: string;
  readonly at: string;
  readonly timezone: string;
  readonly today: number;
  readonly failing?: boolean | undefined;
  readonly actions?: ReactNode;
}): JSX.Element {
  const time = formatBlockTime(at, timezone, today);
  return (
    <div className={failing === true ? RUNTIME_NOTE_CLASS.error : RUNTIME_NOTE_CLASS[kind]}>
      {kind === "runtime-notice" ? (
        <span className="runtime-notice-icon" role="img" aria-label="Notice">
          <InfoIcon size={14} />
        </span>
      ) : (
        <i className="dot" role="img" aria-label={kind === "warning" ? "Warning" : "Error"} />
      )}
      <p>
        {splitCodeSpans(message).map((part, index) =>
          part.kind === "code" ? (
            <code key={index}>
              {part.text.split(" ").map((word, wordIndex) => (
                <Fragment key={wordIndex}>
                  {wordIndex === 0 ? null : " "}
                  {word.length <= MAX_UNBROKEN_CODE_WORD ? (
                    <span className="code-word">{word}</span>
                  ) : (
                    word
                  )}
                </Fragment>
              ))}
            </code>
          ) : (
            part.text
          ),
        )}
        {actions === undefined ? null : <span className="note-actions">{actions}</span>}
        {time === undefined ? null : <span className="time">{time}</span>}
      </p>
    </div>
  );
});
