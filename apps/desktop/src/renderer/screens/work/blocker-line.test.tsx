/**
 * Tests the line from a blocked card to its blocker as the user meets it: it
 * appears only after the pointer rests on a blocked card, runs to the card that
 * blocks it and rings it, and is gone when the pointer leaves, presses or the
 * board changes size.
 */
import { useRef, type JSX } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render } from "@testing-library/react";
import { BLOCKER_LINE_DELAY_MS, BlockerLine } from "./blocker-line";

const BOXES: Readonly<Record<string, DOMRect>> = {
  waiting: new DOMRect(0, 0, 200, 100),
  holder: new DOMRect(240, 120, 200, 100),
  hidden: new DOMRect(0, 0, 0, 0),
};

const resizeCallbacks: Array<{ target: Element; run: () => void }> = [];

class FakeResizeObserver {
  readonly callback: () => void;
  constructor(callback: () => void) {
    this.callback = callback;
  }
  observe(target: Element): void {
    resizeCallbacks.push({ target, run: this.callback });
  }
  unobserve(): void {}
  disconnect(): void {
    const kept = resizeCallbacks.filter(({ run }) => run !== this.callback);
    resizeCallbacks.length = 0;
    resizeCallbacks.push(...kept);
  }
}

const resize = (target: Element): void => {
  for (const each of resizeCallbacks.filter((one) => one.target === target)) each.run();
};

function Board({ blockedBy }: { readonly blockedBy: string }): JSX.Element {
  const canvasRef = useRef<HTMLDivElement>(null);
  return (
    <div ref={canvasRef} data-testid="canvas">
      <div
        className="desk-card"
        data-card-id="waiting"
        data-state="blocked"
        data-blocked-by={blockedBy}
      >
        <span data-testid="words">Waits on Holder</span>
      </div>
      <div className="desk-card" data-card-id="holder" data-testid="holder" />
      <div className="desk-card" data-card-id="hidden" />
      <div className="desk-card" data-card-id="free" data-testid="free" />
      <BlockerLine canvasRef={canvasRef} />
    </div>
  );
}

const findLine = (canvas: HTMLElement): SVGElement | null =>
  canvas.querySelector<SVGElement>("svg.blocker-line");

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return BOXES[this.getAttribute("data-card-id") ?? ""] ?? new DOMRect(0, 0, 1000, 600);
  });
});

afterEach(() => {
  resizeCallbacks.length = 0;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const rest = (element: Element): void => {
  fireEvent.pointerOver(element, { pointerType: "mouse" });
  act(() => {
    vi.advanceTimersByTime(BLOCKER_LINE_DELAY_MS);
  });
};

describe("the line to a blocker", () => {
  it("starts no timer on mount, draws routed SVG and rings blocker after delay, and ignores invalid triggers", () => {
    const setTimeoutSpy = vi.spyOn(window, "setTimeout");
    const { getByTestId, rerender } = render(<Board blockedBy="holder" />);
    const canvas = getByTestId("canvas");
    expect(setTimeoutSpy).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    // Non-blocked card and touch pointer draw nothing.
    rest(getByTestId("free"));
    expect(findLine(canvas)).toBeNull();
    fireEvent.pointerOver(getByTestId("words"), { pointerType: "touch" });
    act(() => {
      vi.advanceTimersByTime(BLOCKER_LINE_DELAY_MS);
    });
    expect(findLine(canvas)).toBeNull();

    // Mouse rest draws only after BLOCKER_LINE_DELAY_MS with expected SVG geometry and blocker ring.
    fireEvent.pointerOver(getByTestId("words"), { pointerType: "mouse" });
    act(() => {
      vi.advanceTimersByTime(BLOCKER_LINE_DELAY_MS - 1);
    });
    expect(findLine(canvas)).toBeNull();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    const line = findLine(canvas);
    expect(line).not.toBeNull();
    expect(line?.querySelector("path")?.getAttribute("d")).toMatch(/^M4 4L4 /);
    expect(line?.querySelector("circle")?.getAttribute("cx")).toBe("144");
    expect(line?.querySelector("circle")?.getAttribute("cy")).toBe("74");
    const { left, top, width, height } = (line as SVGElement).style;
    expect({ left, top, width, height }).toEqual({
      left: "96px",
      top: "96px",
      width: "148px",
      height: "78px",
    });
    expect(getByTestId("holder").classList.contains("is-blocker")).toBe(true);

    // Missing blocker, zero-size blocker, or removed blocked card draw nothing.
    fireEvent.pointerLeave(canvas);
    rerender(<Board blockedBy="elsewhere" />);
    rest(getByTestId("words"));
    expect(findLine(canvas)).toBeNull();

    rerender(<Board blockedBy="hidden" />);
    rest(getByTestId("words"));
    expect(findLine(canvas)).toBeNull();

    rerender(<Board blockedBy="holder" />);
    fireEvent.pointerOver(getByTestId("words"), { pointerType: "mouse" });
    canvas.querySelector("[data-card-id=waiting]")!.remove();
    act(() => {
      vi.advanceTimersByTime(BLOCKER_LINE_DELAY_MS);
    });
    expect(findLine(canvas)).toBeNull();
  });

  it("stays while moving inside the blocked card or when its SVG mounts, and clears on leave, other card, or press", async () => {
    const { getByTestId } = render(<Board blockedBy="holder" />);
    const canvas = getByTestId("canvas");
    rest(getByTestId("words"));

    // Own SVG commit does not clear it.
    await act(async () => {
      await Promise.resolve();
    });
    expect(findLine(canvas)).not.toBeNull();

    // Moving inside the blocked card keeps it.
    fireEvent.pointerOver(getByTestId("words"), { pointerType: "mouse" });
    fireEvent.pointerOver(canvas.querySelector("[data-card-id=waiting]")!, {
      pointerType: "mouse",
    });
    expect(findLine(canvas)).not.toBeNull();

    // Leaving clears line and ring.
    fireEvent.pointerLeave(canvas);
    expect(findLine(canvas)).toBeNull();
    expect(getByTestId("holder").classList.contains("is-blocker")).toBe(false);

    // Moving to an unblocked card clears it.
    rest(getByTestId("words"));
    fireEvent.pointerOver(getByTestId("free"), { pointerType: "mouse" });
    expect(findLine(canvas)).toBeNull();

    // Pointer press clears it.
    rest(getByTestId("words"));
    fireEvent.pointerDown(getByTestId("words"));
    expect(findLine(canvas)).toBeNull();
  });

  it("clears when the board resizes (after initial report) or when a card leaves the board", async () => {
    const { getByTestId } = render(<Board blockedBy="holder" />);
    const canvas = getByTestId("canvas");
    rest(getByTestId("words"));

    // First resize report is the observer starting.
    act(() => {
      resize(canvas);
    });
    expect(findLine(canvas)).not.toBeNull();
    act(() => {
      resize(canvas);
    });
    expect(findLine(canvas)).toBeNull();

    // Removing a card from the board clears the line and blocker ring.
    fireEvent.pointerLeave(canvas);
    rest(getByTestId("words"));
    expect(findLine(canvas)).not.toBeNull();
    await act(async () => {
      getByTestId("free").remove();
      await Promise.resolve();
    });
    expect(findLine(canvas)).toBeNull();
    expect(getByTestId("holder").classList.contains("is-blocker")).toBe(false);
  });

  it("matches the blocker id safely among look-alike data-card-id values", () => {
    const { getByTestId } = render(<Board blockedBy="holder" />);
    const lookAlike = document.createElement("div");
    lookAlike.setAttribute("data-card-id", 'holder"]');
    getByTestId("canvas").append(lookAlike);

    rest(getByTestId("words"));

    expect(getByTestId("holder").classList.contains("is-blocker")).toBe(true);
    expect(lookAlike.classList.contains("is-blocker")).toBe(false);
  });
});
