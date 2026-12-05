import { describe, expect, it } from "vitest";
import { createUnreadLatch } from "./unread-latch";

describe("the unread latch", () => {
  it("latches nothing for a session whose transcript is not on screen", () => {
    const latch = createUnreadLatch();
    expect(latch.latchUnread("background")).toBeNull();
    expect(latch.isUnreadLatched("background")).toBe(false);
  });

  it("does not replace the open transcript's latch with a background one", () => {
    const latch = createUnreadLatch();
    const end = latch.startVisit("open");
    const token = latch.latchUnread("open");
    expect(latch.latchUnread("background")).toBeNull();
    expect(latch.isUnreadLatched("open")).toBe(true);
    latch.releaseUnreadLatch(token);
    end();
  });

  it("lets only the latest mark release the latch", () => {
    const latch = createUnreadLatch();
    const end = latch.startVisit("open");
    const early = latch.latchUnread("open");
    const late = latch.latchUnread("open");
    latch.releaseUnreadLatch(early);
    expect(latch.isUnreadLatched("open")).toBe(true);
    latch.releaseUnreadLatch(late);
    expect(latch.isUnreadLatched("open")).toBe(false);
    end();
  });

  it("ends with the visit", () => {
    const latch = createUnreadLatch();
    const end = latch.startVisit("open");
    latch.latchUnread("open");
    end();
    expect(latch.isUnreadLatched("open")).toBe(false);
  });

  it("is not shared with another latch", () => {
    const first = createUnreadLatch();
    const second = createUnreadLatch();
    const end = first.startVisit("open");
    expect(second.latchUnread("open")).toBeNull();
    end();
  });
});
