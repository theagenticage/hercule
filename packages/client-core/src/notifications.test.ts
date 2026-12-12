import { assert, describe, it } from "vitest";
import type { Notification, Resolution } from "@hercule/contract";
import {
  buildBoundActionRows,
  chooseNotificationDestination,
  chooseNotificationMark,
  describeFailedBuildCount,
  describeProducer,
  describeResolution,
  formatDescribeLine,
  formatUnseenCount,
  isAnsweredInThread,
  isNotificationMuted,
  parseMuteKind,
  toggleMuteKey,
} from "./notifications";

const ID = "01a06d02-c111-7a0e-8b3d-9c1f7c82ebeb";

const informational: Notification = {
  id: ID,
  kind: "triage.fyi",
  title: "Three new issues",
  producer: { type: "run", runId: ID, stepId: "notify" },
  muteKey: `workflow:${ID}`,
  subject: [],
  actions: [],
  status: "resolved",
  createdAt: "2026-09-28T09:00:00.000Z",
};

const decision: Notification = {
  ...informational,
  kind: "triage.proposal",
  actions: [{ id: "start", label: "Start", operation: null }],
  status: "open",
};

const resolution = (overrides: Partial<Resolution>): Resolution => ({
  kind: "decided",
  actor: "user",
  origin: "web",
  at: "2026-09-28T10:00:00.000Z",
  ...overrides,
});

describe("notifications formatting and state", () => {
  it("describes producers and chooses notification marks", () => {
    assert.strictEqual(describeProducer({ type: "core" }), "Hercule");
    assert.strictEqual(
      describeProducer({ type: "run", runId: ID, stepId: "notify" }),
      "Workflow run",
    );
    assert.strictEqual(describeProducer({ type: "session", sessionId: ID }), "Session");
    assert.strictEqual(describeProducer({ type: "plugin", pluginId: "gmail" }), "gmail");

    assert.strictEqual(chooseNotificationMark(decision), "decision");
    assert.strictEqual(
      chooseNotificationMark({ ...informational, kind: "core.run-failed" }),
      "failed",
    );
    assert.strictEqual(chooseNotificationMark(informational), "none");

    for (const kind of ["decided", "handled"] as const) {
      assert.strictEqual(
        chooseNotificationMark({
          ...decision,
          status: "resolved",
          resolution: resolution({ kind }),
        }),
        "done",
      );
    }

    const approval: Notification = {
      ...decision,
      kind: "core.approval",
      producer: { type: "core" },
      subject: [{ kind: "request", sessionId: ID, requestId: "req-1" }],
    };
    assert.strictEqual(chooseNotificationMark(approval), "decision");
    assert.strictEqual(
      chooseNotificationMark({ ...approval, status: "resolved", resolution: resolution({}) }),
      "done",
    );
    assert.strictEqual(
      chooseNotificationMark({
        ...decision,
        status: "resolved",
        resolution: resolution({ kind: "withdrawn", origin: "core", reason: "gone" }),
      }),
      "withdrawn",
    );
  });

  it("describes failed build counts and resolutions", () => {
    const failed: Notification = {
      ...informational,
      kind: "core.signal-build-failed",
      producer: { type: "core" },
      createdAt: "2026-09-28T07:12:00.000Z",
      failedBuildCount: 14,
    };
    const sameDay = new Date("2026-09-28T15:00:00.000Z");

    assert.strictEqual(
      describeFailedBuildCount(failed, "Europe/Amsterdam", sameDay),
      "failed 14 times since 09:12",
    );
    assert.strictEqual(
      describeFailedBuildCount({ ...failed, failedBuildCount: 1 }, "Europe/Amsterdam", sameDay),
      "failed once since 09:12",
    );
    assert.strictEqual(
      describeFailedBuildCount(failed, "Europe/Amsterdam", new Date("2026-09-30T08:00:00.000Z")),
      "failed 14 times since 28 Sep 09:12",
    );
    assert.strictEqual(
      describeFailedBuildCount(failed, "Europe/Nowhere", sameDay),
      "failed 14 times",
    );
    assert.isUndefined(describeFailedBuildCount(informational, "Europe/Amsterdam", sameDay));

    assert.strictEqual(describeResolution(resolution({})), "decided in the web app");
    assert.strictEqual(
      describeResolution(resolution({ origin: `connection:${ID}` })),
      "decided in a chat channel",
    );
    assert.strictEqual(
      describeResolution(resolution({ origin: "api" })),
      "decided through the API",
    );
    assert.strictEqual(
      describeResolution(resolution({ origin: `session:${ID}` })),
      "decided in session 7c82ebeb",
    );
    assert.strictEqual(
      describeResolution(resolution({ origin: "plugin:gmail" })),
      "decided in the gmail plugin",
    );
    assert.strictEqual(describeResolution(resolution({ origin: "core" })), "decided by Hercule");
    assert.strictEqual(
      describeResolution(resolution({ kind: "handled", origin: `connection:${ID}` })),
      "handled by an assistant",
    );
    assert.strictEqual(
      describeResolution(resolution({ kind: "withdrawn", reason: "token refreshed" })),
      "withdrawn: token refreshed",
    );
    assert.strictEqual(describeResolution(resolution({ kind: "withdrawn" })), "withdrawn");
  });

  it("builds bound action rows and formats describe lines", () => {
    const line = [
      { kind: "text", text: "Start a run of " },
      { kind: "marked", text: "Bugfix" },
    ] as const;
    assert.deepStrictEqual(
      buildBoundActionRows([
        {
          id: "start",
          label: "Start Bugfix",
          description: "Opens a session on the task.",
          operation: { op: "run.start", input: { workflowId: ID } },
          primary: true,
          describeLine: line,
        },
        {
          id: "dismiss",
          label: "Dismiss",
          operation: null,
          describeLine: [{ kind: "text", text: "Does nothing" }],
        },
      ]),
      [
        {
          id: "start",
          label: "Start Bugfix",
          primary: true,
          describeLine: line,
          runsNothing: false,
          description: "Opens a session on the task.",
        },
        {
          id: "dismiss",
          label: "Dismiss",
          primary: false,
          describeLine: [{ kind: "text", text: "Does nothing" }],
          runsNothing: true,
          description: undefined,
        },
      ],
    );

    const [row] = buildBoundActionRows([{ id: "start", label: "Start", operation: null }]);
    assert.deepStrictEqual(row?.describeLine, []);

    assert.strictEqual(formatDescribeLine(line), "Start a run of «Bugfix»");
    assert.strictEqual(
      formatDescribeLine([
        { kind: "text", text: "Send " },
        { kind: "marked", text: "ok to session Chat" },
        { kind: "text", text: " to session " },
        { kind: "marked", text: "Design" },
      ]),
      "Send «ok to session Chat» to session «Design»",
    );
  });

  it("parses and toggles mute keys and formats unseen counts", () => {
    assert.strictEqual(parseMuteKind(`workflow:${ID}`), "workflow");
    assert.strictEqual(parseMuteKind("plugin:gmail"), "plugin");
    assert.strictEqual(parseMuteKind(`assistant:${ID}`), "assistant");

    assert.isTrue(isNotificationMuted(informational, [`workflow:${ID}`]));
    assert.isFalse(isNotificationMuted(informational, ["plugin:gmail"]));
    const core: Notification = {
      id: ID,
      kind: "core.run-failed",
      title: "Nightly failed",
      producer: { type: "core" },
      subject: [],
      actions: [],
      status: "resolved",
      createdAt: "2026-09-28T09:00:00.000Z",
    };
    assert.isFalse(isNotificationMuted(core, [`workflow:${ID}`]));

    assert.deepStrictEqual(toggleMuteKey(["plugin:gmail"], `workflow:${ID}`), [
      "plugin:gmail",
      `workflow:${ID}`,
    ]);
    assert.deepStrictEqual(toggleMuteKey(["plugin:gmail", `workflow:${ID}`], "plugin:gmail"), [
      `workflow:${ID}`,
    ]);

    assert.isUndefined(formatUnseenCount(0));
    assert.strictEqual(formatUnseenCount(1), "1");
    assert.strictEqual(formatUnseenCount(99), "99");
    assert.strictEqual(formatUnseenCount(100), "99+");
  });
});

describe("where a notification leads", () => {
  const RUN = "01a06d02-c111-7a0e-8b3d-000000000001";
  const WORKFLOW = "01a06d02-c111-7a0e-8b3d-000000000002";

  it("leads to the most specific subject with a screen", () => {
    const runFailed: Notification = {
      ...informational,
      kind: "core.run-failed",
      producer: { type: "core" },
      subject: [
        { kind: "workflow", id: WORKFLOW },
        { kind: "run", id: RUN },
        { kind: "trigger", workflowId: WORKFLOW, triggerId: "nightly" },
      ],
    };
    assert.deepStrictEqual(chooseNotificationDestination(runFailed), { kind: "run", runId: RUN });

    const approval: Notification = {
      ...decision,
      kind: "core.approval",
      producer: { type: "core" },
      subject: [{ kind: "request", sessionId: ID, requestId: "req-1" }],
    };
    assert.deepStrictEqual(chooseNotificationDestination(approval), {
      kind: "thread",
      sessionId: ID,
    });

    const tripped: Notification = {
      ...decision,
      producer: { type: "core" },
      subject: [{ kind: "trigger", workflowId: WORKFLOW, triggerId: "push" }],
    };
    assert.deepStrictEqual(chooseNotificationDestination(tripped), {
      kind: "workflow",
      workflowId: WORKFLOW,
    });
  });

  it("falls back to the producer, and to nowhere for a subject with no screen", () => {
    assert.deepStrictEqual(chooseNotificationDestination(informational), {
      kind: "run",
      runId: ID,
    });
    assert.isUndefined(
      chooseNotificationDestination({
        ...informational,
        producer: { type: "core" },
        subject: [{ kind: "signalKind", id: "github/review-requested" }],
      }),
    );
  });

  it("sends an approval and a Permission Request to the thread, and answers the rest in place", () => {
    assert.isTrue(isAnsweredInThread({ ...decision, kind: "core.approval" }));
    assert.isTrue(isAnsweredInThread({ ...decision, kind: "core.permission-request" }));
    assert.isFalse(isAnsweredInThread({ ...decision, kind: "core.breaker-tripped" }));
  });
});
