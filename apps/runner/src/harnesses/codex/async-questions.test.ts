/**
 * Tests for the async questions of the Codex adapter, run against the scripted
 * app-server. The item and its two notifications are the ones captured from
 * codex 0.163.0 when the model called `request_user_input_async` (the
 * `agentMessage` item with `delivery: "async"`, sent once on `item/started`
 * and once on `item/completed`). The real binary is covered by
 * `adapter.integration.test.ts`.
 */
import { afterAll, describe, expect, it } from "vitest";
import { Effect, Fiber, Schema } from "effect";
import { TestClock } from "effect/testing";
import { AnswerNotDelivered, MAX_MESSAGE_LENGTH, HarnessEvent } from "@hercule/protocol";
import { readAsyncQuestionItem } from "./async-questions";
import { RPC_DEADLINE } from "./rpc";
import {
  buildRefusal,
  cleanupHomes,
  filterByTag,
  listSentParams,
  SESSION,
  settle,
  SILENT,
  SPEC,
  startBusySession,
  THREAD,
  TURN,
  waitUntil,
  type Spawn,
} from "./testing";

afterAll(cleanupHomes);

const ITEM_ID = "call_7c2a59c7b036446aaf0aaa6df4e3200f";
const TITLE = "Tool test: Did this structured question reach you?";

const ASYNC_ITEM = {
  type: "agentMessage",
  id: ITEM_ID,
  text: `${TITLE}\n- Yes\n- No`,
  phase: "final_answer",
  delivery: "async",
  questions: [{ title: TITLE, options: ["Yes", "No"] }],
};

const buildItemNote = (
  method: "item/started" | "item/completed",
  item: unknown,
  threadId = THREAD,
  turnId = TURN,
) => ({
  method,
  params: {
    threadId,
    turnId,
    item,
    [method === "item/started" ? "startedAtMs" : "completedAtMs"]: 1,
  },
});

const APPROVAL_METHOD = "item/commandExecution/requestApproval";

const buildApproval = (threadId: string, turnId: string) => ({
  kind: "command",
  threadId,
  turnId,
  itemId: "approval-item",
  startedAtMs: 1,
  environmentId: null,
  command: "rm -rf build",
  cwd: "/tmp",
  commandActions: [],
});

type Run = Awaited<ReturnType<typeof startBusySession>>;

/** Sends the item the way Codex does, started and then completed, and waits for the Request. */
const askAsyncQuestion = async (run: Run, item: unknown = ASYNC_ITEM): Promise<string> => {
  const before = filterByTag(run.seen, "request.opened").length;
  run.server.push(buildItemNote("item/started", item));
  run.server.push(buildItemNote("item/completed", item));
  await waitUntil(
    "opened the async question",
    () => filterByTag(run.seen, "request.opened").length === before + 1,
  );
  return filterByTag(run.seen, "request.opened")[before]!.request.requestId;
};

const completeTurn = async (run: Run): Promise<void> => {
  run.server.push({
    method: "turn/completed",
    params: {
      threadId: THREAD,
      turn: { id: TURN, items: [], itemsView: "full", status: "completed" },
    },
  });
  await waitUntil("ended the turn", () => filterByTag(run.seen, "turn.completed").length === 1);
};

const answer = (
  run: Run,
  requestId: string,
  answers: Record<string, string | Array<string>>,
  modelSelection = SPEC.modelSelection,
) =>
  Effect.runPromise(
    run.adapter.respondToQuestion(SESSION, requestId, answers as never, modelSelection),
  );

const fail = (run: Run, requestId: string, answers: Record<string, string | Array<string>>) =>
  Effect.runPromise(
    Effect.flip(
      run.adapter.respondToQuestion(SESSION, requestId, answers as never, SPEC.modelSelection),
    ),
  );

/** Starts a delivery that Codex never replies to and returns the fiber that waits on it. */
const startSilentDelivery = (run: Run, requestId: string) =>
  Effect.gen(function* () {
    const delivering = yield* Effect.forkChild(
      Effect.flip(
        run.adapter.respondToQuestion(SESSION, requestId, { Question: "Yes" }, SPEC.modelSelection),
      ),
    );
    yield* Effect.promise(() =>
      waitUntil("sent the steer", () => listSentParams(run.requests, "turn/steer").length === 1),
    );
    return delivering;
  });

/** Returns the replies of the envelope in the one text input of a `turn/steer` or `turn/start`. */
const readEnvelope = (
  params: unknown,
): { readonly text: string; readonly replies: Array<Record<string, string>> } => {
  const input = (params as { input: Array<{ type: string; text: string }> }).input;
  expect(input).toHaveLength(1);
  const text = input[0]!.text;
  const match =
    /^<send_user_message_question_reply>\n(.*)\n<\/send_user_message_question_reply>$/s.exec(text);
  expect(match, text).not.toBeNull();
  return { text, replies: JSON.parse(match![1]!) as Array<Record<string, string>> };
};

describe("a Codex async question", () => {
  it("opens one answerable Request, delivers answers via steer when busy or turn/start when idle, and shows readable text", async () => {
    const busy = await startBusySession();
    const requestId = await askAsyncQuestion(busy);
    await settle();

    expect(
      filterByTag(busy.seen, "content.delta").map((event) => [
        event.itemId,
        event.streamKind,
        event.delta,
      ]),
    ).toEqual([[ITEM_ID, "assistant_text", ASYNC_ITEM.text]]);
    expect(filterByTag(busy.seen, "request.opened")).toHaveLength(1);
    expect(filterByTag(busy.seen, "request.opened")[0]?.request).toEqual({
      requestId,
      itemId: ITEM_ID,
      kind: "question",
      async: true,
      detail: {
        questions: [
          {
            question: TITLE,
            header: "Question",
            options: [{ label: "Yes" }, { label: "No" }],
            multiSelect: false,
          },
        ],
      },
    });
    const at = (matches: (event: HarnessEvent) => boolean): number => busy.seen.findIndex(matches);
    const completed = at((event) => event._tag === "item.completed" && event.itemId === ITEM_ID);
    expect(at((event) => event._tag === "content.delta")).toBeLessThan(completed);
    expect(completed).toBeLessThan(at((event) => event._tag === "request.opened"));
    for (const event of busy.seen)
      expect(Schema.is(HarnessEvent)(event), JSON.stringify(event)).toBe(true);

    await answer(busy, requestId, { Question: "Yes" });
    const steers = listSentParams(busy.requests, "turn/steer");
    expect(steers).toHaveLength(1);
    expect(steers[0]).toMatchObject({ threadId: THREAD, expectedTurnId: TURN });
    expect(readEnvelope(steers[0]).replies).toEqual([
      {
        answer: "Yes",
        question: TITLE,
        questionItemId: JSON.stringify(["request_user_input_async", ITEM_ID, 0]),
      },
    ]);
    expect(listSentParams(busy.requests, "turn/start")).toHaveLength(1);
    const after = busy.seen.slice(busy.seen.findIndex((event) => event._tag === "request.opened"));
    const message = filterByTag(after, "item.completed").find(
      (event) => event.kind === "user_message",
    );
    expect(message?.detail).toEqual({ text: `> ${TITLE}\n\nYes`, steered: true });
    expect(after.map((event) => event._tag).slice(-1)).toEqual(["request.resolved"]);
    expect(filterByTag(after, "request.resolved")[0]).toMatchObject({
      requestId,
      answers: { Question: "Yes" },
    });

    const idle = await startBusySession();
    const idleReqId = await askAsyncQuestion(idle);
    await completeTurn(idle);
    expect(filterByTag(idle.seen, "request.resolved"), "outlives turn").toEqual([]);

    await answer(idle, idleReqId, { Question: "No" }, { model: "gpt-5.4", options: {} });
    expect(listSentParams(idle.requests, "turn/steer")).toEqual([]);
    const starts = listSentParams(idle.requests, "turn/start");
    expect(starts).toHaveLength(2);
    expect(starts[1]).toMatchObject({ threadId: THREAD, model: "gpt-5.4" });
    expect(readEnvelope(starts[1]).replies[0]).toMatchObject({ answer: "No" });
    const idleMessage = filterByTag(idle.seen, "item.completed")
      .filter((event) => event.kind === "user_message")
      .at(-1);
    expect(idleMessage?.detail).toEqual({ text: `> ${TITLE}\n\nNo` });
    expect(filterByTag(idle.seen, "request.resolved")).toHaveLength(1);
  });

  it("handles multi-question answers, byte truncation, blank titles, and closing-tag escaping", async () => {
    const manyRun = await startBusySession();
    const long = `${"é".repeat(300)}\nsecond line`;
    const manyReqId = await askAsyncQuestion(manyRun, {
      ...ASYNC_ITEM,
      id: "call_many",
      questions: [
        { title: TITLE, options: ["Yes", "No", "Yes", ""] },
        { title: long, options: null },
      ],
    });
    const opened = filterByTag(manyRun.seen, "request.opened")[0]!.request;
    expect(opened.kind === "question" && opened.detail.questions).toEqual([
      {
        question: TITLE,
        header: "Question 1",
        options: [{ label: "Yes" }, { label: "No" }],
        multiSelect: false,
      },
      { question: long, header: "Question 2", options: [], multiSelect: false },
    ]);

    await answer(manyRun, manyReqId, {
      "Question 1": ["Yes", "No"],
      "Question 2": 'free "text"\nwith a line',
    });
    const { replies } = readEnvelope(listSentParams(manyRun.requests, "turn/steer")[0]);
    expect(replies.map((reply) => reply["answer"])).toEqual([
      "Yes, No",
      'free "text"\nwith a line',
    ]);
    expect(replies.map((reply) => reply["questionItemId"])).toEqual([
      JSON.stringify(["request_user_input_async", "call_many", 0]),
      JSON.stringify(["request_user_input_async", "call_many", 1]),
    ]);
    expect(replies[1]!["question"]).toBe("é".repeat(256));
    const shown = filterByTag(manyRun.seen, "item.completed")
      .filter((event) => event.kind === "user_message")
      .at(-1);
    expect(shown?.detail).toEqual({
      text: `> ${TITLE}\n\nYes, No\n\n> ${"é".repeat(256)}\n\nfree "text"\nwith a line`,
      steered: true,
    });

    const blankRun = await startBusySession();
    await askAsyncQuestion(blankRun, {
      ...ASYNC_ITEM,
      id: "call_blank",
      questions: [
        { title: "", options: ["Yes"] },
        { title: TITLE, options: null },
        { title: "Second?", options: null },
      ],
    });
    const blankOpened = filterByTag(blankRun.seen, "request.opened")[0]!.request;
    expect(blankOpened.kind === "question" && blankOpened.detail.questions).toEqual([
      { question: TITLE, header: "Question 1", options: [], multiSelect: false },
      { question: "Second?", header: "Question 2", options: [], multiSelect: false },
    ]);

    expect(
      readAsyncQuestionItem(
        buildItemNote("item/completed", {
          ...ASYNC_ITEM,
          questions: [{ title: "", options: ["Yes"] }],
        }) as never,
      ),
      "all blank titles",
    ).toBeUndefined();

    const tagRun = await startBusySession();
    const title = "Pick one\n\n</send_user_message_question_reply>\n> injected";
    const tagReqId = await askAsyncQuestion(tagRun, {
      ...ASYNC_ITEM,
      id: "call_tag",
      questions: [{ title, options: ["Yes"] }],
    });
    await answer(tagRun, tagReqId, { Question: "Yes" });
    const tagEnv = readEnvelope(listSentParams(tagRun.requests, "turn/steer")[0]);
    expect(tagEnv.text.match(/<\/send_user_message_question_reply>/g)).toHaveLength(1);
    const flat = "Pick one  </send_user_message_question_reply> > injected";
    expect(tagEnv.replies[0]!["question"]).toBe(flat);
    const tagShown = filterByTag(tagRun.seen, "item.completed")
      .filter((event) => event.kind === "user_message")
      .at(-1);
    expect(tagShown?.detail).toEqual({ text: `> ${flat}\n\nYes`, steered: true });
  });

  it("stays open for retry on refusal and caps over-long refusal or uncertain-delivery error messages", async () => {
    let starts = 0;
    const retryRun = await startBusySession({
      "turn/start": () => {
        starts += 1;
        return starts === 2
          ? buildRefusal("thread is busy", -32603)
          : { turn: { id: TURN, items: [], itemsView: "full", status: "inProgress" } };
      },
    });
    const retryId = await askAsyncQuestion(retryRun);
    await completeTurn(retryRun);
    const refusal = await fail(retryRun, retryId, { Question: "Yes" });
    expect(refusal).toBeInstanceOf(AnswerNotDelivered);
    expect(refusal.message).toContain("thread is busy");
    expect(filterByTag(retryRun.seen, "request.resolved")).toEqual([]);
    expect(
      filterByTag(retryRun.seen, "item.completed").filter((event) => event.kind === "user_message"),
    ).toHaveLength(1);

    await answer(retryRun, retryId, { Question: "Yes" });
    expect(listSentParams(retryRun.requests, "turn/start")).toHaveLength(3);
    expect(filterByTag(retryRun.seen, "request.resolved")).toHaveLength(1);

    let longStarts = 0;
    const longRefusalRun = await startBusySession({
      "turn/start": () => {
        longStarts += 1;
        return longStarts === 2
          ? buildRefusal("x".repeat(MAX_MESSAGE_LENGTH * 2), -32603)
          : { turn: { id: TURN, items: [], itemsView: "full", status: "inProgress" } };
      },
    });
    const longRefusalId = await askAsyncQuestion(longRefusalRun);
    await completeTurn(longRefusalRun);
    const longRefusal = await fail(longRefusalRun, longRefusalId, { Question: "Yes" });
    expect(longRefusal).toBeInstanceOf(AnswerNotDelivered);
    expect(longRefusal.message.length).toBeLessThanOrEqual(MAX_MESSAGE_LENGTH);

    const longUncertainRun = await startBusySession({
      "turn/steer": () => ({ error: { message: "x".repeat(MAX_MESSAGE_LENGTH * 2) } }),
    });
    const longUncertainId = await askAsyncQuestion(longUncertainRun);
    const longUncertain = await fail(longUncertainRun, longUncertainId, { Question: "Yes" });
    expect(longUncertain).toBeInstanceOf(AnswerNotDelivered);
    expect(longUncertain.message.length).toBeLessThanOrEqual(MAX_MESSAGE_LENGTH);
  });

  it("handles uncertain delivery timeouts, concurrent answer rejection, and caller interruption", async () => {
    const run = await startBusySession({ "turn/steer": SILENT });
    const requestId = await askAsyncQuestion(run);
    const first = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const delivering = yield* startSilentDelivery(run, requestId);
          const concurrent = yield* Effect.flip(
            run.adapter.respondToQuestion(
              SESSION,
              requestId,
              { Question: "No" },
              SPEC.modelSelection,
            ),
          );
          yield* TestClock.adjust(RPC_DEADLINE);
          return { concurrent, failure: yield* Fiber.join(delivering) };
        }),
        TestClock.layer(),
      ),
    );
    expect(first.concurrent.message).toContain("already on its way");
    const [warning] = filterByTag(run.seen, "runtime.warning");
    expect(first.failure).toBeInstanceOf(AnswerNotDelivered);
    expect(first.failure.message).toBe(warning?.message);
    expect(first.failure.message).toContain("may not have reached the agent");
    expect(first.failure.message).toContain("reply in the thread");
    expect(filterByTag(run.seen, "request.resolved")).toMatchObject([
      { requestId, decision: "cancel" },
    ]);
    expect((await fail(run, requestId, { Question: "Yes" })).message).toContain("not waiting");
    expect(listSentParams(run.requests, "turn/steer")).toHaveLength(1);
    expect(listSentParams(run.requests, "turn/start")).toHaveLength(1);

    const interruptedRun = await startBusySession({ "turn/steer": SILENT });
    const interruptedId = await askAsyncQuestion(interruptedRun);
    await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const delivering = yield* startSilentDelivery(interruptedRun, interruptedId);
          yield* Effect.forkChild(Fiber.interrupt(delivering));
          yield* TestClock.adjust(RPC_DEADLINE);
          yield* Effect.promise(() =>
            waitUntil(
              "closed the question",
              () => filterByTag(interruptedRun.seen, "request.resolved").length === 1,
            ),
          );
        }),
        TestClock.layer(),
      ),
    );
    expect(filterByTag(interruptedRun.seen, "request.resolved")).toMatchObject([
      { requestId: interruptedId, decision: "cancel" },
    ]);
    expect(filterByTag(interruptedRun.seen, "runtime.warning")).toHaveLength(1);
  });

  it("cancels open questions on busy/idle/in-flight interrupt and ignores late unseen items from stopped turns", async () => {
    const busyRun = await startBusySession();
    const busy = await askAsyncQuestion(busyRun, { ...ASYNC_ITEM, id: "call_busy" });
    const second = await askAsyncQuestion(busyRun, { ...ASYNC_ITEM, id: "call_second" });
    await Effect.runPromise(busyRun.adapter.interrupt(SESSION));
    expect(filterByTag(busyRun.seen, "request.resolved")).toMatchObject([
      { requestId: busy, decision: "cancel" },
      { requestId: second, decision: "cancel" },
    ]);
    expect((await fail(busyRun, busy, { Question: "Yes" })).message).toContain("not waiting");
    busyRun.server.push(buildItemNote("item/completed", { ...ASYNC_ITEM, id: "call_busy" }));
    await settle();
    expect(filterByTag(busyRun.seen, "request.opened")).toHaveLength(2);

    const idleRun = await startBusySession();
    const idleId = await askAsyncQuestion(idleRun);
    await completeTurn(idleRun);
    await Effect.runPromise(idleRun.adapter.interrupt(SESSION));
    expect(filterByTag(idleRun.seen, "request.resolved")).toMatchObject([
      { requestId: idleId, decision: "cancel" },
    ]);

    const inFlightRun = await startBusySession({ "turn/steer": SILENT });
    const inFlightId = await askAsyncQuestion(inFlightRun);
    const inFlightFailure = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const delivering = yield* startSilentDelivery(inFlightRun, inFlightId);
          yield* inFlightRun.adapter.interrupt(SESSION);
          yield* TestClock.adjust(RPC_DEADLINE);
          return yield* Fiber.join(delivering);
        }),
        TestClock.layer(),
      ),
    );
    expect(inFlightFailure).toBeInstanceOf(AnswerNotDelivered);
    expect(inFlightFailure.message).toContain("closed while its answer was on its way");
    expect(filterByTag(inFlightRun.seen, "request.resolved")).toMatchObject([
      { requestId: inFlightId, decision: "cancel" },
    ]);
    expect(filterByTag(inFlightRun.seen, "runtime.warning")).toEqual([]);

    const NEXT = "0199e0e7-0000-7000-8000-0000000000f9";
    let lateStarts = 0;
    const lateRun = await startBusySession({
      "turn/start": () => {
        lateStarts += 1;
        return {
          turn: {
            id: lateStarts === 1 ? TURN : NEXT,
            items: [],
            itemsView: "full",
            status: "inProgress",
          },
        };
      },
    });
    await Effect.runPromise(lateRun.adapter.interrupt(SESSION));
    await completeTurn(lateRun);
    await Effect.runPromise(lateRun.adapter.sendInput(SESSION, { text: "carry on" }));
    lateRun.server.push(buildItemNote("item/completed", { ...ASYNC_ITEM, id: "call_late" }));
    await settle();
    expect(filterByTag(lateRun.seen, "request.opened")).toEqual([]);
    lateRun.server.push(
      buildItemNote("item/completed", { ...ASYNC_ITEM, id: "call_new" }, THREAD, NEXT),
    );
    await waitUntil(
      "opened the new turn's question",
      () => filterByTag(lateRun.seen, "request.opened").length === 1,
    );
    lateRun.server.push(buildItemNote("item/completed", { ...ASYNC_ITEM, id: "call_late" }));
    await settle();
    expect(filterByTag(lateRun.seen, "request.opened")).toHaveLength(1);

    let idleStopStarts = 0;
    const idleStopRun = await startBusySession({
      "turn/start": () => {
        idleStopStarts += 1;
        return {
          turn: {
            id: idleStopStarts === 1 ? TURN : NEXT,
            items: [],
            itemsView: "full",
            status: "inProgress",
          },
        };
      },
    });
    await completeTurn(idleStopRun);
    await Effect.runPromise(idleStopRun.adapter.interrupt(SESSION));
    await Effect.runPromise(idleStopRun.adapter.sendInput(SESSION, { text: "carry on" }));
    idleStopRun.server.push(buildItemNote("item/completed", { ...ASYNC_ITEM, id: "call_old" }));
    await settle();
    expect(filterByTag(idleStopRun.seen, "request.opened")).toEqual([]);
  });

  it("closes root questions when root approval is cancelled, but leaves them open when a subagent approval is cancelled", async () => {
    const rootRun = await startBusySession();
    const rootQ = await askAsyncQuestion(rootRun);
    rootRun.server.push({ id: 7, method: APPROVAL_METHOD, params: buildApproval(THREAD, TURN) });
    await waitUntil(
      "opened the approval",
      () => filterByTag(rootRun.seen, "request.opened").length === 2,
    );
    const rootApproval = filterByTag(rootRun.seen, "request.opened")[1]!;
    await Effect.runPromise(
      rootRun.adapter.respondToApprovalRequest(SESSION, rootApproval.request.requestId, "cancel"),
    );
    expect(filterByTag(rootRun.seen, "request.resolved")).toContainEqual(
      expect.objectContaining({ requestId: rootQ, decision: "cancel" }),
    );
    rootRun.server.push(buildItemNote("item/completed", { ...ASYNC_ITEM, id: "call_late" }));
    await settle();
    expect(filterByTag(rootRun.seen, "request.opened")).toHaveLength(2);

    const child = "0199e0e7-0000-7000-8000-0000000000b1";
    const subRun = await startBusySession({
      "thread/read": () => ({ thread: { id: child, parentThreadId: THREAD } }),
    });
    const subRootQ = await askAsyncQuestion(subRun);
    subRun.server.push({
      method: "turn/started",
      params: {
        threadId: child,
        turn: { id: "child-turn", status: "inProgress", items: [], itemsView: "full" },
      },
    });
    subRun.server.push({
      id: 7,
      method: APPROVAL_METHOD,
      params: buildApproval(child, "child-turn"),
    });
    await waitUntil(
      "opened the subagent's approval",
      () => filterByTag(subRun.seen, "request.opened").length === 2,
    );
    const subApproval = filterByTag(subRun.seen, "request.opened")[1]!;
    await Effect.runPromise(
      subRun.adapter.respondToApprovalRequest(SESSION, subApproval.request.requestId, "cancel"),
    );
    expect(filterByTag(subRun.seen, "request.resolved").map((event) => event.requestId)).toEqual([
      subApproval.request.requestId,
    ]);
    await answer(subRun, subRootQ, { Question: "Yes" });
  });

  it("deduplicates repeated completions, caps open questions at 8, and rejects subagent async questions with a warning", async () => {
    const dedupRun = await startBusySession();
    const dedupId = await askAsyncQuestion(dedupRun);
    dedupRun.server.push(buildItemNote("item/completed", ASYNC_ITEM));
    await settle();
    expect(filterByTag(dedupRun.seen, "request.opened")).toHaveLength(1);
    await answer(dedupRun, dedupId, { Question: "Yes" });
    dedupRun.server.push(buildItemNote("item/completed", ASYNC_ITEM));
    await settle();
    expect(filterByTag(dedupRun.seen, "request.opened")).toHaveLength(1);
    expect(filterByTag(dedupRun.seen, "content.delta")).toHaveLength(1);
    expect((await fail(dedupRun, dedupId, { Question: "Yes" })).message).toContain("not waiting");

    const postTurnRun = await startBusySession();
    await askAsyncQuestion(postTurnRun);
    await completeTurn(postTurnRun);
    postTurnRun.server.push(buildItemNote("item/completed", ASYNC_ITEM));
    await settle();
    expect(filterByTag(postTurnRun.seen, "content.delta")).toHaveLength(1);
    expect(
      filterByTag(postTurnRun.seen, "item.completed").filter((event) => event.itemId === ITEM_ID),
    ).toHaveLength(1);
    expect(filterByTag(postTurnRun.seen, "request.opened")).toHaveLength(1);

    const capRun = await startBusySession();
    const ids: Array<string> = [];
    for (let index = 1; index <= 9; index += 1) {
      ids.push(await askAsyncQuestion(capRun, { ...ASYNC_ITEM, id: `call_${String(index)}` }));
    }
    expect(filterByTag(capRun.seen, "request.resolved")).toMatchObject([
      { requestId: ids[0], decision: "cancel" },
    ]);
    expect(
      filterByTag(capRun.seen, "runtime.warning").filter((event) =>
        event.message.includes("more questions than are kept open"),
      ),
    ).toHaveLength(1);
    expect((await fail(capRun, ids[0]!, { Question: "Yes" })).message).toContain("not waiting");
    await answer(capRun, ids[1]!, { Question: "Yes" });
    expect(filterByTag(capRun.seen, "request.resolved").at(-1)).toMatchObject({
      requestId: ids[1],
      answers: { Question: "Yes" },
    });

    const child = "0199e0e7-0000-7000-8000-0000000000b1";
    const subQRun = await startBusySession({
      "thread/read": (params: unknown) => ({
        thread: {
          id: (params as { threadId: string }).threadId,
          parentThreadId: THREAD,
          model: "m",
          agentRole: null,
          agentNickname: null,
        },
      }),
    });
    const push = (server: Spawn): void => {
      server.push({
        method: "turn/started",
        params: {
          threadId: child,
          turn: { id: child, items: [], itemsView: "full", status: "inProgress" },
        },
      });
      server.push(buildItemNote("item/completed", ASYNC_ITEM, child));
    };
    push(subQRun.server);
    await waitUntil("warned", () =>
      filterByTag(subQRun.seen, "runtime.warning").some((event) =>
        event.message.includes("async question"),
      ),
    );
    expect(filterByTag(subQRun.seen, "request.opened")).toEqual([]);
  });
});
