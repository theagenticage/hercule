/**
 * Tests that opening and closing cells, stacks, and Initiative rows keeps the
 * pressed control anchored on screen and launches/reuses fold flights.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, renderHook } from "@testing-library/react";
import { useRef, useState, type JSX } from "react";
import { buildBoardFolds, buildLane, type ArrangedBoard } from "@hercule/client-core/work";
import { findBody } from "../../app/motion";
import { useViewMotion } from "./use-view-motion";
import { useWorkView, type WorkView } from "./use-work-view";

const NO_ROWS = { findLane: () => undefined };
const CORE_LANE = buildLane("core", "Core", "core", []);
const PLATFORM_ROW = buildLane("initiative-row:platform", "Platform", null, [], {
  initiative: { initiativeId: "platform", hue: 245, isRow: true, doneRingCount: 0 },
});
const OPEN_CELL_HEIGHT = 1000;
const STACK_ID = "lane/ticket";

function CellBoard(): JSX.Element {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [isOpen, setIsOpen] = useState(false);
  const view = {
    openedCellIds: new Set(isOpen ? ["lane/stage"] : []),
    folds: buildBoardFolds(),
    isFiltering: false,
    toggleCell: () => {
      setIsOpen((open) => !open);
    },
  } as unknown as WorkView;
  const { toggleCell } = useViewMotion(view, scrollRef, NO_ROWS);
  return (
    <div className="work-desk">
      <div ref={scrollRef} data-testid="scroller">
        <section className="board-lane" data-lane-id="lane" data-open={isOpen}>
          <div className="board-cell" data-cell-id="lane/stage" data-stage="building">
            {Array.from({ length: isOpen ? 6 : 4 }, (_, index) => (
              <div key={index} className="desk-card" data-card-id={`c${String(index + 1)}`} />
            ))}
            <button
              type="button"
              data-more-cell-id="lane/stage"
              onClick={() => {
                toggleCell("lane/stage");
              }}
            >
              {isOpen ? "Show fewer" : "13 more"}
            </button>
          </div>
        </section>
      </div>
    </div>
  );
}

function StackBoard(): JSX.Element {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [isOpen, setIsOpen] = useState(false);
  const view = {
    openedStackIds: new Set(isOpen ? [STACK_ID] : []),
    folds: buildBoardFolds(),
    isFiltering: false,
    toggleStack: () => {
      setIsOpen((open) => !open);
    },
  } as unknown as WorkView;
  const { toggleStack } = useViewMotion(view, scrollRef, NO_ROWS);
  return (
    <div ref={scrollRef} data-testid="scroller">
      <section className="board-lane" data-lane-id="lane" data-open={isOpen}>
        <div className="board-cell" data-cell-id="lane/exploring" data-stage="exploring">
          <div className="board-stack" data-stack-lead="ticket">
            <div data-card-id="ticket" data-stage="exploring" />
            <button
              type="button"
              className="board-stack-bar"
              data-stack-bar={STACK_ID}
              onClick={() => {
                toggleStack(STACK_ID);
              }}
            >
              2 pull requests
            </button>
            {isOpen && (
              <div className="board-stack-members">
                <div data-card-id="pr-one" data-stage="exploring" />
                <div data-card-id="pr-two" data-stage="exploring" />
              </div>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}

function RowBoard({ calls }: { readonly calls: string[] }): JSX.Element {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [isOpen, setIsOpen] = useState(false);
  const [isBlockFolded, setIsBlockFolded] = useState(false);
  const view = {
    folds: buildBoardFolds({ saved: { openedInitiativeIds: isOpen ? ["platform"] : [] } }),
    isFiltering: false,
    toggleFold: (target: { readonly id: string }) => {
      calls.push(target.id);
      setIsOpen((open) => !open);
    },
    toggleInitiativeBlock: () => {
      setIsBlockFolded((folded) => !folded);
    },
  } as unknown as WorkView;
  const { toggleFold, toggleInitiativeBlock } = useViewMotion(view, scrollRef, NO_ROWS);
  return (
    <div ref={scrollRef} data-testid="scroller">
      <button type="button" className="initiative-block-button" onClick={toggleInitiativeBlock}>
        Initiatives
      </button>
      {!isBlockFolded && (
        <section
          className={isOpen ? "initiative-row is-open" : "initiative-row"}
          data-lane-id="initiative-row:platform"
          data-open={isOpen}
        >
          <button
            type="button"
            className="initiative-toggle"
            onClick={() => {
              toggleFold(PLATFORM_ROW);
            }}
          >
            Platform
          </button>
        </section>
      )}
    </div>
  );
}

function LaneWithRowBoard(): JSX.Element {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [isFolded, setIsFolded] = useState(false);
  const view = {
    folds: buildBoardFolds({ saved: { foldedLaneIds: isFolded ? ["core"] : [] } }),
    isFiltering: false,
    toggleFold: () => {
      setIsFolded((folded) => !folded);
    },
  } as unknown as WorkView;
  const arrangement = {
    findLane: (laneId: string) =>
      laneId === "core" ? { rows: [{ lane: PLATFORM_ROW }] } : undefined,
  } as unknown as Pick<ArrangedBoard, "findLane">;
  const { toggleFold } = useViewMotion(view, scrollRef, arrangement);
  return (
    <div className="work-desk">
      <div ref={scrollRef} data-testid="scroller">
        <section className={isFolded ? "board-lane is-folded" : "board-lane"} data-lane-id="core">
          <button
            type="button"
            onClick={() => {
              toggleFold(CORE_LANE);
            }}
          >
            Core
          </button>
          {isFolded && (
            <div data-fold-row="core">
              <span data-stage="building" />
            </div>
          )}
        </section>
        {!isFolded && (
          <section className="initiative-row is-open" data-lane-id="initiative-row:platform">
            <div data-card-id="queue" data-stage="building" />
          </section>
        )}
      </div>
    </div>
  );
}

describe("useViewMotion", () => {
  it("keeps every function it returns when only the current card moves, so a J draws no lane, cell or menu again", () => {
    const scrollRef = { current: null };
    const listedInitiativeIds: readonly string[] = [];
    const { result } = renderHook(() =>
      useViewMotion(useWorkView("work-view-motion-test", listedInitiativeIds), scrollRef, NO_ROWS),
    );
    const before = result.current;
    act(() => {
      before.setCurrentCard({ laneId: "core", cardId: "ticket" });
    });
    expect(result.current.currentCard).toEqual({ laneId: "core", cardId: "ticket" });
    const functions = Object.entries(before).filter(([, value]) => typeof value === "function");
    expect(functions.length).toBeGreaterThan(0);
    for (const [name, value] of functions) {
      expect(result.current[name as keyof WorkView], name).toBe(value);
    }
  });

  it("toggleCell keeps the toggle button anchored on open & close and launches flight cards on close", () => {
    const { getByTestId, container, unmount } = render(<CellBoard />);
    const scroller = getByTestId("scroller");
    const lane = container.querySelector<HTMLElement>(".board-lane")!;
    const button = container.querySelector<HTMLElement>("button")!;
    const rect = (top: number): DOMRect => ({ top, bottom: top, height: 0 }) as DOMRect;
    lane.getBoundingClientRect = () => rect(100 - scroller.scrollTop);
    button.getBoundingClientRect = () =>
      rect(300 - scroller.scrollTop + (lane.dataset["open"] === "true" ? OPEN_CELL_HEIGHT : 0));

    const beforeOpen = button.getBoundingClientRect().top;
    fireEvent.click(button);
    expect(button.getBoundingClientRect().top).toBe(beforeOpen);

    scroller.scrollTop = OPEN_CELL_HEIGHT;
    const beforeClose = button.getBoundingClientRect().top;
    fireEvent.click(button);
    expect(button.getBoundingClientRect().top).toBe(beforeClose);
    unmount();

    // Closing with motion enabled launches flights for the hidden cards.
    document.documentElement.style.setProperty("--dur-2", "200ms");
    const spy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(0, 10, 100, 40));
    try {
      const flightView = render(<CellBoard />);
      const flightButton = flightView.container.querySelector<HTMLElement>("button")!;
      fireEvent.click(flightButton);
      fireEvent.click(flightButton);
      expect(
        [...flightView.container.querySelectorAll<HTMLElement>("[data-flight-card]")].map(
          (flight) => flight.dataset["flightCard"],
        ),
      ).toEqual(["c5", "c6"]);
    } finally {
      spy.mockRestore();
      document.documentElement.style.removeProperty("--dur-2");
    }
  });

  it("toggleStack keeps the stack bar anchored when opening and closing", () => {
    const { getByTestId, container } = render(<StackBoard />);
    const scroller = getByTestId("scroller");
    const lane = container.querySelector<HTMLElement>(".board-lane")!;
    const sheet = container.querySelector<HTMLElement>(".board-stack-bar")!;
    const rect = (top: number): DOMRect => ({ top, bottom: top, height: 0 }) as DOMRect;
    lane.getBoundingClientRect = () => rect(100 - scroller.scrollTop);
    sheet.getBoundingClientRect = () =>
      rect(300 - scroller.scrollTop + (lane.dataset["open"] === "true" ? 400 : 0));

    const beforeOpen = sheet.getBoundingClientRect().top;
    fireEvent.click(sheet);
    expect(sheet.getBoundingClientRect().top).toBe(beforeOpen);
    expect(container.querySelectorAll(".board-stack-members")).toHaveLength(1);

    scroller.scrollTop = 400;
    const beforeClose = sheet.getBoundingClientRect().top;
    fireEvent.click(sheet);
    expect(sheet.getBoundingClientRect().top).toBe(beforeClose);
    expect(container.querySelectorAll(".board-stack-members")).toHaveLength(0);
  });

  it("toggleFold anchors an Initiative row and toggleInitiativeBlock folds/opens the block", () => {
    const calls: string[] = [];
    const { getByTestId, container } = render(<RowBoard calls={calls} />);
    const scroller = getByTestId("scroller");
    const row = container.querySelector<HTMLElement>(".initiative-row")!;
    const rect = (top: number): DOMRect => ({ top, bottom: top, height: 0 }) as DOMRect;
    row.getBoundingClientRect = () =>
      rect(300 - scroller.scrollTop + (row.dataset["open"] === "true" ? 500 : 0));
    const before = row.getBoundingClientRect().top;

    fireEvent.click(container.querySelector(".initiative-toggle")!);
    expect(calls).toEqual(["initiative-row:platform"]);
    expect(row.getBoundingClientRect().top).toBe(before);

    const heading = container.querySelector(".initiative-block-button")!;
    fireEvent.click(heading);
    expect(container.querySelector(".initiative-row")).toBeNull();
    fireEvent.click(heading);
    expect(container.querySelector(".initiative-row")).not.toBeNull();
  });

  describe("toggleFold with an Initiative row under a Project lane", () => {
    beforeEach(() => {
      document.documentElement.style.setProperty("--dur-2", "200ms");
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
        new DOMRect(0, 10, 100, 40),
      );
    });

    afterEach(() => {
      vi.restoreAllMocks();
      document.documentElement.style.removeProperty("--dur-2");
    });

    it("flies row cards into folded count, grows them back on reopen, and reuses in-flight copy when reopened halfway", () => {
      const { container } = render(<LaneWithRowBoard />);
      const toggle = container.querySelector("button")!;

      // Fold: launches flight into folded lane count.
      fireEvent.click(toggle);
      expect(container.querySelectorAll("[data-flight-card='queue']")).toHaveLength(1);
      expect(container.querySelector("[data-fold-row='core']")).not.toBeNull();

      // Reopen mid-flight: reuses copy at full scale/opacity.
      fireEvent.click(toggle);
      expect(container.querySelector("[data-flight-card='queue']")).toBeNull();
      expect(
        findBody(container.querySelector<HTMLElement>("[data-card-id='queue']")!)?.values,
      ).toMatchObject({ s: 1, o: 1 });

      // Fold, let copy finish, then reopen: grows from folded count (scale 0.1).
      fireEvent.click(toggle);
      container.querySelector("[data-flight-card='queue']")?.remove();
      fireEvent.click(toggle);
      expect(
        findBody(container.querySelector<HTMLElement>("[data-card-id='queue']")!)?.values.s,
      ).toBe(0.1);
    });
  });
});
