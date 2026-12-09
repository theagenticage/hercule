/** Tests the second line of a card and the name a screen reader reads for a card. */
import { describe, expect, it } from "vitest";
import { buildCard, buildSummary, FAILURE, QUESTION } from "./cards.testing";

const WAITING = {
  blockedBy: [{ id: "b", title: "Plan the rollout", stage: "building" as const }],
  blockedByCount: 2,
};
import {
  chooseCardSecondLine,
  describeCardForReader,
  type CardSecondLine,
  type ShownWorkCard,
} from "./card-words";

/** What a working agent said last, as a card carries it. */
const WORKING = "Tests pass; now wiring the CLI row.";

describe("chooseCardSecondLine", () => {
  const SUMMARY = buildSummary("Three designs, depots worried.");

  it("formats failed-card and question lines across blank, punctuated, and multiline text", () => {
    const failedCases = [
      [
        "with a cause",
        "the branch changed mid-run",
        "Review PR failed: the branch changed mid-run.",
      ],
      ["with no cause", "", "Review PR failed."],
      ["with a cause of only spaces", "  \n ", "Review PR failed."],
      [
        "with a cause that ends in a full stop",
        "Exited with code 1.",
        "Review PR failed: Exited with code 1.",
      ],
      ["with a cause of several lines", "first\n  second", "Review PR failed: first second."],
    ] as const;
    for (const [label, cause, expected] of failedCases) {
      expect(
        chooseCardSecondLine(buildCard("a", { failure: { ...FAILURE, cause } }), true)?.text,
        label,
      ).toBe(expected);
    }

    const questionCases = [
      ["the question", "Which refund window?", "Which refund window?"],
      ["a blank question", "", "Has a question"],
      ["a question of only whitespace", " \n ", "Has a question"],
    ] as const;
    for (const [label, text, expected] of questionCases) {
      expect(
        chooseCardSecondLine(buildCard("a", { openQuestion: { ...QUESTION, text } }), true)?.text,
        label,
      ).toBe(expected);
    }
  });

  it("picks the highest-priority second line across failure, question, held answer, blockers, working text, and summary", () => {
    const rows: ReadonlyArray<[string, Partial<ShownWorkCard>, CardSecondLine | null, boolean?]> = [
      [
        "what broke, over a question and a summary",
        { failure: FAILURE, openQuestion: QUESTION, summary: SUMMARY },
        { text: "Review PR failed: the branch changed mid-run.", tone: "failed" },
      ],
      [
        "the question, over a summary",
        { openQuestion: QUESTION, summary: SUMMARY },
        { text: "Should refunds go back to the original card?", tone: "question" },
      ],
      [
        "what broke, over a held answer",
        { failure: FAILURE, heldAnswer: "You said: “Ship it”." },
        { text: "Review PR failed: the branch changed mid-run.", tone: "failed" },
      ],
      [
        "a held answer, over a summary",
        { summary: SUMMARY, heldAnswer: "You said: “Ship it”." },
        { text: "You said: “Ship it”.", tone: "summary" },
      ],
      [
        "a held answer, for a Task with no summary yet",
        { heldAnswer: "You said: “Ship it”." },
        { text: "You said: “Ship it”.", tone: "summary" },
      ],
      [
        "what a blocked card waits on, over a summary",
        { ...WAITING, summary: SUMMARY },
        { text: "Waits on Plan the rollout and 1 more.", tone: "blocked" },
      ],
      [
        "what broke, over what a card waits on",
        { ...WAITING, failure: FAILURE },
        { text: "Review PR failed: the branch changed mid-run.", tone: "failed" },
      ],
      [
        "the question, over what a card waits on",
        { ...WAITING, openQuestion: QUESTION },
        { text: "Should refunds go back to the original card?", tone: "question" },
      ],
      [
        "the summary line",
        { summary: SUMMARY },
        { text: "Three designs, depots worried.", tone: "summary" },
      ],
      [
        "the same summary line when the summary is stale",
        { summary: { ...SUMMARY, stale: true } },
        { text: "Three designs, depots worried.", tone: "summary" },
      ],
      [
        "the summary line without the spaces around it",
        { summary: buildSummary("  Waiting on the depots \n") },
        { text: "Waiting on the depots", tone: "summary" },
      ],
      [
        "what the working agent said last, over a summary",
        { workingSessionId: "session-1", workingMessage: WORKING, summary: SUMMARY },
        { text: WORKING, tone: "working" },
      ],
      [
        "what the working agent said last, for a Task with no summary yet",
        { workingSessionId: "session-1", workingMessage: WORKING, summaryDue: true },
        { text: WORKING, tone: "working" },
      ],
      [
        "what broke, over what the working agent said last",
        { failure: FAILURE, workingSessionId: "session-1", workingMessage: WORKING },
        { text: "Review PR failed: the branch changed mid-run.", tone: "failed" },
      ],
      [
        "the question, over what the working agent said last",
        { openQuestion: QUESTION, workingSessionId: "session-1", workingMessage: WORKING },
        { text: "Should refunds go back to the original card?", tone: "question" },
      ],
      [
        "a held answer, over what the working agent said last",
        {
          heldAnswer: "You said: “Ship it”.",
          workingSessionId: "session-1",
          workingMessage: WORKING,
        },
        { text: "You said: “Ship it”.", tone: "summary" },
      ],
      [
        "what a blocked card waits on, over what the working agent said last",
        { ...WAITING, workingSessionId: "session-1", workingMessage: WORKING },
        { text: "Waits on Plan the rollout and 1 more.", tone: "blocked" },
      ],
      [
        "the summary line again once the work stopped",
        { summary: SUMMARY },
        { text: "Three designs, depots worried.", tone: "summary" },
      ],
      [
        "the summary line while a session works that has said nothing yet",
        { workingSessionId: "session-1", summary: SUMMARY },
        { text: "Three designs, depots worried.", tone: "summary" },
      ],
      [
        "writing a summary, for a Task with none yet whose summary is due",
        { summaryDue: true },
        { text: "Writing a summary", tone: "pending" },
      ],
      ["nothing, for a Task with no summary and none due", {}, null],
      [
        "nothing, for a Task whose summary is due while Text Generation cannot run",
        { summaryDue: true },
        null,
        false,
      ],
      ["nothing, for a summary with a blank line", { summary: buildSummary("  ") }, null],
    ];

    for (const [label, overrides, expected, canWriteSummaries = true] of rows) {
      expect(chooseCardSecondLine(buildCard("a", overrides), canWriteSummaries), label).toEqual(
        expected,
      );
    }
  });
});

describe("describeCardForReader", () => {
  const NOW = new Date("2026-11-04T09:00:00.000Z");
  const SUMMARY = buildSummary("Three designs, depots worried.");

  it("composes accessible card summaries across stage, failure, question, blockers, working text, and summary", () => {
    const rows: ReadonlyArray<[string, Partial<ShownWorkCard>, string, boolean?]> = [
      [
        "the title, the stage, the summary and the age",
        { stage: "in-review", summary: SUMMARY },
        "Add a refund button, In review, Three designs, depots worried., 3 days ago",
      ],
      [
        "that a summary is being written, for a Task with none whose summary is due",
        { stage: "in-review", summaryDue: true },
        "Add a refund button, In review, Summary being written, 3 days ago",
      ],
      [
        "no summary words for a Task with none and none due",
        { stage: "in-review" },
        "Add a refund button, In review, 3 days ago",
      ],
      [
        "what the working agent said last in place of the summary",
        {
          stage: "building",
          summary: SUMMARY,
          workingSessionId: "session-1",
          workingMessage: WORKING,
        },
        "Add a refund button, Building, Tests pass; now wiring the CLI row., 3 days ago",
      ],
      [
        "no summary words for a summary with a blank line",
        { stage: "in-review", summary: buildSummary("") },
        "Add a refund button, In review, 3 days ago",
      ],
      [
        "no summary words for a Task with none when Text Generation cannot run",
        { stage: "in-review", summaryDue: true },
        "Add a refund button, In review, 3 days ago",
        false,
      ],
      [
        "a held answer in place of the summary",
        { stage: "in-review", summary: SUMMARY, heldAnswer: "You said: “Ship it”." },
        "Add a refund button, In review, You said: “Ship it”., 3 days ago",
      ],
      [
        "what it waits on before the stage, and no summary beside it",
        { stage: "building", ...WAITING, summary: SUMMARY },
        "Add a refund button, Waits on Plan the rollout and 1 more, Building, 3 days ago",
      ],
      [
        "a blank question as Has a question, and no summary beside it",
        { stage: "building", openQuestion: { ...QUESTION, text: "" }, summary: SUMMARY },
        "Add a refund button, Has a question, Building, 3 days ago",
      ],
      [
        "what broke before what it asks, both before the stage, and no summary beside them",
        { stage: "building", failure: FAILURE, openQuestion: QUESTION, summary: SUMMARY },
        "Add a refund button, Review PR failed: the branch changed mid-run., Should refunds go back to the original card?, Building, 3 days ago",
      ],
    ];

    for (const [label, overrides, expected, canWriteSummaries = true] of rows) {
      const card = buildCard("a", { title: "Add a refund button", ...overrides });
      expect(describeCardForReader(card, NOW, canWriteSummaries), label).toBe(expected);
    }
  });
});
