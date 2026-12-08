/**
 * Tests for the newline-delimited JSON-RPC codec, run over in-memory line
 * streams: what it writes, how it routes incoming frames, and how it handles
 * an app-server that replies late, with bad lines, or not at all.
 */
import { describe, expect, it } from "vitest";
import { Duration, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { RPC_DEADLINE, makeRpc, type Rpc } from "./rpc";
import { createLines } from "./testing";
import { waitUntil } from "../testing";

interface Peer {
  readonly rpc: Rpc;
  /** Everything written to the peer's stdin, unchanged. */
  readonly writes: Array<string>;
  readonly answer: (line: string) => void;
  readonly warnings: Array<string>;
  readonly serverRequests: Array<{ readonly id: string | number; readonly method: string }>;
  readonly notifications: Array<{ readonly method: string; readonly params: unknown }>;
  /** The causes the codec reported when reading the output failed. */
  readonly readErrors: Array<string>;
  /** Makes reading the output fail, after the lines already answered. */
  readonly failRead: (error: Error) => void;
  readonly end: () => void;
}

const createPeer = (): Peer => {
  const stdout = createLines();
  const writes: Array<string> = [];
  const warnings: Array<string> = [];
  const serverRequests: Array<{ readonly id: string | number; readonly method: string }> = [];
  const notifications: Array<{ readonly method: string; readonly params: unknown }> = [];
  const readErrors: Array<string> = [];
  const rpc = makeRpc(
    {
      write: (text: string) => void writes.push(text),
      stdout: stdout.iterable,
    },
    {
      onServerRequest: (frame) => void serverRequests.push(frame),
      onNotification: (frame) => void notifications.push(frame),
      onWarning: (message) => void warnings.push(message),
      onReadError: (message) => void readErrors.push(message),
    },
  );
  return {
    rpc,
    writes,
    answer: stdout.push,
    warnings,
    serverRequests,
    notifications,
    readErrors,
    failRead: stdout.fail,
    end: stdout.end,
  };
};

const parseFrame = (written: string): Record<string, unknown> =>
  JSON.parse(written) as Record<string, unknown>;

/** Creates a peer whose stdin has closed, so every write to it throws. */
const createDeafPeer = (): Peer => {
  const stdout = createLines();
  const warnings: Array<string> = [];
  const rpc = makeRpc(
    {
      write: () => {
        throw new Error("EPIPE");
      },
      stdout: stdout.iterable,
    },
    {
      onServerRequest: () => undefined,
      onNotification: () => undefined,
      onWarning: (message) => void warnings.push(message),
      onReadError: () => undefined,
    },
  );
  return {
    rpc,
    writes: [],
    answer: stdout.push,
    warnings,
    serverRequests: [],
    notifications: [],
    readErrors: [],
    failRead: stdout.fail,
    end: stdout.end,
  };
};

describe("JSON-RPC codec", () => {
  it("warns once without throwing on broken pipe writes and fails requests that cannot be sent", async () => {
    const peer = createDeafPeer();

    expect(() => peer.rpc.answer(1, { result: {} })).not.toThrow();
    expect(() => peer.rpc.notify("initialized")).not.toThrow();
    expect(() => peer.rpc.answer(2, { error: { message: "no" } })).not.toThrow();
    expect(peer.warnings).toHaveLength(1);
    expect(peer.warnings[0]).toContain("EPIPE");

    const peer2 = createDeafPeer();
    const failure = await Effect.runPromise(Effect.flip(peer2.rpc.request("initialize", {})));
    expect(failure.message).toContain("EPIPE");
  });

  it("writes newline-delimited frames without jsonrpc key and correlates out-of-order concurrent replies", async () => {
    const peer = createPeer();

    await Effect.runPromise(
      Effect.gen(function* () {
        const pumping = yield* Effect.forkChild(peer.rpc.pump);
        const first = yield* Effect.forkChild(
          peer.rpc.request("initialize", { clientInfo: { name: "hercule" } }),
        );
        const second = yield* Effect.forkChild(peer.rpc.request("model/list", {}));
        yield* Effect.promise(() =>
          waitUntil("wrote both requests", () => peer.writes.length === 2),
        );

        const written = peer.writes[0]!;
        expect(written.endsWith("\n"), "newline-delimited").toBe(true);
        expect(written.trimEnd(), "single line").not.toContain("\n");
        const firstFrame = parseFrame(written);
        expect(typeof firstFrame["id"]).toBe("number");
        expect(firstFrame["method"]).toBe("initialize");
        expect(firstFrame["params"]).toEqual({ clientInfo: { name: "hercule" } });
        expect(Object.keys(firstFrame), "omits jsonrpc key").not.toContain("jsonrpc");

        const ids = peer.writes.map((line) => parseFrame(line)["id"]);
        expect(new Set(ids).size, "unique ids").toBe(2);

        // Replied to out of order, which is what the ids are for.
        peer.answer(JSON.stringify({ id: ids[1], result: { data: [] } }));
        peer.answer(JSON.stringify({ id: ids[0], result: { userAgent: "hercule/0.171.0" } }));
        expect(yield* Fiber.join(first)).toEqual({ userAgent: "hercule/0.171.0" });
        expect(yield* Fiber.join(second)).toEqual({ data: [] });
        yield* Fiber.interrupt(pumping);
      }),
    );
  });

  it("routes error replies, server requests (method+id), and notifications (method only) separately", async () => {
    const peer = createPeer();

    const failure = await Effect.runPromise(
      Effect.gen(function* () {
        const pumping = yield* Effect.forkChild(peer.rpc.pump);
        const asked = yield* Effect.forkChild(
          Effect.flip(peer.rpc.request("turn/start", { threadId: "t-1" })),
        );
        yield* Effect.promise(() => waitUntil("wrote the request", () => peer.writes.length === 1));

        peer.answer(
          JSON.stringify({
            id: 7,
            method: "item/commandExecution/requestApproval",
            params: { command: ["rm", "-rf", "."] },
          }),
        );
        peer.answer(
          JSON.stringify({
            method: "remoteControl/status/changed",
            params: { status: "disabled" },
          }),
        );
        peer.answer(
          JSON.stringify({
            error: { code: -32600, message: "thread not found: 00000000-0000-0000-0000-0" },
            id: parseFrame(peer.writes[0]!)["id"],
          }),
        );

        const error = yield* Fiber.join(asked);
        yield* Effect.promise(() =>
          waitUntil(
            "routed request and notification",
            () => peer.serverRequests.length === 1 && peer.notifications.length === 1,
          ),
        );
        yield* Fiber.interrupt(pumping);
        return error;
      }),
    );

    expect(failure).toMatchObject({
      code: -32600,
      message: "thread not found: 00000000-0000-0000-0000-0",
    });
    expect(peer.serverRequests).toEqual([
      expect.objectContaining({ id: 7, method: "item/commandExecution/requestApproval" }),
    ]);
    expect(peer.notifications).toEqual([
      { method: "remoteControl/status/changed", params: { status: "disabled" } },
    ]);
  });

  it("warns and keeps reading on non-JSON or non-object frames, reports read errors, and ignores clean EOF", async () => {
    const badJsonPeer = createPeer();
    await Effect.runPromise(
      Effect.gen(function* () {
        const pumping = yield* Effect.forkChild(badJsonPeer.rpc.pump);
        const asked = yield* Effect.forkChild(badJsonPeer.rpc.request("account/read", {}));
        yield* Effect.promise(() =>
          waitUntil("wrote the request", () => badJsonPeer.writes.length === 1),
        );

        badJsonPeer.answer("codex: warning: this is not a frame");
        yield* Effect.promise(() =>
          waitUntil("warned about the line", () => badJsonPeer.warnings.length === 1),
        );
        badJsonPeer.answer(
          JSON.stringify({
            id: parseFrame(badJsonPeer.writes[0]!)["id"],
            result: { account: null },
          }),
        );
        expect(yield* Fiber.join(asked)).toEqual({ account: null });
        yield* Fiber.interrupt(pumping);
      }),
    );
    expect(badJsonPeer.warnings).toHaveLength(1);

    const nonObjectPeer = createPeer();
    nonObjectPeer.answer("null");
    nonObjectPeer.answer(JSON.stringify({ method: "thread/started", params: {} }));
    nonObjectPeer.end();
    await Effect.runPromise(nonObjectPeer.rpc.pump);
    expect(nonObjectPeer.warnings).toHaveLength(1);
    expect(nonObjectPeer.warnings[0]).toContain("could not handle");
    expect(nonObjectPeer.notifications.map((frame) => frame.method)).toEqual(["thread/started"]);
    expect(nonObjectPeer.readErrors).toEqual([]);

    const readErrorPeer = createPeer();
    const readFailure = await Effect.runPromise(
      Effect.gen(function* () {
        const pumping = yield* Effect.forkChild(readErrorPeer.rpc.pump);
        const asked = yield* Effect.forkChild(
          Effect.flip(readErrorPeer.rpc.request("initialize", {})),
        );
        yield* Effect.promise(() =>
          waitUntil("wrote the request", () => readErrorPeer.writes.length === 1),
        );
        readErrorPeer.failRead(
          new Error("A line is longer than 10 characters, the limit for one line."),
        );
        yield* Fiber.join(pumping);
        return yield* Fiber.join(asked);
      }),
    );
    expect(readErrorPeer.readErrors).toEqual([
      "reading the app-server's output failed: A line is longer than 10 characters, the limit for one line.",
    ]);
    expect(readFailure.message).toContain("exited or closed its output");

    const eofPeer = createPeer();
    eofPeer.end();
    await Effect.runPromise(eofPeer.rpc.pump);
    expect(eofPeer.readErrors).toEqual([]);
  });

  it("fails a request that never gets a reply once the timeout passes, and names the method", async () => {
    const peer = createPeer();

    const failure = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const pumping = yield* Effect.forkChild(peer.rpc.pump);
          const asked = yield* Effect.forkChild(Effect.flip(peer.rpc.request("nope/nothing", {})));
          yield* TestClock.adjust(Duration.zero);
          yield* TestClock.adjust(RPC_DEADLINE);
          const error = yield* Fiber.join(asked);
          yield* Fiber.interrupt(pumping);
          return error;
        }),
        TestClock.layer(),
      ),
    );

    expect(String(JSON.stringify(failure))).toContain("nope/nothing");
  });
});
