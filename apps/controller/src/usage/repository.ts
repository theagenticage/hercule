/**
 * The rows of Account Usage: the latest reading per usage window and scope,
 * and the credit, of each Provider Account, and the bookkeeping that limits active reads. Every
 * write here is an upsert guarded in SQL, so two writers racing each other
 * cannot leave an older reading in place of a newer one.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type { AccountUsageReading, AccountUsageSource } from "@hercule/contract";
import { UsageReading } from "@hercule/protocol";
import { uuidFromString, uuidToString } from "../db";

const READING_ORDER = ["five-hour", "weekly", "monthly", "credit"] as const;

/**
 * What names a reading among an account's readings: its window, or `credit`,
 * and its scope. `scope` is `''` for a window of the whole account and for the
 * credit, as the table stores it (see 0138-account-usage-scope.ts).
 */
export interface ReadingIdentity {
  readonly reading: (typeof READING_ORDER)[number];
  readonly scope: string;
}

/** Returns what names a reading among an account's readings (see {@link ReadingIdentity}). */
export const identifyReading = (reading: UsageReading): ReadingIdentity =>
  reading.kind === "credit"
    ? { reading: "credit", scope: "" }
    : { reading: reading.window, scope: reading.scope ?? "" };

/** Returns one string per identity, so identities can be kept in a set or a map. */
export const formatReadingKey = (identity: ReadingIdentity): string =>
  `${identity.reading}/${identity.scope}`;

/** Orders identities five-hour, weekly, monthly, credit, and within one window by scope, the whole account first. */
const compareIdentities = (a: ReadingIdentity, b: ReadingIdentity): number =>
  READING_ORDER.indexOf(a.reading) - READING_ORDER.indexOf(b.reading) ||
  (a.scope < b.scope ? -1 : a.scope > b.scope ? 1 : 0);

/**
 * What storing one reading did (see `upsertReadingIfNewer`).
 *
 * - `stored`: the reading replaced the stored one, or was the first.
 * - `valueChanged`: the stored reading, ignoring its time and source, differs
 *   from the new one, or there was none.
 */
export interface ReadingWrite {
  readonly stored: boolean;
  readonly valueChanged: boolean;
}

interface ReadingRow {
  readonly provider_account_id: Uint8Array;
  readonly reading: ReadingIdentity["reading"];
  readonly scope: string;
  readonly source: AccountUsageSource;
  readonly value: string;
}

const readingCodec = Schema.fromJsonString(UsageReading);
const decodeReading = Schema.decodeUnknownEffect(readingCodec);
const encodeReading = Schema.encodeEffect(readingCodec);

/** Returns the stored JSON of a reading without its time, so two readings of the same value match. */
const withoutTakenAt = (value: string): string =>
  JSON.stringify(JSON.parse(value), (key, field: unknown) =>
    key === "takenAt" ? undefined : field,
  );

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  /**
   * Turns stored rows into readings, grouped by account and sorted five-hour,
   * weekly, monthly, credit, each window's scopes after its whole-account
   * reading in the order of their names.
   */
  const groupReadingsByAccount = (
    rows: ReadonlyArray<ReadingRow>,
  ): Effect.Effect<ReadonlyMap<string, ReadonlyArray<AccountUsageReading>>, Schema.SchemaError> =>
    Effect.gen(function* () {
      const sorted = [...rows].sort(compareIdentities);
      const byAccount = new Map<string, Array<AccountUsageReading>>();
      for (const row of sorted) {
        const reading = yield* decodeReading(row.value);
        const id = uuidToString(row.provider_account_id);
        const list = byAccount.get(id) ?? [];
        list.push({ ...reading, source: row.source });
        byAccount.set(id, list);
      }
      return byAccount;
    });

  return {
    /**
     * Stores the reading unless the account already has a reading of the same
     * identity (window and scope, or credit) that was taken at the same time or later. Returns
     * what happened (see {@link ReadingWrite}). Writes nothing, and reports
     * `stored: false`, for an account that does not exist. Timestamps are
     * fixed-width UTC, so the comparison in SQL compares them as text. Must
     * run in a transaction.
     */
    upsertReadingIfNewer: (
      providerAccountId: string,
      reading: UsageReading,
      source: AccountUsageSource,
    ): Effect.Effect<ReadingWrite, SqlError | Schema.SchemaError> =>
      Effect.gen(function* () {
        const identity = identifyReading(reading);
        const value = yield* encodeReading(reading);
        const previous = (yield* sql<{ readonly value: string }>`
          SELECT value FROM account_usage_readings
          WHERE provider_account_id = ${uuidFromString(providerAccountId)}
            AND reading = ${identity.reading} AND scope = ${identity.scope}
        `)[0];
        const rows = yield* sql<{ readonly changed: number }>`
          INSERT INTO account_usage_readings
            (provider_account_id, reading, scope, source, taken_at, value)
          SELECT id, ${identity.reading}, ${identity.scope}, ${source}, ${reading.takenAt}, ${value}
          FROM provider_accounts
          WHERE id = ${uuidFromString(providerAccountId)}
          ON CONFLICT (provider_account_id, reading, scope) DO UPDATE
          SET source = excluded.source, taken_at = excluded.taken_at, value = excluded.value
          WHERE excluded.taken_at > account_usage_readings.taken_at
          RETURNING 1 AS changed
        `;
        return {
          stored: rows.length > 0,
          valueChanged:
            previous === undefined || withoutTakenAt(previous.value) !== withoutTakenAt(value),
        };
      }),

    /**
     * Deletes the account's readings that an endpoint read stored
     * (`source` is `read`), that were taken before `before`, and whose
     * identity (window and scope, or credit) none of `reported` has. Returns
     * whether any was deleted. A reading
     * taken at `before` or later is never deleted, so an older read cannot
     * remove what a newer one stored. Must run in a transaction.
     */
    deleteUnreportedReadings: (
      providerAccountId: string,
      reported: ReadonlyArray<UsageReading>,
      before: string,
    ): Effect.Effect<boolean, SqlError> =>
      Effect.gen(function* () {
        const id = uuidFromString(providerAccountId);
        const kept = new Set(reported.map((reading) => formatReadingKey(identifyReading(reading))));
        const stored = yield* sql<ReadingIdentity>`
          SELECT reading, scope FROM account_usage_readings
          WHERE provider_account_id = ${id} AND source = 'read' AND taken_at < ${before}
        `;
        const unreported = stored.filter((identity) => !kept.has(formatReadingKey(identity)));
        for (const identity of unreported) {
          yield* sql`
            DELETE FROM account_usage_readings
            WHERE provider_account_id = ${id}
              AND reading = ${identity.reading} AND scope = ${identity.scope}
          `;
        }
        return unreported.length > 0;
      }),

    /**
     * Raises the time of the newest session report of the account to `at`.
     * An earlier `at` changes nothing. Does nothing for an account that does
     * not exist. Must run in a transaction.
     */
    raiseReportedAt: (providerAccountId: string, at: string): Effect.Effect<void, SqlError> =>
      Effect.asVoid(sql`
        INSERT INTO account_usage_reads (provider_account_id, reported_at)
        SELECT id, ${at} FROM provider_accounts WHERE id = ${uuidFromString(providerAccountId)}
        ON CONFLICT (provider_account_id) DO UPDATE
        SET reported_at = excluded.reported_at
        WHERE account_usage_reads.reported_at IS NULL
           OR excluded.reported_at > account_usage_reads.reported_at
      `),

    /**
     * Stores `now` as the start of an active read and returns true, but only
     * when the last active read started at or before `cutoff` (or never) and
     * the newest session report was taken at or before `cutoff` (or none was).
     * Otherwise changes nothing and returns false, as it does for an account
     * that does not exist. This is one statement, so two callers cannot both
     * win. Must run in a transaction.
     */
    claimRead: (
      providerAccountId: string,
      now: string,
      cutoff: string,
    ): Effect.Effect<boolean, SqlError> =>
      Effect.map(
        sql<{ readonly claimed: number }>`
          INSERT INTO account_usage_reads (provider_account_id, read_started_at)
          SELECT id, ${now} FROM provider_accounts WHERE id = ${uuidFromString(providerAccountId)}
          ON CONFLICT (provider_account_id) DO UPDATE
          SET read_started_at = excluded.read_started_at
          WHERE (account_usage_reads.read_started_at IS NULL
                 OR account_usage_reads.read_started_at <= ${cutoff})
            AND (account_usage_reads.reported_at IS NULL
                 OR account_usage_reads.reported_at <= ${cutoff})
          RETURNING 1 AS claimed
        `,
        (rows) => rows.length > 0,
      ),

    /**
     * Deletes the account's readings and stores `at` as the time they were
     * cleared. It also forgets when the account was last read and when a
     * session last reported, so a claim (`claimRead`) succeeds at once: the
     * rule that keeps reads rare was about the old credential. The time of the
     * last announcement stays. Does nothing for an account that does not
     * exist. Must run in a transaction.
     */
    deleteReadings: (providerAccountId: string, at: string): Effect.Effect<void, SqlError> =>
      Effect.gen(function* () {
        yield* sql`
          DELETE FROM account_usage_readings
          WHERE provider_account_id = ${uuidFromString(providerAccountId)}
        `;
        yield* sql`
          INSERT INTO account_usage_reads (provider_account_id, cleared_at)
          SELECT id, ${at} FROM provider_accounts WHERE id = ${uuidFromString(providerAccountId)}
          ON CONFLICT (provider_account_id) DO UPDATE
          SET cleared_at = excluded.cleared_at, read_started_at = NULL, reported_at = NULL
        `;
      }),

    /**
     * Returns when the account was last announced because of a reading, or
     * null when it never was.
     */
    readAnnouncedAt: (providerAccountId: string): Effect.Effect<string | null, SqlError> =>
      Effect.map(
        sql<{ readonly announced_at: string | null }>`
          SELECT announced_at FROM account_usage_reads
          WHERE provider_account_id = ${uuidFromString(providerAccountId)}
        `,
        (rows) => rows[0]?.announced_at ?? null,
      ),

    /** Stores `at` as the time the account was last announced because of a reading. Must run in a transaction. */
    markAnnounced: (providerAccountId: string, at: string): Effect.Effect<void, SqlError> =>
      Effect.asVoid(sql`
        INSERT INTO account_usage_reads (provider_account_id, announced_at)
        SELECT id, ${at} FROM provider_accounts WHERE id = ${uuidFromString(providerAccountId)}
        ON CONFLICT (provider_account_id) DO UPDATE SET announced_at = excluded.announced_at
      `),

    /** Returns when the account's readings were last cleared, or null when they never were. */
    readClearedAt: (providerAccountId: string): Effect.Effect<string | null, SqlError> =>
      Effect.map(
        sql<{ readonly cleared_at: string | null }>`
          SELECT cleared_at FROM account_usage_reads
          WHERE provider_account_id = ${uuidFromString(providerAccountId)}
        `,
        (rows) => rows[0]?.cleared_at ?? null,
      ),

    /**
     * Returns the ids of the accounts among `providerAccountIds` whose claim
     * (`claimRead`) would succeed for the same `cutoff`, in the order given.
     * Writes nothing, and reads the bookkeeping of all accounts in one query.
     */
    filterClaimable: (
      providerAccountIds: ReadonlyArray<string>,
      cutoff: string,
    ): Effect.Effect<ReadonlyArray<string>, SqlError> =>
      Effect.map(
        sql<{ readonly provider_account_id: Uint8Array }>`
          SELECT provider_account_id FROM account_usage_reads
          WHERE read_started_at > ${cutoff} OR reported_at > ${cutoff}
        `,
        (blocked) => {
          const blockedIds = new Set(blocked.map((row) => uuidToString(row.provider_account_id)));
          return providerAccountIds.filter((id) => !blockedIds.has(id));
        },
      ),

    /** Returns every account's readings in one query. An account with none has no entry. */
    readAll: (): Effect.Effect<
      ReadonlyMap<string, ReadonlyArray<AccountUsageReading>>,
      SqlError | Schema.SchemaError
    > =>
      Effect.flatMap(
        sql<ReadingRow>`
          SELECT provider_account_id, reading, scope, source, value FROM account_usage_readings
        `,
        groupReadingsByAccount,
      ),

    /** Returns one account's readings, sorted as `groupReadingsByAccount` sorts them. */
    readOne: (
      providerAccountId: string,
    ): Effect.Effect<ReadonlyArray<AccountUsageReading>, SqlError | Schema.SchemaError> =>
      Effect.map(
        Effect.flatMap(
          sql<ReadingRow>`
            SELECT provider_account_id, reading, scope, source, value FROM account_usage_readings
            WHERE provider_account_id = ${uuidFromString(providerAccountId)}
          `,
          groupReadingsByAccount,
        ),
        (byAccount) => byAccount.get(providerAccountId) ?? [],
      ),
  };
});

export const accountUsageRepository = make;
