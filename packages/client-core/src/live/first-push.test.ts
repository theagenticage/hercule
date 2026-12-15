/**
 * Tests which subscriptions await the controller's first push, against the
 * live supervisor and a stub socket that withholds that push until the test
 * sends it. Timers are fake for the reason `live.test.ts` gives: the
 * reconnect schedule is real behaviour, and waiting for it in real time would
 * be slow and flaky.
 */
import { afterEach, assert, beforeEach, describe, it, vi } from "vitest";
import { createClient, createLive, type FetchLike, type Live } from "../index";
import {
  isAwaitingFirstPush,
  onAwaitingFirstPushChange,
  subscribeAwaitingFirstPush,
} from "./first-push";
import { StubSocket } from "./socket-stub";

const BASE = "http://controller.test";
const FIRST_PUSH = { _tag: "invalidate", ids: [], kind: "updated" };

/** Every socket the supervisor has opened, oldest first; none answers `reviewComment` by itself. */
const opened: StubSocket[] = [];
let live: Live | null = null;

/** Runs what is already due, as `live.test.ts` does. */
const settleTimers = async (): Promise<void> => {
  for (let i = 0; i < 20; i += 1) await vi.advanceTimersByTimeAsync(1);
};

const answerTickets: FetchLike = () =>
  Promise.resolve(
    new Response(JSON.stringify({ ticket: "t" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );

/** Returns a started supervisor that received its `hello` reply. */
const startConnected = async (): Promise<Live> => {
  const client = createClient({ baseUrl: BASE, token: "tok", fetch: answerTickets });
  live = createLive({
    client,
    baseUrl: BASE,
    webSocket: (url) => {
      const socket = new StubSocket(url);
      socket.withholdFirstPush("reviewComment");
      opened.push(socket);
      return socket as unknown as WebSocket;
    },
  });
  live.start();
  await settleTimers();
  return live;
};

const readLastSocket = (): StubSocket => {
  const socket = opened.at(-1);
  assert.isDefined(socket);
  return socket;
};

beforeEach(() => {
  vi.useFakeTimers();
  opened.length = 0;
});

afterEach(async () => {
  const started = live;
  live = null;
  vi.useRealTimers();
  if (started !== null) await started.stop();
});

describe("subscribeAwaitingFirstPush", () => {
  it("awaits the first push from when it subscribes, and runs the handler before it stops awaiting", async () => {
    const started = await startConnected();
    let changes = 0;
    onAwaitingFirstPushChange(started, () => {
      changes += 1;
    });
    const awaitingInHandler: boolean[] = [];
    subscribeAwaitingFirstPush(started, "reviewComment", () => {
      awaitingInHandler.push(isAwaitingFirstPush(started, "reviewComment"));
    });
    await settleTimers();
    assert.isTrue(isAwaitingFirstPush(started, "reviewComment"));
    assert.isFalse(isAwaitingFirstPush(started, "task"));

    readLastSocket().push("reviewComment", FIRST_PUSH);
    await settleTimers();
    assert.deepStrictEqual(awaitingInHandler, [true]);
    assert.isFalse(isAwaitingFirstPush(started, "reviewComment"));
    assert.strictEqual(changes, 2);
  });

  it("awaits nothing while the connection is down, and awaits again on the next connection", async () => {
    const started = await startConnected();
    subscribeAwaitingFirstPush(started, "reviewComment", () => {});
    await settleTimers();
    readLastSocket().push("reviewComment", FIRST_PUSH);
    await settleTimers();

    readLastSocket().drop();
    await settleTimers();
    assert.isFalse(isAwaitingFirstPush(started, "reviewComment"));

    await vi.advanceTimersByTimeAsync(1000);
    await settleTimers();
    assert.strictEqual(opened.length, 2);
    assert.isTrue(isAwaitingFirstPush(started, "reviewComment"));

    readLastSocket().push("reviewComment", FIRST_PUSH);
    await settleTimers();
    assert.isFalse(isAwaitingFirstPush(started, "reviewComment"));
  });

  it("stops awaiting when the subscription ends, while another on the topic still awaits", async () => {
    const started = await startConnected();
    const endFirst = subscribeAwaitingFirstPush(started, "reviewComment", () => {});
    const endSecond = subscribeAwaitingFirstPush(started, "reviewComment", () => {});
    await settleTimers();

    endFirst();
    assert.isTrue(isAwaitingFirstPush(started, "reviewComment"));
    endSecond();
    assert.isFalse(isAwaitingFirstPush(started, "reviewComment"));
  });
});
