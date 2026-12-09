import { afterEach, describe, expect, it } from "vitest";
import { markCardDent, readSheetOrigin, type TaskPlace } from "./pane-anchor";

afterEach(() => {
  document.body.replaceChildren();
});

const PLACE: TaskPlace = {
  taskId: "t1",
  laneId: "lane-1",
  cellId: "lane-1/planned",
  stage: "planned",
};

const place = (element: Element, top: number, height = 90): void => {
  element.getBoundingClientRect = () => new DOMRect(100, top, 200, height);
};

const make = (
  tag: string,
  attributes: Readonly<Record<string, string>> = {},
  ...children: ReadonlyArray<Node | string>
): HTMLElement => {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  element.append(...children);
  return element;
};

const buildScroller = (...parts: ReadonlyArray<Node>): HTMLElement => {
  const scroller = make("div", {}, ...parts);
  scroller.getBoundingClientRect = () => new DOMRect(0, 0, 1000, 600);
  document.body.append(scroller);
  return scroller;
};

describe("pane-anchor", () => {
  it("readSheetOrigin grows from a visible card with a sanitized clone, or falls back to more-line / folded count", () => {
    const scroller = buildScroller(
      make(
        "div",
        {
          role: "button",
          tabindex: "0",
          "data-card-id": "t1",
          "data-away": "",
          class: "desk-card is-focus",
        },
        make("p", {}, "Words"),
      ),
    );
    place(scroller.querySelector("[data-card-id]")!, 200);

    const fromCard = readSheetOrigin(scroller, PLACE);
    expect(fromCard.rect).toMatchObject({ top: 200, height: 90 });
    expect(fromCard.words?.textContent).toBe("Words");
    expect(fromCard.words?.getAttribute("aria-hidden")).toBe("true");
    expect(fromCard.words?.hasAttribute("data-card-id")).toBe(false);
    expect(fromCard.words?.hasAttribute("data-away")).toBe(false);

    // Offscreen card falls back to the cell's "more" button with no cloned words.
    document.body.replaceChildren();
    const withMore = buildScroller(
      make("div", { "data-card-id": "t1" }),
      make("button", { "data-more-cell-id": "lane-1/planned" }),
    );
    place(withMore.querySelector("[data-card-id]")!, 2000);
    place(withMore.querySelector("[data-more-cell-id]")!, 300, 30);
    const fromMore = readSheetOrigin(withMore, PLACE);
    expect(fromMore.rect).toMatchObject({ top: 300, height: 30 });
    expect(fromMore.words).toBeNull();

    // Folded lane falls back to the stage count.
    document.body.replaceChildren();
    const folded = buildScroller(
      make(
        "section",
        { "data-lane-id": "lane-1" },
        make("div", { "data-fold-row": "lane-1" }, make("span", { "data-stage": "planned" })),
      ),
    );
    place(folded.querySelector("[data-stage]")!, 120, 20);
    expect(readSheetOrigin(folded, PLACE).rect).toMatchObject({ top: 120, height: 20 });
  });

  it("readSheetOrigin returns null when the card is offscreen, under sticky headers, or missing", () => {
    const offscreen = buildScroller(make("div", { "data-card-id": "t1" }));
    place(offscreen.querySelector("[data-card-id]")!, 2000);
    expect(readSheetOrigin(offscreen, PLACE)).toEqual({ rect: null, words: null });
    expect(readSheetOrigin(offscreen, null)).toEqual({ rect: null, words: null });
    expect(readSheetOrigin(null, PLACE)).toEqual({ rect: null, words: null });

    document.body.replaceChildren();
    const covered = buildScroller(
      make("div", { class: "board-rule-wrap" }),
      make("div", { "data-card-id": "t1" }),
    );
    place(covered.querySelector(".board-rule-wrap")!, 0, 90);
    place(covered.querySelector("[data-card-id]")!, 10, 60);
    expect(readSheetOrigin(covered, PLACE).rect).toBeNull();
  });

  it("markCardDent sets, moves, and clears data-away on cards", () => {
    const scroller = buildScroller(
      make("div", { "data-card-id": "t1" }),
      make("div", { "data-card-id": "t2" }),
    );
    const [first, second] = [...scroller.querySelectorAll("[data-card-id]")];

    markCardDent(scroller, "t1");
    expect(first?.hasAttribute("data-away")).toBe(true);

    markCardDent(scroller, "t2");
    expect(first?.hasAttribute("data-away")).toBe(false);
    expect(second?.hasAttribute("data-away")).toBe(true);

    markCardDent(scroller, null);
    expect(scroller.querySelector("[data-away]")).toBeNull();
  });
});
