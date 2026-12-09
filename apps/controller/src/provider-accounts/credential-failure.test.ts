/**
 * Tests what a new credential clears and when a Provider Account warns that
 * its credential expires (spec 06 section 18.3), through the service, on a
 * real database and the real notifier. How an account becomes failed and
 * recovers is tested with the usage read that fails it (`usage-read.test.ts`).
 */
import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import { nowIso, uuidFromString, withTransaction } from "../db";
import { AccountUsage } from "../usage";
import { providerAccountRepository } from "./repository";
import { ProviderAccountService } from "./service";
import {
  addAccount,
  addRunner,
  ALPHA_HARNESS_ID,
  KEY_KIND,
  MACHINE_KIND,
  runWithAccounts,
  setTokenExpiry,
  TOKEN_KIND,
} from "./testing";

const DAY_MILLIS = 86_400_000;

const withService = <A, E, R>(
  body: (service: ProviderAccountService["Service"]) => Effect.Effect<A, E, R>,
) => Effect.flatMap(ProviderAccountService, body);

/** Returns the instant `days` days from now, as the ISO text an expiry is stored as. */
const inDays = (days: number): string => new Date(Date.now() + days * DAY_MILLIS).toISOString();

/** Reads the title and body of the notifications of one kind about the account, oldest first. */
const readNotificationsAbout = (kind: string, accountId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<{ readonly title: string; readonly body: string | null }>`
      SELECT notifications.title, notifications.body FROM notifications
      WHERE notifications.kind = ${kind}
        AND EXISTS (SELECT 1 FROM json_each(notifications.subject) AS subject
                    WHERE subject.value ->> 'kind' = 'providerAccount'
                      AND subject.value ->> 'id' = ${accountId})
      ORDER BY notifications.created_at, notifications.id`;
  });

/** Reads the credential generation the account is on, which a refusal is judged against. */
const readGeneration = (accountId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly credential_generation: number }>`
      SELECT credential_generation FROM provider_accounts WHERE id = ${uuidFromString(accountId)}`;
    return rows[0]?.credential_generation ?? -1;
  });

/**
 * Marks the account failed on its current credential, as a refused usage read
 * does but without the notification, and returns what the repository found.
 */
const markFailed = (accountId: string, message: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const accounts = yield* providerAccountRepository;
    const generation = yield* readGeneration(accountId);
    return yield* withTransaction(
      sql,
      accounts.markCredentialRefused(accountId, generation, message, yield* nowIso),
    );
  });

/** Replaces the account's key, which the fake provider API accepts. */
const replaceKey = (accountId: string, apiKey: string) =>
  withService((service) => service.update({ id: accountId, credentials: { apiKey } }));

describe("a new credential", () => {
  it("clears failure and expiry warning across key, token, and machine sign-in so the account can fail and be warned again", async () => {
    for (const { way, kind, replace } of [
      {
        way: "a new key",
        kind: KEY_KIND,
        replace: (accountId: string) => replaceKey(accountId, "sk-new"),
      },
      {
        way: "a new token",
        kind: TOKEN_KIND,
        replace: (accountId: string) =>
          Effect.flatMap(addRunner("laptop"), (runner) =>
            withService((service) =>
              service.acceptSignIn(accountId, runner, ALPHA_HARNESS_ID, "tok-new"),
            ),
          ),
      },
      {
        way: "a sign-in on a machine",
        kind: MACHINE_KIND,
        replace: (accountId: string) =>
          Effect.flatMap(addRunner("laptop"), (runner) =>
            withService((service) =>
              service.acceptSignIn(accountId, runner, ALPHA_HARNESS_ID, undefined),
            ),
          ),
      },
    ]) {
      const outcome = await runWithAccounts(
        Effect.gen(function* () {
          const added = yield* addAccount({ kind });
          yield* setTokenExpiry(added.id, inDays(10));
          yield* withService((service) => service.notifyExpiring());
          const refused = yield* markFailed(added.id, "refused");
          yield* replace(added.id);
          const renewed = yield* withService((service) => service.read(added.id));
          yield* setTokenExpiry(added.id, inDays(10));
          yield* withService((service) => service.notifyExpiring());
          return {
            refused,
            renewed,
            refusedAgain: yield* markFailed(added.id, "refused again"),
            expiring: yield* readNotificationsAbout("core.account-expiring", added.id),
          };
        }),
      );

      expect(outcome.refused, way).toBe("failed");
      expect(outcome.renewed.failure, way).toBeNull();
      expect(outcome.refusedAgain, way).toBe("failed");
      expect(outcome.expiring, way).toHaveLength(2);
    }
  });
});

describe("notifyExpiring", () => {
  it("warns once within 14 days (for tokens and keys) and when expired, and skips >=15 days or no expiry", async () => {
    const outcome = await runWithAccounts(
      Effect.gen(function* () {
        const token = yield* addAccount({ kind: TOKEN_KIND, label: "Work" });
        const key = yield* addAccount({ kind: KEY_KIND, label: "Key" });
        const expired = yield* addAccount({ kind: TOKEN_KIND, label: "Expired" });
        const far = yield* addAccount({ kind: TOKEN_KIND, label: "far" });
        const none = yield* addAccount({ kind: KEY_KIND, label: "none" });
        yield* setTokenExpiry(token.id, inDays(12.5));
        yield* setTokenExpiry(key.id, inDays(12.5));
        yield* setTokenExpiry(expired.id, inDays(-3));
        yield* setTokenExpiry(far.id, inDays(15));
        yield* withService((service) => service.notifyExpiring());
        yield* withService((service) => service.notifyExpiring());
        return {
          token: yield* readNotificationsAbout("core.account-expiring", token.id),
          key: yield* readNotificationsAbout("core.account-expiring", key.id),
          expired: yield* readNotificationsAbout("core.account-expiring", expired.id),
          far: yield* readNotificationsAbout("core.account-expiring", far.id),
          none: yield* readNotificationsAbout("core.account-expiring", none.id),
        };
      }),
    );

    expect(outcome.token).toEqual([
      {
        title: "Acme · Work expires in 13 days",
        body: "Its sessions stop working then. Make a new token for the account before that.",
      },
    ]);
    expect(outcome.key).toEqual([
      {
        title: "Acme · Key expires in 13 days",
        body: "Its sessions stop working then. Set a new key for the account before that.",
      },
    ]);
    expect(outcome.expired).toEqual([
      {
        title: "Acme · Expired has expired",
        body: "Its sessions cannot start until you make a new token for the account.",
      },
    ]);
    expect(outcome.far).toHaveLength(0);
    expect(outcome.none).toHaveLength(0);
  });
});

describe("a new credential and the stored usage readings", () => {
  const fiveHour = () => ({
    kind: "window" as const,
    window: "five-hour" as const,
    usedPercent: 40,
    resetsAt: null,
    hit: false,
    takenAt: new Date(Date.now() - 60_000).toISOString(),
  });

  const readUsageAfter = (
    kind: string,
    replace: (
      accountId: string,
      runnerId: string,
    ) => Effect.Effect<unknown, unknown, ProviderAccountService>,
  ) =>
    runWithAccounts(
      Effect.gen(function* () {
        const runner = yield* addRunner("laptop");
        const added = yield* addAccount({ kind });
        const usage = yield* AccountUsage;
        yield* usage.record(added.id, [fiveHour()], { source: "session", credentialSince: null });
        const before = yield* withService((service) => service.read(added.id));
        yield* replace(added.id, runner);
        const after = yield* withService((service) => service.read(added.id));
        return { before: before.usage, after: after.usage };
      }),
    );

  it("deletes the readings when a key is replaced", async () => {
    const { before, after } = await readUsageAfter(KEY_KIND, (id) => replaceKey(id, "sk-new"));

    expect(before).toHaveLength(1);
    expect(after).toEqual([]);
  });

  it("deletes the readings when a token is made", async () => {
    const { before, after } = await readUsageAfter(TOKEN_KIND, (id, runner) =>
      withService((service) => service.acceptSignIn(id, runner, ALPHA_HARNESS_ID, "tok-new")),
    );

    expect(before).toHaveLength(1);
    expect(after).toEqual([]);
  });

  it("keeps the readings after a sign-in on a machine", async () => {
    const { before, after } = await readUsageAfter(MACHINE_KIND, (id, runner) =>
      withService((service) => service.acceptSignIn(id, runner, ALPHA_HARNESS_ID, undefined)),
    );

    expect(after).toEqual(before);
  });
});
