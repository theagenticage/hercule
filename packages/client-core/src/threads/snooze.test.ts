/** Tests the reading of a session's snooze against the clock. */
import type { OpenRequest, Session } from "@hercule/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ANTHROPIC_IDENTITY, buildProviderAccount } from "../providers.testing";
import type { GroupRow } from "./group-row";
import { prepareSessionPresentation } from "./session-presentation";
import { isRowSnoozed, isSessionSnoozed, listSnoozeChoices, nextSnoozeWakeAt } from "./snooze";
import {
  MOSS,
  OPS_PROJECT,
  PRIMARY,
  THREAD_3F1,
  WEBSHOP,
  WEBSHOP_PROJECT,
  buildSession,
} from "./workspaces.testing";

const CREATED = "2026-09-10T09:00:00.000Z";
const SNOOZED = "2026-09-10T10:00:00.000Z";
const NOW = Date.parse("2026-09-10T12:00:00.000Z");

describe("isSessionSnoozed", () => {
  it("is false for a session that was never snoozed", () => {
    expect(isSessionSnoozed(buildSession({ id: "s", createdAt: CREATED }), NOW)).toBe(false);
  });

  it("is true while a snooze until news has no end", () => {
    expect(
      isSessionSnoozed(
        buildSession({ id: "s", createdAt: CREATED, snoozedAt: SNOOZED, snoozeId: "call-1" }),
        NOW,
      ),
    ).toBe(true);
  });

  it("is true before the end of a snooze until a time", () => {
    expect(
      isSessionSnoozed(
        buildSession({
          id: "s",
          createdAt: CREATED,
          snoozedAt: SNOOZED,
          snoozeId: "call-1",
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
          snoozeId: "call-1",
          snoozedUntil: "2026-09-10T12:00:00.000Z",
        }),
        NOW,
      ),
    ).toBe(false);
  });
});

/** Returns the rows of `sessions`, the Threads of workspace "w-1" being one group. */
const describeRows = (sessions: readonly Session[]): readonly GroupRow[] =>
  prepareSessionPresentation({
    listedSessions: sessions,
    openSession: null,
    projects: [WEBSHOP_PROJECT, OPS_PROJECT],
    workspaces: [PRIMARY, THREAD_3F1],
    resources: [WEBSHOP],
    runners: [MOSS],
    accounts: [buildProviderAccount(ANTHROPIC_IDENTITY)],
  }).groupRows;

const grouped = (id: string, over: Partial<Session> = {}): Session =>
  buildSession({ id, createdAt: CREATED, workspaceId: "w-1", ...over });

describe("GroupRow.snooze", () => {
  it("is null for a row nobody snoozed", () => {
    expect(describeRows([grouped("a")])[0]!.snooze).toBeNull();
  });

  it("is the one member's snooze for a row of one session", () => {
    const until = "2026-09-10T18:00:00.000Z";
    const [row] = describeRows([
      grouped("a", { snoozedAt: SNOOZED, snoozeId: "call-1", snoozedUntil: until }),
    ]);

    expect(row!.snooze).toEqual({ until, at: SNOOZED });
  });

  it("is null while one counted member is awake", () => {
    const [row] = describeRows([
      grouped("a", { snoozedAt: SNOOZED, snoozeId: "call-1" }),
      grouped("b"),
    ]);

    expect(row!.snooze).toBeNull();
  });

  it("takes the earliest end, and ignores a Thread marked Done", () => {
    const [row] = describeRows([
      grouped("a", {
        snoozedAt: SNOOZED,
        snoozeId: "call-1",
        snoozedUntil: "2026-09-10T20:00:00.000Z",
      }),
      grouped("b", {
        snoozedAt: SNOOZED,
        snoozeId: "call-1",
        snoozedUntil: "2026-09-10T18:00:00.000Z",
      }),
      grouped("c", { done: { at: SNOOZED, by: "user" } }),
    ]);

    expect(row!.snooze).toEqual({ until: "2026-09-10T18:00:00.000Z", at: SNOOZED });
  });

  it("is null for members snoozed in separate calls, though both are snoozed", () => {
    const [row] = describeRows([
      grouped("a", { snoozedAt: SNOOZED, snoozeId: "call-1" }),
      grouped("b", { snoozedAt: SNOOZED, snoozeId: "call-2" }),
    ]);

    expect(row!.snooze).toBeNull();
  });

  it("has no end when every member snoozes until news, and an end when only one has it", () => {
    const [untilNews] = describeRows([
      grouped("a", { snoozedAt: SNOOZED, snoozeId: "call-1" }),
      grouped("b", { snoozedAt: SNOOZED, snoozeId: "call-1" }),
    ]);
    const [mixed] = describeRows([
      grouped("a", { snoozedAt: SNOOZED, snoozeId: "call-1" }),
      grouped("b", {
        snoozedAt: SNOOZED,
        snoozeId: "call-1",
        snoozedUntil: "2026-09-10T18:00:00.000Z",
      }),
    ]);

    expect(untilNews!.snooze!.until).toBeNull();
    expect(mixed!.snooze!.until).toBe("2026-09-10T18:00:00.000Z");
  });
});

describe("isRowSnoozed and nextSnoozeWakeAt", () => {
  const ask: OpenRequest = {
    requestId: "r-1",
    itemId: "tool-1",
    decisions: ["allow", "deny"],
    kind: "command_approval",
    detail: { command: "git push" },
  };
  const FUTURE = "2026-09-10T18:00:00.000Z";
  const row = (over: Partial<Session>): GroupRow =>
    describeRows([grouped("a", { snoozedAt: SNOOZED, snoozeId: "call-1", ...over })])[0]!;

  it("holds for a snooze until news and for one that has not ended", () => {
    expect(isRowSnoozed(row({}), NOW)).toBe(true);
    expect(isRowSnoozed(row({ snoozedUntil: FUTURE }), NOW)).toBe(true);
  });

  it("is over once the end passed", () => {
    expect(isRowSnoozed(row({ snoozedUntil: "2026-09-10T11:00:00.000Z" }), NOW)).toBe(false);
  });

  it("never holds for a row that waits on the user, nor for a done row", () => {
    expect(isRowSnoozed(row({ openRequests: [ask] }), NOW)).toBe(false);
    expect(isRowSnoozed(row({ done: { at: SNOOZED, by: "user" } }), NOW)).toBe(false);
  });

  it("names the earliest end still ahead, and none when no end is ahead", () => {
    const rows = [
      row({ snoozedUntil: "2026-09-10T11:00:00.000Z" }),
      row({ snoozedUntil: "2026-09-10T20:00:00.000Z" }),
      describeRows([
        grouped("b", {
          workspaceId: null,
          snoozedAt: SNOOZED,
          snoozeId: "call-1",
          snoozedUntil: FUTURE,
        }),
      ])[0]!,
      row({}),
    ];

    expect(nextSnoozeWakeAt(rows, NOW)).toBe(Date.parse(FUTURE));
    expect(nextSnoozeWakeAt([row({}), rows[0]!], NOW)).toBeNull();
    expect(nextSnoozeWakeAt([], NOW)).toBeNull();
  });

  it("leaves out a row that waits, whose snooze can no longer wake it", () => {
    expect(nextSnoozeWakeAt([row({ snoozedUntil: FUTURE, openRequests: [ask] })], NOW)).toBeNull();
  });
});

describe("listSnoozeChoices", () => {
  const originalTz = process.env.TZ;
  beforeEach(() => {
    process.env.TZ = "Europe/Amsterdam";
  });
  afterEach(() => {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  });

  /** Returns the choices at a local time as "id:YYYY-MM-DD HH:MM" strings, `news` bare. */
  const list = (...local: [number, number, number, number, number]): string[] => {
    const [year, month, day, hour, minute] = local;
    return listSnoozeChoices(new Date(year, month - 1, day, hour, minute)).map(({ id, until }) =>
      until === null
        ? id
        : `${id}:${String(until.getMonth() + 1)}-${String(until.getDate())} ${String(until.getHours())}:${String(until.getMinutes()).padStart(2, "0")}`,
    );
  };

  it("lists the six choices on a weekday morning, in order", () => {
    // Thursday 2026-09-10 09:30
    expect(list(2026, 9, 10, 9, 30)).toEqual([
      "news",
      "hour:9-10 10:30",
      "threeHours:9-10 12:30",
      "evening:9-10 18:00",
      "tomorrow:9-11 9:00",
      "nextWeek:9-14 9:00",
    ]);
  });

  it("leaves the evening out once 18:00 is under an hour away, or has passed", () => {
    expect(list(2026, 9, 10, 16, 59).map((choice) => choice.split(":")[0])).toContain("evening");
    expect(list(2026, 9, 10, 17, 1).map((choice) => choice.split(":")[0])).not.toContain("evening");
    expect(list(2026, 9, 10, 20, 0).map((choice) => choice.split(":")[0])).not.toContain("evening");
  });

  it("leaves a choice out when it ends in the same minute as an earlier one", () => {
    // In 3 hours is 18:00, as is the evening.
    expect(list(2026, 9, 10, 15, 0).map((choice) => choice.split(":")[0])).toEqual([
      "news",
      "hour",
      "threeHours",
      "tomorrow",
      "nextWeek",
    ]);
  });

  it("offers no next week on a Sunday, when it is tomorrow", () => {
    // Sunday 2026-09-13
    expect(list(2026, 9, 13, 10, 0).map((choice) => choice.split(":")[0])).toEqual([
      "news",
      "hour",
      "threeHours",
      "evening",
      "tomorrow",
    ]);
  });

  it("makes next week the Monday a week away on a Monday", () => {
    // Monday 2026-09-14
    expect(list(2026, 9, 14, 10, 0).at(-1)).toBe("nextWeek:9-21 9:00");
  });

  it("keeps 9:00 on the day a clock change makes it 23 or 25 hours away", () => {
    // Saturday 2026-03-28 10:00, a day before the clocks go forward.
    expect(list(2026, 3, 28, 10, 0)).toContain("tomorrow:3-29 9:00");
    // Saturday 2026-10-24 10:00, a day before the clocks go back.
    expect(list(2026, 10, 24, 10, 0)).toContain("tomorrow:10-25 9:00");
    // Wednesday 2026-03-25: Monday 3-30 is after the change.
    expect(list(2026, 3, 25, 10, 0).at(-1)).toBe("nextWeek:3-30 9:00");
  });
});
