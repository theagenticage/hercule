/**
 * Tests `isSessionUnread` and `decideMarkSeenThrough`, which compare when a
 * session's agent last ended a turn with how far the user has seen it.
 */
import { describe, expect, it } from "vitest";
import { decideMarkSeenThrough, isSessionUnread } from "./unread";
import { buildSession } from "./workspaces.testing";

const CREATED = "2026-09-10T09:00:00.000Z";
const EARLY = "2026-09-10T09:05:00.000Z";
const LATE = "2026-09-10T09:10:00.000Z";

describe("isSessionUnread", () => {
  it("is true when the last turn ended after the user saw the session", () => {
    expect(
      isSessionUnread(buildSession({ id: "s", seenThroughAt: EARLY, lastTurnEndedAt: LATE })),
    ).toBe(true);
  });

  it("is false when the user saw through the turn's end, or later", () => {
    expect(
      isSessionUnread(buildSession({ id: "s", seenThroughAt: LATE, lastTurnEndedAt: LATE })),
    ).toBe(false);
    expect(
      isSessionUnread(buildSession({ id: "s", seenThroughAt: LATE, lastTurnEndedAt: EARLY })),
    ).toBe(false);
  });

  it("is false for a session no turn has ended in", () => {
    expect(isSessionUnread(buildSession({ id: "s", seenThroughAt: EARLY }))).toBe(false);
  });

  it("is false for a session the user never saw, however many turns it ended", () => {
    expect(isSessionUnread(buildSession({ id: "s", lastTurnEndedAt: LATE }))).toBe(false);
  });

  it("compares the times, not the text, so two spellings of one instant are equal", () => {
    const session = buildSession({
      id: "s",
      seenThroughAt: "2026-09-10T09:05:00.000Z",
      lastTurnEndedAt: "2026-09-10T11:05:00.000+02:00",
    });
    expect(isSessionUnread(session)).toBe(false);
  });

  it("stays true while the session works or waits", () => {
    for (const status of ["busy", "queued", "idle"] as const) {
      expect(
        isSessionUnread(
          buildSession({ id: "s", status, seenThroughAt: EARLY, lastTurnEndedAt: LATE }),
        ),
      ).toBe(true);
    }
  });
});

describe("decideMarkSeenThrough", () => {
  it("returns the end of the latest turn when the session was never seen", () => {
    expect(
      decideMarkSeenThrough(buildSession({ id: "s", createdAt: CREATED, lastTurnEndedAt: LATE })),
    ).toBe(LATE);
  });

  it("returns the creation time when the session was never seen and has no turn", () => {
    expect(decideMarkSeenThrough(buildSession({ id: "s", createdAt: CREATED }))).toBe(CREATED);
  });

  it("returns the creation time when a clock step put the turn end before it", () => {
    expect(
      decideMarkSeenThrough(buildSession({ id: "s", createdAt: LATE, lastTurnEndedAt: CREATED })),
    ).toBe(LATE);
  });

  it("returns the end of the latest turn when the user saw only an earlier part", () => {
    expect(
      decideMarkSeenThrough(
        buildSession({ id: "s", createdAt: CREATED, seenThroughAt: EARLY, lastTurnEndedAt: LATE }),
      ),
    ).toBe(LATE);
  });

  it("returns null when the user has seen through the latest turn, so nothing is written", () => {
    expect(
      decideMarkSeenThrough(
        buildSession({ id: "s", createdAt: CREATED, seenThroughAt: LATE, lastTurnEndedAt: LATE }),
      ),
    ).toBeNull();
    expect(
      decideMarkSeenThrough(buildSession({ id: "s", createdAt: CREATED, seenThroughAt: CREATED })),
    ).toBeNull();
  });
});
