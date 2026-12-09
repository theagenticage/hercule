/** Tests which question the pane shows, whether it answers it, and the answers it builds. */
import { describe, expect, it } from "vitest";
import { MAX_MESSAGE_LENGTH } from "@hercule/contract";
import { buildCard, FAILURE } from "./cards.testing";
import {
  buildApprovalRequest,
  buildAskingCard,
  buildDetail,
  buildDetailSession,
  buildQuestion,
  buildQuestionRequest,
} from "./task-detail.testing";
import {
  buildPaneAnswers,
  decideQuestionAnswers,
  type AnswerableTaskQuestion,
} from "./question-answers";

const REFUNDS = buildQuestion("Refunds", {
  options: [
    { label: "Original card", description: "Fastest for the customer." },
    { label: "Store credit" },
  ],
});

/** Returns the pane's view of a Thread "s1" holding `request` as its open Request. */
const detailWith = (request: ReturnType<typeof buildQuestionRequest>) =>
  buildDetail(
    buildAskingCard("s1", request.requestId),
    buildDetailSession("s1", { title: "Refund flow", openRequests: [request] }),
  );

const answerable = (question: ReturnType<typeof decideQuestionAnswers>): AnswerableTaskQuestion => {
  if (question?.kind !== "answerable") throw new Error("expected an answerable question");
  return question;
};

describe("question-answers", () => {
  it("builds answerable pane questions with chips, free text, askers, and blank-text fallback", () => {
    expect(decideQuestionAnswers(detailWith(buildQuestionRequest("r1", [REFUNDS])))).toEqual({
      kind: "answerable",
      sessionId: "s1",
      requestId: "r1",
      asker: null,
      question: "Should refunds go back to the original card?",
      header: "Refunds",
      chips: [
        { label: "Original card", description: "Fastest for the customer.", suggested: true },
        { label: "Store credit", suggested: false },
      ],
      placeholder: "Or say something else…",
    });

    const freeText = answerable(
      decideQuestionAnswers(detailWith(buildQuestionRequest("r1", [buildQuestion("Why")]))),
    );
    expect(freeText.chips).toEqual([]);
    expect(freeText.placeholder).toBe("Type your answer");

    expect(
      decideQuestionAnswers(
        detailWith(buildQuestionRequest("r1", [REFUNDS], { subagentName: "Policy reader" })),
      )?.asker,
    ).toBe("Policy reader");

    const roleDetail = buildDetail(
      buildAskingCard("s1", "r1"),
      buildDetailSession("s1", {
        role: " review ",
        openRequests: [buildQuestionRequest("r1", [REFUNDS])],
      }),
    );
    expect(decideQuestionAnswers(roleDetail)?.asker).toBe("review");

    expect(
      decideQuestionAnswers(
        detailWith(buildQuestionRequest("r1", [buildQuestion("Why", { question: "  " })])),
      )?.question,
    ).toBe("Has a question");
  });

  it("defers complex questions to the thread and returns null for missing, closed, mismatched, or approval requests", () => {
    for (const [label, request] of [
      [
        "several questions",
        buildQuestionRequest("r1", [
          REFUNDS,
          buildQuestion("Shipping", { question: "Which carrier?" }),
        ]),
      ],
      ["a multiSelect question", buildQuestionRequest("r1", [{ ...REFUNDS, multiSelect: true }])],
      ["a secret question", buildQuestionRequest("r1", [{ ...REFUNDS, secret: true }])],
    ] as const) {
      expect(decideQuestionAnswers(detailWith(request)), label).toEqual({
        kind: "open-thread",
        sessionId: "s1",
        requestId: "r1",
        asker: null,
        question: "Should refunds go back to the original card?",
      });
    }

    expect(
      decideQuestionAnswers(
        detailWith(
          buildQuestionRequest("r1", [
            buildQuestion("A", { question: "First?" }),
            buildQuestion("B", { question: "Second?" }),
          ]),
        ),
      )?.question,
    ).toBe("First?");

    expect(
      decideQuestionAnswers(
        buildDetail(buildCard("task-1", { failure: FAILURE }), buildDetailSession("s1")),
      ),
    ).toBeNull();
    expect(
      decideQuestionAnswers(buildDetail(buildAskingCard("s1", "r1"), buildDetailSession("s1"))),
    ).toBeNull();
    expect(
      decideQuestionAnswers(buildDetail(buildAskingCard("s9", "r1"), buildDetailSession("s1"))),
    ).toBeNull();
    expect(
      decideQuestionAnswers(
        buildDetail(
          buildAskingCard("s1", "r2"),
          buildDetailSession("s1", { openRequests: [buildQuestionRequest("r1", [REFUNDS])] }),
        ),
      ),
    ).toBeNull();
    expect(
      decideQuestionAnswers(
        buildDetail(
          buildAskingCard("s1", "r1"),
          buildDetailSession("s1", { openRequests: [buildApprovalRequest("r1")] }),
        ),
      ),
    ).toBeNull();
  });

  it("builds chip and trimmed text answers and refuses blank or over-length text", () => {
    const question = answerable(
      decideQuestionAnswers(detailWith(buildQuestionRequest("r1", [REFUNDS]))),
    );

    expect(buildPaneAnswers(question, { kind: "chip", label: "Store credit" })).toEqual({
      kind: "send",
      answers: { Refunds: "Store credit" },
    });
    expect(buildPaneAnswers(question, { kind: "text", text: "  Ask Dana first \n" })).toEqual({
      kind: "send",
      answers: { Refunds: "Ask Dana first" },
    });
    expect(buildPaneAnswers(question, { kind: "text", text: "  \n" })).toEqual({
      kind: "refuse",
      notice: null,
    });
    expect(
      buildPaneAnswers(question, { kind: "text", text: "x".repeat(MAX_MESSAGE_LENGTH + 1) }),
    ).toEqual({
      kind: "refuse",
      notice: `This answer is longer than ${MAX_MESSAGE_LENGTH.toLocaleString("en-US")} characters.`,
    });
  });
});
