import { describe, expect, it } from "vitest";
import {
  RUNNER_METRICS_POINT_MS,
  type RunnerMetricsPoint,
  type RunnerMetricsResolution,
} from "@hercule/contract";
import type { HerculeClient } from "../client";
import {
  buildMachineFiveMinuteScope,
  EMPTY_RUNNER_METRICS_HISTORY,
  FLEET_HOUR_METRICS_SCOPE,
  readRunnerMetricsHistory,
  type RunnerMetricsHistory,
  type RunnerMetricsScope,
} from "./metrics-history";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const T0 = Date.parse("2026-11-03T09:00:00.000Z");

const ATLAS = "01a06d02-0000-7000-8000-00000000000a";
const BOREAS = "01a06d02-0000-7000-8000-00000000000b";

/** Every runner's five-minute points over a day: the scope of a history whose runner does not matter to a test. */
const EVERY_RUNNER_SCOPE: RunnerMetricsScope = {
  resolution: "fiveMinutes",
  runnerId: null,
  rangeMs: DAY_MS,
};

/** A point of `runnerId` starting `minutes` after 09:00, with the free disk space telling points apart. */
const buildPoint = (
  runnerId: string,
  minutes: number,
  diskFreeBytes = 100,
): RunnerMetricsPoint => ({
  runnerId,
  at: new Date(T0 + minutes * MINUTE_MS).toISOString(),
  minutes: 5,
  diskFreeBytes,
  availableMemoryBytes: 1,
  availableMemoryLowestBytes: 1,
  cpuAveragePercent: null,
  cpuPeakPercent: null,
  sessionsRunning: 0,
  sessionsQueued: 0,
});

const buildHistory = (
  points: RunnerMetricsPoint[],
  readAt = T0 + 10 * MINUTE_MS,
): RunnerMetricsHistory => ({
  points,
  readAt,
});

const describePoints = (history: RunnerMetricsHistory): string[] =>
  history.points.map(
    (point) =>
      `${point.runnerId.slice(-1)}@${(Date.parse(point.at) - T0) / MINUTE_MS}:${point.diskFreeBytes}`,
  );

/** One `runnerMetrics.query` request, as the controller received it. */
interface Request {
  readonly runnerId?: string;
  readonly since: string;
  readonly until: string;
  readonly resolution: RunnerMetricsResolution;
  readonly limit?: number;
  readonly cursor?: string;
}

/**
 * A client whose controller holds `stored` (sorted by runner, then oldest
 * first). It answers like the real one: the points from the start of the point
 * that holds `since` up to `until`, of the runner when one is named, in pages
 * of `pageSize` points.
 */
const buildFakeClient = (stored: readonly RunnerMetricsPoint[], pageSize = Infinity) => {
  const requests: Request[] = [];
  const client = {
    runnerMetrics: {
      query: ({ query }: { query: Request }) => {
        requests.push(query);
        const pointMs = RUNNER_METRICS_POINT_MS[query.resolution];
        const sinceMs = Math.floor(Date.parse(query.since) / pointMs) * pointMs;
        const matching = stored.filter(
          (point) =>
            Date.parse(point.at) >= sinceMs &&
            point.at < query.until &&
            (query.runnerId === undefined || point.runnerId === query.runnerId),
        );
        const start = query.cursor === undefined ? 0 : Number(query.cursor);
        const end = Math.min(start + pageSize, matching.length);
        return Promise.resolve({
          items: matching.slice(start, end),
          ...(end < matching.length ? { nextCursor: String(end) } : {}),
        });
      },
    },
  } as unknown as HerculeClient;
  return { client, requests };
};

describe("readRunnerMetricsHistory", () => {
  const now = T0 + 12 * MINUTE_MS;

  it("merges updated/new points, preserves runner/time sort, reads from newest start, and adds new runners", async () => {
    const heldSingle = buildHistory([buildPoint(ATLAS, 0), buildPoint(ATLAS, 5, 100)]);
    const single = buildFakeClient([
      buildPoint(ATLAS, 0),
      buildPoint(ATLAS, 5, 90),
      buildPoint(ATLAS, 10, 80),
    ]);
    const readSingle = await readRunnerMetricsHistory(
      single.client,
      EVERY_RUNNER_SCOPE,
      heldSingle,
      now,
    );
    expect(single.requests.map((request) => request.since)).toEqual([
      new Date(T0 + 5 * MINUTE_MS).toISOString(),
    ]);
    expect(describePoints(readSingle)).toEqual(["a@0:100", "a@5:90", "a@10:80"]);
    expect(readSingle.readAt).toBe(now);

    const heldMulti = buildHistory([
      buildPoint(ATLAS, 0),
      buildPoint(ATLAS, 5, 100),
      buildPoint(BOREAS, 0),
      buildPoint(BOREAS, 5, 100),
    ]);
    const multi = buildFakeClient([
      buildPoint(ATLAS, 5, 90),
      buildPoint(ATLAS, 10, 80),
      buildPoint(BOREAS, 5, 90),
      buildPoint(BOREAS, 10, 80),
    ]);
    expect(
      describePoints(
        await readRunnerMetricsHistory(multi.client, EVERY_RUNNER_SCOPE, heldMulti, now),
      ),
    ).toEqual(["a@0:100", "a@5:90", "a@10:80", "b@0:100", "b@5:90", "b@10:80"]);

    const newestHeld = buildHistory([
      buildPoint(ATLAS, 0),
      buildPoint(ATLAS, 10),
      buildPoint(BOREAS, 0),
      buildPoint(BOREAS, 5),
    ]);
    const newest = buildFakeClient([]);
    await readRunnerMetricsHistory(newest.client, EVERY_RUNNER_SCOPE, newestHeld, now);
    expect(newest.requests[0]!.since).toBe(new Date(T0 + 10 * MINUTE_MS).toISOString());

    const addedRunner = buildFakeClient([buildPoint(ATLAS, 5), buildPoint(BOREAS, 5, 90)]);
    expect(
      describePoints(
        await readRunnerMetricsHistory(
          addedRunner.client,
          EVERY_RUNNER_SCOPE,
          buildHistory([buildPoint(BOREAS, 0), buildPoint(BOREAS, 5)]),
          T0 + 6 * MINUTE_MS,
        ),
      ),
    ).toEqual(["a@5:100", "b@0:100", "b@5:90"]);
  });

  it("drops out-of-range points, preserves held reference on empty no-op, and builds from empty with pagination", async () => {
    const tenMinutes = { ...EVERY_RUNNER_SCOPE, rangeMs: 10 * MINUTE_MS };
    const held = buildHistory([buildPoint(ATLAS, 0), buildPoint(ATLAS, 5)]);

    expect(
      describePoints(
        await readRunnerMetricsHistory(
          buildFakeClient([buildPoint(ATLAS, 5), buildPoint(ATLAS, 10)]).client,
          tenMinutes,
          held,
          now,
        ),
      ),
    ).toEqual(["a@5:100", "a@10:100"]);

    expect(
      describePoints(
        await readRunnerMetricsHistory(buildFakeClient([]).client, tenMinutes, held, now),
      ),
    ).toEqual(["a@5:100"]);

    const unchangedHeld = buildHistory([buildPoint(ATLAS, -5)]);
    const twentyMinutes = { ...EVERY_RUNNER_SCOPE, rangeMs: 20 * MINUTE_MS };
    expect(
      await readRunnerMetricsHistory(buildFakeClient([]).client, twentyMinutes, unchangedHeld, now),
    ).toBe(unchangedHeld);

    expect(
      describePoints(
        await readRunnerMetricsHistory(
          buildFakeClient([buildPoint(ATLAS, 0), buildPoint(ATLAS, 5)]).client,
          EVERY_RUNNER_SCOPE,
          EMPTY_RUNNER_METRICS_HISTORY,
          T0 + HOUR_MS,
        ),
      ),
    ).toEqual(["a@0:100", "a@5:100"]);

    const stored = Array.from({ length: 5 }, (_, index) => buildPoint(ATLAS, index * 5));
    const paged = buildFakeClient(stored, 2);
    const pagedRead = await readRunnerMetricsHistory(
      paged.client,
      EVERY_RUNNER_SCOPE,
      EMPTY_RUNNER_METRICS_HISTORY,
      T0 + 30 * MINUTE_MS,
    );
    expect(paged.requests).toHaveLength(3);
    expect(new Set(paged.requests.map((request) => request.until))).toEqual(
      new Set([new Date(T0 + 30 * MINUTE_MS).toISOString()]),
    );
    expect(pagedRead.points).toHaveLength(5);
  });

  it("computes first-read window boundaries, resets stale history, and scopes machine vs fleet queries", async () => {
    const readFirst = async (scope: RunnerMetricsScope, at: number): Promise<Request> => {
      const { client, requests } = buildFakeClient([]);
      await readRunnerMetricsHistory(client, scope, EMPTY_RUNNER_METRICS_HISTORY, at);
      return requests[0]!;
    };

    const at = T0 + 2 * MINUTE_MS;
    expect((await readFirst(buildMachineFiveMinuteScope(ATLAS), at)).since).toBe(
      new Date(T0 - DAY_MS + 10 * MINUTE_MS).toISOString(),
    );
    expect((await readFirst(FLEET_HOUR_METRICS_SCOPE, at)).since).toBe(
      new Date(T0 - 7 * DAY_MS + 2 * HOUR_MS).toISOString(),
    );

    for (const offset of [0, 1, MINUTE_MS, 4 * MINUTE_MS + 59_999]) {
      const request = await readFirst(buildMachineFiveMinuteScope(ATLAS), T0 + offset);
      expect(Date.parse(request.until) - Date.parse(request.since)).toBeLessThan(DAY_MS);
    }

    const staleAt = T0 + 30 * HOUR_MS;
    const stale = buildFakeClient([]);
    await readRunnerMetricsHistory(
      stale.client,
      EVERY_RUNNER_SCOPE,
      buildHistory([buildPoint(ATLAS, 0)]),
      staleAt,
    );
    expect(stale.requests[0]!.since).toBe((await readFirst(EVERY_RUNNER_SCOPE, staleAt)).since);

    const machine = buildFakeClient([]);
    const fleet = buildFakeClient([]);
    await readRunnerMetricsHistory(
      machine.client,
      buildMachineFiveMinuteScope(ATLAS),
      EMPTY_RUNNER_METRICS_HISTORY,
      now,
    );
    await readRunnerMetricsHistory(
      fleet.client,
      FLEET_HOUR_METRICS_SCOPE,
      EMPTY_RUNNER_METRICS_HISTORY,
      now,
    );
    expect(machine.requests[0]).toMatchObject({
      runnerId: ATLAS,
      resolution: "fiveMinutes",
      limit: 500,
    });
    expect(fleet.requests[0]).toMatchObject({ resolution: "hour", limit: 500 });
    expect(fleet.requests[0]).not.toHaveProperty("runnerId");
  });
});
