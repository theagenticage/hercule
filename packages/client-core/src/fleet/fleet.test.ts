import { describe, expect, it } from "vitest";
import type {
  Runner,
  RunnerFacts,
  RunnerMetricsPoint,
  Session,
  SessionKind,
  SessionStatus,
} from "@hercule/contract";
import {
  countRunnerSessions,
  describeFleetPage,
  type FleetLead,
  type MachineSummary,
  type SessionCountsByRunner,
} from "./fleet";
import { forecastDiskLimit } from "./disk-forecast";
import { buildFleetMachine, decideMachineNeed } from "./machine";
import { EMPTY_RUNNER_METRICS_HISTORY, type RunnerMetricsHistory } from "./metrics-history";

const GIB = 1024 ** 3;
const TIMEZONE = "UTC";
const TODAY = new Date("2026-11-02T14:00:00.000Z");
const SEEN_TODAY = "2026-11-02T09:12:00.000Z";

/** Returns an online, active runner with a cap of 16, 20 GiB of free disk and a 10 GiB limit. */
const buildRunner = (overrides: Partial<Runner> = {}): Runner => ({
  id: "01a06d02-beff-7037-9f5b-042822015952",
  name: "atlas",
  connectivity: "online",
  lifecycle: "active",
  reserved: false,
  version: "0.9.3",
  labels: [],
  facts: null,
  metrics: { diskFreeBytes: 20 * GIB, availableMemoryBytes: 8 * GIB },
  diskUsage: null,
  problems: [],
  maxConcurrentSessions: 16,
  diskWatermarkBytes: 10 * GIB,
  lastSeenAt: SEEN_TODAY,
  ...overrides,
});

const buildFacts = (overrides: Partial<RunnerFacts> = {}): RunnerFacts => ({
  os: "darwin",
  arch: "arm64",
  totalMemoryBytes: 16 * GIB,
  docker: false,
  toolchains: [],
  harnesses: [],
  adapters: [],
  identityPort: 7000,
  ...overrides,
});

const DISK_TOTAL = 1000e9;

/** Returns the overrides of a runner whose 1,000 GB disk has `diskFreeBytes` left and whose total it reports. */
const withDisk = (diskFreeBytes: number): Partial<Runner> => ({
  facts: buildFacts({ diskTotalBytes: DISK_TOTAL }),
  metrics: { diskFreeBytes, availableMemoryBytes: 8 * GIB },
});

let nextSession = 0;

/** Returns a session on a runner; only its runner, status and kind matter here. */
const buildSession = (runnerId: string, status: SessionStatus, kind: SessionKind = "thread") => {
  nextSession += 1;
  return {
    id: `01a06d02-2000-7000-8000-${String(nextSession).padStart(12, "0")}`,
    title: "Fix the login bug",
    kind,
    role: null,
    status,
    resumable: false,
    resumeHeld: false,
    toolCalls: 0,
    permissionProfileId: "01a06d02-3000-7000-8000-000000000001",
    agentId: null,
    conversationId: null,
    runId: null,
    stepId: null,
    providerAccountId: "01a06d02-1000-7000-8000-000000000001",
    harnessId: "claude-code/claude-code",
    runnerId,
    workspaceId: null,
    projectId: null,
    requestedAccessMode: "approval-required",
    accessMode: "approval-required",
    nativeSessionId: null,
    modelSelection: { model: "claude-sonnet-5", options: {} },
    parentSessionId: null,
    openRequests: [],
    openPermissionRequests: [],
    createdAt: "2026-11-02T09:00:00.000Z",
    startedAt: null,
    exitedAt: null,
    lastActivityAt: "2026-11-02T09:00:00.000Z",
    unenforced: [],
    subagentCounts: { total: 0, running: 0 },
    mcpServers: [],
  } satisfies Session;
};

type Counts = SessionCountsByRunner[string];

/** Returns the counts of a runner's sessions; what a test does not name is 0. */
const buildCounts = (counts: Partial<Counts> = {}): Counts => ({
  running: 0,
  waiting: 0,
  waitingThreads: 0,
  openThreads: 0,
  ...counts,
});

let nextRunner = 0;

/** A runner with the counts of its sessions, as a test names a machine of the Fleet. */
interface TestMachine {
  readonly runner: Runner;
  readonly counts: Counts;
}

/** Returns a machine; each gets an id that sorts after the one before it. */
const buildMachine = (
  runnerOverrides: Partial<Runner> = {},
  counts: Partial<Counts> = {},
): TestMachine => {
  nextRunner += 1;
  const id = `01a06d02-${String(nextRunner).padStart(4, "0")}-7000-8000-000000000001`;
  return { runner: buildRunner({ id, ...runnerOverrides }), counts: buildCounts(counts) };
};

/** Returns a machine whose slots are all taken and with threads waiting. */
const buildFullMachine = (waiting: number, runnerOverrides: Partial<Runner> = {}): TestMachine =>
  buildMachine(
    { maxConcurrentSessions: 12, ...runnerOverrides },
    { running: 12, waiting, waitingThreads: waiting },
  );

const HOUR_MS = 60 * 60 * 1000;
const READ_AT = TODAY.getTime();
const FALL_PER_DAY = 20e9;

/**
 * Returns the hour points of a machine whose free disk falls 20 GB a day and,
 * on that line, reaches the machine's disk limit `daysToLimit` days after
 * `READ_AT`, which is when the points were read. They span the last 3 days.
 */
const buildHistory = ({ runner }: TestMachine, daysToLimit: number): RunnerMetricsHistory => {
  const freeAtReadAt = runner.diskWatermarkBytes + daysToLimit * FALL_PER_DAY;
  const points = Array.from({ length: 73 }, (_, hour): RunnerMetricsPoint => ({
    runnerId: runner.id,
    at: new Date(READ_AT - (72 - hour) * HOUR_MS).toISOString(),
    minutes: 60,
    diskFreeBytes: freeAtReadAt + ((72 - hour) / 24) * FALL_PER_DAY,
    availableMemoryBytes: 8 * GIB,
    availableMemoryLowestBytes: 8 * GIB,
    cpuAveragePercent: null,
    cpuPeakPercent: null,
    sessionsRunning: 0,
    sessionsQueued: 0,
  }));
  return { points, readAt: READ_AT };
};

/** Returns a machine with a 1,000 GB disk that is 75% full, as a forecast needs the disk's total size. */
const buildForecastMachine = (): TestMachine => buildMachine(withDisk(250e9));

const describePage = (
  machines: readonly TestMachine[],
  localRunnerId: string | null = null,
  timezone = TIMEZONE,
  metricsHistory: RunnerMetricsHistory = EMPTY_RUNNER_METRICS_HISTORY,
) =>
  describeFleetPage(
    machines.map(({ runner }) => runner),
    Object.fromEntries(machines.map(({ runner, counts }) => [runner.id, counts])),
    metricsHistory,
    localRunnerId,
    timezone,
    TODAY,
  );

/** Returns what the Fleet page draws for one machine. */
const summarize = (
  runnerOverrides: Partial<Runner> = {},
  counts: Partial<Counts> = {},
): MachineSummary => describePage([buildMachine(runnerOverrides, counts)]).machines[0]!;

const findNeed = (
  { runner, counts }: TestMachine,
  timezone = TIMEZONE,
  metricsHistory: RunnerMetricsHistory = EMPTY_RUNNER_METRICS_HISTORY,
) =>
  decideMachineNeed(
    buildFleetMachine(runner, { [runner.id]: counts }),
    forecastDiskLimit(metricsHistory.points, runner, metricsHistory.readAt),
    timezone,
    TODAY,
  );

const readText = (parts: FleetLead["headline"]): string => parts.map((part) => part.text).join("");

describe("countRunnerSessions", () => {
  it("counts running, waiting, waiting Threads, and open Threads per runner while ignoring exited sessions", () => {
    const sessions = [
      buildSession("atlas", "starting"),
      buildSession("atlas", "idle", "agent"),
      buildSession("atlas", "busy", "run"),
      buildSession("atlas", "queued", "thread"),
      buildSession("atlas", "queued", "assistant"),
      buildSession("moss", "busy"),
    ];

    expect(countRunnerSessions(sessions)).toEqual({
      atlas: { running: 3, waiting: 2, waitingThreads: 1, openThreads: 2 },
      moss: { running: 1, waiting: 0, waitingThreads: 0, openThreads: 1 },
    });

    const openThreadSessions = [
      buildSession("atlas", "busy", "thread"),
      buildSession("atlas", "queued", "thread"),
      buildSession("atlas", "exited", "thread"),
      buildSession("atlas", "busy", "agent"),
    ];
    expect(countRunnerSessions(openThreadSessions)["atlas"]?.openThreads).toBe(2);

    expect(countRunnerSessions([buildSession("atlas", "exited")])).toEqual({
      atlas: { running: 0, waiting: 0, waitingThreads: 0, openThreads: 0 },
    });
    expect(countRunnerSessions([])).toEqual({});
  });
});

describe("describeFleetPage machines", () => {
  it("drops retired runners, orders by join id, attaches counts, ignores unknown runners, and sets identity", () => {
    const first = buildRunner({ id: "01a06d02-0001-7000-8000-000000000001", name: "first" });
    const second = buildRunner({ id: "01a06d02-0002-7000-8000-000000000001", name: "second" });
    const retired = buildRunner({
      id: "01a06d02-0003-7000-8000-000000000001",
      lifecycle: "retired",
    });

    const ordered = describeFleetPage(
      [second, retired, first],
      {},
      EMPTY_RUNNER_METRICS_HISTORY,
      null,
      TIMEZONE,
      TODAY,
    );
    expect(ordered.machines.map((machine) => machine.name)).toEqual(["first", "second"]);

    const counts = countRunnerSessions([
      buildSession(first.id, "busy"),
      buildSession(first.id, "queued"),
    ]);
    const withCounts = describeFleetPage(
      [first, second],
      counts,
      EMPTY_RUNNER_METRICS_HISTORY,
      null,
      TIMEZONE,
      TODAY,
    );
    expect(
      withCounts.machines.map((machine) => [machine.drawing.running, machine.drawing.waiting]),
    ).toEqual([
      [1, 1],
      [0, 0],
    ]);

    const atlas = buildRunner();
    const unknownCounts = countRunnerSessions([
      buildSession("01a06d02-9999-7000-8000-000000000001", "busy"),
    ]);
    expect(
      describeFleetPage([atlas], unknownCounts, EMPTY_RUNNER_METRICS_HISTORY, null, TIMEZONE, TODAY)
        .machines,
    ).toEqual(
      describeFleetPage([atlas], {}, EMPTY_RUNNER_METRICS_HISTORY, null, TIMEZONE, TODAY).machines,
    );

    const server = buildMachine({ name: "atlas", facts: buildFacts({ os: "linux" }) });
    expect(describePage([server]).machines[0]).toMatchObject({
      runnerId: server.runner.id,
      name: "atlas",
      kind: "server",
    });
  });

  it("forecasts each machine from the points of its own runner", () => {
    const soon = buildMachine({ ...withDisk(250e9), id: "01a06d02-0001-7000-8000-000000000001" });
    const later = buildMachine({ ...withDisk(250e9), id: "01a06d02-0002-7000-8000-000000000001" });
    const history: RunnerMetricsHistory = {
      points: [...buildHistory(soon, 12).points, ...buildHistory(later, 40).points],
      readAt: READ_AT,
    };

    const { machines } = describePage([later, soon], null, TIMEZONE, history);

    expect(machines.map((machine) => machine.need?.line)).toEqual([
      "Disk reaches its limit in about 12 days",
      undefined,
    ]);
  });
});

describe("decideMachineNeed", () => {
  it("reports healthy as none, and formats offline and unreachable times in the user's timezone", () => {
    expect(findNeed(buildMachine())).toBeUndefined();
    expect(findNeed(buildMachine({ connectivity: "offline" }))).toEqual({
      kind: "offline",
      hue: "fail",
      line: "Offline since 09:12",
    });
    expect(
      findNeed(
        buildMachine({
          connectivity: "offline",
          lastSeenAt: "2026-10-30T09:12:00.000Z",
        }),
      )?.line,
    ).toBe("Offline since Fri 09:12");
    expect(findNeed(buildMachine({ connectivity: "offline" }), "Europe/Amsterdam")?.line).toBe(
      "Offline since 10:12",
    );

    const { runner } = buildMachine({ connectivity: "offline" });
    const startOfDay = new Date("2026-11-02T00:00:00.000Z");
    expect(decideMachineNeed(buildFleetMachine(runner, {}), null, TIMEZONE, startOfDay)?.line).toBe(
      "Offline since 09:12",
    );

    expect(findNeed(buildMachine({ connectivity: "offline", lastSeenAt: null }))?.line).toBe(
      "Offline",
    );
    expect(findNeed(buildMachine({ connectivity: "unreachable" }))).toEqual({
      kind: "unreachable",
      hue: "fail",
      line: "Not heard from since 09:12",
    });
  });

  it("reports disk below limit and nearly full disks with and without total size", () => {
    // 8 GB free of 1,000 GB is under the 10 GiB limit.
    expect(findNeed(buildMachine(withDisk(8e9)))).toEqual({
      kind: "disk-below-limit",
      hue: "fail",
      line: "Disk 99% full",
    });
    expect(
      findNeed(
        buildMachine({
          metrics: { diskFreeBytes: 5 * GIB, availableMemoryBytes: 8 * GIB },
        }),
      ),
    ).toEqual({
      kind: "disk-below-limit",
      hue: "fail",
      line: "Disk below its limit",
    });

    expect(findNeed(buildMachine(withDisk(130e9)))).toEqual({
      kind: "disk-nearly-full",
      hue: "you",
      line: "Disk 87% full",
    });
    expect(findNeed(buildMachine(withDisk(150e9)))?.line).toBe("Disk 85% full");
    expect(findNeed(buildMachine(withDisk(120.4e9)))?.line).toBe("Disk 87% full");
    expect(findNeed(buildMachine(withDisk(154e9)))).toBeUndefined();
    expect(
      findNeed(
        buildMachine({
          facts: buildFacts(),
          metrics: { diskFreeBytes: 11e9, availableMemoryBytes: 8 * GIB },
        }),
      ),
    ).toBeUndefined();
  });

  it("reports waiting threads and sessions with allow cap, and suppresses when cap is not blocking", () => {
    expect(findNeed(buildFullMachine(3))).toEqual({
      kind: "waiting",
      hue: "you",
      line: "3 threads wait for a slot",
      allow: 15,
      allowHint: "Lets 15 sessions run here at once: the 12 running and the 3 waiting.",
    });
    expect(findNeed(buildFullMachine(1))).toMatchObject({
      line: "1 thread waits for a slot",
      allow: 13,
      allowHint: "Lets 13 sessions run here at once: the 12 running and the 1 waiting.",
    });

    const some = buildMachine(
      { maxConcurrentSessions: 2 },
      { running: 2, waiting: 3, waitingThreads: 2 },
    );
    const one = buildMachine(
      { maxConcurrentSessions: 2 },
      { running: 2, waiting: 1, waitingThreads: 0 },
    );
    expect(findNeed(some)?.line).toBe("3 sessions wait for a slot");
    expect(findNeed(one)?.line).toBe("1 session waits for a slot");

    const oneEach = buildMachine(
      { maxConcurrentSessions: 1 },
      { running: 1, waiting: 1, waitingThreads: 1 },
    );
    const idle = buildMachine({ maxConcurrentSessions: 1 }, { running: 0, waiting: 1 });
    expect(findNeed(oneEach)).toMatchObject({
      allow: 2,
      allowHint: "Lets 2 sessions run here at once: the 1 running and the 1 waiting.",
    });
    expect(findNeed(idle)).toBeUndefined();

    const partial = buildMachine(
      { maxConcurrentSessions: 12 },
      { running: 10, waiting: 3, waitingThreads: 3 },
    );
    expect(findNeed(partial)).toMatchObject({ kind: "waiting", allow: 13 });

    expect(
      findNeed(buildMachine({}, { running: 3, waiting: 2, waitingThreads: 2 })),
    ).toBeUndefined();
    expect(
      findNeed(buildMachine({ maxConcurrentSessions: 5 }, { running: 3, waiting: 2 })),
    ).toBeUndefined();

    const blockedStates: Array<[string, Partial<Runner>]> = [
      ["offline", { connectivity: "offline" }],
      ["unreachable", { connectivity: "unreachable" }],
      ["draining", { lifecycle: "draining" }],
      ["short of disk", { metrics: { diskFreeBytes: 5 * GIB, availableMemoryBytes: 8 * GIB } }],
    ];
    for (const [label, overrides] of blockedStates) {
      expect(findNeed(buildFullMachine(3, overrides))?.kind, label).not.toBe("waiting");
    }

    const atLimit = buildFullMachine(3, {
      metrics: { diskFreeBytes: 10 * GIB, availableMemoryBytes: 8 * GIB },
    });
    expect(findNeed(atLimit)?.kind).toBe("waiting");
  });

  it("reports disk forecast within 21 days in singular or plural, and nothing at 22 days", () => {
    const machine = buildForecastMachine();

    expect(findNeed(machine, TIMEZONE, buildHistory(machine, 12))).toEqual({
      kind: "disk-reaches-limit",
      hue: "you",
      line: "Disk reaches its limit in about 12 days",
    });
    expect(findNeed(machine, TIMEZONE, buildHistory(machine, 21))?.line).toBe(
      "Disk reaches its limit in about 21 days",
    );
    expect(findNeed(machine, TIMEZONE, buildHistory(machine, 1))?.line).toBe(
      "Disk reaches its limit in about 1 day",
    );
    expect(findNeed(machine, TIMEZONE, buildHistory(machine, 22))).toBeUndefined();
  });

  it("picks the most serious need when several apply", () => {
    const waitingUnderFullDisk = { maxConcurrentSessions: 12 };
    const waitingCounts = { running: 12, waiting: 3, waitingThreads: 3 };
    const lowDisk = { metrics: { diskFreeBytes: 5 * GIB, availableMemoryBytes: 8 * GIB } };

    expect(
      findNeed(buildMachine({ connectivity: "offline", ...lowDisk }, waitingCounts))?.kind,
    ).toBe("offline");
    expect(
      findNeed(buildMachine({ connectivity: "unreachable", ...lowDisk }, waitingCounts))?.kind,
    ).toBe("unreachable");
    expect(
      findNeed(buildMachine({ ...withDisk(5 * GIB), maxConcurrentSessions: 12 }, waitingCounts))
        ?.kind,
    ).toBe("disk-below-limit");
    expect(
      findNeed(buildMachine({ ...waitingUnderFullDisk, ...withDisk(130e9) }, waitingCounts))?.kind,
    ).toBe("waiting");

    const nearlyFull = buildMachine(withDisk(130e9));
    expect(findNeed(nearlyFull, TIMEZONE, buildHistory(nearlyFull, 5))?.kind).toBe(
      "disk-nearly-full",
    );
  });
});

describe("describeFleetPage lead", () => {
  const healthy = (running: number, overrides: Partial<Runner> = {}): TestMachine =>
    buildMachine({ maxConcurrentSessions: 100, ...overrides }, { running });
  const offline = (): TestMachine => buildMachine({ connectivity: "offline" });

  it("formats lead headline for healthy, empty, offline, and numbered counts with colour parts", () => {
    const healthyLead = describePage([healthy(2), healthy(3)]).lead;
    expect(readText(healthyLead.headline)).toBe("Every machine is healthy.");
    expect(healthyLead.headline.every((part) => part.kind === "plain")).toBe(true);

    const coloured = describePage([offline(), healthy(1)]).lead;
    expect(coloured.headline).toEqual([
      { text: "One", kind: "count" },
      { text: " machine needs you.", kind: "plain" },
    ]);
    expect(
      coloured.detail.filter((part) => part.kind === "number").map((part) => part.text),
    ).toEqual(["1", "1", "99"]);

    const countCases: Array<[number, string]> = [
      [1, "One machine needs you."],
      [3, "Three machines need you."],
      [10, "Ten machines need you."],
      [11, "11 machines need you."],
    ];
    for (const [count, sentence] of countCases) {
      expect(readText(describePage(Array.from({ length: count }, offline)).lead.headline)).toBe(
        sentence,
      );
    }

    const allOffline = describePage([offline(), offline()]).lead;
    expect(readText(allOffline.headline)).toBe("Two machines need you.");
    expect(readText(allOffline.detail)).toBe("No machine is online.");

    const empty = describePage([]).lead;
    expect(readText(empty.headline)).toBe("No machine has joined yet.");
    expect(empty.detail).toEqual([]);
  });

  it("formats lead detail from online machines, waiting counts, and room", () => {
    const mixed = describePage([
      buildMachine({ maxConcurrentSessions: 15 }, { running: 15, waiting: 3, waitingThreads: 3 }),
      buildMachine({ maxConcurrentSessions: 30 }, { running: 29 }),
      buildMachine({ maxConcurrentSessions: 100 }, { running: 6 }),
      buildMachine({ maxConcurrentSessions: 100 }),
      offline(),
    ]).lead;
    expect(readText(mixed.headline)).toBe("Two machines need you.");
    expect(readText(mixed.detail)).toBe(
      "50 sessions running on 4 machines, 3 waiting. Room for 195 more right now.",
    );

    expect(readText(describePage([healthy(1, { maxConcurrentSessions: 2 })]).lead.detail)).toBe(
      "1 session running on 1 machine. Room for 1 more right now.",
    );
    expect(readText(describePage([healthy(5)]).lead.detail)).toBe(
      "5 sessions running on 1 machine. Room for 95 more right now.",
    );
    expect(
      readText(
        describePage([buildMachine({ maxConcurrentSessions: 16 }, { running: 10, waiting: 4 })])
          .lead.detail,
      ),
    ).toBe("10 sessions running on 1 machine, 4 waiting. Room for 2 more right now.");
    expect(
      readText(
        describePage([buildMachine({ maxConcurrentSessions: 2 }, { running: 2 })]).lead.detail,
      ),
    ).toBe("2 sessions running on 1 machine. No room right now.");

    const away = buildMachine({ connectivity: "unreachable" }, { running: 40, waiting: 9 });
    expect(readText(describePage([away, healthy(2)]).lead.detail)).toBe(
      "2 sessions running on 1 machine. Room for 98 more right now.",
    );
  });

  it("does not count a machine for a Runner Problem alone, and counts a machine with a need and a problem once", () => {
    const problem: Runner["problems"] = [
      { kind: "exited", since: SEEN_TODAY, error: "Could not listen on port 4939." },
    ];
    const onlyProblem = healthy(1, { problems: problem });
    const needAndProblem = buildMachine({ connectivity: "offline", problems: problem });

    expect(readText(describePage([onlyProblem, healthy(1)]).lead.headline)).toBe(
      "Every machine is healthy.",
    );
    expect(readText(describePage([onlyProblem, needAndProblem, healthy(1)]).lead.headline)).toBe(
      "One machine needs you.",
    );
  });
});

describe("describeFleetPage sections, Runner Problems, and isEmpty", () => {
  const FOLDER: Runner["problems"] = [
    {
      kind: "folderNotRemoved",
      since: SEEN_TODAY,
      path: "/home/mara/.hercule/runner/scratch/01a1c4f9",
      reason: "It holds folders owned by root, such as bin/Debug.",
      fix: null,
    },
  ];

  it("computes machinesSection and Runner Problem flags without double-counting or keeping retired machines", () => {
    const calm = buildMachine();
    expect(
      describePage([calm, buildMachine({ connectivity: "offline" }), buildFullMachine(2)]),
    ).toMatchObject({ machinesSection: { text: "2 need you", isYou: true } });
    expect(describePage([calm, buildMachine()]).machinesSection).toEqual({
      text: "2",
      isYou: false,
    });

    const flagged = describePage([buildMachine({ problems: FOLDER }), buildMachine()]);
    expect(flagged.machines.map((machine) => machine.hasProblem)).toEqual([true, false]);
    expect(flagged.machines[0]!.need).toBeUndefined();
    expect(flagged.machinesSection).toEqual({ text: "2", isYou: false });

    const combined = describePage([
      buildMachine({ connectivity: "offline", problems: FOLDER }),
      buildMachine({ problems: FOLDER }),
      buildMachine(),
    ]);
    expect(combined.machinesSection).toEqual({ text: "1 need you", isYou: true });

    const retired = describePage([
      buildMachine({ lifecycle: "retired", problems: FOLDER }),
      buildMachine(),
    ]);
    expect(retired.machines).toHaveLength(1);
    expect(retired.machinesSection).toEqual({ text: "1", isYou: false });
  });

  it("determines whether the fleet is empty based on remote online machines", () => {
    const local = buildMachine();
    const remote = buildMachine();
    const remoteOffline = buildMachine({ connectivity: "offline" });
    const cases: Array<[string, readonly TestMachine[], string | null, boolean]> = [
      ["no machine", [], local.runner.id, true],
      ["only the controller's own runner", [local], local.runner.id, true],
      ["a remote machine that is offline", [local, remoteOffline], local.runner.id, true],
      ["a remote machine that is online", [local, remote], local.runner.id, false],
      ["an online machine while the controller has no runner of its own", [remote], null, false],
    ];
    for (const [label, machines, localRunnerId, expected] of cases) {
      expect(describePage(machines, localRunnerId).isEmpty, label).toBe(expected);
    }
  });
});

describe("MachineSummary roomText", () => {
  it("computes remaining room or Full across caps, waiting sessions, and non-limiting attributes", () => {
    expect(summarize({ maxConcurrentSessions: 16 }, { running: 12 }).roomText).toBe("Room for 4");
    expect(summarize({ maxConcurrentSessions: 4 }, { running: 6 }).roomText).toBe("Full");
    expect(summarize({ maxConcurrentSessions: 16 }, { running: 16 }).roomText).toBe("Full");
    expect(summarize({ maxConcurrentSessions: 16 }, { running: 10, waiting: 2 }).roomText).toBe(
      "Room for 4",
    );
    expect(summarize({ maxConcurrentSessions: 16 }, { running: 12, waiting: 4 }).roomText).toBe(
      "Full",
    );
    expect(summarize({ maxConcurrentSessions: 16 }, { running: 12, waiting: 5 }).roomText).toBe(
      "Full",
    );

    const unchanged = [
      summarize({ reserved: true, labels: ["gpu"] }),
      summarize({ metrics: null }),
      summarize({ metrics: { diskFreeBytes: 20 * GIB, availableMemoryBytes: 0 } }),
      summarize({ metrics: { diskFreeBytes: 10 * GIB, availableMemoryBytes: 8 * GIB } }),
    ].map((machine) => machine.roomText);
    expect(unchanged).toEqual(["Room for 16", "Room for 16", "Room for 16", "Room for 16"]);
  });

  it("is null when disk is below limit, draining, offline, or unreachable", () => {
    expect(
      summarize({ metrics: { diskFreeBytes: 5 * GIB, availableMemoryBytes: 8 * GIB } }).roomText,
    ).toBeNull();
    expect(summarize({ lifecycle: "draining" }).roomText).toBeNull();
    for (const state of ["offline", "unreachable"] as const) {
      expect(summarize({ connectivity: state }).roomText, state).toBeNull();
    }
  });
});

describe("MachineSummary drawing", () => {
  const drawing = (cap: number, running: number, waiting = 0) =>
    summarize({ maxConcurrentSessions: cap }, { running, waiting }).drawing;

  it("sizes cells up to cap 30, uses continuous fill above 30, and scales when running exceeds cap", () => {
    expect(drawing(16, 12, 3)).toMatchObject({
      cellWidth: 5,
      cap: 16,
      running: 12,
      free: 4,
      waiting: 3,
      waitingDrawn: 3,
    });

    const cellCases: Array<[number, number]> = [
      [1, 120],
      [4, 28],
      [8, 13],
      [16, 5],
      [24, 3],
      [30, 2],
    ];
    for (const [cap, cellWidth] of cellCases) {
      const width = drawing(cap, 1).cellWidth;
      expect(width, `cap ${cap}`).toBe(cellWidth);
      expect(Number.isInteger(width), `cap ${cap}`).toBe(true);
      expect(cap * cellWidth + (cap - 1) * 2).toBeLessThanOrEqual(120);
      expect(cap * (cellWidth + 1) + (cap - 1) * 2).toBeGreaterThan(120);
    }

    expect(drawing(31, 9, 3)).toMatchObject({ cellWidth: null, cap: 31, running: 9 });
    expect(drawing(100, 9, 3)).toMatchObject({ cellWidth: null, cap: 100, running: 9 });
    expect(drawing(4, 16)).toMatchObject({ cellWidth: 5, running: 16, free: 0 });
    expect(drawing(4, 30)).toMatchObject({ cellWidth: 2, running: 30, free: 0 });
    expect(drawing(4, 31)).toMatchObject({ cellWidth: null, running: 31, free: 0 });
    expect(drawing(4, 6)).toMatchObject({ cap: 4, running: 6, free: 0 });
  });

  it("caps waiting cells drawn and formats running, cap, and waiting text", () => {
    expect(drawing(16, 16, 16)).toMatchObject({ waiting: 16, waitingDrawn: 16 });
    expect(drawing(16, 16, 40)).toMatchObject({ waiting: 40, waitingDrawn: 16 });
    expect(drawing(24, 24, 40)).toMatchObject({ waiting: 40, waitingDrawn: 16 });
    expect(drawing(100, 100, 40)).toMatchObject({ waiting: 40, waitingDrawn: 40 });
    expect(drawing(40, 40, 100)).toMatchObject({ waiting: 100, waitingDrawn: 40 });

    expect(drawing(16, 12, 5)).toMatchObject({
      isAway: false,
      runningText: "12",
      capText: " of 16",
      waitingText: "5 waiting",
    });
    expect(drawing(16, 12).waitingText).toBeNull();
  });

  it("draws away machines with zero running, a dash, preserved waiting counts, and cap-sized cells", () => {
    const awayDrawing = (
      cap: number,
      running: number,
      waiting: number,
      connectivity: "offline" | "unreachable" = "offline",
    ) => summarize({ maxConcurrentSessions: cap, connectivity }, { running, waiting }).drawing;

    for (const connectivity of ["offline", "unreachable"] as const) {
      expect(awayDrawing(16, 12, 5, connectivity), connectivity).toMatchObject({
        isAway: true,
        running: 0,
        free: 16,
        runningText: "–",
        capText: " of 16",
      });
    }

    expect(awayDrawing(16, 12, 5)).toMatchObject({
      waiting: 5,
      waitingDrawn: 5,
      waitingText: "5 waiting",
    });
    expect(awayDrawing(4, 100, 0)).toMatchObject({ cellWidth: 28, running: 0, free: 4 });
  });
});

describe("MachineSummary kind", () => {
  it("infers server, desktop, or laptop from OS, RAM, or missing facts", () => {
    const cases: Array<[string, number, string]> = [
      ["linux", 8 * GIB, "server"],
      ["linux", 256 * GIB, "server"],
      ["darwin", 16 * GIB, "laptop"],
      ["darwin", 64 * GIB, "desktop"],
      ["win32", 128 * GIB, "desktop"],
      ["win32", 32 * GIB, "laptop"],
      ["freebsd", 128 * GIB, "laptop"],
    ];
    for (const [os, totalMemoryBytes, kind] of cases) {
      expect(
        summarize({ facts: buildFacts({ os, totalMemoryBytes }) }).kind,
        `${os} ${totalMemoryBytes}`,
      ).toBe(kind);
    }
    expect(summarize({ facts: null }).kind).toBe("laptop");
  });
});

const NOT_REPORTED = { value: "–", unit: "", freeAmount: "", share: null, level: "normal" };

describe("MachineSummary disk and diskCaption", () => {
  const readDisk = (diskFreeBytes: number) =>
    summarize({ metrics: { diskFreeBytes, availableMemoryBytes: 8 * GIB } }).disk;

  it("formats free disk bytes, handles missing total/metrics, and flags below-limit levels", () => {
    const byteCases: Array<[number, string, string]> = [
      [10 * GIB, "10.7", "GB"],
      [42.14e9, "42.1", "GB"],
      [99.94e9, "99.9", "GB"],
      [99.96e9, "100", "GB"],
      [100e9, "100", "GB"],
      [245.4e9, "245", "GB"],
      [999.4e9, "999", "GB"],
      [1000e9, "1,000", "GB"],
      [2 ** 40, "1,100", "GB"],
      [2000 * GIB, "2,147", "GB"],
      [420e6, "420", "MB"],
      [999.6e6, "1.0", "GB"],
      [1e9, "1.0", "GB"],
      [0, "0", "MB"],
    ];
    for (const [bytes, amount, unit] of byteCases) {
      expect(readDisk(bytes), `${bytes}`).toMatchObject({ freeAmount: `${amount} ${unit}` });
    }

    expect(readDisk(42.14e9)).toEqual({
      value: "42.1",
      unit: " GB free",
      freeAmount: "42.1 GB",
      share: null,
      level: "normal",
    });
    expect(readDisk(5 * GIB)).toMatchObject({ level: "fail", share: null });
    expect(readDisk(10 * GIB).level).toBe("normal");
    expect(summarize({ metrics: null }).disk).toEqual(NOT_REPORTED);
  });

  it("computes disk percentage, level, free amount, and clamping when total size is reported", () => {
    const readFullDisk = (diskFreeBytes: number) => summarize(withDisk(diskFreeBytes)).disk;
    const shareCases = [
      [500e9, 0.5, 50, "normal"],
      [154e9, 0.846, 84, "normal"],
      [150e9, 0.85, 85, "you"],
      [130e9, 0.87, 87, "you"],
      [290e9, 0.71, 71, "normal"],
      [11e9, 0.989, 98, "you"],
    ] as const;
    for (const [free, share, percent, level] of shareCases) {
      expect(readFullDisk(free), `${free}`).toMatchObject({
        value: String(percent),
        unit: "%",
        share,
        level,
      });
    }

    expect(readFullDisk(130e9)).toMatchObject({ freeAmount: "130 GB" });
    expect(readFullDisk(5 * GIB)).toMatchObject({ value: "99", level: "fail" });
    expect(readFullDisk(10 * GIB)).toMatchObject({ level: "you" });
    expect(readFullDisk(2 * DISK_TOTAL)).toMatchObject({ share: 0, value: "0" });
  });

  it("shows free space or forecast caption up to 60 days, including on away machines", () => {
    const readCaption = (daysToLimit: number | null, runnerOverrides: Partial<Runner> = {}) => {
      const machine = buildMachine({ ...withDisk(250e9), ...runnerOverrides });
      const history = daysToLimit === null ? undefined : buildHistory(machine, daysToLimit);
      return describePage([machine], null, TIMEZONE, history).machines[0]!.diskCaption;
    };

    expect(readCaption(null)).toEqual({ text: "250 GB free", isForecast: false });
    expect(readCaption(12)).toEqual({ text: "Limit in 12 days", isForecast: true });
    expect(readCaption(1)).toEqual({ text: "Limit in 1 day", isForecast: true });
    expect(readCaption(22)).toEqual({ text: "Limit in 22 days", isForecast: true });
    expect(readCaption(60)).toEqual({ text: "Limit in 60 days", isForecast: true });
    expect(readCaption(62)).toEqual({ text: "250 GB free", isForecast: false });
    expect(readCaption(12, { connectivity: "offline" }).text).toBe("Limit in 12 days");
  });
});

describe("MachineSummary memory", () => {
  const readMemory = (totalGib: number, availableGib: number) =>
    summarize({
      facts: buildFacts({ totalMemoryBytes: totalGib * GIB }),
      metrics: { diskFreeBytes: 20 * GIB, availableMemoryBytes: availableGib * GIB },
    }).memory;

  it("computes memory usage percentage, rounded-down levels, free amount, and clamping", () => {
    const cases: Array<[number, number, number, string]> = [
      [100, 50, 50, "normal"],
      [100, 21, 79, "normal"],
      [100, 20, 80, "you"],
      [100, 9, 91, "you"],
      [100, 8, 92, "fail"],
      [100, 0, 100, "fail"],
    ];
    for (const [total, available, percent, level] of cases) {
      expect(readMemory(total, available), `${total}/${available}`).toMatchObject({
        value: String(percent),
        unit: "%",
        share: percent / 100,
        level,
      });
    }

    // 79.9% in use is "79" and normal, never a normal-coloured "80".
    expect(readMemory(1000, 201)).toMatchObject({ value: "79", level: "normal" });
    expect(readMemory(1000, 200)).toMatchObject({ value: "80", level: "you" });
    expect(readMemory(1000, 81)).toMatchObject({ value: "91", level: "you" });
    expect(readMemory(1000, 79)).toMatchObject({ value: "92", level: "fail" });

    expect(readMemory(64, 17.6).freeAmount).toBe("17.6 GB");
    expect(readMemory(256, 120.4).freeAmount).toBe("120 GB");
    expect(readMemory(100, 120)).toMatchObject({ value: "0", share: 0, level: "normal" });
  });

  it("is not reported until both total and available memory are reported", () => {
    expect(summarize({ facts: null }).memory).toEqual(NOT_REPORTED);
    expect(summarize({ facts: buildFacts(), metrics: null }).memory).toEqual(NOT_REPORTED);
  });
});

describe("MachineSummary status and card assembly", () => {
  it("computes status tone and label across connectivity, draining, and low disk states", () => {
    expect(summarize().status).toEqual({ tone: "online", label: "Online" });
    expect(summarize({ connectivity: "offline", lifecycle: "draining" }).status).toEqual({
      tone: "offline",
      label: "Offline",
    });
    expect(summarize({ connectivity: "unreachable" }).status).toEqual({
      tone: "offline",
      label: "Not heard from since 09:12",
    });
    expect(summarize({ connectivity: "unreachable", lastSeenAt: null }).status.label).toBe(
      "Unreachable",
    );
    expect(summarize({ lifecycle: "draining" }).status).toEqual({
      tone: "no-new-sessions",
      label: "Takes no new sessions",
    });

    const lowDisk = { diskFreeBytes: 5 * GIB, availableMemoryBytes: 8 * GIB };
    expect(summarize({ metrics: lowDisk }).status).toEqual({
      tone: "no-new-sessions",
      label: "Takes no new sessions",
    });
    expect(summarize({ connectivity: "offline", metrics: lowDisk }).status.label).toBe("Offline");
  });

  it("assembles card summaries for healthy, below-limit, and offline unreported machines", () => {
    const healthy = summarize(
      {
        facts: buildFacts({ totalMemoryBytes: 16 * GIB }),
        metrics: { diskFreeBytes: 42.14e9, availableMemoryBytes: 4 * GIB },
      },
      { running: 12 },
    );
    expect(healthy).toMatchObject({
      status: { tone: "online", label: "Online" },
      isAway: false,
      roomText: "Room for 4",
      need: undefined,
      disk: { value: "42.1", unit: " GB free", level: "normal", share: null },
      memory: { value: "75", unit: "%", share: 0.75, level: "normal" },
    });

    const lowDisk = summarize({
      metrics: { diskFreeBytes: 5 * GIB, availableMemoryBytes: 8 * GIB },
    });
    expect(lowDisk.disk.level).toBe("fail");
    expect(lowDisk.need?.kind).toBe("disk-below-limit");

    expect(summarize({ connectivity: "offline", metrics: null })).toMatchObject({
      isAway: true,
      roomText: null,
      disk: NOT_REPORTED,
      memory: NOT_REPORTED,
      need: { kind: "offline" },
    });
  });
});
