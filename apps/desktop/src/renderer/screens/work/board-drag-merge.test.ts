/**
 * Tests the merge gesture through its own interface: the wait for the pointer
 * to rest, the card it chooses and the dock of the card in the hand.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { trackBody } from "../../app/motion";
import { createMergeGesture, type MergeGesture } from "./board-drag-merge";
import type { MergeCommit, MergeIntent } from "./merge-intent";

const HOME = { left: 100, top: 100, width: 140, height: 90 };
const START = { x: 120, y: 120 };

let scroller: HTMLElement;
let slot: HTMLElement;
let ghost: HTMLElement;
let target: HTMLElement;

const createFakeIntent = () => {
  let isChosen = false;
  const intent = {
    choose: vi.fn<MergeIntent["choose"]>(() => {
      isChosen = true;
      return true;
    }),
    leave: vi.fn(() => {
      isChosen = false;
    }),
    isWaiting: vi.fn(() => false),
    commit: vi.fn<MergeIntent["commit"]>(() => isChosen),
  };
  return { intent, isChosen: () => isChosen };
};

let fake: ReturnType<typeof createFakeIntent>;

const startGesture = (isOptionHeld = false): MergeGesture => {
  ghost = document.createElement("div");
  fake = createFakeIntent();
  return createMergeGesture({
    scroller,
    sourceId: "refund-emails",
    intent: fake.intent,
    slot,
    body: trackBody(ghost),
    home: HOME,
    grab: { x: 10, y: 10 },
    reduced: true,
    pointer: START,
    isOptionHeld,
  });
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  scroller = document.createElement("div");
  target = document.createElement("div");
  target.dataset["cardId"] = "delivery-slots";
  slot = document.createElement("div");
  scroller.append(target, slot);
  document.body.append(scroller);
});

afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe("the merge gesture", () => {
  it("docks after 1s rest (tolerating 6px jitter, resetting past 6px), or immediately with Option, and stays docked while drifting", () => {
    const merge = startGesture();
    merge.update({ x: 300, y: 200 }, "delivery-slots");
    vi.advanceTimersByTime(600);
    merge.update({ x: 306, y: 200 }, "delivery-slots");
    vi.advanceTimersByTime(399);
    expect(fake.isChosen()).toBe(false);
    vi.advanceTimersByTime(1);

    expect(fake.intent.choose).toHaveBeenCalledExactlyOnceWith({
      sourceId: "refund-emails",
      targetId: "delivery-slots",
      element: target,
    });
    expect(merge.handMotion()).toBe("docked");

    // Drifting inside target keeps it chosen without re-calling choose/leave.
    merge.update({ x: 301, y: 200 }, "delivery-slots");
    expect(fake.intent.choose).toHaveBeenCalledOnce();
    expect(fake.intent.leave).not.toHaveBeenCalled();
    merge.cancel();

    // Moving >6px resets the 1s timer.
    const moved = startGesture();
    moved.update({ x: 300, y: 200 }, "delivery-slots");
    vi.advanceTimersByTime(600);
    moved.update({ x: 307, y: 200 }, "delivery-slots");
    vi.advanceTimersByTime(999);
    expect(fake.isChosen()).toBe(false);
    vi.advanceTimersByTime(1);
    expect(fake.isChosen()).toBe(true);
    moved.cancel();

    // Option held initially or pressed later docks immediately.
    const withOpt = startGesture(true);
    withOpt.update({ x: 300, y: 200 }, "delivery-slots");
    expect(fake.intent.choose).toHaveBeenCalledOnce();
    withOpt.cancel();

    const later = startGesture();
    later.update({ x: 300, y: 200 }, "delivery-slots");
    expect(later.handMotion()).toBe("free");
    later.setOptionHeld(true);
    later.update({ x: 300, y: 200 }, "delivery-slots");
    expect(later.handMotion()).toBe("docked");
  });

  it("leaves target and glides for 200ms when pointer exits middle or target element is removed on refresh", () => {
    const merge = startGesture(true);
    merge.update({ x: 300, y: 200 }, "delivery-slots");
    merge.update({ x: 300, y: 260 }, null);

    expect(fake.intent.leave).toHaveBeenCalledOnce();
    expect(fake.isChosen()).toBe(false);
    expect(merge.handMotion()).toBe("gliding");
    vi.advanceTimersByTime(200);
    expect(merge.handMotion()).toBe("free");

    // Refresh leaves when target element is detached.
    const detached = startGesture(true);
    detached.update({ x: 300, y: 200 }, "delivery-slots");
    target.remove();
    detached.refresh();
    expect(fake.intent.leave).toHaveBeenCalledOnce();
    expect(detached.handMotion()).toBe("gliding");
  });

  it("commits through the intent once docked, and refuses commit while waiting or when intent declines", () => {
    const declined = startGesture(true);
    fake.intent.choose.mockReturnValue(false);
    declined.update({ x: 300, y: 200 }, "delivery-slots");
    expect(declined.handMotion()).toBe("free");

    const waiting = startGesture();
    waiting.update({ x: 300, y: 200 }, "delivery-slots");
    vi.advanceTimersByTime(900);
    expect(waiting.commit({ onDecision: () => undefined })).toBe(false);
    vi.advanceTimersByTime(2000);
    expect(fake.intent.choose).not.toHaveBeenCalled();
    expect(fake.intent.commit).not.toHaveBeenCalled();

    const merge = startGesture(true);
    merge.update({ x: 300, y: 200 }, "delivery-slots");
    const commit: MergeCommit = { onDecision: () => undefined };
    expect(merge.commit(commit)).toBe(true);
    expect(fake.intent.commit).toHaveBeenCalledExactlyOnceWith(commit);
    expect(fake.intent.leave).not.toHaveBeenCalled();
    merge.cancel();
    expect(fake.intent.leave).toHaveBeenCalledOnce();
  });

  it("is inert after cancel, even with Option held, and leaves only once", () => {
    const merge = startGesture(true);
    merge.update({ x: 300, y: 200 }, "delivery-slots");
    merge.cancel();
    merge.cancel();
    merge.update({ x: 300, y: 200 }, "delivery-slots");

    expect(fake.intent.choose).toHaveBeenCalledOnce();
    expect(fake.intent.leave).toHaveBeenCalledOnce();
    expect(merge.commit({ onDecision: () => undefined })).toBe(false);
  });
});
