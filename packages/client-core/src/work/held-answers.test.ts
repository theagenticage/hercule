/** Tests the words and the card changes for an answer given from the details pane. */
import { describe, expect, it } from "vitest";
import { buildCard, buildSummary, QUESTION } from "./cards.testing";
import { chooseCardSecondLine } from "./card-words";
import {
  describeAnswerGiven,
  describeHeldAnswer,
  describeUnsentAnswer,
  showHeldAnswers,
  type FailureReason,
  type UnsentAnswerSource,
} from "./held-answers";

describe("held-answers", () => {
  it("formats answer wording with whitespace folding, multi-choice joining, and ellipsis truncation", () => {
    for (const [label, answers, quoted] of [
      ["one answer", { Refunds: "Store credit" }, "“Store credit”"],
      [
        "several choices, in order",
        { Refunds: ["Store credit", "Voucher"] },
        "“Store credit, Voucher”",
      ],
      ["white space folded", { Refunds: "  Store\n  credit " }, "“Store credit”"],
      ["a long answer cut with an ellipsis", { Why: "x".repeat(80) }, `“${"x".repeat(60)}…”`],
    ] as const) {
      expect(describeAnswerGiven(answers), label).toBe(`Answered ${quoted}`);
      expect(describeHeldAnswer(answers), label).toBe(`You said: ${quoted}.`);
    }
  });

  it("overlays held answers onto matching thread/request cards while preserving unmatched references", () => {
    const answers = { Refunds: "Store credit" };
    const asking = buildCard("t1", { openQuestion: QUESTION });
    const other = buildCard("t2");

    const shown = showHeldAnswers(
      [asking, other],
      [{ sessionId: "session-1", requestId: "request-1", answers }],
    );
    expect(shown[0]).not.toHaveProperty("openQuestion");
    expect(shown[0]?.title).toBe(asking.title);
    expect(shown[1]).toBe(other);

    const [withSummary] = showHeldAnswers(
      [{ ...asking, summary: buildSummary("Three designs.") }],
      [{ sessionId: "session-1", requestId: "request-1", answers }],
    );
    expect(withSummary && chooseCardSecondLine(withSummary, true)).toEqual({
      text: "You said: “Store credit”.",
      tone: "summary",
    });

    const single = [asking];
    expect(
      showHeldAnswers(single, [{ sessionId: "session-1", requestId: "request-2", answers }]),
    ).toBe(single);
    expect(
      showHeldAnswers(single, [{ sessionId: "session-2", requestId: "request-1", answers }]),
    ).toBe(single);

    const both = [asking, other];
    expect(showHeldAnswers(both, [])).toBe(both);
  });

  it("describes unsent answers and recovery actions across all failure reasons", () => {
    const source = (
      reason: FailureReason,
      message = "The runner is away.",
    ): UnsentAnswerSource => ({
      intentId: "i1",
      sessionId: "session-1",
      answers: { Refunds: "Store credit" },
      failure: { reason, message },
    });

    expect(describeUnsentAnswer(source("send-failed"))).toEqual({
      intentId: "i1",
      sessionId: "session-1",
      said: "Your answer: “Store credit”",
      notice: "It was not sent: The runner is away.",
      actions: [
        { id: "send-again", label: "Send again" },
        { id: "discard", label: "Discard" },
      ],
    });

    const cases: ReadonlyArray<readonly [FailureReason, string, readonly string[]]> = [
      ["interrupted", "The app closed before it was sent.", ["send-again", "discard"]],
      [
        "interrupted-while-sending",
        "The app closed while it was being sent, so it may have been sent.",
        ["send-again", "discard"],
      ],
      [
        "no-longer-open",
        "This question is no longer open, and your answer may have reached it.",
        ["open-thread", "discard"],
      ],
      [
        "closed-before-sent",
        "This question closed before your answer was sent.",
        ["open-thread", "discard"],
      ],
    ];
    for (const [reason, notice, actionIds] of cases) {
      const unsent = describeUnsentAnswer(source(reason, "ignored"));
      expect(unsent.notice, reason).toBe(notice);
      expect(unsent.said, reason).toBe("Your answer: “Store credit”");
      expect(
        unsent.actions.map((action) => action.id),
        reason,
      ).toEqual(actionIds);
    }
  });
});
