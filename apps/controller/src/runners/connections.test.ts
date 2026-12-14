/**
 * Tests for how runner rows follow their connections.
 *
 * The first test covers what a controller does at boot about the runners that
 * were connected when it last stopped. A row that reads `online` means a
 * connection is open, and only that connection moves the runner off `online`.
 * A controller that was killed rather than shut down therefore leaves rows
 * that claim runners are ready when nothing is connected, and nothing later
 * corrects them. `strandedByTheLastRun` is the correction. It is tested here
 * rather than over the socket, because it is about the previous run.
 *
 * The tests at the end cover when a connection that ends during a promotion
 * freeze is written. They run here rather than over the socket, because
 * nothing on the socket shows when the controller has handled a close.
 */
import { describe, expect, it } from "vitest";
import { Deferred, Duration, Effect, Fiber, Layer, Option, Scheduler, Stream } from "effect";
import { TestClock } from "effect/testing";
import type {
  RunnerConnectivity,
  RunnerFacts,
  RunnerLifecycle,
  RunnerMetrics,
} from "@hercule/contract";
import * as SqlClient from "effect/sql/SqlClient";
import {
  FILE_DIFFS_CAPABILITY,
  FOLDER_PROBLEMS_CAPABILITY,
  PROTOCOL_VERSION,
  REPOSITORY_SKILLS_CAPABILITY,
  WORKSPACE_LIFECYCLE_CAPABILITY,
  type ControllerToRunner,
  type SessionInput,
  type SessionInputResult,
  type TextGenerationRequest,
  type WorkspaceFileDiffsRequest,
} from "@hercule/protocol";
import { hashToken } from "../credentials";
import { AfterCommit, nowIso, uuidFromString, type Change } from "../db";
import { inTransaction, TestDatabase } from "../db/testing";
import { AuditLogLayer } from "../events";
import { ControllerIdentity } from "../identity";
import { NotifierLayer } from "../notifications";
import { PromotionState, PromotionStateLayer } from "../promotion";
import { ServingPromotionStateLayer } from "../promotion/testing";
import { readEventsOfKind } from "../events/testing";
import {
  mintConnection,
  RunnerConnections,
  RunnerConnectionsLayer,
  RunnerFactsDeadline,
  type Connection,
  type Departure,
} from "./connections";
import { RunnerMetricsServiceLayer } from "../runner-metrics";
import { SettingsLayer } from "../settings";
import { runnerRepository, type RunnerHelloRecord } from "./repository";

const layer = RunnerConnectionsLayer.pipe(
  Layer.provideMerge(RunnerMetricsServiceLayer),
  Layer.provideMerge(SettingsLayer),
  Layer.provideMerge(NotifierLayer),
  Layer.provideMerge(ServingPromotionStateLayer),
  Layer.provideMerge(AuditLogLayer),
  Layer.provideMerge(TestDatabase),
);

/** One runner row as a stopped controller left it: its connectivity and lifecycle. */
interface Arranged {
  readonly connectivity: RunnerConnectivity;
  readonly lifecycle?: RunnerLifecycle;
}

const insertFleet = (rows: ReadonlyArray<Arranged>) =>
  Effect.gen(function* () {
    const runners = yield* runnerRepository;
    const at = yield* nowIso;
    return yield* inTransaction(
      Effect.forEach(rows, (row, index) =>
        runners.insert({
          name: `runner-${String(index)}`,
          connectivity: row.connectivity,
          lifecycle: row.lifecycle ?? "active",
          reserved: false,
          labels: [],
          credentialHash: hashToken(crypto.randomUUID()),
          at,
        }),
      ),
    );
  });

describe("the fleet a stopped controller left behind", () => {
  it("marks every runner that was online as unreachable, and leaves the rest alone", async () => {
    const { rows, recorded } = await Effect.runPromise(
      Effect.gen(function* () {
        const connections = yield* RunnerConnections;
        const runners = yield* runnerRepository;
        const arranged = yield* insertFleet([
          { connectivity: "online" },
          { connectivity: "offline" },
          { connectivity: "online" },
          { connectivity: "offline", lifecycle: "retired" },
          { connectivity: "online", lifecycle: "draining" },
        ]);

        yield* connections.strandedByTheLastRun;

        const rows = yield* Effect.forEach(arranged, (runner) =>
          Effect.map(runners.read(runner.id), (row) =>
            Option.match(row, {
              onNone: () => "gone",
              onSome: (one) => `${one.connectivity}/${one.lifecycle}`,
            }),
          ),
        );
        const entries = yield* readEventsOfKind("runner.stateChanged");
        return {
          rows,
          recorded: entries.map((entry) => ({
            actor: entry.actor,
            state: entry.payload["state"],
          })),
        };
      }).pipe(Effect.provide(layer), Effect.orDie),
    );

    expect(rows).toEqual([
      "unreachable/active",
      "offline/active",
      "unreachable/active",
      "offline/retired",
      // The user asked for the drain and nothing has cancelled it. A
      // controller restart does not change that.
      "unreachable/draining",
    ]);
    // No user or session asked for this, and a runner is never an actor.
    expect(recorded).toEqual([
      { actor: "system", state: "unreachable" },
      { actor: "system", state: "unreachable" },
      { actor: "system", state: "unreachable" },
    ]);
  });
});

describe("reportUnreachableRunners", () => {
  it("raises one notification per runner unreachable since before the cutoff, and one more after it came back", async () => {
    // The notifications are stamped with the test clock, pinned at `start`,
    // and a runner last seen after a notification was raised about it has
    // come back since.
    const start = Date.parse("2026-09-01T12:00:00.000Z");
    const atMinute = (minutes: number) => new Date(start + minutes * 60_000).toISOString();
    const titles = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(start);
        const sql = yield* SqlClient.SqlClient;
        const connections = yield* RunnerConnections;
        const runners = yield* runnerRepository;
        const [early, late, offline, retired] = yield* insertFleet([
          { connectivity: "unreachable" },
          { connectivity: "unreachable" },
          { connectivity: "offline" },
          { connectivity: "unreachable", lifecycle: "retired" },
        ]);
        yield* inTransaction(runners.touch(early!.id, atMinute(-30)));
        yield* inTransaction(runners.touch(late!.id, atMinute(-25)));
        yield* inTransaction(runners.touch(offline!.id, atMinute(-60)));
        yield* inTransaction(runners.touch(retired!.id, atMinute(-60)));
        const listTitles = Effect.map(
          sql<{ readonly title: string }>`SELECT title FROM notifications ORDER BY created_at, id`,
          (rows) => rows.map((row) => row.title),
        );

        yield* connections.reportUnreachableRunners(atMinute(-28));
        const first = yield* listTitles;
        yield* connections.reportUnreachableRunners(atMinute(-20));
        const second = yield* listTitles;
        // The early runner came back, and was lost again.
        yield* inTransaction(runners.touch(early!.id, atMinute(1)));
        yield* connections.reportUnreachableRunners(atMinute(2));
        const third = yield* listTitles;
        return { first, second, third };
      }).pipe(Effect.provide(layer), Effect.provide(TestClock.layer()), Effect.orDie),
    );

    expect(titles).toEqual({
      first: ["Runner runner-0 is unreachable"],
      second: ["Runner runner-0 is unreachable", "Runner runner-1 is unreachable"],
      third: [
        "Runner runner-0 is unreachable",
        "Runner runner-1 is unreachable",
        "Runner runner-0 is unreachable",
      ],
    });
  });
});

/** How long the controller's sweep waits before it tells the user about an unreachable runner. */
const GRACE_MS = 2 * 60_000;

/**
 * Drives one runner through connections and outages on the test clock, and
 * counts what the sweep raised. Each minute away runs the sweep once, as the
 * controller's runs it every 30 seconds with two minutes of grace.
 */
const flappingRunner = Effect.gen(function* () {
  yield* TestClock.setTime(Date.parse("2026-09-01T12:00:00.000Z"));
  const sql = yield* SqlClient.SqlClient;
  const connections = yield* RunnerConnections;
  const [runner] = yield* insertFleet([{ connectivity: "offline" }]);
  const id = runner!.id;
  const sweep = Effect.flatMap(nowIso, (now) =>
    connections.reportUnreachableRunners(new Date(Date.parse(now) - GRACE_MS).toISOString()),
  );
  return {
    id,
    /** Connects, answers a ping every minute for `minutes`, then ends with `departure`. */
    connectedFor: (minutes: number, departure: Departure = "unreachable") =>
      Effect.gen(function* () {
        const connection = mintConnection();
        yield* connections.greeted(id, connection, HELD, HELLO);
        for (let minute = 0; minute < minutes; minute++) {
          yield* TestClock.adjust(Duration.minutes(1));
          yield* connections.answered(id);
        }
        yield* connections.ended(id, connection, departure);
      }),
    /** Stays away for `minutes`, sweeping once a minute. */
    awayFor: (minutes: number) =>
      Effect.gen(function* () {
        for (let minute = 0; minute < minutes; minute++) {
          yield* TestClock.adjust(Duration.minutes(1));
          yield* sweep;
        }
      }),
    raised: Effect.map(
      sql<{ readonly count: number }>`
        SELECT count(*) AS count FROM notifications WHERE kind = 'core.runner-unreachable'
      `,
      (rows) => rows[0]!.count,
    ),
  };
});

const runFlapping = <A>(
  scenario: Effect.Effect<A, unknown, RunnerConnections | SqlClient.SqlClient>,
) =>
  Effect.runPromise(
    scenario.pipe(Effect.provide(layer), Effect.provide(TestClock.layer()), Effect.orDie),
  );

describe("reportUnreachableRunners while a runner's connection flaps", () => {
  it("raises one notification for an outage that outlives short reconnections, while every change stays on the record", async () => {
    const result = await runFlapping(
      Effect.gen(function* () {
        const runner = yield* flappingRunner;
        for (let cycle = 0; cycle < 5; cycle++) {
          yield* runner.connectedFor(10);
          yield* runner.awayFor(5);
        }
        return { raised: yield* runner.raised, ...(yield* readConnectivity(runner.id)) };
      }),
    );

    expect(result).toEqual({
      raised: 1,
      now: "unreachable",
      changes: Array.from({ length: 5 }, () => ["online", "unreachable"]).flat(),
    });
  });

  it("raises again only after a connection that lasted 30 minutes", async () => {
    const raised = await runFlapping(
      Effect.gen(function* () {
        const runner = yield* flappingRunner;
        const counts: Array<number> = [];
        yield* runner.connectedFor(40);
        yield* runner.awayFor(5);
        counts.push(yield* runner.raised);
        yield* runner.connectedFor(29);
        yield* runner.awayFor(5);
        counts.push(yield* runner.raised);
        yield* runner.connectedFor(30);
        yield* runner.awayFor(5);
        counts.push(yield* runner.raised);
        return counts;
      }),
    );

    expect(raised).toEqual([1, 1, 2]);
  });

  it("raises nothing for a drop within the grace after a recovery, and once for a long outage soon after it", async () => {
    const raised = await runFlapping(
      Effect.gen(function* () {
        const runner = yield* flappingRunner;
        const counts: Array<number> = [];
        yield* runner.connectedFor(40);
        yield* runner.awayFor(5);
        counts.push(yield* runner.raised);
        yield* runner.connectedFor(40);
        yield* runner.awayFor(1);
        counts.push(yield* runner.raised);
        yield* runner.connectedFor(10);
        yield* runner.awayFor(5);
        counts.push(yield* runner.raised);
        return counts;
      }),
    );

    expect(raised).toEqual([1, 1, 2]);
  });

  it("does not end a spell on a goodbye", async () => {
    const raised = await runFlapping(
      Effect.gen(function* () {
        const runner = yield* flappingRunner;
        yield* runner.connectedFor(40);
        yield* runner.awayFor(5);
        yield* runner.connectedFor(10, "offline");
        yield* runner.awayFor(60);
        yield* runner.connectedFor(10);
        yield* runner.awayFor(5);
        return yield* runner.raised;
      }),
    );

    expect(raised).toBe(1);
  });
});

describe("answered", () => {
  it("records the pong as the runner's last-seen time", async () => {
    const start = Date.parse("2026-09-01T12:00:00.000Z");
    const lastSeenAt = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(start);
        const connections = yield* RunnerConnections;
        const runners = yield* runnerRepository;
        const [runner] = yield* insertFleet([{ connectivity: "online" }]);

        yield* connections.answered(runner!.id);

        const row = yield* runners.read(runner!.id);
        return Option.getOrThrow(row).lastSeenAt;
      }).pipe(Effect.provide(layer), Effect.provide(TestClock.layer()), Effect.orDie),
    );

    expect(lastSeenAt).toBe(new Date(start).toISOString());
  });
});

/** The facts a runner reports about itself; these tests are not about the probe. */
const FACTS: RunnerFacts = {
  os: "darwin",
  arch: "arm64",
  totalMemoryBytes: 68719476736,
  docker: false,
  toolchains: [],
  harnesses: [],
  adapters: ["claude-code/claude-code"],
  identityPort: 4939,
};

const METRICS: RunnerMetrics = {
  diskFreeBytes: 200 * 1024 * 1024 * 1024,
  availableMemoryBytes: 1,
};

/** A connection these tests never write to: they test the row, not the socket. */
/** Facts that differ from `FACTS` in the harnesses, so writing them publishes `harnessesChanged`. */
const WITH_PI: RunnerFacts = {
  ...FACTS,
  harnesses: [{ name: "pi", present: true, path: "/usr/local/bin/pi" }],
};

/** Reads the paths of the harnesses in the runner's stored facts. */
const readHarnessPaths = (id: string) =>
  Effect.gen(function* () {
    const runners = yield* runnerRepository;
    return Option.getOrThrow(yield* runners.read(id)).facts?.harnesses.map(
      (harness) => harness.path,
    );
  });

/**
 * Starts `effect` on a fiber of its own and runs that fiber until it can make
 * no more progress by itself, without waiting on the clock. Returns the fiber,
 * which has then either finished or is suspended on something outside it,
 * such as a semaphore the caller holds.
 *
 * The fiber runs on a scheduler that counts the work it has queued: a yield
 * once the fiber has used its operation budget, or a fork. That work is run
 * here, synchronously, until none is left. A suspended fiber is resumed by
 * whatever wakes it, not through the scheduler, so once nothing is queued the
 * fiber cannot move on its own.
 */
const startAndRunUntilQuiet = <A, E>(
  effect: Effect.Effect<A, E>,
): Effect.Effect<Fiber.Fiber<A, E>> =>
  Effect.gen(function* () {
    const base = new Scheduler.MixedScheduler();
    const dispatchers: Array<Scheduler.SchedulerDispatcher> = [];
    let queued = 0;
    const counting: Scheduler.Scheduler = {
      executionMode: base.executionMode,
      shouldYield: (fiber) => base.shouldYield(fiber),
      makeDispatcher: () => {
        const inner = base.makeDispatcher();
        const dispatcher: Scheduler.SchedulerDispatcher = {
          scheduleTask: (task, priority) => {
            queued += 1;
            inner.scheduleTask(() => {
              queued -= 1;
              task();
            }, priority);
          },
          flush: () => inner.flush(),
        };
        dispatchers.push(dispatcher);
        return dispatcher;
      },
    };
    const fiber = yield* Effect.forkDetach(effect, { startImmediately: true }).pipe(
      Effect.provideService(Scheduler.Scheduler, counting),
    );
    while (queued > 0) for (const dispatcher of dispatchers) dispatcher.flush();
    return fiber;
  });

const HELD = { close: () => undefined, askForFacts: Effect.void, ask: () => Effect.void };

/** The hello every runner in these tests connects with. */
const HELLO = {
  binaryVersion: "0.1.0",
  protocolVersion: PROTOCOL_VERSION,
  negotiatedCapabilities: [],
  facts: FACTS,
};

/**
 * Reads the runner's connectivity now, and every connectivity change the
 * audit log recorded, oldest first. Each test has one runner, so every change
 * is about it.
 */
const readConnectivity = (id: string) =>
  Effect.gen(function* () {
    const runners = yield* runnerRepository;
    const row = Option.getOrThrow(yield* runners.read(id));
    const changes = yield* readEventsOfKind("runner.stateChanged");
    return { now: row.connectivity, changes: changes.map((entry) => entry.payload["state"]) };
  });

describe("capability gating on outbound requests and lifecycle frames", () => {
  it("gates workspaceInspect, repositorySkillsInspect, textGenerationRequest, and workspaceFileDiffsRequest on negotiated capabilities", async () => {
    const skillsRequest = {
      _tag: "repositorySkillsInspect",
      requestId: "skills-request",
      workspaceId: "workspace",
    } as const;
    const textGenRequest: TextGenerationRequest = {
      _tag: "textGenerationRequest",
      requestId: "text-generation-request",
      harnessId: "codex/codex",
      harnessAccount: {
        providerAccountId: "0199e0e7-0000-7000-8000-0000000000a1",
        harnessHome: "providers/0199e0e7-0000-7000-8000-0000000000a1",
        modelArgument: "{model}",
        credentialVariables: [],
      },
      spec: {
        model: "model",
        instructions: "Name the thread.",
        input: "Fix the login bug",
        outputSchema: { type: "object" },
      },
    };
    const fileDiffsRequest: WorkspaceFileDiffsRequest = {
      _tag: "workspaceFileDiffsRequest",
      requestId: "file-diffs-request",
      workspaceId: "workspace",
      checkoutId: "checkout",
      scope: null,
      paths: ["src/app.ts"],
    };

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const connections = yield* RunnerConnections;
        const [runner] = yield* insertFleet([{ connectivity: "offline" }]);
        const written: Array<ControllerToRunner> = [];
        const ask = {
          ...HELD,
          ask: (frame: ControllerToRunner) => Effect.sync(() => written.push(frame)),
        };

        const textGenOffline = yield* connections.sendRequest(
          runner!.id,
          textGenRequest,
          Duration.infinity,
        );

        yield* connections.greeted(runner!.id, mintConnection(), ask, HELLO);
        const inspectUnsupported = yield* connections.asked(
          runner!.id,
          { _tag: "workspaceInspect", requestId: "inspect-request", workspaceId: "workspace" },
          Duration.infinity,
        );
        const textGenUnsupported = yield* connections.sendRequest(
          runner!.id,
          textGenRequest,
          Duration.infinity,
        );
        const fileDiffsUnsupported = yield* connections.sendRequest(
          runner!.id,
          fileDiffsRequest,
          Duration.infinity,
        );

        yield* connections.greeted(runner!.id, mintConnection(), ask, {
          ...HELLO,
          negotiatedCapabilities: [WORKSPACE_LIFECYCLE_CAPABILITY],
        });
        const skillsUnsupported = yield* connections.sendRequest(
          runner!.id,
          skillsRequest,
          Duration.infinity,
        );
        const writtenBeforeCapable = written.length;

        const skillsConn = mintConnection();
        yield* connections.greeted(runner!.id, skillsConn, ask, {
          ...HELLO,
          negotiatedCapabilities: [REPOSITORY_SKILLS_CAPABILITY],
        });
        const askingSkills = yield* Effect.forkChild(
          connections.asked(runner!.id, skillsRequest, Duration.infinity),
        );
        yield* Effect.yieldNow;
        yield* connections.reportedAnswer(runner!.id, skillsConn, {
          _tag: "repositorySkillsInspection",
          requestId: skillsRequest.requestId,
          workspaceId: skillsRequest.workspaceId,
          outcome: { status: "listed", skills: [], skipped: [], truncated: false },
        });
        const skillsAnswer = yield* Fiber.join(askingSkills);

        yield* connections.greeted(runner!.id, mintConnection(), ask, {
          ...HELLO,
          negotiatedCapabilities: [FILE_DIFFS_CAPABILITY],
        });
        const fileDiffsSent = yield* connections.sendRequest(
          runner!.id,
          fileDiffsRequest,
          Duration.millis(20),
        );

        return {
          textGenOffline,
          inspectUnsupported,
          textGenUnsupported,
          fileDiffsUnsupported,
          skillsUnsupported,
          writtenBeforeCapable,
          skillsAnswer,
          fileDiffsSent,
          written,
        };
      }).pipe(Effect.provide(layer)),
    );

    expect(result.textGenOffline).toEqual({ _tag: "notSent" });
    expect(Option.isNone(result.inspectUnsupported)).toBe(true);
    expect(result.textGenUnsupported).toEqual({ _tag: "notSent" });
    expect(result.fileDiffsUnsupported).toEqual({ _tag: "notSent" });
    expect(result.skillsUnsupported).toEqual({ _tag: "notSent" });
    expect(result.writtenBeforeCapable).toBe(0);
    expect(result.skillsAnswer).toEqual(
      Option.some({
        _tag: "repositorySkillsInspection",
        requestId: skillsRequest.requestId,
        workspaceId: skillsRequest.workspaceId,
        outcome: { status: "listed", skills: [], skipped: [], truncated: false },
      }),
    );
    expect(result.fileDiffsSent).toEqual({ _tag: "sent", answer: Option.none() });
    expect(result.written).toEqual([skillsRequest, fileDiffsRequest]);
  });

  it("refuses attachment, dispose, and detach frames when a capable runner reconnects without safe lifecycle support", async () => {
    const frames = [
      {
        label: "attachment",
        frame: {
          _tag: "workspaceProvision",
          workspaceId: "workspace-attachment",
          kind: "primary",
          attachment: { path: "/checkout", remoteName: "origin" },
          checkouts: [],
        } as const,
        expectedReport: { workspaceId: "workspace-attachment", status: "failed" },
      },
      {
        label: "ordinary-disposal",
        frame: {
          _tag: "workspaceDispose",
          workspaceId: "workspace",
          requestId: "ordinary-disposal",
        } as const,
        expectedReport: {
          workspaceId: "workspace",
          requestId: "ordinary-disposal",
          status: "failed",
        },
      },
      {
        label: "forced-disposal",
        frame: {
          _tag: "workspaceDispose",
          workspaceId: "workspace",
          requestId: "forced-disposal",
          discardChanges: true,
        } as const,
        expectedReport: {
          workspaceId: "workspace",
          requestId: "forced-disposal",
          status: "failed",
        },
      },
      {
        label: "detach-registration",
        frame: {
          _tag: "workspaceDetach",
          workspaceId: "workspace",
          requestId: "detach-registration",
        } as const,
        expectedReport: {
          workspaceId: "workspace",
          requestId: "detach-registration",
          status: "failed",
        },
      },
    ];

    for (const { label, frame, expectedReport } of frames) {
      const written: Array<ControllerToRunner> = [];
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const connections = yield* RunnerConnections;
          const [runner] = yield* insertFleet([{ connectivity: "offline" }]);
          const hello = {
            binaryVersion: "0.1.0",
            protocolVersion: PROTOCOL_VERSION,
            negotiatedCapabilities: [WORKSPACE_LIFECYCLE_CAPABILITY],
            facts: FACTS,
          };
          yield* connections.greeted(runner!.id, mintConnection(), HELD, hello);
          yield* connections.greeted(
            runner!.id,
            mintConnection(),
            { ...HELD, ask: (message) => Effect.sync(() => written.push(message)) },
            { ...hello, negotiatedCapabilities: [] },
          );
          const sent = yield* connections.tell(runner!.id, frame);
          const report = yield* connections.fleetTraffic.pipe(Stream.runHead);
          return { sent, report: Option.getOrThrow(report) };
        }).pipe(Effect.provide(layer)),
      );
      expect(result.sent, label).toBe(false);
      expect(written, label).toEqual([]);
      expect(result.report, label).toMatchObject({
        _tag: "workspaceReported",
        report: expectedReport,
      });
      if (result.report._tag !== "workspaceReported") throw new Error("Expected workspace failure");
      expect(result.report.report.message, label).toMatch(/upgrade/i);
    }
  });
});

describe("connection lifecycle and stale connection isolation", () => {
  it("preserves draining on drop and ignores late reports and close events from a replaced connection", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const connections = yield* RunnerConnections;
        const runners = yield* runnerRepository;
        const [draining, active] = yield* insertFleet([
          { connectivity: "offline", lifecycle: "draining" },
          { connectivity: "offline" },
        ]);

        const drainingConn = mintConnection();
        yield* connections.greeted(draining!.id, drainingConn, HELD, HELLO);
        yield* connections.ended(draining!.id, drainingConn, "unreachable");
        const drainingRow = Option.getOrThrow(yield* runners.read(draining!.id));

        const older = mintConnection();
        const newer = mintConnection();
        yield* connections.greeted(active!.id, older, HELD, HELLO);
        yield* connections.greeted(active!.id, newer, HELD, {
          ...HELLO,
          facts: { ...FACTS, docker: true },
        });
        yield* connections.reportedFacts(active!.id, older, { ...FACTS, docker: false });
        yield* connections.reportedMetrics(active!.id, older, METRICS);
        yield* connections.ended(active!.id, older, "unreachable");

        const sql = yield* SqlClient.SqlClient;
        const history = yield* sql<{ minute: number }>`SELECT minute FROM runner_metrics`;
        const activeRow = Option.getOrThrow(yield* runners.read(active!.id));
        const activeEvents = yield* readEventsOfKind("runner.stateChanged");
        return {
          drainingRow,
          activeRow,
          history,
          activeStates: activeEvents
            .filter((entry) => entry.payload["runnerId"] === active!.id)
            .map((entry) => entry.payload["state"]),
        };
      }).pipe(Effect.provide(layer), Effect.orDie),
    );

    expect(result.drainingRow.connectivity).toBe("unreachable");
    expect(result.drainingRow.lifecycle).toBe("draining");
    expect(result.activeRow.connectivity).toBe("online");
    expect(result.activeRow.facts?.docker, "the newer connection's hello still stands").toBe(true);
    expect(result.activeRow.metrics, "stale metrics are not a reading of this machine").toBeNull();
    expect(result.history, "stale metrics add nothing to the history").toEqual([]);
    expect(result.activeStates).toEqual(["online"]);
  });
});

describe("a facts report", () => {
  const readTrafficAfterReports = (reports: ReadonlyArray<RunnerFacts>) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const connections = yield* RunnerConnections;
        const [runner] = yield* insertFleet([{ connectivity: "offline" }]);
        const connection = mintConnection();
        yield* connections.greeted(runner!.id, connection, HELD, HELLO);
        for (const facts of reports)
          yield* connections.reportedFacts(runner!.id, connection, facts);
        yield* connections.placementsChanged(runner!.id);
        const traffic = yield* connections.fleetTraffic.pipe(Stream.runHead);
        return { runnerId: runner!.id, traffic: Option.getOrThrow(traffic) };
      }).pipe(Effect.provide(layer), Effect.orDie),
    );

  it("publishes harnessesChanged when harnesses or adapters change, and nothing for unrelated or identical reports", async () => {
    const withPi = {
      ...FACTS,
      harnesses: [{ name: "pi", present: true, path: "/bin/pi" }],
    };
    for (const [label, reports] of [
      ["harness appears", [withPi]],
      ["adapter added", [{ ...FACTS, adapters: [...FACTS.adapters, "pi/pi"] }]],
      [
        "harness moves",
        [withPi, { ...withPi, harnesses: [{ name: "pi", present: true, path: "/opt/pi" }] }],
      ],
      ["harness disappears", [withPi, FACTS]],
    ] as const) {
      const { runnerId, traffic } = await readTrafficAfterReports(reports);
      expect(traffic, label).toEqual({ _tag: "harnessesChanged", runnerId });
    }

    const unchanged = await readTrafficAfterReports([
      FACTS,
      { ...FACTS, docker: true, totalMemoryBytes: 1 },
    ]);
    expect(unchanged.traffic, "unrelated changes").toEqual({
      _tag: "placementsChanged",
      runnerId: unchanged.runnerId,
    });
  });

  it("from a replaced connection cannot overwrite the facts a hello recorded, even when it is written between the hello's commit and the new connection", async () => {
    // The replaced connection's report starts while the second hello's
    // changes are published, after its commit and before the new connection
    // is registered, and runs until it can go no further by itself. With
    // nothing ordering it with the hello, it finishes there.
    let betweenCommitAndRegistration: Effect.Effect<void> = Effect.void;
    let report: Fiber.Fiber<void, unknown> | undefined;
    let finishedBeforeRegistration: boolean | undefined;
    const harnesses = await Effect.runPromise(
      Effect.gen(function* () {
        const connections = yield* RunnerConnections;
        const [runner] = yield* insertFleet([{ connectivity: "offline" }]);
        const older = mintConnection();
        yield* connections.greeted(runner!.id, older, HELD, HELLO);

        betweenCommitAndRegistration = Effect.gen(function* () {
          betweenCommitAndRegistration = Effect.void;
          report = yield* startAndRunUntilQuiet(
            connections.reportedFacts(runner!.id, older, WITH_PI),
          );
          finishedBeforeRegistration = report.pollUnsafe() !== undefined;
        });
        yield* connections.greeted(runner!.id, mintConnection(), HELD, HELLO);
        yield* Fiber.join(report!);
        return yield* readHarnessPaths(runner!.id);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            layer,
            Layer.succeed(AfterCommit)({
              publish: () => Effect.suspend(() => betweenCommitAndRegistration),
            }),
          ),
        ),
        Effect.orDie,
      ),
    );

    expect(finishedBeforeRegistration, "the report waits for the hello").toBe(false);
    expect(harnesses, "the new hello's facts still stand").toEqual([]);
  });
});

describe("a folder problems report", () => {
  const STUCK = {
    path: "/home/rogier/.hercule/runner/scratch/0199e0e7-2222-7000-8000-000000000000",
    since: "2026-12-01T12:14:00.000Z",
    reason: "It holds folders owned by root, such as bin/Debug.",
    fixable: true,
  };
  /** What the contract shows for `STUCK`: the controller builds the command from the path. */
  const STUCK_AS_PROBLEM = {
    kind: "folderNotRemoved",
    path: STUCK.path,
    since: STUCK.since,
    reason: STUCK.reason,
    fix: `sudo rm -rf -- '${STUCK.path}'`,
  };
  const HELLO_WITH_FOLDER_PROBLEMS = {
    ...HELLO,
    negotiatedCapabilities: [FOLDER_PROBLEMS_CAPABILITY],
  };

  /** Runs `body` with a runner greeted on the returned connection, and collects what is announced. */
  const run = <A>(
    hello: RunnerHelloRecord,
    body: (
      runnerId: string,
      connection: Connection,
      announced: () => ReadonlyArray<Change>,
    ) => Effect.Effect<A, unknown, RunnerConnections | SqlClient.SqlClient>,
  ) => {
    const published: Array<Change> = [];
    return Effect.runPromise(
      Effect.gen(function* () {
        const connections = yield* RunnerConnections;
        const [runner] = yield* insertFleet([{ connectivity: "offline" }]);
        const connection = mintConnection();
        yield* connections.greeted(runner!.id, connection, HELD, hello);
        published.length = 0;
        return yield* body(runner!.id, connection, () => published);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            layer,
            Layer.succeed(AfterCommit)({
              publish: (changes) =>
                Effect.sync(() => {
                  published.push(...changes);
                }),
            }),
          ),
        ),
        Effect.orDie,
      ),
    );
  };

  const readProblems = (runnerId: string) =>
    Effect.gen(function* () {
      const runners = yield* runnerRepository;
      return Option.getOrThrow(yield* runners.read(runnerId)).problems;
    });

  it("stores and announces changes only, builds safe fix commands, ignores replaced connections, preserves/clears across hello, orders exit problem first, and tolerates corrupt rows", async () => {
    const result = await run(HELLO_WITH_FOLDER_PROBLEMS, (runnerId, connection, announced) =>
      Effect.gen(function* () {
        const connections = yield* RunnerConnections;
        const runners = yield* runnerRepository;
        yield* connections.reportedFolderProblems(runnerId, connection, [STUCK]);
        const stored = yield* readProblems(runnerId);
        const afterFirst = announced().length;
        yield* connections.reportedFolderProblems(runnerId, connection, [STUCK]);
        const afterRepeat = announced().length;
        yield* connections.reportedFolderProblems(runnerId, connection, []);
        const afterClear = announced().length;
        const clearedProblems = yield* readProblems(runnerId);

        // Replaced connection is ignored.
        const secondConn = mintConnection();
        yield* connections.greeted(runnerId, secondConn, HELD, HELLO_WITH_FOLDER_PROBLEMS);
        const beforeStale = announced().length;
        yield* connections.reportedFolderProblems(runnerId, connection, [STUCK]);
        const afterStale = announced().length - beforeStale;
        const staleProblems = yield* readProblems(runnerId);

        // Safe fix commands only for fixable scratch paths.
        const SESSION = "0199e0e7-2222-7000-8000-000000000000";
        yield* connections.reportedFolderProblems(runnerId, secondConn, [
          { ...STUCK, path: `/data/scratch/${SESSION}`, fixable: false },
          { ...STUCK, path: "/home", fixable: true },
          { ...STUCK, path: "/data/projects/webshop", fixable: true },
          { ...STUCK, path: `/data/a\nrm -rf ~/scratch/${SESSION}`, fixable: true },
          { ...STUCK, path: `/data/it's/scratch/${SESSION}`, fixable: true },
        ]);
        const fixes = (yield* readProblems(runnerId)).map((problem) =>
          problem.kind === "folderNotRemoved" ? problem.fix : undefined,
        );

        // Exit problem listed first; capable hello clears exit problem but keeps folder problems; non-capable hello clears folder problems.
        yield* connections.reportedFolderProblems(runnerId, secondConn, [STUCK]);
        yield* inTransaction(
          runners.recordExitProblem(runnerId, "It exited with code 1.", "2026-12-01T12:10:00.000Z"),
        );
        const withExit = yield* readProblems(runnerId);
        yield* connections.greeted(runnerId, mintConnection(), HELD, HELLO_WITH_FOLDER_PROBLEMS);
        const afterCapableHello = yield* readProblems(runnerId);
        yield* connections.greeted(runnerId, mintConnection(), HELD, HELLO);
        const afterLegacyHello = yield* readProblems(runnerId);

        // Corrupt JSON rows read as empty.
        const sql = yield* SqlClient.SqlClient;
        yield* inTransaction(
          sql`UPDATE runners SET exit_problem = '{"since": 1}', folder_problems = 'not json'
              WHERE id = ${uuidFromString(runnerId)}`,
        );
        const corruptProblems = yield* readProblems(runnerId);

        return {
          runnerId,
          stored,
          afterFirst,
          afterRepeat,
          afterClear,
          clearedProblems,
          announcedRunner: announced()[0],
          afterStale,
          staleProblems,
          fixes,
          withExit,
          afterCapableHello,
          afterLegacyHello,
          corruptProblems,
          session: SESSION,
        };
      }),
    );

    expect(result.stored).toEqual([STUCK_AS_PROBLEM]);
    expect(result.afterFirst).toBe(1);
    expect(result.announcedRunner).toEqual({
      _tag: "record",
      topic: "runner",
      id: result.runnerId,
      kind: "updated",
    });
    expect(result.afterRepeat, "a repeated list announces nothing").toBe(1);
    expect(result.afterClear, "a changed list announces again").toBe(2);
    expect(result.clearedProblems).toEqual([]);
    expect(result.afterStale).toBe(0);
    expect(result.staleProblems).toEqual([]);
    expect(result.fixes).toEqual([
      null,
      null,
      null,
      null,
      `sudo rm -rf -- '/data/it'\\''s/scratch/${result.session}'`,
    ]);
    expect(result.withExit).toEqual([
      { kind: "exited", since: "2026-12-01T12:10:00.000Z", error: "It exited with code 1." },
      STUCK_AS_PROBLEM,
    ]);
    expect(result.afterCapableHello).toEqual([STUCK_AS_PROBLEM]);
    expect(result.afterLegacyHello).toEqual([]);
    expect(result.corruptProblems).toEqual([]);
  });

  it("from a replaced connection cannot overwrite the list a hello cleared, even when it is written between the hello's commit and the new connection", async () => {
    // While the second hello's changes are published, which happens after its
    // commit and before the new connection is registered, the replaced
    // connection's report is started and runs until it can go no further by
    // itself. With nothing ordering it with the hello, it finishes there.
    let betweenCommitAndRegistration: Effect.Effect<void> = Effect.void;
    let report: Fiber.Fiber<void, unknown> | undefined;
    let finishedBeforeRegistration: boolean | undefined;
    const problems = await Effect.runPromise(
      Effect.gen(function* () {
        const connections = yield* RunnerConnections;
        const [runner] = yield* insertFleet([{ connectivity: "offline" }]);
        const older = mintConnection();
        yield* connections.greeted(runner!.id, older, HELD, HELLO_WITH_FOLDER_PROBLEMS);

        betweenCommitAndRegistration = Effect.gen(function* () {
          betweenCommitAndRegistration = Effect.void;
          report = yield* startAndRunUntilQuiet(
            connections.reportedFolderProblems(runner!.id, older, [STUCK]),
          );
          finishedBeforeRegistration = report.pollUnsafe() !== undefined;
        });
        yield* connections.greeted(runner!.id, mintConnection(), HELD, HELLO_WITH_FOLDER_PROBLEMS);
        yield* Fiber.join(report!);
        return yield* readProblems(runner!.id);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            layer,
            Layer.succeed(AfterCommit)({
              publish: () => Effect.suspend(() => betweenCommitAndRegistration),
            }),
          ),
        ),
        Effect.orDie,
      ),
    );

    expect(finishedBeforeRegistration, "the report waits for the hello").toBe(false);
    expect(problems).toEqual([]);
  });
});

describe("refreshedFacts", () => {
  it("still wakes a caller with the report after another caller timed out", async () => {
    const { impatient, patient, asked } = await Effect.runPromise(
      Effect.gen(function* () {
        const connections = yield* RunnerConnections;
        const [runner] = yield* insertFleet([{ connectivity: "offline" }]);
        const connection = mintConnection();
        let asked = 0;
        const patientAsked = yield* Deferred.make<void>();
        yield* connections.greeted(
          runner!.id,
          connection,
          {
            ...HELD,
            askForFacts: Effect.suspend(() => {
              asked += 1;
              return Deferred.succeed(patientAsked, undefined);
            }),
          },
          HELLO,
        );

        // A caller starts waiting before it asks the runner, so once the patient
        // caller has asked, it is waiting for the report.
        const patientCaller = yield* Effect.forkChild(connections.refreshedFacts(runner!.id));
        yield* Deferred.await(patientAsked);
        // The impatient caller waits on the same report and times out at once:
        // nothing has reported yet.
        const impatient = yield* connections
          .refreshedFacts(runner!.id)
          .pipe(Effect.provideService(RunnerFactsDeadline, Duration.zero));

        yield* connections.reportedFacts(runner!.id, connection, { ...FACTS, docker: true });
        // Moves the clock past the patient caller's deadline, so a caller the
        // report did not wake ends with false instead of waiting forever.
        yield* TestClock.adjust(Duration.minutes(1));
        return { impatient, patient: yield* Fiber.join(patientCaller), asked };
      }).pipe(Effect.provide(layer), Effect.provide(TestClock.layer()), Effect.orDie),
    );

    expect(impatient).toBe(false);
    expect(patient).toBe(true);
    expect(asked, "every caller asks, whether or not another caller is waiting").toBe(2);
  });
});

/** A frame that carries an input, as a send of that input writes it. */
const INPUT_FRAME: SessionInput = {
  _tag: "sessionInput",
  requestId: "input-1",
  sessionId: "session-1",
  input: { text: "hello" },
};

describe("sendFrameCarryingInput", () => {
  it("returns notSent when disconnected, resolves with the runner's answer, and returns sent(none) if the connection drops after write", async () => {
    const disconnected = await Effect.runPromise(
      Effect.gen(function* () {
        const connections = yield* RunnerConnections;
        return yield* connections.sendFrameCarryingInput(
          crypto.randomUUID(),
          INPUT_FRAME,
          Duration.infinity,
        );
      }).pipe(Effect.provide(layer)),
    );
    expect(disconnected).toEqual({ _tag: "notSent" });

    const answered = await Effect.runPromise(
      Effect.gen(function* () {
        const connections = yield* RunnerConnections;
        const [runner] = yield* insertFleet([{ connectivity: "offline" }]);
        const written: Array<ControllerToRunner> = [];
        const connection = mintConnection();
        yield* connections.greeted(
          runner!.id,
          connection,
          { ...HELD, ask: (frame) => Effect.sync(() => written.push(frame)) },
          HELLO,
        );

        const sending = yield* Effect.forkChild(
          connections.sendFrameCarryingInput(runner!.id, INPUT_FRAME, Duration.infinity),
        );
        while (written.length === 0) yield* Effect.yieldNow;
        const answer: SessionInputResult = {
          _tag: "sessionInputResult",
          requestId: INPUT_FRAME.requestId,
          ok: true,
          delivery: "opened",
        };
        yield* connections.reportedAnswer(runner!.id, connection, answer);
        return { written, sent: yield* Fiber.join(sending), answer };
      }).pipe(Effect.provide(layer)),
    );
    expect(answered.written).toEqual([INPUT_FRAME]);
    expect(answered.sent).toEqual({ _tag: "sent", answer: Option.some(answered.answer) });

    const dropped = await Effect.runPromise(
      Effect.gen(function* () {
        const connections = yield* RunnerConnections;
        const [runner] = yield* insertFleet([{ connectivity: "offline" }]);
        const connection = mintConnection();
        const written: Array<ControllerToRunner> = [];
        yield* connections.greeted(
          runner!.id,
          connection,
          {
            ...HELD,
            ask: (frame) =>
              Effect.andThen(
                Effect.sync(() => written.push(frame)),
                Effect.asVoid(
                  Effect.forkDetach(connections.ended(runner!.id, connection, "unreachable")),
                ),
              ),
          },
          HELLO,
        );
        const sent = yield* connections.sendFrameCarryingInput(
          runner!.id,
          INPUT_FRAME,
          Duration.infinity,
        );
        return { sent, written };
      }).pipe(Effect.provide(layer)),
    );
    expect(dropped.written).toEqual([INPUT_FRAME]);
    expect(dropped.sent).toEqual({ _tag: "sent", answer: Option.none() });
  });
});

/**
 * The connections over a promotion state that can freeze and seal. The
 * identity signs with a fixed run of bytes: these tests check what is written
 * around a promotion, not the key.
 */
const promotableLayer = RunnerConnectionsLayer.pipe(
  Layer.provideMerge(RunnerMetricsServiceLayer),
  Layer.provideMerge(SettingsLayer),
  Layer.provideMerge(NotifierLayer),
  Layer.provideMerge(
    PromotionStateLayer.pipe(
      Layer.provide(
        Layer.succeed(ControllerIdentity, {
          ensure: Effect.die("not used"),
          readOrDie: Effect.die("not used"),
          sign: () => Effect.succeed(new Uint8Array(64).fill(7)),
        }),
      ),
    ),
  ),
  Layer.provideMerge(AuditLogLayer),
  Layer.provideMerge(TestDatabase),
);

/** The promotion token every freeze in these tests is for. */
const PROMOTION_TOKEN = "0199f0b7-0000-7000-8000-00000000aaaa";

/**
 * Inserts an offline runner, connects it over `connection`, and returns its
 * id. The hello moves the row to online, which records the first change.
 */
const connectRunner = (connection: Connection) =>
  Effect.gen(function* () {
    const connections = yield* RunnerConnections;
    const [runner] = yield* insertFleet([{ connectivity: "offline" }]);
    yield* connections.greeted(runner!.id, connection, HELD, HELLO);
    return runner!.id;
  });

/**
 * Freezes the controller for `PROMOTION_TOKEN`, as a promotion transfer does.
 * The database copy is left out, so the database still accepts writes: a
 * write that ignores the freeze then shows up in the row instead of failing.
 */
const freeze = Effect.flatMap(PromotionState, (promotion) =>
  promotion.freeze(PROMOTION_TOKEN, new Date(Date.now() + 3_600_000)),
);

/**
 * Ends the freeze, as a cancelled transfer does, and then writes the held
 * departures, as the controller daemon does each time the controller serves
 * again.
 */
const thawAndRecordHeldDepartures = Effect.gen(function* () {
  const promotion = yield* PromotionState;
  const connections = yield* RunnerConnections;
  expect(yield* promotion.thaw(PROMOTION_TOKEN)).toBe(true);
  yield* connections.recordHeldDepartures;
});

/**
 * A promotion freeze copies the database, so a write after the copy would be
 * lost on the new machine. A connection that ends while frozen therefore
 * leaves its runner online until the freeze ends, and once the controller is
 * sealed it never moves the runner off online: the runner follows the new
 * address instead. The socket holds a hello that arrives while frozen until
 * the thaw, so these tests call `greeted` only while serving.
 */
describe("a connection that ends during a promotion freeze", () => {
  it("defers offline/unreachable departures until thaw, handles reconnect ordering on thaw, and skips departures once sealed", async () => {
    for (const departure of [
      "unreachable",
      "offline",
    ] as const satisfies ReadonlyArray<Departure>) {
      const { frozen, thawed } = await Effect.runPromise(
        Effect.gen(function* () {
          const connections = yield* RunnerConnections;
          const connection = mintConnection();
          const id = yield* connectRunner(connection);
          yield* freeze;
          yield* connections.ended(id, connection, departure);
          const frozen = yield* readConnectivity(id);
          yield* thawAndRecordHeldDepartures;
          return { frozen, thawed: yield* readConnectivity(id) };
        }).pipe(Effect.provide(promotableLayer), Effect.orDie),
      );
      expect(frozen, `frozen ${departure}`).toEqual({ now: "online", changes: ["online"] });
      expect(thawed, `thawed ${departure}`).toEqual({
        now: departure,
        changes: ["online", departure],
      });
    }

    for (const { written, helloFirst, changes } of [
      { written: "hello first", helloFirst: true, changes: ["online"] },
      {
        written: "departure first",
        helloFirst: false,
        changes: ["online", "unreachable", "online"],
      },
    ]) {
      const connectivity = await Effect.runPromise(
        Effect.gen(function* () {
          const connections = yield* RunnerConnections;
          const promotion = yield* PromotionState;
          const first = mintConnection();
          const id = yield* connectRunner(first);
          yield* freeze;
          yield* connections.ended(id, first, "unreachable");
          expect(yield* promotion.thaw(PROMOTION_TOKEN)).toBe(true);
          const greetAgain = connections.greeted(id, mintConnection(), HELD, HELLO);
          if (helloFirst) {
            yield* greetAgain;
            yield* connections.recordHeldDepartures;
          } else {
            yield* connections.recordHeldDepartures;
            yield* greetAgain;
          }
          return yield* readConnectivity(id);
        }).pipe(Effect.provide(promotableLayer), Effect.orDie),
      );
      expect(connectivity, written).toEqual({ now: "online", changes });
    }

    for (const { ends, endsBeforeSeal } of [
      { ends: "before seal", endsBeforeSeal: true },
      { ends: "after seal", endsBeforeSeal: false },
    ]) {
      const connectivity = await Effect.runPromise(
        Effect.gen(function* () {
          const connections = yield* RunnerConnections;
          const promotion = yield* PromotionState;
          const connection = mintConnection();
          const id = yield* connectRunner(connection);
          yield* freeze;
          const end = connections.ended(id, connection, "unreachable");
          if (endsBeforeSeal) yield* end;
          yield* promotion.seal(PROMOTION_TOKEN, "http://b.test:4937");
          if (!endsBeforeSeal) yield* end;
          yield* connections.recordHeldDepartures;
          return yield* readConnectivity(id);
        }).pipe(Effect.provide(promotableLayer), Effect.orDie),
      );
      expect(connectivity, ends).toEqual({ now: "online", changes: ["online"] });
    }
  });
});

describe("a folder problems report during a promotion freeze", () => {
  const REPORTED = [
    {
      path: "/data/scratch/a",
      since: "2026-12-01T12:14:00.000Z",
      reason: "EBUSY: resource busy or locked",
      fixable: false,
    },
  ];
  const readFolders = (id: string) =>
    Effect.gen(function* () {
      const runners = yield* runnerRepository;
      return Option.getOrThrow(yield* runners.read(id)).problems.map((problem) =>
        problem.kind === "folderNotRemoved" ? problem.path : problem.kind,
      );
    });

  it("defers writes until thaw, drops on reconnect or stale connection, and skips once sealed", async () => {
    const thawed = await Effect.runPromise(
      Effect.gen(function* () {
        const connections = yield* RunnerConnections;
        const connection = mintConnection();
        const id = yield* connectRunner(connection);
        yield* freeze;
        yield* connections.reportedFolderProblems(id, connection, REPORTED);
        const frozen = yield* readFolders(id);
        yield* thawAndRecordHeldDepartures;
        yield* connections.recordHeldFolderProblems;
        return { frozen, after: yield* readFolders(id) };
      }).pipe(Effect.provide(promotableLayer), Effect.orDie),
    );
    expect(thawed.frozen).toEqual([]);
    expect(thawed.after).toEqual(["/data/scratch/a"]);

    const reconnected = await Effect.runPromise(
      Effect.gen(function* () {
        const connections = yield* RunnerConnections;
        const promotion = yield* PromotionState;
        const first = mintConnection();
        const id = yield* connectRunner(first);
        yield* freeze;
        yield* connections.reportedFolderProblems(id, first, REPORTED);
        expect(yield* promotion.thaw(PROMOTION_TOKEN)).toBe(true);
        yield* connections.greeted(id, mintConnection(), HELD, HELLO);
        yield* connections.recordHeldFolderProblems;
        return yield* readFolders(id);
      }).pipe(Effect.provide(promotableLayer), Effect.orDie),
    );
    expect(reconnected).toEqual([]);

    const staleIgnored = await Effect.runPromise(
      Effect.gen(function* () {
        const connections = yield* RunnerConnections;
        const promotion = yield* PromotionState;
        const older = mintConnection();
        const id = yield* connectRunner(older);
        const current = mintConnection();
        yield* connections.greeted(id, current, HELD, HELLO);
        yield* freeze;
        yield* connections.reportedFolderProblems(id, current, REPORTED);
        yield* connections.reportedFolderProblems(id, older, [
          { ...REPORTED[0]!, path: "/data/scratch/stale" },
        ]);
        expect(yield* promotion.thaw(PROMOTION_TOKEN)).toBe(true);
        yield* connections.recordHeldFolderProblems;
        return yield* readFolders(id);
      }).pipe(Effect.provide(promotableLayer), Effect.orDie),
    );
    expect(staleIgnored).toEqual(["/data/scratch/a"]);

    const sealed = await Effect.runPromise(
      Effect.gen(function* () {
        const connections = yield* RunnerConnections;
        const promotion = yield* PromotionState;
        const connection = mintConnection();
        const id = yield* connectRunner(connection);
        yield* freeze;
        yield* connections.reportedFolderProblems(id, connection, REPORTED);
        yield* promotion.seal(PROMOTION_TOKEN, "http://b.test:4937");
        yield* connections.recordHeldFolderProblems;
        return yield* readFolders(id);
      }).pipe(Effect.provide(promotableLayer), Effect.orDie),
    );
    expect(sealed).toEqual([]);
  });

  it("is not lost when the same connection sends a newer one while the held one is being written", async () => {
    const newer = [{ ...REPORTED[0]!, path: "/data/scratch/newer" }];
    let whileWriting: Effect.Effect<void> = Effect.void;
    let report: Fiber.Fiber<void> | undefined;
    const written = await Effect.runPromise(
      Effect.gen(function* () {
        const connections = yield* RunnerConnections;
        const promotion = yield* PromotionState;
        const connection = mintConnection();
        const id = yield* connectRunner(connection);
        yield* freeze;
        yield* connections.reportedFolderProblems(id, connection, REPORTED);

        // The write announces the runner after its commit, and before the held
        // report is taken off the list. The newer report arrives then; it waits
        // for the write to end, as every report does.
        whileWriting = Effect.gen(function* () {
          whileWriting = Effect.void;
          report = yield* Effect.forkDetach(
            Effect.orDie(connections.reportedFolderProblems(id, connection, newer)),
            { startImmediately: true },
          );
        });
        expect(yield* promotion.thaw(PROMOTION_TOKEN)).toBe(true);
        yield* connections.recordHeldFolderProblems;
        // The newer report's own write follows the first one's.
        yield* Fiber.join(report!);
        return yield* readFolders(id);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            promotableLayer,
            Layer.succeed(AfterCommit)({
              publish: () => Effect.suspend(() => whileWriting),
            }),
          ),
        ),
        Effect.orDie,
      ),
    );

    expect(written).toEqual(["/data/scratch/newer"]);
  });
});

describe("a facts report during a promotion freeze", () => {
  it("is written once the controller serves again, waking the caller waiting for it and publishing harnessesChanged after the write", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const connections = yield* RunnerConnections;
        const promotion = yield* PromotionState;
        const [runner] = yield* insertFleet([{ connectivity: "offline" }]);
        const id = runner!.id;
        const connection = mintConnection();
        const asked = yield* Deferred.make<void>();
        yield* connections.greeted(
          id,
          connection,
          { ...HELD, askForFacts: Effect.asVoid(Deferred.succeed(asked, undefined)) },
          HELLO,
        );
        yield* freeze;
        // A caller starts waiting before it asks the runner, so once it has
        // asked, it is waiting for the report.
        const caller = yield* Effect.forkChild(connections.refreshedFacts(id));
        yield* Deferred.await(asked);
        yield* connections.reportedFacts(id, connection, WITH_PI);
        const frozen = yield* readHarnessPaths(id);

        expect(yield* promotion.thaw(PROMOTION_TOKEN)).toBe(true);
        yield* connections.recordHeldFacts;
        const thawed = yield* readHarnessPaths(id);
        // A marker behind whatever the write published.
        yield* connections.placementsChanged(id);
        const traffic = Option.getOrThrow(yield* connections.fleetTraffic.pipe(Stream.runHead));
        // Moves the clock past the caller's deadline, so a caller the write did
        // not wake ends with false instead of waiting forever.
        yield* TestClock.adjust(Duration.minutes(1));
        return { id, frozen, thawed, traffic, woken: yield* Fiber.join(caller) };
      }).pipe(Effect.provide(promotableLayer), Effect.provide(TestClock.layer()), Effect.orDie),
    );

    expect(result.frozen, "nothing is written while frozen").toEqual([]);
    expect(result.thawed).toEqual(["/usr/local/bin/pi"]);
    expect(result.woken).toBe(true);
    expect(result.traffic).toEqual({ _tag: "harnessesChanged", runnerId: result.id });
  });

  it("is dropped by a new hello or when it came from a replaced connection, and never written once sealed", async () => {
    const reconnected = await Effect.runPromise(
      Effect.gen(function* () {
        const connections = yield* RunnerConnections;
        const promotion = yield* PromotionState;
        const first = mintConnection();
        const id = yield* connectRunner(first);
        yield* freeze;
        yield* connections.reportedFacts(id, first, WITH_PI);
        expect(yield* promotion.thaw(PROMOTION_TOKEN)).toBe(true);
        yield* connections.greeted(id, mintConnection(), HELD, HELLO);
        yield* connections.recordHeldFacts;
        return yield* readHarnessPaths(id);
      }).pipe(Effect.provide(promotableLayer), Effect.orDie),
    );
    expect(reconnected, "the new hello's facts stand").toEqual([]);

    const staleIgnored = await Effect.runPromise(
      Effect.gen(function* () {
        const connections = yield* RunnerConnections;
        const promotion = yield* PromotionState;
        const older = mintConnection();
        const id = yield* connectRunner(older);
        const current = mintConnection();
        yield* connections.greeted(id, current, HELD, HELLO);
        yield* freeze;
        yield* connections.reportedFacts(id, current, WITH_PI);
        yield* connections.reportedFacts(id, older, {
          ...WITH_PI,
          harnesses: [{ name: "pi", present: true, path: "/stale/pi" }],
        });
        expect(yield* promotion.thaw(PROMOTION_TOKEN)).toBe(true);
        yield* connections.recordHeldFacts;
        return yield* readHarnessPaths(id);
      }).pipe(Effect.provide(promotableLayer), Effect.orDie),
    );
    expect(staleIgnored).toEqual(["/usr/local/bin/pi"]);

    const sealed = await Effect.runPromise(
      Effect.gen(function* () {
        const connections = yield* RunnerConnections;
        const promotion = yield* PromotionState;
        const connection = mintConnection();
        const id = yield* connectRunner(connection);
        yield* freeze;
        yield* connections.reportedFacts(id, connection, WITH_PI);
        yield* promotion.seal(PROMOTION_TOKEN, "http://b.test:4937");
        yield* connections.recordHeldFacts;
        return yield* readHarnessPaths(id);
      }).pipe(Effect.provide(promotableLayer), Effect.orDie),
    );
    expect(sealed).toEqual([]);
  });

  it("is not lost when the same connection sends a newer one while the held one is being written", async () => {
    const newer = { ...WITH_PI, harnesses: [{ name: "pi", present: true, path: "/opt/pi" }] };
    let whileWriting: Effect.Effect<void> = Effect.void;
    let report: Fiber.Fiber<void> | undefined;
    const written = await Effect.runPromise(
      Effect.gen(function* () {
        const connections = yield* RunnerConnections;
        const promotion = yield* PromotionState;
        const connection = mintConnection();
        const id = yield* connectRunner(connection);
        yield* freeze;
        yield* connections.reportedFacts(id, connection, WITH_PI);
        expect(yield* promotion.thaw(PROMOTION_TOKEN)).toBe(true);

        // The write announces the runner after its commit, and before the held
        // report is taken off the list. The newer report arrives then; it waits
        // for the write to end, as every report does.
        whileWriting = Effect.gen(function* () {
          whileWriting = Effect.void;
          report = yield* Effect.forkDetach(
            Effect.orDie(connections.reportedFacts(id, connection, newer)),
            { startImmediately: true },
          );
        });
        yield* connections.recordHeldFacts;
        // The newer report's own write follows the first one's.
        yield* Fiber.join(report!);
        return yield* readHarnessPaths(id);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            promotableLayer,
            Layer.succeed(AfterCommit)({
              publish: () => Effect.suspend(() => whileWriting),
            }),
          ),
        ),
        Effect.orDie,
      ),
    );

    expect(written).toEqual(["/opt/pi"]);
  });
});
