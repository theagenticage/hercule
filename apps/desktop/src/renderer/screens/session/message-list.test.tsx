/**
 * Tests `useMessageList`: wheel re-follow check, telling a clamp from the
 * reader leaving the bottom, in-place content expansion
 * (`HOLDS_PLACE_PROPS`), and message jump measurement, cancellation, and
 * bottom-following behavior.
 */
import { StrictMode, useCallback, type JSX } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { stubBlockSize, stubElementSize } from "../../app/testing";
import { HOLDS_PLACE_PROPS, useMessageList, type MessageJump } from "./message-list";

const SCROLL_HEIGHT = 5000;
const CLIENT_HEIGHT = 800;
const BOTTOM = SCROLL_HEIGHT - CLIENT_HEIGHT;
const estimateSize = (): number => 0;
const getItemKey = (index: number): string => String(index);

function List({
  onBottomChange,
}: {
  readonly onBottomChange: (atBottom: boolean) => void;
}): JSX.Element {
  const { scrollRef, columnRef, noteScroll } = useMessageList({
    count: 0,
    estimateSize,
    getItemKey,
    scrollMargin: 0,
    composerStack: null,
    onBottomChange,
  });
  return (
    <section ref={scrollRef} aria-label="List" onScroll={noteScroll}>
      <div ref={columnRef}>
        <div data-testid="nested" />
      </div>
    </section>
  );
}

const renderReadingList = (scrollTop: number) => {
  const onBottomChange = vi.fn();
  const view = render(<List onBottomChange={onBottomChange} />);
  const list = screen.getByLabelText("List");
  let position = 0;
  Object.defineProperties(list, {
    scrollHeight: { configurable: true, get: () => SCROLL_HEIGHT },
    clientHeight: { configurable: true, get: () => CLIENT_HEIGHT },
    scrollTop: {
      configurable: true,
      get: () => position,
      set: (value: number) => {
        position = value;
      },
    },
  });
  const scrollTo = (next: number): void => {
    position = next;
    fireEvent.scroll(list);
  };
  scrollTo(BOTTOM);
  scrollTo(scrollTop);
  expect(onBottomChange).toHaveBeenCalledExactlyOnceWith(false);
  onBottomChange.mockClear();
  return { list, onBottomChange, unmount: view.unmount };
};

const layout = { contentHeight: 0, scrollTop: 0 };
let reportResize: () => void = () => {};

function FoldList({
  onBottomChange,
  heightAfterClick,
}: {
  readonly onBottomChange: (atBottom: boolean) => void;
  readonly heightAfterClick: number;
}): JSX.Element {
  const { scrollRef, columnRef, noteScroll } = useMessageList({
    count: 0,
    estimateSize,
    getItemKey,
    scrollMargin: 0,
    composerStack: null,
    onBottomChange,
  });
  return (
    <section ref={scrollRef} aria-label="List" onScroll={noteScroll}>
      <div ref={columnRef}>
        <button
          type="button"
          {...HOLDS_PLACE_PROPS}
          onClick={() => {
            layout.contentHeight = heightAfterClick;
          }}
        >
          Fold
        </button>
        <button type="button">Other</button>
      </div>
    </section>
  );
}

const waitForSettle = (): Promise<void> =>
  new Promise((resolve) => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        resolve();
      });
    });
  });

const renderFoldList = (contentHeight: number, heightAfterClick: number) => {
  layout.contentHeight = contentHeight;
  layout.scrollTop = 0;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: (entries: unknown[]) => void) {
        reportResize = () => {
          callback([]);
        };
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    },
  );
  const onBottomChange = vi.fn();
  const view = render(
    <FoldList onBottomChange={onBottomChange} heightAfterClick={heightAfterClick} />,
  );
  const list = screen.getByLabelText("List");
  Object.defineProperties(list, {
    scrollHeight: { configurable: true, get: () => Math.max(layout.contentHeight, CLIENT_HEIGHT) },
    clientHeight: { configurable: true, get: () => CLIENT_HEIGHT },
    scrollTop: {
      configurable: true,
      get: () => layout.scrollTop,
      set: (value: number) => {
        layout.scrollTop = Math.min(
          value,
          Math.max(layout.contentHeight, CLIENT_HEIGHT) - CLIENT_HEIGHT,
        );
      },
    },
  });
  return { list, onBottomChange, unmount: view.unmount };
};

const BLOCKS = 50;
const ESTIMATE = 100;
const CLEARANCE = 108;
const VIEW = 800;
const PLACE = CLEARANCE + (VIEW - CLEARANCE) * 0.2;

function JumpList({
  jump,
  onJumped,
  onBottomChange,
}: {
  readonly jump: MessageJump | undefined;
  readonly onJumped: () => void;
  readonly onBottomChange: (atBottom: boolean) => void;
}): JSX.Element {
  "use no memo";
  const { virtualizer, scrollRef, columnRef, noteScroll, landed } = useMessageList({
    count: BLOCKS,
    estimateSize: () => ESTIMATE,
    getItemKey,
    scrollMargin: CLEARANCE,
    composerStack: null,
    onBottomChange,
    jump,
    onJumped,
  });
  return (
    <section ref={scrollRef} aria-label="List" onScroll={noteScroll}>
      <div ref={columnRef}>
        {virtualizer.getVirtualItems().map(({ index, key, start }) => (
          <div
            key={key}
            ref={virtualizer.measureElement}
            data-index={index}
            data-start={start}
            data-landed={landed === key ? "" : undefined}
          >
            Block {index}
          </div>
        ))}
      </div>
    </section>
  );
}

const renderJumpList = (jump: MessageJump | undefined, strict = false) => {
  const onJumped = vi.fn();
  const onBottomChange = vi.fn();
  const draw = (next: MessageJump | undefined) => {
    const list = <JumpList jump={next} onJumped={onJumped} onBottomChange={onBottomChange} />;
    return strict ? <StrictMode>{list}</StrictMode> : list;
  };
  const { rerender, unmount } = render(draw(jump));
  return {
    list: screen.getByLabelText("List"),
    onJumped,
    onBottomChange,
    jumpTo: (next: MessageJump | undefined) => {
      rerender(draw(next));
    },
    unmount,
  };
};

const layOut = (list: HTMLElement, scrollHeight: number): void => {
  let top = 0;
  Object.defineProperties(list, {
    scrollHeight: { configurable: true, get: () => scrollHeight },
    clientHeight: { configurable: true, get: () => VIEW },
    scrollTop: {
      configurable: true,
      get: () => top,
      set: (value: number) => {
        const next = Math.min(Math.max(value, 0), scrollHeight - VIEW);
        if (next === top) return;
        top = next;
        setTimeout(() => {
          act(() => {
            list.dispatchEvent(new Event("scroll"));
          });
        }, 0);
      },
    },
  });
};

describe("useMessageList", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("re-follows bottom on a downward wheel within 12px and ignores non-reaching, modified, upward, or nested-scrollable wheels", () => {
    // Non-qualifying wheel events stay reading.
    for (const init of [
      { deltaY: 60 },
      { deltaY: -200 },
      { deltaY: 200, deltaMode: 1 },
      { deltaY: 200, ctrlKey: true },
      { deltaY: 200, shiftKey: true },
    ]) {
      const { list, onBottomChange, unmount } = renderReadingList(BOTTOM - 100);
      fireEvent.wheel(list, init);
      expect(onBottomChange).not.toHaveBeenCalled();
      unmount();
    }

    // Reaching downward wheel re-follows.
    const reaching = renderReadingList(BOTTOM - 100);
    fireEvent.wheel(reaching.list, { deltaY: 90 });
    expect(reaching.onBottomChange).toHaveBeenCalledExactlyOnceWith(true);
    reaching.unmount();

    // Nested vertically scrollable box intercepts wheel until it has nothing to scroll.
    const nestedCase = renderReadingList(BOTTOM - 100);
    const nested = screen.getByTestId("nested");
    nested.style.overflowY = "auto";
    Object.defineProperty(nested, "scrollHeight", { configurable: true, value: 400 });
    Object.defineProperty(nested, "clientHeight", { configurable: true, value: 200 });
    fireEvent.wheel(nested, { deltaY: 200 });
    expect(nestedCase.onBottomChange).not.toHaveBeenCalled();

    Object.defineProperty(nested, "scrollHeight", { configurable: true, value: 200 });
    fireEvent.wheel(nested, { deltaY: 200 });
    expect(nestedCase.onBottomChange).toHaveBeenCalledExactlyOnceWith(true);
    nestedCase.unmount();
  });

  it("holds place for HOLDS_PLACE_PROPS toggles: re-follows if content fits, stays put if it overflows, ignores other clicks", async () => {
    // Fits after opening -> re-follows and tracks later growth.
    const fits = renderFoldList(300, 500);
    fireEvent.click(screen.getByRole("button", { name: "Fold" }));
    expect(fits.onBottomChange).toHaveBeenLastCalledWith(false);
    await waitForSettle();
    expect(fits.onBottomChange).toHaveBeenLastCalledWith(true);
    layout.contentHeight = 1500;
    reportResize();
    expect(fits.list.scrollTop).toBe(1500 - CLIENT_HEIGHT);
    fits.unmount();

    // Overflows after opening -> stays in place.
    const overflows = renderFoldList(700, 1500);
    fireEvent.click(screen.getByRole("button", { name: "Fold" }));
    await waitForSettle();
    expect(overflows.onBottomChange).toHaveBeenLastCalledWith(false);
    reportResize();
    expect(overflows.list.scrollTop).toBe(0);
    overflows.unmount();

    // Unmarked button does not pause following.
    const other = renderFoldList(300, 500);
    fireEvent.click(screen.getByRole("button", { name: "Other" }));
    await waitForSettle();
    expect(other.onBottomChange).not.toHaveBeenCalled();
    other.unmount();
  });

  it("leaves the bottom on a scroll up to a moved bottom only while the reader holds a pointer in the list", () => {
    // The list follows at the bottom of 5000px of content in an 800px view.
    const { list, onBottomChange } = renderFoldList(5000, 5000);
    layout.scrollTop = 4200;
    fireEvent.scroll(list);

    // No input: content got shorter, the view was clamped, then content grew.
    // That is the browser's clamp, so the view goes back to the bottom.
    layout.scrollTop = 4068;
    layout.contentHeight = 5019;
    fireEvent.scroll(list);
    expect(onBottomChange).not.toHaveBeenCalled();
    expect(list.scrollTop).toBe(4219);

    // The reader drags the scroll bar up while content grows.
    fireEvent.pointerDown(list);
    layout.scrollTop = 3900;
    layout.contentHeight = 5041;
    fireEvent.scroll(list);
    fireEvent.pointerUp(window);
    expect(onBottomChange).toHaveBeenCalledExactlyOnceWith(false);
  });

  describe("blocks that go in above", () => {
    const VIEW_HEIGHT = 500;
    /** A completed thread: the line that says earlier turns are on their way, then the latest turn, whose reply is far taller than the view. */
    const LATEST = ["lead", "user:latest", "agent:latest"];
    const HEIGHTS: Readonly<Record<string, number>> = { "agent:latest": 4000 };
    const heightOf = (key: string): number => HEIGHTS[key] ?? 100;

    function PrependList({ keys }: { readonly keys: readonly string[] }): JSX.Element {
      "use no memo";
      const estimateBlock = useCallback((index: number) => heightOf(keys[index]!), [keys]);
      const keyBlock = useCallback((index: number) => keys[index]!, [keys]);
      const { virtualizer, scrollRef, columnRef, noteScroll } = useMessageList({
        count: keys.length,
        estimateSize: estimateBlock,
        getItemKey: keyBlock,
        scrollMargin: CLEARANCE,
        composerStack: null,
        onBottomChange: () => {},
      });
      return (
        <section ref={scrollRef} aria-label="List" onScroll={noteScroll}>
          <div ref={columnRef}>
            {virtualizer.getVirtualItems().map(({ index, key }) => (
              <div key={key} ref={virtualizer.measureElement} data-index={index}>
                {key}
              </div>
            ))}
          </div>
        </section>
      );
    }

    const EARLIER = Array.from({ length: 100 }, (_, index) => `older:${String(index)}`);

    // The view's offset when the reply's top is 692px above it, and when the
    // reader follows the bottom: the column is 108 + 100 + 100 + 4000px.
    const INSIDE = 1000;
    const BOTTOM_OF_LATEST = CLEARANCE + 4200 - VIEW_HEIGHT;

    it.each([
      ["inside it", INSIDE, [...EARLIER, ...LATEST.slice(1)]],
      [
        "inside it, with a new message added below in the same commit",
        INSIDE,
        [...EARLIER, ...LATEST.slice(1), "user:next"],
      ],
      ["following at its bottom", BOTTOM_OF_LATEST, [...EARLIER, ...LATEST.slice(1)]],
    ])(
      "keeps a tall last reply in place when the earlier blocks go in above and the line above it goes away, for a reader %s",
      (_, from, after) => {
        stubElementSize(VIEW_HEIGHT, VIEW_HEIGHT);
        stubBlockSize((block) => heightOf(block.textContent));
        let keys = LATEST;
        const { rerender } = render(<PrependList keys={keys} />);
        const list = screen.getByLabelText("List");
        let top = 0;
        Object.defineProperties(list, {
          scrollHeight: {
            configurable: true,
            get: () => CLEARANCE + keys.reduce((sum, key) => sum + heightOf(key), 0),
          },
          clientHeight: { configurable: true, get: () => VIEW_HEIGHT },
          scrollTop: {
            configurable: true,
            get: () => top,
            set: (value: number) => {
              top = value;
            },
          },
        });
        // The list opens at the bottom, following; a scroll up lets go.
        top = list.scrollHeight - VIEW_HEIGHT;
        fireEvent.scroll(list);
        top = from;
        fireEvent.scroll(list);
        const reply = screen.getByText("agent:latest");

        keys = after;
        rerender(<PrependList keys={keys} />);

        // 100 blocks of 100px went in above and the 100px line went away.
        expect(list.scrollTop).toBe(from + 100 * 100 - 100);
        expect(screen.getByText("agent:latest")).toBe(reply);
      },
    );
  });

  describe("jump", () => {
    beforeEach(() => {
      stubElementSize(VIEW, VIEW);
    });

    it("lands on target block after re-measuring taller blocks, marks data-landed, and works in StrictMode", async () => {
      stubBlockSize(160);
      const first = renderJumpList({ position: 7, index: 10 });
      expect(first.onBottomChange).toHaveBeenCalledExactlyOnceWith(false);
      await waitFor(() => {
        expect(first.onJumped).toHaveBeenCalledOnce();
      });
      const start = Number(screen.getByText("Block 10").getAttribute("data-start"));
      expect(start).toBeGreaterThan(CLEARANCE + 10 * ESTIMATE);
      expect(first.list.scrollTop).toBe(start - PLACE);
      expect(screen.getByText("Block 10").getAttribute("data-landed")).toBe("");
      expect(screen.queryByText(`Block ${BLOCKS - 1}`)).toBeNull();
      first.unmount();

      stubBlockSize(ESTIMATE);
      const strict = renderJumpList({ position: 7, index: 10 }, true);
      await waitFor(() => {
        expect(strict.onJumped).toHaveBeenCalledOnce();
      });
      expect(screen.getByText("Block 10").getAttribute("data-landed")).toBe("");
      strict.unmount();
    });

    it("handles waiting, none, user cancellation (wheel/PageDown), and replacement jumps", async () => {
      stubBlockSize(ESTIMATE);

      // Waiting -> resolves to index.
      const waiting = renderJumpList({ position: 7, index: "waiting" });
      expect(waiting.onBottomChange).not.toHaveBeenCalled();
      expect(waiting.onJumped).not.toHaveBeenCalled();
      waiting.jumpTo({ position: 7, index: 10 });
      expect(waiting.onBottomChange).toHaveBeenCalledExactlyOnceWith(false);
      expect(waiting.list.scrollTop).toBe(CLEARANCE + 10 * ESTIMATE - PLACE);
      await waitFor(() => {
        expect(waiting.onJumped).toHaveBeenCalledOnce();
      });
      waiting.unmount();

      // Missing block ("none") ends immediately without moving or marking.
      const missing = renderJumpList({ position: 7, index: "none" });
      expect(missing.onJumped).toHaveBeenCalledOnce();
      expect(missing.list.scrollTop).toBe(0);
      expect(missing.onBottomChange).not.toHaveBeenCalled();
      expect(document.querySelector("[data-landed]")).toBeNull();
      missing.unmount();

      // User wheel cancels waiting jump; later arrival does not jump.
      const wheelCancel = renderJumpList({ position: 7, index: "waiting" });
      fireEvent.wheel(wheelCancel.list, { deltaY: -40 });
      expect(wheelCancel.onJumped).toHaveBeenCalledOnce();
      wheelCancel.jumpTo({ position: 7, index: 10 });
      await waitForSettle();
      expect(wheelCancel.list.scrollTop).toBe(0);
      expect(wheelCancel.onBottomChange).not.toHaveBeenCalled();
      expect(wheelCancel.onJumped).toHaveBeenCalledOnce();
      expect(document.querySelector("[data-landed]")).toBeNull();
      wheelCancel.unmount();

      // User PageDown cancels in-progress jump without marking.
      const keyCancel = renderJumpList({ position: 7, index: 10 });
      fireEvent.keyDown(keyCancel.list, { key: "PageDown" });
      await waitForSettle();
      expect(keyCancel.onJumped).toHaveBeenCalledOnce();
      expect(document.querySelector("[data-landed]")).toBeNull();
      keyCancel.unmount();

      // Replacement request supersedes previous without landing stale block.
      const replaced = renderJumpList({ position: 7, index: 10 });
      replaced.jumpTo({ position: 8, index: "waiting" });
      await waitForSettle();
      expect(replaced.onJumped).not.toHaveBeenCalled();
      expect(document.querySelector("[data-landed]")).toBeNull();
      replaced.jumpTo({ position: 8, index: 12 });
      await waitFor(() => {
        expect(replaced.onJumped).toHaveBeenCalledOnce();
      });
      expect(screen.getByText("Block 12").getAttribute("data-landed")).toBe("");
      expect(screen.getByText("Block 10").getAttribute("data-landed")).toBeNull();
      replaced.unmount();
    });

    it("re-follows bottom when jump lands clamped at bottom or in a non-scrollable list, and stays reading above bottom", async () => {
      stubBlockSize(ESTIMATE);

      // Clamped at bottom.
      const clamped = renderJumpList(undefined);
      const bottom = CLEARANCE + BLOCKS * ESTIMATE + 360;
      layOut(clamped.list, bottom);
      clamped.jumpTo({ position: 7, index: BLOCKS - 1 });
      fireEvent.scroll(clamped.list);
      expect(clamped.list.scrollTop).toBe(bottom - VIEW);
      expect(clamped.onBottomChange.mock.calls).toEqual([[false]]);
      await waitFor(() => {
        expect(clamped.onJumped).toHaveBeenCalledOnce();
      });
      expect(clamped.onBottomChange.mock.calls).toEqual([[false], [true]]);
      clamped.unmount();

      // Too short to scroll (no scroll event).
      const short = renderJumpList(undefined);
      layOut(short.list, VIEW);
      short.jumpTo({ position: 7, index: 3 });
      expect(short.onBottomChange.mock.calls).toEqual([[false]]);
      await waitFor(() => {
        expect(short.onJumped).toHaveBeenCalledOnce();
      });
      expect(short.list.scrollTop).toBe(0);
      expect(short.onBottomChange.mock.calls).toEqual([[false], [true]]);
      short.unmount();

      // Above bottom stays reading.
      const mid = renderJumpList(undefined);
      layOut(mid.list, bottom);
      mid.jumpTo({ position: 7, index: 10 });
      await waitFor(() => {
        expect(mid.onJumped).toHaveBeenCalledOnce();
      });
      expect(mid.onBottomChange.mock.calls).toEqual([[false]]);
      mid.unmount();
    });
  });
});
