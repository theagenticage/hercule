/**
 * Tests the age clock: one timer for the earliest label change, ages,
 * durations and a code's minutes alike, none when nothing is watched or the
 * window is hidden, and
 * a fresh read of the time on show and on focus. Timers and the date are
 * faked, so each test says exactly when the clock wakes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { findNextAgeChange, findNextDurationChange, formatAge } from "@hercule/client-core";
import {
  createAgeClock,
  useAgeLabel,
  useAgeWords,
  useDurationText,
  useMinutesLeft,
  type AgeClock,
} from "./age-clock";
import { setVisibility } from "./testing";

const NOW = new Date("2026-09-10T09:00:00.000Z");
/** Reads "now" until 09:00:30, when it turns into "1m". */
const HALF_A_MINUTE_AGO = "2026-09-10T08:59:30.000Z";
/** Reads "1h" until 10:00:00, when it turns into "2h". */
const AN_HOUR_AGO = "2026-09-10T08:00:00.000Z";
/** A duration from here reads "12s" until 09:00:00.500, when it turns into "13s". */
const TWELVE_SECONDS_AGO = "2026-09-10T08:59:48.000Z";

/**
 * The labels the current test watches, removed after it. A clock listens on
 * the page while it watches anything, so a label left behind would make the
 * next test's clocks set timers too.
 */
const unwatches: Array<() => void> = [];

/**
 * Watches the age of `at` on `clock`, or with `findNextChange` another kind of
 * label that counts from `at`, and removes the label after the test. Returns
 * what `watch` returns.
 */
const watchLabel = (
  clock: AgeClock,
  at: string,
  onChange: () => void,
  findNextChange: (since: string, now: Date) => Date = findNextAgeChange,
): (() => void) => {
  const unwatch = clock.watch((now) => findNextChange(at, now), onChange);
  unwatches.push(unwatch);
  return unwatch;
};

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});

afterEach(() => {
  for (const unwatch of unwatches.splice(0)) unwatch();
  setVisibility("visible");
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("the age clock", () => {
  it("shares one timer for earliest change across ages and durations, marks fires, and clears when unwatched", () => {
    const mark = vi.spyOn(performance, "mark");
    const clock = createAgeClock();
    expect(vi.getTimerCount()).toBe(0);

    const onHourChange = vi.fn();
    const onMinuteChange = vi.fn();
    const onDurationChange = vi.fn();
    const unwatchHour = watchLabel(clock, AN_HOUR_AGO, onHourChange);
    const unwatchMinute = watchLabel(clock, HALF_A_MINUTE_AGO, onMinuteChange);
    const unwatchDuration = watchLabel(
      clock,
      TWELVE_SECONDS_AGO,
      onDurationChange,
      findNextDurationChange,
    );
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(499);
    expect(onDurationChange).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onDurationChange).toHaveBeenCalledOnce();
    expect(mark.mock.calls.filter(([name]) => name === "age-clock-fire")).toHaveLength(1);

    unwatchDuration();
    vi.advanceTimersByTime(29_499);
    expect(onMinuteChange).toHaveBeenCalledOnce(); // notified on the 500ms tick
    vi.advanceTimersByTime(1);
    expect(formatAge(HALF_A_MINUTE_AGO, clock.readNow())).toBe("1m");
    expect(formatAge(AN_HOUR_AGO, clock.readNow())).toBe("1h");

    unwatchMinute();
    unwatchHour();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reschedules when earliest label stops watching and queries only the newly added label", () => {
    const mark = vi.spyOn(performance, "mark");
    const clock = createAgeClock();
    const findNextChange = vi.fn((now: Date) => findNextAgeChange(AN_HOUR_AGO, now));
    for (let index = 0; index < 40; index++) {
      unwatches.push(clock.watch(findNextChange, () => {}));
    }
    expect(findNextChange).toHaveBeenCalledTimes(40);
    expect(vi.getTimerCount()).toBe(1);

    const onHourChange = vi.fn();
    watchLabel(clock, AN_HOUR_AGO, onHourChange);
    const unwatchMinute = watchLabel(clock, HALF_A_MINUTE_AGO, () => {});
    unwatchMinute();

    vi.advanceTimersByTime(30_000);
    expect(mark).not.toHaveBeenCalled();
    vi.advanceTimersByTime(60 * 60_000 - 30_000);
    expect(mark).toHaveBeenCalledOnce();
    expect(onHourChange).toHaveBeenCalledOnce();
  });

  it("pauses timer while hidden, refreshes on show/focus, and stays silent when wall clock or text is unchanged", () => {
    const clock = createAgeClock();
    const onChange = vi.fn();
    watchLabel(clock, HALF_A_MINUTE_AGO, onChange);

    setVisibility("hidden");
    expect(vi.getTimerCount()).toBe(0);
    vi.setSystemTime(new Date("2026-09-10T09:05:00.000Z"));
    expect(onChange).not.toHaveBeenCalled();

    setVisibility("visible");
    expect(onChange).toHaveBeenCalledOnce();
    expect(formatAge(HALF_A_MINUTE_AGO, clock.readNow())).toBe("5m");
    expect(vi.getTimerCount()).toBe(1);

    vi.setSystemTime(new Date("2026-09-10T09:07:00.000Z"));
    window.dispatchEvent(new Event("focus"));
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(formatAge(HALF_A_MINUTE_AGO, clock.readNow())).toBe("7m");

    const quietClock = createAgeClock();
    const onQuiet = vi.fn();
    watchLabel(quietClock, AN_HOUR_AGO, onQuiet);
    vi.setSystemTime(new Date("2026-09-10T09:30:00.000Z"));
    quietClock.refresh();
    expect(onQuiet).not.toHaveBeenCalled();

    const frozenClock = createAgeClock();
    const onFrozen = vi.fn();
    watchLabel(frozenClock, TWELVE_SECONDS_AGO, onFrozen, findNextDurationChange);
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    vi.advanceTimersByTime(500);
    expect(onFrozen).not.toHaveBeenCalled();
    nowSpy.mockRestore();
  });

  it("clamps delays to setTimeout's 32-bit maximum for far-future labels without looping", () => {
    const mark = vi.spyOn(performance, "mark");
    const clock = createAgeClock();
    const onChange = vi.fn();
    watchLabel(clock, new Date(NOW.getTime() + 30 * 24 * 60 * 60_000).toISOString(), onChange);
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(60_000);
    expect(mark).not.toHaveBeenCalled();

    vi.advanceTimersByTime(2_147_483_647 - 60_000);
    expect(mark).toHaveBeenCalledOnce();
    expect(onChange).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
  });
});

describe("React hooks", () => {
  it("watches only while on screen, shares timer across age/words/duration, and pauses when hidden or stopped", () => {
    const { rerender } = renderHook(
      ({ onScreen }: { onScreen: boolean }) => useAgeLabel(HALF_A_MINUTE_AGO, onScreen),
      { initialProps: { onScreen: false } },
    );
    expect(vi.getTimerCount()).toBe(0);
    rerender({ onScreen: true });
    expect(vi.getTimerCount()).toBe(1);
    rerender({ onScreen: false });
    expect(vi.getTimerCount()).toBe(0);

    const stopped = renderHook(() =>
      useDurationText(TWELVE_SECONDS_AGO, false, () => "Worked for 12s"),
    );
    expect(stopped.result.current).toBe("Worked for 12s");
    expect(vi.getTimerCount()).toBe(0);

    const { result } = renderHook(() => ({
      age: useAgeLabel(HALF_A_MINUTE_AGO, true),
      words: useAgeWords(HALF_A_MINUTE_AGO, true),
      duration: useDurationText(
        TWELVE_SECONDS_AGO,
        true,
        (now) => `Working for ${Math.round((now - Date.parse(TWELVE_SECONDS_AGO)) / 1000)}s`,
      ),
    }));
    expect(result.current).toEqual({
      age: "now",
      words: "just now",
      duration: "Working for 12s",
    });
    expect(vi.getTimerCount()).toBe(1);

    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(result.current.duration).toBe("Working for 13s");
    act(() => setVisibility("hidden"));
    expect(vi.getTimerCount()).toBe(0);
    act(() => {
      vi.advanceTimersByTime(29_500);
    });
    expect(result.current.age).toBe("now");
    act(() => setVisibility("visible"));
    expect(result.current).toEqual({
      age: "1m",
      words: "1 minute ago",
      duration: "Working for 42s",
    });
  });

  it("counts minutes down to 0 and sets no timer when expiry is undefined", () => {
    const none = renderHook(() => useMinutesLeft(undefined));
    expect(none.result.current).toBeNull();
    expect(vi.getTimerCount()).toBe(0);

    const expiresAt = "2026-09-10T09:01:20.000Z";
    const { result } = renderHook(() => useMinutesLeft(expiresAt));
    expect(result.current).toBe(2);
    act(() => {
      vi.advanceTimersByTime(19_999);
    });
    expect(result.current).toBe(2);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current).toBe(1);
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(result.current).toBe(0);
  });
});
