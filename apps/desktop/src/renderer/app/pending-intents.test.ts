/** Tests the store of intents held for the undo line: answers and merges. */
import { ApiError } from "@hercule/client-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildPendingIntentsKey,
  createPendingIntents,
  findHeldAnswer,
  listFailedMerges,
  listHeldAnswers,
  listHeldMerges,
  listUnsentAnswers,
  UNDO_WINDOW_MS,
  type IntentProgress,
  type IntentContent,
  type IntentStorage,
} from "./pending-intents";
import { SIGNAL_ANSWER_HOLD_MS } from "@hercule/client-core/inbox";

/** The details the controller puts on a refusal that means the Request is closed. */
const CLOSED = { reason: "request-closed" };

const KEY = buildPendingIntentsKey("http://127.0.0.1:4937", "user-1");

const ANSWER: IntentContent = {
  kind: "answer",
  taskId: "task-1",
  sessionId: "session-1",
  requestId: "request-1",
  answers: { "Which store?": "Northwind Market" },
};
const MERGE: IntentContent = { kind: "merge", taskId: "task-2", intoTaskId: "task-1" };

/** The two kinds, since they follow the same rules. */
const KINDS: ReadonlyArray<readonly [string, IntentContent]> = [
  ["answer", ANSWER],
  ["merge", MERGE],
];

const createMemoryStorage = (): IntentStorage => {
  const items = new Map<string, string>();
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
    removeItem: (key) => void items.delete(key),
  };
};

/** A send whose outcome the test decides, one call at a time. */
const createSend = () => {
  const calls: Array<{
    intent: IntentContent;
    resolve: () => void;
    reject: (error: unknown) => void;
  }> = [];
  const send = vi.fn(
    (intent: IntentContent) =>
      new Promise<void>((resolve, reject) => {
        calls.push({ intent, resolve, reject });
      }),
  );
  return { send, calls };
};

const open = (storage: IntentStorage, send: (intent: IntentContent) => Promise<unknown>) =>
  createPendingIntents({ storage, storageKey: KEY, send });

const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("held answer and merge lifecycle", () => {
  it("sends after undo window, supports undo while pending only, retries on failure, and discards", async () => {
    for (const [, content] of KINDS) {
      const storage = createMemoryStorage();
      const stub = createSend();
      const intents = open(storage, stub.send);

      const cancelledId = intents.hold(content);
      expect(intents.undo(cancelledId)).toBe(true);
      expect(intents.getSnapshot()).toEqual([]);

      const intentId = intents.hold(content);
      expect(intents.getSnapshot()).toMatchObject([{ intentId, state: "pending" }]);
      await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS - 1);
      expect(stub.send).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(stub.send).toHaveBeenCalledWith(expect.objectContaining(content));
      expect(intents.undo(intentId)).toBe(false);
      expect(intents.getSnapshot()).toMatchObject([{ state: "sending" }]);

      stub.calls[0]?.reject(new Error("The runner is offline."));
      await settle();
      expect(intents.getSnapshot()).toMatchObject([
        { state: "failed", failure: { reason: "send-failed", message: "The runner is offline." } },
      ]);
      expect(JSON.parse(storage.getItem(KEY) ?? "[]")).toHaveLength(1);

      const retried = intents.retry(intentId);
      expect(stub.send).toHaveBeenCalledTimes(2);
      stub.calls[1]?.reject(new Error("Still offline."));
      await retried;
      expect(intents.getSnapshot()).toMatchObject([
        { state: "failed", failure: { message: "Still offline." } },
      ]);

      intents.discard(intentId);
      expect(intents.getSnapshot()).toEqual([]);
      expect(storage.getItem(KEY)).toBeNull();
    }
  });

  it("restores pending/sending intents as interrupted after restart and ignores late settles after dispose", async () => {
    for (const [, content] of KINDS) {
      const storage = createMemoryStorage();
      const stub = createSend();
      const intents = open(storage, stub.send);

      const sendingId = intents.hold(content);
      await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS);
      intents.hold(content);
      intents.dispose();

      const send = vi.fn(() => Promise.resolve());
      const reopened = open(storage, send);
      const stored = storage.getItem(KEY);
      expect(reopened.getSnapshot()).toMatchObject([
        {
          intentId: sendingId,
          state: "failed",
          failure: { reason: "interrupted-while-sending" },
          ...content,
        },
        { state: "failed", failure: { reason: "interrupted" }, ...content },
      ]);

      stub.calls[0]?.resolve();
      await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS * 3);
      expect(send).not.toHaveBeenCalled();
      expect(storage.getItem(KEY)).toBe(stored);
    }
  });
});

describe("the store", () => {
  it("classifies retry refusals into no-longer-open vs send-failed, and first-send closed as closed-before-sent", async () => {
    const cases: ReadonlyArray<readonly [ApiError, string]> = [
      [new ApiError("not_found", "no such session"), "no-longer-open"],
      [
        new ApiError("invalid_state", "that session is not waiting on a request", CLOSED),
        "no-longer-open",
      ],
      [new ApiError("invalid_state", "that session has exited", CLOSED), "no-longer-open"],
      [
        new ApiError("invalid_state", "that session's runner is no longer connected"),
        "send-failed",
      ],
      [
        new ApiError("invalid_state", "an answer to this question is already on its way; wait"),
        "send-failed",
      ],
    ];
    for (const [error, reason] of cases) {
      const stub = createSend();
      const intents = open(createMemoryStorage(), stub.send);
      const intentId = intents.hold(ANSWER);
      await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS);
      stub.calls[0]?.reject(new Error("lost"));
      await settle();
      const retried = intents.retry(intentId);
      stub.calls[1]?.reject(error);
      await retried;
      expect(intents.getSnapshot()[0]?.failure?.reason).toBe(reason);
    }

    const firstStub = createSend();
    const firstIntents = open(createMemoryStorage(), firstStub.send);
    firstIntents.hold(ANSWER);
    const mergeId = firstIntents.hold(MERGE);
    await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS);
    firstStub.calls[0]?.reject(new ApiError("invalid_state", "Closed.", CLOSED));
    firstStub.calls[1]?.reject(new ApiError("invalid_state", "Closed.", CLOSED));
    await settle();
    expect(firstIntents.getSnapshot().map((intent) => intent.failure?.reason)).toEqual([
      "closed-before-sent",
      "send-failed",
    ]);
    const retriedMerge = firstIntents.retry(mergeId);
    firstStub.calls[2]?.reject(new ApiError("invalid_state", "Closed.", CLOSED));
    await retriedMerge;
    expect(
      firstIntents.getSnapshot().find((intent) => intent.intentId === mergeId)?.failure?.reason,
    ).toBe("send-failed");
  });

  it("snapshots answers at hold time, ignores calls after dispose, and survives storage errors or corrupt data", async () => {
    const answers = { "Which store?": "Northwind Market" };
    const stub = createSend();
    const storage = createMemoryStorage();
    const intents = open(storage, stub.send);
    const intentId = intents.hold({ ...ANSWER, answers });
    answers["Which store?"] = "Contoso";
    await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS);
    expect(stub.calls[0]?.intent).toMatchObject({
      answers: { "Which store?": "Northwind Market" },
    });

    stub.calls[0]?.reject(new Error("No."));
    await settle();
    intents.dispose();
    const stored = storage.getItem(KEY);
    await intents.retry(intentId);
    intents.hold(MERGE);
    await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS * 2);
    expect(stub.send).toHaveBeenCalledTimes(1);
    expect(storage.getItem(KEY)).toBe(stored);

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const fullStorage: IntentStorage = {
      ...createMemoryStorage(),
      setItem: () => {
        throw new Error("The quota is full.");
      },
    };
    const stub2 = createSend();
    const intents2 = open(fullStorage, stub2.send);
    intents2.hold(MERGE);
    await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS);
    stub2.calls[0]?.resolve();
    await settle();
    expect(intents2.getSnapshot()).toEqual([]);
    errorSpy.mockRestore();

    storage.setItem(KEY, "{not json");
    expect(open(storage, createSend().send).getSnapshot()).toEqual([]);
    storage.setItem(KEY, JSON.stringify([{ intentId: "x", kind: "answer" }, 7]));
    expect(open(storage, createSend().send).getSnapshot()).toEqual([]);
  });

  it("isolates storage by controller/user, notifies subscribers with stable snapshots, and queries/moves held & failed intents", async () => {
    const storage = createMemoryStorage();
    const stub = createSend();
    const intents = open(storage, stub.send);
    const listener = vi.fn();
    const unsubscribe = intents.subscribe(listener);
    const before = intents.getSnapshot();
    expect(intents.getSnapshot()).toBe(before);

    intents.hold(ANSWER);
    const secondAnswer = intents.hold({ ...ANSWER, requestId: "request-2" });
    intents.hold(MERGE);
    expect(listener).toHaveBeenCalledTimes(3);
    expect(intents.getSnapshot()).not.toBe(before);

    const readOther = (key: string) =>
      createPendingIntents({ storage, storageKey: key, send: stub.send }).getSnapshot();
    expect(readOther(buildPendingIntentsKey("http://10.0.0.2:4937", "user-1"))).toEqual([]);
    expect(readOther(buildPendingIntentsKey("http://127.0.0.1:4937", "user-2"))).toEqual([]);

    expect(findHeldAnswer(intents.getSnapshot(), "session-1", "request-1")).toMatchObject(ANSWER);
    expect(listHeldAnswers(intents.getSnapshot())).toHaveLength(2);
    expect(listHeldMerges(intents.getSnapshot())).toMatchObject([MERGE]);
    expect(listUnsentAnswers(intents.getSnapshot(), "task-1")).toEqual([]);

    await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS);
    stub.calls[0]?.reject(new Error("No."));
    stub.calls[2]?.reject(new Error("No."));
    await settle();
    expect(listFailedMerges(intents.getSnapshot())).toMatchObject([MERGE]);
    expect(listUnsentAnswers(intents.getSnapshot(), "task-1")).toHaveLength(1);

    intents.moveFailedAnswers("task-1", "task-9");
    expect(listUnsentAnswers(intents.getSnapshot(), "task-1")).toEqual([]);
    expect(listUnsentAnswers(intents.getSnapshot(), "task-9")).toMatchObject([
      { sessionId: "session-1", requestId: "request-1" },
    ]);
    expect(intents.getSnapshot().find((i) => i.intentId === secondAnswer)).toMatchObject({
      taskId: "task-1",
      state: "sending",
    });

    const callsBeforeNoop = listener.mock.calls.length;
    intents.moveFailedAnswers("task-1", "task-9");
    expect(listener).toHaveBeenCalledTimes(callsBeforeNoop);
    unsubscribe();
    intents.hold(MERGE);
    expect(listener).toHaveBeenCalledTimes(callsBeforeNoop);
  });
});

const SIGNAL_ANSWER: IntentContent = {
  kind: "signal-answer",
  signalId: "signal-1",
  entityId: "entity-1",
  actionId: "reply",
  text: "On it",
  sourceName: "GitHub",
  label: "Reply",
  identifier: "ENG-1",
};

describe("a held signal answer", () => {
  it("waits 8s (vs 5s for merge), pauses while held, sends on release, and reports progress callbacks", async () => {
    const stub = createSend();
    const intents = open(createMemoryStorage(), stub.send);

    const sigId = intents.hold(SIGNAL_ANSWER);
    const reports: Array<[IntentProgress, number]> = [];
    intents.watch(sigId, (progress) => reports.push([progress, intents.getSnapshot().length]));
    intents.hold(MERGE);

    await vi.advanceTimersByTimeAsync(UNDO_WINDOW_MS);
    expect(stub.send).toHaveBeenCalledTimes(1);
    expect(stub.send).toHaveBeenCalledWith(expect.objectContaining(MERGE));

    await vi.advanceTimersByTimeAsync(SIGNAL_ANSWER_HOLD_MS - UNDO_WINDOW_MS - 1);
    expect(stub.send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(stub.send).toHaveBeenLastCalledWith(expect.objectContaining(SIGNAL_ANSWER));
    stub.calls[1]?.resolve();
    await settle();
    expect(reports).toEqual([
      ["sending", 2],
      ["sent", 2],
    ]);

    const heldPast = intents.hold(SIGNAL_ANSWER);
    intents.setHeld(heldPast, true);
    await vi.advanceTimersByTimeAsync(SIGNAL_ANSWER_HOLD_MS * 3);
    expect(stub.send).toHaveBeenCalledTimes(2);
    intents.setHeld(heldPast, false);
    expect(stub.send).toHaveBeenCalledTimes(3);

    const heldEarly = intents.hold(SIGNAL_ANSWER);
    intents.setHeld(heldEarly, true);
    await vi.advanceTimersByTimeAsync(2_000);
    intents.setHeld(heldEarly, false);
    expect(stub.send).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(SIGNAL_ANSWER_HOLD_MS - 2_000);
    expect(stub.send).toHaveBeenCalledTimes(4);

    const cancelled = intents.hold(SIGNAL_ANSWER);
    const cancelReports: IntentProgress[] = [];
    intents.watch(cancelled, (progress) => cancelReports.push(progress));
    intents.undo(cancelled);
    expect(cancelReports).toEqual(["cancelled"]);

    const refused = intents.hold(SIGNAL_ANSWER);
    const refusedReports: IntentProgress[] = [];
    intents.watch(refused, (progress) => refusedReports.push(progress));
    await vi.advanceTimersByTimeAsync(SIGNAL_ANSWER_HOLD_MS);
    stub.calls.at(-1)?.reject(new Error("The source refused."));
    await settle();
    expect(refusedReports).toEqual(["sending", "failed"]);
  });

  it("distinguishes interrupted vs interrupted-while-sending messages after restart", async () => {
    const storage = createMemoryStorage();
    const stub = createSend();
    const before = open(storage, stub.send);
    const sendingId = before.hold(SIGNAL_ANSWER);
    await vi.advanceTimersByTimeAsync(SIGNAL_ANSWER_HOLD_MS);
    const stillPendingId = before.hold(MERGE);
    before.dispose();

    const after = open(storage, vi.fn());
    const failureOf = (intentId: string) =>
      after.getSnapshot().find((each) => each.intentId === intentId)?.failure;
    expect(failureOf(stillPendingId)).toEqual({
      reason: "interrupted",
      message: "The app closed before it was sent.",
    });
    expect(failureOf(sendingId)?.reason).toBe("interrupted-while-sending");
    expect(failureOf(sendingId)?.message).toMatch(/may have been sent/);
  });
});
