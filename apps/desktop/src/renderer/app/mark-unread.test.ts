import { describe, expect, it } from "vitest";
import {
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
