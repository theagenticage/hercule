/**
 * Tests what `useBoardReads` draws and when it measures the board: a read is
 * drawn right after its render, a user's own move is drawn in its render, and
 * nothing that nobody caused is drawn while a card is in the hand.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";
import { useRef, type JSX } from "react";
import { buildBoardSnapshot, PROJECT_FACET_ID } from "@hercule/client-core/work";
import { buildBoard, buildCard, FAILURE } from "@hercule/client-core/work/testing";
import type { WorkBoard } from "@hercule/contract";
import { writeSavedBoardSnapshot } from "./board-snapshot-storage";
import { useBoardReads } from "./use-board-reads";

const SNAPSHOT_KEY = "work-board-snapshot:http://controller.test:noa";
const endWaits: (() => void)[] = [];

vi.mock("../../app/motion", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../app/motion")>()),
  waitForVisibleStillHand: vi.fn(
    () =>
      new Promise<boolean>((resolve) => {
        endWaits.push(() => {
          resolve(true);
        });
      }),
  ),
}));

const NOTHING_HIDDEN: ReadonlySet<string> = new Set();

function Harness({
  board,
  serverBoard = board,
  hiddenIds = NOTHING_HIDDEN,
  movedIds = NOTHING_HIDDEN,
  isCarrying = false,
}: {
  readonly board: WorkBoard;
  readonly serverBoard?: WorkBoard;
  readonly hiddenIds?: ReadonlySet<string>;
  readonly movedIds?: ReadonlySet<string>;
  readonly isCarrying?: boolean;
  readonly unrelated?: number;
}): JSX.Element {
  const scrollRef = useRef<HTMLDivElement>(null);
  const reads = useBoardReads({
    logicalBoard: board,
    hiddenIds,
    movedIds,
    serverBoard,
    snapshotKey: SNAPSHOT_KEY,
    projects: [],
    groupBy: PROJECT_FACET_ID,
    isCarrying,
    scrollRef,
  });
  return (
    <div className="work-desk">
      <div ref={scrollRef} className="board-scroll">
        <div className="board-cell" data-cell-id="no-project/exploring">
          {reads.drawnBoard?.cards.map((card) => (
            <div
              key={card.id}
              className="desk-card"
              data-card-id={card.id}
              data-stage={card.stage}
              data-failed={card.failure === undefined ? undefined : ""}
            />
          ))}
        </div>
      </div>
    </div>
  );
}

const findCard = (id: string): HTMLElement | null =>
  document.querySelector<HTMLElement>(`[data-card-id="${id}"]`);

const listDrawnIds = (): string[] =>
  [...document.querySelectorAll<HTMLElement>("[data-card-id]")].map(
    (card) => card.dataset["cardId"] ?? "",
  );

const settle = async (): Promise<void> => {
  await act(async () => {
    await Promise.resolve();
  });
};

afterEach(() => {
  localStorage.clear();
  endWaits.length = 0;
  vi.restoreAllMocks();
});

describe("useBoardReads", () => {
  it("draws server reads after render and measures layout only when drawn content changes", async () => {
    const before = buildBoard(buildCard("a"), buildCard("b"));
    const { rerender } = render(<Harness board={before} />);
    const measure = vi.spyOn(Element.prototype, "getBoundingClientRect");

    rerender(<Harness board={before} unrelated={1} />);
    await settle();
    expect(measure).not.toHaveBeenCalled();

    rerender(<Harness board={buildBoard(buildCard("a"), buildCard("b"))} />);
    await settle();
    expect(measure).not.toHaveBeenCalled();

    rerender(<Harness board={buildBoard(buildCard("b"), buildCard("a"))} />);
    expect(listDrawnIds()).toEqual(["a", "b"]);
    await settle();
    expect(listDrawnIds()).toEqual(["b", "a"]);
    expect(measure).toHaveBeenCalled();
  });

  it("draws optimistic user moves and restored hidden cards synchronously in their own render", () => {
    const server = buildBoard(buildCard("a"), buildCard("b"));
    const { rerender } = render(<Harness board={server} />);

    rerender(<Harness board={buildBoard(buildCard("b"), buildCard("a"))} serverBoard={server} />);
    expect(listDrawnIds()).toEqual(["b", "a"]);

    // Hiding a card (e.g. merge held for undo) and restoring it draws synchronously with no wait.
    rerender(
      <Harness
        board={buildBoard(buildCard("a"))}
        serverBoard={server}
        hiddenIds={new Set(["b"])}
      />,
    );
    expect(listDrawnIds()).toEqual(["a"]);
    rerender(<Harness board={server} />);
    expect(listDrawnIds()).toEqual(["a", "b"]);
    expect(endWaits).toHaveLength(0);
  });

  it("defers server reads and released held changes while carrying until the drop render", async () => {
    const server = buildBoard(buildCard("a"), buildCard("b"), buildCard("c"));
    const { rerender, unmount } = render(<Harness board={server} />);
    rerender(<Harness board={server} isCarrying />);

    const read = buildBoard(buildCard("a"), buildCard("c"), buildCard("b"));
    rerender(<Harness board={read} serverBoard={read} isCarrying />);
    await settle();
    expect(listDrawnIds()).toEqual(["a", "b", "c"]);

    const dropped = buildBoard(buildCard("c"), buildCard("a"), buildCard("b"));
    rerender(<Harness board={dropped} serverBoard={read} />);
    expect(listDrawnIds()).toEqual(["c", "a", "b"]);
    unmount();

    // Released held change waits until drop.
    endWaits.length = 0;
    const before = buildBoard(buildCard("a"), buildCard("b"));
    const failed = buildBoard(buildCard("a"), buildCard("b", { failure: FAILURE }));
    const view = render(<Harness board={before} />);
    view.rerender(<Harness board={failed} />);
    expect(endWaits).toHaveLength(1);
    view.rerender(<Harness board={failed} isCarrying />);
    await act(async () => {
      endWaits[0]!();
      await Promise.resolve();
    });
    expect(findCard("b")!.hasAttribute("data-failed")).toBe(false);
    view.rerender(<Harness board={failed} />);
    expect(findCard("b")!.hasAttribute("data-failed")).toBe(true);
  });

  describe("the morning replay", () => {
    beforeEach(() => {
      document.documentElement.style.setProperty("--dur-2", "200ms");
    });
    afterEach(() => {
      document.documentElement.style.removeProperty("--dur-2");
    });

    it("starts at snapshot stage, holds back on unrelated renders, and respects a user move during replay", async () => {
      const left = buildBoard(buildCard("a", { stage: "in-review" }), buildCard("b"));
      const read = buildBoard(
        buildCard("a", { stage: "landed", stageChangedAt: "2026-11-03T03:00:00.000Z" }),
        buildCard("b"),
      );
      writeSavedBoardSnapshot(SNAPSHOT_KEY, buildBoardSnapshot(left));
      const { rerender } = render(<Harness board={read} />);
      expect(findCard("a")!.dataset["stage"]).toBe("in-review");

      rerender(<Harness board={read} unrelated={1} />);
      await settle();
      expect(findCard("a")!.dataset["stage"]).toBe("in-review");

      const dragged = buildBoard(
        buildCard("a", { stage: "building", stageChangedAt: "2026-11-03T03:00:00.000Z" }),
        buildCard("b"),
      );
      rerender(<Harness board={dragged} serverBoard={read} movedIds={new Set(["a"])} />);
      await settle();
      expect(findCard("a")!.dataset["stage"]).toBe("building");
    });
  });
});
