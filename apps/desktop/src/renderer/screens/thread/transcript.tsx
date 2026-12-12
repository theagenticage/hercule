/**
 * One agent's transcript, the session's own agent's or a subagent's: the
 * blocks `buildThreadBlocks` returns, in the region "Transcript", virtualized,
 * opening at the bottom and following new content while the reader is there.
 *
 * Only the blocks in and near the visible part are mounted. Each mounted block
 * is measured (`measureElement`), and an empty spacer stands in for the
 * blocks above and below that are not mounted. The mounted blocks sit in
 * normal flow, as the sidebar's rows do, rather than each at its own `top`:
 * when the streaming tail grows the last block, the column grows with it in
 * the same layout, so the transcript follows in the frame that drew the text,
 * without waiting for React to render.
 *
 * While the reader is at the bottom, a script keeps the view there: the
 * browser's scroll anchoring is off (see ../session/transcript.css). On macOS
 * the thin overlay scroll bar therefore shows while a reply streams at the
 * bottom. What the transcript shares with an assistant's Conversation, the
 * virtualizer and the rules for who keeps the view, is in
 * ../session/message-list.
 *
 * The transcript is not a live region: the agent's streaming text would flood
 * a screen reader.
 */
import {
  Suspense,
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
  type Ref,
} from "react";
import {
  resolveBrowserTimezone,
  type Pose,
  type ThreadBlock,
  type ThreadItem,
} from "@hercule/client-core";
import { buildLook } from "../../faces";
import { HEADER_CLEARANCE, useMessageList, type MessageJump } from "../session/message-list";
import { UserMessage } from "../session/messages";
import { useStartOfToday } from "../session/start-of-today";
import type { AttachOpenParagraph } from "../session/use-session-live";
import { AgentSentMessage } from "./agent-sent-message";
import {
  AgentMessage,
  PendingLine,
  RuntimeNote,
  TurnEnding,
  WaitingNote,
  WorkDivider,
} from "./blocks";
import { LazyMcpWarningLine } from "./lazy-mcp-warning-line";

/**
 * The attribute the embedded layout puts on the item that holds the user's
 * first message. The start-thread dialog reads it to lift that message from
 * where the composer was. The page layout never sets it.
 */
export const FIRST_MESSAGE_ATTRIBUTE = "data-first-message";

/** The space between two blocks: the book's `.tx { gap: 22px }`. Each block but the first includes it. */
const BLOCK_GAP = 22;

/**
 * The open keys a collapsed work stretch is passed: one set that never
 * changes, so opening a row in another stretch does not draw it again.
 */
const NO_OPEN_KEYS: ReadonlySet<string> = new Set();

/** Roughly how tall `lead` is before it is measured, in CSS pixels. */
const LEAD_HEIGHT_ESTIMATE = 110;

/** Roughly how tall one spawn line is before it is measured: the line's 30px and the 2px between lines. */
const SPAWN_LINE_HEIGHT_ESTIMATE = 32;

/** Roughly how many characters fit on one line of an agent message, and of a user's bubble. */
const AGENT_CHARS_PER_LINE = 100;
const USER_CHARS_PER_LINE = 80;

/** Roughly how many characters fit on one line of a warning, a runtime notice or an error: 12px text, beside its dot or icon. */
const NOTE_CHARS_PER_LINE = 110;

/** The height of one line of an agent message, in CSS pixels: 14px text at a line height of 1.6. */
const AGENT_LINE_HEIGHT = 22.4;
/** The height of one line of a user's bubble, in CSS pixels: 14px text at a line height of 1.55. */
const USER_LINE_HEIGHT = 21.7;
/**
 * The height one row of images adds above a user's bubble, in CSS pixels: a
 * 210px tile at 4:3, then the 8px gap or margin under it.
 */
const SENT_IMAGE_ROW_HEIGHT = 166;
/**
 * The height one row of context cards adds under a user's bubble, in CSS
 * pixels: a card (10px padding, the source line, two title lines, the status
 * line, and the gaps between them), then the 8px gap above it.
 */
const CONTEXT_CARD_ROW_HEIGHT = 104;
/**
 * The height the fold "Context sent with it" adds under the cards, folded, in
 * CSS pixels: its 24px button and the 8px gap above it. The fold "Review · N
 * comments" adds the same.
 */
const CONTEXT_FOLD_HEIGHT = 32;
/** The height "From <artifact>" adds above a bubble an artifact's page sent, in CSS pixels: its 18px row and the 4px under it. */
const FROM_ROW_HEIGHT = 22;
/** The height the sender's chip adds above a bubble another agent sent, in CSS pixels: its 18px row and the 4px under it. */
const SENDER_ROW_HEIGHT = 22;

/**
 * Estimates a block's height before it is measured, from the book's
 * measurements: the lines of text, a meta line 20.4px with its margin, a
 * divider or a note 17.4px (a warning, a runtime notice or an error, 17.4px a line), a
 * bubble's padding and time 40px, and the spawn lines under a divider. Only
 * blocks that were never mounted use the estimate.
 */
const estimateBlockHeight = (block: ThreadBlock): number => {
  switch (block.kind) {
    case "user":
      return (
        40 +
        USER_LINE_HEIGHT * Math.max(1, Math.ceil(block.text.length / USER_CHARS_PER_LINE)) +
        SENT_IMAGE_ROW_HEIGHT * Math.ceil(block.attachments.length / 2) +
        (block.context === undefined
          ? 0
          : CONTEXT_CARD_ROW_HEIGHT * Math.ceil(block.context.things.length / 2) +
            CONTEXT_FOLD_HEIGHT) +
        (block.review === undefined ? 0 : CONTEXT_FOLD_HEIGHT) +
        (block.senderSessionId === undefined ? 0 : SENDER_ROW_HEIGHT) +
        (block.artifact === undefined ? 0 : FROM_ROW_HEIGHT)
      );
    case "agent":
      return (
        20.4 + AGENT_LINE_HEIGHT * Math.max(1, Math.ceil(block.text.length / AGENT_CHARS_PER_LINE))
      );
    case "pending":
      return 17.4;
    case "work": {
      // The divider, then a spawn line per subagent the stretch started. The
      // lines sit in the divider's item, so the block gap above them is a
      // margin. A subagent whose record is not read yet draws no line, so
      // such a stretch is estimated a little tall.
      const spawned = block.items.filter((item) => item.kind === "subagent").length;
      return spawned === 0 ? 17.4 : 17.4 + BLOCK_GAP + SPAWN_LINE_HEIGHT_ESTIMATE * spawned;
    }
    case "ending":
    case "waiting":
      return 17.4;
    case "warning":
    case "runtime-notice":
    case "error":
      return 17.4 * Math.max(1, Math.ceil(block.message.length / NOTE_CHARS_PER_LINE));
  }
};

/** What the thread screen can ask of the transcript. */
export interface TranscriptHandle {
  /** Scrolls to the bottom at once, and follows new content from there. */
  readonly scrollToBottom: () => void;
}

/**
 * Renders one agent's transcript.
 *
 * - `sessionId` is the session whose skills the chips in the user's messages
 *   take their hover cards from.
 * - `faceSeed` seeds the agent's face: the session id for the session's own
 *   agent, `<sessionId>:<subagentId>` for a subagent.
 * - `blocks` are the agent's blocks in reading order.
 * - `pose` is the agent's pose, drawn on the block that holds the working face.
 * - `describeAgent` returns the start of an agent message's meta line, such
 *   as "Claude Code · Opus 5.5", for the model slug the message ran on.
 * - `attachOpenParagraph` attaches the element an open message's paragraph
 *   being written is painted into.
 * - `composerStack` and `onBottomChange` are as `useMessageList` takes
 *   them. The transcript opens at the bottom.
 * - `jump`, when set, opens the transcript at a block instead of the bottom:
 *   `position` identifies the jump, and `index` is the block's index among
 *   the transcript's items (the lead, when there is one, is item 0 and the
 *   blocks follow it), `"waiting"` while no block draws the row yet, or
 *   `"none"` when none ever will. `onJumped` is called when the jump is over. See `useMessageList`. The block the jump landed on carries
 *   `data-landed` for a moment, which thread.css draws.
 * - `lead`, when set, is drawn above the first block, and scrolls with the
 *   blocks.
 * - `renderSpawnLines`, when set, returns what is drawn under a work
 *   stretch's divider for the stretch's `items`: the spawn lines of the
 *   subagents it started. `onScreen` is true while the stretch is in the
 *   visible part of the transcript.
 * - `layout` is "page" (the default) for a transcript that fills a page,
 *   with the floating header's clearance above the first block and room
 *   for the composer below the last. "embedded" is for a transcript in a
 *   box of its own, such as a dialog: the blocks start at the box's top
 *   edge, end at its bottom edge, and fill its width. The box gives the
 *   transcript its height, and the transcript scrolls inside it.
 * - `ref` receives a `TranscriptHandle`.
 */
export function Transcript({
  sessionId,
  faceSeed,
  blocks,
  pose,
  describeAgent,
  attachOpenParagraph,
  composerStack,
  onBottomChange,
  jump,
  onJumped,
  lead,
  renderSpawnLines,
  layout: layoutProp,
  ref,
}: {
  readonly sessionId: string;
  readonly faceSeed: string;
  readonly blocks: readonly ThreadBlock[];
  readonly pose: Pose;
  readonly describeAgent: (model: string) => string;
  readonly attachOpenParagraph: AttachOpenParagraph;
  readonly composerStack: HTMLElement | null;
  readonly onBottomChange: (atBottom: boolean) => void;
  readonly jump?: MessageJump | undefined;
  readonly onJumped?: (() => void) | undefined;
  readonly lead?: ReactNode;
  readonly renderSpawnLines?: (items: readonly ThreadItem[], onScreen: boolean) => ReactNode;
  readonly layout?: "page" | "embedded";
  readonly ref?: Ref<TranscriptHandle>;
}): JSX.Element {
  "use no memo";
  // The React Compiler would memoize what this component reads from the
  // virtualizer, such as the virtual items. The virtualizer is one object
  // that changes inside while its identity stays the same, so the compiler
  // would keep showing stale items. The compiler already skips the hook that
  // creates the virtualizer, but not this component, so it is opted out by
  // hand.
  const layout = layoutProp ?? "page";
  const [timezone] = useState(() => resolveBrowserTimezone());
  const today = useStartOfToday();
  // The keys of the work stretches, and of the rows inside them, that the
  // reader opened. They are kept here rather than in each divider, so a
  // stretch and its rows stay open when they scroll out of the mounted range
  // and back.
  const [openKeys, setOpenKeys] = useState<ReadonlySet<string>>(() => new Set());
  /** The first block drawn at the last commit, and where it started in the column. */
  const firstBlockRef = useRef<{ readonly key: string; readonly start: number } | null>(null);

  const toggleOpen = useCallback((key: string) => {
    setOpenKeys((keys) => {
      const next = new Set(keys);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }, []);

  // The React Compiler does not memoize this component (see the directive
  // above). These callbacks are memoized by hand: the virtualizer measures
  // the blocks again whenever `getItemKey` changes.
  // `lead`, when set, is the virtualizer's item 0, and the blocks follow it.
  // The virtualizer asks only for indexes below `count`, which is
  // `blocks.length` plus the lead.
  const clearance = layout === "page" ? HEADER_CLEARANCE : 0;
  const leadCount = lead === undefined ? 0 : 1;
  const getItemKey = useCallback(
    (index: number) => (index < leadCount ? "lead" : blocks[index - leadCount]!.key),
    [blocks, leadCount],
  );
  const estimateSize = useCallback(
    (index: number) =>
      index < leadCount
        ? LEAD_HEIGHT_ESTIMATE
        : (index === 0 ? 0 : BLOCK_GAP) + estimateBlockHeight(blocks[index - leadCount]!),
    [blocks, leadCount],
  );

  const {
    virtualizer,
    scrollRef,
    columnRef,
    showsScrollbar,
    noteScroll,
    scrollToBottom,
    keepReadingPlace,
    landed,
  } = useMessageList({
    count: blocks.length + leadCount,
    estimateSize,
    getItemKey,
    scrollMargin: clearance,
    composerStack,
    onBottomChange,
    jump,
    onJumped,
  });

  // Runs before the browser paints, so a reader above the bottom never sees
  // the view jump when a thread that opened with its latest turns gets its
  // earlier turns above them: the view moves down by as much as the block
  // that was first moved. A reader at the bottom is kept there by the
  // observer in `useMessageList`, so `keepReadingPlace` does nothing then.
  // The added blocks start at their estimated heights; when they are
  // measured, the virtualizer moves a reading view by the difference itself,
  // because they sit above it.
  useLayoutEffect(() => {
    // The blocks this commit mounted are measured by now, but the cached
    // starts hold their estimated heights until the virtualizer works them
    // out again, which reading its total size does. With the estimates, the
    // view would land short by however much taller the blocks drawn at the
    // old place came out.
    virtualizer.getTotalSize();
    const measurements = virtualizer.measurementsCache;
    const previous = firstBlockRef.current;
    const first = blocks[0];
    if (previous !== null && previous.key !== first?.key) {
      const index = blocks.findIndex((block) => block.key === previous.key);
      const moved = index === -1 ? undefined : measurements[leadCount + index];
      if (moved !== undefined) keepReadingPlace(moved.start - previous.start);
    }
    const start = measurements[leadCount]?.start;
    firstBlockRef.current =
      first === undefined || start === undefined ? null : { key: first.key, start };
  });

  useImperativeHandle(ref, () => ({ scrollToBottom }));

  /** Returns the element that draws `block`. */
  const renderBlock = (block: ThreadBlock, onScreen: boolean): JSX.Element => {
    switch (block.kind) {
      case "user":
        return block.senderSessionId === undefined ? (
          <UserMessage
            text={block.text}
            context={block.context}
            review={block.review}
            artifact={block.artifact}
            attachments={block.attachments}
            at={block.at}
            timezone={timezone}
            today={today}
            steered={block.steered}
            sending={block.sending === true}
            skills={block.skills}
            sessionId={sessionId}
          />
        ) : (
          <AgentSentMessage
            senderSessionId={block.senderSessionId}
            text={block.text}
            context={block.context}
            review={block.review}
            attachments={block.attachments}
            at={block.at}
            timezone={timezone}
            today={today}
            steered={block.steered}
            sending={block.sending === true}
            skills={block.skills}
            sessionId={sessionId}
          />
        );
      case "agent":
        return (
          <AgentMessage
            look={buildLook(faceSeed)}
            itemId={block.itemId}
            agent={describeAgent(block.model)}
            text={block.text}
            startedAt={block.startedAt}
            timezone={timezone}
            today={today}
            pose={block.live ? pose : "idle"}
            open={block.open}
            attachOpenParagraph={attachOpenParagraph}
          />
        );
      case "pending":
        return <PendingLine since={block.since} onScreen={onScreen} />;
      case "work":
        return (
          <>
            <WorkDivider
              block={block}
              onScreen={onScreen}
              openKeys={openKeys.has(block.key) ? openKeys : NO_OPEN_KEYS}
              onToggle={toggleOpen}
              timezone={timezone}
              today={today}
            />
            {renderSpawnLines?.(block.items, onScreen)}
          </>
        );
      case "ending":
        return <TurnEnding block={block} />;
      case "waiting":
        return (
          <WaitingNote
            openedAt={block.openedAt}
            timezone={timezone}
            today={today}
            onScreen={onScreen}
          />
        );
      case "warning":
      case "runtime-notice":
      case "error": {
        const note = (
          <RuntimeNote
            kind={block.kind}
            message={block.message}
            at={block.at}
            timezone={timezone}
            today={today}
          />
        );
        // A warning about MCP servers carries the buttons that fix them. Its code loads the
        // first time one is drawn, and the line is the plain warning until then.
        return block.kind === "warning" && block.mcpServers !== undefined ? (
          <Suspense fallback={note}>
            <LazyMcpWarningLine
              entries={block.mcpServers}
              message={block.message}
              at={block.at}
              timezone={timezone}
              today={today}
            />
          </Suspense>
        ) : (
          note
        );
      }
    }
  };

  const virtualItems = virtualizer.getVirtualItems();
  // The visible part of the transcript, without the overscan. Read after
  // `getVirtualItems`, which computes it.
  const visible = virtualizer.range;
  const first = virtualItems[0];
  const last = virtualItems.at(-1);
  const end = clearance + virtualizer.getTotalSize();
  // Only the embedded layout marks the first message (see FIRST_MESSAGE_ATTRIBUTE).
  const firstUserBlock = layout === "embedded" ? blocks.findIndex((b) => b.kind === "user") : -1;
  const firstMessageIndex = firstUserBlock === -1 ? -1 : leadCount + firstUserBlock;

  return (
    <section
      ref={scrollRef}
      className={showsScrollbar ? "transcript has-scrollbar" : "transcript"}
      aria-label="Transcript"
      onScroll={noteScroll}
    >
      <div ref={columnRef} className={layout === "page" ? "column tx" : "column tx tx-embedded"}>
        {first === undefined || first.start <= clearance ? null : (
          <div style={{ height: first.start - clearance }} />
        )}
        {virtualItems.map(({ index, key }) => (
          <div
            key={key}
            ref={virtualizer.measureElement}
            data-index={index}
            data-landed={landed === key ? "" : undefined}
            {...(index === firstMessageIndex ? { [FIRST_MESSAGE_ATTRIBUTE]: "" } : {})}
            className="tx-item"
          >
            {index < leadCount
              ? lead
              : renderBlock(
                  blocks[index - leadCount]!,
                  visible !== null && index >= visible.startIndex && index <= visible.endIndex,
                )}
          </div>
        ))}
        {last === undefined || last.end >= end ? null : <div style={{ height: end - last.end }} />}
      </div>
    </section>
  );
}
