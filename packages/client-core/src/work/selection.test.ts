/** Tests which cards stay selected, and the words for what the user can do with them. */
import { describe, expect, it } from "vitest";
import {
  describeCardsEnd,
  describeCardsLeftAsTheyAre,
  describeSelectedCount,
  keepShownSelectedIds,
  listSelectedIds,
  toggleSelectedId,
} from "./selection";

describe("selection", () => {
  it("toggles, filters, and orders selected card ids without mutating inputs", () => {
    const none = new Set<string>();
    const one = toggleSelectedId(none, "a");
    expect([...one]).toEqual(["a"]);
    expect([...none]).toEqual([]);
    expect([...toggleSelectedId(one, "a")]).toEqual([]);

    const selected = new Set(["a", "b"]);
    expect(keepShownSelectedIds(selected, ["b", "a", "c"])).toBe(selected);
    expect([...keepShownSelectedIds(new Set(["a", "b", "c"]), ["a", "c"])]).toEqual(["a", "c"]);

    expect(listSelectedIds(new Set(["c", "a"]), ["a", "b", "c", "d"])).toEqual(["a", "c"]);
  });

  it("formats selection count, bulk-end, and undo-leftover wording", () => {
    expect(describeSelectedCount(1)).toBe("1 selected");
    expect(describeSelectedCount(3)).toBe("3 selected");

    expect(describeCardsEnd(3, "done")).toBe("Marked 3 Tasks Done");
    expect(describeCardsEnd(12, "dropped")).toBe("Dropped 12 Tasks");

    expect(describeCardsLeftAsTheyAre(1)).toBe(
      "1 Task could not be put back, so it stayed as it is.",
    );
    expect(describeCardsLeftAsTheyAre(2)).toBe(
      "2 Tasks could not be put back, so they stayed as they are.",
    );
  });
});
