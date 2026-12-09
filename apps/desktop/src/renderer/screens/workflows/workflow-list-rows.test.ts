import { describe, expect, it } from "vitest";
import {
  detectWorkflowRowChange,
  mergeWorkflowRowChanges,
  type WorkflowRowMarks,
} from "./workflow-list-rows";

const RUNNING: WorkflowRowMarks = {
  mark: "working",
  strip: ["done", "working"],
  stripRunIds: ["r-1", "r-2"],
};

describe("detectWorkflowRowChange", () => {
  it("detects unchanged rows, mark-only changes, and run state transitions", () => {
    const again = { ...RUNNING, strip: [...RUNNING.strip], stripRunIds: [...RUNNING.stripRunIds] };
    expect(detectWorkflowRowChange(RUNNING, again)).toEqual({
      isMarkChanged: false,
      joinedRunCount: 0,
      changedRunIds: new Set(),
    });

    const failing: WorkflowRowMarks = { ...RUNNING, mark: "failed" };
    expect(detectWorkflowRowChange(RUNNING, failing)).toEqual({
      isMarkChanged: true,
      joinedRunCount: 0,
      changedRunIds: new Set(),
    });

    const failed: WorkflowRowMarks = { ...RUNNING, mark: "failed", strip: ["done", "failed"] };
    expect(detectWorkflowRowChange(RUNNING, failed)).toEqual({
      isMarkChanged: true,
      joinedRunCount: 0,
      changedRunIds: new Set(["r-2"]),
    });
  });

  it("counts newly joined runs (including first run and multi-join) without stepping when shortened", () => {
    const never: WorkflowRowMarks = { mark: "idle", strip: [], stripRunIds: [] };
    const first: WorkflowRowMarks = { mark: "working", strip: ["starting"], stripRunIds: ["r-1"] };
    expect(detectWorkflowRowChange(never, first)).toEqual({
      isMarkChanged: true,
      joinedRunCount: 1,
      changedRunIds: new Set(["r-1"]),
    });

    const twoStarted: WorkflowRowMarks = {
      mark: "working",
      strip: [...RUNNING.strip, "working", "starting"],
      stripRunIds: [...RUNNING.stripRunIds, "r-3", "r-4"],
    };
    expect(detectWorkflowRowChange(RUNNING, twoStarted)).toEqual({
      isMarkChanged: false,
      joinedRunCount: 2,
      changedRunIds: new Set(["r-3", "r-4"]),
    });

    const shorter: WorkflowRowMarks = { mark: "idle", strip: ["done"], stripRunIds: ["r-1"] };
    expect(detectWorkflowRowChange(RUNNING, shorter)).toEqual({
      isMarkChanged: true,
      joinedRunCount: 0,
      changedRunIds: new Set(),
    });
  });
});

describe("mergeWorkflowRowChanges", () => {
  it("preserves an active join across mark or run-state updates, replaces on a second join, and returns next when idle", () => {
    const started: WorkflowRowMarks = {
      mark: "paused",
      strip: [...RUNNING.strip, "working"],
      stripRunIds: [...RUNNING.stripRunIds, "r-3"],
    };
    const marked: WorkflowRowMarks = { ...started, mark: "working" };
    const joined = detectWorkflowRowChange({ ...RUNNING, mark: "paused" }, started);
    expect(mergeWorkflowRowChanges(joined, detectWorkflowRowChange(started, marked))).toEqual({
      isMarkChanged: true,
      joinedRunCount: 1,
      changedRunIds: new Set(["r-3"]),
    });

    const failedInFlight: WorkflowRowMarks = {
      ...started,
      mark: "working",
      strip: ["done", "failed", "working"],
    };
    const runningJoined = detectWorkflowRowChange(RUNNING, { ...started, mark: "working" });
    expect(
      mergeWorkflowRowChanges(
        runningJoined,
        detectWorkflowRowChange({ ...started, mark: "working" }, failedInFlight),
      ),
    ).toEqual({
      isMarkChanged: false,
      joinedRunCount: 1,
      changedRunIds: new Set(["r-3", "r-2"]),
    });

    const second: WorkflowRowMarks = {
      mark: "working",
      strip: [...started.strip, "working"],
      stripRunIds: [...started.stripRunIds, "r-4"],
    };
    expect(
      mergeWorkflowRowChanges(
        runningJoined,
        detectWorkflowRowChange({ ...started, mark: "working" }, second),
      ),
    ).toEqual({ isMarkChanged: false, joinedRunCount: 1, changedRunIds: new Set(["r-4"]) });

    const nothing = detectWorkflowRowChange(RUNNING, RUNNING);
    const detected = detectWorkflowRowChange(RUNNING, { ...RUNNING, mark: "failed" });
    expect(mergeWorkflowRowChanges(nothing, detected)).toBe(detected);
  });
});
