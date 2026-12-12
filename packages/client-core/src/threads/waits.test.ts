/**
 * Tests the accounting of the time an agent sat parked on a Request:
 * `trackWaits`, `endWaits`, `measureWorkTime` and `findWorkClockStart`.
 * Times are seconds after 09:00.
 */
import { describe, expect, it } from "vitest";
import type { OpenRequest, TranscriptRow } from "@hercule/contract";
import {
  endWaits,
  findParkedSince,
  findWorkClockStart,
  measureWorkTime,
  trackWaits,
  type Wait,
} from "./waits";

type HarnessEvent = TranscriptRow["event"];

const START = Date.parse("2026-09-30T09:00:00.000Z");
const STARTED_AT = new Date(START).toISOString();
const at = (seconds: number): number => START + seconds * 1000;
const buildInstant = (seconds: number): string => new Date(at(seconds)).toISOString();
const wait = (from: number, to: number | null): Wait => ({
  from: at(from),
  to: to === null ? null : at(to),
});

const APPROVAL: OpenRequest = {
  requestId: "r1",
  itemId: "c1",
  kind: "command_approval",
  decisions: ["allow", "deny"],
  detail: { command: "rm -rf build" },
};

const buildOpened = (
  seconds: number,
  request: OpenRequest,
): Extract<HarnessEvent, { _tag: "request.opened" }> => ({
  _tag: "request.opened",
  eventId: `open-${request.requestId}-${seconds}`,
  sessionId: "s1",
  at: buildInstant(seconds),
  request,
});

const buildResolved = (
  seconds: number,
  requestId: string,
): Extract<HarnessEvent, { _tag: "request.resolved" }> => ({
  _tag: "request.resolved",
  eventId: `resolve-${requestId}-${seconds}`,
  sessionId: "s1",
  at: buildInstant(seconds),
  requestId,
  decision: "allow",
});

describe("measureWorkTime", () => {
  it("leaves out every waited part of the time, counting overlapping waits once", () => {
    expect(measureWorkTime(STARTED_AT, at(100), [])).toBe(100_000);
    expect(measureWorkTime(STARTED_AT, at(100), [wait(4, 94)])).toBe(10_000);
    // 2-30 and 10-40 overlap into one wait of 38s; 45-55 adds 10s.
    expect(measureWorkTime(STARTED_AT, at(60), [wait(45, 55), wait(2, 30), wait(10, 40)])).toBe(
      12_000,
    );
    // One wait inside another counts once.
    expect(measureWorkTime(STARTED_AT, at(60), [wait(10, 50), wait(20, 30)])).toBe(20_000);
  });

  it("runs an open wait to the end, so a live count stands still while the agent is parked", () => {
    const parked = [wait(4, null)];
    expect(measureWorkTime(STARTED_AT, at(5), parked)).toBe(4_000);
    expect(measureWorkTime(STARTED_AT, at(500), parked)).toBe(4_000);
  });

  it("counts only the part of a wait inside the time, and never goes below zero", () => {
    // A wait before the start, and one past the end.
    expect(measureWorkTime(STARTED_AT, at(20), [wait(-10, 5), wait(15, 40)])).toBe(10_000);
    // A resolve row whose time is earlier than its open: no wait at all.
    expect(measureWorkTime(STARTED_AT, at(20), [wait(10, 8)])).toBe(20_000);
    // An end before the start.
    expect(measureWorkTime(STARTED_AT, at(-5), [])).toBe(0);
  });
});

describe("findWorkClockStart", () => {
  it("moves the start later by the time ended waits took, so the clock reads the work time", () => {
    expect(findWorkClockStart(STARTED_AT, [])).toBe(STARTED_AT);
    expect(findWorkClockStart(STARTED_AT, [wait(4, 94.4)])).toBe(buildInstant(90.4));
    expect(findWorkClockStart(STARTED_AT, [wait(2, 30), wait(10, 40)])).toBe(buildInstant(38));
    // An open wait stops the clock; only the ended ones move its start.
    expect(findWorkClockStart(STARTED_AT, [wait(4, 14), wait(20, null)])).toBe(buildInstant(10));
  });
});

describe("findParkedSince", () => {
  it("returns the start of the earliest open wait, or null when every wait has ended", () => {
    expect(findParkedSince([])).toBeNull();
    expect(findParkedSince([wait(4, 94)])).toBeNull();
    expect(findParkedSince([wait(4, 94), wait(120, null), wait(110, null)])).toBe(at(110));
  });
});

describe("trackWaits", () => {
  it("opens a wait per parked Request, ends it at its resolve, and ignores a resolve with no open", () => {
    const waits = trackWaits();
    const first = waits.open(buildOpened(4, APPROVAL));
    expect(first).toEqual({ from: at(4), to: null });
    // The same Request reported again starts no second wait.
    expect(waits.open(buildOpened(5, APPROVAL))).toBeUndefined();
    waits.resolve(buildResolved(94, "ghost"));
    expect(first).toEqual({ from: at(4), to: null });
    waits.resolve(buildResolved(94, "r1"));
    expect(first).toEqual({ from: at(4), to: at(94) });
  });

  it("starts no wait for an async question, because its agent keeps working", () => {
    const question: OpenRequest = {
      requestId: "q1",
      itemId: "a1",
      kind: "question",
      async: true,
      detail: {
        questions: [
          {
            question: "Which storage should drafts use?",
            header: "Question",
            options: [{ label: "localStorage" }],
            multiSelect: false,
          },
        ],
      },
    };
    expect(trackWaits().open(buildOpened(4, question))).toBeUndefined();
  });

  it("ends the open waits of a turn at the turn's end, and keeps the ends already known", () => {
    const open = { from: at(4), to: null };
    const ended = { from: at(1), to: at(2) };
    endWaits([open, ended], buildInstant(50));
    expect([open, ended]).toEqual([
      { from: at(4), to: at(50) },
      { from: at(1), to: at(2) },
    ]);
  });
});
