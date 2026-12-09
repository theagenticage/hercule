import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Connection } from "@hercule/contract";
import { buildErrorBody, createApiStub, type Answer, type Handler } from "./api-stub";
import { createClient } from "./client";
import {
  decideDeviceFlowStep,
  describeDeviceFlowWait,
  describeSignInEnding,
  describeSignInFailure,
  DEVICE_CODE_EXPIRED,
  waitForDeviceFlow,
  type DeviceFlowStep,
} from "./connection-device-flow";
import { readErrorMessage } from "./errors";

describe("device flow pure step and wording helpers", () => {
  const deviceStart = {
    setupId: "s-1",
    userCode: "WDJB-MJHT",
    verificationUri: "https://example.test/device",
    expiresAt: "2026-10-02T12:15:00.000Z",
    interval: 5,
  };
  const NOW = Date.parse("2026-10-02T12:10:00.000Z");

  it("decides poll delays, expiry clamps, terminal outcomes, and wait/ending wording", () => {
    expect(decideDeviceFlowStep(deviceStart, undefined, NOW)).toEqual({
      kind: "waiting",
      status: "pending",
      delay: 5000,
    });
    expect(decideDeviceFlowStep(deviceStart, { status: "pending", interval: 5 }, NOW)).toEqual({
      kind: "waiting",
      status: "pending",
      delay: 5000,
    });
    expect(decideDeviceFlowStep(deviceStart, { status: "slow-down", interval: 10 }, NOW)).toEqual({
      kind: "waiting",
      status: "slow-down",
      delay: 10_000,
    });
    expect(decideDeviceFlowStep(deviceStart, { status: "unreachable", interval: 5 }, NOW)).toEqual({
      kind: "waiting",
      status: "unreachable",
      delay: 5000,
    });

    for (const status of ["expired", "denied", "failed"] as const) {
      const message = "the code expired before it was approved";
      expect(decideDeviceFlowStep(deviceStart, { status, message }, NOW)).toEqual({
        kind: "ended",
        status,
        message,
      });
    }

    const threeSecondsLeft = Date.parse(deviceStart.expiresAt) - 3000;
    expect(decideDeviceFlowStep(deviceStart, undefined, threeSecondsLeft)).toEqual({
      kind: "waiting",
      status: "pending",
      delay: 3000,
    });
    expect(
      decideDeviceFlowStep(deviceStart, { status: "slow-down", interval: 10 }, threeSecondsLeft),
    ).toEqual({ kind: "waiting", status: "slow-down", delay: 3000 });

    const expiry = Date.parse(deviceStart.expiresAt);
    const ending = { kind: "ended", status: "expired", message: DEVICE_CODE_EXPIRED };
    expect(decideDeviceFlowStep(deviceStart, undefined, expiry)).toEqual(ending);
    for (const status of ["pending", "slow-down", "unreachable"] as const) {
      expect(decideDeviceFlowStep(deviceStart, { status, interval: 5 }, expiry + 1)).toEqual(
        ending,
      );
    }

    const connection = {} as Connection;
    expect(
      decideDeviceFlowStep(deviceStart, { status: "done", connection }, expiry + 60_000),
    ).toEqual({
      kind: "done",
      connection,
    });
    expect(decideDeviceFlowStep(deviceStart, { status: "done", connection }, NOW)).toEqual({
      kind: "done",
      connection,
    });

    expect(describeDeviceFlowWait("pending", "GitHub")).toBe(
      "Waiting for you to approve Hercule on GitHub.",
    );
    expect(describeDeviceFlowWait("slow-down", "GitHub")).toBe(
      "GitHub asked for slower checks. Still waiting for you to approve the code.",
    );
    expect(describeDeviceFlowWait("unreachable", "GitHub")).toBe(
      "Cannot reach GitHub right now. Still trying.",
    );
    expect(describeDeviceFlowWait("request-failed", "GitHub")).toBe(
      "The last check did not go through. Still trying.",
    );

    expect(
      describeSignInEnding({ kind: "ended", status: "expired", message: "" }, 15, "GitHub"),
    ).toEqual({
      kind: "ended",
      status: "expired",
      line: "The sign-in expired before it was approved.",
      next: "A code lasts 15 minutes. Start again for a new one.",
    });
    expect(
      describeSignInEnding({ kind: "ended", status: "denied", message: "" }, 15, "GitHub").next,
    ).toBe("Hercule was declined on GitHub’s approval page. Start again if that was a mistake.");
    expect(
      describeSignInEnding(
        { kind: "ended", status: "failed", message: "GitHub could not be reached." },
        15,
        "GitHub",
      ),
    ).toEqual(describeSignInFailure("GitHub could not be reached."));
    expect(describeSignInFailure("GitHub could not be reached.")).toEqual({
      kind: "ended",
      status: "failed",
      line: "The sign-in did not finish, so nothing changed.",
      next: "GitHub could not be reached.",
    });
  });
});

describe("waitForDeviceFlow", () => {
  const POLL = "POST /api/v1/oauth/device/poll";
  const DEVICE_START = {
    setupId: "s-1",
    userCode: "WDJB-MJHT",
    verificationUri: "https://example.test/device",
    expiresAt: "2026-10-02T12:15:00.000Z",
    interval: 5,
  };
  const CONNECTION = {
    id: "0199c0ff-aaaa-7000-8000-000000000001",
    type: "github/github",
    label: "octocat",
    displayName: "octocat",
    status: "connected",
    labels: [],
    config: {},
    feedIntervals: {},
    credentials: [],
    createdAt: "2026-10-02T08:15:00.000Z",
    updatedAt: "2026-10-02T08:15:00.000Z",
  } satisfies Connection;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime("2026-10-02T12:00:00.000Z");
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const answerPolls = (...answers: readonly Answer[]): Handler => {
    let index = 0;
    return () => answers[Math.min(index++, answers.length - 1)]!;
  };

  const startWait = (poll: Handler, deviceStart = DEVICE_START) => {
    const api = createApiStub({ [POLL]: poll });
    const client = createClient({ baseUrl: "http://127.0.0.1:4937", fetch: api.fetch });
    const stop = new AbortController();
    const steps: DeviceFlowStep[] = [];
    const failures: unknown[] = [];
    const last = waitForDeviceFlow(client, deviceStart, {
      signal: stop.signal,
      onStep: (step) => steps.push(step),
      onRequestFailure: (error) => failures.push(error),
    });
    const countPolls = () => api.calls.length;
    return { stop, steps, failures, last, countPolls };
  };

  it("polls at reply intervals until done, stops on terminal replies, and retries after request failures", async () => {
    const wait = startWait(
      answerPolls(
        { body: { status: "pending", interval: 5 } },
        { body: { status: "slow-down", interval: 10 } },
        { body: { status: "done", connection: CONNECTION } },
      ),
    );
    await vi.advanceTimersByTimeAsync(4999);
    expect(wait.countPolls()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(wait.countPolls()).toBe(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(wait.countPolls()).toBe(2);
    await vi.advanceTimersByTimeAsync(9999);
    expect(wait.countPolls()).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(await wait.last).toEqual({ kind: "done", connection: CONNECTION });
    expect(wait.steps.map((step) => step.kind)).toEqual(["waiting", "waiting", "done"]);
    expect(wait.countPolls()).toBe(3);

    // Terminal reply stops polling
    const message = "the code expired before it was approved";
    const ended = startWait(answerPolls({ body: { status: "expired", message } }));
    await vi.advanceTimersByTimeAsync(5000);
    expect(await ended.last).toEqual({ kind: "ended", status: "expired", message });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ended.countPolls()).toBe(1);

    // Keeps polling at last interval after a 500
    const retried = startWait(
      answerPolls(
        { body: { status: "slow-down", interval: 10 } },
        { status: 500, body: buildErrorBody("internal", "the database is locked") },
        { body: { status: "done", connection: CONNECTION } },
      ),
    );
    await vi.advanceTimersByTimeAsync(5000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(retried.countPolls()).toBe(2);
    expect(retried.failures).toHaveLength(1);
    expect(readErrorMessage(retried.failures[0])).toBe("the database is locked");
    await vi.advanceTimersByTimeAsync(9999);
    expect(retried.countPolls()).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect((await retried.last).kind).toBe("done");
  });

  it("expires cleanly on deadline (normal, after failure, or already expired) without extra polls", async () => {
    const ending = { kind: "ended", status: "expired", message: DEVICE_CODE_EXPIRED };

    // Already expired -> never polls
    const already = startWait(answerPolls({ body: { status: "pending", interval: 5 } }), {
      ...DEVICE_START,
      expiresAt: "2026-10-02T11:59:00.000Z",
    });
    expect(await already.last).toEqual(ending);
    expect(already.steps).toEqual([ending]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(already.countPolls()).toBe(0);

    // Reset time and test expiry at +12s (polls at 5s and 10s)
    vi.setSystemTime("2026-10-02T12:00:00.000Z");
    const expiring = startWait(answerPolls({ body: { status: "pending", interval: 5 } }), {
      ...DEVICE_START,
      expiresAt: "2026-10-02T12:00:12.000Z",
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(expiring.countPolls()).toBe(2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await expiring.last).toEqual(ending);
    expect(expiring.steps.at(-1)).toEqual(ending);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(expiring.countPolls()).toBe(2);
    expect(vi.getTimerCount()).toBe(0);

    // Expiry after poll failure
    vi.setSystemTime("2026-10-02T12:00:00.000Z");
    const expiringAfterFail = startWait(
      answerPolls(
        { body: { status: "pending", interval: 5 } },
        { status: 500, body: buildErrorBody("internal", "the database is locked") },
      ),
      { ...DEVICE_START, expiresAt: "2026-10-02T12:00:12.000Z" },
    );
    await vi.advanceTimersByTimeAsync(10_000);
    expect(expiringAfterFail.failures).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await expiringAfterFail.last).toMatchObject({ kind: "ended", status: "expired" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(expiringAfterFail.countPolls()).toBe(2);
  });

  it("stops timers on abort and returns in-flight replies without invoking onStep", async () => {
    const aborted = startWait(answerPolls({ body: { status: "pending", interval: 5 } }));
    aborted.stop.abort();
    expect(await aborted.last).toEqual({ kind: "waiting", status: "pending", delay: 5000 });
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(aborted.countPolls()).toBe(0);

    let answer: (reply: Answer) => void = () => undefined;
    const inflight = startWait(
      () =>
        new Promise<Answer>((resolve) => {
          answer = resolve;
        }),
    );
    await vi.advanceTimersByTimeAsync(5000);
    expect(inflight.countPolls()).toBe(1);
    inflight.stop.abort();
    answer({ body: { status: "done", connection: CONNECTION } });
    expect(await inflight.last).toEqual({ kind: "done", connection: CONNECTION });
    expect(inflight.steps).toEqual([]);
  });
});
