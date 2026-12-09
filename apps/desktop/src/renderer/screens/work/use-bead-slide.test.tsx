/**
 * Tests sliding a bead along a folded Initiative line as the user does it:
 * pressing, moving the pointer, letting go, and the keys.
 */
import { useRef, useState, type JSX } from "react";
import { flushSync } from "react-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render } from "@testing-library/react";
import { applyCardMove, type CardMove } from "@hercule/client-core/work";
import { arrangeTestBoard, buildBoard, buildCard } from "@hercule/client-core/work/testing";
import { BOARD_STAGES, type BoardStage, type WorkCard } from "@hercule/contract";
import { findBody } from "../../app/motion/body";
import { BoardDesk } from "./board-desk";
import { InitiativeRow } from "./initiative-row";
import { useBeadSlide } from "./use-bead-slide";

const INITIATIVES = [
  { id: "platform", name: "Retire the scheduler", hue: 245, projectId: "core" },
] as const;
const PROJECTS = [{ id: "core", name: "Core" }];

const CARDS: readonly WorkCard[] = [
  buildCard("queue", { title: "Queue", initiativeId: "platform", projectId: "core" }),
  buildCard("workers", {
    title: "Workers",
    initiativeId: "platform",
    projectId: "core",
    stage: "building",
  }),
];

const COLUMN_WIDTH = 140;
const BEAD_SIZE = 9;
const BEAD_GAP = 14;
const columnLeft = (stage: BoardStage): number => 200 + 150 * BOARD_STAGES.indexOf(stage);

const layOut = (element: HTMLElement): DOMRect => {
  const offset = findBody(element)?.values ?? { x: 0, y: 0 };
  if (element.classList.contains("board-scroll")) return new DOMRect(0, 0, 1200, 800);
  if (element.classList.contains("board-stage")) {
    return new DOMRect(columnLeft(element.dataset["stage"] as BoardStage), 54, COLUMN_WIDTH, 32);
  }
  if (element.dataset["foldRow"] !== undefined) return new DOMRect(200, 100, 900, 22);
  if (element.dataset["beadTaskId"] !== undefined) {
    const cell = element.closest<HTMLElement>("[data-stage]")!;
    const index = [...cell.querySelectorAll("[data-bead-task-id]")].indexOf(element);
    return new DOMRect(
      columnLeft(cell.dataset["stage"] as BoardStage) + index * BEAD_GAP + offset.x,
      105 + offset.y,
      BEAD_SIZE,
      BEAD_SIZE,
    );
  }
  return new DOMRect(0, 0, 0, 0);
};

interface Harness {
  readonly moveCard: ReturnType<typeof vi.fn<(move: CardMove, words: string) => void>>;
  readonly onPressBead: ReturnType<typeof vi.fn<(taskId: string) => void>>;
  readonly onCarryingChange: ReturnType<typeof vi.fn<(isCarrying: boolean) => void>>;
  readonly drawn: { readonly isCarrying: boolean; readonly queueStage: BoardStage }[];
}

function Board({ harness }: { readonly harness: Harness }): JSX.Element {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [cards, setCards] = useState(CARDS);
  const [isCarrying, setIsCarrying] = useState(false);
  harness.drawn.push({
    isCarrying,
    queueStage: cards.find((each) => each.id === "queue")!.stage,
  });
  const arranged = arrangeTestBoard(buildBoard(...cards), {
    projects: PROJECTS,
    initiatives: INITIATIVES,
    place: "top",
  }).everyLane.find((each) => each.lane.initiative?.isRow === true)!;
  useBeadSlide({
    scrollRef,
    cards,
    projects: PROJECTS,
    initiatives: INITIATIVES,
    isCarrying,
    onCarryingChange: (isCarryingNow) => {
      harness.onCarryingChange(isCarryingNow);
      setIsCarrying(isCarryingNow);
    },
    moveCard: (move, words) => {
      harness.moveCard(move, words);
      flushSync(() => {
        setCards(applyCardMove(buildBoard(...cards), move).cards);
      });
    },
  });
  return (
    <BoardDesk
      toolbar={null}
      overlays={null}
      stageCounts={null}
      laneLabels="side-labels"
      isOffline={false}
      isCarrying={isCarrying}
      hasSheet={false}
      isArriving={false}
      state="board"
      scrollRef={scrollRef}
    >
      <InitiativeRow
        arrangedLane={arranged}
        facts={null}
        plugins={[]}
        tabStop={null}
        isStill
        canWriteSummaries={false}
        selectedIds={new Set()}
        onToggleRow={() => {}}
        onEditInitiative={() => {}}
        onPressBead={harness.onPressBead}
        onToggleCell={() => {}}
        onToggleStack={() => {}}
        onPressCard={() => {}}
        onFocusCard={() => {}}
      />
    </BoardDesk>
  );
}

const renderBoard = () => {
  const harness: Harness = {
    moveCard: vi.fn(),
    onPressBead: vi.fn(),
    onCarryingChange: vi.fn(),
    drawn: [],
  };
  const view = render(<Board harness={harness} />);
  const scroller = view.container.querySelector<HTMLElement>(".board-scroll")!;
  return {
    ...harness,
    scroller,
    unmount: view.unmount,
    isCarrying: (): boolean => view.container.querySelector("[data-carrying]") !== null,
    bead: (taskId: string): HTMLElement =>
      view.container.querySelector<HTMLElement>(`[data-bead-task-id="${taskId}"]`)!,
    stageOf: (taskId: string): string | undefined =>
      view.container
        .querySelector<HTMLElement>(`[data-bead-task-id="${taskId}"]`)
        ?.closest<HTMLElement>("[data-stage]")?.dataset["stage"],
  };
};

const press = (element: Element, x: number): void => {
  fireEvent.pointerDown(element, {
    pointerId: 1,
    button: 0,
    isPrimary: true,
    clientX: x,
    clientY: 110,
  });
};

const moveTo = (scroller: Element, x: number): void => {
  fireEvent.pointerMove(scroller, { pointerId: 1, isPrimary: true, clientX: x, clientY: 110 });
};

const release = (scroller: Element, x: number): void => {
  fireEvent.pointerUp(scroller, { pointerId: 1, isPrimary: true, clientX: x, clientY: 110 });
};

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    return layOut(this);
  });
  const held = new Set<number>();
  Element.prototype.setPointerCapture = (id: number) => void held.add(id);
  Element.prototype.releasePointerCapture = (id: number) => void held.delete(id);
  Element.prototype.hasPointerCapture = (id: number) => held.has(id);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    },
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("useBeadSlide", () => {
  it("lifts bead at 1.5x scale, drops with stage-only move in same draw as clearing carrying, and suppresses trailing click", () => {
    const board = renderBoard();
    const queue = board.bead("queue");

    press(queue, columnLeft("exploring") + 4);
    expect(board.isCarrying()).toBe(false);

    moveTo(board.scroller, columnLeft("exploring") + 64);
    expect(board.isCarrying()).toBe(true);
    expect(queue.dataset["held"]).toBeDefined();
    expect(findBody(queue)!.values).toMatchObject({ x: 60, s: 1.5 });

    moveTo(board.scroller, columnLeft("building") + 20);
    board.drawn.length = 0;
    release(board.scroller, columnLeft("building") + 20);

    expect(board.moveCard).toHaveBeenCalledTimes(1);
    expect(board.moveCard.mock.calls[0]![0]).toEqual({ taskId: "queue", stage: "building" });
    expect(board.stageOf("queue")).toBe("building");
    expect(board.bead("queue").dataset["held"]).toBeUndefined();
    expect(board.isCarrying()).toBe(false);
    expect(board.drawn).toEqual([{ isCarrying: false, queueStage: "building" }]);

    fireEvent.click(board.bead("queue"));
    expect(board.onPressBead).not.toHaveBeenCalled();
  });

  it("returns bead home without moving when dropped on own stage or cancelled with Esc", () => {
    const board = renderBoard();
    const queue = board.bead("queue");

    press(queue, columnLeft("exploring") + 4);
    moveTo(board.scroller, columnLeft("exploring") + 80);
    release(board.scroller, columnLeft("exploring") + 80);

    expect(board.moveCard).not.toHaveBeenCalled();
    expect(queue.dataset["held"]).toBeUndefined();
    expect(findBody(queue)!.values).toMatchObject({ x: 0, s: 1 });
    expect(board.isCarrying()).toBe(false);

    press(queue, columnLeft("exploring") + 4);
    moveTo(board.scroller, columnLeft("building") + 20);
    expect(board.isCarrying()).toBe(true);
    fireEvent.keyDown(document.body, { key: "Escape" });
    release(board.scroller, columnLeft("building") + 20);

    expect(board.moveCard).not.toHaveBeenCalled();
    expect(queue.dataset["held"]).toBeUndefined();
    expect(board.stageOf("queue")).toBe("exploring");
    expect(board.isCarrying()).toBe(false);
  });

  it("treats a small press as a click opening the Task without carrying", () => {
    const board = renderBoard();
    const queue = board.bead("queue");

    press(queue, columnLeft("exploring") + 4);
    moveTo(board.scroller, columnLeft("exploring") + 6);
    expect(board.isCarrying()).toBe(false);
    release(board.scroller, columnLeft("exploring") + 6);
    fireEvent.click(queue);

    expect(board.moveCard).not.toHaveBeenCalled();
    expect(queue.dataset["held"]).toBeUndefined();
    expect(board.onPressBead).toHaveBeenCalledExactlyOnceWith("queue");
  });

  it("clears carrying if unmounted while holding a bead", () => {
    const board = renderBoard();
    press(board.bead("queue"), columnLeft("exploring") + 4);
    moveTo(board.scroller, columnLeft("exploring") + 64);

    board.unmount();

    expect(board.onCarryingChange.mock.calls.map(([isCarrying]) => isCarrying)).toEqual([
      true,
      false,
    ]);
  });

  it("moves beads by Shift+ArrowRight/Left keeping focus, ignores Shift+ArrowLeft at first stage, and walks on plain arrows", () => {
    const board = renderBoard();
    board.bead("queue").focus();

    fireEvent.keyDown(board.bead("queue"), { key: "ArrowLeft", shiftKey: true });
    expect(board.moveCard).not.toHaveBeenCalled();

    fireEvent.keyDown(board.bead("queue"), { key: "ArrowRight" });
    expect(board.moveCard).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(board.bead("workers"));

    fireEvent.keyDown(board.bead("workers"), { key: "ArrowLeft", shiftKey: true });
    expect(board.moveCard.mock.calls[0]![0]).toEqual({ taskId: "workers", stage: "planned" });

    board.bead("queue").focus();
    fireEvent.keyDown(board.bead("queue"), { key: "ArrowRight", shiftKey: true });
    expect(board.moveCard.mock.calls[1]![0]).toEqual({ taskId: "queue", stage: "planned" });
    expect(board.stageOf("queue")).toBe("planned");
    expect(document.activeElement).toBe(board.bead("queue"));
  });
});
