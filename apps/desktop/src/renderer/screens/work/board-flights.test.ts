/** Tests the hand-off of a colleague's head and paws, played backwards for Undo, and the copies of cards in flight. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findBody } from "../../app/motion";
import {
  findFoldTarget,
  growCardsFromOrigins,
  launchFlights,
  playHandOff,
  playHandOffBack,
  recordGrowthOrigins,
} from "./board-flights";

const FRAME = 16;
const SETTLE_TIME = 4000;

const makeCard = (hasColleague = true) => {
  const card = document.createElement("div");
  const head = document.createElement("span");
  head.className = "card-head";
  const paws = document.createElement("span");
  paws.className = "card-paws";
  if (hasColleague) card.append(head, paws);
  document.body.append(card);
  return { card, head, paws };
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance"] });
  document.documentElement.style.setProperty("--dur-2", "200ms");
});

afterEach(() => {
  vi.advanceTimersByTime(SETTLE_TIME);
  vi.useRealTimers();
  document.documentElement.style.removeProperty("--dur-2");
  document.body.replaceChildren();
});

describe("board-flights", () => {
  it("playHandOffBack reverses playHandOff (paws then head), clears inline styles on settle, and no-ops when missing or reduced motion", () => {
    const rising = makeCard();
    const sinking = makeCard();
    playHandOff(rising.card);
    playHandOffBack(sinking.card);

    const [risingBefore, sinkingBefore] = [
      findBody(rising.head)!.values.y,
      findBody(sinking.head)!.values.y,
    ];

    vi.advanceTimersByTime(FRAME * 3);
    expect(findBody(sinking.paws)!.values.o).toBeLessThan(1);
    expect(findBody(sinking.head)!.values.y).toBe(0);

    vi.advanceTimersByTime(FRAME * 9);
    expect(findBody(rising.head)!.values.y).toBeLessThan(risingBefore);
    expect(findBody(sinking.head)!.values.y).toBeGreaterThan(sinkingBefore);

    vi.advanceTimersByTime(SETTLE_TIME);
    for (const part of [sinking.head, sinking.paws]) {
      expect(part.style.transform).toBe("");
      expect(part.style.opacity).toBe("");
    }

    const empty = makeCard(false);
    expect(() => {
      playHandOffBack(empty.card);
    }).not.toThrow();

    document.documentElement.style.setProperty("--dur-2", "0s");
    const reduced = makeCard();
    playHandOffBack(reduced.card);
    expect(findBody(reduced.head)).toBeUndefined();
    expect(findBody(reduced.paws)).toBeUndefined();
  });

  it("launchFlights hides data-card-id on flight clones and recordGrowthOrigins reuses them when reopening mid-flight", () => {
    const desk = document.createElement("div");
    desk.className = "work-desk";
    const scroller = document.createElement("div");
    const lane = document.createElement("section");
    lane.dataset["laneId"] = "lane-1";
    const card = document.createElement("div");
    card.dataset["cardId"] = "t1";
    card.dataset["stage"] = "building";
    scroller.getBoundingClientRect = () => new DOMRect(0, 0, 1000, 600);
    card.getBoundingClientRect = () => new DOMRect(100, 100, 200, 90);
    lane.append(card);
    scroller.append(lane);
    desk.append(scroller);
    document.body.append(desk);

    launchFlights(scroller, [card], 0);
    expect(desk.querySelectorAll("[data-card-id]")).toHaveLength(1);
    expect(desk.querySelector(".board-flights [data-flight-card]")).not.toBeNull();

    const origins = recordGrowthOrigins(scroller, [lane]);
    expect(origins.size).toBe(1);
    expect([...origins.values()][0]).toMatchObject({ isLive: true, opacity: 1 });
    expect(desk.querySelector("[data-flight-card]")).toBeNull();
    growCardsFromOrigins([lane], origins, new Map());
    expect(findBody(card)).toBeDefined();
  });

  it("findFoldTarget prefers the task's bead, falls back to stage count, and returns null when missing", () => {
    const line = document.createElement("div");
    line.dataset["foldRow"] = "row-1";
    const building = document.createElement("span");
    building.dataset["stage"] = "building";
    const bead = document.createElement("button");
    bead.dataset["beadTaskId"] = "t1";
    building.append(bead);
    const planned = document.createElement("span");
    planned.dataset["stage"] = "planned";
    line.append(planned, building);

    expect(findFoldTarget(line, "t1", "planned")).toBe(bead);
    expect(findFoldTarget(line, "t2", "planned")).toBe(planned);
    expect(findFoldTarget(null, "t1", "building")).toBeNull();
    expect(findFoldTarget(line, "t2", "landed")).toBeNull();
  });

  it("growCardsFromOrigins starts a card at its bead center rather than the stage count", () => {
    const desk = document.createElement("div");
    desk.className = "work-desk";
    const scroller = document.createElement("div");
    const row = document.createElement("section");
    row.dataset["laneId"] = "row-1";
    const line = document.createElement("div");
    line.dataset["foldRow"] = "row-1";
    const count = document.createElement("span");
    count.dataset["stage"] = "building";
    count.getBoundingClientRect = () => new DOMRect(700, 40, 20, 14);
    const bead = document.createElement("button");
    bead.dataset["beadTaskId"] = "t1";
    bead.getBoundingClientRect = () => new DOMRect(496, 46, 8, 8);
    count.append(bead);
    line.append(count);
    row.append(line);
    scroller.append(row);
    desk.append(scroller);
    document.body.append(desk);

    const origins = recordGrowthOrigins(scroller, [row]);
    line.remove();
    const card = document.createElement("div");
    card.dataset["cardId"] = "t1";
    card.dataset["stage"] = "building";
    card.getBoundingClientRect = () => new DOMRect(100, 100, 200, 90);
    row.append(card);
    growCardsFromOrigins([row], origins, new Map());

    expect(findBody(card)!.values).toMatchObject({ x: 300, y: -95, s: 0.1, o: 0 });
  });
});
