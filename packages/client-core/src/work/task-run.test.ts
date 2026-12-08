/** Tests the words and the Stop of a run row in the pane. */
import { describe, expect, it } from "vitest";
import type { TaskDetailRun } from "@hercule/contract";
import { buildTaskRunRow, describeRunStopRefused, describeRunStopRequested } from "./task-run";

const buildRun = (overrides: Partial<TaskDetailRun> = {}): TaskDetailRun => ({
  id: "run-1",
  workflowId: "workflow-1",
  workflowName: "Review PR",
  status: "completed",
  createdAt: "2026-11-02T09:00:00.000Z",
  awaitedSignalIds: [],
  ...overrides,
});

describe("task-run", () => {
  it("builds run rows with state, mark, and stop availability across all run statuses", () => {
    for (const [name, extra, state, shape, tone, canStop] of [
      ["pending", {}, "Starting", "dashed", "quiet", true],
      ["running", {}, "Running", "half", "quiet", true],
      [
        "running and waiting for a signal",
        { awaitedSignalIds: ["signal-1"] },
        "Waiting",
        "half",
        "quiet",
        true,
      ],
      ["completed", {}, "Done", "check", "good", false],
      ["failed", {}, "Failed", "cross", "bad", false],
      ["cancelled", {}, "Stopped", "hold", "quiet", false],
    ] as const) {
      const status = name.split(" ")[0] as TaskDetailRun["status"];
      expect(buildTaskRunRow(buildRun({ status, ...extra })), name).toEqual({
        id: "run-1",
        label: "Review PR",
        mark: { shape, tone },
        state,
        canStop,
      });
    }
  });

  it("formats run stop requested and refused wording with workflow name truncation", () => {
    expect(describeRunStopRequested("Review PR")).toBe('Asked "Review PR" to stop.');

    const truncated = describeRunStopRequested(
      "Review every pull request that touches checkout code",
    );
    expect(truncated.length).toBeLessThan(60);
    expect(truncated).toContain("…");

    expect(describeRunStopRefused("Review PR", "The run has already ended.")).toBe(
      'Could not stop "Review PR": The run has already ended.',
    );
  });
});
