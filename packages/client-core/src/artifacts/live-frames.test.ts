/**
 * Tests which frames of a window stay live: four at most, the side pane and
 * full screen always, and the most recently shown frames inside replies.
 */
import { describe, expect, it } from "vitest";
import { createLiveFrames, type LiveFrames } from "./live-frames";

const liveOf = (frames: LiveFrames, keys: readonly string[]): string[] =>
  keys.filter((key) => frames.isLive(key));

describe("createLiveFrames", () => {
  it("keeps the four most recently shown frames inside replies", () => {
    const frames = createLiveFrames();
    for (const key of ["a", "b", "c", "d", "e"]) frames.show(key, "inline");
    expect(liveOf(frames, ["a", "b", "c", "d", "e"])).toEqual(["b", "c", "d", "e"]);

    frames.show("a", "inline");
    expect(liveOf(frames, ["a", "b", "c", "d", "e"])).toEqual(["a", "c", "d", "e"]);

    frames.hide("d");
    expect(liveOf(frames, ["a", "b", "c", "d", "e"])).toEqual(["a", "b", "c", "e"]);
  });

  it("keeps the side pane and full screen live ahead of any reply", () => {
    const frames = createLiveFrames();
    frames.show("pane", "pane");
    frames.show("full", "fullScreen");
    for (const key of ["a", "b", "c"]) frames.show(key, "inline");
    expect(liveOf(frames, ["pane", "full", "a", "b", "c"])).toEqual(["pane", "full", "b", "c"]);

    frames.hide("full");
    expect(liveOf(frames, ["pane", "full", "a", "b", "c"])).toEqual(["pane", "a", "b", "c"]);
  });

  it("tells each subscriber of a change until it stops listening", () => {
    const frames = createLiveFrames();
    let calls = 0;
    const stop = frames.subscribe(() => calls++);
    frames.show("a", "inline");
    frames.hide("a");
    stop();
    frames.show("b", "inline");
    expect(calls).toBe(2);
  });
});
