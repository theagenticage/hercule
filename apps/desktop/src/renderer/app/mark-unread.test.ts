import { describe, expect, it } from "vitest";
import {
  isRewindAcknowledged,
  isUnreadVisitLatched,
  latchUnreadVisit,
  releaseUnreadVisit,
  startTranscriptVisit,
} from "./mark-unread";

describe("the visit latch", () => {
  it("latches nothing for a session whose transcript is not on screen", () => {
    expect(latchUnreadVisit("background")).toBeNull();
    expect(isUnreadVisitLatched("background")).toBe(false);
  });

  it("does not replace the open transcript's latch with a background one", () => {
    const end = startTranscriptVisit("open");
    const token = latchUnreadVisit("open");
    expect(latchUnreadVisit("background")).toBeNull();
    expect(isUnreadVisitLatched("open")).toBe(true);
    releaseUnreadVisit(token);
    end();
  });

  it("lets only the latest mark release the latch", () => {
    const end = startTranscriptVisit("open");
    const early = latchUnreadVisit("open");
    const late = latchUnreadVisit("open");
    releaseUnreadVisit(early);
    expect(isUnreadVisitLatched("open")).toBe(true);
    releaseUnreadVisit(late);
    expect(isUnreadVisitLatched("open")).toBe(false);
    end();
  });

  it("ends with the visit", () => {
    const end = startTranscriptVisit("open");
    latchUnreadVisit("open");
    end();
    expect(isUnreadVisitLatched("open")).toBe(false);
  });
});

describe("isRewindAcknowledged", () => {
  const REWIND = "2026-09-10T09:09:59.999Z";
  const OLD = "2026-09-10T09:10:00.000Z";
  const LATER = "2026-09-10T09:20:00.000Z";
  const EARLIER = "2026-09-10T09:00:00.000Z";

  it.each([
    ["a copy holding the rewind", { seenThroughAt: OLD }, REWIND, true],
    ["a copy still holding what the mark replaced", { seenThroughAt: OLD }, OLD, false],
    ["a copy older than what it held", { seenThroughAt: OLD }, EARLIER, false],
    ["a copy a seen write moved past what it held", { seenThroughAt: OLD }, LATER, true],
    ["a copy that held none and now holds a point", { seenThroughAt: undefined }, LATER, true],
    ["a copy that held none and still holds none", { seenThroughAt: undefined }, undefined, false],
    ["a record without data then, holding the rewind", null, REWIND, true],
    ["a record without data then, holding a later point", null, LATER, false],
    ["a record without data then, holding the old one", null, OLD, false],
  ] as const)("%s", (_name, before, copy, expected) => {
    expect(isRewindAcknowledged(REWIND, before, copy)).toBe(expected);
  });
});
