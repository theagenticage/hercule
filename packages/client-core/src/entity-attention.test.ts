/**
 * Tests when a screen reports attention: at once and every 45 seconds while
 * the page can be seen, at once again when it is shown, never while it is
 * hidden, and never after it stops.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HerculeClient } from "./client";
import { startAttentionReports, type PageVisibility } from "./entity-attention";

/** Builds a client whose reports are recorded, and fail as `fails` says. */
const buildClient = (fails = false) => {
  const reportAttention = vi.fn(() =>
    fails ? Promise.reject(new Error("offline")) : Promise.resolve({}),
  );
  return {
    client: { externalEntity: { reportAttention } } as unknown as HerculeClient,
    reportAttention,
  };
};

/** Builds a page whose visibility the test sets, telling whoever listens, as the browser does. */
const buildPage = (isVisible: boolean) => {
  let visible = isVisible;
  const listeners = new Set<() => void>();
  const visibility: PageVisibility = {
    isVisible: () => visible,
    subscribe: (onChange) => {
      listeners.add(onChange);
      return () => listeners.delete(onChange);
    },
  };
  const setVisible = (next: boolean): void => {
    visible = next;
    for (const listener of listeners) listener();
  };
  return { visibility, setVisible, listeners };
};

describe("startAttentionReports", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reports at once and every 45 seconds, and stops when asked", () => {
    const { client, reportAttention } = buildClient();
    const { visibility, listeners } = buildPage(true);

    const stop = startAttentionReports(client, { kind: "thread", id: "t" }, visibility);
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
    expect(listeners.size).toBe(0);
  });

  it("reports nothing while hidden, and at once and every 45 seconds once per showing", () => {
    const { client, reportAttention } = buildClient();
    const { visibility, setVisible } = buildPage(false);
    const counts: Array<number> = [];

    startAttentionReports(client, { kind: "task", id: "k" }, visibility);
    vi.advanceTimersByTime(5 * 60_000);
    counts.push(reportAttention.mock.calls.length);
    setVisible(true);
    setVisible(true);
    vi.advanceTimersByTime(45_000);
    counts.push(reportAttention.mock.calls.length);
    setVisible(false);
    vi.advanceTimersByTime(5 * 60_000);
    counts.push(reportAttention.mock.calls.length);
    setVisible(true);
    counts.push(reportAttention.mock.calls.length);

    expect(counts).toEqual([0, 2, 2, 3]);
  });

  it("drops a report that fails, and keeps reporting", async () => {
    const { client, reportAttention } = buildClient(true);
    const { visibility } = buildPage(true);

    const stop = startAttentionReports(client, { kind: "task", id: "k" }, visibility);
    vi.advanceTimersByTime(45_000);
    await Promise.resolve();
    stop();

    expect(reportAttention).toHaveBeenCalledTimes(2);
  });
});
