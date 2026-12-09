/**
 * Tests the merge intent through its own interface: choosing a target, the
 * merge check and its labels, committing, the wait for a check that has not
 * answered, and what makes an answer stale.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MergeCheckResult, MergeDecision } from "@hercule/client-core/work";
import { buildCard } from "@hercule/client-core/work/testing";
import { createMergeIntent, type MergeIntent, type MergePair } from "./merge-intent";

const PAIR: MergePair = { sourceId: "refund-emails", targetId: "delivery-slots" };

let target: HTMLElement;
let other: HTMLElement;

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

const createIntent = (
  askCheck: (sourceId: string, targetId: string) => Promise<MergeCheckResult>,
  askAfterMs = 0,
): MergeIntent =>
  createMergeIntent({
    readCards: () => [
      buildCard("delivery-slots", { title: "Delivery slots", initiativeId: "checkout" }),
      buildCard("refund-emails", { title: "Refund emails", initiativeId: "billing" }),
      buildCard("gift-wrap", { title: "Gift wrap" }),
    ],
    readInitiatives: () => [{ id: "checkout", name: "Checkout", hue: 245 }],
    askCheck,
    askAfterMs,
  });

const settle = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(0);
};

const commitAndRecord = (intent: MergeIntent, withCancel = false) => {
  const decisions: MergeDecision[] = [];
  const cancel = vi.fn();
  const isCommitted = intent.commit({
    onDecision: (decision) => decisions.push(decision),
    ...(withCancel ? { onCancel: cancel } : {}),
  });
  return { decisions, cancel, isCommitted };
};

const pressEscape = (): KeyboardEvent => {
  const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  window.dispatchEvent(event);
  return event;
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  target = document.createElement("div");
  other = document.createElement("div");
  document.body.append(target, other);
});

afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe("merge-intent", () => {
  it("marks target as checking, asks once per pair, reflects allowed/refused/unchecked outcomes, and ignores missing cards", async () => {
    const check = deferAnswer();
    const ask = vi.fn(() => check.promise);
    const intent = createIntent(ask);

    expect(intent.choose({ sourceId: "refund-emails", targetId: "gone", element: target })).toBe(
      false,
    );
    expect(ask).not.toHaveBeenCalled();
    expect(target.hasAttribute("data-merge-target")).toBe(false);

    expect(intent.choose({ ...PAIR, element: target })).toBe(true);
    expect(intent.choose({ ...PAIR, element: target })).toBe(true);
    expect(ask).toHaveBeenCalledExactlyOnceWith("refund-emails", "delivery-slots");
    expect(target.dataset["mergeCheck"]).toBe("checking");
    expect(target.dataset["mergeLabel"]).toBe("Checking merge into Delivery slots");
    expect(target.hasAttribute("data-merge-keeps")).toBe(false);

    check.answer({ kind: "allowed" });
    await settle();
    expect(target.dataset["mergeCheck"]).toBe("allowed");
    expect(target.dataset["mergeLabel"]).toBe("Merge into Delivery slots");
    expect(target.dataset["mergeKeeps"]).toBe(
      "Keeps its title, stage, place and initiative Checkout",
    );

    const refused = createIntent(() =>
      Promise.resolve({ kind: "refused", refusal: "Plan the launch already waits on this Task." }),
    );
    refused.choose({ ...PAIR, element: other });
    await settle();
    expect(other.dataset["mergeLabel"]).toBe(
      "Cannot merge: Plan the launch already waits on this Task",
    );
    expect(other.dataset["mergeKeeps"]).toBe("Nothing will be merged");

    const unchecked = createIntent(() => Promise.resolve({ kind: "unchecked" }));
    unchecked.choose({ ...PAIR, element: other });
    await settle();
    expect(other.dataset["mergeCheck"]).toBe("unchecked");
    expect(other.dataset["mergeKeeps"]).toBe("Could not check this merge first");
  });

  it("debounces askCheck by askAfterMs and ignores stale answers after leave or target replacement", async () => {
    const ask = vi.fn(() => Promise.resolve({ kind: "allowed" } as const));
    const debounced = createIntent(ask, 150);
    debounced.choose({ ...PAIR, element: target });
    await vi.advanceTimersByTimeAsync(149);
    expect(ask).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(ask).toHaveBeenCalledOnce();

    debounced.choose({ sourceId: "refund-emails", targetId: "gift-wrap", element: other });
    debounced.leave();
    await vi.advanceTimersByTimeAsync(1000);
    expect(ask).toHaveBeenCalledOnce();

    // Late answer after leave is ignored and marks are cleared.
    const leftCheck = deferAnswer();
    const leftIntent = createIntent(() => leftCheck.promise);
    leftIntent.choose({ ...PAIR, element: target });
    leftIntent.leave();
    leftCheck.answer({ kind: "refused", refusal: "Too late." });
    await settle();
    expect(target.hasAttribute("data-merge-target")).toBe(false);
    expect(target.hasAttribute("data-merge-check")).toBe(false);

    // Stale answer for replaced target does not overwrite the new target.
    const first = deferAnswer();
    const second = deferAnswer();
    const replaced = createIntent((_sourceId, targetId) =>
      targetId === "delivery-slots" ? first.promise : second.promise,
    );
    replaced.choose({ ...PAIR, element: target });
    replaced.choose({ sourceId: "refund-emails", targetId: "gift-wrap", element: other });
    first.answer({ kind: "refused", refusal: "Stale." });
    await settle();
    expect(other.dataset["mergeCheck"]).toBe("checking");
    expect(target.hasAttribute("data-merge-target")).toBe(false);
    second.answer({ kind: "allowed" });
    await settle();
    expect(other.dataset["mergeCheck"]).toBe("allowed");
  });

  it("commits immediately once check answered (allowed, refused, unchecked), keeps marks until leave, and no-ops without target", async () => {
    expect(commitAndRecord(createIntent(() => deferAnswer().promise))).toMatchObject({
      isCommitted: false,
      decisions: [],
    });

    const cases: ReadonlyArray<readonly [MergeCheckResult, MergeDecision]> = [
      [{ kind: "allowed" }, { kind: "accepted" }],
      [
        { kind: "refused", refusal: "Plan the launch already waits on this Task." },
        {
          kind: "refused",
          words: '"Refund emails" was not merged: Plan the launch already waits on this Task.',
        },
      ],
      [{ kind: "unchecked" }, { kind: "unchecked" }],
    ];
    for (const [answer, expected] of cases) {
      const intent = createIntent(() => Promise.resolve(answer));
      intent.choose({ ...PAIR, element: target });
      await settle();
      const { decisions, isCommitted } = commitAndRecord(intent);
      expect(isCommitted).toBe(true);
      expect(decisions).toEqual([expected]);
      expect(intent.isWaiting()).toBe(false);
      expect(target.hasAttribute("data-merge-target")).toBe(true);
      intent.leave();
      expect(target.hasAttribute("data-merge-target")).toBe(false);
    }
  });

  it("committing while pending asks immediately, waits, decides allowed/refused without repainting, and ignores duplicate commits", async () => {
    const check = deferAnswer();
    const ask = vi.fn(() => check.promise);
    const intent = createIntent(ask, 150);
    intent.choose({ ...PAIR, element: target });
    expect(ask).not.toHaveBeenCalled();

    const first = commitAndRecord(intent);
    const second = commitAndRecord(intent);
    expect(ask).toHaveBeenCalledOnce();
    expect(intent.isWaiting()).toBe(true);
    expect(second.isCommitted).toBe(false);

    check.answer({ kind: "allowed" });
    await settle();
    expect(first.decisions).toEqual([{ kind: "accepted" }]);
    expect(second.decisions).toEqual([]);
    expect(intent.isWaiting()).toBe(false);
    expect(target.dataset["mergeCheck"]).toBe("checking");

    const refusedCheck = deferAnswer();
    const refusedIntent = createIntent(() => refusedCheck.promise);
    refusedIntent.choose({ ...PAIR, element: target });
    const refusedCommit = commitAndRecord(refusedIntent);
    refusedCheck.answer({
      kind: "refused",
      refusal: "Plan the launch already waits on this Task.",
    });
    await settle();
    expect(refusedCommit.decisions).toEqual([
      {
        kind: "refused",
        words: '"Refund emails" was not merged: Plan the launch already waits on this Task.',
      },
    ]);
  });

  it("times out pending commit to unchecked after 2s ignoring late answers, and supports element-less commits", async () => {
    const check = deferAnswer();
    const intent = createIntent(() => check.promise);
    intent.choose({ ...PAIR, element: target });
    const { decisions } = commitAndRecord(intent);

    await vi.advanceTimersByTimeAsync(1999);
    expect(decisions).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(decisions).toEqual([{ kind: "unchecked" }]);

    check.answer({ kind: "allowed" });
    await settle();
    expect(decisions).toEqual([{ kind: "unchecked" }]);

    // Element-less commit (click).
    const clickCheck = deferAnswer();
    const clickIntent = createIntent(() => clickCheck.promise, 150);
    clickIntent.choose(PAIR);
    const clickCommit = commitAndRecord(clickIntent);
    clickCheck.answer({ kind: "allowed" });
    await settle();
    expect(clickCommit.decisions).toEqual([{ kind: "accepted" }]);
  });

  it("drops a pending commit cleanly on leave without deciding or cancelling", async () => {
    const check = deferAnswer();
    const intent = createIntent(() => check.promise);
    intent.choose({ ...PAIR, element: target });
    const { decisions, cancel } = commitAndRecord(intent, true);

    intent.leave();
    check.answer({ kind: "allowed" });
    await vi.advanceTimersByTimeAsync(3000);

    expect(decisions).toEqual([]);
    expect(cancel).not.toHaveBeenCalled();
    expect(intent.isWaiting()).toBe(false);
  });

  it("cancels a pending commit on Esc, blur, or hidden visibility, and stops watching after decision or without onCancel", async () => {
    const commitWaiting = (withCancel = true) => {
      const check = deferAnswer();
      const intent = createIntent(() => check.promise);
      intent.choose({ ...PAIR, element: target });
      return { intent, check, ...commitAndRecord(intent, withCancel) };
    };

    // Esc cancels and prevents default.
    const onEsc = commitWaiting();
    const escEvent = pressEscape();
    expect(escEvent.defaultPrevented).toBe(true);
    expect(onEsc.cancel).toHaveBeenCalledOnce();
    expect(onEsc.intent.isWaiting()).toBe(false);
    onEsc.check.answer({ kind: "allowed" });
    await vi.advanceTimersByTimeAsync(3000);
    expect(onEsc.decisions).toEqual([]);
    expect(onEsc.cancel).toHaveBeenCalledOnce();

    // Window blur cancels.
    const onBlur = commitWaiting();
    window.dispatchEvent(new Event("blur"));
    await vi.advanceTimersByTimeAsync(3000);
    expect(onBlur.cancel).toHaveBeenCalledOnce();
    expect(onBlur.decisions).toEqual([]);

    // Document hidden cancels.
    const onHidden = commitWaiting();
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    hidden.mockRestore();
    expect(onHidden.cancel).toHaveBeenCalledOnce();

    // Stops watching once decided.
    const decided = commitWaiting();
    decided.check.answer({ kind: "allowed" });
    await settle();
    const afterDecided = pressEscape();
    window.dispatchEvent(new Event("blur"));
    expect(afterDecided.defaultPrevented).toBe(false);
    expect(decided.cancel).not.toHaveBeenCalled();

    // Does not watch when no onCancel is given.
    const noCancel = commitWaiting(false);
    const uncaptured = pressEscape();
    window.dispatchEvent(new Event("blur"));
    noCancel.check.answer({ kind: "allowed" });
    await settle();
    expect(uncaptured.defaultPrevented).toBe(false);
    expect(noCancel.decisions).toEqual([{ kind: "accepted" }]);
  });
});
