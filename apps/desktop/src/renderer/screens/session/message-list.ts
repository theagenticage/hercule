/**
 * What the thread's transcript and an assistant's Conversation share as
 * virtualized lists of a session's messages: where the first block starts,
 * the space under the last one, when the list follows new content, and how
 * a block is measured. Each list has its own virtualizer, because what it
 * holds and how it estimates a block differ; this module creates it, with
 * the options both lists share.
 *
 * Both open at the bottom and follow new content while the reader is there.
 * The browser's scroll anchoring is off (`overflow-anchor: none` on
 * `.transcript`, see transcript.css): Chromium anchored on the end of the
 * column even far below the view, and moved the view whenever content
 * below it changed height. Scripts keep the view in place instead, and
 * who does it depends on where the reader is, for changes in the size of
 * the content that nobody asked for:
 *
 * - Following the bottom: the observer in `useMessageList` scrolls to the
 *   bottom after each layout that resizes the column, the scrolling element
 *   or the composer's stack. The virtualizer's own correction for blocks that
 *   change height above the view is off, so the two do not both move it.
 * - Reading above the bottom: the virtualizer's correction keeps the view
 *   still when a block above it changes height. Nothing moves the view for
 *   a change below it.
 *
 * - A click on a control marked `data-holds-place` (the fold "Context sent
 *   with it", a bubble's "Show full message") opens or closes content in
 *   place. The click counts as leaving the bottom, before the content
 *   changes, so the content opens downward under the reader and the control
 *   stays where it was under the pointer, instead of the list following the
 *   new bottom. Once the layout has settled, the list follows again when the
 *   scrolling element is at the bottom: the content still fits, or the
 *   reader is still at the bottom. Content that grew past the view leaves
 *   the reader reading, until they scroll back down.
 *
 * - A jump (`MessageJump`) opens the list at one block instead of the bottom,
 *   or moves a list that is already open there. While it lasts, the list does
 *   not follow the bottom, and the scroll events of the jump's own writes do
 *   not count as the reader's. The jump's writes keep the block at its place
 *   until it is measured, and the list then follows again if the view ended at
 *   the bottom; see `useMessageList`.
 *
 * Other writers of the scroll position exist and are not part of that rule:
 * the virtualizer's initial offset and its retry of a scroll that the
 * browser clamped, `scrollToBottom`, the browser revealing a focused
 * element, and the reader's own scrolling.
 */
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import { useVirtualizer, type ReactVirtualizer, type VirtualItem } from "@tanstack/react-virtual";
import { useShowsClassicScrollbar } from "./classic-scrollbar";

/**
 * The space above the first block, under the floating header: the book's
 * `--header-clearance`, which floating-header.css sets on `.transcript`. The
 * two must be equal, because the virtualizer places the first block here.
 */
export const HEADER_CLEARANCE = 108;

/** The attribute that marks a control whose click opens or closes content in place. */
const HOLDS_PLACE_ATTRIBUTE = "data-holds-place";

/**
 * Props to spread on a control that opens or closes content in place, so the
 * list holds the reader's place when it is clicked (see the rules above).
 */
export const HOLDS_PLACE_PROPS = { [HOLDS_PLACE_ATTRIBUTE]: "" } as const;

/**
 * The space below the last block before the composer is measured: the
 * book's `.tx { padding-bottom: 360px }`, which transcript.css also sets.
 */
const DEFAULT_END_PADDING = 360;

/**
 * How many blocks are mounted beyond each end of the visible part, so a
 * short scroll shows no empty space before React draws the new blocks.
 */
const OVERSCAN = 6;

/**
 * Where a block a jump lands on starts: this fraction of the space between
 * the header's clearance and the bottom of the view, below the clearance. Near
 * the top, so the block shows with what follows it and a little of what
 * came before.
 */
const JUMP_PLACE = 0.2;

/**
 * How many frames in a row the block must stay where the jump put it, mounted,
 * before the jump has landed. The browser has measured it by then.
 */
const JUMP_STABLE_FRAMES = 2;

/**
 * How many frames a jump may take before it gives up, such as for a block that
 * never gets drawn. The view then stays where the jump left it.
 */
const JUMP_MAX_FRAMES = 120;

/**
 * How long the block a jump landed on keeps its mark, in milliseconds: five
 * times `--dur-3`, the length of the animation thread.css plays on it, which
 * holds the mark and then fades it out. Reduce motion plays no animation, so
 * the mark shows for the whole time.
 */
const LANDED_MS = 1600;

/** How far the composer's stack sits above the pane's bottom edge: `.composer-wrap`'s bottom padding. */
const COMPOSER_BOTTOM_OFFSET = 18;

/** The space between the last line and the composer, when scrolled to the bottom, as the book draws it. */
const LAST_LINE_CLEARANCE = 14;

/**
 * How close to the bottom, in CSS pixels, the reader must be for the list
 * to follow new content: the book's `atBottom`.
 */
const FOLLOW_THRESHOLD = 12;

/**
 * For how many frames the reader's input to scroll up explains a scroll up
 * of the list. Chromium dispatches the scroll event of a wheel turn in the
 * frame of the turn and the focus's at once, so one frame covers both and
 * three more are a margin. A turn whose scroll takes the view past
 * `FOLLOW_THRESHOLD` leaves the bottom there, and the rest of the scroll
 * needs no input; a smaller one keeps the view close enough to follow. A key
 * that scrolls up needs none: it leaves the bottom at once
 * (`leaveOnScrollKey`).
 */
const READER_INPUT_FRAMES = 4;

/**
 * Returns false, so the virtualizer does not move the view when a block
 * changes height. It is assigned to the virtualizer's
 * `shouldAdjustScrollPositionOnItemSizeChange` while the list follows the
 * bottom, where the observer in `useMessageList` keeps the view instead.
 */
const skipSizeCompensation = (): boolean => false;

/**
 * Returns a mounted block's height as laid out, unrounded. The virtualizer's
 * own measure rounds it, and the spacers, built from the measured heights,
 * would then drift from the blocks they stand in for.
 */
const measureBlock = (element: Element, entry: ResizeObserverEntry | undefined): number =>
  entry?.borderBoxSize[0]?.blockSize ?? element.getBoundingClientRect().height;

/**
 * Checks whether something between `target` and `scroller` (the scroller
 * itself not included) scrolls vertically, like a step's output box. A wheel
 * over it scrolls that element, not the list.
 */
const isInsideVerticalScroller = (target: EventTarget | null, scroller: HTMLElement): boolean => {
  let element = target instanceof Element ? target : null;
  while (element !== null && element !== scroller) {
    if (element.scrollHeight > element.clientHeight) {
      const { overflowY } = getComputedStyle(element);
      if (overflowY === "auto" || overflowY === "scroll") return true;
    }
    element = element.parentElement;
  }
  return false;
};

/**
 * Returns where a block a jump lands on starts in a view `height` tall, from
 * the view's top: below the `clearance` the header covers.
 */
const placeJump = (height: number, clearance: number): number =>
  clearance + (height - clearance) * JUMP_PLACE;

/** The keys that scroll a list: a reader pressing one has taken the view. */
const SCROLL_KEYS: ReadonlySet<string> = new Set([
  "PageUp",
  "PageDown",
  "Home",
  "End",
  "ArrowUp",
  "ArrowDown",
  " ",
]);

/**
 * A request to open a list at one of its blocks. `position` names the
 * request, so another one for the same list starts anew. `index` is the
 * block's index, or:
 *
 * - `"waiting"` while the list does not hold the block yet, such as a saved
 *   copy that lacks the row: the jump then starts when it does;
 * - `"none"` when the list will never hold it, such as a row no block draws:
 *   the jump ends at once, without a mark, and the caller drops the request.
 */
export interface MessageJump {
  readonly position: number;
  readonly index: number | "waiting" | "none";
}

/** A jump that is placing its block: the request, where its block is, and how many frames it has run. */
interface JumpRun {
  readonly position: number;
  index: number;
  frames: number;
  stableFrames: number;
}

/** What `useMessageList` returns to the list that calls it. */
export interface MessageList {
  /** The list's virtualizer. */
  readonly virtualizer: ReactVirtualizer<HTMLElement, Element>;
  /** The ref of the element that scrolls: the `.transcript` section. */
  readonly scrollRef: RefObject<HTMLElement | null>;
  /** The ref of the column inside it: the `.column.tx` element. */
  readonly columnRef: RefObject<HTMLDivElement | null>;
  /** True while the scrolling element shows a classic scroll bar: see `useShowsClassicScrollbar`. */
  readonly showsScrollbar: boolean;
  /** Notes where the reader is. Call it on every scroll event. */
  readonly noteScroll: () => void;
  /** Scrolls to the bottom at once, and follows new content from there. */
  readonly scrollToBottom: () => void;
  /** The key of the block a jump has landed on, for `LANDED_MS`. `undefined` when no block is marked. */
  readonly landed: string | undefined;
}

/**
 * Creates the virtualizer of a list of a session's messages and keeps the
 * list at the bottom while the reader is there. It tells the caller when
 * the reader reaches the bottom or leaves it.
 *
 * - `count`, `estimateSize` and `getItemKey` are the virtualizer's options of
 *   the same names. The caller keeps `estimateSize` and `getItemKey` stable
 *   between renders, because the virtualizer measures the blocks again when
 *   either changes.
 * - `scrollMargin` is where the first block starts in the scrolling element.
 * - `composerStack` is the composer's stack, whose height sets the space
 *   below the last block, so the last line always clears the composer. It
 *   is `null` until the composer is mounted, and while the composer is
 *   shrunk: the space then stays as the expanded composer needs it, so
 *   shrinking changes nothing the reader can scroll to.
 * - `onBottomChange` is called when the reader reaches the bottom, or
 *   leaves it. The list opens at the bottom, unless it opens with a jump.
 * - `canKeepInPlace` says whether the block at `index` can be the one kept
 *   in place when blocks go in above (see the block that keeps the place).
 *   Every block can when it is left out.
 * - `jump` and `onJumped`: see below.
 *
 * A jump takes the view to a block, near the top of the view, and not by
 * scrolling smoothly. A list that opens with a jump whose block it holds
 * starts there and never at the bottom. A jump that arrives later, whether
 * the list was open or waited for the row, takes the view from where it is.
 * Block heights are estimated until a block is mounted, so the view moves
 * again while the blocks around the target are measured: each frame puts
 * the target back at its place, until it has stood there, mounted and so
 * measured, for `JUMP_STABLE_FRAMES` frames. Then the jump has landed: the block is
 * marked for a moment (`landed`), and `onJumped` is called so the caller can
 * drop the request. The reader taking the view (a wheel turn, a touch, a
 * scroll key, a press on the scroll bar) ends the jump at once, without a
 * mark, and calls `onJumped` too, so a row that arrives later does not
 * pull the reader back. A jump to a block the list will never hold ends the
 * same way, and so does one that has not landed after `JUMP_MAX_FRAMES`.
 *
 * While a jump places its block the list does not follow the bottom, and the
 * scroll events of the jump's own writes are not the reader's: a write that
 * the browser clamps near the bottom does not make the list follow. When the
 * jump ends by landing or giving up, the list follows if the view is at the
 * bottom, whether or not a scroll event said so: a list too short to scroll
 * sends none.
 *
 * Another request replaces the jump under way, and the jump starts anew when
 * its block is held.
 *
 * Only a scroll up leaves the bottom. A scroll down that stops short of it
 * is the virtualizer's first scroll to its estimated bottom, whose event
 * can arrive after the blocks were measured taller than estimated; counting
 * it would shrink the composer of a list that was never scrolled.
 *
 * Nor does every scroll up leave it. When content gets shorter, the browser
 * clamps the view to the new bottom, and that is a scroll up too. Its event
 * can arrive after more content grew: something read the layout between the
 * two changes, such as an artifact frame reading its width when its page
 * reports a height, so the clamp happened outside the observer. The view then
 * looks moved up and above the bottom. So a scroll up while following, to a
 * bottom that has moved since the view was last noted, counts as the reader's
 * only right after their own input (a wheel turn up, the focus moving into
 * the list) or while a pointer or finger is held down in it. Input counts
 * for the first scroll it brings, a few frames, and not after: a focus that
 * reveals nothing or a wheel turn that scrolls an output inside a block
 * leaves no input behind for a later clamp. Otherwise it is a clamp: the
 * list puts the view back at the bottom and keeps following. A
 * scroll up to a bottom that has not moved still leaves it whoever made it,
 * as a script that sets the position does. A clamp whose shrink the next
 * change undid exactly leaves the bottom unmoved and so still reads as
 * leaving.
 *
 * A key that scrolls the list up (Page Up, Arrow Up, Home, Shift+Space)
 * leaves the bottom at once, before the list scrolls, so new content that
 * grows meanwhile does not pull the view back down.
 *
 * The reader comes back to the bottom by a scroll that ends within
 * `FOLLOW_THRESHOLD` of it, or by a wheel turn that would reach it. The
 * wheel needs its own check because the scroll event alone can miss the
 * bottom: Chromium applies a wheel scroll to an older layout than the main
 * thread has, and a streamed line that wraps adds 22.4px at once, so a
 * scroll that reached the bottom can end more than `FOLLOW_THRESHOLD` short
 * of the current one.
 */
export const useMessageList = ({
  count,
  estimateSize,
  getItemKey,
  scrollMargin,
  composerStack,
  onBottomChange,
  canKeepInPlace,
  jump,
  onJumped,
}: {
  readonly count: number;
  readonly estimateSize: (index: number) => number;
  readonly getItemKey: (index: number) => string;
  readonly scrollMargin: number;
  readonly composerStack: HTMLElement | null;
  readonly onBottomChange: (atBottom: boolean) => void;
  readonly canKeepInPlace?: ((index: number) => boolean) | undefined;
  readonly jump?: MessageJump | undefined;
  readonly onJumped?: (() => void) | undefined;
}): MessageList => {
  const scrollRef = useRef<HTMLElement>(null);
  const columnRef = useRef<HTMLDivElement>(null);
  const showsScrollbar = useShowsClassicScrollbar(scrollRef);
  // True while the reader is at the bottom. The list opens there.
  const followingRef = useRef(true);
  // Where the view was at the last scroll event, to tell a scroll up from a
  // scroll down, and where the bottom was then (`scrollHeight - clientHeight`),
  // to tell whether the content changed height since.
  const lastScrollTopRef = useRef(0);
  const lastBottomRef = useRef(0);
  // The reader's own input, which `noteScroll` reads to tell their scroll up
  // from the browser's clamp (see the listeners that set them below):
  // `readerMovedRef` counts the frames left in which a wheel turn up or the
  // focus moving into the list explains a scroll up (`READER_INPUT_FRAMES`),
  // so input that scrolls nothing, such as the focus moving to a control
  // already in view, does not make a later clamp read as the reader;
  // `readerHoldsRef` is true while a pointer or a finger is down in the list.
  const readerMovedRef = useRef(0);
  const readerHoldsRef = useRef(false);
  // The blocks drawn at the last commit, with where each started, and how
  // many blocks the list had then and the key of its first.
  const drawnRef = useRef<{
    readonly count: number;
    readonly firstKey: string | undefined;
    readonly items: readonly VirtualItem[];
  }>(undefined);
  // Where the view was when this commit's render moved it for blocks added
  // above, so a render React runs twice works out the same place.
  const movedFromRef = useRef<number>(undefined);
  // The index of the block a move kept in place below the top of the view,
  // while it is in view. The blocks drawn above it in the view are new, at
  // their estimated heights; when they are measured, the view moves by the
  // difference, as it does for blocks above the view, so the block stays put.
  const keptIndexRef = useRef<number>(undefined);
  const jumpPosition = jump?.position;
  const jumpIndex = jump?.index;

  // eslint-disable-next-line react-hooks/incompatible-library -- The virtualizer returns an object that changes inside while its identity stays the same, which the React Compiler cannot memoize, so the compiler leaves this hook alone, and the components that read the virtualizer opt out of it by hand.
  const virtualizer = useVirtualizer<HTMLElement, Element>({
    count,
    getScrollElement: () => scrollRef.current,
    estimateSize,
    getItemKey,
    measureElement: measureBlock,
    overscan: OVERSCAN,
    scrollMargin,
    // The list fills the pane, so the window's height is close to its own
    // until the virtualizer measures it.
    initialRect: { width: 0, height: window.innerHeight },
    // The estimated scroll position of the bottom, so the first render
    // mounts the last blocks rather than the first. Read once, when the
    // virtualizer is created.
    initialOffset: () => {
      // A jump that already knows its block opens there: the estimated start
      // of the block, which the frames after the first correct.
      if (typeof jumpIndex === "number") {
        let start = scrollMargin;
        for (let index = 0; index < Math.min(jumpIndex, count); index += 1) {
          start += estimateSize(index);
        }
        return Math.max(0, start - placeJump(window.innerHeight, scrollMargin));
      }
      let height = scrollMargin + DEFAULT_END_PADDING;
      for (let index = 0; index < count; index += 1) height += estimateSize(index);
      return Math.max(0, height - window.innerHeight);
    },
  });

  // Blocks added above the view, such as a thread's earlier turns or a
  // conversation's earlier messages, leave the blocks on screen where they
  // were. The view's new place is worked out here, in the render that adds
  // them, so the virtualizer draws the blocks the reader sees rather than the
  // ones at the old place. The blocks on screen then stay mounted: a fold the
  // reader opened stays open, and the focus stays put. The layout effect
  // below moves the view there before the browser paints.
  //
  // The block kept in place is the first block drawn at the last commit,
  // from the top of the view down, that is still in the list and that
  // `canKeepInPlace` allows: a block keyed by what it draws, whose place
  // among the others never changes. So a reader at the top stays with what
  // they were reading, and a reader inside a tall last reply stays inside
  // it. A conversation's day stamp is keyed by its day, so it goes up above
  // the earlier messages of that day when they arrive; keeping it would move
  // the reader to them, so the conversation does not allow it. A block that
  // goes away, such as the "Reading earlier turns…" line, is no longer in
  // the list. The virtualizer's own `anchorTo: "end"` keeps the block at the
  // top of the view whatever it is, which is why it is not used.
  /** Moves the view for a block that changes height above the block a move kept in place. */
  const adjustAboveKeptBlock = (item: VirtualItem): boolean => item.index < keptIndexRef.current!;

  /** Ends keeping that block in place: blocks that change height move the view as they do without it. */
  const releaseKeptBlock = (): void => {
    if (keptIndexRef.current === undefined) return;
    keptIndexRef.current = undefined;
    virtualizer.shouldAdjustScrollPositionOnItemSizeChange = followingRef.current
      ? skipSizeCompensation
      : undefined;
  };

  const drawn = drawnRef.current;
  const offset = movedFromRef.current ?? virtualizer.scrollOffset;
  if (
    offset !== null &&
    drawn !== undefined &&
    (drawn.count !== count || drawn.firstKey !== (count === 0 ? undefined : getItemKey(0)))
  ) {
    // The kept block's index is out of date once the blocks change.
    releaseKeptBlock();
    const indexes = new Map<VirtualItem["key"], number>();
    for (let index = 0; index < count; index += 1) indexes.set(getItemKey(index), index);
    const kept = drawn.items.find((item) => {
      const index = indexes.get(item.key);
      return item.end > offset && index !== undefined && (canKeepInPlace?.(index) ?? true);
    });
    if (kept !== undefined) {
      // Brings the cached starts up to date with the new blocks.
      virtualizer.getTotalSize();
      const start = virtualizer.measurementsCache[indexes.get(kept.key)!]!.start;
      const to = Math.max(0, start + offset - kept.start);
      if (to !== offset) {
        virtualizer.scrollOffset = to;
        movedFromRef.current = offset;
        // Set before React attaches the new blocks, which measures them.
        if (kept.start > offset && !followingRef.current) {
          keptIndexRef.current = indexes.get(kept.key)!;
          virtualizer.shouldAdjustScrollPositionOnItemSizeChange = adjustAboveKeptBlock;
        }
      }
    }
  }

  // After every commit: moves the view where the render above put it, and
  // notes the blocks drawn. There is deliberately no dependency array.
  useLayoutEffect(() => {
    if (movedFromRef.current !== undefined) {
      const scroller = scrollRef.current!;
      // The virtualizer's place, which also holds the moves it made for the
      // blocks it measured as React attached them.
      scroller.scrollTop = virtualizer.scrollOffset!;
      noteView(scroller);
      movedFromRef.current = undefined;
    }
    drawnRef.current = {
      count,
      firstKey: count === 0 ? undefined : getItemKey(0),
      items: virtualizer.getVirtualItems(),
    };
  });

  // After every commit, makes the virtualizer stop observing the blocks that
  // React removed. Its own cleanup runs while the last removed block is still
  // attached, so that block stays observed. Its size then drops to zero in the
  // middle of a resize observer delivery, and Chromium reports "ResizeObserver
  // loop completed with undelivered notifications". Calling `measureElement`
  // with `null` is the virtualizer's way to drop every disconnected block.
  // There is deliberately no dependency array: blocks can be removed by any
  // commit.
  useLayoutEffect(() => {
    virtualizer.measureElement(null);
  });

  // The list opens following, so the virtualizer must not correct for block
  // sizes from its first measurement on. A state initializer runs once, in
  // the first render, after the virtualizer exists and before any block is
  // measured (blocks are measured when React attaches their refs).
  useState(() => {
    virtualizer.shouldAdjustScrollPositionOnItemSizeChange = skipSizeCompensation;
  });

  /**
   * Changes whether the list follows the bottom, and tells the caller. While
   * following, the observer keeps the view at the bottom and the
   * virtualizer's correction for block sizes is off. While reading, the
   * virtualizer's default correction (`undefined`) is on. Does nothing when
   * the state does not change.
   */
  const setFollowing = (following: boolean): void => {
    if (following === followingRef.current) return;
    followingRef.current = following;
    keptIndexRef.current = undefined;
    virtualizer.shouldAdjustScrollPositionOnItemSizeChange = following
      ? skipSizeCompensation
      : undefined;
    onBottomChange(following);
  };

  /** Notes where the view and the bottom are now, for the next scroll event to compare with. */
  const noteView = (scroller: HTMLElement): void => {
    lastScrollTopRef.current = scroller.scrollTop;
    lastBottomRef.current = scroller.scrollHeight - scroller.clientHeight;
  };

  // One observer for everything that moves the bottom:
  // - the composer's stack, whose height sets the space under the last block;
  // - the column, which grows as blocks grow, are added, or are measured;
  // - the scrolling element itself, which changes height with the window.
  // The callback runs after layout and before paint, so the new space and
  // the scroll to the bottom show in the same frame as the change.
  // While the list follows the bottom, this scroll is what keeps the view
  // there: the browser's scroll anchoring is off. It also covers the first
  // render, and a reader a few pixels above the bottom, who counts as
  // following.
  useLayoutEffect(() => {
    const scroller = scrollRef.current!;
    const column = columnRef.current!;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.target !== composerStack) continue;
        // Rounded, so the bottom lands on a whole pixel as the book's 360px does.
        const stackHeight = entry.borderBoxSize[0]?.blockSize ?? 0;
        column.style.paddingBottom = `${Math.round(stackHeight + COMPOSER_BOTTOM_OFFSET + LAST_LINE_CLEARANCE)}px`;
      }
      // The browser clamps this to the bottom, which can be a fraction of a
      // pixel below `scrollHeight - clientHeight`, a whole number. Setting
      // that number would leave the view a fraction short of the bottom,
      // and show the scroll bar.
      if (followingRef.current) {
        scroller.scrollTop = scroller.scrollHeight;
        // Noted here too, because the scroll event of this scroll can be
        // merged with a later one: a jump up right after it must still
        // count as a scroll up.
        noteView(scroller);
      }
    });
    observer.observe(scroller);
    observer.observe(column);
    if (composerStack !== null) observer.observe(composerStack);
    return () => {
      observer.disconnect();
    };
  }, [composerStack]);

  // An effect event reads the latest `setFollowing`, so the listener below
  // is added once and not again on every render.
  const followWheelToBottom = useEffectEvent((event: WheelEvent): void => {
    if (followingRef.current) return;
    // Other units (lines, pages) are left to `noteScroll`. A modified wheel
    // zooms or scrolls sideways, and a handled one does not scroll the list.
    if (
      event.deltaMode !== WheelEvent.DOM_DELTA_PIXEL ||
      event.deltaY <= 0 ||
      event.ctrlKey ||
      event.shiftKey ||
      event.defaultPrevented
    ) {
      return;
    }
    const scroller = scrollRef.current!;
    const bottom = scroller.scrollHeight - scroller.clientHeight;
    // Cheapest checks first: `getComputedStyle` runs only near the bottom.
    if (scroller.scrollTop + event.deltaY < bottom - FOLLOW_THRESHOLD) return;
    if (isInsideVerticalScroller(event.target, scroller)) return;
    setFollowing(true);
  });

  useEffect(() => {
    const scroller = scrollRef.current!;
    scroller.addEventListener("wheel", followWheelToBottom, { passive: true });
    return () => {
      scroller.removeEventListener("wheel", followWheelToBottom);
    };
  }, []);

  // The reader's own input that scrolls the list up, which `noteScroll` needs
  // to tell the reader's scroll up from the browser's clamp (a key that
  // scrolls up leaves the bottom at once instead, see `leaveOnScrollKey`):
  // - a wheel turn up;
  // - the focus moving into the list, which the browser scrolls to reveal;
  // - a pointer or a finger held down in the list: on the scroll bar,
  //   dragging a selection past the edge, or a touch.
  useEffect(() => {
    const scroller = scrollRef.current!;
    let fadeFrame = 0;
    const fade = (): void => {
      readerMovedRef.current -= 1;
      if (readerMovedRef.current > 0) fadeFrame = requestAnimationFrame(fade);
    };
    const noteMove = (): void => {
      if (readerMovedRef.current === 0) fadeFrame = requestAnimationFrame(fade);
      readerMovedRef.current = READER_INPUT_FRAMES;
    };
    const noteWheel = (event: WheelEvent): void => {
      if (event.deltaY < 0) noteMove();
    };
    const hold = (): void => {
      readerHoldsRef.current = true;
    };
    const release = (): void => {
      readerHoldsRef.current = false;
    };
    scroller.addEventListener("wheel", noteWheel, { passive: true });
    scroller.addEventListener("focusin", noteMove);
    scroller.addEventListener("pointerdown", hold);
    scroller.addEventListener("touchstart", hold, { passive: true });
    window.addEventListener("pointerup", release);
    window.addEventListener("touchend", release);
    window.addEventListener("touchcancel", release);
    return () => {
      cancelAnimationFrame(fadeFrame);
      scroller.removeEventListener("wheel", noteWheel);
      scroller.removeEventListener("focusin", noteMove);
      scroller.removeEventListener("pointerdown", hold);
      scroller.removeEventListener("touchstart", hold);
      window.removeEventListener("pointerup", release);
      window.removeEventListener("touchend", release);
      window.removeEventListener("touchcancel", release);
    };
  }, []);

  // Where the last press in the window landed. With nothing focused, the
  // keyboard scrolls the scrolling element pressed last, and nothing before
  // the first press.
  const lastPressRef = useRef<Element | null>(null);

  // A key that scrolls the list up leaves the bottom before the list scrolls,
  // as a click on a control that holds the place does. Otherwise the observer,
  // which puts the view at the bottom after each layout while the list
  // follows, cancels the browser's smooth scroll as soon as streamed content
  // grows. Only a key that scrolls this list counts: the focus is in the list,
  // or nothing is focused and the last press was in the list. A key in the
  // composer or another field, in a box that scrolls inside the list, or one a
  // control handled, does not scroll the list, and nor does Shift+Space on a
  // focused button or summary, which presses it.
  const leaveOnScrollKey = useEffectEvent((event: KeyboardEvent): void => {
    const scrollsUp =
      event.key === "PageUp" ||
      event.key === "ArrowUp" ||
      event.key === "Home" ||
      (event.key === " " && event.shiftKey);
    if (!scrollsUp || event.defaultPrevented || !followingRef.current) return;
    const scroller = scrollRef.current!;
    if (scroller.scrollTop <= 0) return;
    const start = event.target === document.body ? lastPressRef.current : event.target;
    if (!(start instanceof HTMLElement) || !scroller.contains(start)) return;
    if (start.isContentEditable || start.closest("input, textarea, select") !== null) return;
    if (event.key === " " && start === event.target && start.closest("button, summary") !== null) {
      return;
    }
    if (isInsideVerticalScroller(start, scroller)) return;
    setFollowing(false);
  });

  useEffect(() => {
    const notePress = (event: PointerEvent): void => {
      lastPressRef.current = event.target instanceof Element ? event.target : null;
    };
    window.addEventListener("pointerdown", notePress, { capture: true });
    window.addEventListener("keydown", leaveOnScrollKey);
    return () => {
      window.removeEventListener("pointerdown", notePress, { capture: true });
      window.removeEventListener("keydown", leaveOnScrollKey);
    };
  }, []);

  // The frames a click on a control that holds the place waits for the layout
  // to settle: one for the changed content to lay out, one for the
  // virtualizer to measure the block again and the column to follow.
  const settleFrameRef = useRef(0);
  const holdPlaceOnToggle = useEffectEvent((event: MouseEvent): void => {
    if (
      !(event.target instanceof Element) ||
      event.target.closest(`[${HOLDS_PLACE_ATTRIBUTE}]`) === null
    ) {
      return;
    }
    setFollowing(false);
    cancelAnimationFrame(settleFrameRef.current);
    settleFrameRef.current = requestAnimationFrame(() => {
      settleFrameRef.current = requestAnimationFrame(() => {
        const scroller = scrollRef.current;
        if (scroller === null) return;
        const atBottom =
          scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < FOLLOW_THRESHOLD;
        if (!atBottom) return;
        noteView(scroller);
        setFollowing(true);
      });
    });
  });

  // Captured, so it runs before React handles the click and the content changes.
  useEffect(() => {
    const scroller = scrollRef.current!;
    scroller.addEventListener("click", holdPlaceOnToggle, { capture: true });
    return () => {
      scroller.removeEventListener("click", holdPlaceOnToggle, { capture: true });
      cancelAnimationFrame(settleFrameRef.current);
    };
  }, []);

  // The jump being kept in place, from the first commit that holds its block
  // until the jump ends, and `settledRef`, the position of the last jump that
  // is over, so the same request is not started twice while the caller still
  // holds it.
  const runRef = useRef<JumpRun>(undefined);
  const settledRef = useRef<number>(undefined);
  const frameRef = useRef(0);

  const noteScroll = (): void => {
    const scroller = scrollRef.current!;
    // The jump's own writes move the view, and the browser clamps one near
    // the bottom. That is not the reader arriving there: the jump reconciles
    // when it ends.
    if (runRef.current !== undefined) {
      noteView(scroller);
      return;
    }
    const bottom = scroller.scrollHeight - scroller.clientHeight;
    const atBottom = bottom - scroller.scrollTop < FOLLOW_THRESHOLD;
    const movedUp = scroller.scrollTop < lastScrollTopRef.current;
    const readerScrolls = readerMovedRef.current > 0 || readerHoldsRef.current;
    if (
      followingRef.current &&
      !atBottom &&
      movedUp &&
      bottom !== lastBottomRef.current &&
      !readerScrolls
    ) {
      // The browser clamped the view when the content got shorter, and the
      // content grew again before this event: not the reader leaving.
      scroller.scrollTop = scroller.scrollHeight;
      noteView(scroller);
      return;
    }
    // An event that finds the view where it was last noted, such as the late
    // event of the observer's own write, says nothing new: a list that let go
    // of the bottom, on a key that scrolls up, stays let go until the key's
    // scroll starts.
    if (scroller.scrollTop === lastScrollTopRef.current) {
      noteView(scroller);
      return;
    }
    const following = atBottom || (followingRef.current && !movedUp);
    noteView(scroller);
    setFollowing(following);
    const keptIndex = keptIndexRef.current;
    if (keptIndex !== undefined) {
      const kept = virtualizer.measurementsCache[keptIndex];
      if (
        kept === undefined ||
        kept.end <= scroller.scrollTop ||
        kept.start >= scroller.scrollTop + scroller.clientHeight
      ) {
        releaseKeptBlock();
      }
    }
  };

  const scrollToBottom = (): void => {
    const scroller = scrollRef.current!;
    scroller.scrollTop = scroller.scrollHeight;
    // Noted at once rather than on the scroll event, so the composer
    // expands in the same frame, and followed even when the view was at the
    // bottom already, which `noteScroll` reads as nothing new.
    noteView(scroller);
    if (runRef.current === undefined) setFollowing(true);
  };

  const [landed, setLanded] = useState<string>();

  /**
   * Puts the view where the jump's block starts, from the virtualizer's own
   * measurements as of its last render: the block's start, less where it
   * should stand. Returns true when the block is mounted and the view is
   * there, or cannot go further because the browser clamped the write at an
   * end. The block is measured by the time it has stayed mounted for the
   * frames `JUMP_STABLE_FRAMES` asks, because the browser reports a mounted
   * block's size before the next frame is drawn.
   */
  const placeTarget = (run: JumpRun): boolean => {
    const item = virtualizer.measurementsCache[run.index];
    if (item === undefined) return false;
    const scroller = scrollRef.current!;
    const height = virtualizer.scrollRect?.height ?? window.innerHeight;
    const wanted = item.start - placeJump(height, scrollMargin);
    const before = scroller.scrollTop;
    if (Math.abs(wanted - before) >= 1) {
      scroller.scrollTop = wanted;
      // Noted here too, because the scroll event of this write can be merged
      // with a later one.
      noteView(scroller);
    }
    const inPlace =
      Math.abs(wanted - scroller.scrollTop) < 1 || Math.abs(scroller.scrollTop - before) < 1;
    return inPlace && virtualizer.elementsCache.get(item.key)?.isConnected === true;
  };

  /** Ends the jump under way, if any, and its frame loop, without telling the caller or the list. */
  const dropRun = (): void => {
    cancelAnimationFrame(frameRef.current);
    frameRef.current = 0;
    runRef.current = undefined;
  };

  /**
   * Makes the list follow the bottom when the view is at the bottom and
   * stop following when it is not, from where the view is: the scroll events
   * of a jump's own writes are not counted, so nothing else has noted it.
   */
  const followFromView = (): void => {
    const scroller = scrollRef.current!;
    noteView(scroller);
    setFollowing(
      scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < FOLLOW_THRESHOLD,
    );
  };

  /**
   * Ends the jump under way, if any, without telling the caller, because the
   * request it was for is gone, is another one, or has lost its block. The
   * list stops holding the view away from the bottom.
   */
  const abandonRun = (): void => {
    if (runRef.current === undefined) return;
    dropRun();
    followFromView();
  };

  /**
   * Ends the jump the caller asks for, and tells the caller, which drops the
   * request. `how` says why it ends:
   *
   * - `"landed"` marks the block, and `"gave-up"` leaves the view where it
   *   is: the jump took too long, or the block never comes;
   * - `"taken"` is the reader taking the view, whose own scrolling decides
   *   from here whether the list follows the bottom.
   *
   * A jump that was placing its block, other than one the reader took, then
   * makes the list follow the bottom or not from where the view is
   * (`followFromView`).
   */
  const settleJump = useEffectEvent((how: "landed" | "gave-up" | "taken"): void => {
    if (jumpPosition === undefined || settledRef.current === jumpPosition) return;
    const run = runRef.current;
    settledRef.current = jumpPosition;
    dropRun();
    if (how === "landed" && run !== undefined) {
      const item = virtualizer.measurementsCache[run.index];
      if (item !== undefined) setLanded(String(item.key));
    }
    if (run !== undefined && how !== "taken") followFromView();
    onJumped?.();
  });

  /** Asks for the next frame of the jump, unless one is already asked for. */
  const startFrame = useEffectEvent((): void => {
    if (frameRef.current !== 0) return;
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = 0;
      stepJump();
    });
  });

  // Each frame of a jump puts the block back at its place and counts the
  // frames it stayed there. Estimated heights above the block turn into
  // measured ones as the blocks around it mount, which moves it.
  const stepJump = useEffectEvent((): void => {
    const run = runRef.current;
    if (run === undefined) return;
    run.frames += 1;
    run.stableFrames = placeTarget(run) ? run.stableFrames + 1 : 0;
    if (run.stableFrames >= JUMP_STABLE_FRAMES) settleJump("landed");
    else if (run.frames >= JUMP_MAX_FRAMES) settleJump("gave-up");
    else startFrame();
  });

  // After every commit: follows the caller's request. A request that is not
  // the jump under way replaces it. A request whose block the list holds
  // starts a jump, keeps its frames running, and puts the view at the block
  // before the commit is painted. There is deliberately no dependency array,
  // because the virtualizer changes measurements without a prop changing.
  // Every commit with a jump under way asks for its next frame, so a frame
  // that something else cancelled, such as React replaying the mount, starts
  // again.
  useLayoutEffect(() => {
    if (runRef.current !== undefined && runRef.current.position !== jumpPosition) abandonRun();
    if (jumpPosition === undefined) {
      settledRef.current = undefined;
      return;
    }
    if (settledRef.current === jumpPosition) return;
    if (jumpIndex === "none") {
      settleJump("gave-up");
      return;
    }
    if (typeof jumpIndex !== "number") {
      abandonRun();
      return;
    }
    if (runRef.current === undefined) {
      // The reader at the bottom follows it. The jump takes them away from it.
      setFollowing(false);
      runRef.current = { position: jumpPosition, index: jumpIndex, frames: 0, stableFrames: 0 };
    } else {
      runRef.current.index = jumpIndex;
    }
    startFrame();
    placeTarget(runRef.current);
  });

  // The frame loop does not outlive the list. React runs this cleanup and the
  // effect above again when it replays the mount, which starts the frames.
  useLayoutEffect(() => dropRun, []);

  // The reader taking the view ends the jump, so it never fights them.
  const dropJump = useEffectEvent((event: Event): void => {
    if (event instanceof KeyboardEvent && !SCROLL_KEYS.has(event.key)) return;
    // A press that is not on the scrolling element itself is on a block, not on the scroll bar.
    if (event.type === "pointerdown" && event.target !== scrollRef.current) return;
    settleJump("taken");
  });

  useEffect(() => {
    const scroller = scrollRef.current!;
    const types = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
    for (const type of types) scroller.addEventListener(type, dropJump, { passive: true });
    return () => {
      for (const type of types) scroller.removeEventListener(type, dropJump);
    };
  }, []);

  // The mark's animation (thread.css) holds it and fades it out, and this
  // takes it away when the animation is over.
  useEffect(() => {
    if (landed === undefined) return;
    const timer = setTimeout(() => {
      setLanded(undefined);
    }, LANDED_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [landed]);

  return {
    virtualizer,
    scrollRef,
    columnRef,
    showsScrollbar,
    noteScroll,
    scrollToBottom,
    landed,
  };
};
