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
import { Deferred, Duration, Effect, Fiber, Layer, Option, Stream } from "effect";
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

it("refuses inspection immediately on the current unsupported connection", async () => {
  const written: Array<ControllerToRunner> = [];
  const answer = await Effect.runPromise(
    Effect.gen(function* () {
      const connections = yield* RunnerConnections;
      const [runner] = yield* insertFleet([{ connectivity: "offline" }]);
      yield* connections.greeted(
        runner!.id,
        mintConnection(),
        { ...HELD, ask: (frame) => Effect.sync(() => written.push(frame)) },
        {
          binaryVersion: "0.1.0",
          protocolVersion: PROTOCOL_VERSION,
          negotiatedCapabilities: [],
          facts: FACTS,
        },
      );
      return yield* connections.asked(
        runner!.id,
        { _tag: "workspaceInspect", requestId: "inspect-request", workspaceId: "workspace" },
        Duration.infinity,
      );
    }).pipe(Effect.provide(layer)),
  );
  expect(written).toEqual([]);
  expect(Option.isNone(answer)).toBe(true);
});

describe("a repository skills inspection", () => {
  const request = {
    _tag: "repositorySkillsInspect",
    requestId: "skills-request",
    workspaceId: "workspace",
  } as const;

  it("resolves with the runner's answer when the runner lists the capability", async () => {
    const written: Array<ControllerToRunner> = [];
    const answer = await Effect.runPromise(
      Effect.gen(function* () {
        const connections = yield* RunnerConnections;
        const [runner] = yield* insertFleet([{ connectivity: "offline" }]);
        const connection = mintConnection();
        yield* connections.greeted(
          runner!.id,
          connection,
          { ...HELD, ask: (frame) => Effect.sync(() => written.push(frame)) },
          { ...HELLO, negotiatedCapabilities: [REPOSITORY_SKILLS_CAPABILITY] },
        );
        const asking = yield* Effect.forkChild(
          connections.asked(runner!.id, request, Duration.infinity),
        );
        yield* Effect.yieldNow;
        yield* connections.reportedAnswer(runner!.id, connection, {
          _tag: "repositorySkillsInspection",
          requestId: request.requestId,
          workspaceId: request.workspaceId,
          outcome: { status: "listed", skills: [], skipped: [], truncated: false },
        });
        return yield* Fiber.join(asking);
      }).pipe(Effect.provide(layer)),
    );
    expect(written).toEqual([request]);
    expect(answer).toEqual(
      Option.some({
        _tag: "repositorySkillsInspection",
        requestId: request.requestId,
        workspaceId: request.workspaceId,
        outcome: { status: "listed", skills: [], skipped: [], truncated: false },
      }),
    );
  });

  it("is not sent to a runner that lacks the capability", async () => {
    const written: Array<ControllerToRunner> = [];
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const connections = yield* RunnerConnections;
        const [runner] = yield* insertFleet([{ connectivity: "offline" }]);
        yield* connections.greeted(
          runner!.id,
          mintConnection(),
          { ...HELD, ask: (frame) => Effect.sync(() => written.push(frame)) },
          { ...HELLO, negotiatedCapabilities: [WORKSPACE_LIFECYCLE_CAPABILITY] },
        );
        return yield* connections.sendRequest(runner!.id, request, Duration.infinity);
      }).pipe(Effect.provide(layer)),
    );
    expect(written).toEqual([]);
    expect(outcome).toEqual({ _tag: "notSent" });
  });
});

it("reports a text generation request as not sent when the runner is not connected or lacks the capability", async () => {
  const written: Array<ControllerToRunner> = [];
  const request: TextGenerationRequest = {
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
  const outcomes = await Effect.runPromise(
    Effect.gen(function* () {
      const connections = yield* RunnerConnections;
      const [runner] = yield* insertFleet([{ connectivity: "offline" }]);
      const notConnected = yield* connections.sendRequest(runner!.id, request, Duration.infinity);
      yield* connections.greeted(
        runner!.id,
        mintConnection(),
        { ...HELD, ask: (frame) => Effect.sync(() => written.push(frame)) },
        {
          binaryVersion: "0.1.0",
          protocolVersion: PROTOCOL_VERSION,
          negotiatedCapabilities: [],
          facts: FACTS,
        },
      );
      const withoutCapability = yield* connections.sendRequest(
        runner!.id,
        request,
        Duration.infinity,
      );
      return { notConnected, withoutCapability };
    }).pipe(Effect.provide(layer)),
  );
  expect(outcomes).toEqual({
    notConnected: { _tag: "notSent" },
    withoutCapability: { _tag: "notSent" },
  });
  expect(written).toEqual([]);
});

it("sends a batched file diffs request only to a runner that negotiated the capability", async () => {
  const written: Array<ControllerToRunner> = [];
  const request: WorkspaceFileDiffsRequest = {
    _tag: "workspaceFileDiffsRequest",
    requestId: "file-diffs-request",
    workspaceId: "workspace",
    checkoutId: "checkout",
    scope: null,
    paths: ["src/app.ts"],
  };
  const outcomes = await Effect.runPromise(
    Effect.gen(function* () {
      const connections = yield* RunnerConnections;
      const [runner] = yield* insertFleet([{ connectivity: "offline" }]);
      const ask = {
        ...HELD,
        ask: (frame: ControllerToRunner) => Effect.sync(() => written.push(frame)),
      };
      const notConnected = yield* connections.holdsCapability(runner!.id, FILE_DIFFS_CAPABILITY);
      yield* connections.greeted(runner!.id, mintConnection(), ask, {
        ...HELLO,
        negotiatedCapabilities: [],
      });
      const without = {
        holds: yield* connections.holdsCapability(runner!.id, FILE_DIFFS_CAPABILITY),
        sent: yield* connections.sendRequest(runner!.id, request, Duration.infinity),
        written: written.length,
      };
      yield* connections.greeted(runner!.id, mintConnection(), ask, {
        ...HELLO,
        negotiatedCapabilities: [FILE_DIFFS_CAPABILITY],
      });
      const holds = yield* connections.holdsCapability(runner!.id, FILE_DIFFS_CAPABILITY);
      const sent = yield* connections.sendRequest(runner!.id, request, Duration.millis(20));
      return { notConnected, without, holds, sent, written: written.length };
    }).pipe(Effect.provide(layer)),
  );
  expect(outcomes).toEqual({
    notConnected: false,
    without: { holds: false, sent: { _tag: "notSent" }, written: 0 },
    holds: true,
    sent: { _tag: "sent", answer: Option.none() },
    written: 1,
  });
});

it("refuses attachment frames when a capable runner reconnects with an older binary", async () => {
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
        { ...HELD, ask: (frame) => Effect.sync(() => written.push(frame)) },
        { ...hello, negotiatedCapabilities: [] },
      );
      const sent = yield* connections.tell(runner!.id, {
        _tag: "workspaceProvision",
        workspaceId: "workspace-attachment",
        kind: "primary",
        attachment: { path: "/checkout", remoteName: "origin" },
        checkouts: [],
      });
      const report = yield* connections.fleetTraffic.pipe(Stream.runHead);
      return { sent, report: Option.getOrThrow(report) };
    }).pipe(Effect.provide(layer)),
  );
  expect(result.sent).toBe(false);
  expect(written).toEqual([]);
  expect(result.report).toMatchObject({
    _tag: "workspaceReported",
    report: {
      workspaceId: "workspace-attachment",
      status: "failed",
    },
  });
  if (result.report._tag !== "workspaceReported") throw new Error("Expected workspace failure");
  expect(result.report.report.message).toMatch(/upgrade/i);
});

it.each([
  { _tag: "workspaceDispose", workspaceId: "workspace", requestId: "ordinary-disposal" },
  {
    _tag: "workspaceDispose",
    workspaceId: "workspace",
    requestId: "forced-disposal",
    discardChanges: true,
  },
  { _tag: "workspaceDetach", workspaceId: "workspace", requestId: "detach-registration" },
] as const)(
  "refuses $requestId on a replacement runner that lacks safe lifecycle support",
  async (frame) => {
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
    expect(result.sent).toBe(false);
    expect(written).toEqual([]);
    expect(result.report).toMatchObject({
      _tag: "workspaceReported",
      report: { workspaceId: frame.workspaceId, requestId: frame.requestId, status: "failed" },
    });
    if (result.report._tag !== "workspaceReported") throw new Error("Expected workspace failure");
    expect(result.report.report.message).toMatch(/upgrade/i);
  },
);

describe("a draining runner whose socket drops", () => {
  it("becomes unreachable without coming off the drain", async () => {
    const row = await Effect.runPromise(
      Effect.gen(function* () {
        const connections = yield* RunnerConnections;
        const runners = yield* runnerRepository;
        const [runner] = yield* insertFleet([{ connectivity: "offline", lifecycle: "draining" }]);

        const connection = mintConnection();
        yield* connections.greeted(runner!.id, connection, HELD, {
          binaryVersion: "0.1.0",
          protocolVersion: PROTOCOL_VERSION,
          negotiatedCapabilities: [],
          facts: FACTS,
        });
        // The runner vanished: it sent no goodbye, the connection just closed.
        yield* connections.ended(runner!.id, connection, "unreachable");

        return yield* runners.read(runner!.id);
      }).pipe(Effect.provide(layer), Effect.orDie),
    );

    const one = Option.getOrThrow(row);
    expect(one.connectivity).toBe("unreachable");
    expect(one.lifecycle).toBe("draining");
  });
});

describe("a report from a connection the runner has replaced", () => {
  it("is dropped, so the older connection cannot overwrite what the newer one reported", async () => {
    const { row, history } = await Effect.runPromise(
      Effect.gen(function* () {
        const connections = yield* RunnerConnections;
        const runners = yield* runnerRepository;
        const [runner] = yield* insertFleet([{ connectivity: "offline" }]);

        const older = mintConnection();
        const newer = mintConnection();
        yield* connections.greeted(runner!.id, older, HELD, {
          binaryVersion: "0.1.0",
          protocolVersion: PROTOCOL_VERSION,
          negotiatedCapabilities: [],
          facts: FACTS,
        });
        // The runner connected again, and the row now follows the newer connection.
        yield* connections.greeted(runner!.id, newer, HELD, {
          binaryVersion: "0.1.0",
          protocolVersion: PROTOCOL_VERSION,
          negotiatedCapabilities: [],
          facts: { ...FACTS, docker: true },
        });

        // A frame the older connection had already sent, arriving late.
        yield* connections.reportedFacts(runner!.id, older, { ...FACTS, docker: false });
        yield* connections.reportedMetrics(runner!.id, older, METRICS);

        const sql = yield* SqlClient.SqlClient;
        const history = yield* sql<{ minute: number }>`SELECT minute FROM runner_metrics`;
        return { row: yield* runners.read(runner!.id), history };
      }).pipe(Effect.provide(layer)),
    );

    expect(Option.isSome(row)).toBe(true);
    const one = Option.getOrThrow(row);
    expect(one.facts?.docker, "the newer connection's hello still stands").toBe(true);
    expect(one.metrics, "stale metrics are not a reading of this machine").toBeNull();
    expect(history, "stale metrics add nothing to the history").toEqual([]);
  });
});

describe("a facts report", () => {
  /** Greets a runner with `FACTS`, sends each report, then returns the first fleet traffic after them. */
  const readTrafficAfterReports = (reports: ReadonlyArray<RunnerFacts>) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const connections = yield* RunnerConnections;
        const [runner] = yield* insertFleet([{ connectivity: "offline" }]);
        const connection = mintConnection();
        yield* connections.greeted(runner!.id, connection, HELD, HELLO);
        for (const facts of reports)
          yield* connections.reportedFacts(runner!.id, connection, facts);
        // A marker after the reports: when it is the first item, no report published anything.
        yield* connections.placementsChanged(runner!.id);
        const traffic = yield* connections.fleetTraffic.pipe(Stream.runHead);
        return { runnerId: runner!.id, traffic: Option.getOrThrow(traffic) };
      }).pipe(Effect.provide(layer), Effect.orDie),
    );

  it.each([
    {
      change: "a harness binary appears",
      facts: { ...FACTS, harnesses: [{ name: "pi", present: true, path: "/bin/pi" }] },
    },
    {
      change: "the runner build gains an adapter",
      facts: { ...FACTS, adapters: [...FACTS.adapters, "pi/pi"] },
    },
  ])("publishes harnessesChanged when $change", async ({ facts }) => {
    const { runnerId, traffic } = await readTrafficAfterReports([facts]);
    expect(traffic).toEqual({ _tag: "harnessesChanged", runnerId });
  });

  it("publishes harnessesChanged when a harness binary moves or disappears", async () => {
    const withPi = {
      ...FACTS,
      harnesses: [{ name: "pi", present: true, path: "/bin/pi" }],
    };
    const moved = await readTrafficAfterReports([
      withPi,
      { ...withPi, harnesses: [{ name: "pi", present: true, path: "/opt/pi" }] },
    ]);
    expect(moved.traffic).toEqual({ _tag: "harnessesChanged", runnerId: moved.runnerId });
    const gone = await readTrafficAfterReports([withPi, FACTS]);
    expect(gone.traffic).toEqual({ _tag: "harnessesChanged", runnerId: gone.runnerId });
  });

  it("publishes nothing when only something else changed, or the report repeats the hello", async () => {
    const { runnerId, traffic } = await readTrafficAfterReports([
      FACTS,
      { ...FACTS, docker: true, totalMemoryBytes: 1 },
    ]);
    expect(traffic).toEqual({ _tag: "placementsChanged", runnerId });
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

  it("is stored as the runner's problems, and announces the runner only when the list changed", async () => {
    const result = await run(HELLO_WITH_FOLDER_PROBLEMS, (runnerId, connection, announced) =>
      Effect.gen(function* () {
        const connections = yield* RunnerConnections;
        yield* connections.reportedFolderProblems(runnerId, connection, [STUCK]);
        const afterFirst = announced().length;
        // The runner sends the same list again, as it does after every change it coalesces.
        yield* connections.reportedFolderProblems(runnerId, connection, [STUCK]);
        const afterRepeat = announced().length;
        yield* connections.reportedFolderProblems(runnerId, connection, []);
        return {
          problems: yield* Effect.map(readProblems(runnerId), (found) => found),
          afterFirst,
          afterRepeat,
          afterClear: announced().length,
          announcedRunner: announced()[0],
          runnerId,
        };
      }),
    );

    expect(result.afterFirst).toBe(1);
    expect(result.announcedRunner).toEqual({
      _tag: "record",
      topic: "runner",
      id: result.runnerId,
      kind: "updated",
    });
    expect(result.afterRepeat, "a repeated list announces nothing").toBe(1);
    expect(result.afterClear, "a changed list announces again").toBe(2);
    expect(result.problems).toEqual([]);
  });

  it("shows the folders as problems of kind folderNotRemoved", async () => {
    const problems = await run(HELLO_WITH_FOLDER_PROBLEMS, (runnerId, connection) =>
      Effect.gen(function* () {
        const connections = yield* RunnerConnections;
        yield* connections.reportedFolderProblems(runnerId, connection, [STUCK]);
        return yield* readProblems(runnerId);
      }),
    );

    expect(problems).toEqual([STUCK_AS_PROBLEM]);
  });

  it("is dropped when it comes from a connection the runner has replaced", async () => {
    const problems = await run(HELLO_WITH_FOLDER_PROBLEMS, (runnerId, older, announced) =>
      Effect.gen(function* () {
        const connections = yield* RunnerConnections;
        yield* connections.greeted(runnerId, mintConnection(), HELD, HELLO_WITH_FOLDER_PROBLEMS);
        const before = announced().length;
        yield* connections.reportedFolderProblems(runnerId, older, [STUCK]);
        return {
          problems: yield* readProblems(runnerId),
          announcedAfter: announced().length - before,
        };
      }),
    );

    expect(problems.problems).toEqual([]);
    expect(problems.announcedAfter).toBe(0);
  });

  it("keeps the folders over a hello from a runner that reports them, and clears them over one from a runner that does not", async () => {
    const kept = await run(HELLO_WITH_FOLDER_PROBLEMS, (runnerId, connection) =>
      Effect.gen(function* () {
        const connections = yield* RunnerConnections;
        yield* connections.reportedFolderProblems(runnerId, connection, [STUCK]);
        yield* connections.greeted(runnerId, mintConnection(), HELD, HELLO_WITH_FOLDER_PROBLEMS);
        return yield* readProblems(runnerId);
      }),
    );
    // An older runner builds no list, so a list from an earlier build would never clear.
    const cleared = await run(HELLO_WITH_FOLDER_PROBLEMS, (runnerId, connection) =>
      Effect.gen(function* () {
        const connections = yield* RunnerConnections;
        yield* connections.reportedFolderProblems(runnerId, connection, [STUCK]);
        yield* connections.greeted(runnerId, mintConnection(), HELD, HELLO);
        return yield* readProblems(runnerId);
      }),
    );

    expect(kept).toEqual([STUCK_AS_PROBLEM]);
    expect(cleared).toEqual([]);
  });

  it("offers a command only for a folder the runner marked fixable, and only a safe leftover it builds itself", async () => {
    const SESSION = "0199e0e7-2222-7000-8000-000000000000";
    const problems = await run(HELLO_WITH_FOLDER_PROBLEMS, (runnerId, connection) =>
      Effect.gen(function* () {
        const connections = yield* RunnerConnections;
        yield* connections.reportedFolderProblems(runnerId, connection, [
          { ...STUCK, path: `/data/scratch/${SESSION}`, fixable: false },
          // A runner that is not to be trusted asks for a folder that is not a leftover.
          { ...STUCK, path: "/home", fixable: true },
          { ...STUCK, path: "/data/projects/webshop", fixable: true },
          { ...STUCK, path: `/data/a\nrm -rf ~/scratch/${SESSION}`, fixable: true },
          { ...STUCK, path: `/data/it's/scratch/${SESSION}`, fixable: true },
        ]);
        return (yield* readProblems(runnerId)).map((problem) =>
          problem.kind === "folderNotRemoved" ? problem.fix : undefined,
        );
      }),
    );

    expect(problems).toEqual([
      null,
      null,
      null,
      null,
      `sudo rm -rf -- '/data/it'\\''s/scratch/${SESSION}'`,
    ]);
  });

  it("from a replaced connection cannot overwrite the list a hello cleared, even when it is written between the hello's commit and the new connection", async () => {
    // While the second hello's changes are published, which happens after its
    // commit and before the new connection is registered, the replaced
    // connection's report is started. It is given 50 ms to finish: it does
    // when nothing orders it with the hello.
    let betweenCommitAndRegistration: Effect.Effect<void> = Effect.void;
    let report: Fiber.Fiber<void, unknown> | undefined;
    const problems = await Effect.runPromise(
      Effect.gen(function* () {
        const connections = yield* RunnerConnections;
        const [runner] = yield* insertFleet([{ connectivity: "offline" }]);
        const older = mintConnection();
        yield* connections.greeted(runner!.id, older, HELD, HELLO_WITH_FOLDER_PROBLEMS);

        betweenCommitAndRegistration = Effect.gen(function* () {
          betweenCommitAndRegistration = Effect.void;
          report = yield* Effect.forkDetach(
            connections.reportedFolderProblems(runner!.id, older, [STUCK]),
          );
          yield* Effect.orDie(
            Effect.asVoid(Effect.race(Fiber.join(report), Effect.sleep(Duration.millis(50)))),
          );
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

    expect(problems).toEqual([]);
  });

  it("reads a stored document this build cannot read as no problem", async () => {
    const problems = await run(HELLO_WITH_FOLDER_PROBLEMS, (runnerId) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* inTransaction(
          sql`UPDATE runners SET exit_problem = '{"since": 1}', folder_problems = 'not json'
              WHERE id = ${uuidFromString(runnerId)}`,
        );
        return yield* readProblems(runnerId);
      }),
    );

    expect(problems).toEqual([]);
  });

  it("lists the exit problem first, and a hello clears only that one", async () => {
    const { before, after } = await run(HELLO_WITH_FOLDER_PROBLEMS, (runnerId, connection) =>
      Effect.gen(function* () {
        const connections = yield* RunnerConnections;
        const runners = yield* runnerRepository;
        yield* connections.reportedFolderProblems(runnerId, connection, [STUCK]);
        yield* inTransaction(
          runners.recordExitProblem(runnerId, "It exited with code 1.", "2026-12-01T12:10:00.000Z"),
        );
        const before = yield* readProblems(runnerId);
        yield* connections.greeted(runnerId, mintConnection(), HELD, HELLO_WITH_FOLDER_PROBLEMS);
        return { before, after: yield* readProblems(runnerId) };
      }),
    );

    expect(before).toEqual([
      { kind: "exited", since: "2026-12-01T12:10:00.000Z", error: "It exited with code 1." },
      STUCK_AS_PROBLEM,
    ]);
    expect(after).toEqual([STUCK_AS_PROBLEM]);
  });
});

describe("a connection the runner has replaced", () => {
  it("ends without moving the runner off the online the newer connection wrote", async () => {
    const { now, changes } = await Effect.runPromise(
      Effect.gen(function* () {
        const connections = yield* RunnerConnections;
        const [runner] = yield* insertFleet([{ connectivity: "offline" }]);

        const older = mintConnection();
        yield* connections.greeted(runner!.id, older, HELD, HELLO);
        // The runner connected again, and the row now follows the newer connection.
        yield* connections.greeted(runner!.id, mintConnection(), HELD, HELLO);
        yield* connections.ended(runner!.id, older, "unreachable");

        return yield* readConnectivity(runner!.id);
      }).pipe(Effect.provide(layer), Effect.orDie),
    );

    expect(now).toBe("online");
    expect(changes).toEqual(["online"]);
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
  it("returns notSent for a runner with no connection", async () => {
    const sent = await Effect.runPromise(
      Effect.gen(function* () {
        const connections = yield* RunnerConnections;
        return yield* connections.sendFrameCarryingInput(
          crypto.randomUUID(),
          INPUT_FRAME,
          Duration.infinity,
        );
      }).pipe(Effect.provide(layer)),
    );

    expect(sent).toEqual({ _tag: "notSent" });
  });

  it("writes the frame, then returns the runner's answer to it", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const connections = yield* RunnerConnections;
        const [runner] = yield* insertFleet([{ connectivity: "offline" }]);
        const written: Array<ControllerToRunner> = [];
        const connection = mintConnection();
        yield* connections.greeted(
          runner!.id,
          connection,
          { ...HELD, ask: (frame) => Effect.sync(() => written.push(frame)) },
          {
            binaryVersion: "0.1.0",
            protocolVersion: PROTOCOL_VERSION,
            negotiatedCapabilities: [],
            facts: FACTS,
          },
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

    expect(result.written).toEqual([INPUT_FRAME]);
    expect(result.sent).toEqual({ _tag: "sent", answer: Option.some(result.answer) });
  });

  it("returns sent with no answer when the connection ends after the write", async () => {
    const { sent, written } = await Effect.runPromise(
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
            // The connection closes right after the write, before any answer.
            ask: (frame) =>
              Effect.andThen(
                Effect.sync(() => written.push(frame)),
                Effect.asVoid(
                  Effect.forkDetach(connections.ended(runner!.id, connection, "unreachable")),
                ),
              ),
          },
          {
            binaryVersion: "0.1.0",
            protocolVersion: PROTOCOL_VERSION,
            negotiatedCapabilities: [],
            facts: FACTS,
          },
        );
        const sent = yield* connections.sendFrameCarryingInput(
          runner!.id,
          INPUT_FRAME,
          Duration.infinity,
        );
        return { sent, written };
      }).pipe(Effect.provide(layer)),
    );

    // The runner may have the input, so the caller must not treat it as never sent.
    expect(written).toEqual([INPUT_FRAME]);
    expect(sent).toEqual({ _tag: "sent", answer: Option.none() });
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
  it.each(["unreachable", "offline"] as const)(
    "moves its runner to %s only once the freeze ends",
    async (departure: Departure) => {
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

      expect(frozen, "the copy the new machine took has the runner online").toEqual({
        now: "online",
        changes: ["online"],
      });
      // The held departure keeps its kind: a runner that said goodbye was not
      // lost, so it never reads as unreachable.
      expect(thawed).toEqual({ now: departure, changes: ["online", departure] });
    },
  );

  it.each([
    { written: "the hello is written first", helloFirst: true, changes: ["online"] },
    {
      written: "the held departure is written first",
      helloFirst: false,
      changes: ["online", "unreachable", "online"],
    },
  ])(
    "keeps a runner online that connects again once the freeze ends, when $written",
    async ({ helloFirst, changes }) => {
      const connectivity = await Effect.runPromise(
        Effect.gen(function* () {
          const connections = yield* RunnerConnections;
          const promotion = yield* PromotionState;
          const first = mintConnection();
          const id = yield* connectRunner(first);
          yield* freeze;
          yield* connections.ended(id, first, "unreachable");

          // The socket admits the new connection's hello once the controller
          // serves again, and the controller daemon writes the held
          // departures then too. Either can go first.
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

      expect(connectivity).toEqual({ now: "online", changes });
    },
  );

  it.each([
    { ends: "while frozen, before the seal", endsBeforeSeal: true },
    { ends: "after the seal", endsBeforeSeal: false },
  ])("never moves its runner off online when it ends $ends", async ({ endsBeforeSeal }) => {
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
        // The controller daemon never writes held departures on a sealed
        // controller, because it never serves again. Running the write here
        // shows that it skips them even so.
        yield* connections.recordHeldDepartures;
        return yield* readConnectivity(id);
      }).pipe(Effect.provide(promotableLayer), Effect.orDie),
    );

    expect(connectivity).toEqual({ now: "online", changes: ["online"] });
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

  it("is written once the freeze ends, because the runner reports only a change", async () => {
    const { frozen, thawed } = await Effect.runPromise(
      Effect.gen(function* () {
        const connections = yield* RunnerConnections;
        const connection = mintConnection();
        const id = yield* connectRunner(connection);
        yield* freeze;

        yield* connections.reportedFolderProblems(id, connection, REPORTED);
        const frozen = yield* readFolders(id);
        yield* thawAndRecordHeldDepartures;
        yield* connections.recordHeldFolderProblems;
        return { frozen, thawed: yield* readFolders(id) };
      }).pipe(Effect.provide(promotableLayer), Effect.orDie),
    );

    expect(frozen, "the copy the new machine took has no folder problem").toEqual([]);
    expect(thawed).toEqual(["/data/scratch/a"]);
  });

  it("is dropped when the runner connects again before the freeze ends", async () => {
    const thawed = await Effect.runPromise(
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

    expect(thawed).toEqual([]);
  });

  it("from a replaced connection does not take the place of the one the current connection holds", async () => {
    const written = await Effect.runPromise(
      Effect.gen(function* () {
        const connections = yield* RunnerConnections;
        const promotion = yield* PromotionState;
        const older = mintConnection();
        const id = yield* connectRunner(older);
        const current = mintConnection();
        yield* connections.greeted(id, current, HELD, HELLO);
        yield* freeze;

        yield* connections.reportedFolderProblems(id, current, REPORTED);
        // A frame the replaced connection had already sent arrives late.
        yield* connections.reportedFolderProblems(id, older, [
          { ...REPORTED[0]!, path: "/data/scratch/stale" },
        ]);
        expect(yield* promotion.thaw(PROMOTION_TOKEN)).toBe(true);
        yield* connections.recordHeldFolderProblems;
        return yield* readFolders(id);
      }).pipe(Effect.provide(promotableLayer), Effect.orDie),
    );

    expect(written).toEqual(["/data/scratch/a"]);
  });

  it("is not lost when the same connection sends a newer one while the held one is being written", async () => {
    const newer = [{ ...REPORTED[0]!, path: "/data/scratch/newer" }];
    let whileWriting: Effect.Effect<void> = Effect.void;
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
          yield* Effect.forkDetach(
            Effect.orDie(connections.reportedFolderProblems(id, connection, newer)),
            { startImmediately: true },
          );
        });
        expect(yield* promotion.thaw(PROMOTION_TOKEN)).toBe(true);
        yield* connections.recordHeldFolderProblems;
        // The newer report's own write follows the first one's.
        yield* Effect.sleep(Duration.millis(100));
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

  it("is never written once the controller is sealed", async () => {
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
});
