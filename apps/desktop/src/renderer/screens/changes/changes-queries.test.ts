/**
 * Tests the Changes surface's read limit, `createReadLimit`, and the check
 * that a held File Diff may be older than the list, `isFileDiffBehind`.
 */
import { describe, expect, it, vi } from "vitest";
import { createReadLimit, isFileDiffBehind, type ReadFileDiff } from "./changes-queries";

/** Returns a task that runs until `release` is called, and the call that releases it. */
const holdTask = () => {
  let release = (): void => undefined;
  const done = new Promise<string>((resolve) => {
    release = () => {
      resolve("done");
    };
  });
  return { task: () => done, release };
};

describe("createReadLimit", () => {
  it("runs at most its limit at once, and starts a waiting task when one ends", async () => {
    const limit = createReadLimit(2);
    const first = holdTask();
    const second = holdTask();
    const third = vi.fn(() => Promise.resolve("third"));
    const running = [
      limit(first.task, new AbortController().signal),
      limit(second.task, new AbortController().signal),
    ];
    const waiting = limit(third, new AbortController().signal);
    await Promise.resolve();
    expect(third).not.toHaveBeenCalled();
    first.release();
    expect(await waiting).toBe("third");
    second.release();
    expect(await Promise.all(running)).toEqual(["done", "done"]);
  });

  it("drops a waiting task whose signal aborts, without ever starting it", async () => {
    const limit = createReadLimit(1);
    const first = holdTask();
    const running = limit(first.task, new AbortController().signal);
    const aborted = new AbortController();
    const dropped = vi.fn(() => Promise.resolve("never"));
    const waiting = limit(dropped, aborted.signal);
    const after = vi.fn(() => Promise.resolve("after"));
    const next = limit(after, new AbortController().signal);

    aborted.abort(new Error("The file left the screen."));
    await expect(waiting).rejects.toThrow("The file left the screen.");
    first.release();
    await running;
    expect(await next).toBe("after");
    expect(dropped).not.toHaveBeenCalled();
  });

  it("refuses a task whose signal has already aborted", async () => {
    const limit = createReadLimit(1);
    const first = holdTask();
    void limit(first.task, new AbortController().signal);
    const aborted = new AbortController();
    aborted.abort(new Error("Gone."));
    const task = vi.fn(() => Promise.resolve("never"));
    await expect(limit(task, aborted.signal)).rejects.toThrow("Gone.");
    first.release();
    expect(task).not.toHaveBeenCalled();
  });
});

describe("createReadLimit's turns", () => {
  it("passes an ended turn straight to the waiting call, so a new call cannot take it", async () => {
    const limit = createReadLimit(1);
    const first = holdTask();
    const running = limit(first.task, new AbortController().signal);
    const waited = vi.fn(() => Promise.resolve("waited"));
    const waiting = limit(waited, new AbortController().signal);
    first.release();
    await running;
    // A call made now, before the waiting call has run, waits behind it.
    const late = vi.fn(() => Promise.resolve("late"));
    const lateResult = limit(late, new AbortController().signal);
    expect(await waiting).toBe("waited");
    expect(await lateResult).toBe("late");
    expect(waited.mock.invocationCallOrder[0]!).toBeLessThan(late.mock.invocationCallOrder[0]!);
  });
});

describe("isFileDiffBehind", () => {
  const diff = { revision: "r1", requestedAt: 100 } as ReadFileDiff;

  it("is behind when it was asked for before the list and the list names another revision or none", () => {
    expect(isFileDiffBehind(diff, { revision: "r2" }, 200)).toBe(true);
    expect(isFileDiffBehind(diff, { revision: null }, 200)).toBe(true);
    expect(isFileDiffBehind(diff, {}, 200)).toBe(true);
  });

  it("is current when the revisions agree, or when it was asked for after the list", () => {
    expect(isFileDiffBehind(diff, { revision: "r1" }, 200)).toBe(false);
    expect(isFileDiffBehind(diff, { revision: "r2" }, 100)).toBe(false);
    expect(isFileDiffBehind(diff, { revision: "r2" }, 50)).toBe(false);
  });
});
