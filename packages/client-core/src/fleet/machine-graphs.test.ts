import { describe, expect, it } from "vitest";
import type { Runner, RunnerMetricsPoint } from "@hercule/contract";
import { BARE } from "../providers.testing";
import { describeMachinePage } from "./machine-page";
import {
  describeMachineGraphs,
  type CpuGraph,
  type MachineGraphs,
  type MemoryGraph,
} from "./machine-graphs";
import { FIVE_MINUTE_HISTORY_MS, type RunnerMetricsHistory } from "./metrics-history";

const MINUTE_MS = 60_000;
const READ_AT = Date.parse("2026-11-03T12:00:00.000Z");
const MEMORY = 1000;

const OTHER_RUNNER = "01a06d02-0000-7000-8000-0000000000ff";

const buildRunner = (overrides: Partial<Runner> = {}): Runner => ({
  ...BARE,
  facts: { ...BARE.facts!, totalMemoryBytes: MEMORY },
  metrics: { diskFreeBytes: 500, availableMemoryBytes: 500, cpu: null },
  maxConcurrentSessions: 4,
  ...overrides,
});

/** A point of `runnerId` starting `minutesBeforeRead` before the read. */
const buildPoint = (
  minutesBeforeRead: number,
  overrides: Partial<RunnerMetricsPoint> = {},
): RunnerMetricsPoint => ({
  runnerId: BARE.id,
  at: new Date(READ_AT - minutesBeforeRead * MINUTE_MS).toISOString(),
  minutes: 5,
  diskFreeBytes: 500,
  availableMemoryBytes: 500,
  availableMemoryLowestBytes: 400,
  cpuAveragePercent: 20,
  cpuPeakPercent: 60,
  sessionsRunning: 0,
  sessionsQueued: 0,
  ...overrides,
});

const toHistory = (points: RunnerMetricsPoint[]): RunnerMetricsHistory => ({
  points,
  readAt: READ_AT,
});

const describeGraphs = (
  fiveMinutePoints: RunnerMetricsPoint[],
  runner: Runner = buildRunner(),
): MachineGraphs => describeMachineGraphs(runner, toHistory(fiveMinutePoints));

const drawnCpu = (graphs: MachineGraphs): CpuGraph => {
  if (graphs.cpu === null) throw new Error("expected a drawn CPU graph");
  return graphs.cpu;
};

const drawnMemory = (graphs: MachineGraphs): MemoryGraph => {
  if (graphs.memory === null) throw new Error("expected a drawn Memory graph");
  return graphs.memory;
};

/** The `x` of a time `minutesBeforeRead` before the read, on a graph that covers a day. */
const xOfFiveMinuteGraph = (minutesBeforeRead: number): number =>
  1 - (minutesBeforeRead * MINUTE_MS) / FIVE_MINUTE_HISTORY_MS;

describe("describeMachineGraphs", () => {
  it("draws session steps, joins consecutive points, breaks on gaps, stacks waiting band, and filters by runner", () => {
    const single = describeGraphs([buildPoint(20, { sessionsRunning: 2 })]);
    expect(single.sessions.running).toEqual([
      [
        { x: xOfFiveMinuteGraph(20), y: 0.5 },
        { x: xOfFiveMinuteGraph(15), y: 0.5 },
      ],
    ]);
    expect(single.sessions.capY).toBe(1);

    expect(
      describeGraphs([buildPoint(2, { sessionsRunning: 1 })]).sessions.running[0]!.at(-1)!.x,
    ).toBe(1);

    const consecutive = describeGraphs([
      buildPoint(15, { sessionsRunning: 1 }),
      buildPoint(10, { sessionsRunning: 3 }),
    ]);
    expect(consecutive.sessions.running).toHaveLength(1);
    expect(consecutive.sessions.running[0]).toHaveLength(4);

    const withGap = describeGraphs([
      buildPoint(30, { sessionsRunning: 1 }),
      buildPoint(25, { sessionsRunning: 1 }),
      buildPoint(10, { sessionsRunning: 1 }),
    ]);
    expect(withGap.sessions.running.map((run) => run.length)).toEqual([4, 2]);
    expect(describeGraphs([buildPoint(10), buildPoint(5)]).sessions.running).toHaveLength(1);

    const queued = describeGraphs([
      buildPoint(20, { sessionsRunning: 4 }),
      buildPoint(15, { sessionsRunning: 4, sessionsQueued: 4 }),
      buildPoint(10, { sessionsRunning: 4 }),
    ]);
    expect(queued.sessions.capY).toBe(0.5);
    expect(queued.sessions.waiting).toEqual([
      [
        { x: xOfFiveMinuteGraph(15), low: 0.5, high: 1 },
        { x: xOfFiveMinuteGraph(10), low: 0.5, high: 1 },
      ],
    ]);

    expect(describeGraphs([buildPoint(10, { sessionsRunning: 2 })]).sessions.waiting).toEqual([]);
    expect(describeGraphs([]).sessions).toMatchObject({ running: [], waiting: [], capY: 1 });

    const filtered = describeGraphs([
      buildPoint(10, { sessionsRunning: 4 }),
      buildPoint(10, { runnerId: OTHER_RUNNER, sessionsRunning: 9 }),
    ]);
    expect(filtered.sessions.capY).toBe(1);
    expect(filtered.sessions.running).toHaveLength(1);
  });

  it("draws CPU average line and peak band, breaks on null CPU, and omits CPU graph when unsupported or unreported", () => {
    const graphs = describeGraphs([buildPoint(10, { cpuAveragePercent: 25, cpuPeakPercent: 80 })]);
    expect(drawnCpu(graphs).average).toEqual([[{ x: xOfFiveMinuteGraph(10), y: 0.25 }]]);
    expect(drawnCpu(graphs).peak).toEqual([[{ x: xOfFiveMinuteGraph(10), low: 0.25, high: 0.8 }]]);

    const broken = describeGraphs([
      buildPoint(15),
      buildPoint(10, { cpuAveragePercent: null, cpuPeakPercent: null }),
      buildPoint(5),
    ]);
    expect(drawnCpu(broken).average.map((run) => run.length)).toEqual([1, 1]);
    expect(drawnCpu(broken).peak.map((run) => run.length)).toEqual([1, 1]);

    expect(
      describeGraphs(
        [buildPoint(10)],
        buildRunner({ metrics: { diskFreeBytes: 1, availableMemoryBytes: 1 } }),
      ).cpu,
    ).toBeNull();
    expect(describeGraphs([], buildRunner({ metrics: null })).cpu).toBeNull();
  });

  it("draws memory usage line, peak band, thresholds, gaps, short-history right alignment, and omits when facts are missing", () => {
    const graphs = describeGraphs([
      buildPoint(10, { availableMemoryBytes: 600, availableMemoryLowestBytes: 300 }),
    ]);
    expect(drawnMemory(graphs)).toMatchObject({
      inUse: [[{ x: xOfFiveMinuteGraph(10), y: 0.4 }]],
      highest: [[{ x: xOfFiveMinuteGraph(10), low: 0.4, high: 0.7 }]],
      youY: 0.8,
      failY: 0.92,
    });

    expect(drawnMemory(describeGraphs([buildPoint(30), buildPoint(10)])).inUse).toHaveLength(2);
    expect(describeGraphs([], buildRunner({ facts: null })).memory).toBeNull();

    const shortXs = drawnMemory(describeGraphs([buildPoint(10), buildPoint(5)]))
      .inUse.flat()
      .map((place) => place.x);
    expect(Math.min(...shortXs)).toBeGreaterThan(0.99);
    expect(Math.max(...shortXs)).toBeLessThanOrEqual(1);
  });

  it("pairs unavailable CPU and memory graphs with actionable instrument notes", () => {
    const describeInstrumentNotes = (runner: Runner) => {
      const { instruments } = describeMachinePage(
        runner,
        {},
        "0.4.2",
        null,
        "UTC",
        new Date("2026-11-03T12:00:00.000Z"),
      );
      return { cpu: instruments.cpu.note, memory: instruments.memory.note };
    };

    const withoutCpu = buildRunner({ metrics: { diskFreeBytes: 500, availableMemoryBytes: 500 } });
    const withoutFacts = buildRunner({ facts: null });
    const unreported = buildRunner({ metrics: null });

    expect(describeGraphs([], withoutCpu).cpu).toBeNull();
    expect(describeInstrumentNotes(withoutCpu).cpu).toBe(
      "This machine's runner is too old to report CPU. Update it.",
    );
    expect(describeGraphs([], withoutFacts).memory).toBeNull();
    expect(describeInstrumentNotes(withoutFacts).memory).toBe("Not reported yet");
    expect(describeGraphs([], unreported).cpu).toBeNull();
    expect(describeInstrumentNotes(unreported)).toEqual({
      cpu: "Not reported yet",
      memory: "Not reported yet",
    });
  });
});
