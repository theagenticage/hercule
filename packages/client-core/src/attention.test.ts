/** Tests how a screen reports attention: at once, every 45 seconds, and never after it stops. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startAttentionReports } from "./attention";
import type { HerculeClient } from "./client";

/** Builds a client whose reports are recorded, and fail as `fails` says. */
const buildClient = (fails: boolean) => {
  const reportAttention = vi.fn(() =>
    fails ? Promise.reject(new Error("offline")) : Promise.resolve({}),
  );
  return {
    client: { externalEntity: { reportAttention } } as unknown as HerculeClient,
    reportAttention,
  };
};

describe("startAttentionReports", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reports at once and every 45 seconds, and stops when asked", () => {
    const { client, reportAttention } = buildClient(false);

    const stop = startAttentionReports(client, { kind: "thread", id: "t" });
    const atOnce = reportAttention.mock.calls.length;
    vi.advanceTimersByTime(44_999);
    const beforeRenewal = reportAttention.mock.calls.length;
    vi.advanceTimersByTime(1);
    const afterRenewal = reportAttention.mock.calls.length;
    stop();
    vi.advanceTimersByTime(10 * 60_000);

    expect([atOnce, beforeRenewal, afterRenewal, reportAttention.mock.calls.length]).toEqual([
      1, 1, 2, 2,
    ]);
    expect(reportAttention).toHaveBeenCalledWith({
      payload: { target: { kind: "thread", id: "t" } },
    });
  });

  it("drops a report that fails, and keeps reporting", async () => {
    const { client, reportAttention } = buildClient(true);

    const stop = startAttentionReports(client, { kind: "task", id: "k" });
    vi.advanceTimersByTime(45_000);
    await Promise.resolve();
    stop();

    expect(reportAttention).toHaveBeenCalledTimes(2);
  });
});
