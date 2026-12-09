/**
 * Tests carrying a card as the user does it: pressing, moving the pointer,
 * letting go, merging, multi-select, stacks, scrolling, and the ways a carry
 * ends without a drop.
 */
import { useRef, useState, type JSX } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import {
  arrangeLanes,
  buildBoardFolds,
  buildLanes,
  buildStackId,
  CARD_NOT_EXACT_NOTE,
  groupBoardByContext,
  STAGE_NAMES,
  type CardMove,
  type MergeCheckResult,
  type MergeDecision,
} from "@hercule/client-core/work";
import { buildBoard, buildCard, buildPlace } from "@hercule/client-core/work/testing";
import {
  BOARD_STAGES,
  type BoardStage,
  type EntityPlace,
  type WorkCard,
  type WorkStackCandidate,
} from "@hercule/contract";
import { findBody } from "../../app/motion/body";
import { BoardDesk } from "./board-desk";
import { BoardLane } from "./board-lane";
import { useBoardDrag } from "./use-board-drag";

const PROJECTS = [
  { id: "storefront", name: "Storefront" },
  { id: "warehouse", name: "Warehouse" },
];

const STOREFRONT_CARDS: readonly WorkCard[] = [
  buildCard("refund-emails", { title: "Refund emails", projectId: "storefront" }),
  buildCard("delivery-slots", { title: "Delivery slots", projectId: "storefront" }),
  buildCard("gift-wrap", { title: "Gift wrap", projectId: "storefront" }),
  buildCard("promo-codes", { title: "Promo codes", projectId: "storefront", stage: "building" }),
];

const CARDS: readonly WorkCard[] = [
  ...STOREFRONT_CARDS,
  buildCard("pick-lists", { title: "Pick lists", projectId: "warehouse" }),
];

// ---------- A layout for jsdom ----------

const COLUMN_WIDTH = 140;
const CARD_HEIGHT = 90;
const CARD_GAP = 20;
const LANE_HEAD = 40;
const LANE_PADDING = 30;
const FOLDED_LANE_HEIGHT = 44;
const SHEET_HEIGHT = 26;
const MEMBERS_TOP = 14;

const columnLeft = (stage: BoardStage): number => 200 + 150 * BOARD_STAGES.indexOf(stage);

const readStubbedHeight = (element: HTMLElement): number => {
  if (element.dataset["dragged"] !== undefined) return 0;
  if (element.classList.contains("board-slot")) return Number.parseFloat(element.style.height);
  if (element.classList.contains("board-stack")) {
    const members = element.querySelectorAll(
      ".board-stack-members > [data-card-id]:not([data-dragged])",
    );
    return (
      CARD_HEIGHT +
      SHEET_HEIGHT +
      (members.length === 0
        ? 0
        : MEMBERS_TOP + members.length * CARD_HEIGHT + (members.length - 1) * CARD_GAP)
    );
  }
  return element.dataset["cardId"] === undefined ? 0 : CARD_HEIGHT;
};

const stackHeight = (cell: Element): number => {
  const rows = [...cell.children].filter(
    (child): child is HTMLElement => child instanceof HTMLElement && readStubbedHeight(child) > 0,
  );
  return (
    rows.reduce((sum, row) => sum + readStubbedHeight(row), 0) +
    CARD_GAP * Math.max(0, rows.length - 1)
  );
};

const laneHeight = (lane: Element): number =>
  lane.classList.contains("is-folded")
    ? FOLDED_LANE_HEIGHT
    : LANE_HEAD +
      LANE_PADDING +
      Math.max(0, ...[...lane.querySelectorAll(".board-cell")].map(stackHeight));

const laneTop = (lane: Element): number => {
  let top = 0;
  for (
    let before = lane.previousElementSibling;
    before !== null;
    before = before.previousElementSibling
  ) {
    top += laneHeight(before);
  }
  return top;
};

const layOut = (element: HTMLElement): DOMRect => {
  const offset = findBody(element)?.values ?? { x: 0, y: 0 };
  const scrolled = element.closest(".board-scroll")?.scrollTop ?? 0;
  const rect = (left: number, top: number, width: number, height: number): DOMRect =>
    new DOMRect(left + offset.x, top + offset.y - scrolled, width, height);
  const lane = element.closest(".board-lane");
  if (element.classList.contains("board-scroll")) return new DOMRect(0, 0, 1200, 800);
  if (element.classList.contains("board-stage")) {
    return rect(columnLeft(element.dataset["stage"] as BoardStage), 54, COLUMN_WIDTH, 32);
  }
  if (element.classList.contains("board-lane")) {
    return rect(0, laneTop(element), 1200, laneHeight(element));
  }
  const cell = element.closest(".board-cell");
  if (element.classList.contains("board-cell") && lane !== null) {
    return rect(
      columnLeft(element.dataset["stage"] as BoardStage),
      laneTop(lane) + LANE_HEAD,
      COLUMN_WIDTH,
      stackHeight(element),
    );
  }
  if (cell instanceof HTMLElement && lane !== null && readStubbedHeight(element) > 0) {
    let above = 0;
    const row = element.parentElement?.classList.contains("board-stack")
      ? element.parentElement
      : element;
    for (
      let before = row.previousElementSibling;
      before !== null;
      before = before.previousElementSibling
    ) {
      const height = before instanceof HTMLElement ? readStubbedHeight(before) : 0;
      if (height > 0) above += height + CARD_GAP;
    }
    return rect(
      columnLeft(cell.dataset["stage"] as BoardStage),
      laneTop(lane) + LANE_HEAD + above,
      COLUMN_WIDTH,
      readStubbedHeight(element),
    );
  }
  return new DOMRect(0, 0, 0, 0);
};

// ---------- The board under test ----------

interface Harness {
  readonly moveCard: ReturnType<
    typeof vi.fn<(move: CardMove, words: string, note?: string) => void>
  >;
  readonly moveCards: ReturnType<
    typeof vi.fn<
      (
        moves: readonly CardMove[],
        describe: (moves: readonly CardMove[]) => string,
        note?: string,
      ) => void
    >
  >;
  readonly selectedIds: ReadonlySet<string>;
  readonly onCarryingChange: ReturnType<typeof vi.fn<(isCarrying: boolean) => void>>;
  readonly say: ReturnType<typeof vi.fn<(text: string) => void>>;
  readonly settleMerge: ReturnType<
    typeof vi.fn<(sourceCardId: string, targetCardId: string, decision: MergeDecision) => boolean>
  >;
  readonly checkMerge: ReturnType<
    typeof vi.fn<(sourceCardId: string, targetCardId: string) => Promise<MergeCheckResult>>
  >;
  readonly onOpenCard: ReturnType<typeof vi.fn<(card: WorkCard) => void>>;
  readonly stack?: {
    readonly candidates: readonly WorkStackCandidate[];
    readonly openedIds: ReadonlySet<string>;
  };
}

function Board({
  drawnCards,
  cards,
  foldedLaneIds,
  places,
  harness,
}: {
  readonly drawnCards: readonly WorkCard[];
  readonly cards: readonly WorkCard[];
  readonly foldedLaneIds: ReadonlySet<string>;
  readonly places?: readonly EntityPlace[] | undefined;
  readonly harness: Harness;
}): JSX.Element {
  const scrollRef = useRef<HTMLDivElement>(null);
  const lanes =
    places === undefined
      ? buildLanes({ cards: drawnCards }, PROJECTS)
      : groupBoardByContext(
          {
            ...buildBoard(...drawnCards),
            places,
            groupings: [{ kind: "acme/project", caption: "Acme project" }],
          },
          "acme/project",
        );
  const arrangedLanes = arrangeLanes(lanes, {
    folds: buildBoardFolds({ saved: { foldedLaneIds } }),
    openedCellIds: new Set(),
    openedStackIds: harness.stack?.openedIds ?? new Set(),
    stackCandidates: harness.stack?.candidates ?? [],
  });
  const [isCarrying, setIsCarrying] = useState(false);
  useBoardDrag({
    scrollRef,
    cards,
    projects: PROJECTS,
    initiatives: [],
    arrangedLanes,
    selectedIds: harness.selectedIds,
    moveCard: harness.moveCard,
    moveCards: harness.moveCards,
    say: harness.say,
    settleMerge: harness.settleMerge,
    checkMerge: harness.checkMerge,
    onCarryingChange: (isCarryingNow) => {
      harness.onCarryingChange(isCarryingNow);
      setIsCarrying(isCarryingNow);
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
      <div className="board-lanes">
        {arrangedLanes.map((each) => (
          <BoardLane
            key={each.lane.id}
            arrangedLane={each}
            plugins={[]}
            tabStop={null}
            isStill
            canWriteSummaries={false}
            selectedIds={harness.selectedIds}
            onToggleLane={() => {}}
            onToggleCell={() => {}}
            onToggleStack={() => {}}
            onAddTask={() => {}}
            onPressCard={harness.onOpenCard}
            onFocusCard={() => {}}
          />
        ))}
      </div>
    </BoardDesk>
  );
}

const renderBoard = (
  cards: readonly WorkCard[] = CARDS,
  foldedLaneIds: ReadonlySet<string> = new Set(),
  selectedIds: ReadonlySet<string> = new Set(),
  places?: readonly EntityPlace[],
  stack?: Harness["stack"],
) => {
  const harness: Harness = {
    ...(stack === undefined ? {} : { stack }),
    selectedIds,
    onCarryingChange: vi.fn(),
    moveCard: vi.fn(),
    moveCards: vi.fn(),
    say: vi.fn(),
    settleMerge: vi.fn((_sourceCardId, _targetCardId, decision) => decision.kind !== "refused"),
    checkMerge: vi.fn(() => Promise.resolve({ kind: "allowed" } as const)),
    onOpenCard: vi.fn(),
  };
  const view = render(
    <Board
      drawnCards={cards}
      cards={cards}
      foldedLaneIds={foldedLaneIds}
      places={places}
      harness={harness}
    />,
  );
  const scroller = view.container.querySelector<HTMLElement>(".board-scroll")!;
  return {
    moveCard: harness.moveCard,
    moveCards: harness.moveCards,
    say: harness.say,
    settleMerge: harness.settleMerge,
    checkMerge: harness.checkMerge,
    onOpenCard: harness.onOpenCard,
    onCarryingChange: harness.onCarryingChange,
    isCarrying: (): boolean =>
      view.container.querySelector(".work-desk")?.hasAttribute("data-carrying") === true,
    scroller,
    rerenderWith: (next: readonly WorkCard[], folded: ReadonlySet<string> = foldedLaneIds) => {
      view.rerender(
        <Board drawnCards={next} cards={next} foldedLaneIds={folded} harness={harness} />,
      );
    },
    changeBoardBehindCarry: (current: readonly WorkCard[]) => {
      view.rerender(
        <Board
          drawnCards={cards}
          cards={current}
          foldedLaneIds={foldedLaneIds}
          harness={harness}
        />,
      );
    },
    unmount: view.unmount,
    card: (id: string): HTMLElement =>
      view.container.querySelector<HTMLElement>(`[data-card-id="${id}"]`)!,
    cardIn: (laneId: string, id: string): HTMLElement =>
      view.container.querySelector<HTMLElement>(
        `[data-lane-id="${laneId}"] [data-card-id="${id}"]`,
      )!,
    ghost: (): HTMLElement | null => document.querySelector<HTMLElement>(".board-carry .desk-card"),
    slot: (): HTMLElement | null => document.querySelector<HTMLElement>(".board-slot"),
    readCell: (laneId: string, stage: BoardStage): string[] =>
      [
        ...view.container.querySelectorAll<HTMLElement>(
          `.board-cell[data-lane-id="${laneId}"][data-stage="${stage}"] > *`,
        ),
      ]
        .filter((child) => child.dataset["dragged"] === undefined)
        .map((child) =>
          child.classList.contains("board-slot")
            ? "slot"
            : child.classList.contains("board-stack")
              ? `stack:${(child.firstElementChild as HTMLElement).dataset["cardId"] ?? "?"}`
              : (child.dataset["cardId"] ?? "?"),
        ),
  };
};

const columnX = (stage: BoardStage): number => columnLeft(stage) + 20;
const rowY = (index: number): number => LANE_HEAD + 20 + index * (CARD_HEIGHT + CARD_GAP);

const press = (element: Element, x: number, y: number): void => {
  fireEvent.pointerDown(element, {
    pointerId: 1,
    button: 0,
    isPrimary: true,
    clientX: x,
    clientY: y,
  });
};

const moveTo = (scroller: Element, x: number, y: number): void => {
  fireEvent.pointerMove(scroller, { pointerId: 1, isPrimary: true, clientX: x, clientY: y });
};

const release = (scroller: Element, x: number, y: number): void => {
  fireEvent.pointerUp(scroller, { pointerId: 1, isPrimary: true, clientX: x, clientY: y });
};

const useFakeClock = (): void => {
  vi.useFakeTimers({
    toFake: [
      "requestAnimationFrame",
      "cancelAnimationFrame",
      "performance",
      "setTimeout",
      "clearTimeout",
    ],
  });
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
  if (vi.isFakeTimers()) vi.advanceTimersByTime(4000);
  vi.useRealTimers();
  document.documentElement.style.removeProperty("--dur-2");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe("pressing and carrying a card", () => {
  it("keeps small presses as clicks, ignores secondary button, lifts past 5px capturing on scroller, and tracks 1:1", () => {
    const setPointerCapture = vi.spyOn(Element.prototype, "setPointerCapture");
    const board = renderBoard();
    const card = board.card("refund-emails");

    // Secondary button does not lift.
    fireEvent.pointerDown(card, {
      pointerId: 1,
      button: 2,
      isPrimary: true,
      clientX: 220,
      clientY: 70,
    });
    moveTo(board.scroller, 220, 120);
    expect(board.ghost()).toBeNull();

    // Below 5px stays a click and opens card.
    press(card, 220, 70);
    moveTo(board.scroller, 223, 73);
    release(board.scroller, 223, 73);
    fireEvent.click(card);
    expect(board.ghost()).toBeNull();
    expect(board.isCarrying()).toBe(false);
    expect(board.moveCard).not.toHaveBeenCalled();
    expect(board.onOpenCard).toHaveBeenCalledOnce();

    // Past 5px lifts into carry layer, captures on scroller, hides source, opens slot, tracks 1:1.
    const second = board.card("delivery-slots");
    press(second, 220, rowY(1));
    moveTo(board.scroller, 224, rowY(1) + 6);
    expect(setPointerCapture).toHaveBeenCalledOnce();
    expect(setPointerCapture.mock.contexts[0]).toBe(board.scroller);
    expect(board.isCarrying()).toBe(true);
    expect(board.ghost()?.textContent).toContain("Delivery slots");
    expect(board.ghost()?.hasAttribute("data-card-id")).toBe(false);
    expect(board.ghost()?.hasAttribute("role")).toBe(false);
    expect(second.hasAttribute("data-dragged")).toBe(true);
    expect(board.readCell("storefront", "exploring")).toEqual([
      "refund-emails",
      "slot",
      "gift-wrap",
    ]);

    moveTo(board.scroller, 500, 300);
    const offset = findBody(board.ghost()!)!.values;
    expect(offset.x).toBe(500 - 224);
    expect(offset.y).toBe(300 - (rowY(1) + 6));
  });

  it("leans with velocity up to 1.2deg during fast movement and straightens when still", () => {
    const board = renderBoard();
    document.documentElement.style.setProperty("--dur-2", "200ms");
    useFakeClock();
    press(board.card("refund-emails"), 220, 70);
    moveTo(board.scroller, 220, 76);

    vi.advanceTimersByTime(16);
    moveTo(board.scroller, 620, 135);
    vi.advanceTimersByTime(48);
    const tilt = findBody(board.ghost()!)!.values.r;
    expect(tilt).toBeGreaterThan(0.2);
    expect(tilt).toBeLessThan(1.21);

    vi.advanceTimersByTime(1500);
    expect(Math.abs(findBody(board.ghost()!)!.values.r)).toBeLessThan(0.01);
  });
});

describe("dropping a card", () => {
  it("drops into another stage with afterTaskId, swallows trailing click, and caps drop above a closed cell's more line", () => {
    const board = renderBoard();
    press(board.card("refund-emails"), 220, 70);
    moveTo(board.scroller, 220, 76);
    moveTo(board.scroller, columnX("building"), rowY(0) + 40);
    expect(board.readCell("storefront", "building")).toEqual(["promo-codes", "slot"]);
    release(board.scroller, columnX("building"), rowY(0) + 40);

    expect(board.moveCard).toHaveBeenCalledExactlyOnceWith(
      { taskId: "refund-emails", stage: "building", afterTaskId: "promo-codes" },
      `Moved "Refund emails" to ${STAGE_NAMES.building}`,
      undefined,
    );
    expect(board.ghost()).toBeNull();
    expect(board.slot()).toBeNull();
    expect(board.card("refund-emails").hasAttribute("data-dragged")).toBe(false);
    expect(board.isCarrying()).toBe(false);

    // Trailing click after drag is swallowed.
    fireEvent.click(board.card("refund-emails"));
    expect(board.onOpenCard).not.toHaveBeenCalled();
    board.unmount();

    // Closed long cell caps drop before its last visible row.
    const building = ["b1", "b2", "b3", "b4", "b5", "b6"].map((id) =>
      buildCard(id, { title: id, projectId: "storefront", stage: "building" }),
    );
    const longBoard = renderBoard([...STOREFRONT_CARDS.slice(0, 3), ...building]);
    press(longBoard.card("gift-wrap"), 220, rowY(2));
    moveTo(longBoard.scroller, 220, rowY(2) + 6);
    moveTo(longBoard.scroller, columnX("building"), rowY(3) + 80);
    expect(longBoard.readCell("storefront", "building")).toEqual([
      "b1",
      "b2",
      "b3",
      "slot",
      "b4",
      "?",
    ]);
    release(longBoard.scroller, columnX("building"), rowY(3) + 80);
    expect(longBoard.moveCard.mock.calls[0]![0]).toEqual({
      taskId: "gift-wrap",
      stage: "building",
      afterTaskId: "b3",
    });
  });

  it("moves across Project lanes (omitting unchanged stage) and onto folded lanes without a slot", () => {
    const board = renderBoard();
    press(board.card("refund-emails"), 220, 70);
    moveTo(board.scroller, 220, 76);
    const warehouseY = 40 + 30 + 3 * 90 + 2 * 20 + 40 + 20;
    moveTo(board.scroller, columnX("exploring"), warehouseY);
    release(board.scroller, columnX("exploring"), warehouseY);
    expect(board.moveCard.mock.calls[0]![0]).toMatchObject({
      taskId: "refund-emails",
      projectId: "warehouse",
    });
    expect(board.moveCard.mock.calls[0]![0]).not.toHaveProperty("stage");
    board.unmount();

    const folded = renderBoard(CARDS, new Set(["warehouse"]));
    press(folded.card("refund-emails"), 220, 70);
    moveTo(folded.scroller, 220, 76);
    const foldedLaneY = laneTop(folded.scroller.querySelector('[data-lane-id="warehouse"]')!) + 20;
    moveTo(folded.scroller, columnX("planned"), foldedLaneY);
    expect(folded.slot()).toBeNull();
    expect(
      folded.scroller.querySelector('[data-lane-id="warehouse"]')!.hasAttribute("data-drop-target"),
    ).toBe(true);
    release(folded.scroller, columnX("planned"), foldedLaneY);
    expect(folded.moveCard.mock.calls[0]![0]).toEqual({
      taskId: "refund-emails",
      stage: "planned",
      projectId: "warehouse",
    });
  });

  it("handles board changes behind carry: fallback when predecessor gone, cancel when carried card gone, exact when unrelated", () => {
    const WITH_SECOND_BUILDING = [
      ...CARDS,
      buildCard("stock-sync", { title: "Stock sync", projectId: "storefront", stage: "building" }),
    ];
    const carryBetween = (board: ReturnType<typeof renderBoard>): void => {
      press(board.card("refund-emails"), 220, 70);
      moveTo(board.scroller, 220, 76);
      moveTo(board.scroller, columnX("building"), rowY(0) + 60);
    };

    // Predecessor gone -> falls back to last card with note.
    const b1 = renderBoard(WITH_SECOND_BUILDING);
    carryBetween(b1);
    b1.changeBoardBehindCarry(WITH_SECOND_BUILDING.filter((card) => card.id !== "promo-codes"));
    release(b1.scroller, columnX("building"), rowY(0) + 60);
    expect(b1.moveCard).toHaveBeenCalledExactlyOnceWith(
      { taskId: "refund-emails", stage: "building", afterTaskId: "stock-sync" },
      `Moved "Refund emails" to ${STAGE_NAMES.building}`,
      CARD_NOT_EXACT_NOTE,
    );
    b1.unmount();

    // Carried card gone -> sends nothing and announces.
    const b2 = renderBoard(WITH_SECOND_BUILDING);
    carryBetween(b2);
    b2.changeBoardBehindCarry(WITH_SECOND_BUILDING.filter((card) => card.id !== "refund-emails"));
    release(b2.scroller, columnX("building"), rowY(0) + 60);
    expect(b2.moveCard).not.toHaveBeenCalled();
    expect(b2.say).toHaveBeenCalledExactlyOnceWith(
      "The Task has left the board, so it was not moved.",
    );
    expect(b2.isCarrying()).toBe(false);
    b2.unmount();

    // Unrelated card gone -> exact move with no note.
    const b3 = renderBoard(WITH_SECOND_BUILDING);
    carryBetween(b3);
    b3.changeBoardBehindCarry(WITH_SECOND_BUILDING.filter((card) => card.id !== "pick-lists"));
    release(b3.scroller, columnX("building"), rowY(0) + 60);
    expect(b3.moveCard.mock.calls[0]![0]).toEqual({
      taskId: "refund-emails",
      stage: "building",
      afterTaskId: "promo-codes",
    });
    expect(b3.moveCard.mock.calls[0]![2]).toBeUndefined();
    expect(b3.say).not.toHaveBeenCalled();
  });

  it("for a Task under two outside places, lifts only the pressed copy and drops with stage only", () => {
    const DEPOT = buildPlace("acme:project:depot", "Depot");
    const RETURNS = buildPlace("acme:project:returns", "Returns");
    const DEPOT_LANE = `place:${DEPOT.ref}`;
    const RETURNS_LANE = `place:${RETURNS.ref}`;
    const SHARED_CARDS = [
      buildCard("both", { title: "Both", contextRefs: [DEPOT.ref, RETURNS.ref] }),
      buildCard("depot-only", { title: "Depot only", contextRefs: [DEPOT.ref] }),
      buildCard("returns-only", { title: "Returns only", contextRefs: [RETURNS.ref] }),
    ];
    const board = renderBoard(SHARED_CARDS, new Set(), new Set(), [DEPOT, RETURNS]);
    const pointOn = (laneId: string, stage: BoardStage) => ({
      x: columnX(stage),
      y: laneTop(board.scroller.querySelector(`[data-lane-id="${laneId}"]`)!) + LANE_HEAD + 20,
    });

    const inReturns = board.cardIn(RETURNS_LANE, "both");
    const from = pointOn(RETURNS_LANE, "exploring");
    press(inReturns, from.x, from.y);
    moveTo(board.scroller, from.x, from.y + 6);
    expect(inReturns.hasAttribute("data-dragged")).toBe(true);
    expect(board.cardIn(DEPOT_LANE, "both").hasAttribute("data-dragged")).toBe(false);
    expect(board.readCell(RETURNS_LANE, "exploring")).toEqual(["slot", "returns-only"]);
    expect(board.readCell(DEPOT_LANE, "exploring")).toEqual(["both", "depot-only"]);

    const to = pointOn(RETURNS_LANE, "planned");
    moveTo(board.scroller, to.x, to.y);
    release(board.scroller, to.x, to.y);
    expect(board.moveCard.mock.calls[0]![0]).toEqual({ taskId: "both", stage: "planned" });
    expect(board.ghost()).toBeNull();
    expect(inReturns.hasAttribute("data-dragged")).toBe(false);
  });
});

describe("ending a carry without a drop", () => {
  const carryToBuilding = (board: ReturnType<typeof renderBoard>): void => {
    press(board.card("refund-emails"), 220, 70);
    moveTo(board.scroller, 220, 76);
    moveTo(board.scroller, columnX("building"), rowY(0) + 40);
    expect(board.slot()).not.toBeNull();
  };

  const expectHome = (board: ReturnType<typeof renderBoard>): void => {
    expect(board.moveCard).not.toHaveBeenCalled();
    expect(board.ghost()).toBeNull();
    expect(board.slot()).toBeNull();
    expect(board.card("refund-emails").hasAttribute("data-dragged")).toBe(false);
    expect(board.readCell("storefront", "exploring")).toEqual([
      "refund-emails",
      "delivery-slots",
      "gift-wrap",
    ]);
    expect(board.isCarrying()).toBe(false);
  };

  it("returns home on Esc (consuming key & suppressing late release click), pointerCancel, lostpointercapture, hidden, blur, and unmount", () => {
    useFakeClock();
    const board = renderBoard();

    // Esc consumes event and suppresses click even after a delay before release.
    const otherEsc = vi.fn();
    window.addEventListener("keydown", otherEsc);
    carryToBuilding(board);
    const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    window.dispatchEvent(esc);
    window.removeEventListener("keydown", otherEsc);
    expectHome(board);
    expect(esc.defaultPrevented).toBe(true);
    expect(otherEsc).not.toHaveBeenCalled();
    vi.advanceTimersByTime(120);
    release(board.scroller, 220, 70);
    fireEvent.click(board.card("refund-emails"));
    expect(board.onOpenCard).not.toHaveBeenCalled();

    // pointerCancel, lostpointercapture, visibilitychange hidden, window blur.
    carryToBuilding(board);
    fireEvent.pointerCancel(board.scroller, { pointerId: 1, isPrimary: true });
    expectHome(board);

    carryToBuilding(board);
    fireEvent(board.scroller, new PointerEvent("lostpointercapture", { pointerId: 1 }));
    expectHome(board);

    carryToBuilding(board);
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    hidden.mockRestore();
    expectHome(board);

    carryToBuilding(board);
    fireEvent.blur(window);
    expectHome(board);

    // Unmount cleans up immediately.
    carryToBuilding(board);
    board.unmount();
    expect(document.querySelector(".board-carry")).toBeNull();
    expect(board.slot()).toBeNull();
  });

  it("cancels carry when a live push removes or moves the carried card, or removes/folds the slot lane", async () => {
    // Carried card removed.
    const b1 = renderBoard();
    carryToBuilding(b1);
    b1.rerenderWith(CARDS.filter((card) => card.id !== "refund-emails"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(b1.isCarrying()).toBe(false);
    await waitFor(() => {
      expect(b1.ghost()).toBeNull();
    });
    b1.unmount();

    // Carried card moved to another cell.
    const b2 = renderBoard();
    carryToBuilding(b2);
    b2.rerenderWith(
      CARDS.map((card) =>
        card.id === "refund-emails" ? { ...card, stage: "planned" as const } : card,
      ),
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(b2.ghost()).toBeNull();
    expect(b2.card("refund-emails").hasAttribute("data-dragged")).toBe(false);
    b2.unmount();

    // Slot lane removed.
    const b3 = renderBoard();
    press(b3.card("refund-emails"), 220, 70);
    moveTo(b3.scroller, 220, 76);
    const warehouseY = 40 + 30 + 3 * 90 + 2 * 20 + 40 + 20;
    moveTo(b3.scroller, columnX("exploring"), warehouseY);
    b3.rerenderWith(CARDS.filter((card) => card.projectId !== "warehouse"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(b3.ghost()).toBeNull();
    expect(b3.isCarrying()).toBe(false);
    b3.unmount();

    // Slot lane folded.
    const b4 = renderBoard();
    carryToBuilding(b4);
    b4.rerenderWith(CARDS, new Set(["storefront"]));
    await act(async () => {
      await Promise.resolve();
    });
    expect(b4.isCarrying()).toBe(false);
    await waitFor(() => {
      expect(b4.ghost()).toBeNull();
    });
  });
});

describe("merging by holding a carried card over another", () => {
  const MIDDLE_OF_DELIVERY_SLOTS = { x: 270, y: 195 } as const;
  const REFUSAL = "Plan the launch already waits on this Task.";
  const REFUSED: MergeDecision = {
    kind: "refused",
    words: `"Refund emails" was not merged: ${REFUSAL}`,
  };

  const moveWithOption = (scroller: Element, x: number, y: number): void => {
    fireEvent.pointerMove(scroller, {
      pointerId: 1,
      isPrimary: true,
      clientX: x,
      clientY: y,
      altKey: true,
    });
  };
  const isTarget = (card: HTMLElement): boolean => card.hasAttribute("data-merge-target");
  const settleChecks = (): Promise<void> => act(() => Promise.resolve());
  const chooseDeliverySlots = (board: ReturnType<typeof renderBoard>): void => {
    press(board.card("refund-emails"), 220, 70);
    moveTo(board.scroller, 220, 76);
    moveWithOption(board.scroller, MIDDLE_OF_DELIVERY_SLOTS.x, MIDDLE_OF_DELIVERY_SLOTS.y);
  };
  const dropOnDeliverySlots = (board: ReturnType<typeof renderBoard>): void => {
    release(board.scroller, MIDDLE_OF_DELIVERY_SLOTS.x, MIDDLE_OF_DELIVERY_SLOTS.y);
  };
  const deferAnswer = () => {
    let answer: (result: MergeCheckResult) => void = () => undefined;
    const promise = new Promise<MergeCheckResult>((resolve) => {
      answer = resolve;
    });
    return { promise, answer };
  };
  const settledWith = (decision: MergeDecision) =>
    ["refund-emails", "delivery-slots", decision] as const;
  const expectCardHome = (board: ReturnType<typeof renderBoard>): void => {
    expect(board.isCarrying()).toBe(false);
    expect(board.ghost()).toBeNull();
    expect(board.card("refund-emails").hasAttribute("data-dragged")).toBe(false);
  };

  it("docks after 1s dwell over middle 40% (not top/bottom 30%), undocks on exit, and moves if released early", async () => {
    useFakeClock();

    // Top/bottom 30% never start merge dwell.
    const edgeBoard = renderBoard();
    press(edgeBoard.card("refund-emails"), 220, 70);
    moveTo(edgeBoard.scroller, 220, 76);
    moveTo(edgeBoard.scroller, 270, 170);
    vi.advanceTimersByTime(1500);
    expect(isTarget(edgeBoard.card("delivery-slots"))).toBe(false);
    moveTo(edgeBoard.scroller, 270, 220);
    vi.advanceTimersByTime(1500);
    expect(isTarget(edgeBoard.card("delivery-slots"))).toBe(false);
    edgeBoard.unmount();

    // Middle 40% docks at 1000ms and swells target / docks hand.
    const board = renderBoard();
    press(board.card("refund-emails"), 220, 70);
    moveTo(board.scroller, 220, 76);
    const target = board.card("delivery-slots");
    moveTo(board.scroller, MIDDLE_OF_DELIVERY_SLOTS.x, MIDDLE_OF_DELIVERY_SLOTS.y);
    vi.advanceTimersByTime(999);
    expect(isTarget(target)).toBe(false);
    vi.advanceTimersByTime(1);
    expect(isTarget(target)).toBe(true);
    expect(board.checkMerge).toHaveBeenCalledExactlyOnceWith("refund-emails", "delivery-slots");
    await settleChecks();
    expect(target.dataset["mergeLabel"]).toBe("Merge into Delivery slots");
    vi.advanceTimersByTime(800);
    expect(findBody(target)!.values.s).toBeCloseTo(1.02, 2);
    expect(findBody(board.ghost()!)!.values.s).toBeCloseTo(0.96, 2);

    // Leaving middle undocks and glides hand back.
    moveTo(board.scroller, 270, 225);
    expect(isTarget(target)).toBe(false);
    expect(target.hasAttribute("data-merge-label")).toBe(false);
    vi.advanceTimersByTime(1500);
    expect(findBody(board.ghost()!)!.values.s).toBeCloseTo(1.03, 2);

    // Releasing over another card before 1s dwell moves instead of merging.
    moveTo(board.scroller, columnX("building"), 85);
    vi.advanceTimersByTime(900);
    release(board.scroller, columnX("building"), 85);
    expect(board.settleMerge).not.toHaveBeenCalled();
    expect(board.moveCard).toHaveBeenCalledOnce();
  });

  it("settles answered merges (accepted, refused, unchecked) and returns home if settleMerge declines", async () => {
    useFakeClock();

    // Accepted slides copy under board and cleans up.
    const accepted = renderBoard();
    chooseDeliverySlots(accepted);
    vi.advanceTimersByTime(300);
    await settleChecks();
    dropOnDeliverySlots(accepted);
    expect(accepted.settleMerge).toHaveBeenCalledExactlyOnceWith(
      ...settledWith({ kind: "accepted" }),
    );
    expect(accepted.moveCard).not.toHaveBeenCalled();
    expect(accepted.isCarrying()).toBe(false);
    expect(isTarget(accepted.card("delivery-slots"))).toBe(false);
    const under = accepted.scroller.querySelector(".board-canvas > .board-merge-under .desk-card");
    expect(under?.textContent).toContain("Refund emails");
    expect(under?.hasAttribute("data-card-id")).toBe(false);
    vi.advanceTimersByTime(3000);
    expect(accepted.scroller.querySelector(".board-merge-under")).toBeNull();
    accepted.unmount();

    // Refused sends card home.
    const refused = renderBoard();
    refused.checkMerge.mockResolvedValue({ kind: "refused", refusal: REFUSAL });
    chooseDeliverySlots(refused);
    await settleChecks();
    dropOnDeliverySlots(refused);
    expect(refused.settleMerge).toHaveBeenCalledExactlyOnceWith(...settledWith(REFUSED));
    expectCardHome(refused);
    refused.unmount();

    // Unchecked settles unchecked.
    const unchecked = renderBoard();
    unchecked.checkMerge.mockResolvedValue({ kind: "unchecked" });
    chooseDeliverySlots(unchecked);
    await settleChecks();
    dropOnDeliverySlots(unchecked);
    expect(unchecked.settleMerge).toHaveBeenCalledExactlyOnceWith(
      ...settledWith({ kind: "unchecked" }),
    );
    unchecked.unmount();

    // settleMerge returning false returns card home.
    const declined = renderBoard();
    declined.settleMerge.mockReturnValue(false);
    chooseDeliverySlots(declined);
    await settleChecks();
    dropOnDeliverySlots(declined);
    expect(declined.moveCard).not.toHaveBeenCalled();
    expect(declined.card("refund-emails").hasAttribute("data-dragged")).toBe(false);
    expect(declined.isCarrying()).toBe(false);
  });

  it("waits when dropped during pending check and settles on allowed, refused, or 2s unchecked timeout", async () => {
    useFakeClock();

    // Pending -> allowed.
    const b1 = renderBoard();
    const c1 = deferAnswer();
    b1.checkMerge.mockReturnValue(c1.promise);
    chooseDeliverySlots(b1);
    dropOnDeliverySlots(b1);
    expect(b1.settleMerge).not.toHaveBeenCalled();
    expect(b1.ghost()).not.toBeNull();
    expect(b1.card("delivery-slots").dataset["mergeCheck"]).toBe("checking");
    c1.answer({ kind: "allowed" });
    await act(() => c1.promise.then(() => undefined));
    expect(b1.settleMerge).toHaveBeenCalledExactlyOnceWith(...settledWith({ kind: "accepted" }));
    b1.unmount();

    // Pending -> refused.
    const b2 = renderBoard();
    const c2 = deferAnswer();
    b2.checkMerge.mockReturnValue(c2.promise);
    chooseDeliverySlots(b2);
    dropOnDeliverySlots(b2);
    c2.answer({ kind: "refused", refusal: REFUSAL });
    await act(() => c2.promise.then(() => undefined));
    expect(b2.settleMerge).toHaveBeenCalledExactlyOnceWith(...settledWith(REFUSED));
    expectCardHome(b2);
    b2.unmount();

    // Pending -> 2s timeout -> unchecked.
    const b3 = renderBoard();
    b3.checkMerge.mockReturnValue(deferAnswer().promise);
    chooseDeliverySlots(b3);
    dropOnDeliverySlots(b3);
    vi.advanceTimersByTime(1900);
    expect(b3.settleMerge).not.toHaveBeenCalled();
    vi.advanceTimersByTime(200);
    await act(() => Promise.resolve());
    expect(b3.settleMerge).toHaveBeenCalledExactlyOnceWith(...settledWith({ kind: "unchecked" }));
  });

  it("cancels docked or pending-check merge on Esc/blur, emits carrying false once, and blocks lifting another card while waiting", async () => {
    useFakeClock();

    // Esc while docked (before drop).
    const docked = renderBoard();
    chooseDeliverySlots(docked);
    expect(isTarget(docked.card("delivery-slots"))).toBe(true);
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    expect(isTarget(docked.card("delivery-slots"))).toBe(false);
    expect(docked.settleMerge).not.toHaveBeenCalled();
    expectCardHome(docked);
    docked.unmount();

    // Esc while waiting for check cancels, ignores late answer & blur, and calls onCarryingChange(false) once.
    const onEsc = renderBoard();
    const escCheck = deferAnswer();
    onEsc.checkMerge.mockReturnValue(escCheck.promise);
    chooseDeliverySlots(onEsc);
    dropOnDeliverySlots(onEsc);
    const escEvent = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(escEvent);
    expect(escEvent.defaultPrevented).toBe(true);
    expectCardHome(onEsc);
    fireEvent.blur(window);
    escCheck.answer({ kind: "allowed" });
    await act(() => escCheck.promise.then(() => undefined));
    vi.advanceTimersByTime(3000);
    expect(onEsc.settleMerge).not.toHaveBeenCalled();
    expect(onEsc.onCarryingChange.mock.calls.map(([v]) => v)).toEqual([true, false]);
    onEsc.unmount();

    // Blur while waiting cancels cleanly.
    const onBlur = renderBoard();
    onBlur.checkMerge.mockReturnValue(deferAnswer().promise);
    chooseDeliverySlots(onBlur);
    dropOnDeliverySlots(onBlur);
    fireEvent.blur(window);
    expect(onBlur.isCarrying()).toBe(false);
    vi.advanceTimersByTime(3000);
    await act(() => Promise.resolve());
    expect(onBlur.settleMerge).not.toHaveBeenCalled();
    onBlur.unmount();

    // Cannot lift another card while waiting; original merge still completes.
    const guarded = renderBoard();
    const guardCheck = deferAnswer();
    guarded.checkMerge.mockReturnValue(guardCheck.promise);
    chooseDeliverySlots(guarded);
    dropOnDeliverySlots(guarded);
    press(guarded.card("gift-wrap"), columnX("exploring"), rowY(2));
    moveTo(guarded.scroller, columnX("exploring"), rowY(2) + 14);
    expect(guarded.ghost()?.textContent).toContain("Refund emails");
    expect(guarded.card("gift-wrap").hasAttribute("data-dragged")).toBe(false);
    guardCheck.answer({ kind: "allowed" });
    await act(() => guardCheck.promise.then(() => undefined));
    expect(guarded.settleMerge).toHaveBeenCalledExactlyOnceWith(
      ...settledWith({ kind: "accepted" }),
    );
    expect(guarded.isCarrying()).toBe(false);
  });
});

describe("scrolling under a carried card", () => {
  const scrollTo = (scroller: HTMLElement, top: number): void => {
    Object.defineProperty(scroller, "scrollTop", {
      value: top,
      configurable: true,
      writable: true,
    });
    fireEvent.scroll(scroller);
  };

  it("moves the slot on scroll and avoids layout reads when drop place is unchanged", () => {
    const board = renderBoard();
    press(board.card("gift-wrap"), 220, rowY(2));
    moveTo(board.scroller, 220, rowY(2) + 6);
    moveTo(board.scroller, columnX("exploring"), rowY(0) - 10);
    expect(board.readCell("storefront", "exploring")).toEqual([
      "slot",
      "refund-emails",
      "delivery-slots",
    ]);

    const reads = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect");
    reads.mockClear();
    moveTo(board.scroller, columnX("exploring"), rowY(0) - 12);
    scrollTo(board.scroller, 10);
    expect(reads).not.toHaveBeenCalled();
    expect(board.readCell("storefront", "exploring")[0]).toBe("slot");

    scrollTo(board.scroller, 3 * (CARD_HEIGHT + CARD_GAP));
    expect(board.readCell("storefront", "exploring")).toEqual([
      "refund-emails",
      "delivery-slots",
      "slot",
    ]);
  });
});

describe("carrying several selected cards", () => {
  const SELECTED = new Set(["refund-emails", "gift-wrap", "promo-codes"]);
  const carrySelection = (board: ReturnType<typeof renderBoard>, x: number, y: number): void => {
    press(board.card("refund-emails"), 220, 70);
    moveTo(board.scroller, 220, 76);
    moveTo(board.scroller, x, y);
  };
  const followers = (): HTMLElement[] => [
    ...document.querySelectorAll<HTMLElement>(".board-carry .desk-card.is-follower"),
  ];

  it("lifts selected cards in board order stacked behind lead, drags unselected card alone, and never triggers merge", () => {
    document.documentElement.style.setProperty("--dur-2", "200ms");
    useFakeClock();

    // Unselected card carries alone.
    const solo = renderBoard(CARDS, new Set(), SELECTED);
    press(solo.card("delivery-slots"), 220, rowY(1));
    moveTo(solo.scroller, 220, rowY(1) + 6);
    expect(followers()).toEqual([]);
    expect(solo.ghost()?.hasAttribute("data-count")).toBe(false);
    expect(solo.card("gift-wrap").hasAttribute("data-dragged")).toBe(false);
    solo.unmount();

    // Selected card carries followers stacked at 5px / 2% steps and suppresses merge.
    const board = renderBoard(CARDS, new Set(), SELECTED);
    carrySelection(board, 500, 300);
    expect(followers().map((each) => each.textContent)).toEqual([
      expect.stringContaining("Gift wrap"),
      expect.stringContaining("Promo codes"),
    ]);
    expect(followers().every((each) => !each.hasAttribute("data-card-id"))).toBe(true);
    expect(board.ghost()?.dataset["count"]).toBe("3");
    expect(board.card("delivery-slots").hasAttribute("data-dragged")).toBe(false);

    vi.advanceTimersByTime(3000);
    const [giftWrap, promoCodes] = followers().map((each) => findBody(each)!.values);
    expect(giftWrap).toMatchObject({ x: 480 + 5 - 200, y: 264 + 5 - 260 });
    expect(giftWrap!.s).toBeCloseTo(0.98, 3);
    expect(promoCodes).toMatchObject({ x: 480 + 10 - 500, y: 264 + 10 - 40 });
    expect(promoCodes!.s).toBeCloseTo(0.96, 3);

    // Holding over another card with Option never starts a merge.
    fireEvent.pointerMove(board.scroller, {
      pointerId: 1,
      isPrimary: true,
      clientX: 270,
      clientY: 195,
      altKey: true,
    });
    vi.advanceTimersByTime(1500);
    expect(board.card("delivery-slots").hasAttribute("data-merge-target")).toBe(false);
    release(board.scroller, 270, 195);
    expect(board.settleMerge).not.toHaveBeenCalled();
    expect(board.moveCards).toHaveBeenCalledOnce();
  });

  it("drops selected cards as one gesture with 40ms staggered landing, handles vanished peers, and cancels all on Esc", () => {
    document.documentElement.style.setProperty("--dur-2", "200ms");
    useFakeClock();

    // Esc cancels all.
    const cancelled = renderBoard(CARDS, new Set(), SELECTED);
    carrySelection(cancelled, columnX("planned"), rowY(0) + 20);
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    expect(cancelled.moveCards).not.toHaveBeenCalled();
    expect(followers()).toEqual([]);
    expect(cancelled.card("gift-wrap").hasAttribute("data-dragged")).toBe(false);
    cancelled.unmount();

    // Drop sends single moveCards gesture and staggers landing by 40ms per card.
    const board = renderBoard(CARDS, new Set(), SELECTED);
    carrySelection(board, columnX("planned"), rowY(0) + 20);
    vi.advanceTimersByTime(1000);
    release(board.scroller, columnX("planned"), rowY(0) + 20);

    expect(board.moveCard).not.toHaveBeenCalled();
    expect(board.moveCards).toHaveBeenCalledOnce();
    const [moves, describe, note] = board.moveCards.mock.calls[0]!;
    expect(moves).toEqual([
      { taskId: "refund-emails", stage: "planned", afterTaskId: null },
      { taskId: "gift-wrap", stage: "planned", afterTaskId: "refund-emails" },
      { taskId: "promo-codes", stage: "planned", afterTaskId: "gift-wrap" },
    ]);
    expect(describe(moves)).toBe(`Moved 3 Tasks to ${STAGE_NAMES.planned}`);
    expect(note).toBeUndefined();

    const speedAt = (id: string): number => {
      const { x, y } = findBody(board.card(id))!.velocity;
      return Math.hypot(x, y);
    };
    vi.advanceTimersByTime(20);
    expect(speedAt("refund-emails")).toBeGreaterThan(0);
    expect(speedAt("gift-wrap")).toBe(0);
    vi.advanceTimersByTime(40);
    expect(speedAt("gift-wrap")).toBeGreaterThan(0);
    expect(speedAt("promo-codes")).toBe(0);
    vi.advanceTimersByTime(40);
    expect(speedAt("promo-codes")).toBeGreaterThan(0);
    board.unmount();

    // Vanished peers during carry drop remaining card with note.
    const vanished = renderBoard(CARDS, new Set(), SELECTED);
    carrySelection(vanished, columnX("planned"), rowY(0) + 20);
    vanished.changeBoardBehindCarry(
      CARDS.filter((card) => card.id !== "gift-wrap" && card.id !== "promo-codes"),
    );
    release(vanished.scroller, columnX("planned"), rowY(0) + 20);
    const [leftMoves, describeLeft, leftNote] = vanished.moveCards.mock.calls[0]!;
    expect(leftMoves).toEqual([{ taskId: "refund-emails", stage: "planned", afterTaskId: null }]);
    expect(describeLeft(leftMoves)).toBe(`Moved "Refund emails" to ${STAGE_NAMES.planned}`);
    expect(leftNote).toBe("2 of the selected Tasks had left the board, so they were not moved.");
  });
});

describe("carrying a card of a stack", () => {
  const STACKED: readonly WorkCard[] = [
    buildCard("ticket", { title: "Ticket", projectId: "storefront" }),
    buildCard("pr-one", { title: "PR one", projectId: "storefront" }),
    buildCard("pr-two", { title: "PR two", projectId: "storefront" }),
    buildCard("alone", { title: "Alone", projectId: "storefront" }),
    buildCard("in-build", { title: "In build", projectId: "storefront", stage: "building" }),
  ];
  const renderStack = (isOpen: boolean) =>
    renderBoard(STACKED, new Set(), new Set(), undefined, {
      candidates: [
        { leadTaskId: "ticket", memberTaskId: "pr-one", noun: "pull request" },
        { leadTaskId: "ticket", memberTaskId: "pr-two", noun: "pull request" },
      ],
      openedIds: new Set(isOpen ? [buildStackId("storefront", "ticket")] : []),
    });

  it("drags a stack member alone, hides the whole stack when dragging its lead, and drops before a stack outside it", () => {
    // Dragging a member keeps stack intact and moves member alone.
    const open = renderStack(true);
    press(open.card("pr-one"), 230, 200);
    moveTo(open.scroller, 230, 206);
    expect(open.card("pr-one").hasAttribute("data-dragged")).toBe(true);
    expect(open.card("ticket").closest(".board-stack")!.hasAttribute("data-dragged")).toBe(false);
    expect(open.readCell("storefront", "exploring")).toEqual(["stack:ticket", "slot", "alone"]);
    moveTo(open.scroller, columnX("building"), rowY(0) + 40);
    release(open.scroller, columnX("building"), rowY(0) + 40);
    expect(open.moveCard).toHaveBeenCalledExactlyOnceWith(
      { taskId: "pr-one", stage: "building", afterTaskId: "in-build" },
      `Moved "PR one" to ${STAGE_NAMES.building}`,
      undefined,
    );

    // Dragging lead hides whole stack and restores on Esc.
    press(open.card("ticket"), 220, rowY(0));
    moveTo(open.scroller, 220, rowY(0) + 6);
    const stack = open.card("ticket").closest(".board-stack")!;
    expect(stack.hasAttribute("data-dragged")).toBe(true);
    expect(open.readCell("storefront", "exploring")).toEqual(["slot", "alone"]);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(stack.hasAttribute("data-dragged")).toBe(false);
    expect(open.readCell("storefront", "exploring")).toEqual(["stack:ticket", "alone"]);
    open.unmount();

    // Dropping a card before a closed stack places it before the lead, never inside.
    const closed = renderStack(false);
    press(closed.card("in-build"), columnX("building"), rowY(0));
    moveTo(closed.scroller, columnX("building"), rowY(0) + 6);
    moveTo(closed.scroller, columnX("exploring"), rowY(0) - 10);
    expect(closed.readCell("storefront", "exploring")).toEqual(["slot", "stack:ticket", "alone"]);
    release(closed.scroller, columnX("exploring"), rowY(0) - 10);
    expect(closed.moveCard.mock.calls[0]![0]).toMatchObject({
      taskId: "in-build",
      stage: "exploring",
    });
  });
});
