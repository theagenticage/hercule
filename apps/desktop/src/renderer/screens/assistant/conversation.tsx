/**
 * An assistant's Conversation: the blocks `buildConversationBlocks` returns,
 * in the region "Conversation", virtualized as the thread's transcript is,
 * opening at the bottom and following new content while the reader is there.
 *
 * The messages are read a page at a time, newest first. When the reader
 * scrolls within one screen of the top, the page of messages before them is
 * read and added above. A reader above the bottom has the view moved by the
 * height they add, so the message they were looking at stays where it was;
 * a reader at the bottom stays at the bottom. Who keeps the view in each
 * state is explained in ../session/message-list.
 *
 * When that read fails, the list starts with a line that says why, with a
 * Retry, and keeps every message it holds and the reader's place. Only that
 * Retry reads the page again: scrolling near the top does not.
 *
 * Like the transcript, the Conversation is not a live region: the
 * assistant's streaming text would flood a screen reader.
 */
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type Ref,
} from "react";
import { useSuspenseInfiniteQuery } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import {
  buildConversationBlocks,
  flattenMessagePages,
  hasMessageAfter,
  resolveBrowserTimezone,
  type ConversationBlock,
  type Pose,
} from "@hercule/client-core";
import type { Assistant, Attachment, Session, TranscriptRow } from "@hercule/contract";
import { conversationMessagesQuery } from "../../app/queries";
import { Face, type Look } from "../../faces";
import { HEADER_CLEARANCE, useMessageList } from "../session/message-list";
import { formatBlockTime, UserMessage } from "../session/messages";
import { useStartOfToday } from "../session/start-of-today";
import type { AttachOpenParagraph } from "../session/use-session-live";
import { UNREADABLE_STREAM_MESSAGE } from "../session/unreadable-stream";
import { canReadNextPage, NextPageFailure, type NextPageRead } from "../next-page-read";
import { DayStamp, Notice, OpenReply, StoredReply } from "./conversation-messages";

/**
 * The space between two blocks: the book's `.tx.atx { gap: 20px }`, which
 * assistant.css sets as `--block-gap`. The two must be equal. Every block,
 * the first too, includes it as its top padding, so a block keeps its
 * height when earlier messages are added above it.
 */
const BLOCK_GAP = 20;

/** Where the first block starts in the column, for the virtualizer: the column's top padding. */
const SCROLL_MARGIN = HEADER_CLEARANCE - BLOCK_GAP;

/** Roughly how many characters fit on one line of a reply, and of the owner's bubble. */
const REPLY_CHARS_PER_LINE = 100;
const OWNER_CHARS_PER_LINE = 80;

/** The height of one line of a reply, in CSS pixels: 14px text at a line height of 1.6. */
const REPLY_LINE_HEIGHT = 22.4;
/** The height of one line of the owner's bubble, in CSS pixels: 14px text at a line height of 1.55. */
const OWNER_LINE_HEIGHT = 21.7;
/** A Conversation's owner message is drawn without images: a `ConversationMessage` holds text only. */
const NO_ATTACHMENTS: readonly Attachment[] = [];

/** The height of a day stamp: one line of 11px text, as the book lays it out. */
const STAMP_HEIGHT = 15;
/** The height of the owner's bubble without its lines: its padding and its time, as the thread's estimate. */
const OWNER_FRAME_HEIGHT = 40;
/** The height of a reply's name line with its 2px margin, above the text. */
const REPLY_NAME_HEIGHT = 21.5;
/** The height of the newest notice: the 28px failed face inside 8px of padding above and below. */
const NOTICE_HEIGHT = 44;
/** The height of a notice a message follows: one line of 12px text at the transcript's 1.45 line height, above the 16px failed face. */
const PAST_NOTICE_HEIGHT = 17.4;
/** The height of the reply being written before any text: its name line and the caret's line. */
const OPEN_REPLY_HEIGHT = 43.9;
/** The height of the line that says earlier messages could not be read: the 26px Retry inside 14px of padding above and below. */
const EARLIER_FAILURE_HEIGHT = 54;

/**
 * Estimates the height of the block at `index` in `blocks`, without the gap
 * above it, before it is measured, from the heights above. Only blocks that
 * were never mounted use the estimate.
 */
const estimateBlockHeight = (blocks: readonly ListBlock[], index: number): number => {
  const block = blocks[index]!;
  switch (block.kind) {
    case "stamp":
      return STAMP_HEIGHT;
    case "owner":
      return (
        OWNER_FRAME_HEIGHT +
        OWNER_LINE_HEIGHT * Math.max(1, Math.ceil(block.message.text.length / OWNER_CHARS_PER_LINE))
      );
    case "reply":
      return (
        REPLY_NAME_HEIGHT +
        REPLY_LINE_HEIGHT * Math.max(1, Math.ceil(block.message.text.length / REPLY_CHARS_PER_LINE))
      );
    case "notice":
    case "unreadable-stream":
      return hasMessageAfter(blocks, index) ? PAST_NOTICE_HEIGHT : NOTICE_HEIGHT;
    case "open-reply":
      return OPEN_REPLY_HEIGHT;
    case "earlier-failure":
      return EARLIER_FAILURE_HEIGHT;
  }
};

/**
 * What closes the list when the live stream is unreadable (see
 * `streamUnreadableAt` on `Conversation`). It is drawn as a notice, but it is
 * no stored message, so it is not a `ConversationBlock`. `at` is the moment
 * the stream became unreadable, an ISO time.
 */
interface UnreadableStreamBlock {
  readonly kind: "unreadable-stream";
  readonly key: string;
  readonly at: string;
}

/**
 * What opens the list while the last read of earlier messages failed: the
 * line with the error and its Retry. Like the unreadable-stream note, it is
 * no stored message. It is a block of the list, not a line above it, so the
 * virtualizer places the messages below it and the reader keeps their place
 * when it comes and goes.
 */
interface EarlierFailureBlock {
  readonly kind: "earlier-failure";
  readonly key: string;
}

/**
 * A block of the list: the earlier-failure line when it applies, then what
 * `buildConversationBlocks` returns, then the unreadable-stream note when it
 * applies.
 */
type ListBlock = EarlierFailureBlock | ConversationBlock | UnreadableStreamBlock;

/** Returns the key of the first stored message among `blocks`, or `undefined` when there is none. */
const findFirstMessageKey = (blocks: readonly ListBlock[]): string | undefined =>
  blocks.find(
    (block) =>
      block.kind !== "stamp" &&
      block.kind !== "open-reply" &&
      block.kind !== "unreadable-stream" &&
      block.kind !== "earlier-failure",
  )?.key;

/** What the assistant screen can ask of the Conversation. */
export interface ConversationHandle {
  /** Scrolls to the bottom at once, and follows new content from there. */
  readonly scrollToBottom: () => void;
}

/**
 * Renders `assistant`'s Conversation, or the greeting while it holds no
 * message and no reply is being written.
 *
 * - `look` is the assistant's look, which every face is drawn in.
 * - `session` is the current session of the Conversation, or `null` when
 *   none has started. Its running turn is in `runningTurnRows`, oldest
 *   first, and `attachOpenParagraph` paints the text it is writing.
 * - `pose` is the assistant's pose, which the open reply's face shows.
 * - `streamUnreadableAt` is the moment (an ISO time) the session's live stream
 *   stopped because the controller sent a row this app cannot decode, or
 *   undefined while it is readable. The Conversation then ends with a notice
 *   that asks the user to update the app, drawn with that time like a stored
 *   notice, and keeps every message it shows.
 * - `composerStack` and `onBottomChange` are as `useMessageList` takes
 *   them.
 * - `ref` receives a `ConversationHandle`.
 */
export function Conversation({
  assistant,
  look,
  session,
  runningTurnRows,
  pose,
  attachOpenParagraph,
  streamUnreadableAt,
  composerStack,
  onBottomChange,
  ref,
}: {
  readonly assistant: Assistant;
  readonly look: Look;
  readonly session: Session | null;
  readonly runningTurnRows: readonly TranscriptRow[];
  readonly pose: Pose;
  readonly attachOpenParagraph: AttachOpenParagraph;
  readonly streamUnreadableAt: string | undefined;
  readonly composerStack: HTMLElement | null;
  readonly onBottomChange: (atBottom: boolean) => void;
  readonly ref?: Ref<ConversationHandle>;
}): JSX.Element {
  const { client } = useRouteContext({ from: "/_connected" }).controller;
  const messages = useSuspenseInfiniteQuery(
    conversationMessagesQuery(client, assistant.mainConversationId),
  );
  const [timezone] = useState(() => resolveBrowserTimezone());
  const today = useStartOfToday();
  // The start of today, not the time now: the stamps change only when the
  // day does, and `today` changes then, so the blocks are built again.
  const startOfToday = new Date(today);
  const storedBlocks = buildConversationBlocks({
    messages: flattenMessagePages(messages.data.pages),
    runningTurnRows,
    session,
    reply: assistant.reply,
    pose,
    timezone,
    now: startOfToday,
  });
  const blocks: readonly ListBlock[] = [
    ...(messages.isFetchNextPageError
      ? [{ kind: "earlier-failure", key: "earlier-failure" } as const]
      : []),
    ...storedBlocks,
    ...(streamUnreadableAt === undefined
      ? []
      : [{ kind: "unreadable-stream", key: "stream-unreadable", at: streamUnreadableAt } as const]),
  ];

  if (blocks.length === 0) {
    return (
      <div className="transcript">
        <div className="hello-who">
          <Face look={look} pose="idle" size={76} />
          <h2>{assistant.name}</h2>
          <p>
            Send a message to start. {assistant.name} falls asleep after a quiet spell and picks up
            where it left off.
          </p>
        </div>
      </div>
    );
  }

  return (
    <ConversationList
      name={assistant.name}
      look={look}
      blocks={blocks}
      timezone={timezone}
      today={today}
      attachOpenParagraph={attachOpenParagraph}
      earlierMessages={messages}
      composerStack={composerStack}
      onBottomChange={onBottomChange}
      ref={ref}
    />
  );
}

/**
 * Renders the virtualized list of `blocks`. `earlierMessages` is the read of
 * the messages: whenever the reader is within one screen of the top, the page
 * before the ones held is read when `canReadNextPage` allows it, and the
 * earlier-failure block draws its error and Retry. The other props are
 * `Conversation`'s.
 */
function ConversationList({
  name,
  look,
  blocks,
  timezone,
  today,
  attachOpenParagraph,
  earlierMessages,
  composerStack,
  onBottomChange,
  ref,
}: {
  readonly name: string;
  readonly look: Look;
  readonly blocks: readonly ListBlock[];
  readonly timezone: string;
  readonly today: number;
  readonly attachOpenParagraph: AttachOpenParagraph;
  readonly earlierMessages: NextPageRead;
  readonly composerStack: HTMLElement | null;
  readonly onBottomChange: (atBottom: boolean) => void;
  readonly ref?: Ref<ConversationHandle> | undefined;
}): JSX.Element {
  "use no memo";
  // The React Compiler would memoize what this component reads from the
  // virtualizer, such as the virtual items. The virtualizer is one object
  // that changes inside while its identity stays the same, so the compiler
  // would keep showing stale items. The compiler already skips the hook that
  // creates the virtualizer, but not this component, so it is opted out by
  // hand.
  /**
   * The first stored message drawn at the last commit, where it started in
   * the column, and the key of the list's first block then. When blocks are
   * added above it or removed from above it (earlier messages, or the line
   * that says they could not be read), the view moves by as much as it did.
   */
  const anchorRef = useRef<{
    readonly key: string;
    readonly start: number;
    readonly firstBlockKey: string;
  } | null>(null);

  // Memoized by hand, as the thread's transcript explains: the React
  // Compiler is told to leave this component alone.
  const getItemKey = useCallback((index: number) => blocks[index]!.key, [blocks]);
  const estimateSize = useCallback(
    (index: number) => BLOCK_GAP + estimateBlockHeight(blocks, index),
    [blocks],
  );

  const {
    virtualizer,
    scrollRef,
    columnRef,
    showsScrollbar,
    noteScroll,
    scrollToBottom,
    keepReadingPlace,
  } = useMessageList({
    count: blocks.length,
    estimateSize,
    getItemKey,
    scrollMargin: SCROLL_MARGIN,
    composerStack,
    onBottomChange,
  });

  // A list mounted for a new current session opens at the bottom, while the
  // screen may still hold the last list's place higher up; the greeting,
  // which has no list, holds none. So the list says where it opens.
  useEffect(() => {
    onBottomChange(true);
    // Only on mount: later changes are reported by `noteScroll`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Runs before the browser paints the blocks added above, so the reader
  // never sees the view jump. Blocks were added or removed above the first
  // message when it, or the list's first block, is another than at the last
  // commit. A reader above the bottom has the view moved by the height the
  // added blocks take, or the removed ones took; a reader at the bottom is kept there
  // by the observer in `useMessageList`, so `keepReadingPlace` does nothing.
  // The added blocks start at their estimated heights; when they are
  // measured, the virtualizer moves a reading view by the difference itself,
  // because they sit above it. The anchor is updated in both states.
  useLayoutEffect(() => {
    const key = findFirstMessageKey(blocks);
    const measurements = virtualizer.measurementsCache;
    const previous = anchorRef.current;
    const firstBlockKey = blocks[0]!.key;
    if (previous !== null && (previous.key !== key || previous.firstBlockKey !== firstBlockKey)) {
      const moved = measurements[blocks.findIndex((block) => block.key === previous.key)];
      if (moved !== undefined) keepReadingPlace(moved.start - previous.start);
    }
    const first = measurements[blocks.findIndex((block) => block.key === key)];
    anchorRef.current =
      key === undefined || first === undefined ? null : { key, start: first.start, firstBlockKey };
  });

  // Decided while rendering, not in the scroll handler: the query re-renders
  // only for the fields read during a render, so a field first read in the
  // handler could be stale there.
  const canReadEarlier = canReadNextPage(earlierMessages);

  /** Notes where the reader is, and reads earlier messages within one screen of the top. */
  const noteScrollAndReadEarlier = (): void => {
    noteScroll();
    const scroller = scrollRef.current!;
    if (canReadEarlier && scroller.scrollTop < scroller.clientHeight) {
      void earlierMessages.fetchNextPage();
    }
  };

  useImperativeHandle(ref, () => ({ scrollToBottom }));

  /** Returns the element that draws the block at `index`. */
  const renderBlock = (index: number): JSX.Element => {
    const block = blocks[index]!;
    switch (block.kind) {
      case "earlier-failure":
        return <NextPageFailure read={earlierMessages} pageName="earlier messages" />;
      case "stamp":
        return <DayStamp label={block.label} />;
      case "owner":
        return (
          <UserMessage
            text={block.message.text}
            attachments={NO_ATTACHMENTS}
            at={block.message.createdAt}
            timezone={timezone}
            today={today}
          />
        );
      case "reply":
        return (
          <StoredReply
            look={look}
            name={block.message.senderLabel}
            time={block.time}
            text={block.message.text}
          />
        );
      case "notice":
        return (
          <Notice
            look={look}
            text={block.message.text}
            time={block.time}
            isPast={hasMessageAfter(blocks, index)}
          />
        );
      case "unreadable-stream":
        return (
          <Notice
            look={look}
            text={UNREADABLE_STREAM_MESSAGE}
            time={formatBlockTime(block.at, timezone, today)}
            isPast={hasMessageAfter(blocks, index)}
          />
        );
      case "open-reply":
        return (
          <OpenReply
            look={look}
            name={name}
            block={block}
            attachOpenParagraph={attachOpenParagraph}
          />
        );
    }
  };

  const virtualItems = virtualizer.getVirtualItems();
  const first = virtualItems[0];
  const last = virtualItems.at(-1);
  const end = SCROLL_MARGIN + virtualizer.getTotalSize();

  return (
    <section
      ref={scrollRef}
      className={showsScrollbar ? "transcript has-scrollbar" : "transcript"}
      aria-label="Conversation"
      onScroll={noteScrollAndReadEarlier}
    >
      <div ref={columnRef} className="column tx atx">
        {first === undefined || first.start <= SCROLL_MARGIN ? null : (
          <div style={{ height: first.start - SCROLL_MARGIN }} />
        )}
        {virtualItems.map(({ index, key }) => (
          <div key={key} ref={virtualizer.measureElement} data-index={index} className="atx-item">
            {renderBlock(index)}
          </div>
        ))}
        {last === undefined || last.end >= end ? null : <div style={{ height: end - last.end }} />}
      </div>
    </section>
  );
}
