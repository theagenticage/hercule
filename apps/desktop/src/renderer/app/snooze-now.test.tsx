import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import type { GroupRow } from "@hercule/client-core";
import { ageClock } from "./age-clock";
import { useSnoozeNow } from "./snooze";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
});

afterEach(() => {
  vi.useRealTimers();
});

/** A row snoozed until `until`, with only what the clock reads. */
const snoozedUntil = (until: Date): GroupRow =>
  ({
    ask: null,
    doneAt: null,
    snooze: { until: until.toISOString(), at: "2026-12-01T00:00:00.000Z" },
  }) as unknown as GroupRow;

/** Renders the hook and counts its renders. */
const renderNow = (rows: readonly GroupRow[]) => {
  const counts = { renders: 0 };
  const hook = renderHook(() => {
    counts.renders += 1;
    return useSnoozeNow(rows);
  });
  return { counts, ...hook };
};

describe("useSnoozeNow", () => {
  it("moves at the wake time", async () => {
    vi.setSystemTime(new Date(2026, 11, 2, 10));
    const wake = new Date(2026, 11, 2, 10, 30);
    const { result } = renderNow([snoozedUntil(wake)]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(31 * 60_000);
    });

    expect(result.current).toBeGreaterThanOrEqual(wake.getTime());
  });

  it("moves at the next local midnight while a later wake is pending", async () => {
    vi.setSystemTime(new Date(2026, 11, 2, 22));
    const { result } = renderNow([snoozedUntil(new Date(2026, 11, 5, 9))]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2 * 3_600_000 + 1_000);
    });

    expect(result.current).toBeGreaterThanOrEqual(new Date(2026, 11, 3).getTime());
  });

  it("draws nothing for another label's ticks in between", async () => {
    vi.setSystemTime(new Date(2026, 11, 2, 22));
    // A live duration: the clock changes every second.
    const stop = ageClock.watch(
      (at) => new Date(at.getTime() + 1_000),
      () => {},
    );
    const { result, counts } = renderNow([snoozedUntil(new Date(2026, 11, 5, 9))]);
    const first = result.current;
    const rendered = counts.renders;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });

    expect(result.current).toBe(first);
    expect(counts.renders).toBe(rendered);
    stop();
  });
});
