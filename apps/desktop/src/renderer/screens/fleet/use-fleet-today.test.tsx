import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { findNextDurationChange } from "@hercule/client-core";
import { ageClock } from "../../app/age-clock";
import { useFleetToday } from "./use-fleet-today";

const TIMEZONE = "UTC";

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-11-02T22:00:00.000Z") });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("useFleetToday", () => {
  it("returns local day start, ignores unrelated ageClock ticks without re-rendering, and rolls over at midnight", () => {
    let renders = 0;
    const { result } = renderHook(() => {
      renders += 1;
      return useFleetToday(TIMEZONE, true);
    });
    const first = result.current;
    expect(first.toISOString()).toBe("2026-11-02T00:00:00.000Z");
    const rendersBefore = renders;

    const unwatch = ageClock.watch(
      (now) => findNextDurationChange("2026-11-02T21:59:00.000Z", now),
      () => {},
    );
    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    unwatch();
    expect(result.current).toBe(first);
    expect(renders).toBe(rendersBefore);

    act(() => {
      vi.advanceTimersByTime(2 * 3_600_000);
    });
    expect(result.current.toISOString()).toBe("2026-11-03T00:00:00.000Z");
  });

  it("does not subscribe to the clock when inactive", () => {
    const { result } = renderHook(() => useFleetToday(TIMEZONE, false));
    const first = result.current;

    act(() => {
      vi.advanceTimersByTime(3 * 3_600_000);
    });
    expect(result.current).toBe(first);
  });
});
