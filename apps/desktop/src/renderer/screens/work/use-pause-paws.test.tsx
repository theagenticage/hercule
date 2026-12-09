/**
 * Tests that the board pauses the paws of a working colleague whose card is
 * scrolled out of view, and does no observer work when no card is working.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";
import { useRef, type JSX } from "react";
import { usePausePawsOffScreen } from "./use-pause-paws";

const observers: FakeObserver[] = [];

class FakeObserver {
  readonly watching = new Set<Element>();
  readonly callback: IntersectionObserverCallback;
  constructor(callback: IntersectionObserverCallback) {
    this.callback = callback;
    observers.push(this);
  }
  observe(element: Element): void {
    this.watching.add(element);
  }
  unobserve(element: Element): void {
    this.watching.delete(element);
  }
  disconnect(): void {
    this.watching.clear();
  }
  report(element: Element, isIntersecting: boolean): void {
    this.callback(
      [{ target: element, isIntersecting } as IntersectionObserverEntry],
      this as never,
    );
  }
}

beforeEach(() => {
  observers.length = 0;
  vi.stubGlobal("IntersectionObserver", FakeObserver);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function Board({ poses }: { readonly poses: readonly string[] }): JSX.Element {
  const scrollRef = useRef<HTMLDivElement>(null);
  usePausePawsOffScreen(scrollRef);
  return (
    <div ref={scrollRef}>
      {poses.map((pose, index) => (
        <div key={index} className="desk-card" data-testid={`card-${String(index)}`}>
          <span className="card-paws" data-pose={pose} />
        </div>
      ))}
    </div>
  );
}

const settle = async (): Promise<void> => {
  await act(async () => {
    await Promise.resolve();
  });
};

describe("usePausePawsOffScreen", () => {
  it("creates no observer without working cards, and toggles data-offscreen for working cards", () => {
    const idle = render(<Board poses={["waiting", "failed"]} />);
    expect(observers).toEqual([]);
    idle.unmount();

    const { getByTestId } = render(<Board poses={["working", "waiting"]} />);
    const [observer] = observers;
    const working = getByTestId("card-0");
    expect(observer?.watching).toEqual(new Set([working]));

    observer?.report(working, false);
    expect(working.hasAttribute("data-offscreen")).toBe(true);
    observer?.report(working, true);
    expect(working.hasAttribute("data-offscreen")).toBe(false);
  });

  it("tracks cards that start or stop working dynamically", async () => {
    const { rerender, getByTestId } = render(<Board poses={["waiting"]} />);
    expect(observers).toEqual([]);

    rerender(<Board poses={["waiting", "working"]} />);
    await settle();
    const [observer] = observers;
    const card = getByTestId("card-1");
    expect(observer?.watching).toEqual(new Set([card]));
    observer?.report(card, false);
    expect(card.hasAttribute("data-offscreen")).toBe(true);

    rerender(<Board poses={["waiting", "failed"]} />);
    await settle();
    expect(observer?.watching.size).toBe(0);
    expect(card.hasAttribute("data-offscreen")).toBe(false);
  });

  it("does not re-query the board on a no-op rerender", async () => {
    const { rerender } = render(<Board poses={["working"]} />);
    const query = vi.spyOn(Element.prototype, "querySelectorAll");

    rerender(<Board poses={["working"]} />);
    await settle();

    expect(query).not.toHaveBeenCalled();
  });
});
