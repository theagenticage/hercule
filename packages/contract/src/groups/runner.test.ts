/**
 * Tests how a `Runner` reads a payload from a controller built before the
 * runner had `problems`: the desktop app updates on its own schedule, and must
 * still open the fleet of an older controller.
 */
import { describe, expect, it } from "vitest";
import { Effect, Schema } from "effect";
import { Runner } from "./runner";

const OLDER_CONTROLLER_RUNNER = {
  id: "0199e0e7-1111-7000-8000-000000000001",
  name: "beelink",
  connectivity: "online",
  lifecycle: "active",
  reserved: false,
  version: "0.1.0",
  labels: [],
  facts: null,
  metrics: null,
  diskUsage: null,
  maxConcurrentSessions: 4,
  diskWatermarkBytes: 10 * 1024 ** 3,
  lastSeenAt: null,
};

const decode = (input: unknown) => Effect.runSync(Schema.decodeUnknownEffect(Runner)(input));

describe("a runner", () => {
  it("reads as having no problems when the controller sent none", () => {
    expect(decode(OLDER_CONTROLLER_RUNNER).problems).toEqual([]);
  });

  it("reads both kinds of problem the controller sends", () => {
    const problems = [
      { kind: "exited", since: "2026-12-01T12:14:00.000Z", error: "It exited with code 1." },
      {
        kind: "folderNotRemoved",
        since: "2026-12-01T12:15:00.000Z",
        path: "/data/scratch/a",
        reason: "EBUSY: resource busy or locked",
        fix: null,
      },
    ];

    expect(decode({ ...OLDER_CONTROLLER_RUNNER, problems }).problems).toEqual(problems);
  });
});
