/**
 * Tests `task.reportStage` through the Task service on real rows: each outcome
 * of the table in spec 09 ("Stage reports") and the order they are checked in,
 * who may report, what a moved report writes, and how other stage writes treat
 * the cause a report leaves.
 *
 * The lead is set directly on the Task row: how a lead is elected is tested
 * with the lead rules.
 */
import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/sql/SqlClient";
import type { TaskStage } from "@hercule/contract";
import { CurrentActor, type Actor } from "../actor";
import { mintUuid, uuidFromString, uuidToString, withTransaction } from "../db";
import { readEventsOfKind } from "../events/testing";
import { TaskService } from "./index";
import {
  A_MINUTE,
  arrange,
  arrangeConnection,
  createTaskLinking,
  pr,
  run,
  setLifecycle,
} from "./testing";

const sessionActor = (sessionId: string): Actor =>
  ({
    _tag: "session",
    sessionId,
    profileId: "0199e0e7-0003-7000-8000-000000000000",
    grants: ["task.update"],
    profileGrants: ["task.update"],
    assistantId: null,
    agentId: null,
  }) as unknown as Actor;

const RUN: Actor = {
  _tag: "run",
  runId: "0199e0e7-0004-7000-8000-000000000000",
  stepId: "move",
  workflowId: null,
};

/** The Thread that leads the Task of a story, and a helper Agent session on it. */
interface Cast {
  readonly taskId: string;
  readonly lead: string;
  readonly helper: string;
}

const insertSession = (
  id: string,
  kind: "thread" | "agent",
  title: string,
  taskId: string | null,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* withTransaction(
      sql,
      sql`
      INSERT INTO sessions (id, agent_id, permission_profile_id, provider_account_id, runner_id,
                            requested_access_mode, access_mode, spec, title, status, created_at,
                            last_activity_at, task_id, harness_id)
      VALUES (${uuidFromString(id)}, ${kind === "agent" ? mintUuid() : null}, randomblob(16), randomblob(16), randomblob(16),
              'approval-required', 'approval-required', '{}', ${title}, 'idle',
              '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z',
              ${taskId === null ? null : uuidFromString(taskId)}, 'test/test')`,
    );
  });

/** Creates a Task at `stage` that links `refs`, led by a Thread called "Pricing research". */
const arrangeLedTask = (stage: TaskStage, ...refs: ReadonlyArray<ReturnType<typeof pr>>) =>
  Effect.gen(function* () {
    yield* TestClock.adjust(A_MINUTE);
    const tasks = yield* TaskService;
    const sql = yield* SqlClient.SqlClient;
    const task = yield* tasks.create({
      title: `At ${stage}`,
      description: "",
      stage,
      provenance: refs.map((ref) => ({ ref })),
    });
    const lead = mintUuid();
    const helper = mintUuid();
    const leadId = uuidToString(lead);
    const helperId = uuidToString(helper);
    yield* insertSession(leadId, "thread", "Pricing research", task.id);
    yield* insertSession(helperId, "agent", "Helper", task.id);
    yield* withTransaction(
      sql,
      sql`UPDATE tasks SET lead_session_id = ${lead} WHERE id = ${uuidFromString(task.id)}`,
    );
    return { taskId: task.id, lead: leadId, helper: helperId } satisfies Cast;
  });

const report = (by: string, stage: TaskStage) =>
  Effect.gen(function* () {
    yield* TestClock.adjust(A_MINUTE);
    const tasks = yield* TaskService;
    return yield* tasks
      .reportStage({ stage })
      .pipe(Effect.provideService(CurrentActor, sessionActor(by)));
  });

/** Returns the code and message of the API error a refused call fails with. */
const readRefusal = (error: unknown) =>
  (error as { readonly error: { readonly code: string; readonly message: string } }).error;

/** Writes a stage as a person does, by `task.update`. */
const drag = (taskId: string, stage: TaskStage) =>
  Effect.gen(function* () {
    yield* TestClock.adjust(A_MINUTE);
    const tasks = yield* TaskService;
    yield* tasks.update({ taskId, stage });
  });

/** Sends the stage write a workflow sends when a fact arrives. */
const deliverFact = (taskId: string, factId: number, stage: TaskStage) =>
  Effect.gen(function* () {
    yield* TestClock.adjust(A_MINUTE);
    const tasks = yield* TaskService;
    yield* tasks
      .update({ taskId, stage, stageFactId: factId })
      .pipe(Effect.provideService(CurrentActor, RUN));
  });

interface Row {
  readonly stage: string;
  readonly fence: number;
  readonly causeFact: number | null;
  readonly causeSession: string | null;
  readonly stageRevision: number;
}

const readRow = (taskId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* sql<{
      readonly stage: string;
      readonly stage_fact_fence: number;
      readonly stage_cause_fact_id: number | null;
      readonly stage_cause_session_id: Uint8Array | null;
      readonly stage_revision: number;
    }>`SELECT stage, stage_fact_fence, stage_cause_fact_id, stage_cause_session_id, stage_revision
       FROM tasks WHERE id = ${uuidFromString(taskId)}`;
    return {
      stage: row!.stage,
      fence: row!.stage_fact_fence,
      causeFact: row!.stage_cause_fact_id,
      causeSession:
        row!.stage_cause_session_id === null ? null : uuidToString(row!.stage_cause_session_id),
      stageRevision: row!.stage_revision,
    } satisfies Row;
  });

const readAudit = Effect.map(readEventsOfKind("task.stageReported"), (events) =>
  events.map((event) => event.payload),
);

/** A Task at `stage` whose open pull request has put it there by a fact. */
const arrangeFactPlacedTask = (stage: TaskStage) =>
  Effect.gen(function* () {
    yield* arrangeConnection;
    yield* arrange({ ref: pr(1), lifecycle: "open", identifier: "#1" });
    const cast = yield* arrangeLedTask("planned", pr(1)); // the link writes fact 1
    yield* deliverFact(cast.taskId, 1, stage);
    return cast;
  });

describe("task.reportStage", () => {
  describe("the outcome table", () => {
    it("handles moved, finished, and already outcomes", async () => {
      const result = await run(
        Effect.gen(function* () {
          const moving = yield* arrangeLedTask("exploring");
          const moved = yield* report(moving.lead, "planned");
          const movedRow = yield* readRow(moving.taskId);

          const done = yield* arrangeLedTask("done");
          const finished = yield* report(done.lead, "planned");

          const same = yield* arrangeLedTask("planned");
          const already = yield* report(same.lead, "planned");
          return { moved, movedRow, finished, already };
        }),
      );
      expect(result.moved).toEqual({ outcome: "moved", message: "Moved to Planned." });
      expect(result.movedRow.stage).toBe("planned");
      expect(result.finished).toEqual({
        outcome: "finished",
        message: "Kept at Done: the Task is finished.",
      });
      expect(result.already).toEqual({ outcome: "already", message: "Already at Planned." });
    });

    it("handles fact-placed cards, voided facts, abandoned links, and open-links gating Landed", async () => {
      const factKept = await run(
        Effect.gen(function* () {
          const cast = yield* arrangeFactPlacedTask("in-review");
          const answer = yield* report(cast.lead, "building");
          return { answer, row: yield* readRow(cast.taskId) };
        }),
      );
      expect(factKept.answer.outcome).toBe("fact");
      expect(factKept.answer.message).toContain("Kept at In review");
      expect(factKept.row.stage).toBe("in-review");

      const voidedFact = await run(
        Effect.gen(function* () {
          const cast = yield* arrangeFactPlacedTask("in-review");
          yield* arrange({ ref: pr(2), lifecycle: "open", identifier: "#2" });
          const tasks = yield* TaskService;
          yield* tasks.linkEntity({ id: cast.taskId, ref: pr(2) });
          yield* tasks.unlinkEntity({ id: cast.taskId, ref: pr(1) });
          const answer = yield* report(cast.lead, "building");
          return { answer, row: yield* readRow(cast.taskId) };
        }),
      );
      expect(voidedFact.answer.outcome).toBe("moved");
      expect(voidedFact.row).toMatchObject({ stage: "building", causeFact: null });

      const closedUnmerged = await run(
        Effect.gen(function* () {
          const cast = yield* arrangeFactPlacedTask("in-review");
          const sql = yield* SqlClient.SqlClient;
          yield* withTransaction(sql, setLifecycle(pr(1), "abandoned"));
          const answer = yield* report(cast.lead, "building");
          return { answer, row: yield* readRow(cast.taskId) };
        }),
      );
      expect(closedUnmerged.answer.outcome).toBe("moved");
      expect(closedUnmerged.row.stage).toBe("building");

      const landedGating = await run(
        Effect.gen(function* () {
          yield* arrangeConnection;
          yield* arrange({ ref: pr(1), lifecycle: "open", identifier: "#1" });
          const cast = yield* arrangeLedTask("building", pr(1));
          const blocked = yield* report(cast.lead, "landed");
          const sql = yield* SqlClient.SqlClient;
          yield* withTransaction(sql, setLifecycle(pr(1), "completed"));
          const allowed = yield* report(cast.lead, "landed");
          return { blocked: blocked.outcome, allowed: allowed.outcome };
        }),
      );
      expect(landedGating).toEqual({ blocked: "open-links", allowed: "moved" });
    });
  });

  describe("the order the rules are checked in", () => {
    it("checks fact before open-links and repeat, and checks repeat against the Task's claim across leads", async () => {
      const factOverOpen = await run(
        Effect.gen(function* () {
          const cast = yield* arrangeFactPlacedTask("in-review");
          return yield* report(cast.lead, "landed");
        }),
      );
      expect(factOverOpen.outcome).toBe("fact");

      const factOverRepeat = await run(
        Effect.gen(function* () {
          yield* arrangeConnection;
          yield* arrange({ ref: pr(1), lifecycle: "open", identifier: "#1" });
          const cast = yield* arrangeLedTask("exploring", pr(1));
          yield* report(cast.lead, "building");
          yield* deliverFact(cast.taskId, 1, "in-review");
          const answer = yield* report(cast.lead, "building");
          return { outcome: answer.outcome, row: yield* readRow(cast.taskId) };
        }),
      );
      expect(factOverRepeat.outcome).toBe("fact");
      expect(factOverRepeat.row).toMatchObject({ stage: "in-review", causeFact: 1 });

      const repeatRules = await run(
        Effect.gen(function* () {
          const cast = yield* arrangeLedTask("exploring");
          yield* report(cast.lead, "planned");
          yield* drag(cast.taskId, "building");
          const repeat = yield* report(cast.lead, "planned");
          const afterRepeat = (yield* readRow(cast.taskId)).stage;

          // A new lead takes over and repeats the old lead's claim.
          const sql = yield* SqlClient.SqlClient;
          const successor = mintUuid();
          yield* insertSession(uuidToString(successor), "thread", "Successor", cast.taskId);
          yield* withTransaction(
            sql,
            sql`UPDATE tasks SET lead_session_id = ${successor}
                WHERE id = ${uuidFromString(cast.taskId)}`,
          );
          const successorRepeat = yield* report(uuidToString(successor), "planned");
          const different = yield* report(uuidToString(successor), "exploring");
          return {
            repeat: repeat.outcome,
            afterRepeat,
            successorRepeat: successorRepeat.outcome,
            different: different.outcome,
          };
        }),
      );
      expect(repeatRules).toEqual({
        repeat: "repeat",
        afterRepeat: "building",
        successorRepeat: "repeat",
        different: "moved",
      });
    });
  });

  describe("a refused report leaves the claim as it was", () => {
    it("retries afresh after fact/open-links clear, preserves prior claim on refusal, and clears prior claim after fact", async () => {
      const afterAbandon = await run(
        Effect.gen(function* () {
          const cast = yield* arrangeFactPlacedTask("in-review");
          const refused = yield* report(cast.lead, "building");
          const sql = yield* SqlClient.SqlClient;
          yield* withTransaction(sql, setLifecycle(pr(1), "abandoned"));
          const retried = yield* report(cast.lead, "building");
          return {
            refused: refused.outcome,
            retried: retried.outcome,
            row: yield* readRow(cast.taskId),
          };
        }),
      );
      expect(afterAbandon).toMatchObject({
        refused: "fact",
        retried: "moved",
        row: { stage: "building" },
      });

      const keepPriorClaim = await run(
        Effect.gen(function* () {
          yield* arrangeConnection;
          yield* arrange({ ref: pr(1), lifecycle: "open", identifier: "#1" });
          const cast = yield* arrangeLedTask("exploring", pr(1));
          yield* report(cast.lead, "planned");
          yield* drag(cast.taskId, "building");
          const refused = yield* report(cast.lead, "landed");
          const repeated = yield* report(cast.lead, "planned");
          return {
            refused: refused.outcome,
            repeated: repeated.outcome,
            row: yield* readRow(cast.taskId),
          };
        }),
      );
      expect(keepPriorClaim).toMatchObject({
        refused: "open-links",
        repeated: "repeat",
        row: { stage: "building" },
      });

      const factClearsOlderClaim = await run(
        Effect.gen(function* () {
          yield* arrangeConnection;
          yield* arrange({ ref: pr(1), lifecycle: "open", identifier: "#1" });
          const cast = yield* arrangeLedTask("exploring", pr(1));
          yield* report(cast.lead, "building");
          yield* deliverFact(cast.taskId, 1, "in-review");
          const refused = yield* report(cast.lead, "planned");
          const sql = yield* SqlClient.SqlClient;
          yield* withTransaction(sql, setLifecycle(pr(1), "abandoned"));
          const retried = yield* report(cast.lead, "building");
          return {
            refused: refused.outcome,
            retried: retried.outcome,
            row: yield* readRow(cast.taskId),
          };
        }),
      );
      expect(factClearsOlderClaim).toMatchObject({
        refused: "fact",
        retried: "moved",
        row: { stage: "building" },
      });

      const afterUnlink = await run(
        Effect.gen(function* () {
          yield* arrangeConnection;
          yield* arrange({ ref: pr(1), lifecycle: "open", identifier: "#1" });
          const cast = yield* arrangeLedTask("building", pr(1));
          const refused = yield* report(cast.lead, "landed");
          const tasks = yield* TaskService;
          yield* tasks.unlinkEntity({ id: cast.taskId, ref: pr(1) });
          const retried = yield* report(cast.lead, "landed");
          return {
            refused: refused.outcome,
            retried: retried.outcome,
            row: yield* readRow(cast.taskId),
          };
        }),
      );
      expect(afterUnlink).toMatchObject({
        refused: "open-links",
        retried: "moved",
        row: { stage: "landed" },
      });
    });
  });

  describe("who may report", () => {
    it("refuses helper, user, loose session, deleted Task, and Task with no lead, writing nothing", async () => {
      const result = await run(
        Effect.gen(function* () {
          const tasks = yield* TaskService;
          const sql = yield* SqlClient.SqlClient;

          const cast = yield* arrangeLedTask("exploring");
          const helperErr = yield* Effect.flip(report(cast.helper, "planned"));
          const userErr = yield* Effect.flip(tasks.reportStage({ stage: "planned" }));

          const loose = uuidToString(mintUuid());
          yield* insertSession(loose, "thread", "Loose", null);
          const looseErr = yield* Effect.flip(report(loose, "planned"));

          const deletedCast = yield* arrangeLedTask("exploring");
          yield* withTransaction(
            sql,
            sql`UPDATE tasks SET deleted_at = '2026-10-14T10:00:00.000Z'
                WHERE id = ${uuidFromString(deletedCast.taskId)}`,
          );
          const deletedErr = yield* Effect.flip(report(deletedCast.lead, "planned"));

          const noLeadCast = yield* arrangeLedTask("exploring");
          yield* withTransaction(
            sql,
            sql`UPDATE tasks SET lead_session_id = NULL WHERE id = ${uuidFromString(noLeadCast.taskId)}`,
          );
          const noLeadErr = yield* Effect.flip(report(noLeadCast.helper, "planned"));

          const claims = yield* sql`SELECT 1 FROM task_stage_reports`;
          return {
            helperErr,
            userErr,
            looseErr,
            deletedErr,
            noLeadErr,
            claims: claims.length,
            audit: yield* readAudit,
          };
        }),
      );
      expect(readRefusal(result.helperErr)).toMatchObject({
        code: "invalid_state",
        message:
          "Only the Thread that leads this Task reports its stage: “Pricing research”. Tell it what you found instead.",
      });
      expect(readRefusal(result.userErr)).toMatchObject({
        code: "invalid_state",
        message:
          "Only an agent session reports a stage. To move a card yourself, use `hercule task move`.",
      });
      expect(readRefusal(result.looseErr).code).toBe("invalid_state");
      expect(readRefusal(result.looseErr).message).toContain("on no Task");
      expect(readRefusal(result.deletedErr).code).toBe("invalid_state");
      expect(readRefusal(result.deletedErr).message).toContain("was deleted");
      expect(readRefusal(result.deletedErr).message).not.toContain("on no Task");
      expect(readRefusal(result.noLeadErr).message).toContain("No Thread leads this Task");
      expect(result.claims).toBe(0);
      expect(result.audit).toEqual([]);
    });
  });

  describe("what a moved report writes", () => {
    it("leaves the fence, sets the report cause, raises stage revision, appends rank, announces once, and replaces previous claim", async () => {
      const result = await run(
        Effect.gen(function* () {
          yield* arrangeConnection;
          yield* arrange({ ref: pr(1), lifecycle: "open", identifier: "#1" });
          const cast = yield* arrangeLedTask("planned", pr(1));
          yield* deliverFact(cast.taskId, 1, "in-review"); // fence 1, cause fact 1
          yield* drag(cast.taskId, "planned");
          const sql = yield* SqlClient.SqlClient;
          const other = yield* createTaskLinking("Neighbour");
          yield* withTransaction(
            sql,
            sql`UPDATE tasks SET stage = 'building', board_rank = 'zzz'
                WHERE id = ${uuidFromString(other.id)}`,
          );
          const before = yield* readRow(cast.taskId);
          const updatesBefore = (yield* readEventsOfKind("task.updated")).length;
          yield* report(cast.lead, "building");
          const after = yield* readRow(cast.taskId);
          const updates = (yield* readEventsOfKind("task.updated")).slice(updatesBefore);
          const [ranks] = yield* sql<{ readonly last: number }>`
            SELECT board_rank = (SELECT max(board_rank) FROM tasks WHERE stage = 'building') AS last
            FROM tasks WHERE id = ${uuidFromString(cast.taskId)}`;
          yield* report(cast.lead, "in-review");
          const claimRows = yield* sql<{ readonly stage: string }>`
            SELECT stage FROM task_stage_reports`;
          return { before, after, updates, last: ranks!.last, lead: cast.lead, claimRows };
        }),
      );
      expect(result.after.stage).toBe("building");
      expect(result.after.fence).toBe(result.before.fence);
      expect(result.after.causeFact).toBeNull();
      expect(result.after.causeSession).toBe(result.lead);
      expect(result.after.stageRevision).toBe(result.before.stageRevision + 1);
      expect(result.last).toBe(1);
      expect(result.updates).toHaveLength(1);
      expect(result.updates[0]!.actor).toBe(`session:${result.lead}`);
      expect(result.claimRows.map((row) => row.stage)).toEqual(["in-review"]);
    });
  });

  describe("how other writes treat a report's cause", () => {
    it("clears report cause on newer fact, agreeing fact, drag, move, or same-stage drag, and keeps it when a fact is fenced", async () => {
      const factClears = await run(
        Effect.gen(function* () {
          yield* arrangeConnection;
          yield* arrange({ ref: pr(1), lifecycle: "open", identifier: "#1" });
          const moved = yield* arrangeLedTask("exploring", pr(1));
          yield* report(moved.lead, "building");
          yield* deliverFact(moved.taskId, 1, "in-review");

          const agreed = yield* arrangeLedTask("exploring", pr(1));
          yield* report(agreed.lead, "in-review");
          yield* deliverFact(agreed.taskId, 2, "in-review");
          const afterAgree = yield* report(agreed.lead, "building");

          const fenced = yield* arrangeLedTask("exploring", pr(1));
          yield* report(fenced.lead, "in-review");
          yield* drag(fenced.taskId, "in-review");
          yield* report(fenced.lead, "planned");
          yield* deliverFact(fenced.taskId, 3, "planned");

          return {
            movedRow: yield* readRow(moved.taskId),
            agreedRow: yield* readRow(agreed.taskId),
            afterAgree: afterAgree.outcome,
            fencedRow: yield* readRow(fenced.taskId),
          };
        }),
      );
      expect(factClears.movedRow).toMatchObject({
        stage: "in-review",
        causeFact: 1,
        causeSession: null,
      });
      expect(factClears.agreedRow).toMatchObject({
        stage: "in-review",
        causeFact: 2,
        causeSession: null,
      });
      expect(factClears.afterAgree).toBe("fact");
      expect(factClears.fencedRow.causeSession).not.toBeNull();
      expect(factClears.fencedRow.causeFact).toBeNull();

      const dragClears = await run(
        Effect.gen(function* () {
          const tasks = yield* TaskService;
          const cast = yield* arrangeLedTask("exploring");
          yield* report(cast.lead, "planned");
          const reported = yield* readRow(cast.taskId);
          yield* drag(cast.taskId, "building");
          const updated = yield* readRow(cast.taskId);
          yield* report(cast.lead, "exploring");
          const reportedAgain = yield* readRow(cast.taskId);
          yield* tasks.move({ id: cast.taskId, stage: "planned" });
          const moved = yield* readRow(cast.taskId);
          yield* report(cast.lead, "exploring");
          yield* drag(cast.taskId, "exploring");
          const sameStageDrag = yield* readRow(cast.taskId);
          return { reported, updated, reportedAgain, moved, sameStageDrag };
        }),
      );
      expect(dragClears.reported.causeSession).not.toBeNull();
      expect(dragClears.updated.causeSession).toBeNull();
      expect(dragClears.reportedAgain.causeSession).not.toBeNull();
      expect(dragClears.moved.causeSession).toBeNull();
      expect(dragClears.sameStageDrag.causeSession).toBeNull();
    });
  });

  describe("the audit entry", () => {
    it("records every outcome (moved, repeat, finished, already, fact, open-links) with ids and words only", async () => {
      const result = await run(
        Effect.gen(function* () {
          yield* arrangeConnection;
          yield* arrange({ ref: pr(1), lifecycle: "open", identifier: "#1" });
          const cast = yield* arrangeLedTask("exploring");
          yield* report(cast.lead, "planned"); // moved
          yield* report(cast.lead, "planned"); // repeat
          yield* report(cast.lead, "building"); // moved
          yield* report(cast.lead, "building"); // repeat
          yield* drag(cast.taskId, "exploring");
          yield* report(cast.lead, "planned"); // moved again
          yield* drag(cast.taskId, "done");
          yield* report(cast.lead, "landed"); // finished

          const already = yield* arrangeLedTask("planned");
          yield* report(already.lead, "planned");
          const fact = yield* arrangeLedTask("planned", pr(1));
          yield* deliverFact(fact.taskId, 1, "in-review");
          yield* report(fact.lead, "building");
          const open = yield* arrangeLedTask("building", pr(1));
          yield* report(open.lead, "landed");

          return { audit: yield* readAudit, lead: cast.lead, taskId: cast.taskId };
        }),
      );
      expect(result.audit.map((entry) => entry["outcome"])).toEqual([
        "moved",
        "repeat",
        "moved",
        "repeat",
        "moved",
        "finished",
        "already",
        "fact",
        "open-links",
      ]);
      expect(result.audit[0]).toEqual({
        taskId: result.taskId,
        sessionId: result.lead,
        stage: "planned",
        outcome: "moved",
      });
    });
  });
});
