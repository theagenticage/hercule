/**
 * Tests the sequence of a card moving by itself through `useSelfMoves`: the
 * cause lands on the card and holds, a drag makes it wait, the same label goes
 * with the card to its new cell, and the dent it leaves behind stands for at
 * least 1.5 seconds and closes only while the hand is out of the lane.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";
import { useEffect, type JSX } from "react";
import { buildBoard, buildCard } from "@hercule/client-core/work/testing";
import type { HeldChange } from "@hercule/client-core/work";
import type { WorkBoard, WorkCard } from "@hercule/contract";
import { useSelfMoves, type SelfMoves } from "./use-self-moves";

const MERGED = {
  kind: "fact" as const,
  factId: 4,
  ref: "acme:pull-request:6221",
  text: "Pull request #6221 merged",
};

let moves: SelfMoves;
let isPointerInLane = false;

function Harness({ isCarrying = false }: { readonly isCarrying?: boolean }): JSX.Element {
  const result = useSelfMoves({ isCarrying });
  useEffect(() => {
    moves = result;
  });
  return <div />;
}

const makeElement = (
  tag: string,
  className: string,
  attributes: Record<string, string> = {},
): HTMLElement => {
  const element = document.createElement(tag);
  element.className = className;
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  return element;
};

const drawBoard = (): HTMLElement => {
  const desk = makeElement("div", "work-desk");
  const scroller = makeElement("div", "board-scroll");
  const lane = makeElement("section", "board-lane", { "data-lane-id": "webshop" });
  const review = makeElement("div", "board-cell", {
    "data-lane-id": "webshop",
    "data-stage": "in-review",
  });
  review.append(
    makeElement("div", "desk-card", { "data-card-id": "moving", "data-stage": "in-review" }),
    makeElement("div", "desk-card", { "data-card-id": "below", "data-stage": "in-review" }),
  );
  const building = makeElement("div", "board-cell", {
    "data-lane-id": "webshop",
    "data-stage": "building",
  });
  lane.append(review, building);
  scroller.append(lane);
  desk.append(scroller);
  document.body.append(desk);
  return scroller;
};

const findCard = (id: string): HTMLElement =>
  document.querySelector<HTMLElement>(`[data-card-id="${id}"]`)!;

const MOVE: HeldChange = { kind: "move", cardId: "moving", key: "move:moving:fact-4" };

const BEFORE: WorkBoard = buildBoard(
  buildCard("moving", { stage: "in-review" }),
  buildCard("below", { stage: "in-review" }),
);

const buildAfter = (stage: WorkCard["stage"]): WorkBoard =>
  buildBoard(
    buildCard("below", { stage: "in-review" }),
    buildCard("moving", { stage, stageCause: MERGED }),
  );

const drawMove = (scroller: HTMLElement, stage: WorkCard["stage"]) => {
  moves.noteReleased(MOVE);
  return moves.draw(scroller, { shown: BEFORE, next: buildAfter(stage) }, "self", () => {
    findCard("moving").remove();
    if (stage === "building") {
      scroller
        .querySelector('[data-stage="building"]')!
        .append(
          makeElement("div", "desk-card", { "data-card-id": "moving", "data-stage": "building" }),
        );
    }
  });
};

const findDent = (): Element | null => document.querySelector(".desk-dent");

beforeEach(() => {
  vi.useFakeTimers();
  isPointerInLane = false;
  // oxlint-disable-next-line typescript/unbound-method
  const matches = Element.prototype.matches;
  vi.spyOn(Element.prototype, "matches").mockImplementation(function (this: Element, selector) {
    return selector === ":hover"
      ? isPointerInLane && this.classList.contains("board-lane")
      : matches.call(this, selector);
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.documentElement.style.removeProperty("--dur-2");
  document.body.replaceChildren();
});

describe("useSelfMoves", () => {
  const announceFor = (card: WorkCard | undefined, signal: AbortSignal) =>
    moves.announce(MOVE, { card, findTargets: () => [findCard("moving")], signal });

  it("announces cause for 760ms (80ms under Reduce motion), and passes through cause-less or non-move changes immediately", async () => {
    document.documentElement.style.setProperty("--dur-2", "200ms");
    drawBoard();
    render(<Harness />);

    const result = { value: null as boolean | null };
    void announceFor(buildAfter("landed").cards[1], new AbortController().signal).then(
      (isReady) => {
        result.value = isReady;
      },
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(findCard("moving").querySelector(".card-cause")?.textContent).toBe(
      "Pull request #6221 merged",
    );
    expect(findCard("moving").hasAttribute("data-cause")).toBe(true);
    await vi.advanceTimersByTimeAsync(759);
    expect(result.value).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(result.value).toBe(true);

    // Reduce motion holds only 80ms.
    document.documentElement.style.setProperty("--dur-2", "0s");
    const reduced = { value: null as boolean | null };
    void announceFor(buildAfter("landed").cards[1], new AbortController().signal).then(
      (isReady) => {
        reduced.value = isReady;
      },
    );
    await vi.advanceTimersByTimeAsync(80);
    expect(reduced.value).toBe(true);

    // Cause-less move and non-move changes proceed immediately with no label.
    document.body.replaceChildren();
    drawBoard();
    const signal = new AbortController().signal;
    expect(await announceFor(buildCard("moving", { stage: "landed" }), signal)).toBe(true);
    expect(
      await moves.announce(
        { kind: "arrival", cardId: "moving", key: "arrival:moving" },
        { card: buildAfter("landed").cards[1], findTargets: () => [], signal },
      ),
    ).toBe(true);
    expect(document.querySelector(".card-cause")).toBeNull();
  });

  it("pauses announce while dragging until drop, and removes label on abort", async () => {
    document.documentElement.style.setProperty("--dur-2", "200ms");
    drawBoard();
    const { rerender } = render(<Harness />);

    const result = { value: null as boolean | null };
    void announceFor(buildAfter("landed").cards[1], new AbortController().signal).then(
      (isReady) => {
        result.value = isReady;
      },
    );
    await vi.advanceTimersByTimeAsync(300);
    rerender(<Harness isCarrying />);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(result.value).toBeNull();
    rerender(<Harness />);
    await vi.advanceTimersByTimeAsync(300);
    expect(result.value).toBe(true);

    // Abort clears label and resolves false.
    document.body.replaceChildren();
    drawBoard();
    const controller = new AbortController();
    const aborted = { value: null as boolean | null };
    void announceFor(buildAfter("landed").cards[1], controller.signal).then((isReady) => {
      aborted.value = isReady;
    });
    await vi.advanceTimersByTimeAsync(300);
    expect(document.querySelector(".card-cause")).not.toBeNull();
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(document.querySelector(".card-cause")).toBeNull();
    expect(findCard("moving").hasAttribute("data-cause")).toBe(false);
    expect(aborted.value).toBe(false);
  });

  it("transfers cause label to arrived card and clears it after arrival; ignores un-released moves", async () => {
    document.documentElement.style.setProperty("--dur-2", "200ms");
    const scroller = drawBoard();
    render(<Harness />);

    // Without noteReleased, draw does not create a dent.
    moves.draw(scroller, { shown: BEFORE, next: buildAfter("building") }, "self", () => {
      findCard("moving").remove();
    });
    expect(findDent()).toBeNull();

    document.body.replaceChildren();
    const nextScroller = drawBoard();
    void moves.announce(MOVE, {
      card: buildAfter("building").cards[1],
      findTargets: () => [findCard("moving")],
      signal: new AbortController().signal,
    });
    await vi.advanceTimersByTimeAsync(0);
    const label = document.querySelector(".card-cause")!;

    drawMove(nextScroller, "building");
    const arrived = nextScroller.querySelector('[data-stage="building"] [data-card-id="moving"]')!;
    expect(arrived.querySelector(".card-cause")).toBe(label);
    expect(document.querySelectorAll(".card-cause")).toHaveLength(1);
    expect(arrived.hasAttribute("data-landing")).toBe(true);

    await vi.advanceTimersByTimeAsync(1_400);
    expect(document.querySelector(".card-cause")).toBeNull();
    expect(arrived.hasAttribute("data-landing")).toBe(false);
  });

  it("places a dent in the moved card's spot for 1.5s and closes once pointer is outside the lane", async () => {
    render(<Harness />);
    const scroller = drawBoard();
    drawMove(scroller, "landed");

    const cell = scroller.querySelector(".board-cell")!;
    expect([...cell.children].map((child) => child.getAttribute("data-card-id"))).toEqual([
      null,
      "below",
    ]);
    expect(findDent()).not.toBeNull();

    await vi.advanceTimersByTimeAsync(1_499);
    expect(findDent()).not.toBeNull();
    await vi.advanceTimersByTimeAsync(300);
    expect(findDent()).toBeNull();
  });

  it("holds dent open while pointer hovers lane (including returning mid-wait), closes on leave, and caps at 60s", async () => {
    render(<Harness />);

    // Returning pointer during the 1.5s hold keeps dent open until pointer leaves.
    drawMove(drawBoard(), "landed");
    await vi.advanceTimersByTimeAsync(1_000);
    isPointerInLane = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(findDent()).not.toBeNull();
    isPointerInLane = false;
    await vi.advanceTimersByTimeAsync(500);
    expect(findDent()).toBeNull();

    // Parked pointer closes at 60s max.
    document.body.replaceChildren();
    isPointerInLane = true;
    drawMove(drawBoard(), "landed");
    await vi.advanceTimersByTimeAsync(62_000);
    expect(findDent()).toBeNull();
  });

  it("removes the dent immediately when the screen unmounts", async () => {
    const { unmount } = render(<Harness />);
    isPointerInLane = true;
    drawMove(drawBoard(), "landed");
    expect(findDent()).not.toBeNull();

    act(() => {
      unmount();
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(findDent()).toBeNull();
  });
});
