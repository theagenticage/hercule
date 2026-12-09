/**
 * Tests the translation between Hercule's decisions and answers and the ACP
 * replies `agy` expects. The form and the options are the ones recorded from
 * agy 1.5.15; the other forms are small and made by hand.
 */
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import type { ElicitationField, ElicitationRequest } from "@hercule/acp";
import { MAX_FACT_ITEMS, MAX_FACT_LENGTH, type QuestionAnswers } from "@hercule/protocol";
import {
  buildApprovalOutcome,
  buildElicitationReply,
  buildApprovalDecisions,
  type QuestionForm,
  parseQuestionForm,
} from "./requests";

const RECORDED_OPTIONS = [
  { optionId: "allow", name: "Allow", kind: "allow_once" },
  { optionId: "deny", name: "Deny", kind: "reject_once" },
];

describe("approvals", () => {
  it("computes approval decisions and selects options by kind, falling back to cancelled", () => {
    expect(buildApprovalDecisions(RECORDED_OPTIONS)).toEqual(["allow", "deny", "cancel"]);
    expect(buildApprovalDecisions(RECORDED_OPTIONS)).not.toContain("allow_always");
    expect(
      buildApprovalDecisions([{ optionId: "always", name: "Always", kind: "allow_always" }]),
    ).toEqual(["deny", "cancel"]);

    const options = [
      { optionId: "deny", name: "Allow", kind: "allow_always" },
      { optionId: "first-allow", name: "Deny", kind: "allow_once" },
      { optionId: "second-allow", name: "Allow", kind: "allow_once" },
      { optionId: "allow", name: "No", kind: "reject_once" },
    ];
    expect(buildApprovalOutcome(options, "allow")).toEqual({
      outcome: "selected",
      optionId: "first-allow",
    });
    expect(buildApprovalOutcome(options, "deny")).toEqual({
      outcome: "selected",
      optionId: "allow",
    });
    expect(
      buildApprovalOutcome([{ optionId: "allow", name: "Allow", kind: "allow_once" }], "deny"),
    ).toEqual({ outcome: "cancelled" });
    expect(buildApprovalOutcome(RECORDED_OPTIONS, "cancel")).toEqual({ outcome: "cancelled" });
  });
});

/** Returns a form request holding `properties`. */
const buildRequest = (properties: Record<string, ElicitationField>): ElicitationRequest => ({
  requestId: "req-1",
  message: "The agent has a question.",
  requestedSchema: { properties },
  raw: {},
  replyWritten: Effect.void,
});

/** Returns a single-select field with a choice per title, with consts "1", "2", ... */
const buildSelect = (title: string, ...titles: ReadonlyArray<string>): ElicitationField => ({
  type: "string",
  title,
  oneOf: titles.map((choiceTitle, index) => ({ const: String(index + 1), title: choiceTitle })),
});

const OTHER: ElicitationField = { type: "string", title: "Other" };

/** Returns the reply for answers that must be accepted. */
const answerOk = (form: QuestionForm, answers: QuestionAnswers) => {
  const result = buildElicitationReply(form, answers);
  if (result.kind === "refused") throw new Error(`expected a reply, refused: ${result.message}`);
  return result.reply;
};

/** Reads a form that must be readable. */
const readForm = (properties: Record<string, ElicitationField>) => {
  const form = parseQuestionForm(buildRequest(properties));
  if (form === undefined) throw new Error("expected a readable form");
  return form;
};

describe("a recorded single-choice question", () => {
  const properties = {
    q1: buildSelect("Which colour should the banner be?", "Red", "Green", "Blue"),
    q1_other: {
      type: "string",
      title: "Other",
      description: "Optional free-form answer to: Which colour should the banner be?",
    },
  };

  it("parses options, answers chosen/typed/single-list values, and refuses multi-answer or missing q1_other", () => {
    const form = readForm(properties);
    expect(form.questions).toEqual([
      {
        question: "Which colour should the banner be?",
        header: "Question",
        options: [{ label: "Red" }, { label: "Green" }, { label: "Blue" }],
        multiSelect: false,
      },
    ]);
    expect(answerOk(form, { Question: "Green" })).toEqual({
      action: "accept",
      content: { q1: "2" },
    });
    expect(answerOk(form, { Question: "Purple" })).toEqual({
      action: "accept",
      content: { q1_other: "Purple" },
    });
    expect(buildElicitationReply(form, { Question: ["Red", "Blue"] }).kind).toBe("refused");
    expect(answerOk(form, { Question: ["Red"] })).toEqual({
      action: "accept",
      content: { q1: "1" },
    });

    const withoutOther = readForm({ q1: properties.q1 });
    expect(buildElicitationReply(withoutOther, { Question: "Purple" })).toEqual({
      kind: "refused",
      message: "Question takes one of its options only. Pick one of them.",
    });
  });
});

describe("several questions", () => {
  const form = readForm({
    q1: buildSelect("First?", "A", "B"),
    q2: buildSelect("Second?", "C", "D"),
    q2_other: OTHER,
  });

  it("numbers headers, maps option and text answers, omits unanswered, and refuses unknown headers", () => {
    expect(form.questions.map((question) => question.header)).toEqual(["Question 1", "Question 2"]);
    expect(answerOk(form, { "Question 1": "B", "Question 2": "something else" })).toEqual({
      action: "accept",
      content: { q1: "2", q2_other: "something else" },
    });
    expect(answerOk(form, { "Question 2": "C" })).toEqual({
      action: "accept",
      content: { q2: "1" },
    });
    expect(buildElicitationReply(form, { "Question 1": "A", "Question 9": "B" }).kind).toBe(
      "refused",
    );
  });
});

describe("option labels that are equal", () => {
  it("keeps the first of equal labels, also after truncation, and maps it to its own const", () => {
    const long = "x".repeat(MAX_FACT_LENGTH + 10);
    const form = readForm({ q1: buildSelect("Pick?", "Red", long, "Blue", "Red", `${long}b`) });
    const labels = form.questions[0].options.map((option) => option.label);
    expect(labels).toHaveLength(3);
    expect([labels[0], labels[2]]).toEqual(["Red", "Blue"]);
    const consts = labels.map((label) => {
      const reply = answerOk(form, { Question: label });
      return reply.action === "accept" ? reply.content["q1"] : undefined;
    });
    expect(consts).toEqual(["1", "2", "3"]);
  });
});

describe("a form too big for the protocol", () => {
  const choices = (count: number) =>
    Array.from({ length: count }, (_, index) => `Choice ${String(index)}`);

  it("accepts forms at the bounds and rejects too many questions, too many choices, or oversized total text", () => {
    const atMaxQuestions = Object.fromEntries(
      Array.from({ length: MAX_FACT_ITEMS }, (_, index) => [
        `q${String(index)}`,
        buildSelect("Pick?", "A"),
      ]),
    );
    expect(parseQuestionForm(buildRequest(atMaxQuestions))).toBeDefined();
    expect(
      parseQuestionForm(buildRequest({ q1: buildSelect("Pick?", ...choices(MAX_FACT_ITEMS)) })),
    ).toBeDefined();

    const tooManyQuestions = Object.fromEntries(
      Array.from({ length: MAX_FACT_ITEMS + 1 }, (_, index) => [
        `q${String(index)}`,
        buildSelect("Pick?", "A"),
      ]),
    );
    expect(parseQuestionForm(buildRequest(tooManyQuestions))).toBeUndefined();
    expect(
      parseQuestionForm(buildRequest({ q1: buildSelect("Pick?", ...choices(MAX_FACT_ITEMS + 1)) })),
    ).toBeUndefined();

    const long = "y".repeat(MAX_FACT_LENGTH);
    const tooLargeText = Object.fromEntries(
      Array.from({ length: MAX_FACT_ITEMS }, (_, index) => [
        `q${String(index)}`,
        buildSelect(
          "Pick?",
          ...Array.from({ length: MAX_FACT_ITEMS }, (_, choice) => `${String(choice)}${long}`),
        ),
      ]),
    );
    expect(parseQuestionForm(buildRequest(tooLargeText))).toBeUndefined();
  });
});

describe("a recorded form with a multi-select question", () => {
  const properties: Record<string, ElicitationField> = {
    q1: buildSelect("Which colour should the banner be?", "Red", "Green", "Blue"),
    q1_other: OTHER,
    q2: {
      type: "array",
      title: "Which features would you like to enable?",
      items: {
        anyOf: [
          { const: "1", title: "Dark mode" },
          { const: "2", title: "Search" },
          { const: "3", title: "Export" },
        ],
      },
    },
    q2_other: OTHER,
  };

  it("parses multi-select, maps labels and typed text, and refuses multiple typed texts or missing q2_other", () => {
    const form = readForm(properties);
    expect(form.questions).toEqual([
      {
        question: "Which colour should the banner be?",
        header: "Question 1",
        options: [{ label: "Red" }, { label: "Green" }, { label: "Blue" }],
        multiSelect: false,
      },
      {
        question: "Which features would you like to enable?",
        header: "Question 2",
        options: [{ label: "Dark mode" }, { label: "Search" }, { label: "Export" }],
        multiSelect: true,
      },
    ]);
    expect(
      answerOk(form, { "Question 1": "Green", "Question 2": ["Dark mode", "Export"] }),
    ).toEqual({ action: "accept", content: { q1: "2", q2: ["1", "3"] } });
    expect(answerOk(form, { "Question 2": ["Sound"] })).toEqual({
      action: "accept",
      content: { q2_other: "Sound" },
    });
    expect(answerOk(form, { "Question 2": ["Search", "Sound"] })).toEqual({
      action: "accept",
      content: { q2: ["2"], q2_other: "Sound" },
    });
    expect(buildElicitationReply(form, { "Question 2": ["A", "B"] }).kind).toBe("refused");
    expect(buildElicitationReply(form, { "Question 1": ["Red", "Blue"] }).kind).toBe("refused");

    const withoutOther = readForm({ q1: properties["q1"]!, q2: properties["q2"]! });
    expect(buildElicitationReply(withoutOther, { "Question 2": ["Sound"] }).kind).toBe("refused");
  });
});

describe("a form that cannot be read", () => {
  it("returns undefined for unsupported or malformed schemas", () => {
    const cases: Record<string, Record<string, ElicitationField>> = {
      "a multi-select listing plain strings": {
        q1: { type: "array", title: "Pick?", items: { enum: ["a", "b"] } },
      },
      "a field of another type": { q1: { type: "boolean", title: "Sure?" } },
      "a field with no choices": { q1: { type: "string", title: "Name?" } },
      "a field with no title": {
        q1: { type: "string", oneOf: [{ const: "1", title: "A" }] },
      },
      "an unknown property": { q1: buildSelect("Pick?", "A"), extra: OTHER },
      "a question beside a bad one": {
        q1: buildSelect("Pick?", "A"),
        q2: { type: "array", title: "Many?" },
      },
      "no question at all": { q1_other: OTHER },
    };
    for (const [name, properties] of Object.entries(cases)) {
      expect(parseQuestionForm(buildRequest(properties)), name).toBeUndefined();
    }
  });
});
