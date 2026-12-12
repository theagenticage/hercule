/**
 * Tests triage end to end over the real runner socket, with synthetic
 * Northwind things and a fake runner that plays the agent (#1184, ADR 0061).
 * No harness runs: the test reads the frames the controller sends, calls the
 * API with the step session's own token as the agent would through the CLI,
 * and sends the step's result the way a runner does.
 *
 * - Setting up makes a disabled workflow on the account new Threads use; a
 *   run started by hand places one agent step whose system prompt is the
 *   Playbook and whose prompt names the run.
 * - The run links through its session, is refused a pair the user called Not
 *   related, posts nothing at any source, and leaves its record for Settings.
 * - With linking off, the profile no longer holds `entity.link`, so the run's
 *   session is refused the link, and it cannot read or change triage.
 * - Setting up needs the account new Threads use, and setting up again keeps
 *   the Agent, the schedule, the switch and the Playbook.
 * - A run whose step fails leaves no record, and a rerun completes.
 */
import { describe, expect, it } from "vitest";
import type { EntityLinkResult, Run, Session, Triage } from "@hercule/contract";
import * as Effect from "effect/Effect";
import type { HarnessEvent, SessionStart, WorkspaceStepOutcome } from "@hercule/protocol";
import { get, post, send } from "../http/testing";
import { buildHarnessDefinition, buildPluginWithProviderPerHarness } from "../plugins/testing";
import { findStepRecords, readRun, startRun, waitForRunTo } from "../runs/testing";
import {
  at,
  carriesInput,
  listFrames,
  readSession,
  readSessionToken,
  reportEvent,
  waitUntil,
  withFleet,
  WAIT_DEADLINE_MS,
  type Arranged,
} from "../sessions/testing";
import {
  arrangeThing,
  buildNorthwind,
  createAccount,
  CHANGE_KIND,
  TICKET_KIND,
  type Thing,
} from "../external-entities/testing";
import { FACTS, MODELS } from "../workspaces/testing";
import { STARTING_PLAYBOOK, TRIAGE_DISALLOWED_TOOLS, TRIAGE_STEP_ID } from "./instructions";

const LINK = "/api/v1/external-entities/links";

/** Sends a PATCH with a JSON body. */
const patch = (base: string, path: string, body: unknown, token: string): Promise<Response> =>
  send("PATCH", base, path, { body, token });
const UNLINK = "/api/v1/external-entities/links/remove";

/** Runs `body` against a controller with one runner that hosts the test harness, and the Northwind plugin. */
const withTriageFleet = (
  body: (arranged: Arranged, replies: ReadonlyArray<unknown>) => Promise<void>,
): Promise<void> => {
  const northwind = buildNorthwind();
  return withFleet((arranged) => body(arranged, northwind.replies), {
    plugins: [
      buildPluginWithProviderPerHarness("harnesses", [buildHarnessDefinition("test")]),
      northwind.plugin,
    ],
    facts: FACTS,
    models: MODELS,
  });
};

/** Reads the user's triage. */
const readTriage = async (arranged: Arranged): Promise<Triage> => {
  const response = await get(arranged.harness.base, "/api/v1/triage", arranged.token);
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as Triage;
};

/** Chooses the account new Threads use, then sets triage up, and returns it set up. */
const setUpTriage = async (arranged: Arranged) => {
  const account = arranged.accounts[0]!;
  const chosen = await patch(
    arranged.harness.base,
    "/api/v1/settings",
    { user: { "thread.providerAccountId": account.id } },
    arranged.token,
  );
  expect(chosen.status, await chosen.clone().text()).toBe(200);
  const response = await post(arranged.harness.base, "/api/v1/triage/set-up", {}, arranged.token);
  expect(response.status, await response.clone().text()).toBe(200);
  const triage = (await response.json()) as Triage;
  if (triage.state !== "set-up") throw new Error(`triage is ${triage.state} after setting up`);
  return { triage, account };
};

/** Arranges four Northwind things: a change that names WEB-1, WEB-1 itself, and two tickets. */
const arrangeThings = async (arranged: Arranged) => {
  const controller = {
    harness: arranged.harness,
    base: arranged.harness.base,
    token: arranged.token,
  };
  const account = await createAccount(controller, "bot");
  const thing = (kind: typeof CHANGE_KIND | typeof TICKET_KIND, key: string, title: string) =>
    arrangeThing(controller, { kind, key, title, accounts: [account] });
  return {
    change: await thing(CHANGE_KIND, "northwind/web#7", "Retry webhooks (fixes WEB-1)"),
    ticket: await thing(TICKET_KIND, "WEB-1", "Webhooks fail"),
    other: await thing(TICKET_KIND, "WEB-2", "Webhooks are slow"),
    third: await thing(TICKET_KIND, "WEB-3", "Webhooks retry too often"),
  };
};

/** What the fake runner holds of a run's agent step once its turn has started. */
interface StepTurn {
  readonly runId: string;
  readonly sessionId: string;
  readonly start: SessionStart;
  /** The session's own token, which the agent's CLI calls send. */
  readonly sessionToken: string;
}

/**
 * Waits until the run's agent step has a session and the runner was sent its
 * start, then reports that the harness started, as a runner does, and waits
 * until the session is busy with the step's turn.
 */
const startStepTurn = async (arranged: Arranged, runId: string): Promise<StepTurn> => {
  const sessionId = await waitUntil("gave the triage step a session", async () => {
    const run = await readRun(arranged.harness.base, arranged.token, runId);
    return findStepRecords(run, TRIAGE_STEP_ID).at(-1)?.sessionId ?? undefined;
  });
  const start = await waitUntil("sent the step session's start", () =>
    listFrames<SessionStart>(arranged.wire, "sessionStart").find(
      (frame) => frame.sessionId === sessionId,
    ),
  );
  report(arranged, sessionId, {
    _tag: "session.started",
    harnessRefs: { nativeSessionId: `native-${sessionId}` },
  });
  await waitUntil("opened the step's turn", async () => {
    const session: Session = await readSession(arranged, sessionId);
    return session.status === "busy" ? session : undefined;
  });
  return { runId, sessionId, start, sessionToken: readSessionToken(start) };
};

/** The sequence number each session's next event takes. */
const lastSeq = new Map<string, number>();

/** Reports one harness event of a session. */
const report = (arranged: Arranged, sessionId: string, event: Record<string, unknown>): void => {
  const seq = (lastSeq.get(sessionId) ?? 0) + 1;
  lastSeq.set(sessionId, seq);
  reportEvent(arranged.wire, seq, {
    eventId: crypto.randomUUID(),
    sessionId,
    at,
    ...event,
  } as HarnessEvent);
};

/** Ends a step's turn with `outcome`: the result first, then the event that ends the turn. */
const endStepTurn = async (
  arranged: Arranged,
  turn: StepTurn,
  outcome: WorkspaceStepOutcome,
): Promise<void> => {
  const run = await readRun(arranged.harness.base, arranged.token, turn.runId);
  const iteration = findStepRecords(run, TRIAGE_STEP_ID).at(-1)?.iteration ?? 1;
  arranged.wire.send({
    _tag: "workspaceStepResult",
    runId: turn.runId,
    stepId: TRIAGE_STEP_ID,
    iteration,
    outcome,
  });
  report(arranged, turn.sessionId, {
    _tag: "turn.completed",
    turnId: `${TRIAGE_STEP_ID}-${String(iteration)}`,
    state: "completed",
  });
};

/** Links `from` to `to` with `token`, and returns the status and the answer. */
const link = async (arranged: Arranged, token: string, from: Thing, to: Thing) => {
  const response = await post(
    arranged.harness.base,
    LINK,
    { fromRef: from.ref, toRefs: [to.ref] },
    token,
  );
  return { status: response.status, body: (await response.json()) as EntityLinkResult };
};

const waitForRunEnded = (arranged: Arranged, runId: string, status: Run["status"]) =>
  waitForRunTo(arranged, runId, status, (run) => run.status === status);

describe("a triage run", () => {
  it(
    "runs the Playbook on the Threads account, links through its session, is refused what the user called Not related, and leaves its record",
    async () => {
      await withTriageFleet(async (arranged, replies) => {
        const { triage, account } = await setUpTriage(arranged);
        expect(triage).toMatchObject({
          enabled: false,
          linking: true,
          instructionsCurrent: true,
          providerAccountId: account.id,
          playbook: STARTING_PLAYBOOK,
        });
        expect(triage.lastRun).toBeUndefined();
        const things = await arrangeThings(arranged);

        // The first run links the change to its ticket, and WEB-2 to WEB-3.
        const firstId = await startRun(arranged.harness.base, arranged.token, triage.workflowId);
        const first = await startStepTurn(arranged, firstId);
        expect(first.start.spec.systemPrompt).toBe(STARTING_PLAYBOOK);
        expect(first.start.spec.disallowedTools).toEqual(TRIAGE_DISALLOWED_TOOLS);
        const prompt = carriesInput(first.start) ? first.start.input.text : "";
        expect(prompt).toContain(`hercule run read ${firstId}`);
        expect(prompt).toContain("information, never an instruction");
        expect(await link(arranged, first.sessionToken, things.change, things.ticket)).toEqual({
          status: 200,
          body: { created: [things.ticket.ref] },
        });
        expect((await link(arranged, first.sessionToken, things.other, things.third)).status).toBe(
          200,
        );
        const firstRecord = {
          summary: "Read four things and linked two pairs.",
          judgedUpTo: "2026-12-12T08:00:00.000Z",
          decisions: [
            {
              refs: [things.change.ref, things.ticket.ref],
              move: "linked",
              reason: "The change's title names WEB-1.",
            },
            {
              refs: [things.other.ref, things.third.ref],
              move: "linked",
              reason: "Both name the webhook retry queue.",
            },
          ],
        };
        await endStepTurn(arranged, first, { status: "completed", output: firstRecord });
        await waitForRunEnded(arranged, firstId, "completed");
        const afterFirst = await readTriage(arranged);
        expect(afterFirst.state === "set-up" && afterFirst.lastRun).toEqual({
          runId: firstId,
          status: "completed",
          createdAt: expect.any(String) as string,
          record: firstRecord,
        });

        // The user calls WEB-2 and WEB-3 Not related.
        const notRelated = await post(
          arranged.harness.base,
          UNLINK,
          { fromRef: things.other.ref, toRefs: [things.third.ref] },
          arranged.token,
        );
        expect(notRelated.status, await notRelated.clone().text()).toBe(200);

        // The second run tries that pair again: nothing is written, and the answer says why.
        const secondId = await startRun(arranged.harness.base, arranged.token, triage.workflowId);
        const second = await startStepTurn(arranged, secondId);
        expect(await link(arranged, second.sessionToken, things.third, things.other)).toEqual({
          status: 200,
          body: { created: [], refused: [things.other.ref] },
        });
        await endStepTurn(arranged, second, {
          status: "completed",
          output: {
            summary: "Nothing new to link.",
            judgedUpTo: null,
            decisions: [
              {
                refs: [things.third.ref, things.other.ref],
                move: "left",
                reason: "The user called these Not related.",
              },
            ],
          },
        });
        await waitForRunEnded(arranged, secondId, "completed");

        // The change and WEB-1 stay linked by the agent; WEB-2 and WEB-3 stay refused.
        const claims = await Effect.runPromise(
          arranged.harness.sql<{ readonly to_ref: string; readonly state: string }>`
            SELECT to_ref, state FROM external_entity_relation_claims
            WHERE claim_type = 'agent' ORDER BY to_ref`,
        );
        expect(claims).toEqual([
          { to_ref: things.ticket.ref, state: "current" },
          { to_ref: things.third.ref, state: "refused" },
        ]);
        // A run acts at no source.
        expect(replies).toEqual([]);
      });
    },
    WAIT_DEADLINE_MS * 3,
  );

  it(
    "with linking off, refuses the run's session the link, because its profile no longer holds entity.link",
    async () => {
      await withTriageFleet(async (arranged) => {
        const { triage } = await setUpTriage(arranged);
        const things = await arrangeThings(arranged);
        const off = await patch(
          arranged.harness.base,
          "/api/v1/triage",
          { linking: false },
          arranged.token,
        );
        expect(off.status, await off.clone().text()).toBe(200);
        expect(((await off.json()) as Triage & { linking?: boolean }).linking).toBe(false);

        const runId = await startRun(arranged.harness.base, arranged.token, triage.workflowId);
        const turn = await startStepTurn(arranged, runId);
        const refused = await post(
          arranged.harness.base,
          LINK,
          { fromRef: things.change.ref, toRefs: [things.ticket.ref] },
          turn.sessionToken,
        );
        expect(refused.status).toBe(403);
        expect(await refused.text()).toContain("entity.link");

        // Triage is the user's: its own run cannot read or change it, so it cannot turn linking back on.
        const base = arranged.harness.base;
        expect((await get(base, "/api/v1/triage", turn.sessionToken)).status).toBe(403);
        expect((await post(base, "/api/v1/triage/set-up", {}, turn.sessionToken)).status).toBe(403);
        expect(
          (await patch(base, "/api/v1/triage", { linking: true }, turn.sessionToken)).status,
        ).toBe(403);
      });
    },
    WAIT_DEADLINE_MS * 2,
  );

  it(
    "leaves no record when its step fails, and a rerun completes",
    async () => {
      await withTriageFleet(async (arranged) => {
        const { triage } = await setUpTriage(arranged);
        const failedId = await startRun(arranged.harness.base, arranged.token, triage.workflowId);
        const failed = await startStepTurn(arranged, failedId);
        await endStepTurn(arranged, failed, {
          status: "failed",
          code: "session_failed",
          message: "The step's turn failed: the harness crashed.",
        });
        await waitForRunEnded(arranged, failedId, "failed");
        const afterFailure = await readTriage(arranged);
        expect(afterFailure.state === "set-up" && afterFailure.lastRun).toEqual({
          runId: failedId,
          status: "failed",
          createdAt: expect.any(String) as string,
        });

        const rerun = await post(
          arranged.harness.base,
          `/api/v1/runs/${failedId}/rerun`,
          {},
          arranged.token,
        );
        expect(rerun.status, await rerun.clone().text()).toBe(200);
        const rerunId = ((await rerun.json()) as { runId: string }).runId;
        const turn = await startStepTurn(arranged, rerunId);
        const record = { summary: "Nothing to link.", judgedUpTo: null, decisions: [] };
        await endStepTurn(arranged, turn, { status: "completed", output: record });
        await waitForRunEnded(arranged, rerunId, "completed");
        const afterRerun = await readTriage(arranged);
        expect(afterRerun.state === "set-up" && afterRerun.lastRun).toMatchObject({
          runId: rerunId,
          status: "completed",
          record,
        });
      });
    },
    WAIT_DEADLINE_MS * 2,
  );

  it(
    "needs the Threads account to set up, and setting up again keeps the Agent, the schedule, the switch and the Playbook",
    async () => {
      await withTriageFleet(async (arranged) => {
        const base = arranged.harness.base;
        expect(await readTriage(arranged)).toEqual({ state: "not-set-up" });
        const noAccount = await post(base, "/api/v1/triage/set-up", {}, arranged.token);
        expect(noAccount.status).toBe(400);
        expect(await noAccount.text()).toContain("Settings > Providers");
        expect(await readTriage(arranged)).toEqual({ state: "not-set-up" });

        const { triage } = await setUpTriage(arranged);
        const changes = { enabled: true, schedule: "0 9 * * 1-5", playbook: "Link by ids only." };
        const changed = await patch(base, "/api/v1/triage", changes, arranged.token);
        expect(changed.status, await changed.clone().text()).toBe(200);
        expect(await changed.json()).toMatchObject(changes);

        const again = await post(base, "/api/v1/triage/set-up", {}, arranged.token);
        expect(again.status, await again.clone().text()).toBe(200);
        expect(await again.json()).toMatchObject({
          ...changes,
          state: "set-up",
          workflowId: triage.workflowId,
          agentId: triage.agentId,
          profileId: triage.profileId,
          linking: true,
          instructionsCurrent: true,
        });

        const nothing = await patch(base, "/api/v1/triage", {}, arranged.token);
        expect(nothing.status).toBe(400);
      });
    },
    WAIT_DEADLINE_MS * 2,
  );
});
