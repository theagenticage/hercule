/**
 * Tests `applyCleanupChange` and `describeCleanupOutcome`: how a cleanup's
 * progress moves from the first answer to its end, and the words of its
 * result.
 */
import { USED_SINCE_LOOKED_REFUSAL, type Workspace } from "@hercule/contract";
import { describe, expect, it } from "vitest";
import { buildWorkspace } from "../threads/workspaces.testing";
import type { CleanupRow, CleanupStart } from "./cleanup";
import {
  applyCleanupChange,
  describeCleanupOutcome,
  type CleanupProgress,
  type RemovalOutcome,
} from "./cleanup-progress";

const GB = 1e9;

/** Returns the canonical id the client accepts for the thing numbered `number`. */
const uuid = (number: number): string =>
  `01a06d02-7400-7000-8000-${String(number).padStart(12, "0")}`;

/** Returns the row of workspace number `number` that frees `freesGb` GB, or is unmeasured when it is `null`. */
const buildRow = (number: number, freesGb: number | null): CleanupRow => ({
  workspaceId: uuid(number),
  name: `Thread ${String(number)}`,
  sizeBytes: freesGb === null ? null : freesGb * 2 * GB,
  freesBytes: freesGb === null ? null : freesGb * GB,
  sizeText: null,
  freesText: null,
  lastUsedText: "2 weeks ago",
  measuringNote: null,
  group: "done",
  expectedLastUsedAt: null,
  unarchivedThreadIds: [],
});

/** Returns the workspace number `number` in the state `status`, with the reason `message` when it stayed. */
const buildStored = (
  number: number,
  status: Workspace["status"],
  message: string | null = null,
): Workspace => buildWorkspace({ id: uuid(number), kind: "ephemeral", status, message });

const removed: RemovalOutcome = { kind: "removed" };
const removing: RemovalOutcome = { kind: "removing" };
const refused: RemovalOutcome = { kind: "refused", message: "No.", retry: true };

const ROWS = [buildRow(1, 30), buildRow(2, 11)];
const STARTING: CleanupProgress = { kind: "starting", rows: ROWS };

/** Returns what `archiveAndRemoveWorkspaces` returns when both removals were requested. */
const requestedBoth = (archivedCount: number): CleanupStart => ({
  status: "archived",
  archivedCount,
  removal: {
    status: "started",
    results: [
      { workspaceId: uuid(1), outcome: "requested" },
      { workspaceId: uuid(2), outcome: "requested" },
    ],
  },
});

/** Returns the progress once the first answer is `start`, and fails when the cleanup is not removing. */
const answerStart = (start: CleanupStart): Extract<CleanupProgress, { kind: "removing" }> => {
  const progress = applyCleanupChange(STARTING, { kind: "startAnswered", start });
  if (progress.kind !== "removing") throw new Error(`Unexpected kind ${progress.kind}`);
  return progress;
};

describe("applyCleanupChange", () => {
  it("handles startAnswered across archive failure, requested, refused, missing message, removalUnknown, and non-starting no-op", () => {
    expect(
      applyCleanupChange(STARTING, {
        kind: "startAnswered",
        start: { status: "archiveFailed", message: "Thread 103 is working. Stop it first." },
      }),
    ).toEqual({ kind: "stopped", rows: ROWS, message: "Thread 103 is working. Stop it first." });

    const started = answerStart(requestedBoth(9));
    expect(started).toEqual({
      kind: "removing",
      rows: ROWS,
      archivedCount: 9,
      outcomes: new Map<string, RemovalOutcome>([
        [uuid(1), removing],
        [uuid(2), removing],
      ]),
      result: null,
      failureMessages: new Map(),
    });
    expect(applyCleanupChange(started, { kind: "startAnswered", start: requestedBoth(5) })).toBe(
      started,
    );

    const refusedStart = answerStart({
      status: "archived",
      archivedCount: 0,
      removal: {
        status: "started",
        results: [
          { workspaceId: uuid(1), outcome: "refused", message: USED_SINCE_LOOKED_REFUSAL },
          { workspaceId: uuid(2), outcome: "refused", message: "Stop sessions 01a0 first." },
        ],
      },
    });
    expect(refusedStart.outcomes).toEqual(
      new Map<string, RemovalOutcome>([
        [uuid(1), { kind: "refused", message: "Used since you looked.", retry: false }],
        [uuid(2), { kind: "refused", message: "Stop sessions 01a0 first.", retry: true }],
      ]),
    );

    const noMessage = answerStart({
      status: "archived",
      archivedCount: 0,
      removal: {
        status: "started",
        results: [{ workspaceId: uuid(1), outcome: "refused" }],
      },
    });
    expect(noMessage.outcomes.get(uuid(1))).toEqual({
      kind: "refused",
      message: "The machine did not say why. Try again.",
      retry: true,
    });

    const unknownStart = answerStart({
      status: "archived",
      archivedCount: 2,
      removal: { status: "removalUnknown", message: "The controller is restarting." },
    });
    expect(unknownStart.archivedCount).toBe(2);
    expect(unknownStart.outcomes).toEqual(
      new Map<string, RemovalOutcome>([
        [uuid(1), removing],
        [uuid(2), removing],
      ]),
    );
  });

  it("handles workspacesRead for deleted, disposing, ready/refused, settled result, removalUnknown errors, and no-op reads", () => {
    const partial = applyCleanupChange(answerStart(requestedBoth(0)), {
      kind: "workspacesRead",
      workspaces: [buildStored(1, "deleted"), buildStored(2, "disposing")],
    });
    expect(partial.kind === "removing" && partial.outcomes).toEqual(
      new Map<string, RemovalOutcome>([
        [uuid(1), removed],
        [uuid(2), removing],
      ]),
    );
    expect(partial.kind === "removing" && partial.result).toBeNull();

    const refusedRead = applyCleanupChange(answerStart(requestedBoth(0)), {
      kind: "workspacesRead",
      workspaces: [
        buildStored(1, "ready", "The runner refused safe removal."),
        buildStored(2, "ready"),
      ],
    });
    expect(refusedRead.kind === "removing" && refusedRead.outcomes).toEqual(
      new Map<string, RemovalOutcome>([
        [uuid(1), { kind: "refused", message: "The runner refused safe removal.", retry: true }],
        [
          uuid(2),
          { kind: "refused", message: "The machine did not say why. Try again.", retry: true },
        ],
      ]),
    );

    const settled = applyCleanupChange(answerStart(requestedBoth(9)), {
      kind: "workspacesRead",
      workspaces: [buildStored(1, "deleted"), buildStored(2, "deleted")],
    });
    expect(settled.kind === "removing" && settled.result).toEqual({
      allRemoved: true,
      text: "Archived 9 threads and removed 2 workspaces. 41 GB freed.",
    });

    const failedStart = answerStart({
      status: "archived",
      archivedCount: 0,
      removal: { status: "removalUnknown", message: "The controller is restarting." },
    });
    const failedRead = applyCleanupChange(failedStart, {
      kind: "workspacesRead",
      workspaces: [buildStored(1, "ready", "Refused last week."), buildStored(2, "deleted")],
    });
    expect(failedRead.kind === "removing" && failedRead.outcomes.get(uuid(1))).toEqual({
      kind: "refused",
      message: "The controller is restarting.",
      retry: true,
    });
    expect(failedRead.kind === "removing" && failedRead.outcomes.get(uuid(2))).toEqual(removed);

    const unchanged = answerStart(requestedBoth(0));
    expect(
      applyCleanupChange(unchanged, {
        kind: "workspacesRead",
        workspaces: [buildStored(1, "disposing"), buildStored(2, "disposing")],
      }),
    ).toBe(unchanged);
    expect(applyCleanupChange(unchanged, { kind: "workspacesRead", workspaces: [] })).toBe(
      unchanged,
    );

    const readyChange = { kind: "workspacesRead", workspaces: [buildStored(1, "ready")] } as const;
    expect(applyCleanupChange(settled, readyChange)).toBe(settled);
    expect(applyCleanupChange(STARTING, readyChange)).toBe(STARTING);
  });

  it("handles retryAsked and retryAnswered for refused rows, non-refused no-ops, success, and removalUnknown", () => {
    const buildPartlyRefused = (): Extract<CleanupProgress, { kind: "removing" }> => {
      const progress = applyCleanupChange(answerStart(requestedBoth(9)), {
        kind: "workspacesRead",
        workspaces: [
          buildStored(1, "ready", "A process had a file open."),
          buildStored(2, "deleted"),
        ],
      });
      if (progress.kind !== "removing") throw new Error("Unexpected kind");
      return progress;
    };

    const partlyRefused = buildPartlyRefused();
    expect(partlyRefused.result?.allRemoved).toBe(false);
    expect(applyCleanupChange(partlyRefused, { kind: "retryAsked", workspaceId: uuid(2) })).toBe(
      partlyRefused,
    );
    expect(applyCleanupChange(STARTING, { kind: "retryAsked", workspaceId: uuid(1) })).toBe(
      STARTING,
    );

    const asked = applyCleanupChange(partlyRefused, { kind: "retryAsked", workspaceId: uuid(1) });
    expect(asked.kind === "removing" && asked.outcomes.get(uuid(1))).toEqual(removing);
    expect(asked.kind === "removing" && asked.outcomes.get(uuid(2))).toEqual(removed);
    expect(asked.kind === "removing" && asked.result).toBeNull();

    const answered = applyCleanupChange(asked, {
      kind: "retryAnswered",
      workspaceId: uuid(1),
      removal: {
        status: "started",
        results: [{ workspaceId: uuid(1), outcome: "requested" }],
      },
    });
    const settled = applyCleanupChange(answered, {
      kind: "workspacesRead",
      workspaces: [buildStored(1, "deleted"), buildStored(2, "deleted")],
    });
    expect(answered.kind === "removing" && answered.archivedCount).toBe(9);
    expect(settled.kind === "removing" && settled.result?.text).toBe(
      "Archived 9 threads and removed 2 workspaces. 41 GB freed.",
    );

    const retryFailed = applyCleanupChange(asked, {
      kind: "retryAnswered",
      workspaceId: uuid(1),
      removal: { status: "removalUnknown", message: "The controller is restarting." },
    });
    const retrySettled = applyCleanupChange(retryFailed, {
      kind: "workspacesRead",
      workspaces: [
        buildStored(1, "ready", "A process had a file open."),
        buildStored(2, "deleted"),
      ],
    });
    expect(retrySettled.kind === "removing" && retrySettled.outcomes.get(uuid(1))).toEqual({
      kind: "refused",
      message: "The controller is restarting.",
      retry: true,
    });
  });
});

describe("describeCleanupOutcome", () => {
  const items = [buildRow(1, 30), buildRow(2, 11), buildRow(3, 5)];

  it("formats all-removed, singular, partial refusal, zero archive/size, and returns null while unsettled", () => {
    expect(
      describeCleanupOutcome(
        9,
        items.slice(0, 2),
        new Map<string, RemovalOutcome>([
          [uuid(1), removed],
          [uuid(2), removed],
        ]),
      ),
    ).toEqual({
      allRemoved: true,
      text: "Archived 9 threads and removed 2 workspaces. 41 GB freed.",
    });

    expect(
      describeCleanupOutcome(
        1,
        [buildRow(1, 2)],
        new Map<string, RemovalOutcome>([[uuid(1), removed]]),
      ),
    ).toEqual({
      allRemoved: true,
      text: "Archived 1 thread and removed 1 workspace. 2 GB freed.",
    });

    expect(
      describeCleanupOutcome(
        9,
        items,
        new Map<string, RemovalOutcome>([
          [uuid(1), removed],
          [uuid(2), refused],
          [uuid(3), refused],
        ]),
      ),
    ).toEqual({
      allRemoved: false,
      text: "Archived 9 threads. Removed 1 of 3 workspaces.",
    });

    expect(
      describeCleanupOutcome(
        1,
        [buildRow(1, 1)],
        new Map<string, RemovalOutcome>([[uuid(1), refused]]),
      ),
    ).toEqual({
      allRemoved: false,
      text: "Archived 1 thread. Removed 0 of 1 workspace.",
    });

    expect(
      describeCleanupOutcome(
        0,
        [buildRow(1, null)],
        new Map<string, RemovalOutcome>([[uuid(1), removed]]),
      )?.text,
    ).toBe("Removed 1 workspace.");
    expect(
      describeCleanupOutcome(
        0,
        [buildRow(1, 3)],
        new Map<string, RemovalOutcome>([[uuid(1), refused]]),
      )?.text,
    ).toBe("Removed 0 of 1 workspace.");

    const rows = items.slice(0, 2);
    expect(
      describeCleanupOutcome(
        2,
        rows,
        new Map<string, RemovalOutcome>([
          [uuid(1), removed],
          [uuid(2), removing],
        ]),
      ),
    ).toBeNull();
    expect(
      describeCleanupOutcome(2, rows, new Map<string, RemovalOutcome>([[uuid(1), removed]])),
    ).toBeNull();
  });
});
