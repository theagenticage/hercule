/**
 * Tests Account Usage on a real database: readings are ordered by the time
 * they were taken, and an active read is claimed at most every 15 minutes.
 */
import { describe, expect, it } from "vitest";
import { Effect, Layer, Logger } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";
import type { UsageReading } from "@hercule/protocol";
import { mintUuid, uuidToString, uuidFromString } from "../db";
import { buildAnnouncementRecorder, inTransaction, TestDatabase } from "../db/testing";
import { AccountUsage, AccountUsageLayer, type UsageOrigin } from "./index";

const NOW = "2026-10-31T12:00:00.000Z";

/** A report from a session whose process started with the current credential, as far as anyone knows. */
const SESSION: UsageOrigin = { source: "session", credentialSince: null };

const READ: UsageOrigin = { source: "read" };

/** Returns the instant `minutes` before or after `NOW` (negative is before). */
const minutesFromNow = (minutes: number): string =>
  new Date(Date.parse(NOW) + minutes * 60_000).toISOString();

type WindowReading = Extract<UsageReading, { kind: "window" }>;

const windowReading = (
  window: "five-hour" | "weekly",
  usedPercent: number,
  takenAt: string,
): WindowReading => ({ kind: "window", window, usedPercent, resetsAt: null, hit: false, takenAt });

const fiveHour = (usedPercent: number, takenAt: string) =>
  windowReading("five-hour", usedPercent, takenAt);

const weekly = (usedPercent: number, takenAt: string) =>
  windowReading("weekly", usedPercent, takenAt);

/** A window that limits only `scope` of the account. */
const scoped = (scope: string, reading: WindowReading): UsageReading => ({ ...reading, scope });

const credit = (remaining: number, takenAt: string): UsageReading => ({
  kind: "credit",
  remaining,
  limit: null,
  takenAt,
});

/** Runs an effect with the controller's clock held at `NOW` and returns it with the announcements and the log lines. */
const setup = () => {
  const logged: Array<{ readonly level: string; readonly message: string }> = [];
  const recorder = buildAnnouncementRecorder();
  const layer = AccountUsageLayer.pipe(
    Layer.provideMerge(recorder.listener),
    Layer.provideMerge(TestDatabase),
  );
  const run = <A, E>(effect: Effect.Effect<A, E, AccountUsage | SqlClient.SqlClient>) =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        return yield* effect;
      }).pipe(
        Effect.provide(layer),
        Effect.provide(
          Logger.layer([
            Logger.make<unknown, void>(({ logLevel, message }) => {
              logged.push({ level: logLevel, message: String(message) });
            }),
          ]),
        ),
        Effect.provide(TestClock.layer()),
      ),
    );
  return { run, announced: recorder.announced, logged };
};

/** Inserts a Provider Account row, which the usage tables reference, and returns its id. */
const addAccount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const id = mintUuid();
  yield* inTransaction(sql`
    INSERT INTO provider_accounts
      (id, provider_id, kind, label, default_harness_id, created_at, updated_at)
    VALUES (${id}, 'acme/acme', 'api-key', ${uuidToString(id)}, 'alpha/alpha', ${NOW}, ${NOW})
  `);
  return uuidToString(id);
});

const deleteAccount = (id: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    inTransaction(sql`DELETE FROM provider_accounts WHERE id = ${uuidFromString(id)}`),
  );

const countRows = (table: "account_usage_readings" | "account_usage_reads") =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql<{ readonly n: number }>`SELECT count(*) AS n FROM ${sql(table)}`,
      (rows) => rows[0]!.n,
    ),
  );

describe("recording readings", () => {
  const { run } = setup();

  it("orders by takenAt, deduplicates within a report, breaks ties by keeping stored, separates windows/scopes/credits, and sorts read/readAll", async () => {
    const outcome = await run(
      Effect.gen(function* () {
        const accountUsage = yield* AccountUsage;

        // Arrival order & same-timestamp tie-breaking.
        const id1 = yield* addAccount;
        yield* accountUsage.record(id1, [fiveHour(40, minutesFromNow(-10))], READ);
        const older = yield* accountUsage.record(id1, [fiveHour(10, minutesFromNow(-30))], READ);
        const sameTime = yield* accountUsage.record(
          id1,
          [fiveHour(55, minutesFromNow(-10))],
          SESSION,
        );
        const afterOlder = yield* accountUsage.read(id1);
        const newer = yield* accountUsage.record(id1, [fiveHour(60, minutesFromNow(-5))], SESSION);
        const afterNewer = yield* accountUsage.read(id1);

        // Multiple readings of the same window/scope in one report keep only the newest.
        const id2 = yield* addAccount;
        yield* accountUsage.record(
          id2,
          [
            fiveHour(10, minutesFromNow(-3)),
            fiveHour(30, minutesFromNow(-1)),
            fiveHour(20, minutesFromNow(-2)),
            scoped("gemini", weekly(30, minutesFromNow(-1))),
            scoped("gemini", weekly(20, minutesFromNow(-5))),
            scoped("claude", weekly(40, minutesFromNow(-5))),
          ],
          SESSION,
        );
        const deduped = yield* accountUsage.read(id2);

        // Windows, scopes, and credits are ordered independently and store one row per key.
        const id3 = yield* addAccount;
        yield* accountUsage.record(
          id3,
          [
            credit(5, minutesFromNow(-1)),
            weekly(70, minutesFromNow(-10)),
            scoped("gemini", weekly(80, minutesFromNow(-10))),
          ],
          READ,
        );
        yield* accountUsage.record(
          id3,
          [
            credit(9, minutesFromNow(-20)),
            fiveHour(20, NOW),
            weekly(30, minutesFromNow(-20)),
            scoped("gemini", weekly(90, minutesFromNow(-5))),
            scoped("claude", fiveHour(2, NOW)),
            scoped("claude", weekly(4, NOW)),
          ],
          SESSION,
        );
        const sorted = yield* accountUsage.read(id3);

        // Upsert keeps row count bounded to distinct (account, window, scope).
        const id4 = yield* addAccount;
        const rowsBeforeId4 = yield* countRows("account_usage_readings");
        for (const minutes of [-30, -20, -10]) {
          yield* accountUsage.record(
            id4,
            [
              weekly(1, minutesFromNow(minutes)),
              scoped("gemini", weekly(2, minutesFromNow(minutes))),
            ],
            SESSION,
          );
        }
        const rowsAddedForId4 = (yield* countRows("account_usage_readings")) - rowsBeforeId4;

        // readAll omits accounts with no readings and preserves window order.
        const none = yield* addAccount;
        const all = yield* accountUsage.readAll();

        return {
          older,
          sameTime,
          afterOlder,
          newer,
          afterNewer,
          deduped,
          sorted,
          rowsAddedForId4,
          all,
          id3,
          id4,
          none,
        };
      }),
    );

    expect(outcome.older).toBe(false);
    expect(outcome.sameTime).toBe(false);
    expect(outcome.afterOlder).toMatchObject([{ usedPercent: 40, source: "read" }]);
    expect(outcome.newer).toBe(true);
    expect(outcome.afterNewer).toMatchObject([{ usedPercent: 60, source: "session" }]);

    expect(outcome.deduped).toMatchObject([
      { window: "five-hour", usedPercent: 30, takenAt: minutesFromNow(-1) },
      { scope: "claude", usedPercent: 40 },
      { scope: "gemini", usedPercent: 30 },
    ]);

    expect(
      outcome.sorted.map((r) => (r.kind === "credit" ? "credit" : `${r.window}/${r.scope ?? ""}`)),
    ).toEqual([
      "five-hour/",
      "five-hour/claude",
      "weekly/",
      "weekly/claude",
      "weekly/gemini",
      "credit",
    ]);
    expect(outcome.sorted[2]).not.toHaveProperty("scope");
    expect(outcome.sorted[2]).toMatchObject({ usedPercent: 70, source: "read" });
    expect(outcome.sorted[4]).toMatchObject({
      usedPercent: 90,
      scope: "gemini",
      source: "session",
    });
    expect(outcome.sorted[5]).toMatchObject({ kind: "credit", remaining: 5, source: "read" });
    expect(outcome.rowsAddedForId4).toBe(2);

    expect(outcome.all.get(outcome.id3)?.length).toBe(6);
    expect(outcome.all.get(outcome.id4)?.length).toBe(2);
    expect(outcome.all.has(outcome.none)).toBe(false);
  });

  it("handles clock skew: keeps readings up to 5m ahead, drops readings >5m ahead with one warning, and never raises newest session report time", async () => {
    const { run, logged } = setup();
    const outcome = await run(
      Effect.gen(function* () {
        const accountUsage = yield* AccountUsage;
        const idEarly = yield* addAccount;
        // 3 minutes ahead is within skew; an older future reading (4m vs 3m) cannot replace a newer one.
        yield* accountUsage.record(idEarly, [fiveHour(40, minutesFromNow(4))], SESSION);
        const afterEarly = yield* accountUsage.read(idEarly);
        yield* TestClock.adjust(60_000);
        yield* accountUsage.record(idEarly, [fiveHour(30, minutesFromNow(3))], SESSION);
        const afterOlderFuture = yield* accountUsage.read(idEarly);
        yield* TestClock.adjust(4 * 60_000);
        yield* accountUsage.record(idEarly, [fiveHour(45, minutesFromNow(5))], READ);
        const afterReal = yield* accountUsage.read(idEarly);

        // A future session reading does not delay claimRead past 15m from controller's NOW.
        yield* TestClock.setTime(Date.parse(NOW));
        const idClaim = yield* addAccount;
        yield* accountUsage.record(idClaim, [fiveHour(40, minutesFromNow(4))], SESSION);
        yield* TestClock.adjust(15 * 60_000);
        const claimAfterFuture = yield* accountUsage.claimRead(idClaim);

        // Readings >5 minutes ahead are dropped with one warning naming the account.
        yield* TestClock.setTime(Date.parse(NOW));
        const idFar = yield* addAccount;
        yield* accountUsage.record(idFar, [fiveHour(40, minutesFromNow(-1))], READ);
        const farChanged = yield* accountUsage.record(
          idFar,
          [fiveHour(50, minutesFromNow(20)), weekly(60, minutesFromNow(30)), credit(1, NOW)],
          SESSION,
        );
        return {
          afterEarly,
          afterOlderFuture,
          afterReal,
          claimAfterFuture,
          idFar,
          farChanged,
          farReadings: yield* accountUsage.read(idFar),
        };
      }),
    );

    expect(outcome.afterEarly).toMatchObject([{ usedPercent: 40, takenAt: minutesFromNow(4) }]);
    expect(outcome.afterOlderFuture).toMatchObject([
      { usedPercent: 40, takenAt: minutesFromNow(4) },
    ]);
    expect(outcome.afterReal).toMatchObject([{ usedPercent: 45, takenAt: minutesFromNow(5) }]);
    expect(outcome.claimAfterFuture).toBe(true);
    expect(outcome.farChanged).toBe(true);
    expect(outcome.farReadings).toMatchObject([
      { kind: "window", window: "five-hour", usedPercent: 40 },
      { kind: "credit", remaining: 1 },
    ]);
    const warnings = logged.filter((line) => line.level === "Warn");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.message).toContain(outcome.idFar);
    expect(warnings[0]!.message).toContain("30 minutes ahead");
  });

  it("announces on change, throttles unchanged readings to every 5 minutes, and handles interleaved or 5-minute sources", async () => {
    const { run, announced } = setup();
    const outcome = await run(
      Effect.gen(function* () {
        const accountUsage = yield* AccountUsage;
        const id1 = yield* addAccount;
        yield* accountUsage.record(id1, [fiveHour(40, NOW)], READ);
        // Older reading is ignored and does not announce.
        yield* accountUsage.record(id1, [fiveHour(10, minutesFromNow(-5))], READ);
        const afterInitial = announced.length;

        // Newer reading of the same value within 5 minutes is stored without announcing.
        yield* TestClock.adjust(60_000);
        yield* accountUsage.record(id1, [fiveHour(40, minutesFromNow(1))], SESSION);
        const afterSameAt1m = announced.length;
        const storedAt1m = yield* accountUsage.read(id1);

        // Newer reading whose value changed announces immediately.
        yield* TestClock.adjust(60_000);
        yield* accountUsage.record(id1, [fiveHour(41, minutesFromNow(2))], SESSION);
        const afterChangedAt2m = announced.length;

        // Unchanged reading after >5 minutes announces.
        yield* TestClock.adjust(6 * 60_000);
        yield* accountUsage.record(id1, [fiveHour(41, minutesFromNow(8))], SESSION);
        const afterSameAt8m = announced.length;

        // Interleaved 2.5-minute unchanged reports announce every 5 minutes.
        yield* TestClock.setTime(Date.parse(NOW));
        const id2 = yield* addAccount;
        yield* accountUsage.record(id2, [fiveHour(40, NOW)], SESSION);
        const interleavedTimes: Array<number> = [0];
        for (let step = 1; step <= 8; step++) {
          yield* TestClock.adjust(150_000);
          const before = announced.length;
          yield* accountUsage.record(id2, [fiveHour(40, minutesFromNow(step * 2.5))], SESSION);
          if (announced.length > before) interleavedTimes.push(step * 2.5);
        }

        // Unchanged reports every 5 minutes announce each time.
        yield* TestClock.setTime(Date.parse(NOW));
        const id3 = yield* addAccount;
        yield* accountUsage.record(id3, [fiveHour(40, NOW)], SESSION);
        const beforePeriodic = announced.length;
        for (let step = 1; step <= 3; step++) {
          yield* TestClock.adjust(5 * 60_000);
          yield* accountUsage.record(id3, [fiveHour(40, minutesFromNow(step * 5))], SESSION);
        }
        const periodicCount = announced.length - beforePeriodic;

        return {
          id1,
          afterInitial,
          afterSameAt1m,
          storedAt1m,
          afterChangedAt2m,
          afterSameAt8m,
          interleavedTimes,
          periodicCount,
        };
      }),
    );

    expect(outcome.afterInitial).toBe(1);
    expect(announced[0]).toEqual({
      _tag: "record",
      topic: "provider",
      id: outcome.id1,
      kind: "updated",
    });
    expect(outcome.afterSameAt1m).toBe(1);
    expect(outcome.storedAt1m).toMatchObject([
      { usedPercent: 40, takenAt: minutesFromNow(1), source: "session" },
    ]);
    expect(outcome.afterChangedAt2m).toBe(2);
    expect(outcome.afterSameAt8m).toBe(3);
    expect(outcome.interleavedTimes).toEqual([0, 5, 10, 15, 20]);
    expect(outcome.periodicCount).toBe(3);
  });

  it("ignores readings for a deleted account and cascades deletions across readings and read bookkeeping", async () => {
    const outcome = await run(
      Effect.gen(function* () {
        const accountUsage = yield* AccountUsage;
        const id = yield* addAccount;
        yield* accountUsage.record(id, [fiveHour(40, NOW)], SESSION);
        yield* accountUsage.claimRead(id);
        yield* deleteAccount(id);
        const afterDelete = [
          yield* countRows("account_usage_readings"),
          yield* countRows("account_usage_reads"),
        ] as const;
        const changed = yield* accountUsage.record(id, [fiveHour(40, NOW)], SESSION);
        const rowsAfterRecord = yield* countRows("account_usage_readings");
        return { afterDelete, changed, rowsAfterRecord };
      }),
    );
    expect(outcome.afterDelete).toEqual([0, 0]);
    expect(outcome.changed).toBe(false);
    expect(outcome.rowsAfterRecord).toBe(0);
  });
});

describe("an endpoint read's whole answer", () => {
  const limitedCredit = (remaining: number, takenAt: string): UsageReading => ({
    kind: "credit",
    remaining,
    limit: 100,
    takenAt,
  });

  const answerAt = (takenAt: string): UsageOrigin => ({ source: "read", wholeAnswerAt: takenAt });

  it("removes omitted credit, windows, and scopes from prior endpoint reads and announces the account", async () => {
    const { run, announced } = setup();
    let before = 0;
    const outcome = await run(
      Effect.gen(function* () {
        const accountUsage = yield* AccountUsage;

        const idCredit = yield* addAccount;
        yield* accountUsage.record(
          idCredit,
          [limitedCredit(50, minutesFromNow(-20))],
          answerAt(minutesFromNow(-20)),
        );
        before = announced.length;
        yield* TestClock.adjust(60_000);
        const creditChanged = yield* accountUsage.record(idCredit, [], answerAt(minutesFromNow(1)));

        const idWin = yield* addAccount;
        yield* accountUsage.record(
          idWin,
          [
            fiveHour(40, minutesFromNow(-20)),
            weekly(20, minutesFromNow(-20)),
            scoped("gemini", weekly(20, minutesFromNow(-20))),
            scoped("claude", weekly(30, minutesFromNow(-20))),
          ],
          answerAt(minutesFromNow(-20)),
        );
        yield* accountUsage.record(
          idWin,
          [
            fiveHour(41, minutesFromNow(-5)),
            weekly(41, minutesFromNow(-5)),
            scoped("claude", weekly(31, minutesFromNow(-5))),
          ],
          answerAt(minutesFromNow(-5)),
        );

        return {
          idCredit,
          creditChanged,
          creditReadings: yield* accountUsage.read(idCredit),
          winReadings: yield* accountUsage.read(idWin),
        };
      }),
    );
    expect(outcome.creditChanged).toBe(true);
    expect(outcome.creditReadings).toEqual([]);
    expect(announced.slice(before)).toContainEqual({
      _tag: "record",
      topic: "provider",
      id: outcome.idCredit,
      kind: "updated",
    });
    expect(outcome.winReadings).toEqual([
      expect.objectContaining({ window: "five-hour", usedPercent: 41 }),
      expect.objectContaining({ window: "weekly", usedPercent: 41 }),
      expect.objectContaining({ window: "weekly", usedPercent: 31, scope: "claude" }),
    ]);
  });

  it("leaves session readings, non-whole reads, and readings newer than the whole answer untouched", async () => {
    const { run, announced } = setup();
    let beforeOlder = 0;
    const outcome = await run(
      Effect.gen(function* () {
        const accountUsage = yield* AccountUsage;

        // Session readings are untouched by later session reports and by empty whole answers.
        const idSession = yield* addAccount;
        yield* accountUsage.record(idSession, [fiveHour(40, minutesFromNow(-20))], SESSION);
        yield* accountUsage.record(idSession, [weekly(20, minutesFromNow(-15))], SESSION);
        yield* accountUsage.record(idSession, [fiveHour(45, minutesFromNow(-10))], SESSION);
        yield* accountUsage.record(idSession, [], answerAt(NOW));

        // Non-whole READ leaves prior windows alone.
        const idPlainRead = yield* addAccount;
        yield* accountUsage.record(idPlainRead, [fiveHour(40, minutesFromNow(-20))], READ);
        yield* accountUsage.record(idPlainRead, [weekly(20, minutesFromNow(-5))], READ);

        // Older whole answer does not remove a newer reading.
        const idNewer = yield* addAccount;
        yield* accountUsage.record(idNewer, [limitedCredit(50, minutesFromNow(-5))], answerAt(NOW));
        beforeOlder = announced.length;
        const olderChanged = yield* accountUsage.record(idNewer, [], answerAt(minutesFromNow(-30)));

        return {
          sessionReadings: yield* accountUsage.read(idSession),
          plainReadings: yield* accountUsage.read(idPlainRead),
          olderChanged,
          newerReadings: yield* accountUsage.read(idNewer),
        };
      }),
    );
    expect(outcome.sessionReadings).toMatchObject([
      { window: "five-hour", usedPercent: 45, source: "session" },
      { window: "weekly", usedPercent: 20, source: "session" },
    ]);
    expect(outcome.plainReadings).toMatchObject([{ window: "five-hour" }, { window: "weekly" }]);
    expect(outcome.olderChanged).toBe(false);
    expect(outcome.newerReadings).toMatchObject([{ kind: "credit", remaining: 50 }]);
    expect(announced.slice(beforeOlder)).toEqual([]);
  });
});

describe("clearing readings and credential replacement", () => {
  const { run } = setup();

  it("clears readings and makes the account immediately due even after a recent claim or session report", async () => {
    const result = await run(
      Effect.gen(function* () {
        const accountUsage = yield* AccountUsage;
        const id = yield* addAccount;
        const other = yield* addAccount;
        const sessionReported = yield* addAccount;

        yield* accountUsage.record(id, [fiveHour(40, NOW)], READ);
        yield* accountUsage.record(other, [fiveHour(50, NOW)], READ);
        yield* accountUsage.record(sessionReported, [fiveHour(40, minutesFromNow(-5))], SESSION);

        const claimed = yield* accountUsage.claimRead(id);
        yield* accountUsage.claimRead(other);
        const beforeSessionClear = yield* accountUsage.claimRead(sessionReported);

        yield* accountUsage.clear(id);
        yield* accountUsage.clear(sessionReported);

        return {
          claimed,
          cleared: yield* accountUsage.read(id),
          untouched: yield* accountUsage.read(other),
          dueAfterClear: yield* accountUsage.listDueAccounts([id, other]),
          claimedAgain: yield* accountUsage.claimRead(id),
          claimedAgainTwice: yield* accountUsage.claimRead(id),
          claimedOtherAgain: yield* accountUsage.claimRead(other),
          beforeSessionClear,
          afterSessionClear: yield* accountUsage.claimRead(sessionReported),
          ids: { id, other },
        };
      }),
    );

    expect(result.claimed).toBe(true);
    expect(result.cleared).toEqual([]);
    expect(result.untouched).toHaveLength(1);
    expect(result.dueAfterClear).toEqual([result.ids.id]);
    expect(result.claimedAgain).toBe(true);
    expect(result.claimedAgainTwice).toBe(false);
    expect(result.claimedOtherAgain).toBe(false);
    expect(result.beforeSessionClear).toBe(false);
    expect(result.afterSessionClear).toBe(true);
  });

  it("drops stale or unknown-start session reports after credential replacement, keeping new sessions, untouched accounts, and active reads", async () => {
    const outcome = await run(
      Effect.gen(function* () {
        const accountUsage = yield* AccountUsage;
        const replaced = yield* addAccount;
        const untouched = yield* addAccount;
        const readTarget = yield* addAccount;
        const oldProcess = minutesFromNow(-30);

        yield* accountUsage.clear(replaced);
        yield* accountUsage.clear(readTarget);
        yield* TestClock.adjust(60_000);

        const fromOld = yield* accountUsage.record(replaced, [fiveHour(70, minutesFromNow(1))], {
          source: "session",
          credentialSince: oldProcess,
        });
        const fromUnknown = yield* accountUsage.record(
          replaced,
          [fiveHour(70, minutesFromNow(1))],
          { source: "session", credentialSince: null },
        );
        const afterDropped = yield* accountUsage.read(replaced);

        const fromNew = yield* accountUsage.record(replaced, [fiveHour(10, minutesFromNow(1))], {
          source: "session",
          credentialSince: minutesFromNow(1),
        });
        yield* accountUsage.record(untouched, [fiveHour(20, minutesFromNow(1))], {
          source: "session",
          credentialSince: null,
        });
        yield* accountUsage.record(readTarget, [fiveHour(70, minutesFromNow(1))], READ);

        return {
          fromOld,
          fromUnknown,
          afterDropped,
          fromNew,
          afterNew: yield* accountUsage.read(replaced),
          untouched: yield* accountUsage.read(untouched),
          readTarget: yield* accountUsage.read(readTarget),
        };
      }),
    );

    expect(outcome.fromOld).toBe(false);
    expect(outcome.fromUnknown).toBe(false);
    expect(outcome.afterDropped).toEqual([]);
    expect(outcome.fromNew).toBe(true);
    expect(outcome.afterNew).toMatchObject([{ usedPercent: 10, source: "session" }]);
    expect(outcome.untouched).toHaveLength(1);
    expect(outcome.readTarget).toHaveLength(1);
  });
});

describe("listing due accounts and claiming active reads", () => {
  const { run } = setup();

  it("enforces the 15-minute claim interval and lists due accounts in order without claiming", async () => {
    const outcome = await run(
      Effect.gen(function* () {
        const accountUsage = yield* AccountUsage;
        const fresh = yield* addAccount;
        const claimed = yield* addAccount;
        const reported = yield* addAccount;

        const firstClaim = yield* accountUsage.claimRead(claimed);
        yield* accountUsage.record(reported, [fiveHour(40, minutesFromNow(-5))], SESSION);

        const due = yield* accountUsage.listDueAccounts([reported, claimed, fresh]);
        const dueAgain = yield* accountUsage.listDueAccounts([fresh]);

        yield* TestClock.adjust(15 * 60_000 - 1);
        const justBefore = yield* accountUsage.claimRead(claimed);
        yield* TestClock.adjust(1);
        const laterDue = yield* accountUsage.listDueAccounts([reported, claimed, fresh]);
        const atInterval = yield* accountUsage.claimRead(claimed);
        const straightAfter = yield* accountUsage.claimRead(claimed);

        return {
          firstClaim,
          due,
          dueAgain,
          justBefore,
          laterDue,
          atInterval,
          straightAfter,
          ids: { fresh, claimed, reported },
        };
      }),
    );

    expect(outcome.firstClaim).toBe(true);
    expect(outcome.due).toEqual([outcome.ids.fresh]);
    expect(outcome.dueAgain).toEqual([outcome.ids.fresh]);
    expect(outcome.justBefore).toBe(false);
    expect(outcome.laterDue).toEqual([
      outcome.ids.reported,
      outcome.ids.claimed,
      outcome.ids.fresh,
    ]);
    expect(outcome.atInterval).toBe(true);
    expect(outcome.straightAfter).toBe(false);
  });

  it("respects recent session reports, active reads, late old session reports, newest takenAt, and deleted accounts when claiming", async () => {
    const outcome = await run(
      Effect.gen(function* () {
        const accountUsage = yield* AccountUsage;

        const recentSession = yield* addAccount;
        yield* accountUsage.record(recentSession, [fiveHour(40, minutesFromNow(-5))], SESSION);

        const activeRead = yield* addAccount;
        yield* accountUsage.record(activeRead, [fiveHour(40, minutesFromNow(-5))], READ);

        const oldSession = yield* addAccount;
        yield* accountUsage.record(oldSession, [fiveHour(40, minutesFromNow(-20))], SESSION);

        const mixedSession = yield* addAccount;
        yield* accountUsage.record(mixedSession, [fiveHour(40, minutesFromNow(-5))], SESSION);
        yield* accountUsage.record(mixedSession, [weekly(10, minutesFromNow(-20))], SESSION);

        const deleted = yield* addAccount;
        yield* deleteAccount(deleted);

        return {
          recentSession: yield* accountUsage.claimRead(recentSession),
          activeRead: yield* accountUsage.claimRead(activeRead),
          oldSession: yield* accountUsage.claimRead(oldSession),
          mixedSession: yield* accountUsage.claimRead(mixedSession),
          deleted: yield* accountUsage.claimRead(deleted),
        };
      }),
    );

    expect(outcome).toEqual({
      recentSession: false,
      activeRead: true,
      oldSession: true,
      mixedSession: false,
      deleted: false,
    });
  });
});
