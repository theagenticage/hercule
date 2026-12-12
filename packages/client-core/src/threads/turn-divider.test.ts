/**
 * Tests the divider under a thread turn:
 *
 * - `showsTurnDivider(turn, live)` decides whether the turn shows one;
 * - `describeTurnDivider(turn, live, now)` returns its words;
 * - `describeTurnEnding(turn)` returns the words for how a turn ended;
 * - `describeThreadItem(item)` returns the line an opened divider lists for
 *   one tool item.
 */
import { describe, expect, it } from "vitest";
import {
  describeThreadItem,
  describeTurnDivider,
  describeTurnEnding,
  showsTurnDivider,
} from "./turn-divider";
import type { ThreadItem, ThreadTurn } from "./turns";

const STARTED_AT = "2026-09-08T10:00:00.000Z";

const ITEM: ThreadItem = {
  itemId: "tool1",
  kind: "command_execution",
  verb: "command",
  target: "ls -la",
  result: "completed",
  todoSteps: [],
  reasoningText: "",
};

/** Builds a turn that completed after five seconds with no tool items. */
const buildTurn = (over: Partial<ThreadTurn> = {}): ThreadTurn => ({
  turnId: "t1",
  userMessages: [
    { itemId: "u1", text: "Fix the login bug", attachments: [], skills: [], steered: false },
  ],
  items: [],
  assistantText: "Done.",
  hasOpenMessage: false,
  startedAt: STARTED_AT,
  duration: 5_000,
  waits: [],
  endState: "completed",
  runtimeNotes: [],
  ...over,
});

describe("turn-divider", () => {
  it("shows the divider for live turns, turns with items, or abnormal endings, and hides it for plain completed turns", () => {
    expect(showsTurnDivider(buildTurn(), false)).toBe(false);
    expect(showsTurnDivider(buildTurn({ items: [ITEM] }), false)).toBe(true);
    expect(showsTurnDivider(buildTurn({ duration: null, endState: null }), true)).toBe(true);

    const abnormalEndings = [
      ["was stopped", { endState: "interrupted" }],
      ["failed", { endState: "failed" }],
      ["was cut short", { endState: null, duration: null }],
    ] as const;
    for (const [label, over] of abnormalEndings) {
      expect(showsTurnDivider(buildTurn(over), false), label).toBe(true);
    }
  });

  it("describes live turns, completed/abnormal endings, and turns cut short", () => {
    const openTurn = buildTurn({ duration: null, endState: null });
    expect(describeTurnDivider(openTurn, true, Date.parse(STARTED_AT) + 12_000)).toBe(
      "Working for 12s",
    );
    expect(describeTurnDivider(openTurn, false, 0)).toBe("Cut short");
    // Parked from 4s to 94s, then working again: the count leaves the wait out.
    const start = Date.parse(STARTED_AT);
    const resumed = buildTurn({
      ...openTurn,
      waits: [{ from: start + 4_000, to: start + 94_000 }],
    });
    expect(describeTurnDivider(resumed, true, start + 96_000)).toBe("Working for 6s");
    // Parked again at 98s: the count stands at 8s, even from a time read before it parked.
    const parkedAgain = buildTurn({
      ...resumed,
      waits: [...resumed.waits, { from: start + 98_000, to: null }],
    });
    expect(describeTurnDivider(parkedAgain, true, start + 97_600)).toBe("Working for 8s");
    expect(describeTurnDivider(parkedAgain, true, start + 400_000)).toBe("Working for 8s");

    const dividerEndings = [
      ["completed", "Worked for 5s"],
      ["interrupted", "Stopped after 5s"],
      ["failed", "Failed after 5s"],
    ] as const;
    for (const [endState, words] of dividerEndings) {
      expect(describeTurnDivider(buildTurn({ endState }), false, 0), endState).toBe(words);
    }

    const endingCases = [
      [{ endState: "interrupted", duration: 4_000 }, "Stopped after 4s"],
      [{ endState: "failed", duration: 4_000 }, "Failed after 4s"],
      [{ endState: null, duration: null }, "Cut short"],
    ] as const;
    for (const [ending, words] of endingCases) {
      expect(describeTurnEnding(ending), words).toBe(words);
    }
  });

  it("describes thread items with optional target and omits completed result for todo lists", () => {
    expect(describeThreadItem(ITEM)).toBe("command · ls -la · completed");
    expect(describeThreadItem({ ...ITEM, target: "" })).toBe("command · completed");

    const todoList: ThreadItem = {
      ...ITEM,
      kind: "todo_list",
      verb: "tasks",
      target: "2/4 · Fix it",
    };
    expect(describeThreadItem(todoList)).toBe("tasks · 2/4 · Fix it");
    expect(describeThreadItem({ ...todoList, result: "failed" })).toBe(
      "tasks · 2/4 · Fix it · failed",
    );
  });
});
