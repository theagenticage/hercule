/**
 * Tests the Initiative row of the Work board: the beads of its folded line,
 * what pressing a bead, the head and the edit button do, the cards of an open
 * row, and the flags a folded Project lane keeps for the Initiatives it holds.
 */
import type { JSX } from "react";
import { describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  arrangeLane,
  buildBoardFolds,
  buildLane,
  buildLanes,
  type ArrangedLane,
  type InitiativeRowLane,
} from "@hercule/client-core/work";
import { buildCard, FAILURE, QUESTION } from "@hercule/client-core/work/testing";
import type { WorkCard } from "@hercule/contract";
import { BoardLane } from "./board-lane";
import { InitiativeBlock, InitiativeRow, NotInInitiativeHeading } from "./initiative-row";

const INITIATIVE: InitiativeRowLane = {
  initiativeId: "platform",
  hue: 245,
  isRow: true,
  doneRingCount: 0,
};

const arrangeRow = (
  cards: readonly WorkCard[],
  { isFolded = true, doneRingCount = 0 } = {},
): ArrangedLane => {
  const lane = buildLane("initiative-row:platform", "Retire the scheduler", null, cards, {
    initiative: { ...INITIATIVE, doneRingCount },
  });
  return arrangeLane(lane, {
    folds: buildBoardFolds({ saved: { openedInitiativeIds: isFolded ? [] : ["platform"] } }),
    openedCellIds: new Set(),
    openedStackIds: new Set(),
    stackCandidates: [],
  });
};

const BLOCKED = {
  blockedBy: [{ id: "b", title: "B", stage: "building" as const }],
  blockedByCount: 1,
};

const renderRow = (
  arrangedLane: ArrangedLane,
  facts: string | null = "Platform · 1 of 4 landed",
) => {
  const handlers = {
    onToggleRow: vi.fn(),
    onEditInitiative: vi.fn(),
    onPressBead: vi.fn(),
    onPressCard: vi.fn(),
  };
  const view = render(
    <InitiativeRow
      arrangedLane={arrangedLane}
      facts={facts}
      plugins={[]}
      tabStop={null}
      isStill
      canWriteSummaries={false}
      selectedIds={new Set()}
      onToggleCell={() => {}}
      onToggleStack={() => {}}
      onFocusCard={() => {}}
      {...handlers}
    />,
  );
  return { ...handlers, unmount: view.unmount };
};

const readBeads = (): readonly string[] =>
  [...document.querySelectorAll<HTMLElement>(".initiative-bead")].map(
    (bead) => `${bead.dataset["kind"] ?? ""}:${bead.dataset["beadTaskId"] ?? "ring"}`,
  );

describe("InitiativeRow", () => {
  const cards = [
    buildCard("open", { title: "Open one" }),
    buildCard("failed", { title: "Broken one", stage: "building", failure: FAILURE }),
    buildCard("asks", { title: "Asking one", stage: "building", openQuestion: QUESTION }),
    buildCard("waits", { title: "Waiting one", stage: "planned", ...BLOCKED }),
    buildCard("done", { title: "Landed one", stage: "landed" }),
  ];

  it("folded row renders beads by kind with non-button Done rings, opens Task on click, and caps crowded cells at 20 marks", async () => {
    const user = userEvent.setup();
    const { onPressBead, unmount } = renderRow(arrangeRow(cards, { doneRingCount: 2 }));

    expect(readBeads()).toEqual([
      "open:open",
      "blocked:waits",
      "failed:failed",
      "question:asks",
      "landed:done",
      "landed:ring",
      "landed:ring",
    ]);
    await user.click(screen.getByRole("button", { name: "Broken one, Building, failed" }));
    expect(onPressBead).toHaveBeenCalledExactlyOnceWith("failed");
    const line = screen.getByRole("group", { name: "7 Tasks, folded" });
    expect(within(line).getAllByRole("button")).toHaveLength(5);
    unmount();

    // Tally cap: 30 cards render at most 20 bead marks while counting all 30 in the group label.
    const crowd = Array.from({ length: 30 }, (_, index) => buildCard(`t${String(index)}`));
    renderRow(arrangeRow(crowd));
    expect(document.querySelectorAll(".initiative-bead")).toHaveLength(20);
    expect(screen.getByRole("group", { name: "30 Tasks, folded" })).toBeTruthy();
  });

  it("folded row uses one tab stop and arrow/Home/End keys walk the beads", async () => {
    const user = userEvent.setup();
    renderRow(arrangeRow(cards));
    const buttons = within(screen.getByRole("group", { name: "5 Tasks, folded" })).getAllByRole(
      "button",
    );

    expect(buttons.map((button) => button.tabIndex)).toEqual([0, -1, -1, -1, -1]);
    buttons[0]?.focus();
    await user.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(buttons[1]);
    expect(buttons.map((button) => button.tabIndex)).toEqual([-1, 0, -1, -1, -1]);
    await user.keyboard("{End}");
    expect(document.activeElement).toBe(buttons[4]);
    await user.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(buttons[4]);
    await user.keyboard("{Home}");
    expect(document.activeElement).toBe(buttons[0]);
  });

  it("row head shows name, optional facts and failed count, toggles on click, and edits without toggling", async () => {
    const user = userEvent.setup();
    const { onToggleRow, onEditInitiative, unmount } = renderRow(
      arrangeRow([buildCard("a", { failure: FAILURE }), buildCard("b")]),
    );

    const head = screen.getByRole("button", { name: /^Retire the scheduler/ });
    expect(head.textContent).toContain("Platform · 1 of 4 landed");
    expect(head.textContent).toContain("1 failed");
    expect(head.getAttribute("aria-expanded")).toBe("false");

    await user.click(screen.getByRole("button", { name: "Edit Retire the scheduler" }));
    expect(onEditInitiative).toHaveBeenCalledExactlyOnceWith("platform");
    expect(onToggleRow).not.toHaveBeenCalled();

    await user.click(head);
    expect(onToggleRow).toHaveBeenCalledExactlyOnceWith("initiative-row:platform");
    unmount();

    // Omits facts and failed count when absent.
    renderRow(arrangeRow([buildCard("a")]), null);
    const plainHead = screen.getByRole("button", { name: "Retire the scheduler" });
    expect(plainHead.textContent).not.toContain("failed");
  });

  it("open row expands aria-expanded, renders cards in cells, and wires onPressCard", async () => {
    const user = userEvent.setup();
    const { onPressCard } = renderRow(
      arrangeRow([buildCard("a", { title: "Retry policy" })], { isFolded: false }),
    );

    expect(
      screen.getByRole("button", { name: /^Retire the scheduler/ }).getAttribute("aria-expanded"),
    ).toBe("true");
    expect(screen.queryByRole("group", { name: /folded/ })).toBeNull();
    await user.click(screen.getByText("Retry policy"));
    expect(onPressCard).toHaveBeenCalledOnce();
  });

  it("InitiativeBlock toggles folded state and NotInInitiativeHeading renders its heading", async () => {
    const user = userEvent.setup();
    const onToggle = vi.fn();
    const drawBlock = (isFolded: boolean): JSX.Element => (
      <InitiativeBlock count={6} isFolded={isFolded} onToggle={onToggle}>
        <p>the rows</p>
      </InitiativeBlock>
    );
    const { rerender, unmount } = render(drawBlock(false));

    const heading = screen.getByRole("button", { name: "Initiatives 6" });
    expect(heading.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("the rows")).toBeTruthy();
    await user.click(heading);
    expect(onToggle).toHaveBeenCalledOnce();

    rerender(drawBlock(true));
    expect(screen.queryByText("the rows")).toBeNull();
    expect(
      screen.getByRole("button", { name: "Initiatives 6" }).getAttribute("aria-expanded"),
    ).toBe("false");
    unmount();

    render(<NotInInitiativeHeading />);
    expect(screen.getByRole("heading", { name: "Not in an initiative" })).toBeTruthy();
  });

  it("BoardLane shows held Initiative flags when folded and hides them when open", () => {
    const [project] = buildLanes({ cards: [buildCard("a", { projectId: "storefront" })] }, [
      { id: "storefront", name: "Storefront" },
    ]);
    const HELD = [
      { id: "a", hue: 245, name: "Platform" },
      { id: "b", hue: 150, name: "Checkout" },
    ];
    const renderLane = (isFolded: boolean) =>
      render(
        <BoardLane
          arrangedLane={arrangeLane(project!, {
            folds: buildBoardFolds({ saved: { foldedLaneIds: isFolded ? ["storefront"] : [] } }),
            openedCellIds: new Set(),
            openedStackIds: new Set(),
            stackCandidates: [],
          })}
          plugins={[]}
          tabStop={null}
          isStill
          canWriteSummaries={false}
          selectedIds={new Set()}
          heldInitiatives={HELD}
          onToggleLane={() => {}}
          onToggleCell={() => {}}
          onToggleStack={() => {}}
          onAddTask={() => {}}
          onPressCard={() => {}}
          onFocusCard={() => {}}
        />,
      );

    const folded = renderLane(true);
    expect(screen.getByRole("img", { name: "Initiative Platform" })).toBeTruthy();
    expect(screen.getByRole("img", { name: "Initiative Checkout" })).toBeTruthy();
    folded.unmount();

    renderLane(false);
    expect(screen.queryByRole("img", { name: /Initiative/ })).toBeNull();
  });
});
