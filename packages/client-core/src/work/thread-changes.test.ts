/**
 * Tests the request that starts a Thread on a Task and the words around
 * starting one and moving one: which workspace the new Thread gets, and what
 * the user is told when it gets none.
 */
import { describe, expect, it } from "vitest";
import {
  buildTaskThreadStart,
  describeNextThreadJoin,
  describeThreadRefused,
  describeThreadStarted,
  type NewestSessionPlace,
} from "./thread-changes";

const TARGET = { id: "task-1", title: "Refund emails show the wrong currency" };
const IN_PROJECT = { ...TARGET, projectId: "storefront" };
const READY = { id: "ws-1", runnerId: "runner-1", status: "ready" } as const;

describe("thread-changes", () => {
  it("builds task thread start input reusing ready workspaces and warning when unavailable", () => {
    const reuseCases: ReadonlyArray<
      readonly [string, typeof TARGET, NewestSessionPlace, object, string | undefined]
    > = [
      [
        "joins the Task and reuses the newest Thread's ready workspace on its runner",
        IN_PROJECT,
        { workspaceId: "ws-1", workspace: READY },
        {
          prompt: "Check the mails",
          taskId: "task-1",
          projectId: "storefront",
          runnerId: "runner-1",
          workspace: { kind: "existing", workspaceId: "ws-1" },
        },
        undefined,
      ],
      [
        "names no Project for a Task with none",
        TARGET,
        { workspaceId: "ws-1", workspace: READY },
        {
          prompt: "Check the mails",
          taskId: "task-1",
          runnerId: "runner-1",
          workspace: { kind: "existing", workspaceId: "ws-1" },
        },
        undefined,
      ],
      [
        "has no workspace to reuse when the Task has no Thread yet, and says nothing",
        IN_PROJECT,
        { workspaceId: null, workspace: null },
        { prompt: "Check the mails", taskId: "task-1", projectId: "storefront" },
        undefined,
      ],
    ];
    for (const [label, target, newest, input, note] of reuseCases) {
      expect(buildTaskThreadStart("Check the mails", target, newest), label).toEqual({
        input,
        note,
      });
    }

    for (const [label, workspace] of [
      ["is not ready", { ...READY, status: "lost" as const }],
      ["cannot be found", null],
    ] as const) {
      const start = buildTaskThreadStart("Check the mails", IN_PROJECT, {
        workspaceId: "ws-1",
        workspace,
      });
      expect(start.input, label).toEqual({
        prompt: "Check the mails",
        taskId: "task-1",
        projectId: "storefront",
      });
      expect(start.note, label).toBe(
        "The workspace of its last thread is no longer available, so the new thread started without one.",
      );
    }
  });

  it("formats thread started, refused, and next-join messages", () => {
    expect(describeThreadStarted({ title: "Review PR" })).toBe('A thread started on "Review PR".');
    expect(describeThreadStarted(TARGET)).toBe(
      'A thread started on "Refund emails show the wrong cu…".',
    );

    for (const reason of ["The Task is finished", "The Task is finished."]) {
      expect(describeThreadRefused({ title: "Review PR" }, reason), reason).toBe(
        'Could not start a thread on "Review PR": The Task is finished. Your words are back in the pane.',
      );
    }

    expect(describeNextThreadJoin({ title: "Review PR" })).toBe(
      'The next thread here still joins "Review PR".',
    );
  });
});
