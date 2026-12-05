/** Tests the reading of a session's snooze against the clock. */
import { describe, expect, it } from "vitest";
import { isSessionSnoozed } from "./snooze";
import { buildSession } from "./workspaces.testing";

const CREATED = "2026-09-10T09:00:00.000Z";
const SNOOZED = "2026-09-10T10:00:00.000Z";
const NOW = Date.parse("2026-09-10T12:00:00.000Z");

describe("isSessionSnoozed", () => {
  it("is false for a session that was never snoozed", () => {
    expect(isSessionSnoozed(buildSession({ id: "s", createdAt: CREATED }), NOW)).toBe(false);
  });

  it("is true while a snooze until news has no end", () => {
    expect(
      isSessionSnoozed(buildSession({ id: "s", createdAt: CREATED, snoozedAt: SNOOZED }), NOW),
    ).toBe(true);
  });

  it("is true before the end of a snooze until a time", () => {
    expect(
      isSessionSnoozed(
        buildSession({
          id: "s",
          createdAt: CREATED,
          snoozedAt: SNOOZED,
          snoozedUntil: "2026-09-10T12:00:00.001Z",
        }),
        NOW,
      ),
    ).toBe(true);
  });

  it("is false from the moment the end is reached, though the controller still stores it", () => {
    expect(
      isSessionSnoozed(
        buildSession({
          id: "s",
          createdAt: CREATED,
          snoozedAt: SNOOZED,
          snoozedUntil: "2026-09-10T12:00:00.000Z",
        }),
        NOW,
      ),
    ).toBe(false);
  });
});
