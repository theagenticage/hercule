/**
 * Tests for the wait helpers the harness tests share. A harness test must not
 * depend on how fast the machine is, so what these prove is that neither helper
 * reads a clock to decide anything. The clock is replaced by a fake one that a
 * test moves by hand, so "the machine was slow" is exact instead of luck.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { settle, waitUntil } from "./testing";

beforeEach(() => {
  // `setImmediate` stays real: `settle` runs on it, and it is not a clock.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("waitUntil", () => {
  it("waits as long as the adapter takes, however long that is", async () => {
    let ready = false;
    let outcome: unknown = "waiting";
    const waiting = waitUntil("finished", () => ready).then(
      () => {
        outcome = "returned";
      },
      (error: unknown) => {
        outcome = error;
      },
    );

    // Ten minutes pass, far beyond any budget a test could have had.
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(outcome).toBe("waiting");
    ready = true;
    await vi.advanceTimersByTimeAsync(1);

    await waiting;
    expect(outcome).toBe("returned");
  });
});

describe("settle", () => {
  it("lets work that needs many turns of the event loop finish, however much time has passed", async () => {
    let turnsLeft = 30;
    const hop = (): void => {
      turnsLeft -= 1;
      if (turnsLeft > 0) setImmediate(hop);
    };
    setImmediate(hop);

    const settled = settle();
    // The clock is long past the time `settle` waits, as on a machine too busy to run the turns.
    await vi.advanceTimersByTimeAsync(60_000);
    await settled;

    expect(turnsLeft).toBe(0);
  });
});
