/**
 * Subscribes one agent's page to that agent's live topics and returns the
 * function that attaches the element the live turn's paragraph being written
 * is painted into, and when the stream became unreadable, if it did.
 * The agent is the session's own agent when
 * `subagentId` is undefined, else that subagent. A page follows exactly one
 * agent, so a subagent's page holds the subagent's topics in place of the
 * session's.
 *
 * - The agent's stream (`session:<id>:stream`, or
 *   `session:<id>:subagent:<subagentId>:stream`) appends rows to the agent's
 *   transcript cache.
 * - The agent's tap streams token deltas into a `TailBuffer`, which keeps
 *   the text of each assistant message that no row holds yet.
 *
 * The live turn draws its finished paragraphs as markdown, then one element
 * the hook writes. The hook joins the turn's stored text and the open item's
 * tail into one string and splits it at its last paragraph (`splitTurnProse`):
 * a word the 4 KB cut split in two is whole again, and only the paragraph
 * being written shows as plain text. When another paragraph finishes, the
 * hook hands the finished paragraphs to the turn, which draws them and
 * attaches again, so the turn renders once per paragraph, not per token.
 *
 * Tap deltas never go into React state. The element is written directly,
 * once per animation frame however many deltas arrived, because a `setState`
 * per token would re-render the whole column for every token.
 *
 * Taps sent while the tap is not subscribed are lost, so the items that may
 * have missed some are skipped: they paint no tail, and their text shows when
 * their rows land. The items open in the cached transcript are skipped:
 *
 * - when the tap is subscribed, on mount;
 * - when the live connection tells the tap to `reset` because it subscribes
 *   again, after a reconnect or after the controller ended it;
 * - when the stream's replay lands. It holds the rows written while the stream
 *   was not subscribed, such as during an outage or while another agent's page
 *   was open, and an item that started in them may have sent taps nobody
 *   received.
 *
 * A long replay is sent in pages, and only the first page is known to be the
 * replay. An item that starts in a later page and is still open can show its
 * text with a gap until its next stored row. Token positions (#290) will
 * remove the need to guess.
 *
 * When the session no longer exists, the delta arrives with `gone` set and the
 * handler unsubscribes, rather than retrying a subscription that will keep
 * failing.
 *
 * When the controller sends a row this page cannot decode, usually because the
 * controller is newer than the page, the delta arrives with `unreadable` set.
 * The stream cannot go on past that row and will not resume, so the handler
 * unsubscribes, keeps the rows already in the cache, and the hook returns
 * `streamUnreadableAt`, the moment the delta arrived, for the page to tell the
 * user to reload. The tap is unsubscribed too, and the tail it held is
 * dropped: the buffer forgets an item only when that item's `item.completed`
 * row arrives on the stream, which now never happens, so the taps would pile
 * up, and the open item would keep painting text that no row will ever match.
 */
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import type { QueryClient } from "@tanstack/react-query";
import {
  buildStreamCursor,
  createTailBuffer,
  decideStreamDelivery,
  decideTapDelivery,
  findOpenItem,
  queryKeys,
  splitTurnProse,
  type Live,
} from "@hercule/client-core";
import { buildAgentStreamTopic, buildAgentTapTopic, type TranscriptRow } from "@hercule/contract";

/** The prose of the live turn, as it attaches the element its paragraph being written is painted into. */
export interface LiveProse {
  /** The turn's text that its rows hold (`ThreadTurn.assistantText`). */
  readonly storedText: string;
  /** Whether `storedText` ends in the message being written (`ThreadTurn.hasOpenMessage`). */
  readonly endsOpen: boolean;
  /** The finished paragraphs the turn draws as markdown before the element: a `settled` part of `splitTurnProse`. */
  readonly settledText: string;
  /**
   * Called with the turn's finished paragraphs when they change: when one more
   * has finished, when the message completes, or when the tail was dropped and
   * fewer are known. The turn then draws them, and attaches again with them.
   */
  readonly onSettle: (settledText: string) => void;
}

/**
 * Attaches `element` as the element the live turn's paragraph being written
 * is painted into, and returns the function that detaches it. Call it from a
 * ref callback, which React calls with `null` only when it returned nothing.
 */
export type AttachLiveProse = (
  element: HTMLElement | null,
  prose: LiveProse,
) => (() => void) | undefined;

export const useAgentLive = (
  live: Live,
  queryClient: QueryClient,
  sessionId: string,
  subagentId: string | undefined,
  rows: readonly TranscriptRow[],
  /**
   * Called after a paint changes the paragraph being written, or after the
   * turn draws paragraphs that just finished: the two ways the column grows
   * without a new row.
   */
  onTapFlush: () => void,
): {
  readonly attachLiveProse: AttachLiveProse;
  /** When the stream became unreadable, as an ISO time, or undefined while it is readable. */
  readonly streamUnreadableAt: string | undefined;
} => {
  /** The live turn's prose attached last, and the element its paragraph being written is written into. */
  const targetRef = useRef<{ readonly element: HTMLElement; readonly prose: LiveProse } | null>(
    null,
  );
  const [streamUnreadableAt, setStreamUnreadableAt] = useState<string | undefined>(undefined);
  const isStreamUnreadable = streamUnreadableAt !== undefined;
  // One buffer for the life of the page. When the agent changes, the tap is
  // subscribed again, and that drops every tail the buffer still holds.
  const [tail] = useState(createTailBuffer);

  const openItemId = useMemo(() => findOpenItem(rows), [rows]);
  /**
   * The open item of the rows last rendered, set in the commit that renders
   * them. `paint` reads it here, so that it stays one function for the life of
   * the page and the tap is not subscribed again when the open item changes.
   */
  const openItemIdRef = useRef(openItemId);
  /**
   * True from the moment stream rows are put in the cache until the render
   * that shows them. Nothing is painted in that time: the rows' text has
   * already been removed from the tail, and the turn still holds the stored
   * text from before the rows, so that text would vanish for a frame. The
   * cache tells React in a zero-delay timer, so a frame can run in between.
   */
  const rowsLandingRef = useRef(false);
  /**
   * True from the moment the hook hands the turn new finished paragraphs
   * until the paint after the turn draws them. That render grows the column
   * without a new row, and the paragraph being written can be the same before
   * and after it, empty when a delta finished a whole paragraph, so the paint
   * after it follows whether or not it changed that paragraph.
   */
  const settlingRef = useRef(false);

  /**
   * Paints the live turn's paragraph being written. When the finished
   * paragraphs have changed, it hands them to the turn instead, and paints
   * nothing: the turn draws them and attaches again, which paints the rest in
   * the same commit, so no frame shows a paragraph twice or not at all.
   */
  const paint = useCallback(() => {
    const target = targetRef.current;
    if (target === null || rowsLandingRef.current) return;
    const { storedText, endsOpen, settledText, onSettle } = target.prose;
    const tailText = tail.read(openItemIdRef.current);
    const text = splitTurnProse(storedText, endsOpen, tailText, settledText);
    if (text.settled !== settledText) {
      settlingRef.current = true;
      onSettle(text.settled);
      return;
    }
    const opened = target.element.textContent !== text.open;
    if (opened) target.element.textContent = text.open;
    if (opened || settlingRef.current) onTapFlush();
    settlingRef.current = false;
  }, [tail, onTapFlush]);

  /** Skips the items open in the cached transcript, whose earlier taps may be lost. */
  const skipOpenItems = useEffectEvent(() => {
    tail.skipOpenItems(
      queryClient.getQueryData<readonly TranscriptRow[]>(
        queryKeys.transcript(sessionId, subagentId),
      ) ?? [],
    );
    paint();
  });

  // New rows may have taken text from the front of the tail, or changed which
  // item is open. Painting before the browser paints keeps the paragraph being
  // written in step with the prose rendered from the same rows, so no text
  // shows twice. When the rows changed the turn's text, the turn attached
  // again earlier in this commit, because a child's ref is attached before its
  // parent's effects run; that attach painted nothing, as the rows were still
  // landing then.
  useLayoutEffect(() => {
    openItemIdRef.current = openItemId;
    rowsLandingRef.current = false;
    paint();
  }, [openItemId, rows, paint]);

  useEffect(() => {
    const key = queryKeys.transcript(sessionId, subagentId);
    const readHeldRows = (): readonly TranscriptRow[] =>
      queryClient.getQueryData<readonly TranscriptRow[]>(key) ?? [];
    const unsubscribe = live.subscribe(
      buildAgentStreamTopic(sessionId, subagentId),
      (delta) => {
        const delivery = decideStreamDelivery(readHeldRows(), delta);
        if (delivery.kind === "gone") {
          unsubscribe();
        } else if (delivery.kind === "unreadable") {
          unsubscribe();
          // Kept if already set, so the time is the first unreadable delta's.
          setStreamUnreadableAt((at) => at ?? new Date().toISOString());
        } else if (delivery.kind === "reset") {
          // `live.ts` re-subscribes from the head as soon as it reports a
          // reset, while the refetch below is still in progress. So a row
          // written between the two is neither in the refetched transcript nor
          // delivered as a delta. This gap is accepted: a reset only happens
          // when the transcript log was replaced, and closing the gap would
          // mean holding the subscription back until an HTTP read finishes,
          // which is exactly what the reset avoids.
          //
          // The refetched rows are never applied to the tail, so the items
          // open in them are skipped.
          skipOpenItems();
          void queryClient.invalidateQueries({ queryKey: key });
        } else if (delivery.kind === "rows") {
          tail.applyRows(delivery.fresh);
          rowsLandingRef.current = true;
          queryClient.setQueryData<readonly TranscriptRow[]>(key, delivery.transcript);
          if (delivery.replay) skipOpenItems();
        }
      },
      // Read the cursor from the cache when subscribing, not from the first
      // render. When this effect re-runs, it then resumes from where the
      // transcript actually is, instead of replaying every row since the page
      // opened into the cache a second time.
      //
      // The same read is how a page that opens again catches up. The
      // transcript query never refetches on its own, so after a visit to a
      // subagent's page the thread's cache still holds only the rows it had
      // when the thread's page closed. The subscription starts after the last
      // of them, and the controller replays every row written since.
      buildStreamCursor(readHeldRows()),
    );
    return unsubscribe;
  }, [live, queryClient, sessionId, subagentId, tail]);

  useEffect(() => {
    let frame: number | null = null;
    skipOpenItems();
    // With the stream unreadable no row will ever match the tail, so the tap
    // is not followed. The skip above has dropped the tails of the open items.
    if (isStreamUnreadable) return;
    const unsubscribe = live.subscribe(buildAgentTapTopic(sessionId, subagentId), (delta) => {
      const delivery = decideTapDelivery(delta);
      if (delivery.kind === "gone") {
        unsubscribe();
      } else if (delivery.kind === "reset") {
        skipOpenItems();
      } else {
        for (const tap of delivery.taps) tail.appendTap(tap);
        if (frame === null) {
          frame = requestAnimationFrame(() => {
            frame = null;
            // A paragraph that finished is drawn in this frame too: the turn
            // renders before `flushSync` returns, not in a later task. Rows
            // that landed before that task would block the paint that follows
            // the render, and the paragraph being written would show twice.
            flushSync(paint);
          });
        }
      }
    });
    return () => {
      unsubscribe();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [live, sessionId, subagentId, tail, isStreamUnreadable, paint]);

  // React calls the cleanup that the attach function returns when the element
  // goes, or before the ref callback changes, rather than calling the ref with
  // null.
  const attachLiveProse = useCallback<AttachLiveProse>(
    (element, prose) => {
      if (element === null) return undefined;
      const target = { element, prose };
      targetRef.current = target;
      paint();
      return () => {
        if (targetRef.current === target) targetRef.current = null;
      };
    },
    [paint],
  );

  return { attachLiveProse, streamUnreadableAt };
};
