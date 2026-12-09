/**
 * Tests `isSessionUnread` and `decideMarkSeenThrough`, which compare when a
 * session's agent last ended a turn with how far the user has seen it.
 */
import { describe, expect, it } from "vitest";
import { canMarkUnread, decideMarkSeenThrough, isSessionUnread } from "./unread";
import { buildSession } from "./workspaces.testing";

const CREATED = "2026-09-10T09:00:00.000Z";
const EARLY = "2026-09-10T09:05:00.000Z";
const LATE = "2026-09-10T09:10:00.000Z";

describe("unread", () => {
  it("checks isSessionUnread by comparing parsed timestamps across statuses and unseen states", () => {
    expect(
      isSessionUnread(buildSession({ id: "s", seenThroughAt: EARLY, lastTurnEndedAt: LATE })),
    ).toBe(true);
    expect(
      isSessionUnread(buildSession({ id: "s", seenThroughAt: LATE, lastTurnEndedAt: LATE })),
    ).toBe(false);
    expect(
      isSessionUnread(buildSession({ id: "s", seenThroughAt: LATE, lastTurnEndedAt: EARLY })),
    ).toBe(false);
    expect(isSessionUnread(buildSession({ id: "s", seenThroughAt: EARLY }))).toBe(false);
    expect(isSessionUnread(buildSession({ id: "s", lastTurnEndedAt: LATE }))).toBe(false);
    expect(
      isSessionUnread(
        buildSession({
          id: "s",
          seenThroughAt: "2026-09-10T09:05:00.000Z",
          lastTurnEndedAt: "2026-09-10T11:05:00.000+02:00",
        }),
      ),
    ).toBe(false);
    for (const status of ["busy", "queued", "idle"] as const) {
      expect(
        isSessionUnread(
          buildSession({ id: "s", status, seenThroughAt: EARLY, lastTurnEndedAt: LATE }),
        ),
        status,
      ).toBe(true);
    }
  });

  it("decides mark-seen-through timestamp or null when already caught up", () => {
    expect(
      decideMarkSeenThrough(buildSession({ id: "s", createdAt: CREATED, lastTurnEndedAt: LATE })),
    ).toBe(LATE);
    expect(decideMarkSeenThrough(buildSession({ id: "s", createdAt: CREATED }))).toBe(CREATED);
    expect(
      decideMarkSeenThrough(
        buildSession({ id: "s", createdAt: CREATED, seenThroughAt: EARLY, lastTurnEndedAt: LATE }),
      ),
    ).toBe(LATE);
    expect(
      decideMarkSeenThrough(
        buildSession({ id: "s", createdAt: CREATED, seenThroughAt: LATE, lastTurnEndedAt: LATE }),
      ),
    ).toBeNull();
    expect(
      decideMarkSeenThrough(buildSession({ id: "s", createdAt: CREATED, seenThroughAt: CREATED })),
    ).toBeNull();
  });

  it("determines canMarkUnread across seen, unseen, Done, already-unread, and 1ms boundary cases", () => {
    expect(
      canMarkUnread(
        buildSession({ id: "s", createdAt: CREATED, seenThroughAt: LATE, lastTurnEndedAt: LATE }),
      ),
    ).toBe(true);
    expect(
      canMarkUnread(buildSession({ id: "s", createdAt: CREATED, lastTurnEndedAt: LATE })),
    ).toBe(true);
    expect(
      canMarkUnread(
        buildSession({
          id: "s",
          createdAt: CREATED,
          seenThroughAt: "2026-09-10T09:00:00.001Z",
          lastTurnEndedAt: "2026-09-10T09:00:00.001Z",
        }),
      ),
    ).toBe(true);
    expect(
      canMarkUnread(buildSession({ id: "s", createdAt: CREATED, seenThroughAt: CREATED })),
    ).toBe(false);
    expect(
      canMarkUnread(
        buildSession({ id: "s", createdAt: CREATED, seenThroughAt: EARLY, lastTurnEndedAt: LATE }),
      ),
    ).toBe(false);
    expect(
      canMarkUnread(
        buildSession({
          id: "s",
          createdAt: CREATED,
          seenThroughAt: CREATED,
          lastTurnEndedAt: CREATED,
        }),
      ),
    ).toBe(false);
    expect(
      canMarkUnread(
        buildSession({
          id: "s",
          createdAt: CREATED,
          seenThroughAt: LATE,
          lastTurnEndedAt: LATE,
          done: { at: LATE, by: "user" },
        }),
      ),
    ).toBe(false);
  });
});
