/** Tests what the user folded on the Work board: the answers, the changes, and Fold everything. */
import { describe, expect, it } from "vitest";
import {
  buildBoardFolds,
  EMPTY_FILTER_FOLDS,
  isBlockFolded,
  isFolded,
  planFoldEverything,
  toggleBlockFold,
  toggleFold,
} from "./board-folds";
import { buildLane } from "./lanes";

const core = buildLane("core", "Core", "core", []);
const edge = buildLane("edge", "Edge", "edge", []);
const row = buildLane("initiative-row:platform", "Platform", null, [], {
  initiative: { initiativeId: "platform", hue: 245, isRow: true, doneRingCount: 0 },
});
const initiativeLane = buildLane("initiative:platform", "Platform", null, [], {
  initiative: { initiativeId: "platform", hue: 245, isRow: false },
});

describe("board-folds", () => {
  it("evaluates default, saved, and filter-scoped fold state for lanes, rows, and the top block", () => {
    const defaults = buildBoardFolds();
    expect(isFolded(defaults, core)).toBe(false);
    expect(isFolded(defaults, row)).toBe(true);
    expect(isFolded(defaults, initiativeLane)).toBe(false);

    const saved = buildBoardFolds({
      saved: { foldedLaneIds: ["core"], openedInitiativeIds: ["platform"] },
    });
    expect(isFolded(saved, core)).toBe(true);
    expect(isFolded(saved, edge)).toBe(false);
    expect(isFolded(saved, row)).toBe(false);

    expect(
      isFolded(
        buildBoardFolds({ saved: { foldedLaneIds: [row.id], openedInitiativeIds: ["platform"] } }),
        row,
      ),
    ).toBe(false);

    const filtering = buildBoardFolds({
      isFiltering: true,
      saved: { foldedLaneIds: ["core"], isInitiativeBlockFolded: true },
    });
    expect(isFolded(filtering, core)).toBe(false);
    expect(isFolded(filtering, row)).toBe(false);
    expect(isBlockFolded(filtering)).toBe(false);

    const sinceFilter = buildBoardFolds({
      isFiltering: true,
      sinceFilter: { foldedLaneIds: ["core"], foldedInitiativeIds: ["platform"] },
    });
    expect(isFolded(sinceFilter, core)).toBe(true);
    expect(isFolded(sinceFilter, row)).toBe(true);
    expect(isFolded(sinceFilter, edge)).toBe(false);
  });

  it("toggles lane, row, and block folds without mutating inputs and keeps filter folds separate", () => {
    const before = buildBoardFolds();
    const toggled = toggleFold(toggleFold(before, core), row);
    expect([...toggled.saved.foldedLaneIds]).toEqual(["core"]);
    expect([...toggled.saved.openedInitiativeIds]).toEqual(["platform"]);
    expect(toggled.sinceFilter).toEqual(EMPTY_FILTER_FOLDS);
    expect(isFolded(toggleFold(toggleFold(before, core), core), core)).toBe(false);

    const filtering = buildBoardFolds({ isFiltering: true, saved: { foldedLaneIds: ["edge"] } });
    const filterToggled = toggleFold(toggleFold(filtering, core), row);
    expect([...filterToggled.sinceFilter.foldedLaneIds]).toEqual(["core"]);
    expect([...filterToggled.sinceFilter.foldedInitiativeIds]).toEqual(["platform"]);
    expect([...filterToggled.saved.foldedLaneIds]).toEqual(["edge"]);

    const blockToggled = toggleBlockFold(before);
    expect(isBlockFolded(before)).toBe(false);
    expect(isBlockFolded(blockToggled)).toBe(true);
    expect(blockToggled.saved.isInitiativeBlockFolded).toBe(true);
    expect(before).toEqual(buildBoardFolds());

    const savedBlock = { isInitiativeBlockFolded: true };
    const filterBlock = toggleBlockFold(buildBoardFolds({ isFiltering: true, saved: savedBlock }));
    expect(isBlockFolded(filterBlock)).toBe(true);
    expect(filterBlock.saved.isInitiativeBlockFolded).toBe(true);
    expect(isBlockFolded({ ...filterBlock, isFiltering: false })).toBe(true);
    expect(isBlockFolded(buildBoardFolds({ isFiltering: true, saved: savedBlock }))).toBe(false);
  });

  it("plans fold-everything across normal, all-folded, open-row, off-board-row, filtered, and empty boards", () => {
    const targets = [core, edge, row];

    const foldAll = planFoldEverything(
      buildBoardFolds({ saved: { openedInitiativeIds: ["platform"] } }),
      targets,
    );
    expect(foldAll.isOpening).toBe(false);
    expect([...foldAll.folds.saved.foldedLaneIds].toSorted()).toEqual(["core", "edge"]);
    expect([...foldAll.folds.saved.openedInitiativeIds]).toEqual([]);
    expect(foldAll.changing.map((target) => target.id)).toEqual(["core", "edge", row.id]);

    const openAll = planFoldEverything(
      buildBoardFolds({ saved: { foldedLaneIds: ["core", "edge"] } }),
      targets,
    );
    expect(openAll.isOpening).toBe(true);
    expect([...openAll.folds.saved.foldedLaneIds]).toEqual([]);
    expect(openAll.changing.map((target) => target.id)).toEqual(["core", "edge"]);

    const closeRowOnly = planFoldEverything(
      buildBoardFolds({
        saved: { foldedLaneIds: ["core", "edge"], openedInitiativeIds: ["platform"] },
      }),
      targets,
    );
    expect(closeRowOnly.isOpening).toBe(false);
    expect(closeRowOnly.changing.map((target) => target.id)).toEqual([row.id]);

    expect(
      planFoldEverything(
        buildBoardFolds({
          saved: { foldedLaneIds: ["core", "edge"], openedInitiativeIds: ["elsewhere"] },
        }),
        [core, edge],
      ).isOpening,
    ).toBe(false);

    const filtering = buildBoardFolds({ isFiltering: true });
    const filterFold = planFoldEverything(filtering, targets);
    expect(filterFold.isOpening).toBe(false);
    expect([...filterFold.folds.sinceFilter.foldedLaneIds].toSorted()).toEqual(["core", "edge"]);
    expect([...filterFold.folds.sinceFilter.foldedInitiativeIds]).toEqual(["platform"]);
    expect(filterFold.folds.saved).toEqual(filtering.saved);

    const filterOpen = planFoldEverything(filterFold.folds, targets);
    expect(filterOpen.isOpening).toBe(true);
    expect(filterOpen.folds.sinceFilter).toEqual(EMPTY_FILTER_FOLDS);
    expect(filterOpen.changing).toHaveLength(3);

    expect(planFoldEverything(buildBoardFolds(), []).changing).toEqual([]);
  });
});
