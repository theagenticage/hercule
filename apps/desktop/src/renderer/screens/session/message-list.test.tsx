/**
 * Tests the wheel check of `useMessageList`, which brings a list back to
 * following the bottom when a wheel turn would reach it. jsdom lays nothing
 * out, so the test sets the scrolling element's sizes and position itself.
 */
import { StrictMode, type JSX } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { stubBlockSize, stubElementSize } from "../../app/testing";
import { HOLDS_PLACE_PROPS, useMessageList, type MessageJump } from "./message-list";

const SCROLL_HEIGHT = 5000;
const CLIENT_HEIGHT = 800;
const BOTTOM = SCROLL_HEIGHT - CLIENT_HEIGHT;

const estimateSize = (): number => 0;
const getItemKey = (index: number): string => String(index);

/** Renders an empty list whose scrolling element holds a nested box. */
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
        <button type="button" {...HOLDS_PLACE_PROPS}>
          Fold
        </button>
      </div>
    </section>
  );
}

/**
 * Renders the list, scrolls it to the bottom and then up to `scrollTop`, so
 * it no longer follows the bottom. `onBottomChange` has then been called
 * once, with false.
 */
const renderReadingList = (scrollTop: number) => {
  const onBottomChange = vi.fn();
  render(<List onBottomChange={onBottomChange} />);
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
  return { list, onBottomChange };
};

describe("useMessageList wheel check", () => {
  it("follows the bottom again when a wheel turn down would reach it, though the scroll stops short", () => {
    const { list, onBottomChange } = renderReadingList(BOTTOM - 100);

    fireEvent.wheel(list, { deltaY: 90 });

    expect(onBottomChange).toHaveBeenCalledExactlyOnceWith(true);
  });

  it.each([
    ["it would stop more than 12px short", { deltaY: 60 }],
    ["it turns up", { deltaY: -200 }],
    ["it is in lines", { deltaY: 200, deltaMode: 1 }],
    ["ctrl is held", { deltaY: 200, ctrlKey: true }],
    ["shift is held", { deltaY: 200, shiftKey: true }],
  ])("stays reading when %s", (_name, init) => {
    const { list, onBottomChange } = renderReadingList(BOTTOM - 100);

    fireEvent.wheel(list, init);

    expect(onBottomChange).not.toHaveBeenCalled();
  });

  it("stays reading when the wheel is over a box inside the list that scrolls vertically", () => {
    const { onBottomChange } = renderReadingList(BOTTOM - 100);
    const nested = screen.getByTestId("nested");
    nested.style.overflowY = "auto";
    Object.defineProperty(nested, "scrollHeight", { configurable: true, value: 400 });
    Object.defineProperty(nested, "clientHeight", { configurable: true, value: 200 });

    fireEvent.wheel(nested, { deltaY: 200 });
    expect(onBottomChange).not.toHaveBeenCalled();

    // The same box with nothing to scroll does not take the wheel.
    Object.defineProperty(nested, "scrollHeight", { configurable: true, value: 200 });
    fireEvent.wheel(nested, { deltaY: 200 });
    expect(onBottomChange).toHaveBeenCalledExactlyOnceWith(true);
  });
});

/** A scrolling element whose content height a test sets, so a click can grow or shrink it. */
const layout = { contentHeight: 0, scrollTop: 0 };

/** Calls the callback of the list's resize observer, as the browser does after a layout. */
let reportResize: () => void = () => {};

/** Renders a list whose button changes the content height, as a fold opening does. */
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

/** Waits for the two frames the list lets a toggle settle in. */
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
  render(<FoldList onBottomChange={onBottomChange} heightAfterClick={heightAfterClick} />);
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
  return { list, onBottomChange };
};

describe("useMessageList content that opens in place", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("follows again when the opened content still fits, so later growth follows", async () => {
    const { list, onBottomChange } = renderFoldList(300, 500);

    fireEvent.click(screen.getByRole("button", { name: "Fold" }));
    expect(onBottomChange).toHaveBeenLastCalledWith(false);
    await waitForSettle();
    expect(onBottomChange).toHaveBeenLastCalledWith(true);

    layout.contentHeight = 1500;
    reportResize();
    expect(list.scrollTop).toBe(1500 - CLIENT_HEIGHT);
  });

  it("keeps the reader in place when the opened content grows past the view", async () => {
    const { list, onBottomChange } = renderFoldList(700, 1500);

    fireEvent.click(screen.getByRole("button", { name: "Fold" }));
    await waitForSettle();
    expect(onBottomChange).toHaveBeenLastCalledWith(false);

    reportResize();
    expect(list.scrollTop).toBe(0);
  });

  it("keeps following when something else in the list is clicked", async () => {
    const { onBottomChange } = renderFoldList(300, 500);

    fireEvent.click(screen.getByRole("button", { name: "Other" }));
    await waitForSettle();

    expect(onBottomChange).not.toHaveBeenCalled();
  });
});

/** The list's blocks: how many, how tall each is estimated, and the header's clearance above them. */
const BLOCKS = 50;
const ESTIMATE = 100;
const CLEARANCE = 108;
/** The height the test gives the scrolling element. */
const VIEW = 800;
/** Where the jump places a block: the clearance and a fifth of the space under it. */
const PLACE = CLEARANCE + (VIEW - CLEARANCE) * 0.2;

/** Renders a list of mounted blocks, and hands the test the list's state of each render. */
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
  // The virtualizer is one object that changes inside while its identity stays
  // the same, so the compiler would keep showing stale blocks.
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
            data-landed={landed?.key === key ? "shown" : undefined}
          >
            Block {index}
          </div>
        ))}
      </div>
    </section>
  );
}

describe("useMessageList jump", () => {
  beforeEach(() => {
    stubElementSize(VIEW, VIEW);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /**
   * Renders the list with `jump`, and returns what the test needs to
   * rerender and look. With `strict`, React replays the mount, as it does in
   * development.
   */
  const renderJumpList = (jump: MessageJump | undefined, strict = false) => {
    const onJumped = vi.fn();
    const onBottomChange = vi.fn();
    const draw = (next: MessageJump | undefined) => {
      const list = <JumpList jump={next} onJumped={onJumped} onBottomChange={onBottomChange} />;
      return strict ? <StrictMode>{list}</StrictMode> : list;
    };
    const { rerender } = render(draw(jump));
    return {
      list: screen.getByLabelText("List"),
      onJumped,
      onBottomChange,
      jumpTo: (next: MessageJump | undefined) => {
        rerender(draw(next));
      },
    };
  };

  it("opens at the block, not at the bottom, and puts it back at its place once the blocks around it are measured", async () => {
    // Each block is taller than estimated, so the block's start moves when the blocks above it are measured.
    stubBlockSize(160);
    const { list, onJumped, onBottomChange } = renderJumpList({ position: 7, index: 10 });

    // The first frame is the estimate: ten blocks of 100px above it.
    expect(onBottomChange).toHaveBeenCalledExactlyOnceWith(false);
    await waitFor(() => {
      expect(onJumped).toHaveBeenCalledOnce();
    });
    const start = Number(screen.getByText("Block 10").getAttribute("data-start"));
    expect(start).toBeGreaterThan(CLEARANCE + 10 * ESTIMATE);
    expect(list.scrollTop).toBe(start - PLACE);
    // The block is marked, and the last block was never drawn.
    expect(screen.getByText("Block 10").getAttribute("data-landed")).toBe("shown");
    expect(screen.queryByText(`Block ${BLOCKS - 1}`)).toBeNull();
  });

  it("waits for a block the list does not hold yet, then takes the view there", async () => {
    stubBlockSize(ESTIMATE);
    const { list, onJumped, onBottomChange, jumpTo } = renderJumpList({
      position: 7,
      index: "waiting",
    });
    // Still following the bottom, and nothing to land on.
    expect(onBottomChange).not.toHaveBeenCalled();
    expect(onJumped).not.toHaveBeenCalled();

    jumpTo({ position: 7, index: 10 });

    expect(onBottomChange).toHaveBeenCalledExactlyOnceWith(false);
    expect(list.scrollTop).toBe(CLEARANCE + 10 * ESTIMATE - PLACE);
    await waitFor(() => {
      expect(onJumped).toHaveBeenCalledOnce();
    });
  });

  it("leaves a reader who took the view alone, and does not jump when the block arrives later", async () => {
    stubBlockSize(ESTIMATE);
    const { list, onJumped, onBottomChange, jumpTo } = renderJumpList({
      position: 7,
      index: "waiting",
    });

    fireEvent.wheel(list, { deltaY: -40 });
    expect(onJumped).toHaveBeenCalledOnce();

    jumpTo({ position: 7, index: 10 });
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(list.scrollTop).toBe(0);
    expect(onBottomChange).not.toHaveBeenCalled();
    expect(onJumped).toHaveBeenCalledOnce();
    expect(document.querySelector("[data-landed]")).toBeNull();
  });

  it("ends a jump under way when the reader takes the view, without a mark", async () => {
    stubBlockSize(ESTIMATE);
    const { list, onJumped } = renderJumpList({ position: 7, index: 10 });

    fireEvent.keyDown(list, { key: "PageDown" });
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(onJumped).toHaveBeenCalledOnce();
    expect(document.querySelector("[data-landed]")).toBeNull();
  });

  it("lands when React replays the mount of the list", async () => {
    stubBlockSize(ESTIMATE);
    const { onJumped } = renderJumpList({ position: 7, index: 10 }, true);

    await waitFor(() => {
      expect(onJumped).toHaveBeenCalledOnce();
    });
    expect(screen.getByText("Block 10").getAttribute("data-landed")).toBe("shown");
  });

  it("ends a jump to a block the list never holds at once, without a mark, and leaves the view and the bottom alone", () => {
    stubBlockSize(ESTIMATE);
    const { list, onJumped, onBottomChange } = renderJumpList({ position: 7, index: "none" });

    expect(onJumped).toHaveBeenCalledOnce();
    expect(list.scrollTop).toBe(0);
    expect(onBottomChange).not.toHaveBeenCalled();
    expect(document.querySelector("[data-landed]")).toBeNull();
  });

  it("starts anew for another request, and never lands the first on the second's name", async () => {
    stubBlockSize(ESTIMATE);
    const { onJumped, jumpTo } = renderJumpList({ position: 7, index: 10 });

    // Another request replaces the first before its block arrives.
    jumpTo({ position: 8, index: "waiting" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(onJumped).not.toHaveBeenCalled();
    expect(document.querySelector("[data-landed]")).toBeNull();

    jumpTo({ position: 8, index: 12 });
    await waitFor(() => {
      expect(onJumped).toHaveBeenCalledOnce();
    });
    expect(screen.getByText("Block 12").getAttribute("data-landed")).toBe("shown");
    expect(screen.getByText("Block 10").getAttribute("data-landed")).toBeNull();
  });

  describe("where the view ends", () => {
    /**
     * Gives the list a layout: `scrollHeight` of content in a view of
     * `VIEW`, whose `scrollTop` the browser clamps to what can be scrolled.
     * A write that moves the view is followed by the scroll event a browser
     * sends.
     */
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

    it("does not count the jump's own clamped write at the bottom as the reader arriving there, and follows the bottom once it has landed there", async () => {
      stubBlockSize(ESTIMATE);
      const { list, onJumped, onBottomChange, jumpTo } = renderJumpList(undefined);
      const bottom = CLEARANCE + BLOCKS * ESTIMATE + 360;
      layOut(list, bottom);

      // The last block's place is below what can be scrolled to, so the write is clamped at the bottom.
      jumpTo({ position: 7, index: BLOCKS - 1 });
      fireEvent.scroll(list);

      expect(list.scrollTop).toBe(bottom - VIEW);
      expect(onBottomChange.mock.calls).toEqual([[false]]);
      await waitFor(() => {
        expect(onJumped).toHaveBeenCalledOnce();
      });
      expect(onBottomChange.mock.calls).toEqual([[false], [true]]);
    });

    it("follows the bottom again when the list is too short to scroll, which sends no scroll event", async () => {
      stubBlockSize(ESTIMATE);
      const { list, onJumped, onBottomChange, jumpTo } = renderJumpList(undefined);
      layOut(list, VIEW);

      jumpTo({ position: 7, index: 3 });
      expect(onBottomChange.mock.calls).toEqual([[false]]);
      await waitFor(() => {
        expect(onJumped).toHaveBeenCalledOnce();
      });

      expect(list.scrollTop).toBe(0);
      expect(onBottomChange.mock.calls).toEqual([[false], [true]]);
    });

    it("stays reading when the jump landed above the bottom", async () => {
      stubBlockSize(ESTIMATE);
      const { list, onJumped, onBottomChange, jumpTo } = renderJumpList(undefined);
      layOut(list, CLEARANCE + BLOCKS * ESTIMATE + 360);

      jumpTo({ position: 7, index: 10 });
      await waitFor(() => {
        expect(onJumped).toHaveBeenCalledOnce();
      });

      expect(onBottomChange.mock.calls).toEqual([[false]]);
    });
  });
});
