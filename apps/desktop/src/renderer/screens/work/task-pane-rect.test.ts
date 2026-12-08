import { describe, expect, it } from "vitest";
import { computeTaskPaneRect } from "./task-pane-rect";

describe("computeTaskPaneRect", () => {
  it("positions the pane inset from the right and clamps width on narrow desks", () => {
    expect(computeTaskPaneRect({ left: 271, top: 0, width: 1169, height: 900 })).toEqual({
      left: 271 + 1169 - 468 - 14,
      top: 58,
      width: 468,
      height: 900 - 58 - 14,
    });

    expect(computeTaskPaneRect({ left: 0, top: 0, width: 400, height: 700 })).toMatchObject({
      left: 400 - 360 - 14,
      width: 360,
    });
  });
});
