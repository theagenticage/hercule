import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { OpeningSheet, type SheetPlaces } from "./opening-sheet";

afterEach(cleanup);

const PLACES: SheetPlaces = {
  origin: { rect: { left: 10, top: 300, width: 200, height: 90 }, words: null },
  destination: { left: 600, top: 58, width: 468, height: 700 },
};

const draw = (isOpen: boolean, onClosed: () => void, contentKey = "a") => (
  <OpeningSheet
    isOpen={isOpen}
    contentKey={contentKey}
    label="Details"
    readPlaces={() => PLACES}
    onClosed={onClosed}
  >
    <h2 data-sheet-focus tabIndex={-1}>
      Words of {contentKey}
    </h2>
    <button type="button">Inside</button>
  </OpeningSheet>
);

describe("OpeningSheet", () => {
  it("stays usable while open, becomes inert and calls onClosed once when closing, and cancels close if reopened", async () => {
    const onClosed = vi.fn();
    const { rerender } = render(draw(true, onClosed));
    const sheet = screen.getByRole("dialog", { name: "Details" });
    expect(sheet.hasAttribute("inert")).toBe(false);
    expect(sheet.getAttribute("aria-modal")).toBe("false");

    rerender(draw(false, onClosed));
    rerender(draw(true, onClosed));
    expect(sheet.hasAttribute("inert")).toBe(false);
    expect(onClosed).not.toHaveBeenCalled();

    rerender(draw(false, onClosed));
    expect(sheet.hasAttribute("inert")).toBe(true);
    await waitFor(() => {
      expect(onClosed).toHaveBeenCalledTimes(1);
    });
  });

  it("does not steal focus on open, and moves focus to the swapped heading if focus was inside", () => {
    const onClosed = vi.fn();
    const { rerender } = render(draw(true, onClosed));
    expect(document.activeElement).toBe(document.body);

    screen.getByRole("button", { name: "Inside" }).focus();
    rerender(draw(true, onClosed, "b"));
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Words of b" }));
  });
});

describe("OpeningSheet that follows its content", () => {
  const watchers: Array<() => void> = [];
  class FakeResizeObserver {
    constructor(callback: () => void) {
      watchers.push(callback);
    }
    observe(): void {}
    disconnect(): void {}
  }

  afterEach(() => {
    watchers.length = 0;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const drawFollowing = (followsContent: boolean) => {
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
    let height = 100;
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(() => height);
    const readPlaces = vi.fn(() => PLACES);
    const view = render(
      <OpeningSheet
        isOpen
        contentKey="a"
        label="Details"
        followsContent={followsContent}
        readPlaces={readPlaces}
        onClosed={() => undefined}
      >
        <div>Words</div>
      </OpeningSheet>,
    );
    return {
      readPlaces,
      unmount: view.unmount,
      grow: (to: number): void => {
        height = to;
        for (const watcher of watchers) watcher();
      },
    };
  };

  it("re-measures only when followsContent is true and content height changes", () => {
    const following = drawFollowing(true);
    const initialReads = following.readPlaces.mock.calls.length;

    following.grow(100);
    expect(following.readPlaces.mock.calls.length).toBe(initialReads);

    following.grow(260);
    expect(following.readPlaces.mock.calls.length).toBe(initialReads + 1);
    following.unmount();

    watchers.length = 0;
    const fixed = drawFollowing(false);
    const fixedReads = fixed.readPlaces.mock.calls.length;
    fixed.grow(260);
    expect(watchers).toHaveLength(0);
    expect(fixed.readPlaces.mock.calls.length).toBe(fixedReads);
  });
});
