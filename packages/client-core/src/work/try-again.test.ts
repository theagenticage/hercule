/** Tests the words of Try again and of its Undo. */
import { describe, expect, it } from "vitest";
import {
  describeEndWhileTryingAgain,
  describeTryAgain,
  describeTryAgainFailure,
  describeTryAgainUndo,
} from "./try-again";

describe("try-again wording", () => {
  it("formats try-again, failure, and end-while-starting messages with title truncation and punctuation", () => {
    expect(describeTryAgain("Review PR")).toBe('Tried again on "Review PR"');
    expect(describeTryAgain("x".repeat(40))).toBe(`Tried again on "${"x".repeat(31)}…"`);
    expect(describeTryAgainFailure("Review PR", "The runner is away.")).toBe(
      'Could not try "Review PR" again: The runner is away.',
    );
    expect(describeTryAgainFailure("Review PR", "The runner is away")).toBe(
      'Could not try "Review PR" again: The runner is away.',
    );
    expect(describeEndWhileTryingAgain("Review PR", "done")).toBe(
      '"Review PR" is starting again, so it cannot be marked Done yet. Try again in a moment.',
    );
    expect(describeEndWhileTryingAgain("Review PR", "dropped")).toBe(
      '"Review PR" is starting again, so it cannot be Dropped yet. Try again in a moment.',
    );
  });

  it("formats try-again undo outcomes across restored, too-late, and stopped variants", () => {
    const cases = [
      ["the failure is back", { outcome: "restored", stopRequested: true }, { kind: "put-back" }],
      [
        "the run had ended",
        { outcome: "too-late", stopRequested: false },
        { kind: "stayed", reason: "The run had already ended, so nothing was put back." },
      ],
      [
        "something newer holds the Task, with the controller's reason",
        { outcome: "stopped", stopRequested: true, reason: "The Task is already done or dropped." },
        {
          kind: "stayed",
          reason: "The Task is already done or dropped. The run was asked to stop.",
        },
      ],
      [
        "something newer holds the Task, with no reason given",
        { outcome: "stopped", stopRequested: true },
        {
          kind: "stayed",
          reason:
            "Something newer holds this Task, so what it shows now stays. The run was asked to stop.",
        },
      ],
      [
        "a stop that was not asked for",
        { outcome: "stopped", stopRequested: false, reason: "The Task was deleted." },
        { kind: "stayed", reason: "The Task was deleted." },
      ],
    ] as const;
    for (const [label, answer, expected] of cases) {
      expect(describeTryAgainUndo(answer), label).toEqual(expected);
    }
  });
});
