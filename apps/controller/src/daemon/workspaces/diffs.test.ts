/**
 * Tests what a scripted runner socket cannot reach: the runner reconnecting on
 * an older build, or going, between the check of its connection and the send
 * of the batch frame; and the turns of a runner's reads under the test clock,
 * where the 10 seconds, an interruption and the end of a connection fall
 * where the test puts them.
 */
import { describe, expect, it } from "vitest";
import { Deferred, Effect, Fiber, Layer, Option, Queue } from "effect";
import { TestClock } from "effect/testing";
import type { WorkspaceFileDiffRequest } from "@hercule/protocol";
import { CurrentActor, type Actor } from "../../actor";
import { RunnerConnections, type Answer, type SendOutcome } from "../../runners";
import { WorkspaceService } from "../../workspaces";
import { WorkspaceDiffs, WorkspaceDiffsLayer } from "./diffs";

const USER: Actor = {
  _tag: "user",
  userId: "0199e0e7-0000-7000-8000-000000000000",
  credential: { kind: "login", id: "0199e0e7-0001-7000-8000-000000000000", tokenHash: "x" },
};

const WORKSPACE = {
  id: "workspace",
  runnerId: "runner",
  status: "ready",
  checkouts: [{ checkoutId: "checkout" }],
};

/** Reads `src/a.ts` and `src/b.ts` from a runner whose batch frame is refused at send. */
const readAfterRefusedBatch = async (stillConnected: boolean) => {
  const sent: Array<string> = [];
  const connections = {
    holdsConnection: () => Effect.succeed(true),
    // The runner refuses the batch frame, and refuses the single one too once it is gone.
    sendRequest: (_runnerId: string, frame: { readonly _tag: string }) => {
      sent.push(frame._tag);
      return Effect.succeed(
        frame._tag === "workspaceFileDiffsRequest" || !stillConnected
          ? { _tag: "notSent" as const }
          : {
              _tag: "sent" as const,
              answer: {
                _tag: "Some" as const,
                value: {
                  _tag: "workspaceFileDiffReport",
                  requestId: (frame as WorkspaceFileDiffRequest).requestId,
                  result: { _tag: "failed", message: "It did not change in this scope." },
                },
              },
            },
      );
    },
  };
  const layer = WorkspaceDiffsLayer.pipe(
    Layer.provide(
      Layer.succeed(WorkspaceService)({ read: () => Effect.succeed(WORKSPACE) } as never),
    ),
    Layer.provide(Layer.succeed(RunnerConnections)(connections as never)),
  );
  const result = await Effect.gen(function* () {
    const diffs = yield* WorkspaceDiffs;
    return yield* Effect.exit(
      diffs.readFileDiffs({ id: "workspace", paths: ["src/a.ts", "src/b.ts"] }),
    );
  }).pipe(Effect.provideService(CurrentActor, USER), Effect.provide(layer), Effect.runPromise);
  return { result, sent };
};

it("reads the first path alone when the batch frame is refused at send to a runner still connected", async () => {
  const { result, sent } = await readAfterRefusedBatch(true);

  expect(sent).toEqual(["workspaceFileDiffsRequest", "workspaceFileDiffRequest"]);
  expect(result).toMatchObject({
    _tag: "Success",
    value: {
      results: [{ _tag: "failed", path: "src/a.ts", message: "It did not change in this scope." }],
    },
  });
});

it("says the runner is offline when the batch frame is refused at send to a runner that is gone", async () => {
  const { result, sent } = await readAfterRefusedBatch(false);

  expect(sent).toEqual(["workspaceFileDiffsRequest", "workspaceFileDiffRequest"]);
  expect(JSON.stringify(result)).toContain("The workspace's runner is offline");
  // An offline runner did not read and fail: a client must not read each path alone.
  expect(JSON.stringify(result)).not.toContain("diff-read-failed");
});

/** One file diff frame the stubbed runner was sent, and the outcome its send waits for. */
interface SentRead {
  readonly path: string;
  readonly outcome: Deferred.Deferred<SendOutcome<Answer>>;
}

/**
 * Builds the service over a runner stub whose every send waits until the test
 * settles it, so the test decides when a read's turn ends. The workspace's
 * status and the runner's connection are the test's to change.
 */
const makeTurnsRig = Effect.gen(function* () {
  const sent = yield* Queue.unbounded<SentRead>();
  const sentPaths: Array<string> = [];
  const state = { status: "ready", connected: true };
  const connections = {
    holdsConnection: () => Effect.sync(() => state.connected),
    sendRequest: (_runnerId: string, frame: WorkspaceFileDiffRequest) =>
      Effect.suspend(() => {
        if (!state.connected) return Effect.succeed({ _tag: "notSent" as const });
        const outcome = Deferred.makeUnsafe<SendOutcome<Answer>>();
        sentPaths.push(frame.path);
        Queue.offerUnsafe(sent, { path: frame.path, outcome });
        return Deferred.await(outcome);
      }),
  };
  const layer = WorkspaceDiffsLayer.pipe(
    Layer.provide(
      Layer.succeed(WorkspaceService)({
        read: () => Effect.sync(() => ({ ...WORKSPACE, status: state.status })),
      } as never),
    ),
    Layer.provide(Layer.succeed(RunnerConnections)(connections as never)),
  );
  const diffs = yield* WorkspaceDiffs.pipe(Effect.provide(layer));
  /**
   * Starts a read of `path` on a fiber of its own, and returns once the read
   * waits: for its turn, or for the runner's answer.
   */
  const read = (path: string) =>
    Effect.forkChild(
      diffs.readFileDiff({ id: "workspace", path }).pipe(Effect.provideService(CurrentActor, USER)),
      { startImmediately: true },
    );
  /** Takes the next `count` frames the runner was sent, in the order they were sent. */
  const takeSent = (count: number) =>
    Effect.forEach(Array.from({ length: count }), () => Queue.take(sent));
  /** Answers a sent read with its file. */
  const answer = (read: SentRead) =>
    Deferred.succeed(read.outcome, {
      _tag: "sent",
      answer: Option.some({
        _tag: "workspaceFileDiffReport" as const,
        requestId: "request",
        result: { _tag: "read" as const, file: { ...FILE, path: read.path } },
      }),
    });
  return { read, takeSent, answer, sentPaths, state };
});

const NO_ANSWER =
  "The workspace's runner did not answer within 10 seconds. Check that it is online, then read the changes again.";

const FILE = {
  previousPath: null,
  change: "modified",
  additions: 1,
  deletions: 1,
  binary: false,
  patch: "@@ -1 +1 @@\n-a\n+b\n",
} as const;

/** The paths `a0` to `a<count - 1>`. */
const listPaths = (count: number, prefix = "a") =>
  Array.from({ length: count }, (_, index) => `${prefix}${String(index)}`);

const runWithTestClock = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.runPromise(Effect.scoped(effect).pipe(Effect.provide(TestClock.layer())));

describe("turns of a runner's reads", () => {
  it("counts the wait for a turn toward the 10 seconds, so a read sent late still stops at 10", async () => {
    const outcome = await runWithTestClock(
      Effect.gen(function* () {
        const rig = yield* makeTurnsRig;
        const answering = yield* Effect.forEach(listPaths(4), rig.read);
        const firstSent = yield* rig.takeSent(4);
        const waiting = yield* rig.read("late");

        yield* TestClock.adjust("6 seconds");
        yield* Effect.forEach(firstSent, rig.answer);
        const [late] = yield* rig.takeSent(1);
        yield* TestClock.adjust("4 seconds");

        return {
          answered: yield* Effect.forEach(answering, (fiber) =>
            Effect.map(Fiber.join(fiber), (file) => file.path),
          ),
          latePath: late!.path,
          late: yield* Effect.flip(Fiber.join(waiting)),
        };
      }),
    );

    expect(outcome.answered).toEqual(listPaths(4));
    expect(outcome.latePath).toBe("late");
    // Sent 6 seconds in, and stopped 4 seconds later: the 10 seconds began when the read did.
    expect(outcome.late).toMatchObject({
      error: { code: "invalid_state", message: NO_ANSWER },
    });
  });

  it("frees the place of a read interrupted while it waits, and never sends it", async () => {
    const outcome = await runWithTestClock(
      Effect.gen(function* () {
        const rig = yield* makeTurnsRig;
        const answering = yield* Effect.forEach(listPaths(4), rig.read);
        const firstSent = yield* rig.takeSent(4);
        const waiting = yield* Effect.forEach(listPaths(16, "w"), rig.read);
        // A full runner: the place the interrupted read frees is the only one.
        yield* Fiber.interrupt(waiting[0]!);
        const admitted = yield* rig.read("after");

        yield* Effect.forEach(firstSent, rig.answer);
        const settled: Array<string> = [];
        for (const fiber of answering) settled.push((yield* Fiber.join(fiber)).path);
        for (const fiber of [...waiting.slice(1), admitted]) {
          const [next] = yield* rig.takeSent(1);
          yield* rig.answer(next!);
          settled.push((yield* Fiber.join(fiber)).path);
        }
        return { settled, sentPaths: [...rig.sentPaths] };
      }),
    );

    const expected = [...listPaths(4), ...listPaths(16, "w").slice(1), "after"];
    expect(outcome.settled).toEqual(expected);
    expect(outcome.sentPaths).toEqual(expected);
  });

  it("fails as offline, without sending, a read waiting when the runner's connection ended", async () => {
    const outcome = await runWithTestClock(
      Effect.gen(function* () {
        const rig = yield* makeTurnsRig;
        const answering = yield* Effect.forEach(listPaths(4), rig.read);
        const firstSent = yield* rig.takeSent(4);
        const waiting = yield* rig.read("late");

        // The connection ends: every wait on it ends without an answer.
        rig.state.connected = false;
        yield* Effect.forEach(firstSent, (read) =>
          Deferred.succeed(read.outcome, { _tag: "sent", answer: Option.none() }),
        );

        return {
          answering: yield* Effect.forEach(answering, (fiber) => Effect.flip(Fiber.join(fiber))),
          late: yield* Effect.flip(Fiber.join(waiting)),
          sentPaths: [...rig.sentPaths],
        };
      }),
    );

    for (const failure of outcome.answering)
      expect(failure).toMatchObject({ error: { code: "invalid_state", message: NO_ANSWER } });
    expect(outcome.late).toMatchObject({
      error: {
        code: "invalid_state",
        message: "The workspace's runner is offline. Reconnect it, then read the changes again.",
      },
    });
    expect(outcome.sentPaths).toEqual(listPaths(4));
  });

  it("refuses, without sending, a read that waited while its workspace stopped being ready", async () => {
    const outcome = await runWithTestClock(
      Effect.gen(function* () {
        const rig = yield* makeTurnsRig;
        yield* Effect.forEach(listPaths(4), rig.read);
        const firstSent = yield* rig.takeSent(4);
        const waiting = yield* rig.read("late");

        rig.state.status = "disposing";
        yield* rig.answer(firstSent[0]!);

        return { late: yield* Effect.flip(Fiber.join(waiting)), sentPaths: [...rig.sentPaths] };
      }),
    );

    expect(outcome.late).toMatchObject({
      error: {
        code: "invalid_state",
        message:
          "The workspace is disposing, so its changes cannot be read. Only a ready workspace has a checkout to read.",
      },
    });
    expect(outcome.sentPaths).toEqual(listPaths(4));
  });
});
