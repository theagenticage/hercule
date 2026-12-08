/**
 * Tests the work in progress the Office draws.
 */
import { describe, expect, it } from "vitest";
import type { RunSummary, Session } from "@hercule/contract";
import { POSES } from "../threads/pose";
import {
  AT,
  INFRA,
  MOSS,
  OPS_PROJECT,
  WEBSHOP_PROJECT,
  buildRunner,
  buildSession,
} from "../threads/workspaces.testing";
import {
  MIXED_RUN_WORKSPACE,
  OPS_RUN_WORKSPACE,
  REQUEST,
  buildAssistantSession,
  buildRun,
  buildRunWorkspace,
  buildStepSession,
  buildTimestamp,
  listFixtureWork,
} from "./work.testing";
import { decideArrivedAt, isSessionSeated, listWork } from "./work";

const describeWork = (
  sessions: readonly Session[],
  ...rest: Parameters<typeof listFixtureWork> extends [unknown, ...infer R] ? R : never
) =>
  listFixtureWork(sessions, ...rest).map((piece) => [
    piece.kind,
    piece.id,
    piece.workers.map((worker) => [worker.session.id, worker.pose]),
  ]);

const describeEndedWork = (
  sessions: readonly Session[],
  runs: readonly RunSummary[],
  endedSince: string,
) =>
  listWork({
    sessions,
    runs,
    endedSince,
    projects: [WEBSHOP_PROJECT, OPS_PROJECT],
    workspaces: [OPS_RUN_WORKSPACE],
    resources: [INFRA],
    runners: [MOSS],
  })
    .filter((piece) => piece.endedAt !== null)
    .map((piece) => [
      piece.kind,
      piece.id,
      piece.endedAt,
      piece.workers.map((worker) => [worker.session.id, worker.pose]),
    ]);

const cove = { ...buildRunner("r-cove", "cove"), connectivity: "offline" as const };

describe("office work", () => {
  it("lists active Threads, live Runs, and live Agent sessions while excluding Done Threads, ended Runs, exited Agents, and assistants", () => {
    expect(
      describeWork(
        [
          buildSession({ id: "s-busy", status: "busy" }),
          buildSession({
            id: "s-asking",
            status: "busy",
            openRequests: [REQUEST],
            runnerId: cove.id,
          }),
          buildSession({ id: "s-idle", status: "idle" }),
          buildSession({ id: "s-asleep", status: "exited", resumable: true }),
          buildSession({ id: "s-away", status: "idle", runnerId: cove.id }),
        ],
        [],
        [MOSS, cove],
      ),
    ).toEqual([
      ["thread", "s-asking", [["s-asking", "waiting"]]],
      ["thread", "s-asleep", [["s-asleep", "asleep"]]],
      ["thread", "s-away", [["s-away", "away"]]],
      ["thread", "s-busy", [["s-busy", "working"]]],
      ["thread", "s-idle", [["s-idle", "idle"]]],
    ]);

    const done = { at: AT, by: "user" as const };
    expect(
      describeWork([
        buildSession({ id: "s-done-idle", status: "idle", done }),
        buildSession({ id: "s-done-busy", status: "busy", done }),
        buildSession({ id: "s-done-asking", status: "busy", openRequests: [REQUEST], done }),
      ]).map(([, id]) => id),
    ).toEqual(["s-done-asking"]);

    expect(
      describeWork(
        [
          buildStepSession("s-finished", "run-1", {
            status: "exited",
            createdAt: buildTimestamp(1),
          }),
          buildStepSession("s-asking", "run-1", {
            status: "busy",
            openRequests: [REQUEST],
            createdAt: buildTimestamp(3),
          }),
          buildStepSession("s-busy", "run-1", { status: "busy", createdAt: buildTimestamp(2) }),
          buildStepSession("s-offline", "run-1", {
            status: "idle",
            runnerId: cove.id,
            createdAt: buildTimestamp(4),
          }),
        ],
        [buildRun("run-1")],
        [MOSS, cove],
      ),
    ).toEqual([
      [
        "run",
        "run-1",
        [
          ["s-finished", "done"],
          ["s-busy", "working"],
          ["s-asking", "waiting"],
          ["s-offline", "away"],
        ],
      ],
    ]);

    expect(
      describeWork(
        [
          buildStepSession("s-ended-run", "run-ended", { status: "busy" }),
          buildStepSession("s-live-run", "run-live", { status: "busy" }),
        ],
        [buildRun("run-live")],
      ).map(([, id]) => id),
    ).toEqual(["run-live"]);

    expect(
      describeWork([
        buildSession({ id: "s-at-work", agentId: "a-triage", status: "idle" }),
        buildSession({ id: "s-exited", agentId: "a-triage", status: "exited", resumable: true }),
      ]),
    ).toEqual([["agent", "s-at-work", [["s-at-work", "idle"]]]]);

    expect(
      describeWork([
        buildSession({ id: "s-from-step", kind: "thread", runId: "run-1", status: "busy" }),
      ]),
    ).toEqual([["thread", "s-from-step", [["s-from-step", "working"]]]]);

    expect(describeWork([buildAssistantSession("a-wren", { status: "busy" })])).toEqual([]);
  });

  it("orders work oldest first and resolves run project membership", () => {
    expect(
      describeWork(
        [
          buildSession({ id: "s-new", status: "busy", createdAt: buildTimestamp(5) }),
          buildStepSession("s-step", "run-1", { createdAt: buildTimestamp(9) }),
          buildSession({ id: "s-old", status: "busy", createdAt: buildTimestamp(1) }),
        ],
        [buildRun("run-1", 3)],
      ).map(([, id]) => id),
    ).toEqual(["s-old", "run-1", "s-new"]);

    const work = listFixtureWork(
      [
        buildStepSession("s-ops", "run-ops", { workspaceId: OPS_RUN_WORKSPACE.id }),
        buildStepSession("s-mixed", "run-mixed", { workspaceId: MIXED_RUN_WORKSPACE.id }),
        buildStepSession("s-scratch", "run-scratch", { workspaceId: null }),
        buildStepSession("s-unknown", "run-unknown", { workspaceId: "ws-not-read-yet" }),
      ],
      ["run-ops", "run-mixed", "run-scratch", "run-unknown"].map((id) => buildRun(id)),
    );
    expect(work.map((piece) => [piece.id, piece.projectId])).toEqual([
      ["run-mixed", null],
      ["run-ops", OPS_PROJECT.id],
      ["run-scratch", null],
      ["run-unknown", null],
    ]);

    const sharedRepo = { ...INFRA, projectIds: [OPS_PROJECT.id, WEBSHOP_PROJECT.id] };
    const sharedWork = listWork({
      sessions: [buildStepSession("s-shared", "run-1", { workspaceId: "ws-shared" })],
      runs: [buildRun("run-1")],
      endedSince: null,
      projects: [WEBSHOP_PROJECT, OPS_PROJECT],
      workspaces: [buildRunWorkspace("ws-shared", [sharedRepo.id])],
      resources: [sharedRepo],
      runners: [MOSS],
    });
    expect(sharedWork.map((piece) => piece.projectId)).toEqual([WEBSHOP_PROJECT.id]);
  });

  it("determines seating by session kind/pose and arrival time by creation or reopening", () => {
    const seatedPoses = (session: Session) =>
      POSES.filter((pose) => isSessionSeated(session, pose));
    expect(seatedPoses(buildSession({ id: "s-thread" }))).toEqual(POSES);
    expect(seatedPoses(buildSession({ id: "s-done", done: { at: AT, by: "user" } }))).toEqual([
      "waiting",
    ]);
    expect(seatedPoses(buildSession({ id: "s-agent", agentId: "a-1" }))).toEqual([
      "working",
      "waiting",
      "idle",
    ]);
    expect(seatedPoses(buildStepSession("s-step", "run-1"))).toEqual([]);
    expect(seatedPoses(buildAssistantSession("s-chat"))).toEqual([]);

    expect(decideArrivedAt(buildSession({ id: "s-new", createdAt: buildTimestamp(1) }))).toBe(
      buildTimestamp(1),
    );
    expect(
      decideArrivedAt(
        buildSession({
          id: "s-reopened",
          createdAt: buildTimestamp(1),
          reopenedAt: buildTimestamp(8),
        }),
      ),
    ).toBe(buildTimestamp(8));
  });

  it("includes ended Threads, finished Runs (preferring finished over live), and exited Agents since endedSince", () => {
    const done = { at: buildTimestamp(5), by: "user" as const };
    expect(
      describeEndedWork(
        [
          buildSession({ id: "s-done", status: "idle", done }),
          buildSession({ id: "s-done-asking", status: "busy", openRequests: [REQUEST], done }),
          buildSession({ id: "s-open", status: "idle" }),
        ],
        [],
        buildTimestamp(4),
      ),
    ).toEqual([["thread", "s-done", buildTimestamp(5), [["s-done", "idle"]]]]);

    const finished: RunSummary = {
      id: "run-done",
      workflowId: "wf-review",
      workflowName: "Review",
      origin: { kind: "manual", actor: "user" },
      createdAt: buildTimestamp(0),
      status: "completed",
      startedAt: buildTimestamp(0),
      finishedAt: buildTimestamp(6),
    };
    expect(
      describeEndedWork(
        [
          buildStepSession("s-step-2", "run-done", {
            status: "exited",
            createdAt: buildTimestamp(2),
          }),
          buildStepSession("s-step-1", "run-done", {
            status: "exited",
            createdAt: buildTimestamp(1),
          }),
          buildStepSession("s-live", "run-live", { status: "busy" }),
        ],
        [finished, buildRun("run-live")],
        buildTimestamp(4),
      ),
    ).toEqual([
      [
        "run",
        "run-done",
        buildTimestamp(6),
        [
          ["s-step-1", "done"],
          ["s-step-2", "done"],
        ],
      ],
    ]);

    const live = buildRun("run-1");
    const finishedSame: RunSummary = { ...finished, id: "run-1" };
    for (const [label, runs] of [
      ["finished first", [finishedSame, live]],
      ["finished last", [live, finishedSame]],
    ] as const) {
      const work = listWork({
        sessions: [buildStepSession("s-step", "run-1", { status: "exited" })],
        runs,
        endedSince: buildTimestamp(4),
        projects: [],
        workspaces: [],
        resources: [],
        runners: [MOSS],
      });
      expect(
        work.map((piece) => [piece.id, piece.endedAt]),
        label,
      ).toEqual([["run-1", buildTimestamp(6)]]);
    }

    expect(
      describeEndedWork(
        [
          buildSession({
            id: "s-exited",
            agentId: "a-triage",
            status: "exited",
            exitedAt: buildTimestamp(7),
          }),
          buildSession({ id: "s-at-work", agentId: "a-triage", status: "busy" }),
          buildAssistantSession("a-wren", { status: "exited", exitedAt: buildTimestamp(7) }),
        ],
        [],
        buildTimestamp(4),
      ),
    ).toEqual([["agent", "s-exited", buildTimestamp(7), [["s-exited", "idle"]]]]);

    expect(
      describeEndedWork(
        [
          buildSession({
            id: "s-done",
            status: "idle",
            done: { at: buildTimestamp(3), by: "user" },
          }),
          buildSession({
            id: "s-exited",
            agentId: "a-triage",
            status: "exited",
            exitedAt: buildTimestamp(3),
          }),
        ],
        [],
        buildTimestamp(4),
      ),
    ).toEqual([]);
  });
});
