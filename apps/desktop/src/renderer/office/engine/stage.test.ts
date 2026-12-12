/**
 * Tests the stage's frame pacing with made-up animation frame times, as
 * displays of different refresh rates give them. The tests check that:
 *
 * - no display draws more frames a second than the cap, and none draws fewer
 *   than 90% of it. A 165 Hz display draws a moving camera at 55 frames a
 *   second, on every third beat: drawing 60 would take uneven gaps of two
 *   and three beats;
 * - beats that come a little early still draw on the beat they belong to;
 * - after a pause, the frames go on at the cap, not in a burst.
 *
 * It also tests how a closed Office's WebGL context is lost: never at once
 * while the window shows, so the main thread does not wait on the GPU, and
 * always within a bounded time.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decideFrameSlot, loseContextWhenIdle } from "./stage";

/**
 * Returns how many frames a display at `hz` draws in `seconds` at a cap of
 * `rate` frames a second. `early` returns how many ms early each beat comes.
 */
const countFrames = (
  hz: number,
  rate: number,
  seconds: number,
  early: (beat: number) => number = () => 0,
): number => {
  let slot = -Infinity;
  let drawn = 0;
  for (let beat = 0; beat < seconds * hz; beat++) {
    const next = decideFrameSlot(slot, (beat * 1000) / hz - early(beat), rate);
    if (next === null) continue;
    slot = next;
    drawn++;
  }
  return drawn;
};

describe("decideFrameSlot", () => {
  it("paces 30 fps ambient and 60 fps camera motion within 90-100% of cap across 60..240 Hz displays", () => {
    for (const hz of [60, 120, 144, 165, 240]) {
      const ambient = countFrames(hz, 30, 10);
      expect(ambient, `ambient@${hz}Hz`).toBeLessThanOrEqual(300);
      expect(ambient, `ambient@${hz}Hz`).toBeGreaterThanOrEqual(270);

      const moving = countFrames(hz, 60, 10);
      expect(moving, `moving@${hz}Hz`).toBeLessThanOrEqual(600);
      expect(moving, `moving@${hz}Hz`).toBeGreaterThanOrEqual(540);
    }
  });

  it("draws on every fourth beat of a 120 Hz display when beats come up to a millisecond early", () => {
    const early = (beat: number) => ((beat * 7) % 11) / 10;

    expect(countFrames(120, 30, 10, early)).toBe(300);
  });

  it("goes on at the cap after a pause, without a burst", () => {
    let slot = decideFrameSlot(-Infinity, 0, 30)!;
    const drawnAt: number[] = [];
    // The window was hidden for two seconds; a 120 Hz display's beats resume.
    for (let now = 2000; now < 2200; now += 1000 / 120) {
      const next = decideFrameSlot(slot, now, 30);
      if (next === null) continue;
      slot = next;
      drawnAt.push(Math.round(now));
    }

    expect(drawnAt).toEqual([2000, 2033, 2067, 2100, 2133, 2167]);
  });
});

/**
 * Returns a stand-in for a WebGL2 context, as far as `loseContextWhenIdle`
 * uses one, with the names of the calls it received in `calls`. Its GPU
 * finishes the queued work when `finishGpu` is called, and `loseOutside`
 * loses the context the way a GPU reset does. With `fence: false`, it makes
 * no fence, as a context out of memory does.
 */
function buildFakeContext(options: { readonly fence: boolean } = { fence: true }) {
  const calls: string[] = [];
  let finished = false;
  let lost = false;
  const context = {
    SYNC_GPU_COMMANDS_COMPLETE: 0x9117,
    SYNC_STATUS: 0x9114,
    SIGNALED: 0x9119,
    UNSIGNALED: 0x9118,
    getExtension: (name: string) =>
      name === "WEBGL_lose_context"
        ? {
            loseContext: () => {
              calls.push("loseContext");
              lost = true;
            },
          }
        : null,
    isContextLost: () => lost,
    fenceSync: () => {
      calls.push("fenceSync");
      return options.fence ? {} : null;
    },
    flush: () => calls.push("flush"),
    getSyncParameter: () => (finished ? 0x9119 : 0x9118),
    deleteSync: () => calls.push("deleteSync"),
  };
  return {
    gl: context as unknown as WebGL2RenderingContext,
    calls,
    finishGpu: () => {
      finished = true;
    },
    loseOutside: () => {
      lost = true;
    },
  };
}

describe("loseContextWhenIdle", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("loses the context only after the GPU has finished, and then stops checking", () => {
    const { gl, calls, finishGpu } = buildFakeContext();

    loseContextWhenIdle(gl);
    vi.advanceTimersByTime(500);
    expect(calls).toEqual(["fenceSync", "flush"]);

    finishGpu();
    vi.advanceTimersByTime(50);
    expect(calls).toEqual(["fenceSync", "flush", "deleteSync", "loseContext"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("loses the context after 2 s when the GPU never finishes", () => {
    const { gl, calls } = buildFakeContext();

    loseContextWhenIdle(gl);
    vi.advanceTimersByTime(1_950);
    expect(calls).not.toContain("loseContext");

    vi.advanceTimersByTime(50);
    expect(calls).toEqual(["fenceSync", "flush", "deleteSync", "loseContext"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("loses the context at the first check at or after 2 s, even when that check comes late", () => {
    const { gl, calls } = buildFakeContext();
    const now = vi.spyOn(performance, "now").mockReturnValue(1_000);

    loseContextWhenIdle(gl);
    // A busy main thread delivers the first check 2.1 s after closing.
    now.mockReturnValue(3_100);
    vi.advanceTimersByTime(50);

    expect(calls).toEqual(["fenceSync", "flush", "deleteSync", "loseContext"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("loses the context at once when no fence can be made", () => {
    const { gl, calls } = buildFakeContext({ fence: false });

    loseContextWhenIdle(gl);

    expect(calls).toEqual(["fenceSync", "loseContext"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("loses the context at once in a hidden window, and at the next check once the window hides", () => {
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    const atClose = buildFakeContext();
    loseContextWhenIdle(atClose.gl);
    expect(atClose.calls).toEqual(["loseContext"]);

    hidden.mockReturnValue(false);
    const whileWaiting = buildFakeContext();
    loseContextWhenIdle(whileWaiting.gl);
    hidden.mockReturnValue(true);
    vi.advanceTimersByTime(50);
    expect(whileWaiting.calls).toEqual(["fenceSync", "flush", "deleteSync", "loseContext"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops checking, and loses nothing, when the context is lost meanwhile", () => {
    const { gl, calls, loseOutside } = buildFakeContext();

    loseContextWhenIdle(gl);
    loseOutside();
    vi.advanceTimersByTime(50);

    expect(calls).toEqual(["fenceSync", "flush"]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
