import { describe, expect, it } from "vitest";
import type { Runner, RunnerFacts, RunnerMetricsPoint } from "@hercule/contract";
import { forecastDiskLimit } from "./disk-forecast";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const NOW = Date.parse("2026-11-03T12:00:00.000Z");
const GB = 1e9;

/** The facts of a runner that does not report its disk's total size. */
const FACTS_WITHOUT_DISK_TOTAL: RunnerFacts = {
  os: "linux",
  arch: "x64",
  totalMemoryBytes: 16 * 1024 ** 3,
  docker: false,
  toolchains: [],
  harnesses: [],
  adapters: [],
  identityPort: 7000,
};

/** A runner with a 1,000 GB disk and a disk limit of 100 GB. */
const buildRunner = (overrides: Partial<Runner> = {}): Runner => ({
  id: "01a06d02-beff-7037-9f5b-042822015952",
  name: "atlas",
  connectivity: "online",
  lifecycle: "active",
  reserved: false,
  version: "0.9.3",
  labels: [],
  facts: { ...FACTS_WITHOUT_DISK_TOTAL, diskTotalBytes: 1000 * GB },
  metrics: { diskFreeBytes: 300 * GB, availableMemoryBytes: 8 * 1024 ** 3 },
  diskUsage: null,
  problems: [],
  maxConcurrentSessions: 16,
  diskWatermarkBytes: 100 * GB,
  lastSeenAt: "2026-11-03T11:59:00.000Z",
  ...overrides,
});

const RUNNER = buildRunner();

/** Returns the hour point of the runner that starts at `at` (Unix ms) with `diskFreeBytes` free. */
const buildPoint = (at: number, diskFreeBytes: number): RunnerMetricsPoint => ({
  runnerId: RUNNER.id,
  at: new Date(at).toISOString(),
  minutes: 60,
  diskFreeBytes,
  availableMemoryBytes: 8 * 1024 ** 3,
  availableMemoryLowestBytes: 6 * 1024 ** 3,
  cpuAveragePercent: null,
  cpuPeakPercent: null,
  sessionsRunning: 0,
  sessionsQueued: 0,
});

/**
 * Returns one hour point per hour from `hoursAgo` hours before `NOW` up to and
 * including `NOW`, with free space that starts at `startFreeBytes` and falls
 * `fallPerDayBytes` a day. A negative fall is a rise.
 */
const buildFallingPoints = (
  hoursAgo: number,
  startFreeBytes: number,
  fallPerDayBytes: number,
): RunnerMetricsPoint[] =>
  Array.from({ length: hoursAgo + 1 }, (_, hour) =>
    buildPoint(NOW - (hoursAgo - hour) * HOUR_MS, startFreeBytes - (hour / 24) * fallPerDayBytes),
  );

describe("forecastDiskLimit", () => {
  it("fits a steady fill within the last 7 days, rounding to whole days with a minimum of 1", () => {
    expect(forecastDiskLimit(buildFallingPoints(72, 400 * GB, 10 * GB), RUNNER, NOW)?.days).toBe(
      27,
    );
    expect(forecastDiskLimit(buildFallingPoints(72, 406 * GB, 10 * GB), RUNNER, NOW)?.days).toBe(
      28,
    );
    expect(forecastDiskLimit(buildFallingPoints(72, 404 * GB, 10 * GB), RUNNER, NOW)?.days).toBe(
      27,
    );
    expect(forecastDiskLimit(buildFallingPoints(72, 131 * GB, 10 * GB), RUNNER, NOW)?.days).toBe(1);

    const older = buildFallingPoints(240, 900 * GB, 0).filter(
      (point) => Date.parse(point.at) < NOW - 7 * DAY_MS,
    );
    expect(
      forecastDiskLimit([...older, ...buildFallingPoints(72, 400 * GB, 10 * GB)], RUNNER, NOW)
        ?.days,
    ).toBe(27);
  });

  it("requires at least 48 hours of span and resets after a jump in free space", () => {
    expect(forecastDiskLimit([], RUNNER, NOW)).toBeNull();
    expect(forecastDiskLimit([buildPoint(NOW, 380 * GB)], RUNNER, NOW)).toBeNull();
    expect(forecastDiskLimit(buildFallingPoints(47, 400 * GB, 10 * GB), RUNNER, NOW)).toBeNull();
    expect(
      forecastDiskLimit(buildFallingPoints(48, 400 * GB, 10 * GB), RUNNER, NOW),
    ).not.toBeNull();
    expect(
      forecastDiskLimit(
        [buildPoint(NOW - 48 * HOUR_MS, 400 * GB), buildPoint(NOW, 380 * GB)],
        RUNNER,
        NOW,
      )?.days,
    ).toBe(28);

    const beforeJump = buildFallingPoints(7 * 24, 500 * GB, 10 * GB).filter(
      (point) => Date.parse(point.at) < NOW - 48 * HOUR_MS,
    );
    const afterJump = buildFallingPoints(48, 600 * GB, 20 * GB);
    expect(forecastDiskLimit([...beforeJump, ...afterJump], RUNNER, NOW)?.days).toBe(23);

    const beforeShort = buildFallingPoints(7 * 24, 500 * GB, 10 * GB).filter(
      (point) => Date.parse(point.at) < NOW - 24 * HOUR_MS,
    );
    expect(
      forecastDiskLimit(
        [...beforeShort, ...buildFallingPoints(24, 600 * GB, 20 * GB)],
        RUNNER,
        NOW,
      ),
    ).toBeNull();

    expect(
      forecastDiskLimit([buildPoint(NOW - 100 * HOUR_MS, 200 * GB), ...afterJump], RUNNER, NOW)
        ?.days,
    ).toBe(23);
  });

  it("enforces the 60-day horizon and returns null when rising, flat, already below limit, or missing disk total", () => {
    expect(forecastDiskLimit(buildFallingPoints(72, 400 * GB, 3 * GB), RUNNER, NOW)).toBeNull();
    expect(forecastDiskLimit(buildFallingPoints(72, 383.5 * GB, 4.5 * GB), RUNNER, NOW)?.days).toBe(
      60,
    );
    expect(forecastDiskLimit(buildFallingPoints(72, 383.2 * GB, 4.4 * GB), RUNNER, NOW)).toBeNull();
    expect(forecastDiskLimit(buildFallingPoints(72, 300 * GB, -5 * GB), RUNNER, NOW)).toBeNull();
    expect(forecastDiskLimit(buildFallingPoints(72, 300 * GB, 0), RUNNER, NOW)).toBeNull();
    expect(forecastDiskLimit(buildFallingPoints(72, 150 * GB, 20 * GB), RUNNER, NOW)).toBeNull();
    expect(
      forecastDiskLimit(
        buildFallingPoints(72, 400 * GB, 10 * GB),
        buildRunner({ facts: FACTS_WITHOUT_DISK_TOTAL }),
        NOW,
      ),
    ).toBeNull();
  });

  it("handles noisy data where the fitted line is at, below, or just above the limit at the newest point", () => {
    const noisy = [1500, 300, 600].map((freeBytes, day) =>
      buildPoint(NOW - (2 - day) * DAY_MS, freeBytes),
    );
    const buildSmallDiskRunner = (diskWatermarkBytes: number): Runner =>
      buildRunner({
        facts: { ...FACTS_WITHOUT_DISK_TOTAL, diskTotalBytes: 10_000 },
        diskWatermarkBytes,
      });

    expect(forecastDiskLimit(noisy, buildSmallDiskRunner(350), NOW)).toBeNull();
    expect(forecastDiskLimit(noisy, buildSmallDiskRunner(400), NOW)).toBeNull();
    expect(forecastDiskLimit(noisy, buildSmallDiskRunner(300), NOW)?.days).toBe(1);
  });
});
