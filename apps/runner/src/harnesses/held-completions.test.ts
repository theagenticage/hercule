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
import { waitUntil } from "./testing";

it("builds at most four completions at once, and emits every one", async () => {
  const emitted: Array<HarnessEvent> = [];
  const completions = makeHeldCompletions((event) => void emitted.push(event));
  const gate = Deferred.makeUnsafe<void>();
  let building = 0;
  let mostBuilding = 0;
  for (const itemId of ["a", "b", "c", "d", "e", "f"]) {
    const completed: ItemCompleted = {
      _tag: "item.completed",
      eventId: `event-${itemId}`,
      sessionId: "0199e0e7-0000-7000-8000-0000000000ff",
      at: "2026-12-21T00:00:00.000Z",
      turnId: "turn-1",
      harnessRefs: {},
      itemId,
      kind: "file_read",
      status: "completed",
    };
    completions.hold(
      () =>
        Effect.gen(function* () {
          building += 1;
          mostBuilding = Math.max(mostBuilding, building);
          yield* Deferred.await(gate);
          building -= 1;
          return completed;
        }),
      () => completed,
    );
  }
  await waitUntil("started four builds", () => building === 4);

  Effect.runSync(Deferred.succeed(gate, undefined));
  await waitUntil("emitted every completion", () => emitted.length === 6);

  expect(mostBuilding).toBe(4);
});
