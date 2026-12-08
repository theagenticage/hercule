import { afterEach, describe, expect, it } from "vitest";
import {
  buildWorkViewKey,
  DEFAULT_WORK_DISPLAY,
  EMPTY_WORK_VIEW,
  readSavedWorkView,
  writeSavedWorkView,
} from "./work-view-storage";

const KEY = buildWorkViewKey("http://controller.test", "noa");

afterEach(() => {
  localStorage.clear();
});

describe("the saved Work view", () => {
  it("defaults to empty, round-trips saved views including side-labels, and isolates per user", () => {
    expect(readSavedWorkView(KEY)).toEqual(EMPTY_WORK_VIEW);
    expect(EMPTY_WORK_VIEW.display.laneLabels).toBe("bands");

    const view = {
      groupBy: "github/repository",
      foldedLaneIds: ["lane-1"],
      openedInitiativeIds: ["checkout-rework"],
      isInitiativeBlockFolded: true,
      display: {
        laneLabels: "side-labels",
        initiativePlace: "lanes",
        isStill: true,
        hasSingleKeys: false,
      },
    } as const;
    writeSavedWorkView(KEY, view);
    expect(readSavedWorkView(KEY)).toEqual(view);

    const other = readSavedWorkView(buildWorkViewKey("http://controller.test", "river"));
    expect(other.foldedLaneIds).toEqual([]);
    expect(other.openedInitiativeIds).toEqual([]);
    expect(other.groupBy).toBe("project");
  });

  it("handles corrupt JSON and keeps valid fields when sibling fields are malformed", () => {
    localStorage.setItem(KEY, "{nope");
    expect(readSavedWorkView(KEY)).toEqual(EMPTY_WORK_VIEW);

    localStorage.setItem(
      KEY,
      JSON.stringify({
        foldedLaneIds: ["lane-1", 7],
        openedInitiativeIds: ["checkout-rework", 3],
        isInitiativeBlockFolded: "yes",
        display: { laneLabels: "grid", initiativePlace: "beside", isStill: true },
      }),
    );
    expect(readSavedWorkView(KEY)).toEqual({
      ...EMPTY_WORK_VIEW,
      foldedLaneIds: ["lane-1"],
      openedInitiativeIds: ["checkout-rework"],
      isInitiativeBlockFolded: false,
      display: { ...DEFAULT_WORK_DISPLAY, isStill: true, initiativePlace: "top" },
    });
  });

  it("reads a pre-Initiatives saved view with rows folded, block open, and rows on top", () => {
    localStorage.setItem(
      KEY,
      JSON.stringify({
        groupBy: "project",
        foldedLaneIds: [],
        display: { laneLabels: "bands", isStill: false, hasSingleKeys: true },
      }),
    );

    const view = readSavedWorkView(KEY);
    expect(view.openedInitiativeIds).toEqual([]);
    expect(view.isInitiativeBlockFolded).toBe(false);
    expect(view.display.initiativePlace).toBe("top");
  });
});
