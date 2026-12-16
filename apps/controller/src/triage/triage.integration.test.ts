/**
 * Tests triage end to end over the real runner socket, with synthetic
 * Northwind things and a fake runner that plays the agent (#1184, ADR 0061).
 * No harness runs: the test reads the frames the controller sends, calls the
 * API with the step session's own token as the agent would through the CLI,
 * and sends the step's result the way a runner does.
 *
 * - Setting up makes a disabled workflow on the account it is sent; a run
 *   started by hand places one agent step whose system prompt is the
 *   Playbook and whose prompt names the run.
 * - The run links through its session, is refused a pair the user called Not
 *   related, posts nothing at any source, and leaves its record for Settings.
 * - With linking off, the profile no longer holds `entity.link`, so the run's
 *   session is refused the link, and it cannot read or change triage.
 * - A run reads what arrived since the last record, in arrival order, so a
 *   thing that arrives late with an old change time is read, never skipped.
 * - A failed run and a record Hercule cannot read are shown for what they
 *   are, and the next run starts from the last record it can read.
 * - Setting up again keeps whatever survived a change to the workflow, the
 *   Agent or the profile, and leaves the schedule off.
 */
import { describe, expect, it } from "vitest";
import type { EntityLinkResult, InboxArrivals, Run, Session, Triage } from "@hercule/contract";
import * as Effect from "effect/Effect";
import type { HarnessEvent, SessionStart, WorkspaceStepOutcome } from "@hercule/protocol";
import { withTransaction } from "../db";
import { del, get, post, send } from "../http/testing";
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
  arrangeSignal,
  arrangeThing,
  buildNorthwind,
  createAccount,
  CHANGE_KIND,
  MENTIONED,
  TICKET_KIND,
  type Thing,
} from "../external-entities/testing";
import { FACTS, MODELS } from "../workspaces/testing";
import {
  buildTriageDefinition,
  DEFAULT_TRIAGE_SCHEDULE,
  STARTING_PLAYBOOK,
  TRIAGE_DISALLOWED_TOOLS,
  TRIAGE_STEP_ID,
} from "./instructions";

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

/** Sets triage up on the fleet's account, and returns it set up. */
const setUpTriage = async (arranged: Arranged) => {
  const account = arranged.accounts[0]!;
  const response = await post(
    arranged.harness.base,
    "/api/v1/triage/set-up",
    { providerAccountId: account.id, harnessId: null, model: null },
    arranged.token,
  );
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

/**
 * Puts `thing` on the Inbox with an open signal, as the arrival numbered
 * `arrival`, with `sourceUpdatedAt` as its change at the source, and the
 * link and patience a row of the Inbox draws. The arrival counter is written
 * directly: what takes a number is the population's to test, and here only
 * the order matters.
 */
const arrive = async (
  arranged: Arranged,
  thing: Thing,
  arrival: number,
  sourceUpdatedAt: string,
): Promise<string> => {
  const controller = {
    harness: arranged.harness,
    base: arranged.harness.base,
    token: arranged.token,
  };
  const connectionId = await createAccount(controller, `source-${String(arrival)}`);
  await arrangeSignal(controller, { thing, kind: MENTIONED, connectionId });
  await Effect.runPromise(
    withTransaction(
      arranged.harness.sql,
      arranged.harness.sql`
        UPDATE external_entities
        SET arrival_sequence = ${arrival}, source_updated_at = ${sourceUpdatedAt},
            url = ${`https://northwind.example/${thing.ref}`}, patience = 24
        WHERE ref = ${thing.ref}`,
    ),
  );
  return `${String(arrival)}:${thing.ref}`;
};

/** Reads the Inbox in arrival order with `token`, as a run's `hercule entity list --mode arrivals` does. */
const readArrivals = async (
  arranged: Arranged,
  token: string,
  fields: { readonly after?: string; readonly limit?: number },
) => {
  const response = await post(
    arranged.harness.base,
    "/api/v1/external-entities/inbox/query",
    { mode: "arrivals", list: { savedQuery: "everything" }, ...fields },
    token,
  );
  if (response.status !== 200) {
    return { status: response.status, refs: [], more: false };
  }
  const reply = (await response.json()) as InboxArrivals;
  return { status: 200, refs: reply.things.map((thing) => thing.ref), more: reply.more };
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
          judgedThrough: null,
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
            judgedThrough: null,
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
    "with linking off, refuses the run's session the link, keeps a grant the user added, and reports what the user changed",
    async () => {
      await withTriageFleet(async (arranged) => {
        const { triage } = await setUpTriage(arranged);
        const base = arranged.harness.base;
        expect([triage.missingDisallowedTools, triage.extraGrants]).toEqual([[], []]);
        const things = await arrangeThings(arranged);
        // The user widens the Triage profile and gives its Agent file writes back.
        const profile = (await (
          await get(base, `/api/v1/profiles/${triage.profileId}`, arranged.token)
        ).json()) as {
          readonly grants: ReadonlyArray<string>;
        };
        const widened = await patch(
          base,
          `/api/v1/profiles/${triage.profileId}`,
          { grants: [...profile.grants, "task.create"] },
          arranged.token,
        );
        expect(widened.status, await widened.clone().text()).toBe(200);
        const loosened = await patch(
          base,
          `/api/v1/agents/${triage.agentId}`,
          { disallowedTools: ["edit", "web-search", "web-fetch"] },
          arranged.token,
        );
        expect(loosened.status, await loosened.clone().text()).toBe(200);

        const off = await patch(base, "/api/v1/triage", { linking: false }, arranged.token);
        expect(off.status, await off.clone().text()).toBe(200);
        const offTriage = (await off.json()) as Triage;
        if (offTriage.state !== "set-up") throw new Error(`triage is ${offTriage.state}`);
        expect(offTriage.linking).toBe(false);
        expect(offTriage.extraGrants).toEqual(["task.create"]);
        expect(offTriage.missingDisallowedTools).toEqual(["write"]);
        const after = (await (
          await get(base, `/api/v1/profiles/${triage.profileId}`, arranged.token)
        ).json()) as {
          readonly grants: ReadonlyArray<string>;
        };
        expect(after.grants).toContain("task.create");
        expect(after.grants).not.toContain("entity.link");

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

        // Its read grants are account-wide: it can read another workflow's run, input and plan
        // included, though its instructions tell it to read only the Inbox and its own runs.
        const other = await post(
          base,
          "/api/v1/workflows",
          {
            definition: {
              ...buildTriageDefinition(triage.agentId, { cron: "0 9 * * 1" }),
              name: "Release notes",
              triggers: [],
            },
          },
          arranged.token,
        );
        expect(other.status, await other.clone().text()).toBe(200);
        const otherWorkflowId = (
          (await other.json()) as { readonly workflow: { readonly id: string } }
        ).workflow.id;
        const otherRunId = await startRun(base, arranged.token, otherWorkflowId);
        const read = await get(base, `/api/v1/runs/${otherRunId}`, turn.sessionToken);
        expect(read.status, await read.clone().text()).toBe(200);
        expect(((await read.json()) as { readonly workflowId: string }).workflowId).toBe(
          otherWorkflowId,
        );

        // Triage is the user's: its own run cannot read or change it, so it cannot turn linking back on.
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
    "keeps a run started on another profile on it after setting up again, while new runs take the Triage profile and its switch",
    async () => {
      await withTriageFleet(async (arranged) => {
        const { triage } = await setUpTriage(arranged);
        const base = arranged.harness.base;
        const things = await arrangeThings(arranged);
        expect(
          (await patch(base, "/api/v1/triage", { linking: false }, arranged.token)).status,
        ).toBe(200);
        // The user points the Triage Agent at a wider profile of their own.
        const own = (await (
          await get(base, `/api/v1/profiles/${triage.profileId}`, arranged.token)
        ).json()) as {
          readonly grants: ReadonlyArray<string>;
        };
        const wider = await post(
          base,
          "/api/v1/profiles",
          { name: "Wider", grants: [...own.grants, "entity.link"] },
          arranged.token,
        );
        expect(wider.status, await wider.clone().text()).toBe(200);
        const widerId = ((await wider.json()) as { readonly id: string }).id;
        expect(
          (
            await patch(
              base,
              `/api/v1/agents/${triage.agentId}`,
              { permissionProfileId: widerId },
              arranged.token,
            )
          ).status,
        ).toBe(200);
        expect((await readTriage(arranged)).state).toBe("changed");

        const runId = await startRun(base, arranged.token, triage.workflowId);
        const turn = await startStepTurn(arranged, runId);
        const repaired = await post(base, "/api/v1/triage/set-up", {}, arranged.token);
        expect(repaired.status, await repaired.clone().text()).toBe(200);
        expect((await repaired.json()) as Triage).toMatchObject({
          state: "set-up",
          profileId: triage.profileId,
          linking: false,
        });

        // Setting up again neither stops the run nor moves its session: it links on the profile it started on.
        const linked = await post(
          base,
          LINK,
          { fromRef: things.change.ref, toRefs: [things.ticket.ref] },
          turn.sessionToken,
        );
        expect(linked.status, await linked.clone().text()).toBe(200);
      });
    },
    WAIT_DEADLINE_MS * 2,
  );

  it(
    "reads what arrived since the last record in arrival order, so a late thing with an old change time is read",
    async () => {
      await withTriageFleet(async (arranged) => {
        const { triage } = await setUpTriage(arranged);
        const things = await arrangeThings(arranged);
        await arrive(arranged, things.change, 1, "2026-12-12T08:00:00.000Z");
        const second = await arrive(arranged, things.ticket, 2, "2026-12-12T09:00:00.000Z");

        const firstId = await startRun(arranged.harness.base, arranged.token, triage.workflowId);
        const first = await startStepTurn(arranged, firstId);
        // The run's own profile may read the Inbox; with no record yet it reads from the first.
        expect(await readArrivals(arranged, first.sessionToken, {})).toEqual({
          status: 200,
          refs: [things.change.ref, things.ticket.ref],
          more: false,
        });
        // A read is bounded and says when more wait, so a run that judges a few omits nothing.
        expect(await readArrivals(arranged, first.sessionToken, { limit: 1 })).toEqual({
          status: 200,
          refs: [things.change.ref],
          more: true,
        });
        await endStepTurn(arranged, first, {
          status: "completed",
          output: { summary: "Judged two things.", judgedThrough: second, decisions: [] },
        });
        await waitForRunEnded(arranged, firstId, "completed");

        // WEB-2 reaches the Inbox only now, though it last changed at its source days ago.
        await arrive(arranged, things.other, 3, "2026-12-01T08:00:00.000Z");
        const nextId = await startRun(arranged.harness.base, arranged.token, triage.workflowId);
        const next = await startStepTurn(arranged, nextId);
        expect(await readArrivals(arranged, next.sessionToken, { after: second })).toEqual({
          status: 200,
          refs: [things.other.ref],
          more: false,
        });
      });
    },
    WAIT_DEADLINE_MS * 2,
  );

  it(
    "shows a failed run and a record it cannot read for what they are, and the next run starts from the last record it can read",
    async () => {
      await withTriageFleet(async (arranged) => {
        const { triage } = await setUpTriage(arranged);
        const things = await arrangeThings(arranged);
        const position = await arrive(arranged, things.change, 1, "2026-12-12T08:00:00.000Z");
        await arrive(arranged, things.ticket, 2, "2026-12-12T09:00:00.000Z");
        const finish = async (outcome: WorkspaceStepOutcome, status: Run["status"]) => {
          const runId = await startRun(arranged.harness.base, arranged.token, triage.workflowId);
          await endStepTurn(arranged, await startStepTurn(arranged, runId), outcome);
          await waitForRunEnded(arranged, runId, status);
          const read = await readTriage(arranged);
          return read.state === "set-up" ? read.lastRun : undefined;
        };

        const good = { summary: "Judged one thing.", judgedThrough: position, decisions: [] };
        expect(await finish({ status: "completed", output: good }, "completed")).toMatchObject({
          record: good,
        });

        // An output its step's schema refuses fails the run, and says why.
        const refusedMessage = "judgedThrough: Expected string or null, got 7";
        const failed = await finish(
          { status: "failed", code: "schema_failure", message: refusedMessage },
          "failed",
        );
        expect(failed).toMatchObject({
          status: "failed",
          failure: { reason: "schema-failure", message: refusedMessage },
        });
        expect(failed).not.toHaveProperty("record");

        // An output the schema lets through, but that is no record, is shown as rejected.
        const rejected = await finish(
          {
            status: "completed",
            output: { summary: "Judged one thing.", judgedThrough: "yesterday", decisions: [] },
          },
          "completed",
        );
        expect(rejected).not.toHaveProperty("record");
        expect(rejected?.rejected).toContain("judgedThrough");

        // The next run cannot start from that position, and starts from the last record it can read.
        const nextId = await startRun(arranged.harness.base, arranged.token, triage.workflowId);
        const next = await startStepTurn(arranged, nextId);
        expect(
          (await readArrivals(arranged, next.sessionToken, { after: "yesterday" })).status,
        ).toBe(400);
        expect(await readArrivals(arranged, next.sessionToken, { after: position })).toEqual({
          status: 200,
          refs: [things.ticket.ref],
          more: false,
        });
      });
    },
    WAIT_DEADLINE_MS * 3,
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
          failure: {
            reason: "session-failed",
            message: "The step's turn failed: the harness crashed.",
          },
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
        const record = { summary: "Nothing to link.", judgedThrough: null, decisions: [] };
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
    "needs an account to make its Agent, and setting up again keeps what survived and leaves the schedule off",
    async () => {
      await withTriageFleet(async (arranged) => {
        const base = arranged.harness.base;
        const token = arranged.token;
        expect(await readTriage(arranged)).toEqual({ state: "not-set-up" });
        const noAccount = await post(base, "/api/v1/triage/set-up", {}, token);
        expect(noAccount.status).toBe(400);
        expect(await noAccount.text()).toContain("providerAccountId");
        expect(await readTriage(arranged)).toEqual({ state: "not-set-up" });

        const { triage, account } = await setUpTriage(arranged);
        const choices = { schedule: "0 9 * * 1-5", playbook: "Link by ids only.", linking: false };
        const changed = await patch(base, "/api/v1/triage", { ...choices, enabled: true }, token);
        expect(changed.status, await changed.clone().text()).toBe(200);
        const kept = {
          state: "set-up",
          agentId: triage.agentId,
          profileId: triage.profileId,
          playbook: choices.playbook,
          linking: false,
          enabled: false,
          instructionsCurrent: true,
        };
        const setUpAgain = async (payload: object = {}) => {
          const response = await post(base, "/api/v1/triage/set-up", payload, token);
          expect(response.status, await response.clone().text()).toBe(200);
          return (await response.json()) as Triage;
        };
        const editWorkflow = async (definition: object) => {
          const response = await patch(
            base,
            `/api/v1/workflows/${triage.workflowId}`,
            { definition, enabled: true },
            token,
          );
          expect(response.status, await response.clone().text()).toBe(200);
        };
        const whole = buildTriageDefinition(triage.agentId, {
          cron: choices.schedule,
          timezone: "Europe/Amsterdam",
        });
        const keptAgent = { providerAccountId: account.id, harnessId: null, model: null };

        // A time zone the user writes on the workflow is shown, and a schedule change keeps it.
        await editWorkflow(whole);
        expect(await readTriage(arranged)).toMatchObject({
          state: "set-up",
          schedule: choices.schedule,
          timezone: "Europe/Amsterdam",
        });
        const later = await patch(base, "/api/v1/triage", { schedule: "0 10 * * 1-5" }, token);
        expect(later.status, await later.clone().text()).toBe(200);
        expect(await later.json()).toMatchObject({
          schedule: "0 10 * * 1-5",
          timezone: "Europe/Amsterdam",
        });

        // A schedule trigger removed while the step stays: the Agent, its Playbook and linking off survive.
        await editWorkflow({ ...whole, triggers: [] });
        expect(await readTriage(arranged)).toEqual({
          state: "changed",
          workflowId: triage.workflowId,
          rebuilds: ["schedule"],
          agent: keptAgent,
          missingDisallowedTools: [],
          extraGrants: [],
        });
        expect(await setUpAgain()).toMatchObject({
          ...kept,
          workflowId: triage.workflowId,
          schedule: DEFAULT_TRIAGE_SCHEDULE,
          timezone: null,
        });

        // A renamed step, on a workflow switched back on: the same.
        await editWorkflow({
          ...whole,
          steps: whole.steps.map((step) => ({ ...step, id: "judge" })),
        });
        expect(await readTriage(arranged)).toMatchObject({ state: "changed", rebuilds: ["step"] });
        // Setting up again keeps the schedule with its time zone.
        expect(await setUpAgain()).toMatchObject({
          ...kept,
          schedule: choices.schedule,
          timezone: "Europe/Amsterdam",
        });

        // A deleted workflow: a new one, on the same Agent and profile.
        expect((await del(base, `/api/v1/workflows/${triage.workflowId}`, token)).status).toBe(200);
        expect(await readTriage(arranged)).toEqual({
          state: "changed",
          rebuilds: ["schedule", "step"],
          agent: keptAgent,
          missingDisallowedTools: [],
          extraGrants: [],
        });
        const rebuilt = await setUpAgain();
        expect(rebuilt).toMatchObject(kept);
        if (rebuilt.state !== "set-up") throw new Error("not set up");
        expect(rebuilt.workflowId).not.toBe(triage.workflowId);

        // A deleted Agent too: a new one needs an account and starts with the
        // starting Playbook, and the profile keeps linking off.
        expect((await del(base, `/api/v1/workflows/${rebuilt.workflowId}`, token)).status).toBe(
          200,
        );
        expect((await del(base, `/api/v1/agents/${triage.agentId}`, token)).status).toBe(200);
        expect(await readTriage(arranged)).toEqual({
          state: "changed",
          rebuilds: ["schedule", "step", "agent"],
          extraGrants: [],
        });
        expect((await post(base, "/api/v1/triage/set-up", {}, token)).status).toBe(400);
        const fresh = await setUpAgain({ providerAccountId: account.id });
        expect(fresh).toMatchObject({
          state: "set-up",
          profileId: triage.profileId,
          playbook: STARTING_PLAYBOOK,
          linking: false,
          enabled: false,
        });
        expect(fresh.state === "set-up" && fresh.agentId).not.toBe(triage.agentId);

        const nothing = await patch(base, "/api/v1/triage", {}, token);
        expect(nothing.status).toBe(400);
      });
    },
    WAIT_DEADLINE_MS * 2,
  );
});
