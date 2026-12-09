/**
 * Tests `readUsageWithKey` through the Provider Account service, on a real
 * database and with the provider's API replaced at the `HttpClient` seam: what
 * is stored for each answer, and which answers fail the account.
 */
import { describe, expect, it } from "vitest";
import { Duration, Effect, Logger } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as SqlClient from "effect/sql/SqlClient";
import { buildAnnouncementRecorder } from "../db/testing";
import { AccountUsage } from "../usage";
import { ProviderKeyRequestTimeout } from "./provider-key-requests";
import { ProviderAccountService } from "./service";
import {
  addAccount,
  buildFakeProviderApi,
  buildMeteredPlugin,
  METERED_KEY_KIND,
  METERED_PROVIDER_ID,
  METERED_USAGE_URL,
  runWithAccounts,
  storeCredential,
  type FakeProviderAnswer,
} from "./testing";

const METERED_PLUGINS = [buildMeteredPlugin()];

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status });

/** A 401 with the words a provider gives for refusing a key. */
const refusal = (message: string): Response => json({ error: { message } }, 401);

/** Returns the instant `days` from now, as the fixed-width UTC text a provider's expiry is stored as. */
const inDays = (days: number): string => new Date(Date.now() + days * 86_400_000).toISOString();

const withService = <A, E, R>(
  body: (service: ProviderAccountService["Service"]) => Effect.Effect<A, E, R>,
) => Effect.flatMap(ProviderAccountService, body);

/** Reads the bodies of the account-failed notifications, oldest first. */
const readFailureNotificationBodies = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly body: string | null }>`
    SELECT body FROM notifications WHERE kind = 'core.account-failed'
    ORDER BY created_at, id`;
  return rows.map((row) => row.body);
});

/** Adds a Metered account holding the key `sk-live`. */
const addMeteredAccount = Effect.gen(function* () {
  const account = yield* addAccount({
    providerId: METERED_PROVIDER_ID,
    kind: METERED_KEY_KIND,
    label: "Work",
  });
  yield* storeCredential(account.id, "apiKey", "sk-live");
  return account;
});

/**
 * Reads the usage of a new Metered account once for each of `answers`, the
 * provider giving the next answer to each request, and returns the account
 * and the account-failed notifications as the user sees them after each read,
 * the requests sent, and the log lines.
 */
const readInSequence = async (
  answers: ReadonlyArray<() => FakeProviderAnswer>,
  options: { readonly timeout?: Duration.Duration; readonly key?: string } = {},
) => {
  let next = 0;
  const api = buildFakeProviderApi(() => answers[next++]!());
  const logged: Array<string> = [];
  const steps = await runWithAccounts(
    Effect.gen(function* () {
      const added = yield* addMeteredAccount;
      if (options.key !== undefined) yield* storeCredential(added.id, "apiKey", options.key);
      const afterEach = [];
      for (let read = 0; read < answers.length; read++) {
        yield* withService((service) => service.readUsageWithKey(added.id));
        afterEach.push({
          account: yield* withService((service) => service.read(added.id)),
          notifications: yield* readFailureNotificationBodies,
        });
      }
      return afterEach;
    }).pipe(
      Effect.provide(
        Logger.layer([
          Logger.make<unknown, void>(({ message }) => {
            logged.push(String(message));
          }),
        ]),
      ),
      options.timeout === undefined
        ? (effect) => effect
        : Effect.provideService(ProviderKeyRequestTimeout, options.timeout),
    ),
    api.client,
    METERED_PLUGINS,
  );
  return { steps, requests: api.requests, logged };
};

/**
 * Reads the usage of a new Metered account once, with the provider answering
 * `answer`, and returns the account and the notifications as the user sees
 * them, the requests sent, and the log lines. With `alreadyFailed`, the
 * provider refused the key in an earlier read.
 */
const readOnce = async (
  answer: () => FakeProviderAnswer,
  options: {
    readonly alreadyFailed?: boolean;
    readonly timeout?: Duration.Duration;
    readonly key?: string;
  } = {},
) => {
  const { alreadyFailed, ...rest } = options;
  const { steps, requests, logged } = await readInSequence(
    alreadyFailed === true ? [() => refusal("an earlier refusal"), answer] : [answer],
    rest,
  );
  return { ...steps.at(-1)!, requests, logged };
};

describe("ProviderAccountService.readUsageWithKey", () => {
  it("stores readings, handles 401/2xx refusals, deduplicates notifications until recovery, and falls back to status text", async () => {
    const { steps, requests } = await readInSequence([
      () => refusal("Key revoked"),
      () => refusal("key replaced msg"),
      () => json({ used: 40 }),
      () => refusal("invalid again"),
    ]);

    expect(steps[0]!.account.failure).toMatchObject({ message: "Key revoked" });
    expect(steps[0]!.account.usage).toEqual([]);
    expect(steps[0]!.notifications).toEqual(["` Key revoked `"]);

    expect(steps[1]!.account.failure).toEqual({
      message: "key replaced msg",
      failedAt: steps[0]!.account.failure?.failedAt,
    });
    expect(steps[1]!.notifications).toEqual(["` Key revoked `"]);

    expect(steps[2]!.account.failure).toBeNull();
    expect(steps[2]!.account.usage).toMatchObject([
      { kind: "window", window: "five-hour", usedPercent: 40, hit: false, source: "read" },
    ]);
    expect(requests[2]).toEqual({
      url: METERED_USAGE_URL,
      headers: { authorization: "sk-live" },
      redirect: "manual",
    });

    expect(steps[3]!.notifications).toEqual(["` Key revoked `", "` invalid again `"]);

    const empty401 = await readOnce(() => new Response("", { status: 401 }));
    expect(empty401.account.failure).toMatchObject({ message: "Unauthorized" });

    const twoXxRefusal = await readOnce(() => json({ refuse: "Authentication Failed" }));
    expect(twoXxRefusal.account.failure).toMatchObject({ message: "Authentication Failed" });
    expect(twoXxRefusal.account.usage).toEqual([]);
  });

  it("keeps the account unchanged on transient HTTP, network, redirect, parse, and timeout errors", async () => {
    for (const [label, answer] of [
      ["unreachable", () => "unreachable" as const],
      ["403", () => json({ msg: "forbidden" }, 403)],
      ["429", () => json({ msg: "slow down" }, 429)],
      ["500", () => new Response("oops", { status: 500 })],
      ["302", () => new Response(null, { status: 302 })],
      ["non-JSON", () => new Response("<html>")],
      ["unreadable body", () => json({ surprise: true })],
    ] as const) {
      const { account, notifications } = await readOnce(answer);
      expect(account.failure, label).toBeNull();
      expect(account.usage, label).toEqual([]);
      expect(notifications, label).toEqual([]);
    }

    const timedOut = await readOnce(() => "silent", {
      alreadyFailed: true,
      timeout: Duration.millis(20),
    });
    expect(timedOut.account.failure).toMatchObject({ message: "an earlier refusal" });
  });

  describe("when the key is replaced while the read is in flight", () => {
    const readWhileKeyIsReplaced = (
      answer: () => Response,
      refuseNewKey: boolean,
      newKeyAnswer: () => Response = () => refusal("the new key is refused"),
    ) => {
      const hook: { replaceKey: Effect.Effect<unknown> | undefined } = { replaceKey: undefined };
      let usageRequests = 0;
      const client = HttpClient.make((request) =>
        Effect.gen(function* () {
          if (request.url !== METERED_USAGE_URL) {
            return HttpClientResponse.fromWeb(request, json({}));
          }
          usageRequests += 1;
          if (usageRequests > 1) {
            return HttpClientResponse.fromWeb(request, newKeyAnswer());
          }
          yield* hook.replaceKey ?? Effect.void;
          return HttpClientResponse.fromWeb(request, answer());
        }),
      );
      return runWithAccounts(
        Effect.gen(function* () {
          const added = yield* addMeteredAccount;
          const context = yield* Effect.context<ProviderAccountService | SqlClient.SqlClient>();
          hook.replaceKey = Effect.gen(function* () {
            yield* withService((service) =>
              service.update({ id: added.id, credentials: { apiKey: "sk-new" } }),
            );
            if (refuseNewKey) yield* withService((service) => service.readUsageWithKey(added.id));
          }).pipe(Effect.provideContext(context), Effect.orDie);
          yield* withService((service) => service.readUsageWithKey(added.id));
          return yield* withService((service) => service.read(added.id));
        }),
        client,
        METERED_PLUGINS,
      );
    };

    it("ignores the old key's refusal, expiry, readings, and empty answer once the key is replaced", async () => {
      const refused = await readWhileKeyIsReplaced(() => refusal("Key revoked"), false);
      expect(refused.failure).toBeNull();

      const withExpiry = await readWhileKeyIsReplaced(
        () => json({ used: 40, expires: inDays(30) }),
        false,
      );
      expect(withExpiry.expiresAt).toBeNull();

      const withNewFailure = await readWhileKeyIsReplaced(() => json({ used: 40 }), true);
      expect(withNewFailure.usage).toEqual([]);
      expect(withNewFailure.failure).toMatchObject({ message: "the new key is refused" });

      const withEmptyOld = await readWhileKeyIsReplaced(
        () => json({ empty: true }),
        true,
        () => json({ used: 50 }),
      );
      expect(withEmptyOld.usage).toMatchObject([
        { kind: "window", window: "five-hour", usedPercent: 50 },
      ]);
    });
  });

  it("handles invalid plugin outputs, sanitized throw logs, unsafe header keys, markdown-escaped notifications, and missing accounts/keys", async () => {
    const badReading = await readOnce(() => json({ used: 150 }));
    expect(badReading.account.usage).toEqual([]);
    expect(badReading.account.failure).toBeNull();
    expect(badReading.logged.join("\n")).toContain(
      "the plugin returned something that is neither readings",
    );

    const nothing = await readOnce(() => json({ nothing: true }), { alreadyFailed: true });
    expect(nothing.account.usage).toEqual([]);
    expect(nothing.account.failure).toMatchObject({ message: "an earlier refusal" });
    expect(nothing.logged.join("\n")).toContain(
      "the plugin returned something that is neither readings",
    );

    const thrown = await readOnce(() => json({ surprise: true }));
    const line = thrown.logged.find((message) => message.includes("not a Metered answer"));
    expect(line).toContain("not a Metered answer second line [31mred");
    expect(line?.includes("\n")).toBe(false);
    expect(line?.includes("\u001b")).toBe(false);

    const badKey = await readOnce(() => json({ used: 40 }), { key: "sk bad\nkey" });
    expect(badKey.requests).toEqual([]);
    expect(badKey.account.usage).toEqual([]);
    expect(badKey.logged.join("\n")).toContain("the key holds characters a header cannot carry");

    for (const [label, words] of [
      ["image", "![x](https://evil.test/x.png)"],
      ["link", "[click](https://evil.test)"],
    ] as const) {
      const { notifications } = await readOnce(() => json({ refuse: words }));
      expect(notifications, label).toEqual([`\` ${words} \``]);
    }

    const api = buildFakeProviderApi();
    await runWithAccounts(
      Effect.gen(function* () {
        yield* withService((service) =>
          service.readUsageWithKey("0199e0e7-9999-7000-8000-000000000000"),
        );
        const noKey = yield* addAccount({
          providerId: METERED_PROVIDER_ID,
          kind: METERED_KEY_KIND,
        });
        yield* withService((service) => service.readUsageWithKey(noKey.id));
      }),
      api.client,
      METERED_PLUGINS,
    );
    expect(api.requests).toEqual([]);
  });
});

describe("the readings a usage read no longer reports", () => {
  const readBodies = async (bodies: ReadonlyArray<unknown>) => {
    let next = 0;
    const api = buildFakeProviderApi(() => json(bodies[next++]));
    const recorder = buildAnnouncementRecorder();
    return runWithAccounts(
      Effect.gen(function* () {
        const added = yield* addMeteredAccount;
        const afterEach = [];
        for (let read = 0; read < bodies.length; read++) {
          yield* Effect.sleep("5 millis");
          const before = recorder.announced.length;
          yield* withService((service) => service.readUsageWithKey(added.id));
          afterEach.push({
            usage: (yield* withService((service) => service.read(added.id))).usage,
            announced: recorder.announced
              .slice(before)
              .filter((change) => change._tag === "record" && change.id === added.id).length,
          });
        }
        return afterEach;
      }).pipe(Effect.provide(recorder.listener)),
      api.client,
      METERED_PLUGINS,
    );
  };

  it("removes omitted windows and empty answers with announcements, and stores readings again when they return", async () => {
    const steps = await readBodies([
      { used: 40, weekly: 20 },
      { used: 40 },
      { empty: true },
      { used: 41 },
    ]);

    expect(steps[0]!.usage.map((reading) => reading.kind === "window" && reading.window)).toEqual([
      "five-hour",
      "weekly",
    ]);
    expect(steps[1]!.usage).toMatchObject([{ kind: "window", window: "five-hour" }]);
    expect(steps[1]!.announced).toBe(1);
    expect(steps[2]!.usage).toEqual([]);
    expect(steps[2]!.announced).toBe(1);
    expect(steps[3]!.usage).toMatchObject([{ window: "five-hour", usedPercent: 41 }]);
  });
});

describe("the expiry of a key, from the usage read", () => {
  const countExpiryWarnings = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly n: number }>`
      SELECT COUNT(*) AS n FROM notifications WHERE kind = 'core.account-expiring'`;
    return rows[0]!.n;
  });

  const readBodies = async (bodies: ReadonlyArray<unknown>) => {
    let next = 0;
    const api = buildFakeProviderApi(() => json(bodies[next++]));
    const recorder = buildAnnouncementRecorder();
    const steps = await runWithAccounts(
      Effect.gen(function* () {
        const added = yield* addMeteredAccount;
        const afterEach = [];
        for (let read = 0; read < bodies.length; read++) {
          const before = recorder.announced.length;
          yield* withService((service) => service.readUsageWithKey(added.id));
          afterEach.push({
            expiresAt: (yield* withService((service) => service.read(added.id))).expiresAt,
            announced: recorder.announced
              .slice(before)
              .filter((change) => change._tag === "record" && change.id === added.id).length,
          });
        }
        return afterEach;
      }).pipe(Effect.provide(recorder.listener)),
      api.client,
      METERED_PLUGINS,
    );
    return steps;
  };

  it("stores, deduplicates, preserves, and clears key expiry with announcements", async () => {
    const expiry = inDays(30);
    const steps = await readBodies([
      { used: 40 },
      { used: 40, expires: expiry },
      { used: 40, expires: expiry },
      { used: 41 },
      { used: 41, expires: null },
    ]);

    expect(steps.map((s) => s.expiresAt)).toEqual([null, expiry, expiry, expiry, null]);
    expect(steps[1]!.announced).toBe(1);
    expect(steps[2]!.announced).toBe(0);
    expect(steps[4]!.announced).toBe(1);
  });

  it("warns again about a new expiry, but not twice about the same one", async () => {
    const expiry = inDays(10);
    const bodies = [
      { used: 40, expires: expiry },
      { used: 40, expires: expiry },
      { used: 40, expires: inDays(9) },
    ];
    let next = 0;
    const api = buildFakeProviderApi(() => json(bodies[next++]));

    const warnings = await runWithAccounts(
      Effect.gen(function* () {
        const added = yield* addMeteredAccount;
        const counts = [];
        for (let read = 0; read < bodies.length; read++) {
          yield* withService((service) => service.readUsageWithKey(added.id));
          yield* withService((service) => service.notifyExpiring());
          counts.push(yield* countExpiryWarnings);
        }
        return counts;
      }),
      api.client,
      METERED_PLUGINS,
    );

    expect(warnings).toEqual([1, 1, 2]);
  });

  it("clears the expiry of the old key when the key is replaced, and makes the account due for a read at once", async () => {
    const expiry = inDays(30);
    const api = buildFakeProviderApi(() => json({ used: 40, expires: expiry }));

    const outcome = await runWithAccounts(
      Effect.gen(function* () {
        const added = yield* addMeteredAccount;
        yield* withService((service) => service.readUsageWithKey(added.id));
        const usage = yield* AccountUsage;
        const claimed = yield* usage.claimRead(added.id);
        const dueBefore = yield* usage.listDueAccounts([added.id]);
        const readBefore = yield* withService((service) => service.read(added.id));
        yield* withService((service) =>
          service.update({ id: added.id, credentials: { apiKey: "sk-new" } }),
        );
        const replaced = yield* withService((service) => service.read(added.id));
        const dueAfter = yield* usage.listDueAccounts([added.id]);
        yield* withService((service) => service.readUsageWithKey(added.id));
        const readAgain = yield* withService((service) => service.read(added.id));
        return { claimed, dueBefore, readBefore, replaced, dueAfter, readAgain, id: added.id };
      }),
      api.client,
      METERED_PLUGINS,
    );

    expect(outcome.claimed).toBe(true);
    expect(outcome.dueBefore).toEqual([]);
    expect(outcome.readBefore.expiresAt).toBe(expiry);
    expect(outcome.replaced.expiresAt).toBeNull();
    expect(outcome.dueAfter).toEqual([outcome.id]);
    // The new key's own read sets its expiry.
    expect(outcome.readAgain.expiresAt).toBe(expiry);
  });
});
