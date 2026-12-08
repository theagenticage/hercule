/**
 * Tests `readCatalogWithKey` through the Provider Account service, on a real
 * database and with the provider's API replaced at the `HttpClient` seam: what
 * is stored for each answer, and which answers fail the account.
 */
import { describe, expect, it } from "vitest";
import { Duration, Effect, Logger } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as SqlClient from "effect/sql/SqlClient";
import { ProviderAccountProbes } from "./probes";
import { ProviderKeyRequestTimeout } from "./provider-key-requests";
import { ProviderAccountService } from "./service";
import {
  ACME_PROVIDER_ID,
  addAccount,
  buildAccountPlugins,
  buildCataloguedPlugin,
  buildFakeProviderApi,
  CATALOGUED_CATALOG_URL,
  CATALOGUED_KEY_KIND,
  CATALOGUED_PROVIDER_ID,
  runWithAccounts,
  storeCredential,
  type FakeProviderAnswer,
} from "./testing";

const PLUGINS = [...buildAccountPlugins(), buildCataloguedPlugin()];

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status });

/** A 401 with the words a provider gives for refusing a key. */
const refusal = (message: string): Response => json({ error: { message } }, 401);

/** Builds the body Catalogued answers with, for models named `m1`, `m2` and so on. */
const catalogOf = (count: number, from = 1): Response =>
  json({
    models: Array.from({ length: count }, (_, index) => ({
      id: `m${from + index}`,
      name: `Model ${from + index}`,
    })),
  });

const withService = <A, E, R>(
  body: (service: ProviderAccountService["Service"]) => Effect.Effect<A, E, R>,
) => Effect.flatMap(ProviderAccountService, body);

/** Adds a Catalogued account holding the key `sk-live`. */
const addCataloguedAccount = Effect.gen(function* () {
  const account = yield* addAccount({
    providerId: CATALOGUED_PROVIDER_ID,
    kind: CATALOGUED_KEY_KIND,
    label: "Work",
  });
  yield* storeCredential(account.id, "apiKey", "sk-live");
  return account;
});

/** Reads the catalog of the account once, as the controller daemon does: with a stamp taken first. */
const readFromApi = (accountId: string) =>
  Effect.gen(function* () {
    const probes = yield* ProviderAccountProbes;
    const stamp = yield* probes.buildReadStamp(accountId);
    yield* withService((service) => service.readCatalogWithKey(accountId, stamp));
  });

/**
 * Reads the catalog of a new Catalogued account once for each of `answers`,
 * the provider giving the next answer to each request, and returns the
 * account and its catalog as the user sees them after each read, the requests
 * sent, and the log lines.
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
      const added = yield* addCataloguedAccount;
      if (options.key !== undefined) yield* storeCredential(added.id, "apiKey", options.key);
      const afterEach = [];
      for (let read = 0; read < answers.length; read++) {
        yield* readFromApi(added.id);
        afterEach.push({
          account: yield* withService((service) => service.read(added.id)),
          catalog: yield* withService((service) => service.readCatalog(added.id)),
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
    PLUGINS,
  );
  return { steps, requests: api.requests, logged };
};

/**
 * Reads the catalog once, after a good read of models `m1` and `m2`, with the
 * provider answering `answer`, and returns the state after the second read.
 */
const readAfterGoodRead = async (
  answer: () => FakeProviderAnswer,
  options: { readonly timeout?: Duration.Duration } = {},
) => {
  const { steps, requests, logged } = await readInSequence([() => catalogOf(2), answer], options);
  return { good: steps[0]!, ...steps[1]!, requests, logged };
};

const slugsOf = (catalog: { readonly models: ReadonlyArray<{ readonly slug: string }> }) =>
  catalog.models.map((model) => model.slug);

describe("ProviderAccountService.readCatalogWithKey", () => {
  it("stores, replaces, deduplicates, and reads up to 1,024 models and >64 kB bodies without following redirects", async () => {
    const longModels = Array.from({ length: 900 }, (_, index) => ({
      id: `m${index}`,
      name: `A model with a long name to make the body larger ${"x".repeat(100)}`,
    }));
    const longBody = JSON.stringify({ models: longModels });
    expect(longBody.length).toBeGreaterThan(64 * 1024);

    const { steps, requests, logged } = await readInSequence([
      () =>
        json({
          models: [{ id: "big", name: "Big", context: 200000, price: 3 }, { name: "no id" }],
        }),
      () => catalogOf(1, 7),
      () => catalogOf(1024),
      () => new Response(longBody),
      () =>
        json({
          models: [
            { id: "a", name: "First a" },
            { id: "b", name: "B" },
            { id: "a", name: "Second a" },
            { id: "a", name: "Third a" },
          ],
        }),
    ]);

    expect(steps[0]!.catalog.models).toMatchObject([
      { slug: "big", name: "Big", contextWindow: 200000, inputPrice: 3 },
    ]);
    expect(steps[0]!.catalog.readAt).not.toBeNull();
    expect(steps[0]!.catalog.error).toBeNull();
    expect(requests[0]).toEqual({
      url: CATALOGUED_CATALOG_URL,
      headers: { authorization: "Bearer sk-live" },
      redirect: "manual",
    });
    expect(slugsOf(steps[1]!.catalog)).toEqual(["m7"]);
    expect(steps[2]!.catalog.models).toHaveLength(1024);
    expect(steps[2]!.catalog.error).toBeNull();
    expect(steps[3]!.catalog.models).toHaveLength(900);
    expect(steps[4]!.catalog.models.map((m) => [m.slug, m.name])).toEqual([
      ["a", "First a"],
      ["b", "B"],
    ]);
    expect(logged.join("\n")).toContain("2 models whose slug it had already listed");
  });

  it("fails the read and account on 401 keeping prior models, and does not clear account failure when a later read lists models", async () => {
    const { steps } = await readInSequence([
      () => catalogOf(2),
      () => refusal("Key revoked"),
      () => catalogOf(2),
    ]);

    expect(slugsOf(steps[1]!.catalog)).toEqual(["m1", "m2"]);
    expect(steps[1]!.catalog.readAt).toBe(steps[0]!.catalog.readAt);
    expect(steps[1]!.catalog.error).toBe("Key revoked");
    expect(steps[1]!.account.failure).toMatchObject({ message: "Key revoked" });

    expect(slugsOf(steps[2]!.catalog)).toEqual(["m1", "m2"]);
    expect(steps[2]!.catalog.error).toBeNull();
    expect(steps[2]!.account.failure).toMatchObject({ message: "Key revoked" });
  });

  it("keeps prior models and account status on HTTP, network, disconnect, timeout, size, count, and parser failures", async () => {
    for (const [label, answer, expected] of [
      ["403", () => json({ error: { message: "nope" } }, 403), "HTTP 403"],
      ["429", () => json({}, 429), "HTTP 429"],
      ["500", () => new Response("oops", { status: 500 }), "HTTP 500"],
      ["302", () => new Response(null, { status: 302 }), "HTTP 302"],
      ["unreachable", () => "unreachable" as const, "did not answer in time"],
      ["non-JSON", () => new Response("<html>"), "is not JSON"],
    ] as const) {
      const { good, account, catalog } = await readAfterGoodRead(answer);
      expect(slugsOf(catalog), label).toEqual(["m1", "m2"]);
      expect(catalog.readAt, label).toBe(good.catalog.readAt);
      expect(catalog.error, label).toContain("Catalogued");
      expect(catalog.error, label).toContain(expected);
      expect(account.failure, label).toBeNull();
    }

    const droppedMidBody = await readAfterGoodRead(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"models":[{"id":'));
              controller.error(new Error("connection reset"));
            },
          }),
        ),
    );
    expect(slugsOf(droppedMidBody.catalog)).toEqual(["m1", "m2"]);
    expect(droppedMidBody.catalog.error).toBe(
      "The connection to Catalogued failed before the list of models ended.",
    );
    expect(droppedMidBody.account.failure).toBeNull();

    const timedOut = await readAfterGoodRead(() => "silent", { timeout: Duration.millis(20) });
    expect(slugsOf(timedOut.catalog)).toEqual(["m1", "m2"]);
    expect(timedOut.catalog.error).toContain("did not answer in time");
    expect(timedOut.account.failure).toBeNull();

    const over4MiB = await readAfterGoodRead(
      () => new Response(`{"models":[],"padding":"${"x".repeat(5 * 1024 * 1024)}"}`),
    );
    expect(slugsOf(over4MiB.catalog)).toEqual(["m1", "m2"]);
    expect(over4MiB.catalog.error).toBe("The list of models Catalogued sent is larger than 4 MiB.");
    expect(over4MiB.logged.join("\n")).not.toContain("xxxxxxxx");

    const parserThrow = await readAfterGoodRead(() => json({ surprise: true }));
    expect(slugsOf(parserThrow.catalog)).toEqual(["m1", "m2"]);
    expect(parserThrow.catalog.error).toContain("the plugin that reads it failed on it");
    expect(parserThrow.catalog.error).not.toContain("no models list");
    expect(parserThrow.logged.join("\n")).toContain("the body has no models list");

    const invalidModel = await readAfterGoodRead(() =>
      json({ models: [{ id: "bad", name: "Bad", context: 0 }] }),
    );
    expect(slugsOf(invalidModel.catalog)).toEqual(["m1", "m2"]);
    expect(invalidModel.catalog.error).toContain("models that are not valid");

    const tooMany = await readAfterGoodRead(() => catalogOf(1100));
    expect(slugsOf(tooMany.catalog)).toEqual(["m1", "m2"]);
    expect(tooMany.catalog.error).toBe(
      "Catalogued lists 1,100 models, more than the 1,024 Hercule can keep.",
    );

    const over1MiBEncoded = await readAfterGoodRead(() =>
      json({
        models: Array.from({ length: 1024 }, (_, index) => ({
          id: `${index}-`.padEnd(512, "x"),
          name: `${index}-`.padEnd(512, "y"),
        })),
      }),
    );
    expect(slugsOf(over1MiBEncoded.catalog)).toEqual(["m1", "m2"]);
    expect(over1MiBEncoded.catalog.error).toBe(
      "The list of models Catalogued sent is larger than the 1 MiB Hercule keeps, so Hercule keeps the list it already has.",
    );
  });

  it("sends nothing when key is missing or invalid for headers, account is missing, or provider uses harness catalog", async () => {
    const api = buildFakeProviderApi();
    const noKeyCatalog = await runWithAccounts(
      Effect.gen(function* () {
        yield* withService((service) =>
          service.readCatalogWithKey("0199e0e7-9999-7000-8000-000000000000", {
            sentAt: "2026-10-31T10:00:00.000Z",
            credentialGeneration: 0,
          }),
        );
        const harnessAccount = yield* addAccount({ providerId: ACME_PROVIDER_ID });
        yield* storeCredential(harnessAccount.id, "apiKey");
        yield* readFromApi(harnessAccount.id);

        const noKey = yield* addAccount({
          providerId: CATALOGUED_PROVIDER_ID,
          kind: CATALOGUED_KEY_KIND,
        });
        yield* readFromApi(noKey.id);
        return yield* withService((service) => service.readCatalog(noKey.id));
      }),
      api.client,
      PLUGINS,
    );
    expect(api.requests).toEqual([]);
    expect(noKeyCatalog.error).toContain("No usable key is stored");

    const badHeader = await readInSequence([() => catalogOf(1)], { key: "sk bad\nkey" });
    expect(badHeader.requests).toEqual([]);
    expect(badHeader.steps[0]!.catalog.error).toContain("a header cannot carry");
  });

  describe("when the key is replaced while the read is in flight", () => {
    const readWhileKeyIsReplaced = (answer: () => Response) => {
      const hook: { replaceKey: Effect.Effect<unknown> | undefined } = { replaceKey: undefined };
      const client = HttpClient.make((request) =>
        Effect.gen(function* () {
          if (request.url !== CATALOGUED_CATALOG_URL) {
            return HttpClientResponse.fromWeb(request, json({}));
          }
          const replace = hook.replaceKey;
          hook.replaceKey = undefined;
          yield* replace ?? Effect.void;
          return HttpClientResponse.fromWeb(request, answer());
        }),
      );
      return runWithAccounts(
        Effect.gen(function* () {
          const added = yield* addCataloguedAccount;
          const context = yield* Effect.context<
            ProviderAccountService | ProviderAccountProbes | SqlClient.SqlClient
          >();
          hook.replaceKey = withService((service) =>
            service.update({ id: added.id, credentials: { apiKey: "sk-new" } }),
          ).pipe(Effect.provideContext(context), Effect.orDie);
          yield* readFromApi(added.id);
          return {
            account: yield* withService((service) => service.read(added.id)),
            catalog: yield* withService((service) => service.readCatalog(added.id)),
          };
        }),
        client,
        PLUGINS,
      );
    };

    it("stores none of the old key's models and does not fail the new key with the old refusal", async () => {
      const withModels = await readWhileKeyIsReplaced(() => catalogOf(2));
      expect(withModels.catalog.models).toEqual([]);
      expect(withModels.catalog.readAt).toBeNull();

      const withRefusal = await readWhileKeyIsReplaced(() => refusal("Key revoked"));
      expect(withRefusal.account.failure).toBeNull();
      expect(withRefusal.catalog.error).toBeNull();
    });
  });
});
