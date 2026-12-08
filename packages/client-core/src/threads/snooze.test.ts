/** Tests the reading of a session's snooze against the clock. */
import type { OpenRequest, Session } from "@hercule/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ANTHROPIC_IDENTITY, buildProviderAccount } from "../providers.testing";
import type { GroupRow } from "./group-row";
import { prepareSessionPresentation } from "./session-presentation";
import { canSnoozeRow, isRowSnoozed, listSnoozeChoices, nextSnoozeWakeAt } from "./snooze";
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

describe("snooze", () => {
  it("derives GroupRow.snooze across single, multi-member, mixed-call, Done, and until-news groups", () => {
    const until = "2026-09-10T18:00:00.000Z";
    expect(describeRows([grouped("a")])[0]!.snooze).toBeNull();
    expect(
      describeRows([
        grouped("a", { snoozedAt: SNOOZED, snoozeId: "call-1", snoozedUntil: until }),
      ])[0]!.snooze,
    ).toEqual({ until, at: SNOOZED });
    expect(
      describeRows([grouped("a", { snoozedAt: SNOOZED, snoozeId: "call-1" }), grouped("b")])[0]!
        .snooze,
    ).toBeNull();
    expect(
      describeRows([
        grouped("a", { snoozedAt: SNOOZED, snoozeId: "call-1", snoozedUntil: until }),
        grouped("b", { snoozedAt: SNOOZED, snoozeId: "call-1", snoozedUntil: until }),
        grouped("c", { done: { at: SNOOZED, by: "user" } }),
      ])[0]!.snooze,
    ).toEqual({ until, at: SNOOZED });
    expect(
      describeRows([
        grouped("a", { snoozedAt: SNOOZED, snoozeId: "call-1" }),
        grouped("b", { snoozedAt: SNOOZED, snoozeId: "call-2" }),
      ])[0]!.snooze,
    ).toBeNull();
    expect(
      describeRows([
        grouped("a", { snoozedAt: SNOOZED, snoozeId: "call-1" }),
        grouped("b", { snoozedAt: SNOOZED, snoozeId: "call-1" }),
      ])[0]!.snooze!.until,
    ).toBeNull();
  });

  it("evaluates isRowSnoozed, canSnoozeRow, and nextSnoozeWakeAt against clock, waiting, and Done states", () => {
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

    expect(isRowSnoozed(row({}), NOW)).toBe(true);
    expect(isRowSnoozed(row({ snoozedUntil: FUTURE }), NOW)).toBe(true);
    expect(isRowSnoozed(row({ snoozedUntil: "2026-09-10T11:00:00.000Z" }), NOW)).toBe(false);
    expect(isRowSnoozed(row({ openRequests: [ask] }), NOW)).toBe(false);
    expect(isRowSnoozed(row({ done: { at: SNOOZED, by: "user" } }), NOW)).toBe(false);

    expect(canSnoozeRow(row({}))).toBe(true);
    expect(canSnoozeRow(row({ openRequests: [ask] }))).toBe(false);
    expect(canSnoozeRow(row({ done: { at: SNOOZED, by: "user" } }))).toBe(false);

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
    expect(nextSnoozeWakeAt([row({ snoozedUntil: FUTURE, openRequests: [ask] })], NOW)).toBeNull();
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

    const list = (...local: [number, number, number, number, number]): string[] => {
      const [year, month, day, hour, minute] = local;
      return listSnoozeChoices(new Date(year, month - 1, day, hour, minute)).map(({ id, until }) =>
        until === null
          ? id
          : `${id}:${String(until.getMonth() + 1)}-${String(until.getDate())} ${String(until.getHours())}:${String(until.getMinutes()).padStart(2, "0")}`,
      );
    };

    it("lists snooze choices across times of day, deduplication, weekends, Mondays, and DST transitions", () => {
      // Thursday 2026-09-10 09:30
      expect(list(2026, 9, 10, 9, 30)).toEqual([
        "news",
        "hour:9-10 10:30",
        "threeHours:9-10 12:30",
        "evening:9-10 18:00",
        "tomorrow:9-11 9:00",
        "nextWeek:9-14 9:00",
      ]);

      // Evening cutoff & deduplication with threeHours at 15:00
      expect(list(2026, 9, 10, 16, 59).map((c) => c.split(":")[0])).toContain("evening");
      expect(list(2026, 9, 10, 17, 1).map((c) => c.split(":")[0])).not.toContain("evening");
      expect(list(2026, 9, 10, 20, 0).map((c) => c.split(":")[0])).not.toContain("evening");
      expect(list(2026, 9, 10, 15, 0).map((c) => c.split(":")[0])).toEqual([
        "news",
        "hour",
        "threeHours",
        "tomorrow",
        "nextWeek",
      ]);

      // Sunday omits nextWeek; Monday targets next Monday
      expect(list(2026, 9, 13, 10, 0).map((c) => c.split(":")[0])).toEqual([
        "news",
        "hour",
        "threeHours",
        "evening",
        "tomorrow",
      ]);
      expect(list(2026, 9, 14, 10, 0).at(-1)).toBe("nextWeek:9-21 9:00");

      // DST forward & backward keep 9:00 local time
      expect(list(2026, 3, 28, 10, 0)).toContain("tomorrow:3-29 9:00");
      expect(list(2026, 10, 24, 10, 0)).toContain("tomorrow:10-25 9:00");
      expect(list(2026, 3, 25, 10, 0).at(-1)).toBe("nextWeek:3-30 9:00");
    });
  });
});
