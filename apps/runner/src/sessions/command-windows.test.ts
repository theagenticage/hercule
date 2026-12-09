import type { HarnessEvent } from "@hercule/protocol";
import { describe, expect, it } from "vitest";
import type { StartMark } from "../edit-marks";
import { makeCommandWindows } from "./command-windows";

const A = "session-a";
const B = "session-b";
const JOINED_AT = 1n;

/** Builds a harness event from the fields the windows read. */
const buildEvent = (fields: object) => fields as unknown as HarnessEvent;

const itemStarted = (sessionId: string, itemId: string) =>
  buildEvent({ _tag: "item.started", sessionId, itemId, kind: "command_execution" });

const itemCompleted = (sessionId: string, itemId: string, status = "completed") =>
  buildEvent({ _tag: "item.completed", sessionId, itemId, kind: "command_execution", status });

const requestOpened = (sessionId: string, itemId: string, requestId: string) =>
  buildEvent({
    _tag: "request.opened",
    sessionId,
    request: { requestId, itemId, kind: "command_approval" },
  });

const requestResolved = (sessionId: string, requestId: string, decision = "accept") =>
  buildEvent({ _tag: "request.resolved", sessionId, requestId, decision });

const turnCompleted = (sessionId: string) =>
  buildEvent({ _tag: "turn.completed", sessionId, state: "completed" });

/**
 * Makes windows on a fake file clock. `setNow` sets what the next mark reads,
 * and `markStart` leaves a gate mark that the next read of marks takes.
 */
const makeWindows = () => {
  let now = 0n;
  const pending = new Map<string, Array<StartMark>>();
  const windows = makeCommandWindows({
    takeMark: () => now,
    takeStartMarks: (sessionId) => pending.get(sessionId)?.splice(0) ?? [],
  });
  const markStart = (
    sessionId: string,
    toolUseId: string,
    startNs: bigint,
    shellCommand?: string,
  ) =>
    pending.set(sessionId, [
      ...(pending.get(sessionId) ?? []),
      { toolUseId, startNs, shellCommand },
    ]);
  /** Lists the windows as the attribution rule reads them, as `[session, start, end]`. */
  const list = () =>
    windows
      .buildCommandWindows(new Map([A, B].map((id) => [id, { joinedAtNs: JOINED_AT }])))
      .map((window) => [window.sessionId, window.startNs, window.endNs]);
  const setNow = (next: bigint) => {
    now = next;
  };
  return { windows, markStart, list, setNow };
};

describe("the start", () => {
  it("uses the earliest gate mark, falls back to session join when missing, and keeps it on late marks", () => {
    {
      const { windows, markStart, list, setNow } = makeWindows();
      markStart(A, "c-1", 10n);
      windows.recordEvent(itemStarted(A, "c-1"));
      expect(list(), "started").toEqual([[A, 10n, undefined]]);
      setNow(20n);
      expect(windows.recordEvent(itemCompleted(A, "c-1")), "completed").toEqual({
        startWasUnknown: false,
      });
      expect(list(), "closed").toEqual([[A, 10n, 20n]]);
    }

    {
      const { markStart, list } = makeWindows();
      markStart(A, "c-1", 10n);
      markStart(A, "c-1", 15n);
      expect(list(), "ignores later mark").toEqual([[A, 10n, undefined]]);
      markStart(A, "c-1", 5n);
      expect(list(), "takes earlier mark").toEqual([[A, 5n, undefined]]);
    }

    {
      const { windows, markStart, list, setNow } = makeWindows();
      windows.recordEvent(itemStarted(A, "c-1"));
      setNow(20n);
      expect(windows.recordEvent(itemCompleted(A, "c-1")), "no mark").toEqual({
        startWasUnknown: true,
      });
      markStart(A, "c-1", 15n);
      expect(list(), "join time kept after late mark").toEqual([[A, JOINED_AT, 20n]]);
    }
  });
});

describe("a command that may import content", () => {
  /** Returns, for each window, its item's session and whether it may import content. */
  const listImports = (windows: ReturnType<typeof makeWindows>["windows"]) =>
    windows
      .buildCommandWindows(new Map([A, B].map((id) => [id, { joinedAtNs: JOINED_AT }])))
      .map((window) => [window.sessionId, window.mayImportContent]);

  it("marks its window from its gate's mark, through a Request, and from a mark read late", () => {
    const { windows, markStart, setNow } = makeWindows();
    markStart(A, "merge", 10n, "git merge origin/main");
    markStart(B, "edit", 10n, "sed -i s/a/b/ f");
    windows.recordEvent(requestOpened(A, "merge", "req-1"));
    setNow(20n);
    windows.recordAllow(A, "req-1");
    expect(listImports(windows)).toEqual([
      [A, true],
      [B, false],
    ]);
    setNow(30n);
    windows.recordEvent(itemCompleted(B, "pull"));
    markStart(B, "pull", 25n, "git pull");
    expect(listImports(windows)).toEqual([
      [A, true],
      [B, false],
      [B, true],
    ]);
  });
});

describe("a Request", () => {
  it("parks once until allowed or externally resolved, and never parks running items or processes", () => {
    // 1. Parks until allow, then starts at allow time and stays open after resolve.
    {
      const { windows, markStart, list, setNow } = makeWindows();
      markStart(A, "c-1", 10n);
      windows.recordEvent(itemStarted(A, "c-1"));
      windows.recordEvent(requestOpened(A, "c-1", "req-1"));
      expect(list(), "parked").toEqual([]);
      setNow(30n);
      windows.recordAllow(A, "req-1");
      markStart(A, "c-1", 40n);
      windows.recordEvent(requestResolved(A, "req-1"));
      expect(list(), "after allow + resolve").toEqual([[A, 30n, undefined]]);
    }

    // 2. Second request on already-allowed item does not re-park or move start.
    {
      const { windows, list, setNow } = makeWindows();
      windows.recordEvent(itemStarted(A, "c-1"));
      windows.recordEvent(requestOpened(A, "c-1", "req-1"));
      setNow(20n);
      windows.recordAllow(A, "req-1");
      windows.recordEvent(requestOpened(A, "c-1", "req-2"));
      setNow(40n);
      windows.recordAllow(A, "req-2");
      expect(list(), "second request").toEqual([[A, 20n, undefined]]);
    }

    // 3. Request on running item or item with running process parks nothing.
    {
      const { windows, markStart, list, setNow } = makeWindows();
      markStart(A, "c-1", 10n);
      windows.recordEvent(itemStarted(A, "c-1"));
      windows.recordRequestOnRunningItem(A, "req-stdin");
      windows.recordEvent(requestOpened(A, "c-1", "req-stdin"));
      setNow(30n);
      windows.recordAllow(A, "req-stdin");
      expect(list(), "running item").toEqual([[A, 10n, undefined]]);
    }
    {
      const { windows, markStart, list } = makeWindows();
      markStart(A, "c-1", 10n);
      list();
      windows.recordProcessStarted(A, "c-1");
      windows.recordEvent(requestOpened(A, "c-1", "req-1"));
      expect(list(), "running process").toEqual([[A, 10n, undefined]]);
    }

    // 4. Externally resolved request (runner did not answer) opens from gate mark.
    {
      const { windows, markStart, list } = makeWindows();
      windows.recordEvent(itemStarted(A, "c-1"));
      windows.recordEvent(requestOpened(A, "c-1", "req-1"));
      markStart(A, "c-1", 10n);
      windows.recordEvent(requestResolved(A, "req-1"));
      expect(list(), "externally resolved").toEqual([[A, 10n, undefined]]);
    }
  });

  it("forgets declined requests and orphan network-approval requests across all resolutions", () => {
    for (const [label, decision] of [
      ["allowed", undefined],
      ["resolved", "accept"],
      ["denied", "deny"],
      ["cancelled", "cancel"],
    ] as const) {
      const { windows, list, setNow } = makeWindows();
      windows.recordEvent(requestOpened(A, "c-1#network", "req-1"));
      if (decision === undefined) windows.recordAllow(A, "req-1");
      else windows.recordEvent(requestResolved(A, "req-1", decision));
      expect(list(), `orphan ${label}`).toEqual([]);
      expect(windows.hasClosedWindows(), `orphan closed ${label}`).toBe(false);
      windows.recordProcessStarted(A, "c-1#network");
      setNow(20n);
      windows.recordProcessEnded(A, "c-1#network");
      expect(list(), `orphan process ${label}`).toEqual([[A, JOINED_AT, 20n]]);
    }

    const { windows, markStart, list } = makeWindows();
    markStart(A, "c-1", 10n);
    windows.recordEvent(itemStarted(A, "c-1"));
    windows.recordEvent(requestOpened(A, "c-1", "req-1"));
    windows.recordEvent(requestResolved(A, "req-1", "deny"));
    expect(list(), "denied").toEqual([]);
    expect(windows.recordEvent(itemCompleted(A, "c-1", "failed"))).toEqual({
      startWasUnknown: false,
    });
    expect(list(), "failed after deny").toEqual([]);
    expect(windows.hasClosedWindows()).toBe(false);
  });
});

describe("the end", () => {
  it("ignores declined items and turn ends, and waits for both item and process in any order", () => {
    // 1. Declined item is forgotten.
    {
      const { windows, markStart, list } = makeWindows();
      markStart(A, "c-1", 10n);
      windows.recordEvent(itemStarted(A, "c-1"));
      windows.recordEvent(itemCompleted(A, "c-1", "declined"));
      expect(list(), "declined").toEqual([]);
    }

    // 2. Turn completion does not close a window before or after item start.
    for (const [label, started] of [
      ["before item start", false],
      ["after item start", true],
    ] as const) {
      const { windows, markStart, list, setNow } = makeWindows();
      markStart(A, "c-1", 10n);
      list();
      windows.recordEvent(turnCompleted(A));
      if (started) windows.recordEvent(itemStarted(A, "c-1"));
      windows.recordEvent(turnCompleted(A));
      expect(list(), `turn end ${label}`).toEqual([[A, 10n, undefined]]);
      setNow(40n);
      windows.recordEvent(itemCompleted(A, "c-1"));
      expect(list(), `item end ${label}`).toEqual([[A, 10n, 40n]]);
    }

    // 3. Waits for both item and process regardless of completion order.
    for (const [label, order] of [
      ["item first", ["item", "process"]],
      ["process first", ["process", "item"]],
    ] as const) {
      const { windows, markStart, list, setNow } = makeWindows();
      markStart(A, "c-1", 10n);
      windows.recordEvent(itemStarted(A, "c-1"));
      windows.recordProcessStarted(A, "c-1");
      const release = (hold: string) =>
        hold === "item"
          ? windows.recordEvent(itemCompleted(A, "c-1"))
          : windows.recordProcessEnded(A, "c-1");
      setNow(20n);
      release(order[0]);
      expect(list(), `first ${label}`).toEqual([[A, 10n, undefined]]);
      setNow(30n);
      release(order[1]);
      expect(list(), `second ${label}`).toEqual([[A, 10n, 30n]]);
    }

    // 4. Process starting after item completed reopens with original start; orphan process closes at process end.
    {
      const { windows, markStart, list, setNow } = makeWindows();
      markStart(A, "c-1", 10n);
      setNow(20n);
      windows.recordEvent(itemCompleted(A, "c-1"));
      windows.recordProcessStarted(A, "c-1");
      expect(list(), "reopened").toEqual([[A, 10n, undefined]]);
      setNow(30n);
      windows.recordProcessEnded(A, "c-1");
      expect(list(), "reopened closed").toEqual([[A, 10n, 30n]]);
    }
    {
      const { windows, list, setNow } = makeWindows();
      windows.recordProcessStarted(A, "c-1");
      expect(list(), "orphan process open").toEqual([[A, JOINED_AT, undefined]]);
      setNow(30n);
      windows.recordProcessEnded(A, "c-1");
      expect(list(), "orphan process closed").toEqual([[A, JOINED_AT, 30n]]);
    }
  });

  it("closes open windows on session exit and forgets all session state when dropped", () => {
    {
      const { windows, markStart, list, setNow } = makeWindows();
      markStart(A, "c-1", 10n);
      markStart(A, "c-2", 11n);
      markStart(B, "c-3", 12n);
      windows.recordEvent(requestOpened(A, "c-2", "req-2"));
      setNow(30n);
      windows.closeSessionWindows(A);
      expect(list(), "closeSessionWindows").toEqual([
        [A, 10n, 30n],
        [B, 12n, undefined],
      ]);
    }

    {
      const { windows, markStart, list } = makeWindows();
      markStart(A, "c-1", 10n);
      markStart(B, "c-3", 12n);
      list();
      windows.recordRequestOnRunningItem(A, "req-stdin");
      windows.forgetSessionWindows(A);
      windows.recordEvent(requestOpened(A, "c-4", "req-stdin"));
      windows.recordEvent(itemStarted(A, "c-4"));
      expect(list(), "forgetSessionWindows").toEqual([[B, 12n, undefined]]);
    }
  });
});

describe("forgetting", () => {
  it("forgets closed windows only after a subsequent listing starts, and never forgets open windows", () => {
    const { windows, markStart, list, setNow } = makeWindows();
    setNow(10n);
    windows.recordEvent(itemCompleted(A, "c-1"));
    expect(windows.hasClosedWindows()).toBe(true);
    const first = windows.startListing();
    setNow(20n);
    windows.recordEvent(itemCompleted(A, "c-2"));
    markStart(B, "c-open", 25n);
    windows.forgetWindowsClosedBefore(first);
    expect(list()).toEqual([
      [A, JOINED_AT, 20n],
      [B, 25n, undefined],
    ]);
    windows.forgetWindowsClosedBefore(windows.startListing());
    expect(windows.hasClosedWindows()).toBe(false);
    windows.forgetWindowsClosedBefore(Infinity);
    expect(list()).toEqual([[B, 25n, undefined]]);
  });
});
