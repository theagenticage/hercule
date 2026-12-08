/** Tests what the details pane shows and does for a Task, in the order the sheet shows it. */
import { describe, expect, it } from "vitest";
import type { QuestionAnswers, WorkCard } from "@hercule/contract";
import { buildCard, FAILURE } from "./cards.testing";
import {
  buildAskingCard,
  buildDetail,
  buildDetailSession,
  buildQuestion,
  buildQuestionRequest,
} from "./task-detail.testing";
import { buildTaskPane, type TaskActions, type TaskPaneFacts } from "./task-pane";

/** Returns the ids of every action, in the order down the sheet. */
const listIdsDownTheSheet = (actions: TaskActions): readonly string[] =>
  [
    ...actions.failure,
    ...(actions.openThread === null ? [] : [actions.openThread]),
    ...actions.foot.start,
    actions.foot.end,
  ].map((action) => action.id);

const ASKING = buildDetailSession("s1", {
  openRequests: [
    buildQuestionRequest("r1", [buildQuestion("Refunds", { options: [{ label: "Yes" }] })]),
  ],
});
const NO_CHIPS = buildDetailSession("s1", {
  openRequests: [buildQuestionRequest("r1", [buildQuestion("Why")])],
});
const SEVERAL = buildDetailSession("s1", {
  openRequests: [buildQuestionRequest("r1", [buildQuestion("A"), buildQuestion("B")])],
});
const ANSWERED: QuestionAnswers = { Refunds: "Yes" };
const FAILED_ASKING = { ...buildAskingCard("s1", "r1"), failure: FAILURE };

/** Builds the pane of the Task "task-1" (the id the test cards use), with `facts` over a quiet default. */
const build = (facts: Partial<TaskPaneFacts> & Pick<TaskPaneFacts, "detail">) =>
  buildTaskPane({
    taskId: "task-1",
    boardCards: [],
    isGone: false,
    heldAnswers: [],
    unsentAnswers: [],
    ...facts,
  });

const FOOT = ["done", "start-thread", "merge", "drop"];

describe("the details pane of a Task", () => {
  it("computes actions, return action, question, and held-answer state across task states", () => {
    const table: readonly {
      readonly name: string;
      readonly facts: Pick<TaskPaneFacts, "detail"> & Partial<TaskPaneFacts>;
      readonly down: readonly string[];
      readonly returnKind: string | null;
      readonly question: string | null;
      readonly said: boolean;
    }[] = [
      {
        name: "a quiet Task has only the foot, and Return does nothing",
        facts: { detail: buildDetail(buildCard("task-1")) },
        down: FOOT,
        returnKind: null,
        question: null,
        said: false,
      },
      {
        name: "a failed Task leads with Try again, and Return tries again",
        facts: { detail: buildDetail(buildCard("task-1", { failure: FAILURE })) },
        down: ["try-again", "open-run", ...FOOT],
        returnKind: "try-again",
        question: null,
        said: false,
      },
      {
        name: "a question sits under a failure, and Return still tries again",
        facts: { detail: buildDetail(FAILED_ASKING, ASKING) },
        down: ["try-again", "open-run", "open-thread", ...FOOT],
        returnKind: "try-again",
        question: "r1",
        said: false,
      },
      {
        name: "a question the pane answers has Open thread, and Return sends the suggested answer",
        facts: { detail: buildDetail(buildAskingCard("s1", "r1"), ASKING) },
        down: ["open-thread", ...FOOT],
        returnKind: "send-suggested-answer",
        question: "r1",
        said: false,
      },
      {
        name: "a question with no chips gives Return nothing to send",
        facts: { detail: buildDetail(buildAskingCard("s1", "r1"), NO_CHIPS) },
        down: ["open-thread", ...FOOT],
        returnKind: null,
        question: "r1",
        said: false,
      },
      {
        name: "a question the pane only shows has Open thread and gives Return nothing",
        facts: { detail: buildDetail(buildAskingCard("s1", "r1"), SEVERAL) },
        down: ["open-thread", ...FOOT],
        returnKind: null,
        question: "r1",
        said: false,
      },
      {
        name: "a question that closed offers no Open thread",
        facts: { detail: buildDetail(buildAskingCard("s1", "r1"), buildDetailSession("s1")) },
        down: FOOT,
        returnKind: null,
        question: null,
        said: false,
      },
      {
        name: "an answer held for the question gives way to its words, and Return sends nothing again",
        facts: {
          detail: buildDetail(buildAskingCard("s1", "r1"), ASKING),
          heldAnswers: [{ sessionId: "s1", requestId: "r1", answers: ANSWERED }],
        },
        down: ["open-thread", ...FOOT],
        returnKind: null,
        question: "r1",
        said: true,
      },
      {
        name: "an answer held for another question changes nothing",
        facts: {
          detail: buildDetail(buildAskingCard("s1", "r1"), ASKING),
          heldAnswers: [{ sessionId: "s1", requestId: "r2", answers: ANSWERED }],
        },
        down: ["open-thread", ...FOOT],
        returnKind: "send-suggested-answer",
        question: "r1",
        said: false,
      },
      {
        name: "a Task that no longer exists offers nothing to do",
        facts: { detail: buildDetail(FAILED_ASKING, ASKING), isGone: true },
        down: [],
        returnKind: null,
        question: "r1",
        said: false,
      },
    ];

    for (const { name, facts, down, returnKind, question, said } of table) {
      const pane = build(facts);
      expect(pane.actions === null ? [] : listIdsDownTheSheet(pane.actions), name).toEqual(down);
      expect(pane.actions?.returnAction?.kind ?? null, name).toBe(returnKind);
      expect(pane.question?.requestId ?? null, name).toBe(question);
      expect(pane.said !== null, name).toBe(said);
    }
  });

  it("populates foot labels/key hints, failure fill styles, suggested chip action, and unsent answers", () => {
    const foot = build({ detail: buildDetail(buildCard("task-1")) }).actions?.foot;
    expect([...(foot?.start ?? []), foot?.end].map((a) => [a?.label, a?.keyHint])).toEqual([
      ["Done", "D"],
      ["Start a thread", "T"],
      ["Merge", "M"],
      ["Drop", "⌫"],
    ]);

    const actions = build({ detail: buildDetail(FAILED_ASKING, ASKING) }).actions;
    expect(actions?.failure.map((a) => [a.label, a.filled])).toEqual([
      ["Try again", true],
      ["Open the run", false],
    ]);

    expect(
      build({ detail: buildDetail(buildAskingCard("s1", "r1"), ASKING) }).actions?.returnAction,
    ).toMatchObject({
      kind: "send-suggested-answer",
      question: { requestId: "r1" },
      answer: { kind: "chip", label: "Yes" },
    });

    const withUnsent = build({
      detail: buildDetail(buildCard("task-1")),
      unsentAnswers: [
        {
          intentId: "i1",
          sessionId: "s1",
          answers: ANSWERED,
          failure: { reason: "interrupted", message: "The app quit." },
        },
      ],
    });
    expect(withUnsent.unsent.map((each) => [each.intentId, each.said])).toEqual([
      ["i1", "Your answer: “Yes”"],
    ]);
  });

  it("selects the newer board card while combining board failure with detail questions", () => {
    const onBoard = buildCard("task-1", { title: "On the board" });
    const inDetail = buildCard("task-1", { title: "In the details" });

    expect(build({ boardCards: [onBoard], detail: buildDetail(inDetail) }).card).toBe(onBoard);
    expect(build({ boardCards: [buildCard("other")], detail: buildDetail(inDetail) }).card).toBe(
      inDetail,
    );

    const unloaded = build({ detail: undefined });
    expect(unloaded.card).toBeUndefined();
    expect(unloaded.actions).toBeNull();

    const board: WorkCard = { ...buildCard("task-1"), failure: FAILURE };
    const merged = build({
      boardCards: [board],
      detail: buildDetail(buildAskingCard("s1", "r1"), ASKING),
    });
    expect(merged.actions?.failure.map((a) => a.id)).toEqual(["try-again", "open-run"]);
    expect(merged.question?.requestId).toBe("r1");
  });
});
