/**
 * Account Usage: what a Provider Account has used of its limits or credit, as
 * last reported (spec 06 section 18).
 *
 * The methods here are internal. The controller daemon calls them when a
 * running session or an active read reports usage, and the Provider Account
 * service calls them to fill the account it returns. None is a public
 * operation, so none checks a grant: like a probe, a report gathers a fact
 * and the system is the actor for every row it writes.
 */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type { AccountUsageReading } from "@hercule/contract";
import type { UsageReading } from "@hercule/protocol";
import { announce, withTransaction } from "../db";
import { accountUsageRepository, formatReadingKey, identifyReading } from "./repository";

/**
 * How long an account is left alone after an active read started or a session
 * reported usage (spec 06 section 18.2). A running session reports for free,
 * and a subscription read starts a harness process on a runner, so reads are
 * kept rare.
 */
const USAGE_READ_INTERVAL_MILLIS = 15 * 60 * 1000;

/**
 * How far after the controller's now a reading may be dated before it counts
 * as a clock error. A runner's clock differs a little from the controller's, so
 * a small difference is normal. Beyond this, the runner's clock is wrong and
 * its readings are dropped.
 */
const MAX_CLOCK_AHEAD_MILLIS = 5 * 60 * 1000;

/**
 * How long after the last announcement a stored reading is announced even
 * when its value is unchanged. A client shows when a reading was taken, so
 * without this a gauge that never changes would show an ever older time. With
 * it, that time is at most this stale and an account is announced at most
 * once per interval for unchanged readings, however many sessions report. It
 * counts from the last announcement, not from the previous reading: two
 * sessions reporting alternately, each within the interval, still reach it.
 */
const ANNOUNCE_UNCHANGED_AFTER_MILLIS = 5 * 60 * 1000;

/**
 * Where a call to `AccountUsage.record` got its readings from.
 *
 * - `session`: a running session's harness reported them. `credentialSince`
 *   is the time the session's process got its credential, or null when
 *   unknown.
 * - `read`: the controller read them itself, from the provider's endpoint or
 *   with a probe. It used the account's current credential. An endpoint read
 *   sets `wholeAnswerAt`, the time its answer arrived: the readings are then
 *   all the provider says about the account's usage, so `record` also removes
 *   the readings an earlier read stored and this one leaves out. A probe
 *   leaves it out, because a harness's answer can be partial.
 *
 * `source` is the value the contract exposes on each stored reading.
 */
export type UsageOrigin =
  | { readonly source: "session"; readonly credentialSince: string | null }
  | { readonly source: "read"; readonly wholeAnswerAt?: string };

/** Returns the newest reading of each window and scope (and of the credit), in the order they first appear. */
const keepNewestOfEach = (readings: ReadonlyArray<UsageReading>): ReadonlyArray<UsageReading> => {
  const newest = new Map<string, UsageReading>();
  for (const reading of readings) {
    const key = formatReadingKey(identifyReading(reading));
    const kept = newest.get(key);
    if (kept === undefined || reading.takenAt > kept.takenAt) newest.set(key, reading);
  }
  return [...newest.values()];
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const repository = yield* accountUsageRepository;

  return {
    /**
     * Stores readings the account has no newer reading of, and announces the
     * account on the `provider` topic once the transaction commits, when a
     * client needs to hear of it. Returns whether any reading was stored or
     * removed.
     *
     * - Readings are ordered by the time they were taken, not the time they
     *   arrived: a reading of the same window and scope (or credit) that was
     *   taken at the same time or earlier than the stored one is ignored. A
     *   window of the whole account and a scoped window of the same name are
     *   two readings, as are two scopes of one window.
     * - Of several readings of one window and scope in one call, only the
     *   newest is considered.
     * - A reading dated more than 5 minutes after the controller's now is a
     *   clock error of the reporter. It is dropped, and one warning names the
     *   account and how far ahead the newest such reading was. Its time is
     *   not clamped, because a clamped time would rank it above readings that
     *   are really newer.
     * - A newer reading is always stored, so the stored time is current. It
     *   is announced only when its value (ignoring time and source) differs
     *   from the stored one, or the account was last announced at least 5
     *   minutes ago by the controller's clock.
     * - An origin with `wholeAnswerAt` (an endpoint read) is the provider's
     *   whole answer, so a stored reading of a window and scope (or the
     *   credit) that the answer does not give is removed, even when the answer gives no reading
     *   at all: a spending limit taken off a key leaves no credit, and a
     *   window the provider stopped reporting leaves no gauge. Only a reading
     *   that an earlier read stored (`source` `read`) and that was taken
     *   before `wholeAnswerAt` is removed. A reading that a session reported
     *   stays, because a session reports only what changed and says nothing
     *   about the windows it leaves out. A reading taken at `wholeAnswerAt`
     *   or later stays too, so an older read that arrives late cannot remove
     *   what a newer one stored. A removal is not remembered: an older reading
     *   arriving after it would be stored again. That cannot happen today,
     *   because the 15-minute claim lets one endpoint read run at a time per
     *   account, and the accounts that have an endpoint run in pi, which
     *   reports no usage. A removal is always announced.
     * - For the origin `session`, the time of the account's newest session
     *   report is raised to the newest `takenAt` kept, but not beyond now.
     *   The report is dropped when the account's readings were cleared (its
     *   key or token replaced) at or after `credentialSince`, or when that
     *   time is unknown, because the process still holds the old credential
     *   and may report someone else's usage.
     *
     * A reading for an account that no longer exists is ignored and not an
     * error: the account may have been deleted while a runner was still
     * reporting. All readings are stored in one transaction.
     */
    record: (
      providerAccountId: string,
      received: ReadonlyArray<UsageReading>,
      origin: UsageOrigin,
    ): Effect.Effect<boolean, SqlError | Schema.SchemaError> =>
      withTransaction(
        sql,
        Effect.gen(function* () {
          if (origin.source === "session") {
            const clearedAt = yield* repository.readClearedAt(providerAccountId);
            if (
              clearedAt !== null &&
              (origin.credentialSince === null || origin.credentialSince <= clearedAt)
            ) {
              return yield* Effect.logDebug(
                "Dropped a session's usage report, because its process started before the account's credential was replaced",
              ).pipe(Effect.annotateLogs({ providerAccountId }), Effect.as(false));
            }
          }
          const nowMillis = yield* Clock.currentTimeMillis;
          const now = new Date(nowMillis).toISOString();
          const latestPlausible = new Date(nowMillis + MAX_CLOCK_AHEAD_MILLIS).toISOString();
          const [ahead, plausible] = [
            received.filter((reading) => reading.takenAt > latestPlausible),
            received.filter((reading) => reading.takenAt <= latestPlausible),
          ];
          if (ahead.length > 0) {
            const furthest = ahead.reduce((a, b) => (b.takenAt > a.takenAt ? b : a));
            const minutesAhead = Math.round((Date.parse(furthest.takenAt) - nowMillis) / 60_000);
            yield* Effect.logWarning(
              `Dropped ${ahead.length} usage reading(s) of provider account ${providerAccountId} ` +
                `dated up to ${minutesAhead} minutes ahead of the controller's clock; ` +
                "the clock of the machine that reported them is probably wrong",
            ).pipe(Effect.annotateLogs({ providerAccountId, minutesAhead }));
          }
          const readings = keepNewestOfEach(plausible);
          let stored = false;
          let valueChanged = false;
          for (const reading of readings) {
            const write = yield* repository.upsertReadingIfNewer(
              providerAccountId,
              reading,
              origin.source,
            );
            if (!write.stored) continue;
            stored = true;
            valueChanged ||= write.valueChanged;
          }
          if (origin.source === "session" && readings.length > 0) {
            const newest = readings.reduce(
              (latest, reading) => (reading.takenAt > latest ? reading.takenAt : latest),
              readings[0]!.takenAt,
            );
            yield* repository.raiseReportedAt(providerAccountId, newest < now ? newest : now);
          }
          const removed =
            origin.source === "read" && origin.wholeAnswerAt !== undefined
              ? yield* repository.deleteUnreportedReadings(
                  providerAccountId,
                  received,
                  origin.wholeAnswerAt,
                )
              : false;
          const changed = stored || removed;
          const announcedAt = changed ? yield* repository.readAnnouncedAt(providerAccountId) : null;
          const refreshDue =
            announcedAt === null ||
            nowMillis - Date.parse(announcedAt) >= ANNOUNCE_UNCHANGED_AFTER_MILLIS;
          if (changed && (removed || valueChanged || refreshDue)) {
            yield* repository.markAnnounced(providerAccountId, now);
            yield* announce({
              _tag: "record",
              topic: "provider",
              id: providerAccountId,
              kind: "updated",
            });
          }
          return changed;
        }),
      ),

    /**
     * Returns every account's readings in one query, each list sorted
     * five-hour, weekly, monthly, credit, each window's scoped readings after
     * its whole-account one, by scope. An account with no readings has no
     * entry.
     */
    readAll: (): Effect.Effect<
      ReadonlyMap<string, ReadonlyArray<AccountUsageReading>>,
      SqlError | Schema.SchemaError
    > => repository.readAll(),

    /**
     * Returns one account's readings, sorted as `readAll` sorts them. Returns
     * none for an account without readings or that does not
     * exist.
     */
    read: (
      providerAccountId: string,
    ): Effect.Effect<ReadonlyArray<AccountUsageReading>, SqlError | Schema.SchemaError> =>
      repository.readOne(providerAccountId),

    /**
     * Claims the right to read the account's usage actively, and returns
     * whether the caller got it. It is granted only when the last claim is at
     * least 15 minutes old (or there is none) and no session reported usage
     * taken less than 15 minutes ago ({@link USAGE_READ_INTERVAL_MILLIS}).
     * The claim is stored before the read starts and is never given back, so a
     * read that fails still counts: the next one waits for the interval too.
     * Two callers at once cannot both succeed. Returns false for an account
     * that does not exist.
     */
    claimRead: (providerAccountId: string): Effect.Effect<boolean, SqlError> =>
      withTransaction(
        sql,
        Effect.gen(function* () {
          const nowMillis = yield* Clock.currentTimeMillis;
          return yield* repository.claimRead(
            providerAccountId,
            new Date(nowMillis).toISOString(),
            new Date(nowMillis - USAGE_READ_INTERVAL_MILLIS).toISOString(),
          );
        }),
      ),

    /**
     * Returns the ids among `providerAccountIds` for which `claimRead` would
     * succeed now, in the order given, without claiming anything. It reads
     * the bookkeeping once, so a caller can find the few accounts that are
     * due without a write transaction per account. `claimRead` stays the gate
     * right before a read: another caller may claim between the two.
     */
    listDueAccounts: (
      providerAccountIds: ReadonlyArray<string>,
    ): Effect.Effect<ReadonlyArray<string>, SqlError> =>
      Effect.flatMap(Clock.currentTimeMillis, (nowMillis) =>
        repository.filterClaimable(
          providerAccountIds,
          new Date(nowMillis - USAGE_READ_INTERVAL_MILLIS).toISOString(),
        ),
      ),

    /**
     * Deletes the account's readings, because a new key or token may belong to
     * someone else and the old readings would be wrong. Stores the time, so a
     * report from a session whose process started with the old credential is
     * dropped (see `record`). The caller replaces the credential in the same
     * transaction and announces the account. The 15-minute limit on active
     * reads starts over, so the new credential is read at the loop's next
     * tick: its expiry and credit appear within a minute, not after the old
     * credential's claim window.
     */
    clear: (providerAccountId: string): Effect.Effect<void, SqlError> =>
      withTransaction(
        sql,
        Effect.flatMap(Clock.currentTimeMillis, (nowMillis) =>
          repository.deleteReadings(providerAccountId, new Date(nowMillis).toISOString()),
        ),
      ),
  };
});

/** The service that stores and reads the Account Usage of Provider Accounts. */
export class AccountUsage extends Context.Service<AccountUsage, Effect.Success<typeof make>>()(
  "hercule/controller/usage/AccountUsage",
) {}

export const AccountUsageLayer: Layer.Layer<AccountUsage, never, SqlClient.SqlClient> =
  Layer.effect(AccountUsage)(make);
