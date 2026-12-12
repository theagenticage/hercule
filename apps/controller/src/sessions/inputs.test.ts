/**
 * Tests the claim rules of the input repository:
 *
 * - `markDelivered`, `requeue` and `cancelWithReason` each change a row only
 *   while it still holds the claim of the send being answered;
 * - `claim` never claims an input of a session that has exited;
 * - `claimOldestUnlessOneIsOnTheWire` claims one input of an idle session at a time;
 * - an agent step's prompt marked `sent` is never sent again, and only a late
 *   confirmation changes it, to `delivered`.
 *
 * The case they guard against: an input is sent, the send is given up and
 * the row goes back to waiting, and the row is sent again. A late answer
 * about the first send carries the first claim's time, and must leave the
 * second send alone.
 */
import { describe, expect, it } from "vitest";
import { Effect, Option } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import { mintUuid, uuidToString } from "../db";
import { inTransaction, TestDatabase } from "../db/testing";
import { inputCancels, inputRepository, type StoredInput } from "./inputs";
import { sessionRepository } from "./repository";
import { recordCancelledReviewInputs } from "./testing";

/** The input repository and the statements that cancel inputs, as one object. */
type InputStatements = Effect.Success<typeof inputRepository> & Effect.Success<typeof inputCancels>;

/** Reads the input repository and the cancelling statements as one object. */
const readInputStatements = Effect.gen(function* () {
  return { ...(yield* inputRepository), ...(yield* inputCancels) };
});

const at = "2026-09-07T10:00:00.000Z";

/** When the first send claimed the row. */
const FIRST_SEND = "2026-09-07T10:01:00.000Z";

/** When the row was sent again, after the first send's claim was released. */
const SECOND_SEND = "2026-09-07T10:02:00.000Z";

/** Returns a new canonical v7 id, the only id format the database accepts. */
const mintId = () => uuidToString(mintUuid());

/** Writes a queued session with one waiting input. Returns both ids. */
const insertSessionWithInput = Effect.gen(function* () {
  const sessions = yield* sessionRepository;
  const inputs = yield* inputRepository;
  const sessionId = mintId();
  yield* sessions.insert({
    id: sessionId,
    title: "a session",
    role: undefined,
    permissionProfileId: mintId(),
    agentId: undefined,
    conversationId: undefined,
    step: undefined,
    providerAccountId: mintId(),
    harnessId: "harnesses/full",
    runnerId: mintId(),
    requestedAccessMode: "approval-required",
    accessMode: "approval-required",
    workspaceId: null,
    projectId: undefined,
    taskId: undefined,
    checkoutBranch: undefined,
    githubConnectionId: undefined,
    spec: "{}",
    modelSelection: { model: "clever", options: {} },
    parentSessionId: undefined,
    createdBy: "user",
    seenThroughAt: undefined,
    at,
  });
  const input = yield* inputs.insert({
    sessionId,
    source: "user",
    actor: "user",
    text: "are you there?",
    at,
  });
  return { sessionId, inputId: input.id };
});

/**
 * Writes a session and one input for it, sends the input, puts it back to
 * waiting the way a failed send does, and sends it again. Returns both ids.
 */
const arrangeInputSentTwice = Effect.gen(function* () {
  const inputs = yield* inputRepository;
  const { sessionId, inputId } = yield* insertSessionWithInput;
  yield* inputs.claim(inputId, FIRST_SEND);
  yield* inputs.requeue(inputId, FIRST_SEND, "the runner did not answer in time");
  yield* inputs.claim(inputId, SECOND_SEND);
  return { sessionId, inputId };
});

/**
 * Arranges an input sent twice, runs `answer` with the input's id as the
 * late answer to the first send, and returns whether the answer changed the
 * row, and the row as it is afterwards.
 */
const answerFirstSend = (
  answer: (inputs: InputStatements, inputId: string) => Effect.Effect<boolean, unknown>,
): Promise<{ readonly changed: boolean; readonly row: StoredInput }> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const inputs = yield* readInputStatements;
      const { sessionId, inputId } = yield* arrangeInputSentTwice;
      const changed = yield* answer(inputs, inputId);
      const row = yield* inputs.one(sessionId, inputId);
      if (Option.isNone(row)) return yield* Effect.die("the input was just written");
      return { changed, row: row.value };
    }).pipe(
      inTransaction,
      Effect.provide(recordCancelledReviewInputs([])),
      Effect.provide(TestDatabase),
      Effect.orDie,
    ),
  );

/** The row as the second send left it, which a late answer to the first send must not change. */
const SENT_AGAIN = { status: "queued", sentAt: SECOND_SEND, reason: null, delivery: null };

describe("a late answer to a send that was released and sent again", () => {
  it("does not mark the input delivered", async () => {
    const { changed, row } = await answerFirstSend((inputs, id) =>
      inputs.markDelivered(id, FIRST_SEND, "steered", at),
    );

    expect(changed).toBe(false);
    expect(row).toMatchObject(SENT_AGAIN);
  });

  it("does not put the input back to waiting", async () => {
    const { changed, row } = await answerFirstSend((inputs, id) =>
      inputs.requeue(id, FIRST_SEND, "the harness refused it"),
    );

    expect(changed).toBe(false);
    expect(row).toMatchObject(SENT_AGAIN);
  });

  it("does not cancel the input", async () => {
    const { changed, row } = await answerFirstSend((inputs, id) =>
      inputs.cancelWithReason(id, FIRST_SEND, "the session exited"),
    );

    expect(changed).toBe(false);
    expect(row).toMatchObject(SENT_AGAIN);
  });
});

// Without these cases, the three above would also pass if the writes never
// changed anything.
describe("an answer to the send that holds the row", () => {
  it("marks the input delivered", async () => {
    const { changed, row } = await answerFirstSend((inputs, id) =>
      inputs.markDelivered(id, SECOND_SEND, "steered", at),
    );

    expect(changed).toBe(true);
    expect(row).toMatchObject({ status: "delivered", sentAt: null, delivery: "steered" });
  });

  it("puts the input back to waiting, with the reason", async () => {
    const { changed, row } = await answerFirstSend((inputs, id) =>
      inputs.requeue(id, SECOND_SEND, "the harness refused it"),
    );

    expect(changed).toBe(true);
    expect(row).toMatchObject({
      status: "queued",
      sentAt: null,
      reason: "the harness refused it",
      delivery: null,
    });
  });

  it("cancels the input, with the reason", async () => {
    const { changed, row } = await answerFirstSend((inputs, id) =>
      inputs.cancelWithReason(id, SECOND_SEND, "the session exited"),
    );

    expect(changed).toBe(true);
    expect(row).toMatchObject({ status: "cancelled", sentAt: null, reason: "the session exited" });
  });
});

describe("listing one session's inputs", () => {
  it("lists only the inputs in the status asked for, and every input when none is asked for", async () => {
    const { delivered, waiting, queued, all } = await Effect.runPromise(
      Effect.gen(function* () {
        const inputs = yield* inputRepository;
        const { sessionId, inputId: delivered } = yield* insertSessionWithInput;
        yield* inputs.claim(delivered, FIRST_SEND);
        yield* inputs.markDelivered(delivered, FIRST_SEND, "opened", at);
        const { id: waiting } = yield* inputs.insert({
          sessionId,
          source: "user",
          actor: "user",
          text: "and the refund path",
          at: SECOND_SEND,
        });
        const listIds = (status: "queued" | undefined) =>
          Effect.map(
            inputs.list({ sessionId, status, limit: 10, cursor: undefined, direction: "desc" }),
            (page) => page.items.map((input) => input.id),
          );
        return {
          delivered,
          waiting,
          queued: yield* listIds("queued"),
          all: yield* listIds(undefined),
        };
      }).pipe(inTransaction, Effect.provide(TestDatabase), Effect.orDie),
    );

    expect(queued).toEqual([waiting]);
    expect(all).toEqual([waiting, delivered]);
  });
});

describe("paging one status of a session's inputs", () => {
  it("pages within the status asked for, and refuses that cursor for a list of every status", async () => {
    const { pages, crossed } = await Effect.runPromise(
      Effect.gen(function* () {
        const inputs = yield* inputRepository;
        const { sessionId, inputId: delivered } = yield* insertSessionWithInput;
        yield* inputs.claim(delivered, FIRST_SEND);
        yield* inputs.markDelivered(delivered, FIRST_SEND, "opened", at);
        const queue = [];
        for (const [index, sentAt] of [SECOND_SEND, "2026-09-07T10:03:00.000Z"].entries()) {
          queue.push(
            (yield* inputs.insert({
              sessionId,
              source: "user",
              actor: "user",
              text: `queued ${String(index)}`,
              at: sentAt,
            })).id,
          );
        }
        const first = yield* inputs.list({
          sessionId,
          status: "queued",
          limit: 1,
          cursor: undefined,
          direction: "desc",
        });
        const second = yield* inputs.list({
          sessionId,
          status: "queued",
          limit: 1,
          cursor: first.nextCursor,
          direction: "desc",
        });
        const crossed = yield* Effect.flip(
          inputs.list({
            sessionId,
            status: undefined,
            limit: 1,
            cursor: first.nextCursor,
            direction: "desc",
          }),
        );
        return {
          pages: {
            first: first.items.map((input) => input.id),
            second: second.items.map((input) => input.id),
            end: second.nextCursor,
            queue: queue.toReversed(),
          },
          crossed,
        };
      }).pipe(inTransaction, Effect.provide(TestDatabase), Effect.orDie),
    );

    expect([pages.first, pages.second]).toEqual(pages.queue.map((id) => [id]));
    expect(pages.end).toBeUndefined();
    expect(crossed._tag).toBe("CursorError");
  });
});

describe("claiming an input", () => {
  it("claims nothing once the session has exited, and leaves the input waiting", async () => {
    // A claim decided before an exit can land after it. The input then stays
    // queued, and the resume that follows the exit sends it.
    const { claimed, row } = await Effect.runPromise(
      Effect.gen(function* () {
        const sessions = yield* sessionRepository;
        const inputs = yield* inputRepository;
        const { sessionId, inputId } = yield* insertSessionWithInput;
        yield* sessions.moved(sessionId, "exited", at);
        const claimed = yield* inputs.claim(inputId, FIRST_SEND);
        return { claimed, row: yield* inputs.one(sessionId, inputId) };
      }).pipe(inTransaction, Effect.provide(TestDatabase), Effect.orDie),
    );

    expect(claimed).toEqual(Option.none());
    expect(Option.map(row, (one) => ({ status: one.status, sentAt: one.sentAt }))).toEqual(
      Option.some({ status: "queued", sentAt: null }),
    );
  });

  it("claims the input of a session that has not exited", async () => {
    const claimed = await Effect.runPromise(
      Effect.gen(function* () {
        const inputs = yield* inputRepository;
        const { inputId } = yield* insertSessionWithInput;
        return yield* inputs.claim(inputId, FIRST_SEND);
      }).pipe(inTransaction, Effect.provide(TestDatabase), Effect.orDie),
    );

    expect(Option.map(claimed, (one) => one.sentAt)).toEqual(Option.some(FIRST_SEND));
  });
});

describe("claiming the oldest waiting input unless one is on the wire", () => {
  /**
   * Writes an idle session with two waiting inputs, runs `arrange` on it, then
   * claims the oldest input twice, the way the change to idle and a delivery
   * pass both can. Returns the texts of the rows each claim got.
   */
  const claimOldestTwice = (
    arrange: (sessionId: string) => Effect.Effect<void, unknown, SqlClient.SqlClient>,
  ): Promise<ReadonlyArray<string | undefined>> =>
    Effect.runPromise(
      Effect.gen(function* () {
        const sessions = yield* sessionRepository;
        const inputs = yield* inputRepository;
        const { sessionId } = yield* insertSessionWithInput;
        yield* inputs.insert({ sessionId, source: "user", actor: "user", text: "later", at });
        yield* sessions.moved(sessionId, "idle", at);
        yield* arrange(sessionId);
        const first = yield* inputs.claimOldestUnlessOneIsOnTheWire(sessionId, FIRST_SEND);
        const second = yield* inputs.claimOldestUnlessOneIsOnTheWire(sessionId, SECOND_SEND);
        return [first, second].map((one) =>
          Option.getOrUndefined(Option.map(one, (row) => row.text)),
        );
      }).pipe(inTransaction, Effect.provide(TestDatabase), Effect.orDie),
    );

  it("claims the oldest input of an idle session, and nothing more while it is unanswered", async () => {
    // The runner takes one input per turn, so the newer input waits until the
    // runner answers for the older one.
    expect(await claimOldestTwice(() => Effect.void)).toEqual(["are you there?", undefined]);
  });

  it("claims nothing once the session is no longer idle", async () => {
    const claimed = await claimOldestTwice((sessionId) =>
      Effect.flatMap(sessionRepository, (sessions) => sessions.moved(sessionId, "busy", at)),
    );

    expect(claimed).toEqual([undefined, undefined]);
  });
});

describe("an agent step's prompt the runner never answered", () => {
  /**
   * Writes a session with one step prompt, sends it, and marks it `sent` the
   * way a send that got no answer does. Runs `answer` with the prompt's id as
   * the runner's late answer, and returns whether the prompt was marked
   * `sent` and the row as it is afterwards.
   */
  const answerSentPrompt = (
    answer: (inputs: InputStatements, inputId: string) => Effect.Effect<unknown, unknown>,
  ): Promise<{ readonly marked: boolean; readonly row: StoredInput }> =>
    Effect.runPromise(
      Effect.gen(function* () {
        const inputs = yield* readInputStatements;
        const { sessionId } = yield* insertSessionWithInput;
        const prompt = yield* inputs.insert({
          sessionId,
          source: "user",
          actor: "run",
          text: "implement the change",
          at,
          stepIteration: 1,
        });
        yield* inputs.claim(prompt.id, FIRST_SEND);
        const marked = yield* inputs.markSent(prompt.id, FIRST_SEND);
        yield* answer(inputs, prompt.id);
        const row = yield* inputs.one(sessionId, prompt.id);
        if (Option.isNone(row)) return yield* Effect.die("the input was just written");
        return { marked, row: row.value };
      }).pipe(
        inTransaction,
        Effect.provide(recordCancelledReviewInputs([])),
        Effect.provide(TestDatabase),
        Effect.orDie,
      ),
    );

  it("is marked sent, and keeps when it was sent", async () => {
    const { marked, row } = await answerSentPrompt(() => Effect.void);

    expect(marked).toBe(true);
    expect(row).toMatchObject({ status: "sent", sentAt: FIRST_SEND, reason: null });
  });

  it("is marked delivered by a late confirmation", async () => {
    // The runner took the prompt after all, so the row says so.
    const { row } = await answerSentPrompt((inputs, id) =>
      inputs.markDelivered(id, FIRST_SEND, "opened", at),
    );

    expect(row).toMatchObject({ status: "delivered", delivery: "opened", sentAt: null });
  });

  it("is never claimed, put back to waiting or cancelled", async () => {
    // A sent prompt is never sent again: the runner's answer about the step
    // settles the step.
    const { row } = await answerSentPrompt((inputs, id) =>
      Effect.gen(function* () {
        yield* inputs.requeue(id, FIRST_SEND, "the harness refused it");
        yield* inputs.cancelWithReason(id, FIRST_SEND, "the session exited");
        yield* inputs.claim(id, SECOND_SEND);
      }),
    );

    expect(row).toMatchObject({ status: "sent", sentAt: FIRST_SEND, reason: null });
  });
});

describe("cancelling inputs that carry Review Comments", () => {
  const REVIEW_BLOCK = "~~~hercule-review-comments boundary=0a1b2c3d count=1\n...";

  /**
   * Writes a session with three waiting inputs, the first and the last with
   * a review block, cancels them all with `cancel`, and returns what the
   * observer was told and the inputs' ids in the order they were written.
   */
  const cancelAll = (
    cancel: (
      inputs: InputStatements,
      sessionId: string,
      ids: ReadonlyArray<string>,
    ) => Effect.Effect<unknown, unknown>,
  ) => {
    const told: Array<string> = [];
    return Effect.runPromise(
      Effect.gen(function* () {
        const inputs = yield* readInputStatements;
        const { sessionId, inputId: plain } = yield* insertSessionWithInput;
        const write = (renderedContext: string) =>
          inputs.insert({
            sessionId,
            source: "user",
            actor: "user",
            text: "",
            context: [{ kind: "reviewComment", commentId: mintId() }],
            renderedContext,
            at,
          });
        const first = yield* write(REVIEW_BLOCK);
        const last = yield* write(REVIEW_BLOCK);
        yield* cancel(inputs, sessionId, [first.id, plain, last.id]);
        return { told, carried: [first.id, last.id] };
      }).pipe(
        inTransaction,
        Effect.provide(recordCancelledReviewInputs(told)),
        Effect.provide(TestDatabase),
        Effect.orDie,
      ),
    );
  };

  it("tells the observer which cancelled inputs carried comments, oldest first", async () => {
    const { told, carried } = await cancelAll((inputs, sessionId) =>
      inputs.cancelQueued(sessionId, "the session exited"),
    );
    expect(told).toEqual(carried);
  });

  it("tells it about a single cancel, and nothing about an input with no comments", async () => {
    const { told, carried } = await cancelAll((inputs, _sessionId, ids) =>
      Effect.forEach(ids, (id) => inputs.cancel(id)),
    );
    expect(told).toEqual(carried);
  });

  it("keeps the input's words, references and block apart on the row", async () => {
    const row = await Effect.runPromise(
      Effect.gen(function* () {
        const inputs = yield* inputRepository;
        const { sessionId } = yield* insertSessionWithInput;
        const commentId = mintId();
        const written = yield* inputs.insert({
          sessionId,
          source: "user",
          actor: "user",
          text: "Fix these.",
          context: [{ kind: "reviewComment", commentId }],
          renderedContext: REVIEW_BLOCK,
          at,
        });
        return { read: yield* inputs.read(written.id), commentId };
      }).pipe(inTransaction, Effect.provide(TestDatabase), Effect.orDie),
    );
    expect(Option.getOrThrow(row.read)).toMatchObject({
      text: "Fix these.",
      context: [{ kind: "reviewComment", commentId: row.commentId }],
      renderedContext: REVIEW_BLOCK,
    });
  });
});
