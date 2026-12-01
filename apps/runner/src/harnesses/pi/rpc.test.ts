/**
 * Tests for how long `send` waits for pi's response to a command, on an
 * in-memory pi whose responses the test controls and a clock the test moves.
 */
import { describe, expect, it } from "vitest";
import { Duration, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { createLines, waitUntil } from "./testing";
import { RPC_DEADLINE, makeRpc } from "./rpc";

/** Builds an rpc over a pi that records its commands and responds only when the test says so. */
const createPeer = (onLine: (line: string, frame: unknown) => void = () => undefined) => {
  const stdout = createLines();
  const writes: Array<Record<string, unknown>> = [];
  const readErrors: Array<string> = [];
  const warnings: Array<string> = [];
  const kills: Array<string | undefined> = [];
  const rpc = makeRpc(
    {
      write: (text) => void writes.push(JSON.parse(text) as Record<string, unknown>),
      stdout: stdout.iterable,
      stderr: createLines().iterable,
      end: () => undefined,
      kill: (signal) => void kills.push(signal),
      exited: new Promise<number>(() => undefined),
    },
    {
      onLine,
      onWarning: (message) => void warnings.push(message),
      onReadError: (message) => void readErrors.push(message),
    },
  );
  const respondToLast = (): void =>
    stdout.push(JSON.stringify({ type: "response", id: writes.at(-1)!["id"], success: true }));
  return { rpc, respondToLast, stdout, readErrors, warnings, kills, writes };
};

describe("the time pi gets to respond to a command", () => {
  it("fails a command that pi answers from its own state when it is silent for 5 seconds", async () => {
    const { rpc } = createPeer();
    const failure = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const pumping = yield* Effect.forkChild(rpc.pump);
          const sent = yield* Effect.forkChild(
            Effect.flip(rpc.send({ type: "steer", message: "x" })),
          );
          yield* TestClock.adjust(Duration.zero);
          yield* TestClock.adjust(RPC_DEADLINE);
          const error = yield* Fiber.join(sent);
          yield* Fiber.interrupt(pumping);
          return error;
        }),
        TestClock.layer(),
      ),
    );
    expect(failure._tag).toBe("PiTimedOut");
  });

  it("fails a prompt that pi does not acknowledge within 5 seconds", async () => {
    const { rpc } = createPeer();
    const failure = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const pumping = yield* Effect.forkChild(rpc.pump);
          const sent = yield* Effect.forkChild(
            Effect.flip(rpc.send({ type: "prompt", message: "x" })),
          );
          yield* TestClock.adjust(Duration.zero);
          yield* TestClock.adjust(RPC_DEADLINE);
          const error = yield* Fiber.join(sent);
          yield* Fiber.interrupt(pumping);
          return error;
        }),
        TestClock.layer(),
      ),
    );
    expect(failure._tag).toBe("PiTimedOut");
  });
});

describe("the lines pi writes that are not responses", () => {
  it("hands every JSON value that is not a response object to the line reader, null included", async () => {
    const frames: Array<unknown> = [];
    const { rpc, stdout } = createPeer((_line, frame) => void frames.push(frame));

    stdout.push("null");
    stdout.push("5");
    stdout.push('{"type":"agent_start"}');
    stdout.push('{"type":"response","id":"nobody","success":true}');
    stdout.end();
    await Effect.runPromise(rpc.pump);

    expect(frames).toEqual([null, 5, { type: "agent_start" }]);
  });
});

describe("an output that cannot be read", () => {
  it("reports the cause once, stops pi and fails the command that waits", async () => {
    const { rpc, stdout, readErrors, kills, writes } = createPeer();

    const failure = await Effect.runPromise(
      Effect.gen(function* () {
        const pumping = yield* Effect.forkChild(rpc.pump);
        const sent = yield* Effect.forkChild(Effect.flip(rpc.send({ type: "get_state" })));
        // The command is written, so it is waiting for a response when the read fails.
        yield* Effect.promise(() => waitUntil("wrote the command", () => writes.length === 1));
        stdout.fail(new Error("A line is longer than 10 characters, the limit for one line."));
        yield* Fiber.join(pumping);
        return yield* Fiber.join(sent);
      }),
    );

    expect(readErrors).toEqual([
      "reading pi's output failed: A line is longer than 10 characters, the limit for one line.",
    ]);
    // Stopped, not left running with nobody reading its output.
    expect(kills).toEqual(["SIGTERM"]);
    expect(failure._tag).toBe("PiExited");
  });

  it("reports nothing and stops nothing when the output simply ends", async () => {
    const { rpc, stdout, readErrors, kills } = createPeer();

    stdout.end();
    await Effect.runPromise(rpc.pump);

    expect(readErrors).toEqual([]);
    expect(kills).toEqual([]);
  });

  it("warns with the cause and reads on, without stopping pi, when the handler of a line throws", async () => {
    const handled: Array<string> = [];
    const { rpc, stdout, readErrors, warnings, kills, writes } = createPeer((line) => {
      handled.push(line);
      if (handled.length === 1) throw new Error("boom");
    });

    const answer = await Effect.runPromise(
      Effect.gen(function* () {
        const pumping = yield* Effect.forkChild(rpc.pump);
        const sent = yield* Effect.forkChild(rpc.send({ type: "get_state" }));
        yield* Effect.promise(() => waitUntil("wrote the command", () => writes.length === 1));
        // An event, not a response, so it goes to the handler that throws.
        stdout.push('{"type":"agent_start"}');
        // The line after it is read, and so is the response that follows.
        stdout.push('{"type":"agent_settled"}');
        stdout.push(JSON.stringify({ type: "response", id: writes[0]!["id"], success: true }));
        const response = yield* Fiber.join(sent);
        stdout.end();
        yield* Fiber.join(pumping);
        return response;
      }),
    );

    // Not a read failure: the pipe is fine, so the message does not blame it.
    expect(warnings).toEqual(["pi sent a line this build could not handle: boom"]);
    expect(handled).toEqual(['{"type":"agent_start"}', '{"type":"agent_settled"}']);
    expect(answer["success"]).toBe(true);
    expect(readErrors).toEqual([]);
    expect(kills).toEqual([]);
  });
});
