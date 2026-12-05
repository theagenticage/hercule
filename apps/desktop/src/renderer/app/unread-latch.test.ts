import { describe, expect, it } from "vitest";
import { createUnreadLatch } from "./unread-latch";

describe("the unread latch", () => {
  it("latches nothing for a session whose transcript is not on screen, and keeps the open one's latch", () => {
    const latch = createUnreadLatch();
    const end = latch.startVisit("open");
    latch.latchUnread("open");
    expect(latch.latchUnread("background")).toBeNull();
    expect(latch.getSnapshot()).toBe("open");
    end();
  });

  it("lets only the latest mark release the latch", () => {
    const latch = createUnreadLatch();
    const end = latch.startVisit("open");
    const early = latch.latchUnread("open");
    const late = latch.latchUnread("open");
    latch.releaseUnreadLatch(early);
    expect(latch.getSnapshot()).toBe("open");
    latch.releaseUnreadLatch(late);
    expect(latch.getSnapshot()).toBeNull();
    end();
  });

  it("ends with the visit", () => {
    const latch = createUnreadLatch();
    const end = latch.startVisit("open");
    latch.latchUnread("open");
    end();
    expect(latch.getSnapshot()).toBeNull();
  });
});
