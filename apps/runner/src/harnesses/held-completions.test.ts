/**
 * Tests how many held completions of one session are built at once. The two
 * adapters' tests cover the rest: what waits, what does not, and the release
 * before a session's exit.
 */
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { expect, it } from "vitest";
import type { HarnessEvent } from "@hercule/protocol";
import { makeHeldCompletions, type ItemCompleted } from "./held-completions";
import { settle, waitUntil } from "./testing";

const buildCompleted = (itemId: string): ItemCompleted => ({
  _tag: "item.completed",
  eventId: `event-${itemId}`,
  sessionId: "0199e0e7-0000-7000-8000-0000000000ff",
  at: "2026-12-21T00:00:00.000Z",
  turnId: "turn-1",
  harnessRefs: {},
  itemId,
  kind: "file_read",
  status: "completed",
});

/** Holds six completions, whose builds wait for `gate`. `started` lists the builds that started. */
const holdSix = () => {
  const emitted: Array<HarnessEvent> = [];
  const started: Array<string> = [];
  const gate = Deferred.makeUnsafe<void>();
  const completions = makeHeldCompletions((event) => void emitted.push(event));
  for (const itemId of ["a", "b", "c", "d", "e", "f"]) {
    completions.hold(
      () =>
        Effect.suspend(() => {
          started.push(itemId);
          return Effect.as(Deferred.await(gate), buildCompleted(itemId));
        }),
      () => buildCompleted(itemId),
    );
  }
  return { completions, emitted, started, gate };
};

it("builds at most four completions at once, and emits every one", async () => {
  const { emitted, started, gate } = holdSix();
  await waitUntil("started four builds", () => started.length >= 4);
  await settle();
  expect(started).toEqual(["a", "b", "c", "d"]);

  Effect.runSync(Deferred.succeed(gate, undefined));
  await waitUntil("emitted every completion", () => emitted.length === 6);
});

it("starts no waiting build once the session ended", async () => {
  const { completions, emitted, started, gate } = holdSix();
  await waitUntil("started four builds", () => started.length >= 4);

  completions.releaseAll();
  Effect.runSync(Deferred.succeed(gate, undefined));
  await settle();

  expect(started).toEqual(["a", "b", "c", "d"]);
  expect(emitted).toHaveLength(6);
});
