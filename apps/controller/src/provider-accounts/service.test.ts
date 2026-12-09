/**
 * Tests the Provider Account operations on a real database and the real
 * plugin host. What a delete is refused for lives in rows other domains own,
 * so those rows are inserted straight into their tables.
 */
import { describe, expect, it } from "vitest";
import { Effect, Option, Redacted } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import { uuidFromString, withTransaction } from "../db";
import { readEventsOfKind } from "../events/testing";
import { buildProviderAccountOwner, Secrets } from "../secrets";
import { providerAccountRepository } from "./repository";
import { ProviderAccountService } from "./service";
import {
  ACME_PROVIDER_ID,
  addAccount,
  addAgent,
  addRunner,
  addSession,
  addSnapshot,
  addUserWithThreadDefault,
  ALPHA_HARNESS_ID,
  BETA_HARNESS_ID,
  buildFakeProviderApi,
  KEY_KIND,
  MACHINE_KIND,
  runWithAccounts,
  setTextGenerationModel,
  TOKEN_KIND,
} from "./testing";

const MISSING = "0199e0e7-9999-7000-8000-000000000000";

const withService = <A, E, R>(
  body: (service: ProviderAccountService["Service"]) => Effect.Effect<A, E, R>,
) => Effect.flatMap(ProviderAccountService, body);

const readSecretNames = (accountId: string) =>
  Effect.flatMap(Secrets, (secrets) =>
    Effect.map(secrets.refs("provider-account", [accountId]), (held) =>
      (held.get(accountId) ?? []).map((ref) => ref.name),
    ),
  );

/** Pins the account to a person, as the first `ok` probe that reports an identity does. */
const pinIdentity = (accountId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const accounts = yield* providerAccountRepository;
    yield* withTransaction(
      sql,
      accounts.setIdentityIfUnset(
        accountId,
        "old@work.com",
        "Max",
        "2026-10-31T00:00:00.000Z",
        "2026-10-31T00:00:00.000Z",
      ),
    );
  });

/** Reads how many credentials the account has had, which a probe is judged against. */
const readCredentialGeneration = (accountId: string) =>
  Effect.gen(function* () {
    const accounts = yield* providerAccountRepository;
    return Option.getOrThrow(yield* accounts.one(accountId)).credentialGeneration;
  });

const readStoredSecret = (accountId: string, name: string) =>
  Effect.gen(function* () {
    const secrets = yield* Secrets;
    return Option.map(
      yield* secrets.get(buildProviderAccountOwner(accountId), name),
      Redacted.value,
    );
  });

const countAccounts = Effect.flatMap(SqlClient.SqlClient, (sql) =>
  Effect.map(
    sql<{ readonly n: number }>`SELECT count(*) AS n FROM provider_accounts`,
    (rows) => rows[0]?.n,
  ),
);

/** A provider API that refuses every key, with the words a real one uses. */
const refusingProvider = () =>
  buildFakeProviderApi(
    () =>
      new Response(JSON.stringify({ error: { message: "invalid x-api-key" } }), { status: 401 }),
  );

describe("providerAccount.query and read", () => {
  it("lists accounts oldest first with snapshots (without legacy home fields), reads one, and fails not_found for missing", async () => {
    const outcome = await runWithAccounts(
      Effect.gen(function* () {
        const first = yield* addAccount({ kind: MACHINE_KIND });
        const second = yield* addAccount({ kind: KEY_KIND, label: "work" });
        const runner = yield* addRunner("laptop");
        yield* addSnapshot(first.id, ALPHA_HARNESS_ID, runner);
        return {
          accounts: yield* withService((service) => service.query()),
          read: yield* withService((service) => service.read(second.id)),
          missing: yield* withService((service) => Effect.flip(service.read(MISSING))),
          ids: [first.id, second.id],
          runner,
        };
      }),
    );

    expect(outcome.accounts.map((account) => account.id)).toEqual(outcome.ids);
    expect(outcome.accounts[0]).toMatchObject({
      providerId: ACME_PROVIDER_ID,
      kind: MACHINE_KIND,
      label: null,
      identity: null,
      planLabel: null,
      defaultHarnessId: ALPHA_HARNESS_ID,
      snapshots: [
        {
          runnerId: outcome.runner,
          harnessId: ALPHA_HARNESS_ID,
          harnessVersion: "1.2.3",
          versionVerdict: "unknown",
          auth: { status: "ok", identity: "someone@example.com" },
        },
      ],
    });
    expect(outcome.accounts[1]?.snapshots).toEqual([]);
    for (const account of outcome.accounts) {
      expect(Object.keys(account)).not.toContain("legacyHomeFolder");
      expect(Object.keys(account)).not.toContain("legacyHomeHarnessId");
    }
    expect(outcome.read).toMatchObject({ providerId: ACME_PROVIDER_ID, label: "work" });
    expect(outcome.missing).toMatchObject({ error: { code: "not_found" } });
  });
});

describe("providerAccount.update", () => {
  it("updates and clears labels with audit, enforces uniqueness (including null), and rejects empty patches or missing ids", async () => {
    const outcome = await runWithAccounts(
      Effect.gen(function* () {
        const first = yield* addAccount({ label: "old" });
        const renamed = yield* withService((service) =>
          service.update({ id: first.id, label: "work" }),
        );
        const keptSame = yield* withService((service) =>
          service.update({ id: first.id, label: "work" }),
        );
        const second = yield* addAccount({ label: "home" });
        const dupLabel = yield* withService((service) =>
          Effect.flip(service.update({ id: second.id, label: "work" })),
        );
        const clearedFirst = yield* withService((service) =>
          service.update({ id: first.id, label: null }),
        );
        const dupNull = yield* withService((service) =>
          Effect.flip(service.update({ id: second.id, label: null })),
        );
        const emptyPatch = yield* withService((service) =>
          Effect.flip(service.update({ id: first.id })),
        );
        const missing = yield* withService((service) =>
          Effect.flip(service.update({ id: MISSING, label: "x" })),
        );
        return {
          id: first.id,
          renamed,
          keptSame,
          dupLabel,
          clearedFirst,
          dupNull,
          emptyPatch,
          missing,
          audit: yield* readEventsOfKind("providerAccount.updated"),
        };
      }),
    );

    expect(outcome.renamed.label).toBe("work");
    expect(outcome.keptSame.label).toBe("work");
    expect(outcome.clearedFirst.label).toBeNull();
    expect(outcome.dupLabel).toMatchObject({
      error: { code: "conflict", message: expect.stringContaining('"work"') as unknown },
    });
    expect(outcome.dupNull).toMatchObject({
      error: { code: "conflict", message: expect.stringContaining("no label") as unknown },
    });
    expect(outcome.emptyPatch).toMatchObject({ error: { code: "validation" } });
    expect(outcome.missing).toMatchObject({ error: { code: "not_found" } });
    expect(outcome.audit[0]).toMatchObject({
      actor: "user",
      payload: { providerAccountId: outcome.id, fields: ["label"] },
    });
  });

  it("stores and replaces credentials as Secrets without leaking in response or audit, and refuses invalid credential payloads", async () => {
    const provider = buildFakeProviderApi();
    const outcome = await runWithAccounts(
      Effect.gen(function* () {
        const keyAccount = yield* addAccount({ kind: KEY_KIND });
        const machine = yield* addAccount({ kind: MACHINE_KIND, label: "m" });
        const token = yield* addAccount({ kind: TOKEN_KIND, label: "t" });

        const updated = yield* withService((service) =>
          service.update({ id: keyAccount.id, credentials: { apiKey: "sk-secret-value" } }),
        );
        const storedFirst = yield* readStoredSecret(keyAccount.id, "apiKey");
        const namesFirst = yield* readSecretNames(keyAccount.id);

        yield* withService((service) =>
          service.update({ id: keyAccount.id, credentials: { apiKey: "sk-second" } }),
        );
        const storedSecond = yield* readStoredSecret(keyAccount.id, "apiKey");

        const machineRefused = yield* withService((service) =>
          Effect.flip(service.update({ id: machine.id, credentials: { apiKey: "x" } })),
        );
        const tokenRefused = yield* withService((service) =>
          Effect.flip(service.update({ id: token.id, credentials: { apiKey: "pasted" } })),
        );
        const undeclaredField = yield* withService((service) =>
          Effect.flip(
            service.update({ id: keyAccount.id, credentials: { apiKey: "ok", token: "nope" } }),
          ),
        );
        const emptyCreds = yield* withService((service) =>
          Effect.flip(service.update({ id: keyAccount.id, credentials: {} })),
        );

        return {
          updated,
          storedFirst,
          namesFirst,
          storedSecond,
          machineRefused,
          machineNames: yield* readSecretNames(machine.id),
          tokenRefused,
          undeclaredField,
          keyAfterUndeclared: yield* readStoredSecret(keyAccount.id, "apiKey"),
          emptyCreds,
          audit: yield* readEventsOfKind("providerAccount.updated"),
        };
      }),
      provider.client,
    );

    expect(provider.requests.map((r) => r.headers["authorization"])).toEqual([
      "Bearer sk-secret-value",
      "Bearer sk-second",
    ]);
    expect(outcome.storedFirst).toEqual(Option.some("sk-secret-value"));
    expect(outcome.namesFirst).toEqual(["apiKey"]);
    expect(outcome.storedSecond).toEqual(Option.some("sk-second"));
    expect(JSON.stringify(outcome.updated)).not.toContain("sk-secret-value");
    expect(outcome.audit[0]?.payload["fields"]).toEqual(["credentials"]);
    expect(JSON.stringify(outcome.audit)).not.toContain("sk-secret-value");
    expect(outcome.machineRefused).toMatchObject({ error: { code: "validation" } });
    expect(JSON.stringify(outcome.machineRefused)).toContain("take no credentials");
    expect(outcome.machineNames).toEqual([]);
    expect(outcome.tokenRefused).toMatchObject({ error: { code: "validation" } });
    expect(JSON.stringify(outcome.tokenRefused)).toContain("Make a new token");
    expect(JSON.stringify(outcome.undeclaredField)).toContain("no credential field token");
    expect(JSON.stringify(outcome.undeclaredField)).toContain("the fields are apiKey");
    expect(outcome.keyAfterUndeclared).toEqual(Option.some("sk-second"));
    expect(outcome.emptyCreds).toMatchObject({ error: { code: "validation" } });
  });

  it("checks replacement keys atomically, updates identity/generation only on key change, and validates defaultHarnessId", async () => {
    let calls = 0;
    const api = buildFakeProviderApi(() => {
      calls += 1;
      return calls === 2
        ? new Response(JSON.stringify({ error: { message: "invalid x-api-key" } }), { status: 401 })
        : new Response("{}");
    });

    const outcome = await runWithAccounts(
      Effect.gen(function* () {
        const added = yield* addAccount({
          kind: KEY_KIND,
          label: "old",
          defaultHarnessId: BETA_HARNESS_ID,
        });
        yield* pinIdentity(added.id);

        // No runner yet -> changing defaultHarnessId is refused.
        const notInstalled = yield* withService((service) =>
          Effect.flip(service.update({ id: added.id, defaultHarnessId: ALPHA_HARNESS_ID })),
        );

        yield* addRunner("laptop");
        // Label-only update keeps identity, planLabel, and credentialGeneration.
        const afterLabel = yield* withService((service) =>
          service.update({ id: added.id, label: "work" }),
        );
        const genAfterLabel = yield* readCredentialGeneration(added.id);

        // Call 1 (ok): stores key, clears identity/plan, advances credentialGeneration.
        yield* withService((service) =>
          service.update({ id: added.id, credentials: { apiKey: "sk-old" } }),
        );
        const afterKey = yield* withService((service) => service.read(added.id));
        const genAfterKey = yield* readCredentialGeneration(added.id);

        // Call 2 (401): refused atomically; label, defaultHarnessId, and key stay unchanged.
        const refusedReplace = yield* withService((service) =>
          Effect.flip(
            service.update({
              id: added.id,
              label: "new",
              defaultHarnessId: ALPHA_HARNESS_ID,
              credentials: { apiKey: "sk-new" },
            }),
          ),
        );
        const afterRefused = yield* withService((service) => service.read(added.id));
        const keyAfterRefused = yield* readStoredSecret(added.id, "apiKey");

        // Changing defaultHarnessId to a runnable harness succeeds, unusable harness fails.
        const changedHarness = yield* withService((service) =>
          service.update({ id: added.id, defaultHarnessId: ALPHA_HARNESS_ID }),
        );
        const cannotRun = yield* withService((service) =>
          Effect.flip(service.update({ id: added.id, defaultHarnessId: BETA_HARNESS_ID })),
        );

        return {
          notInstalled,
          afterLabel,
          genAfterLabel,
          afterKey,
          genAfterKey,
          refusedReplace,
          afterRefused,
          keyAfterRefused,
          changedHarness,
          cannotRun,
        };
      }),
      api.client,
    );

    expect(JSON.stringify(outcome.notInstalled)).toContain(
      "not installed on any connected machine",
    );
    expect(outcome.afterLabel).toMatchObject({ identity: "old@work.com", planLabel: "Max" });
    expect(outcome.genAfterLabel).toBe(0);
    expect(outcome.afterKey).toMatchObject({ identity: null, planLabel: null });
    expect(outcome.genAfterKey).toBe(1);
    expect(outcome.refusedReplace).toMatchObject({ error: { code: "validation" } });
    expect(outcome.afterRefused).toMatchObject({
      label: "work",
      defaultHarnessId: BETA_HARNESS_ID,
    });
    expect(outcome.keyAfterRefused).toEqual(Option.some("sk-old"));
    expect(outcome.changedHarness.defaultHarnessId).toBe(ALPHA_HARNESS_ID);
    expect(JSON.stringify(outcome.cannotRun)).toContain("cannot run Acme API key accounts");
  });
});

describe("providerAccount.delete", () => {
  const deleteWhileUsed = (
    arrange: (accountId: string) => Effect.Effect<void, unknown, SqlClient.SqlClient>,
  ) =>
    runWithAccounts(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const added = yield* addAccount({ kind: KEY_KIND, label: "work" });
        yield* withService((service) =>
          service.update({ id: added.id, credentials: { apiKey: "sk-secret" } }),
        );
        yield* arrange(added.id);
        const refusal = yield* withService((service) => Effect.flip(service.delete(added.id)));
        const remaining = yield* sql<{ readonly n: number }>`
          SELECT count(*) AS n FROM provider_accounts`;
        return {
          refusal,
          accounts: remaining[0]?.n,
          secretNames: yield* readSecretNames(added.id),
          audit: yield* readEventsOfKind("providerAccount.deleted"),
        };
      }),
    );

  it("deletes a clean account with its secrets and snapshots, preserves exited session history, audits it, and fails not_found for missing", async () => {
    const outcome = await runWithAccounts(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const added = yield* addAccount({ kind: KEY_KIND, label: "work" });
        const runner = yield* addRunner("laptop");
        yield* addSnapshot(added.id, ALPHA_HARNESS_ID, runner);
        yield* withService((service) =>
          service.update({ id: added.id, credentials: { apiKey: "sk-secret" } }),
        );
        yield* addSession(added.id, "exited");
        yield* addUserWithThreadDefault("one", Option.some(MISSING));
        yield* setTextGenerationModel({ providerAccountId: MISSING, model: "mini" });

        const result = yield* withService((service) => service.delete(added.id));
        const missing = yield* withService((service) => Effect.flip(service.delete(MISSING)));

        const accounts = yield* sql<{ readonly n: number }>`
          SELECT count(*) AS n FROM provider_accounts`;
        const snapshots = yield* sql<{ readonly n: number }>`
          SELECT count(*) AS n FROM capability_snapshots`;
        const sessions = yield* sql<{ readonly n: number }>`
          SELECT count(*) AS n FROM sessions WHERE provider_account_id = ${uuidFromString(added.id)}`;
        return {
          result,
          missing,
          id: added.id,
          accounts: accounts[0]?.n,
          snapshots: snapshots[0]?.n,
          sessions: sessions[0]?.n,
          secretNames: yield* readSecretNames(added.id),
          audit: yield* readEventsOfKind("providerAccount.deleted"),
        };
      }),
    );

    expect(outcome.result).toEqual({});
    expect(outcome.missing).toMatchObject({ error: { code: "not_found" } });
    expect(outcome.accounts).toBe(0);
    expect(outcome.snapshots).toBe(0);
    expect(outcome.secretNames).toEqual([]);
    expect(outcome.sessions).toBe(1);
    expect(outcome.audit[0]).toMatchObject({
      actor: "user",
      payload: {
        providerAccountId: outcome.id,
        providerId: ACME_PROVIDER_ID,
        kind: KEY_KIND,
        label: "work",
      },
    });

    for (const value of ["automatic", "off"]) {
      const deleted = await runWithAccounts(
        Effect.gen(function* () {
          const extra = yield* addAccount();
          yield* setTextGenerationModel(value);
          return yield* withService((service) => service.delete(extra.id));
        }),
      );
      expect(deleted, value).toEqual({});
    }
  });

  it("refuses deletion while used by an Agent, assistant, textGeneration.model, user thread defaults, or any active session status", async () => {
    const cases: ReadonlyArray<
      readonly [string, (id: string) => Effect.Effect<void, unknown, SqlClient.SqlClient>, string]
    > = [
      ["Agent", (id) => addAgent(id, "Reviewer"), 'the Agent "Reviewer"'],
      ["assistant", (id) => addAgent(id, "Hercule", "assistant"), 'the assistant "Hercule"'],
      [
        "textGeneration.model",
        (id) => setTextGenerationModel({ providerAccountId: id, model: "mini" }),
        "textGeneration.model",
      ],
      [
        "multi-user thread defaults",
        (id) =>
          Effect.gen(function* () {
            yield* addUserWithThreadDefault("one", Option.some(id));
            yield* addUserWithThreadDefault("two", Option.some(id));
            yield* addUserWithThreadDefault("three", Option.some(MISSING));
            yield* addUserWithThreadDefault("four", Option.none());
          }),
        "2 users (thread.providerAccountId)",
      ],
      ...(["queued", "starting", "idle", "busy"] as const).map(
        (status) =>
          [
            `session:${status}`,
            (id: string) => addSession(id, status),
            "1 session that is queued, starting, idle or busy",
          ] as const,
      ),
    ];

    for (const [label, arrange, expectedMessage] of cases) {
      const outcome = await deleteWhileUsed(arrange);
      expect(outcome.refusal, label).toMatchObject({
        error: {
          code: "invalid_state",
          message: expect.stringContaining(expectedMessage) as unknown,
        },
      });
      expect(outcome.accounts, label).toBe(1);
      expect(outcome.secretNames, label).toEqual(["apiKey"]);
      expect(outcome.audit, label).toEqual([]);
    }
  });

  it("names every blocker at once, and says to change them first", async () => {
    const outcome = await deleteWhileUsed((id) =>
      Effect.gen(function* () {
        yield* addAgent(id, "Reviewer");
        yield* addAgent(id, "Planner");
        yield* addAgent(id, "Hercule", "assistant");
        yield* setTextGenerationModel({ providerAccountId: id, model: "mini" });
        yield* addUserWithThreadDefault("one", Option.some(id));
        yield* addSession(id, "busy");
        yield* addSession(id, "idle");
      }),
    );

    const message = (outcome.refusal as unknown as { error: { message: string } }).error.message;
    expect(message).toContain("Acme · work is still in use");
    expect(message).toContain("Change these first");
    expect(message).toContain('the Agents "Planner", "Reviewer"');
    expect(message).toContain('the assistant "Hercule"');
    expect(message).toContain("textGeneration.model");
    expect(message).toContain("1 user (thread.providerAccountId)");
    expect(message).toContain("2 sessions that are queued, starting, idle or busy");
  });
});

describe("providerAccount.create", () => {
  it("validates API keys, stores the account and Secret without leaking, and stores nothing on 401/unreachable/500", async () => {
    const provider = buildFakeProviderApi();
    const ok = await runWithAccounts(
      Effect.gen(function* () {
        const created = yield* withService((service) =>
          service.create({
            providerId: ACME_PROVIDER_ID,
            kind: KEY_KIND,
            credentials: { apiKey: "sk-secret-value" },
          }),
        );
        return {
          created,
          stored: yield* readStoredSecret(created.id, "apiKey"),
          audit: yield* readEventsOfKind("providerAccount.created"),
        };
      }),
      provider.client,
    );

    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0]?.headers["authorization"]).toBe("Bearer sk-secret-value");
    expect(ok.created).toMatchObject({
      providerId: ACME_PROVIDER_ID,
      kind: KEY_KIND,
      label: null,
      defaultHarnessId: ALPHA_HARNESS_ID,
      expiresAt: null,
      snapshots: [],
    });
    expect(ok.stored).toEqual(Option.some("sk-secret-value"));
    expect(ok.audit).toHaveLength(1);
    expect(ok.audit[0]).toMatchObject({
      actor: "user",
      payload: { providerAccountId: ok.created.id, kind: KEY_KIND },
    });
    expect(JSON.stringify(ok.audit)).not.toContain("sk-secret-value");
    expect(JSON.stringify(ok.created)).not.toContain("sk-secret-value");

    // 401 refusal stores nothing.
    const refused = await runWithAccounts(
      Effect.gen(function* () {
        const failure = yield* withService((service) =>
          Effect.flip(
            service.create({
              providerId: ACME_PROVIDER_ID,
              kind: KEY_KIND,
              credentials: { apiKey: "sk-bad" },
            }),
          ),
        );
        const sql = yield* SqlClient.SqlClient;
        const secrets = yield* sql<{ readonly n: number }>`SELECT count(*) AS n FROM secrets`;
        return {
          failure,
          accounts: yield* countAccounts,
          secrets: secrets[0]?.n,
          audit: yield* readEventsOfKind("providerAccount.created"),
        };
      }),
      refusingProvider().client,
    );
    expect(refused.failure).toMatchObject({
      error: { code: "validation", message: "invalid x-api-key" },
    });
    expect(refused.accounts).toBe(0);
    expect(refused.secrets).toBe(0);
    expect(refused.audit).toEqual([]);

    // Unreachable and 500 fail invalid_state and store nothing.
    for (const [label, answer] of [
      ["unreachable", () => "unreachable" as const],
      ["HTTP 500", () => new Response("down", { status: 500 })],
    ] as const) {
      const outcome = await runWithAccounts(
        Effect.gen(function* () {
          const failure = yield* withService((service) =>
            Effect.flip(
              service.create({
                providerId: ACME_PROVIDER_ID,
                kind: KEY_KIND,
                credentials: { apiKey: "sk-1" },
              }),
            ),
          );
          return { failure, accounts: yield* countAccounts };
        }),
        buildFakeProviderApi(answer).client,
      );
      expect(outcome.failure, label).toMatchObject({ error: { code: "invalid_state" } });
      expect(outcome.accounts, label).toBe(0);
    }
  });

  it("creates machine/token accounts without credentials or HTTP calls, validates kind/provider/credentials, and enforces labels before key checks", async () => {
    const provider = buildFakeProviderApi();
    const outcome = await runWithAccounts(
      Effect.gen(function* () {
        const createFail = (input: Parameters<ProviderAccountService["Service"]["create"]>[0]) =>
          withService((service) => Effect.flip(service.create(input)));

        const machine = yield* withService((service) =>
          service.create({ providerId: ACME_PROVIDER_ID, kind: MACHINE_KIND }),
        );
        const machineNames = yield* readSecretNames(machine.id);

        // Second account without label is refused; with label "work" succeeds; duplicate "work" conflicts.
        const unlabelled = yield* createFail({ providerId: ACME_PROVIDER_ID, kind: MACHINE_KIND });
        const token = yield* withService((service) =>
          service.create({ providerId: ACME_PROVIDER_ID, kind: TOKEN_KIND, label: "work" }),
        );
        const tokenNames = yield* readSecretNames(token.id);
        const taken = yield* createFail({
          providerId: ACME_PROVIDER_ID,
          kind: MACHINE_KIND,
          label: "work",
        });
        // Duplicate label on a key account fails conflict before sending any HTTP request.
        const takenKey = yield* createFail({
          providerId: ACME_PROVIDER_ID,
          kind: KEY_KIND,
          label: "work",
          credentials: { apiKey: "sk-1" },
        });
        const credsOnToken = yield* createFail({
          providerId: ACME_PROVIDER_ID,
          kind: TOKEN_KIND,
          label: "t2",
          credentials: { apiKey: "pasted" },
        });
        const noKey = yield* createFail({
          providerId: ACME_PROVIDER_ID,
          kind: KEY_KIND,
          label: "k2",
        });
        const badProvider = yield* createFail({ providerId: "nobody/nobody", kind: KEY_KIND });
        const badKind = yield* createFail({ providerId: ACME_PROVIDER_ID, kind: "gold" });

        return {
          machine,
          machineNames,
          unlabelled,
          token,
          tokenNames,
          taken,
          takenKey,
          credsOnToken,
          noKey,
          badProvider,
          badKind,
        };
      }),
      provider.client,
    );

    expect(provider.requests).toEqual([]);
    expect(outcome.machine).toMatchObject({
      kind: MACHINE_KIND,
      defaultHarnessId: ALPHA_HARNESS_ID,
    });
    expect(outcome.machineNames).toEqual([]);
    expect(outcome.token).toMatchObject({ kind: TOKEN_KIND, defaultHarnessId: ALPHA_HARNESS_ID });
    expect(outcome.tokenNames).toEqual([]);
    expect(outcome.unlabelled).toMatchObject({
      error: {
        code: "validation",
        details: { issues: [{ message: "Give this one a name, so you can tell them apart." }] },
      },
    });
    expect(outcome.taken).toMatchObject({
      error: { code: "conflict", message: expect.stringContaining('"work"') as unknown },
    });
    expect(outcome.takenKey).toMatchObject({ error: { code: "conflict" } });
    expect(outcome.credsOnToken).toMatchObject({ error: { code: "validation" } });
    expect(JSON.stringify(outcome.credsOnToken)).toContain("Make a new token");
    expect(outcome.noKey).toMatchObject({ error: { code: "validation" } });
    expect(JSON.stringify(outcome.noKey)).toContain("apiKey");
    expect(JSON.stringify(outcome.badProvider)).toContain("providerId");
    expect(JSON.stringify(outcome.badKind)).toContain("api-key");
  });

  it("validates defaultHarnessId against installed runners and harness compatibility", async () => {
    const createWith = (defaultHarnessId: string) =>
      withService((service) =>
        service.create({
          providerId: ACME_PROVIDER_ID,
          kind: KEY_KIND,
          credentials: { apiKey: "sk-1" },
          defaultHarnessId,
        }),
      );

    const outcome = await runWithAccounts(
      Effect.gen(function* () {
        const noRunner = yield* Effect.flip(createWith(ALPHA_HARNESS_ID));
        yield* addRunner("laptop");
        const incompatible = yield* Effect.flip(createWith(BETA_HARNESS_ID));
        const accepted = yield* createWith(ALPHA_HARNESS_ID);
        return { noRunner, incompatible, accepted };
      }),
    );

    expect(outcome.noRunner).toMatchObject({
      error: { code: "validation", details: { issues: [{ path: ["defaultHarnessId"] }] } },
    });
    expect(JSON.stringify(outcome.noRunner)).toContain("not installed on any connected machine");
    expect(JSON.stringify(outcome.incompatible)).toContain("cannot run Acme API key accounts");
    expect(outcome.accepted.defaultHarnessId).toBe(ALPHA_HARNESS_ID);
  });
});

describe("sign-in: prepareSignIn and acceptSignIn", () => {
  it("prepares machine/token sign-in without credentials and refuses key accounts", async () => {
    const outcome = await runWithAccounts(
      Effect.gen(function* () {
        const runner = yield* addRunner("laptop");
        const machine = yield* addAccount({ kind: MACHINE_KIND });
        const token = yield* addAccount({ kind: TOKEN_KIND, label: "tok" });
        const key = yield* addAccount({ kind: KEY_KIND, label: "k" });
        return {
          machine: yield* withService((service) => service.prepareSignIn(machine.id, runner)),
          token: yield* withService((service) => service.prepareSignIn(token.id, runner)),
          keyRefused: yield* withService((service) =>
            Effect.flip(service.prepareSignIn(key.id, runner)),
          ),
        };
      }),
    );

    expect(outcome.machine).toMatchObject({ harnessId: ALPHA_HARNESS_ID, method: "sign-in" });
    expect(outcome.token).toMatchObject({ harnessId: ALPHA_HARNESS_ID, method: "create-token" });
    expect(outcome.token.harnessAccount).not.toHaveProperty("credential");
    expect(outcome.keyRefused).toMatchObject({
      error: {
        code: "invalid_state",
        message: expect.stringContaining("no sign-in step") as unknown,
      },
    });
  });

  it("accepts sign-in storing token Secret with 1yr expiry without leaking, updates identity/generation, and refuses missing/empty token or missing account", async () => {
    const outcome = await runWithAccounts(
      Effect.gen(function* () {
        const runner = yield* addRunner("laptop");
        const token = yield* addAccount({ kind: TOKEN_KIND });
        const machine = yield* addAccount({ kind: MACHINE_KIND, label: "m" });
        yield* pinIdentity(token.id);
        yield* pinIdentity(machine.id);

        const missingToken = yield* withService((service) =>
          Effect.flip(service.acceptSignIn(token.id, runner, ALPHA_HARNESS_ID, undefined)),
        );
        const emptyToken = yield* withService((service) =>
          Effect.flip(service.acceptSignIn(token.id, runner, ALPHA_HARNESS_ID, "")),
        );
        const namesBeforeAccept = yield* readSecretNames(token.id);

        yield* withService((service) =>
          service.acceptSignIn(token.id, runner, ALPHA_HARNESS_ID, "tok-secret"),
        );
        yield* withService((service) =>
          service.acceptSignIn(machine.id, runner, ALPHA_HARNESS_ID, undefined),
        );
        const missingAccount = yield* withService((service) =>
          Effect.flip(service.acceptSignIn(MISSING, runner, ALPHA_HARNESS_ID, "tok")),
        );

        return {
          missingToken,
          emptyToken,
          namesBeforeAccept,
          tokenAccount: yield* withService((service) => service.read(token.id)),
          machineAccount: yield* withService((service) => service.read(machine.id)),
          stored: yield* readStoredSecret(token.id, "token"),
          generations: [
            yield* readCredentialGeneration(token.id),
            yield* readCredentialGeneration(machine.id),
          ],
          audit: yield* readEventsOfKind("providerAccount.signedIn"),
          missingAccount,
        };
      }),
    );

    expect(outcome.missingToken).toMatchObject({ error: { code: "invalid_state" } });
    expect(outcome.emptyToken).toMatchObject({ error: { code: "invalid_state" } });
    expect(outcome.namesBeforeAccept).toEqual([]);
    expect(outcome.stored).toEqual(Option.some("tok-secret"));
    const days = (Date.parse(outcome.tokenAccount.expiresAt ?? "") - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(364);
    expect(days).toBeLessThan(367);
    expect(outcome.tokenAccount).toMatchObject({ identity: null, planLabel: null });
    expect(outcome.machineAccount).toMatchObject({ identity: "old@work.com", planLabel: "Max" });
    expect(outcome.generations).toEqual([1, 1]);
    expect(outcome.audit).toHaveLength(2);
    expect(JSON.stringify(outcome.audit)).not.toContain("tok-secret");
    expect(JSON.stringify(outcome.tokenAccount)).not.toContain("tok-secret");
    expect(outcome.missingAccount).toMatchObject({ error: { code: "not_found" } });
  });
});
