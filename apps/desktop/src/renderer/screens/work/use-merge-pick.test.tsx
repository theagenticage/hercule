/**
 * Tests picking the card to merge into by key, through `useMergePick` on a
 * small hand-made board.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import type { MergeCheckResult } from "@hercule/client-core/work";
import { buildCard } from "@hercule/client-core/work/testing";
import { useMergePick } from "./use-merge-pick";

const CARDS = [
  buildCard("label", { title: "Label the pallets" }),
  buildCard("weigh", { title: "Weigh the parcels" }),
  buildCard("pack", { title: "Pack the crates" }),
  buildCard("ship", { title: "Ship the order" }),
];

const deferAnswer = (): {
  readonly promise: Promise<MergeCheckResult>;
  readonly answer: (result: MergeCheckResult) => void;
} => {
  let answer: (result: MergeCheckResult) => void = () => undefined;
  const promise = new Promise<MergeCheckResult>((resolve) => {
    answer = resolve;
  });
  return { promise, answer };
};

let scroller: HTMLElement;
const getCard = (id: string): HTMLElement =>
  scroller.querySelector<HTMLElement>(`[data-card-id="${id}"]`)!;

const startPick = (
  checkMerge: (sourceId: string, targetId: string) => Promise<MergeCheckResult>,
) => {
  const merge = vi.fn();
  const say = vi.fn();
  const hook = renderHook(() =>
    useMergePick({
      scrollRef: { current: scroller },
      cards: CARDS,
      initiatives: [],
      merge,
      checkMerge,
      say,
      onStart: () => undefined,
    }),
  );
  act(() => {
    hook.result.current.start(CARDS[0]!);
  });
  say.mockClear();
  return { hook, merge, say };
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const desk = document.createElement("div");
  desk.className = "work-desk";
  scroller = document.createElement("div");
  for (const card of CARDS) {
    const element = document.createElement("div");
    element.tabIndex = 0;
    element.dataset["cardId"] = card.id;
    scroller.append(element);
  }
  desk.append(scroller);
  document.body.append(desk);
});

afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe("useMergePick", () => {
  it("waits on pending check when confirming (allowed, refused, 2s timeout) and confirms immediately when already unchecked", async () => {
    // Allowed while pending.
    const allowedCheck = deferAnswer();
    const allowed = startPick(() => allowedCheck.promise);
    act(() => {
      getCard("weigh").focus();
      allowed.hook.result.current.confirm("weigh");
    });
    expect(allowed.hook.result.current.sourceId).toBe("label");
    expect(getCard("weigh").dataset["mergeCheck"]).toBe("checking");
    expect(allowed.merge).not.toHaveBeenCalled();
    allowedCheck.answer({ kind: "allowed" });
    await act(() => allowedCheck.promise.then(() => undefined));
    expect(allowed.merge).toHaveBeenCalledExactlyOnceWith("label", "weigh", { kind: "accepted" });
    expect(allowed.say).not.toHaveBeenCalled();
    expect(allowed.hook.result.current.sourceId).toBeNull();
    allowed.hook.unmount();

    // Refused while pending.
    const refusedCheck = deferAnswer();
    const refused = startPick(() => refusedCheck.promise);
    act(() => {
      getCard("weigh").focus();
      refused.hook.result.current.confirm("weigh");
    });
    refusedCheck.answer({ kind: "refused", refusal: "Pack already waits on this Task." });
    await act(() => refusedCheck.promise.then(() => undefined));
    expect(refused.merge).toHaveBeenCalledExactlyOnceWith("label", "weigh", {
      kind: "refused",
      words: '"Label the pallets" was not merged: Pack already waits on this Task.',
    });
    expect(refused.hook.result.current.sourceId).toBeNull();
    refused.hook.unmount();

    // Timeout after 2s settles unchecked.
    const timed = startPick(() => deferAnswer().promise);
    act(() => {
      getCard("weigh").focus();
      timed.hook.result.current.confirm("weigh");
    });
    await act(() => vi.advanceTimersByTimeAsync(1900));
    expect(timed.merge).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(timed.merge).toHaveBeenCalledExactlyOnceWith("label", "weigh", { kind: "unchecked" });
    timed.hook.unmount();

    // Already unchecked confirms immediately.
    const unchecked = startPick(() => Promise.resolve({ kind: "unchecked" }));
    act(() => {
      getCard("weigh").focus();
    });
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(getCard("weigh").dataset["mergeCheck"]).toBe("unchecked");
    act(() => {
      unchecked.hook.result.current.confirm("weigh");
    });
    expect(unchecked.merge).toHaveBeenCalledExactlyOnceWith("label", "weigh", {
      kind: "unchecked",
    });
  });

  it("debounces check when walking arrows, drops pending confirm on focus move, and supports confirming an unfocused card", async () => {
    const checkMerge = vi.fn(() => Promise.resolve({ kind: "allowed" } as const));
    const walk = startPick(checkMerge);
    for (const id of ["weigh", "pack", "ship"]) {
      act(() => {
        getCard(id).focus();
      });
      await act(() => vi.advanceTimersByTimeAsync(40));
    }
    expect(checkMerge).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(150));
    expect(checkMerge).toHaveBeenCalledExactlyOnceWith("label", "ship");
    expect(getCard("ship").dataset["mergeCheck"]).toBe("allowed");
    walk.hook.unmount();

    // Moving focus drops pending confirm.
    const check = deferAnswer();
    const moved = startPick(() => check.promise);
    act(() => {
      getCard("weigh").focus();
      moved.hook.result.current.confirm("weigh");
      getCard("pack").focus();
    });
    check.answer({ kind: "allowed" });
    await act(() => check.promise.then(() => undefined));
    expect(moved.merge).not.toHaveBeenCalled();
    expect(moved.hook.result.current.sourceId).toBe("label");
    moved.hook.unmount();

    // Confirming an unfocused card (click) checks and merges without marking.
    const clickCheck = vi.fn(() => Promise.resolve({ kind: "allowed" } as const));
    const clicked = startPick(clickCheck);
    act(() => {
      clicked.hook.result.current.confirm("ship");
    });
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(clickCheck).toHaveBeenCalledExactlyOnceWith("label", "ship");
    expect(clicked.merge).toHaveBeenCalledExactlyOnceWith("label", "ship", { kind: "accepted" });
    expect(getCard("ship").hasAttribute("data-merge-target")).toBe(false);
  });

  it("ignores duplicate confirms while waiting and drops pending confirm cleanly on cancel", async () => {
    const dupCheck = deferAnswer();
    const dup = startPick(() => dupCheck.promise);
    act(() => {
      getCard("weigh").focus();
      dup.hook.result.current.confirm("weigh");
      dup.hook.result.current.confirm("pack");
    });
    dupCheck.answer({ kind: "allowed" });
    await act(() => dupCheck.promise.then(() => undefined));
    expect(dup.merge).toHaveBeenCalledExactlyOnceWith("label", "weigh", { kind: "accepted" });
    dup.hook.unmount();

    const cancelCheck = deferAnswer();
    const cancelled = startPick(() => cancelCheck.promise);
    act(() => {
      getCard("weigh").focus();
      cancelled.hook.result.current.confirm("weigh");
      cancelled.hook.result.current.cancel();
    });
    cancelCheck.answer({ kind: "allowed" });
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(cancelled.merge).not.toHaveBeenCalled();
    expect(getCard("weigh").hasAttribute("data-merge-target")).toBe(false);
  });
});
