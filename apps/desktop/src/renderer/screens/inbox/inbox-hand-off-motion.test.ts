import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  installFakeAnimations,
  removeFakeAnimations,
  type FakeAnimation,
} from "../../app/motion/testing-animations";
import { rollHandedRow } from "./inbox-hand-off-motion";

let played: FakeAnimation[];

const setReduced = (reduced: boolean): void => {
  document.documentElement.style.setProperty("--dur-2", reduced ? "0s" : "200ms");
};

const span = (className: string, text: string, ...inside: HTMLElement[]): HTMLElement => {
  const element = document.createElement("span");
  element.className = className;
  element.textContent = text;
  element.append(...inside);
  return element;
};

const drawRow = (): HTMLElement => {
  const row = document.createElement("div");
  row.dataset["ref"] = "r1";
  row.append(
    span("ib-row-l1", "", span("ib-row-title", "T"), span("ib-row-time", "5d")),
    span("ib-row-l2", "", span("ib-row-why", "Mei asked")),
  );
  const rows = document.createElement("div");
  rows.className = "ib-rows";
  rows.append(row);
  document.body.replaceChildren(rows);
  return row;
};

const handOff = (row: HTMLElement, { keepsWait }: { keepsWait: boolean }): (() => void) => {
  return () => {
    const slot = row.querySelector(".ib-row-time")!;
    if (!keepsWait) {
      slot.className = "ib-row-time ib-row-time--task";
      slot.textContent = "face";
    }
    row.querySelector(".ib-row-why")!.textContent = "Review PR running";
  };
};

beforeEach(() => {
  played = installFakeAnimations();
  setReduced(false);
});

afterEach(() => {
  removeFakeAnimations();
  document.body.replaceChildren();
});

describe("rollHandedRow", () => {
  it("rolls wait and sentence with 0/170ms delays, skips wait when kept, and cleans up clips on finish or cancel", () => {
    const row = drawRow();
    rollHandedRow("r1", handOff(row, { keepsWait: false }));
    const delayOf = (element: Element): number[] =>
      played.filter((each) => each.element === element).map((each) => Number(each.options.delay));
    expect(delayOf(row.querySelector(".ib-row-time")!)).toEqual([0, 170]);
    expect(delayOf(row.querySelector(".ib-row-why")!)).toEqual([170]);
    expect(row.querySelectorAll(".ib-roll-clip")).toHaveLength(2);

    for (const animation of played) animation.finish();
    expect(row.querySelector(".ib-roll-clip")).toBeNull();
    expect(row.querySelector("[data-rolling]")).toBeNull();

    played.length = 0;
    const keptRow = drawRow();
    const roll = rollHandedRow("r1", handOff(keptRow, { keepsWait: true }));
    expect(played.some((each) => each.element === keptRow.querySelector(".ib-row-time"))).toBe(
      false,
    );
    expect(keptRow.querySelectorAll(".ib-roll-clip")).toHaveLength(1);
    roll.cancel();
    expect(played.every((a) => a.isCancelled)).toBe(true);
    expect(keptRow.querySelector(".ib-roll-clip")).toBeNull();
  });

  it("applies the change immediately with no animations under reduced motion or when row is absent", () => {
    setReduced(true);
    const row = drawRow();
    rollHandedRow("r1", handOff(row, { keepsWait: false }));
    expect(row.querySelector(".ib-row-why")!.textContent).toBe("Review PR running");
    expect(played).toHaveLength(0);

    let changed = false;
    rollHandedRow("gone", () => {
      changed = true;
    });
    expect(changed).toBe(true);
    expect(played).toHaveLength(0);
  });
});
