/**
 * Tests the workflow list's rows, groups, filters, search and focus fallback,
 * built from the reads the desktop app's workflow list makes.
 */
import { assert, describe, it } from "vitest";
import type { OpenRequest, RunSummary, Session, Trigger, TriggerOn } from "@hercule/contract";
import { buildSession } from "./threads/workspaces.testing";
import { listWaitingRunSessions } from "./waiting";
import {
  buildWorkflowListItems,
  buildWorkflowRows,
  countWorkflowsByFilter,
  pickWorkflowFocusFallback,
  type WorkflowListReads,
  type WorkflowListRow,
} from "./workflow-rows";

const AT = "2026-09-01T00:00:00.000Z";

/** Returns the instant `minutes` minutes after 09:00 UTC on 29 September 2026. */
const at = (minutes: number): string =>
  new Date(Date.UTC(2026, 8, 29, 9, 0) + minutes * 60_000).toISOString();

const summaryFields = (id: string, workflowId: string, createdAt: string) => ({
  id,
  workflowId,
  workflowName: workflowId,
  origin: { kind: "manual" as const, actor: "user" },
  createdAt,
});

/** Returns a run of `workflowId`, created `minutes` after 09:00, in the state `status` names. */
const buildRun = (
  id: string,
  workflowId: string,
  minutes: number,
  status:
    | { readonly status: "pending" }
    | {
        readonly status: "running";
        readonly activeStepIds?: ReadonlyArray<string>;
        readonly awaitedSignalIds?: ReadonlyArray<string>;
      }
    | { readonly status: "completed" }
    | { readonly status: "failed"; readonly failedStepId?: string }
    | { readonly status: "cancelled" },
): RunSummary => {
  const fields = summaryFields(id, workflowId, at(minutes));
  switch (status.status) {
    case "pending":
      return { ...fields, status: "pending" };
    case "running":
      return {
        ...fields,
        status: "running",
        startedAt: fields.createdAt,
        activeStepIds: status.activeStepIds ?? [],
        awaitedSignalIds: status.awaitedSignalIds ?? [],
      };
    case "completed":
      return {
        ...fields,
        status: "completed",
        startedAt: fields.createdAt,
        finishedAt: at(minutes + 1),
      };
    case "failed":
      return status.failedStepId === undefined
        ? {
            ...fields,
            status: "failed",
            failureReason: "controller-error",
            finishedAt: at(minutes + 1),
          }
        : {
            ...fields,
            status: "failed",
            failureReason: "step-failed",
            failedStepId: status.failedStepId,
            startedAt: fields.createdAt,
            finishedAt: at(minutes + 1),
          };
    case "cancelled":
      return { ...fields, status: "cancelled", finishedAt: at(minutes + 1) };
  }
};

/** Returns trigger `triggerId` of `workflowId`, firing on `on`. */
const buildTrigger = (
  workflowId: string,
  triggerId: string,
  on: TriggerOn,
  over: Partial<Trigger> = {},
): Trigger => ({
  workflowId,
  workflowName: workflowId,
  triggerId,
  kind: "start",
  on,
  status: "active",
  health: { state: "ok" },
  createdAt: AT,
  updatedAt: AT,
  ...over,
});

/** Returns a command approval asking to run `command`. */
const buildRequest = (requestId: string, command: string): OpenRequest => ({
  requestId,
  itemId: "tool-1",
  decisions: ["allow", "deny"],
  kind: "command_approval",
  detail: { command },
});

/** Returns the session of step `stepId` of run `runId`, waiting on the user to approve `command`. */
const buildWaitingSession = (
  id: string,
  runId: string,
  stepId: string | null,
  command: string,
  lastActivityAt = AT,
): Session =>
  buildSession({
    id,
    runId,
    stepId,
    agentId: "a-1",
    lastActivityAt,
    openRequests: [buildRequest(`${id}-r`, command)],
  });

/** Returns the reads of the list, with nothing in them but what `over` sets. */
const buildReads = (over: Partial<WorkflowListReads>): WorkflowListReads => ({
  workflows: [],
  triggers: [],
  newestRuns: [],
  liveRuns: [],
  waitingRunSessions: [],
  ...over,
});

/** Returns a workflow called `name`, whose id is its name in lower case. */
const buildWorkflow = (name: string, over: { enabled?: boolean; description?: string } = {}) => ({
  id: name.toLowerCase(),
  name,
  enabled: over.enabled ?? true,
  updatedAt: AT,
  ...(over.description === undefined ? {} : { description: over.description }),
});

/** Returns the one row built for workflow `name` from `over`. */
const buildOneRow = (
  name: string,
  over: Partial<WorkflowListReads>,
  enabled = true,
): WorkflowListRow => {
  const [row] = buildWorkflowRows(
    buildReads({ workflows: [buildWorkflow(name, { enabled })], ...over }),
  );
  assert.isDefined(row);
  return row;
};

describe("buildWorkflowRows", () => {
  it("assigns Needs you, Failing, Running, and Everything else groups with status text and marks", () => {
    // Needs you: live run with waiting session
    const reviewRun = buildRun("r1", "ship", 0, { status: "running", activeStepIds: ["review"] });
    const needsYou = buildOneRow("Ship", {
      newestRuns: [reviewRun],
      liveRuns: [reviewRun],
      waitingRunSessions: listWaitingRunSessions([
        buildWaitingSession("s1", "r1", "review", "git push"),
      ]),
    });
    assert.strictEqual(needsYou.group, "needsYou");
    assert.strictEqual(needsYou.mark, "waiting");
    assert.strictEqual(needsYou.statusText, "review asks: Run git push?");
    assert.strictEqual(needsYou.statusTone, "you");
    assert.deepStrictEqual(needsYou.strip, ["waiting"]);

    // Longest-waiting session wins
    const oldestWait = buildOneRow("Ship", {
      liveRuns: [
        buildRun("r2", "ship", 5, { status: "running" }),
        buildRun("r1", "ship", 0, { status: "running" }),
      ],
      waitingRunSessions: listWaitingRunSessions([
        buildWaitingSession("s2", "r2", "deploy", "kubectl apply", at(6)),
        buildWaitingSession("s1", "r1", "review", "git push", at(1)),
      ]),
    });
    assert.strictEqual(oldestWait.statusText, "review asks: Run git push?");

    // Waiting session with no stepId
    const noStepWait = buildOneRow("Ship", {
      liveRuns: [buildRun("r1", "ship", 0, { status: "running" })],
      waitingRunSessions: listWaitingRunSessions([
        buildWaitingSession("s1", "r1", null, "git push"),
      ]),
    });
    assert.strictEqual(noStepWait.statusText, "Waiting on you");

    // Waiting run present only in newestRuns strip
    const stripWait = buildOneRow("Ship", {
      newestRuns: [reviewRun],
      waitingRunSessions: listWaitingRunSessions([
        buildWaitingSession("s1", "r1", "review", "git push"),
      ]),
    });
    assert.strictEqual(stripWait.group, "needsYou");
    assert.strictEqual(stripWait.statusText, "review asks: Run git push?");

    // Failing newest run overrides older live run
    const liveBackup = buildRun("r1", "backup", 0, { status: "running", activeStepIds: ["copy"] });
    const failedBackup = buildRun("r2", "backup", 10, {
      status: "failed",
      failedStepId: "compare",
    });
    const failing = buildOneRow("Backup", {
      newestRuns: [failedBackup, liveBackup],
      liveRuns: [liveBackup],
    });
    assert.strictEqual(failing.group, "failing");
    assert.strictEqual(failing.mark, "failed");
    assert.strictEqual(failing.statusText, "Failed at compare");
    assert.strictEqual(failing.statusTone, "fail");

    // Trigger error puts workflow in Failing
    const labelRun = buildRun("r1", "label", 0, { status: "running", activeStepIds: ["label"] });
    const triggerErr = buildOneRow("Label", {
      triggers: [
        buildTrigger(
          "label",
          "on_issue",
          { kind: "github.issue.opened" },
          { health: { state: "error", message: "No such key: labels", at: AT } },
        ),
      ],
      newestRuns: [labelRun],
      liveRuns: [labelRun],
    });
    assert.strictEqual(triggerErr.group, "failing");
    assert.strictEqual(triggerErr.statusText, "on_issue: No such key: labels");
    assert.strictEqual(triggerErr.statusTone, "fail");

    // Failed run with no step name
    assert.strictEqual(
      buildOneRow("SSL", { newestRuns: [buildRun("r1", "ssl", 0, { status: "failed" })] })
        .statusText,
      "Failed",
    );

    // Everything else (completed, cancelled, no runs)
    for (const [strip, statusText] of [
      [[buildRun("r1", "ssl", 0, { status: "completed" })], "Done"],
      [[buildRun("r1", "ssl", 0, { status: "cancelled" })], "Cancelled"],
      [[], "No runs yet"],
    ] as ReadonlyArray<readonly [ReadonlyArray<RunSummary>, string]>) {
      const row = buildOneRow("SSL", { newestRuns: strip });
      assert.strictEqual(row.group, "everythingElse");
      assert.strictEqual(row.mark, "idle");
      assert.strictEqual(row.statusText, statusText);
      assert.strictEqual(row.statusTone, "muted");
    }
  });

  it("handles running status, multi-run summaries, lastRunAt, and per-workflow run partitioning", () => {
    const failed = buildRun("r1", "ship", 0, { status: "failed", failedStepId: "test" });
    const live = buildRun("r2", "ship", 10, { status: "running", activeStepIds: ["review"] });
    const running = buildOneRow("Ship", { newestRuns: [live, failed], liveRuns: [live] });
    assert.strictEqual(running.group, "running");
    assert.strictEqual(running.mark, "working");
    assert.strictEqual(running.statusText, "At review");
    assert.strictEqual(running.statusTone, "muted");

    // Live run newer than strip
    const newerPending = buildRun("r2", "ship", 10, { status: "pending" });
    const withNewer = buildOneRow("Ship", {
      newestRuns: [buildRun("r1", "ship", 0, { status: "failed" })],
      liveRuns: [newerPending],
    });
    assert.strictEqual(withNewer.group, "running");
    assert.strictEqual(withNewer.lastRunAt, at(10));

    // lastRunAt prefers startedAt, else createdAt
    const started = { ...buildRun("r1", "ship", 0, { status: "running" }), startedAt: at(3) };
    assert.strictEqual(buildOneRow("Ship", { newestRuns: [started] }).lastRunAt, at(3));
    assert.strictEqual(
      buildOneRow("Ship", { newestRuns: [buildRun("r2", "ship", 5, { status: "cancelled" })] })
        .lastRunAt,
      at(5),
    );

    // Live run older than 20 newest runs
    const oldLive = buildRun("old", "nightly", 0, {
      status: "running",
      awaitedSignalIds: ["approved"],
    });
    const strip20 = Array.from({ length: 20 }, (_, index) =>
      buildRun(`r${String(index)}`, "nightly", 100 - index, { status: "completed" }),
    );
    const oldLiveRow = buildOneRow("Nightly", { newestRuns: strip20, liveRuns: [oldLive] });
    assert.strictEqual(oldLiveRow.group, "running");
    assert.strictEqual(oldLiveRow.statusText, "Waiting for approved");

    // Pending or running with no active steps -> Starting
    const pending = buildRun("r1", "ship", 0, { status: "pending" });
    const startingPending = buildOneRow("Ship", { newestRuns: [pending], liveRuns: [pending] });
    assert.strictEqual(startingPending.group, "running");
    assert.strictEqual(startingPending.statusText, "Starting");
    assert.deepStrictEqual(startingPending.strip, ["starting"]);

    const noStepsRun = buildRun("r1", "ship", 0, { status: "running" });
    const startingRunning = buildOneRow("Ship", {
      newestRuns: [noStepsRun],
      liveRuns: [noStepsRun],
    });
    assert.strictEqual(startingRunning.statusText, "Starting");
    assert.deepStrictEqual(startingRunning.strip, ["starting"]);

    // Multiple live runs deduplicate step labels
    const multiLive = buildOneRow("Fix", {
      liveRuns: [
        buildRun("r1", "fix", 0, { status: "running", activeStepIds: ["fix"] }),
        buildRun("r2", "fix", 5, { status: "running", awaitedSignalIds: ["pr_merged"] }),
        buildRun("r3", "fix", 9, { status: "running", activeStepIds: ["fix"] }),
      ],
    });
    assert.strictEqual(multiLive.statusText, "3 runs · at fix, waiting for pr_merged");

    // Per-workflow run partitioning
    const partitioned = buildWorkflowRows(
      buildReads({
        workflows: [buildWorkflow("Ship"), buildWorkflow("SSL")],
        newestRuns: [
          buildRun("r4", "ssl", 40, { status: "completed" }),
          buildRun("r3", "ship", 30, { status: "failed" }),
          buildRun("r2", "ssl", 20, { status: "cancelled" }),
          buildRun("r1", "ship", 10, { status: "completed" }),
        ],
      }),
    );
    const ship = partitioned.find((row) => row.id === "ship");
    const ssl = partitioned.find((row) => row.id === "ssl");
    assert.deepStrictEqual(ship?.strip, ["done", "failed"]);
    assert.strictEqual(ship?.statusText, "Failed");
    assert.deepStrictEqual(ssl?.strip, ["cancelled", "done"]);
    assert.strictEqual(ssl?.statusText, "Done");
  });

  it("computes off/paused/on-demand states, nextFireAt, Starts on labels, strip order, and success rate", () => {
    const schedule = { schedule: "0 14 * * 5" };

    const disabled = buildOneRow(
      "Prune",
      { triggers: [buildTrigger("prune", "nightly", schedule)] },
      false,
    );
    assert.isTrue(disabled.isOff);
    assert.strictEqual(disabled.mark, "paused");
    assert.strictEqual(disabled.nextText, "Off");
    assert.isNull(disabled.nextFireAt);

    const allPaused = buildOneRow("Weekly", {
      triggers: [buildTrigger("weekly", "mondays", schedule, { status: "paused" })],
    });
    assert.isTrue(allPaused.isOff);
    assert.strictEqual(allPaused.nextText, "Paused");

    const disabledFailed = buildOneRow(
      "Prune",
      { newestRuns: [buildRun("r1", "prune", 0, { status: "failed" })] },
      false,
    );
    assert.isTrue(disabledFailed.isOff);
    assert.strictEqual(disabledFailed.mark, "failed");

    const onDemand = buildOneRow("Deploy", {
      triggers: [
        buildTrigger("deploy", "approved", { kind: "approval.given" }, { kind: "signal" }),
      ],
    });
    assert.isFalse(onDemand.isOff);
    assert.deepStrictEqual(onDemand.startsOnTexts, ["On demand"]);
    assert.deepStrictEqual(onDemand.startsOnIsCode, [false]);
    assert.isNull(onDemand.startsOnFiresOn);
    assert.strictEqual(onDemand.nextText, "On demand");

    const soonest = buildOneRow("Ship", {
      triggers: [
        buildTrigger("ship", "friday", schedule, { nextFireAt: "2026-10-02T14:00:00.000Z" }),
        buildTrigger(
          "ship",
          "daily",
          { schedule: "0 8 * * *" },
          { nextFireAt: "2026-09-30T08:00:00.000Z" },
        ),
        buildTrigger(
          "ship",
          "hourly",
          { schedule: "5 * * * *" },
          { status: "paused", nextFireAt: "2026-09-29T10:05:00.000Z" },
        ),
      ],
    });
    assert.strictEqual(soonest.nextFireAt, "2026-09-30T08:00:00.000Z");
    assert.strictEqual(soonest.nextText, "");

    const onEvent = buildOneRow("Label", {
      triggers: [buildTrigger("label", "on_issue", { kind: "github.issue.opened" })],
    });
    assert.strictEqual(onEvent.nextText, "On event");
    assert.isNull(onEvent.nextFireAt);

    // Starts on formatting
    const mixed = buildOneRow("Ship", {
      triggers: [
        buildTrigger("ship", "labeled", { kind: "github.issue.labeled" }),
        buildTrigger("ship", "friday", { schedule: "0 14 * * 5", timezone: "Europe/Amsterdam" }),
        buildTrigger("ship", "approved", { kind: "approval.given" }, { kind: "signal" }),
      ],
    });
    assert.deepStrictEqual(mixed.startsOnTexts, [
      "github.issue.labeled",
      "Fridays at 14:00 (Europe/Amsterdam)",
    ]);
    assert.strictEqual(mixed.startsOnFiresOn, "event");
    assert.deepStrictEqual(mixed.startsOnIsCode, [false, false]);

    const cronOnly = buildOneRow("Rotate", {
      triggers: [buildTrigger("rotate", "quarterly", { schedule: "0 7 1 */3 *" })],
    });
    assert.deepStrictEqual(cronOnly.startsOnTexts, ["0 7 1 */3 *"]);
    assert.strictEqual(cronOnly.startsOnFiresOn, "schedule");
    assert.deepStrictEqual(cronOnly.startsOnIsCode, [true]);

    const cronAndWords = buildOneRow("Rotate", {
      triggers: [
        buildTrigger("rotate", "quarterly", { schedule: "0 7 1 */3 *" }),
        buildTrigger("rotate", "daily", { schedule: "0 8 * * *" }),
      ],
    });
    assert.deepStrictEqual(cronAndWords.startsOnTexts, ["0 7 1 */3 *", "Daily at 08:00"]);
    assert.deepStrictEqual(cronAndWords.startsOnIsCode, [true, false]);

    // Strip order and success percentage
    const stripRow = buildOneRow("Ship", {
      newestRuns: [
        buildRun("r4", "ship", 40, { status: "running", activeStepIds: ["review"] }),
        buildRun("r3", "ship", 30, { status: "cancelled" }),
        buildRun("r2", "ship", 20, { status: "failed" }),
        buildRun("r1", "ship", 10, { status: "completed" }),
      ],
    });
    assert.deepStrictEqual(stripRow.strip, ["done", "failed", "cancelled", "working"]);
    assert.deepStrictEqual(stripRow.stripRunIds, ["r1", "r2", "r3", "r4"]);

    const successStrip = [
      ...Array.from({ length: 11 }, (_, index) =>
        buildRun(`c${String(index)}`, "ship", index, { status: "completed" }),
      ),
      buildRun("f1", "ship", 20, { status: "failed" }),
      buildRun("f2", "ship", 21, { status: "failed" }),
      buildRun("x1", "ship", 22, { status: "cancelled" }),
    ].toReversed();
    assert.strictEqual(buildOneRow("Ship", { newestRuns: successStrip }).successText, "85%");
    assert.strictEqual(
      buildOneRow("Ship", { newestRuns: [buildRun("x1", "ship", 0, { status: "cancelled" })] })
        .successText,
      "",
    );

    const stableReads = buildReads({
      workflows: [buildWorkflow("Ship")],
      newestRuns: [buildRun("r1", "ship", 0, { status: "completed" })],
    });
    assert.deepStrictEqual(buildWorkflowRows(stableReads), buildWorkflowRows(stableReads));
  });
});

describe("workflow list ordering, filtering, search, and focus fallback", () => {
  const listReads = (() => {
    const waiting = buildRun("w1", "ship", 0, { status: "running" });
    const live = buildRun("l1", "fix", 0, { status: "running", activeStepIds: ["fix"] });
    return buildReads({
      workflows: [
        buildWorkflow("Ship"),
        buildWorkflow("Backup", { description: "Copies the database offsite" }),
        buildWorkflow("Fix"),
        buildWorkflow("Audit"),
        buildWorkflow("Prune", { enabled: false }),
        buildWorkflow("Archive", { enabled: false }),
      ],
      triggers: [buildTrigger("audit", "monthly_audit", { schedule: "0 7 1 * *" })],
      newestRuns: [buildRun("f1", "backup", 0, { status: "failed" })],
      liveRuns: [waiting, live],
      waitingRunSessions: listWaitingRunSessions([
        buildWaitingSession("s1", "w1", "review", "git push"),
      ]),
    });
  })();

  it("sorts rows, counts filter buckets, builds grouped items, filters, searches, and picks focus fallbacks", () => {
    const rows = buildWorkflowRows(listReads);
    assert.deepStrictEqual(
      rows.map((row) => row.name),
      ["Ship", "Backup", "Fix", "Archive", "Audit", "Prune"],
    );

    assert.deepStrictEqual(countWorkflowsByFilter(rows), {
      all: 6,
      needsYou: 1,
      failing: 1,
      running: 1,
      off: 2,
    });

    const all = buildWorkflowListItems(rows, "all", "");
    assert.deepStrictEqual(
      all.map((item) =>
        item.kind === "group-header" ? `${item.title} ${String(item.count)}` : item.row.name,
      ),
      [
        "Needs you 1",
        "Ship",
        "Failing 1",
        "Backup",
        "Running 1",
        "Fix",
        "Everything else 3",
        "Archive",
        "Audit",
        "Prune",
      ],
    );
    assert.strictEqual(new Set(all.map((item) => item.key)).size, all.length);

    const offItems = buildWorkflowListItems(rows, "off", "");
    assert.deepStrictEqual(
      offItems.map((item) => (item.kind === "group-header" ? item.title : item.row.name)),
      ["Everything else", "Archive", "Prune"],
    );

    const searchNames = (search: string): ReadonlyArray<string> =>
      buildWorkflowListItems(rows, "all", search).flatMap((item) =>
        item.kind === "workflow-row" ? [item.row.name] : [],
      );
    assert.deepStrictEqual(searchNames("SHIP"), ["Ship"]);
    assert.deepStrictEqual(searchNames("database offsite"), ["Backup"]);
    assert.deepStrictEqual(searchNames("monthly on"), ["Audit"]);
    assert.deepStrictEqual(searchNames("monthly_audit"), ["Audit"]);
    assert.deepStrictEqual(searchNames("database ship"), []);

    assert.strictEqual(
      pickWorkflowFocusFallback(
        "workflow:archive",
        all,
        buildWorkflowListItems(rows, "all", "audit"),
      ),
      "group:everythingElse",
    );
    assert.strictEqual(
      pickWorkflowFocusFallback("workflow:ship", all, offItems),
      "workflow:archive",
    );
    assert.isNull(pickWorkflowFocusFallback("workflow:ship", all, []));
  });
});
