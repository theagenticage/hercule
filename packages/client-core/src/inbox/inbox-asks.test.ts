import type { BoundAction } from "@hercule/contract";
import { describe, expect, it } from "vitest";
import { buildSignalLine } from "./cards.testing";
import { isAnswerHeld, listPaneAsks } from "./inbox-asks";

const line = (id: string, createdAt: string, overrides = {}) =>
  buildSignalLine(id, id, { createdAt, ...overrides });

describe("inbox-asks", () => {
  it("orders open asking lines newest-first with id tie-breaking and counts hidden open signals", () => {
    const { sections } = listPaneAsks({
      openCount: 4,
      signals: [
        line("a1", "2026-11-07T09:00:00.000Z"),
        line("b2", "2026-11-07T10:00:00.000Z"),
        line("a9", "2026-11-07T10:00:00.000Z"),
        line("d1", "2026-11-07T12:00:00.000Z", { asks: false }),
        line("e1", "2026-11-07T13:00:00.000Z", { status: "resolved" }),
      ],
    });
    expect(sections.map((s) => s.id)).toEqual(["b2", "a9", "a1"]);

    const signals = [
      line("a1", "2026-11-07T09:00:00.000Z"),
      line("e1", "2026-11-07T08:00:00.000Z", { status: "resolved" }),
    ];
    expect(listPaneAsks({ signals, openCount: 4 }).hiddenOpenCount).toBe(3);
    expect(listPaneAsks({ signals, openCount: 1 }).hiddenOpenCount).toBe(0);
  });

  it("identifies held plugin answers vs core operations and no-op answers", () => {
    const answer = (operation: BoundAction["operation"]) => ({ operation });
    for (const [label, operation, held] of [
      ["a plugin action", { op: "github/pr.approve", input: {} }, true],
      ["a core operation", { op: "run.start", input: {} }, false],
      ["an answer that runs nothing", null, false],
    ] as const) {
      expect(isAnswerHeld(answer(operation as BoundAction["operation"])), label).toBe(held);
    }
  });
});
