/** Tests the words of a Thread row in the pane. */
import { describe, expect, it } from "vitest";
import {
  buildApprovalRequest,
  buildDetailSession,
  buildQuestion,
  buildQuestionRequest,
} from "./task-detail.testing";
import { buildTaskThreadRow } from "./task-thread";

describe("a Thread row of the pane", () => {
  it("derives state and pose from session status, done flag, and open requests", () => {
    const stateCases = [
      ["idle", buildDetailSession("a"), null],
      ["marked Done", buildDetailSession("a", { done: true }), "Done"],
      ["running a turn", buildDetailSession("a", { status: "busy" }), "Working"],
      ["queued for a runner", buildDetailSession("a", { status: "queued" }), "Working"],
      [
        "Done but still running",
        buildDetailSession("a", { status: "busy", done: true }),
        "Working",
      ],
      [
        "asking a question",
        buildDetailSession("a", {
          status: "busy",
          openRequests: [buildQuestionRequest("r", [buildQuestion("Why")])],
        }),
        "Asks",
      ],
      [
        "waiting on an approval",
        buildDetailSession("a", { openRequests: [buildApprovalRequest("r")] }),
        "Waiting",
      ],
      [
        "holding an approval and a question",
        buildDetailSession("a", {
          openRequests: [
            buildApprovalRequest("r1"),
            buildQuestionRequest("r2", [buildQuestion("Why")]),
          ],
        }),
        "Asks",
      ],
    ] as const;
    for (const [label, session, state] of stateCases) {
      expect(buildTaskThreadRow(session).state, label).toBe(state);
    }

    const poseCases = [
      ["idle", buildDetailSession("a"), "idle"],
      ["marked Done", buildDetailSession("a", { done: true }), "idle"],
      ["running a turn", buildDetailSession("a", { status: "busy" }), "working"],
      [
        "waiting on an approval",
        buildDetailSession("a", { openRequests: [buildApprovalRequest("r")] }),
        "waiting",
      ],
      [
        "asking a question",
        buildDetailSession("a", {
          openRequests: [buildQuestionRequest("r", [buildQuestion("Why")])],
        }),
        "waiting",
      ],
    ] as const;
    for (const [label, session, pose] of poseCases) {
      expect(buildTaskThreadRow(session).pose, label).toBe(pose);
    }
  });

  it("picks row label from role or title and gates moving to a new Task by session kind", () => {
    const labelCases = [
      ["has a role", "  review ", "Review PR", "review"],
      ["has no role", null, "Review PR", "Review PR"],
      ["has a blank role", "  ", "Review PR", "Review PR"],
    ] as const;
    for (const [label, role, title, expected] of labelCases) {
      expect(buildTaskThreadRow(buildDetailSession("a", { role, title })).label, label).toBe(
        expected,
      );
    }

    const kindCases = [
      ["thread", true],
      ["agent", false],
      ["run", false],
      ["assistant", false],
    ] as const;
    for (const [kind, canMove] of kindCases) {
      expect(buildTaskThreadRow(buildDetailSession("a", { kind })).canMoveToNewTask, kind).toBe(
        canMove,
      );
    }
  });
});
