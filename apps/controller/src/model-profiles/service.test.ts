/**
 * Tests the Model Profile operations through their service, on a real
 * database and the real plugin host.
 *
 * The fixture provider Acme has a key kind and a kind signed in on each
 * machine. Its harness `alpha/alpha` lists its own models, and `beta/beta`
 * runs nothing. The database starts with the profile "Main".
 */
import { describe, expect, it } from "vitest";
import { Clock, Effect, Option } from "effect";
import {
  MAX_DISMISSED_NEW_MODELS,
  MAX_DISMISSED_NEW_MODELS_SENT,
  MAX_MODEL_PROFILE_ACCOUNTS,
  MAX_MODEL_PROFILES,
  MAX_MODEL_PROFILE_SECTION_ENTRIES,
  type ModelProfile,
  type ModelProfileUpdateInput,
} from "@hercule/contract";
import * as SqlClient from "effect/sql/SqlClient";
import { CurrentActor, type Actor } from "../actor";
import { mintUuid, nowIso, uuidFromString, withTransaction } from "../db";
import { readEventsOfKind } from "../events/testing";
import { ModelProfileMembership, ProviderAccountService } from "../provider-accounts";
import { ProjectService } from "../projects";
import {
  ACME_PROVIDER_ID,
  addAccount,
  addRunner,
  addSnapshot,
  ALPHA_HARNESS_ID,
  BETA_HARNESS_ID,
  buildAccountPlugins,
  buildMeteredPlugin,
  KEY_KIND,
  MACHINE_KIND,
  METERED,
  METERED_KEY_KIND,
  METERED_PROVIDER_ID,
  storeCredential,
} from "../provider-accounts/testing";
import type { Plugin } from "@hercule/plugin-host";
import {
  buildHarnessDefinition,
  buildProviderDefinition,
  createPluginFixture,
  declareNoTextGeneration,
} from "../plugins/testing";
import { buildModel, runWithProfiles, storeCatalog } from "./testing";
import { modelProfileRepository } from "./repository";
import { ModelProfileService } from "./service";

const MISSING = "0199e0e7-9999-7000-8000-000000000000";

const CURRENT = buildModel("current", { isDefault: true });
const SECOND = buildModel("second");
const OLD = buildModel("old", { isLegacy: true });

/** Reads the profile the migration made. */
const readMain = Effect.gen(function* () {
  const profiles = yield* ModelProfileService;
  const [main] = yield* profiles.query();
  return main!;
});

/**
 * Builds the payload that keeps `profile` as it is read. A test overrides the
 * parts it changes.
 */
const keep = (
  profile: ModelProfile,
  change: Partial<ModelProfileUpdateInput> = {},
): ModelProfileUpdateInput => ({
  expectedRevision: profile.revision,
  name: profile.name,
  accounts: profile.accounts.map((section) => ({
    providerAccountId: section.providerAccountId,
    harnessId: section.harnessId,
    entries: section.entries.map(({ providerAccountId, model, harnessId }) => ({
      providerAccountId,
      model,
      harnessId,
    })),
  })),
  defaultEntry: profile.defaultEntry,
  dismissedNewModels: profile.dismissedNewModels,
  ...change,
});

const entry = (providerAccountId: string, model: string, harnessId: string | null = null) => ({
  providerAccountId,
  model,
  harnessId,
});

const update = (profile: ModelProfile, change: Partial<ModelProfileUpdateInput>) =>
  Effect.flatMap(ModelProfileService, (profiles) =>
    profiles.update({ id: profile.id, ...keep(profile, change) }),
  );

/** Adds a key account, stores its key and its catalog, and returns its id. */
const addReadyKeyAccount = (label: string, models = [CURRENT, SECOND, OLD]) =>
  Effect.gen(function* () {
    const account = yield* addAccount({ kind: KEY_KIND, label });
    yield* storeCredential(account.id, "apiKey");
    yield* storeCatalog(account.id, models);
    return account.id;
  });

describe("modelProfile.update", () => {
  it("stores the exact model for one sent as an alias", async () => {
    const outcome = await runWithProfiles(
      Effect.gen(function* () {
        const accountId = yield* addReadyKeyAccount("work", [
          { ...CURRENT, aliases: ["opus"] },
          { ...SECOND, aliases: ["sonnet"] },
        ]);
        const written = yield* update(yield* readMain, {
          accounts: [
            { providerAccountId: accountId, harnessId: null, entries: [entry(accountId, "opus")] },
          ],
          defaultEntry: entry(accountId, "opus"),
          dismissedNewModels: [{ providerAccountId: accountId, model: "later" }],
        });
        return { accountId, written };
      }),
    );

    expect(outcome.written.accounts[0]?.entries.map((one) => one.model)).toEqual(["current"]);
    expect(outcome.written.defaultEntry).toEqual(entry(outcome.accountId, "current"));
  });

  it("replaces the whole profile, raises the revision, audits the write, and refuses stale revision, missing id, and duplicate name", async () => {
    const outcome = await runWithProfiles(
      Effect.gen(function* () {
        const accountId = yield* addReadyKeyAccount("work");
        const main = yield* readMain;
        const written = yield* update(main, {
          name: "Daily",
          accounts: [
            {
              providerAccountId: accountId,
              harnessId: null,
              entries: [entry(accountId, "second"), entry(accountId, "current")],
            },
          ],
          defaultEntry: entry(accountId, "second"),
          dismissedNewModels: [{ providerAccountId: accountId, model: "future" }],
        });
        const reread = yield* readMain;
        const audit = yield* readEventsOfKind("modelProfile.updated");

        // Stale revision fails with conflict naming the current revision.
        const staleFailure = yield* Effect.flip(update(main, { name: "Second" }));

        // Missing profile id fails not_found.
        const profiles = yield* ModelProfileService;
        const missingFailure = yield* Effect.flip(
          profiles.update({ id: MISSING, ...keep(written) }),
        );

        // Duplicate name fails validation on name.
        const sql = yield* SqlClient.SqlClient;
        const at = yield* nowIso;
        yield* withTransaction(
          sql,
          sql`
          INSERT INTO model_profiles (id, name, revision, body, created_at, updated_at)
          VALUES (${mintUuid()}, 'Work', 1,
                  '{"accounts":[],"defaultEntry":null,"dismissedNewModels":[]}', ${at}, ${at})
        `,
        );
        const dupNameFailure = yield* Effect.flip(update(written, { name: "Work" }));

        return {
          accountId,
          written,
          reread,
          audit,
          staleFailure,
          missingFailure,
          dupNameFailure,
        };
      }),
    );

    expect(outcome.reread).toEqual(outcome.written);
    expect(outcome.written).toMatchObject({
      name: "Daily",
      revision: 2,
      defaultEntry: entry(outcome.accountId, "second"),
      dismissedNewModels: [{ providerAccountId: outcome.accountId, model: "future" }],
    });
    expect(outcome.written.accounts[0]?.entries.map((one) => one.model)).toEqual([
      "second",
      "current",
    ]);
    expect(outcome.audit).toHaveLength(1);
    expect(outcome.audit[0]).toMatchObject({
      actor: "user",
      payload: { modelProfileId: outcome.written.id, revision: 2 },
    });
    expect(outcome.staleFailure).toMatchObject({
      error: {
        code: "conflict",
        message:
          "The profile changed since you read it (now revision 2). Read it again and make your change on that.",
      },
    });
    expect(outcome.missingFailure).toMatchObject({ error: { code: "not_found" } });
    expect(outcome.dupNameFailure).toMatchObject({
      error: {
        code: "validation",
        details: {
          issues: [{ path: ["name"], message: expect.stringContaining("Work") as unknown }],
        },
      },
    });
  });

  it("enforces bounds on accounts, section entries, dismissed models, and harness ids, and accepts the exact limits", async () => {
    const tooMany = (count: number) => Array.from({ length: count });

    const outcome = await runWithProfiles(
      Effect.gen(function* () {
        const accountId = yield* addReadyKeyAccount("work");
        const main = yield* readMain;

        const overAccounts = yield* Effect.flip(
          update(main, {
            accounts: tooMany(MAX_MODEL_PROFILE_ACCOUNTS + 1).map(() => ({
              providerAccountId: accountId,
              harnessId: null,
              entries: [],
            })),
            defaultEntry: null,
          }),
        );
        const overEntries = yield* Effect.flip(
          update(main, {
            accounts: [
              {
                providerAccountId: accountId,
                harnessId: null,
                entries: tooMany(MAX_MODEL_PROFILE_SECTION_ENTRIES + 1).map((_, index) =>
                  entry(accountId, `model-${String(index)}`),
                ),
              },
            ],
            defaultEntry: entry(accountId, "model-0"),
          }),
        );
        const overDismissed = yield* Effect.flip(
          update(main, {
            dismissedNewModels: tooMany(MAX_DISMISSED_NEW_MODELS_SENT + 1).map((_, index) => ({
              providerAccountId: accountId,
              model: `model-${String(index)}`,
            })),
          }),
        );
        const emptyHarness = yield* Effect.flip(
          update(main, {
            accounts: [{ providerAccountId: accountId, harnessId: "", entries: [] }],
            defaultEntry: null,
          }),
        );
        const longHarness = yield* Effect.flip(
          update(main, {
            accounts: [
              {
                providerAccountId: accountId,
                harnessId: null,
                entries: [entry(accountId, "current", "h".repeat(513))],
              },
            ],
            defaultEntry: entry(accountId, "current", "h".repeat(513)),
          }),
        );
        const atLimits = yield* update(main, {
          accounts: [
            {
              providerAccountId: accountId,
              harnessId: null,
              entries: tooMany(MAX_MODEL_PROFILE_SECTION_ENTRIES).map((_, index) =>
                entry(accountId, `model-${String(index)}`),
              ),
            },
          ],
          defaultEntry: entry(accountId, "model-0"),
          dismissedNewModels: tooMany(MAX_DISMISSED_NEW_MODELS).map((_, index) => ({
            providerAccountId: accountId,
            model: `gone-${String(index)}`,
          })),
        });
        return {
          overAccounts,
          overEntries,
          overDismissed,
          emptyHarness,
          longHarness,
          atLimits,
        };
      }),
    );

    expect(outcome.overAccounts, "over accounts").toMatchObject({ error: { code: "validation" } });
    expect(outcome.overEntries, "over entries").toMatchObject({ error: { code: "validation" } });
    expect(outcome.overDismissed, "over dismissed").toMatchObject({
      error: { code: "validation" },
    });
    expect(outcome.emptyHarness, "empty harness").toMatchObject({ error: { code: "validation" } });
    expect(outcome.longHarness, "long harness").toMatchObject({ error: { code: "validation" } });
    expect(outcome.atLimits.accounts[0]?.entries).toHaveLength(MAX_MODEL_PROFILE_SECTION_ENTRIES);
    expect(outcome.atLimits.dismissedNewModels).toHaveLength(MAX_DISMISSED_NEW_MODELS);
  });

  it("enforces harness-listed models on added entries while keeping held entries and ignoring unprobed harnesses", async () => {
    const section = (accountId: string, models: ReadonlyArray<string>) => ({
      providerAccountId: accountId,
      harnessId: null,
      entries: models.map((model) => entry(accountId, model)),
    });

    const outcome = await runWithProfiles(
      Effect.gen(function* () {
        const accountId = yield* addReadyKeyAccount("work");
        // Before any probe, adding "current" is accepted and not flagged as harness-lacks-model.
        const held = yield* update(yield* readMain, {
          accounts: [section(accountId, ["current"])],
          defaultEntry: entry(accountId, "current"),
        });
        const runner = yield* addRunner("laptop");
        yield* addSnapshot(accountId, ALPHA_HARNESS_ID, runner, {
          harnessVersion: "1.2.3",
          usage: null,
          auth: { status: "ok" },
          models: [SECOND],
        });
        const refused = yield* Effect.flip(
          update(held, { accounts: [section(accountId, ["current", "old"])] }),
        );
        const kept = yield* update(held, {
          accounts: [section(accountId, ["current", "second"])],
        });
        const listedOnly = yield* update(kept, {
          accounts: [section(accountId, ["second"])],
          defaultEntry: entry(accountId, "second"),
        });
        return { held, refused, kept, listedOnly };
      }),
    );

    expect(outcome.held.accounts[0]?.entries[0]?.problem?.reason).not.toBe("harness-lacks-model");
    expect(outcome.refused).toMatchObject({
      error: {
        code: "validation",
        details: {
          issues: [
            {
              path: ["accounts", "0", "entries", "1", "model"],
              message: expect.stringContaining("does not list old") as unknown,
            },
          ],
        },
      },
    });
    expect(
      outcome.kept.accounts[0]?.entries.map((one) => [one.model, one.problem?.reason]),
    ).toEqual([
      ["current", "harness-lacks-model"],
      ["second", undefined],
    ]);
    expect(outcome.listedOnly.accounts[0]?.entries[0]?.problem).toBeNull();
  });

  describe("without the grant to read accounts", () => {
    const writerOnly: Actor = {
      _tag: "session",
      sessionId: "0199f0b7-0002-7000-8000-000000000000",
      profileId: "0199f0b7-0003-7000-8000-000000000000",
      grants: ["infra.write"],
      profileGrants: ["infra.write"],
      assistantId: null,
      agentId: null,
    };

    it("updates a profile and stamps the session, though providerAccount.query is not granted", async () => {
      const outcome = await runWithProfiles(
        Effect.gen(function* () {
          const accountId = yield* addReadyKeyAccount("work");
          const main = yield* readMain;
          const written = yield* update(main, {
            accounts: [
              {
                providerAccountId: accountId,
                harnessId: null,
                entries: [entry(accountId, "current")],
              },
            ],
            defaultEntry: entry(accountId, "current"),
          }).pipe(Effect.provideService(CurrentActor, writerOnly));
          return { written, audit: yield* readEventsOfKind("modelProfile.updated") };
        }),
      );

      expect(outcome.written.accounts[0]?.entries[0]?.name).toBe("Model current");
      expect(outcome.audit[0]).toMatchObject({ actor: `session:${writerOnly.sessionId}` });
    });
  });

  it("refuses invalid account, section, harness, and default-entry shapes with validation issues", async () => {
    const section = (
      providerAccountId: string,
      entries: ReadonlyArray<ReturnType<typeof entry>>,
      harnessId: string | null = null,
    ) => ({
      providerAccountId,
      harnessId,
      entries,
    });

    const issues = (failure: unknown): ReadonlyArray<string> =>
      (
        failure as { error: { details: { issues: ReadonlyArray<{ message: string }> } } }
      ).error.details.issues.map((issue) => issue.message);

    const outcomes = await runWithProfiles(
      Effect.gen(function* () {
        const accountId = yield* addReadyKeyAccount("work");
        const machineId = (yield* addAccount({ kind: MACHINE_KIND, label: "home" })).id;
        const main = yield* readMain;

        const cases: ReadonlyArray<readonly [string, Partial<ModelProfileUpdateInput>]> = [
          ["missing account", { accounts: [section(MISSING, [])], defaultEntry: null }],
          [
            "duplicate account section",
            { accounts: [section(accountId, []), section(accountId, [])], defaultEntry: null },
          ],
          [
            "entry of another account",
            {
              accounts: [section(accountId, [entry(machineId, "current")])],
              defaultEntry: entry(machineId, "current"),
            },
          ],
          [
            "same model twice in one harness",
            {
              accounts: [
                section(accountId, [
                  entry(accountId, "current"),
                  entry(accountId, "current", ALPHA_HARNESS_ID),
                ]),
              ],
              defaultEntry: entry(accountId, "current"),
            },
          ],
          [
            "harness kind does not allow",
            {
              accounts: [section(machineId, [entry(machineId, "current", BETA_HARNESS_ID)])],
              defaultEntry: entry(machineId, "current", BETA_HARNESS_ID),
            },
          ],
          [
            "section harness cannot run account",
            { accounts: [section(accountId, [], BETA_HARNESS_ID)], defaultEntry: null },
          ],
          [
            "default entry not among entries",
            {
              accounts: [section(accountId, [entry(accountId, "current")])],
              defaultEntry: entry(accountId, "second"),
            },
          ],
          [
            "no default entry on sent entries",
            { accounts: [section(accountId, [entry(accountId, "current")])], defaultEntry: null },
          ],
        ];

        const results: Record<string, unknown> = {};
        for (const [label, change] of cases) {
          results[label] = yield* Effect.flip(update(main, change));
        }
        return results;
      }),
    );

    expect(outcomes["missing account"]).toMatchObject({ error: { code: "validation" } });
    expect(issues(outcomes["missing account"])).toEqual(["no such provider account"]);
    expect(issues(outcomes["duplicate account section"])).toEqual([
      expect.stringContaining("in the profile twice"),
    ]);
    expect(issues(outcomes["entry of another account"])).toEqual([
      expect.stringContaining("account of the section"),
    ]);
    expect(issues(outcomes["same model twice in one harness"])).toEqual([
      expect.stringMatching(
        /^current is already in this section in Harness \w+; an account's model appears once per harness$/,
      ),
    ]);
    expect(issues(outcomes["harness kind does not allow"])).toEqual([
      expect.stringContaining("does not allow"),
    ]);
    expect(issues(outcomes["section harness cannot run account"])).toEqual([
      expect.stringContaining("cannot run"),
    ]);
    expect(issues(outcomes["default entry not among entries"])).toEqual([
      expect.stringContaining("one of the profile's entries"),
    ]);
    expect(issues(outcomes["no default entry on sent entries"])).toEqual([
      expect.stringContaining("no default entry"),
    ]);
  });

  describe("a section sent without entries", () => {
    it("fills Default Selection when catalog exists, and refuses when harness is known not to list some", async () => {
      const outcome = await runWithProfiles(
        Effect.gen(function* () {
          const accountId = yield* addReadyKeyAccount("work");
          const written = yield* update(yield* readMain, {
            accounts: [{ providerAccountId: accountId, harnessId: null }],
          });
          const probedId = yield* addReadyKeyAccount("probed");
          const runner = yield* addRunner("laptop");
          yield* addSnapshot(probedId, ALPHA_HARNESS_ID, runner, {
            harnessVersion: "1.2.3",
            usage: null,
            auth: { status: "ok" },
            models: [SECOND],
          });
          const refused = yield* Effect.flip(
            update(written, {
              accounts: [{ providerAccountId: probedId, harnessId: null }],
              defaultEntry: null,
            }),
          );
          return { accountId, written, refused };
        }),
      );

      const [section] = outcome.written.accounts;
      expect(section?.selectionPending).toBe(false);
      // The legacy model is not selected, and the catalog's default becomes the profile's.
      expect(section?.entries.map((one) => one.model)).toEqual(["current", "second"]);
      expect(outcome.written.defaultEntry).toEqual(entry(outcome.accountId, "current"));
      expect(outcome.refused).toMatchObject({
        error: {
          code: "validation",
          details: {
            issues: [
              {
                path: ["accounts", "0", "entries"],
                message: expect.stringMatching(
                  /does not list current .*Send the entries/,
                ) as unknown,
              },
            ],
          },
        },
      });
    });

    it("waits for the first catalog read, stays pending on re-send, fills once on arrival, and marks models the harness lacks", async () => {
      const outcome = await runWithProfiles(
        Effect.gen(function* () {
          const account = yield* addAccount({ kind: KEY_KIND, label: "work" });
          const pending = yield* update(yield* readMain, {
            accounts: [{ providerAccountId: account.id, harnessId: null }],
          });
          const stillPending = yield* update(pending, {
            accounts: [{ providerAccountId: account.id, harnessId: null }],
          });
          const sql = yield* SqlClient.SqlClient;
          const membership = yield* ModelProfileMembership;
          const fill = (id: string, models: ReadonlyArray<string>, defaultModel: string | null) =>
            withTransaction(
              sql,
              membership.applyCatalog(
                { id, defaultHarnessId: ALPHA_HARNESS_ID },
                { replacements: new Map(), selection: { models, defaultModel } },
              ),
            );
          yield* fill(account.id, ["second", "current"], "current");
          yield* fill(account.id, ["other"], null);
          const afterFill = yield* readMain;

          // A second pending account that already has a probe missing "current" keeps every selected model and marks it.
          const probed = yield* addAccount({ kind: KEY_KIND, label: "probed" });
          yield* storeCredential(probed.id, "apiKey");
          const runner = yield* addRunner("desk");
          yield* addSnapshot(probed.id, ALPHA_HARNESS_ID, runner, {
            harnessVersion: "1.2.3",
            usage: null,
            auth: { status: "ok" },
            models: [SECOND],
          });
          yield* update(afterFill, {
            accounts: [{ providerAccountId: probed.id, harnessId: null }],
            defaultEntry: null,
          });
          yield* fill(probed.id, ["current", "second"], "current");
          const afterProbedFill = yield* readMain;

          return {
            account,
            pending,
            stillPending,
            afterFill,
            afterProbedFill,
          };
        }),
      );

      expect(outcome.pending.accounts[0]).toMatchObject({ selectionPending: true, entries: [] });
      expect(outcome.pending.defaultEntry).toBeNull();
      expect(outcome.stillPending.accounts[0]?.selectionPending).toBe(true);
      expect(outcome.afterFill.revision).toBe(outcome.stillPending.revision + 1);
      expect(outcome.afterFill.accounts[0]?.selectionPending).toBe(false);
      expect(outcome.afterFill.accounts[0]?.entries.map((one) => one.model)).toEqual([
        "second",
        "current",
      ]);
      expect(outcome.afterFill.defaultEntry).toEqual(entry(outcome.account.id, "current"));
      // Once filled, a section is not filled again.
      expect(
        outcome.afterProbedFill.accounts[0]?.entries.map((one) => [one.model, one.problem?.reason]),
      ).toEqual([
        ["current", "harness-lacks-model"],
        ["second", undefined],
      ]);
    });
  });
});

describe("a deleted account", () => {
  it("leaves every profile, moving defaultEntry to the first remaining entry or null when none remain", async () => {
    const outcome = await runWithProfiles(
      Effect.gen(function* () {
        const first = yield* addReadyKeyAccount("work");
        const second = yield* addReadyKeyAccount("home");
        yield* update(yield* readMain, {
          accounts: [
            { providerAccountId: first, harnessId: null, entries: [entry(first, "current")] },
            {
              providerAccountId: second,
              harnessId: null,
              entries: [entry(second, "second"), entry(second, "current")],
            },
          ],
          defaultEntry: entry(first, "current"),
          dismissedNewModels: [{ providerAccountId: first, model: "old" }],
        });
        const before = yield* readMain;
        const accounts = yield* ProviderAccountService;
        yield* accounts.delete(first);
        const afterFirst = yield* readMain;
        yield* accounts.delete(second);
        const afterSecond = yield* readMain;
        return { before, afterFirst, afterSecond, second };
      }),
    );

    expect(outcome.afterFirst.revision).toBe(outcome.before.revision + 1);
    expect(outcome.afterFirst.accounts.map((section) => section.providerAccountId)).toEqual([
      outcome.second,
    ]);
    expect(outcome.afterFirst.defaultEntry).toEqual(entry(outcome.second, "second"));
    expect(outcome.afterFirst.dismissedNewModels).toEqual([]);
    expect(outcome.afterSecond.accounts).toEqual([]);
    expect(outcome.afterSecond.defaultEntry).toBeNull();
  });
});

describe("resolving entries", () => {
  /** Puts one entry of the account in Main, as its only entry and default. */
  const putEntry = (accountId: string, model: string, harnessId: string | null = null) =>
    Effect.flatMap(readMain, (main) =>
      update(main, {
        accounts: [
          {
            providerAccountId: accountId,
            harnessId: null,
            entries: [entry(accountId, model, harnessId)],
          },
        ],
        defaultEntry: entry(accountId, model, harnessId),
      }),
    ).pipe(Effect.map((profile) => profile.accounts[0]!.entries[0]!));

  it("resolves harness precedence, options, and canGenerateText across ready and unsupported harnesses", async () => {
    const supported = await runWithProfiles(
      Effect.gen(function* () {
        const accountId = yield* addReadyKeyAccount("work");
        // Without a runner connected, canGenerateText is still true in a harness that supports it.
        const noRunner = yield* putEntry(accountId, "current");

        const runner = yield* addRunner("laptop");
        yield* addSnapshot(accountId, ALPHA_HARNESS_ID, runner, {
          harnessVersion: "1.2.3",
          usage: null,
          auth: { status: "ok" },
          models: [
            buildModel("current", {
              options: [
                {
                  id: "effort",
                  label: "Effort",
                  kind: "select",
                  choices: [{ value: "high", label: "High" }],
                  default: "high",
                },
              ],
            }),
          ],
        });
        const ready = yield* putEntry(accountId, "current");

        // Harness precedence: entry > section > account default.
        const betaAccount = yield* addAccount({
          kind: KEY_KIND,
          label: "beta-default",
          defaultHarnessId: BETA_HARNESS_ID,
        });
        const writeHarness = (sectionHarnessId: string | null, entryHarnessId: string | null) =>
          Effect.flatMap(readMain, (main) =>
            update(main, {
              accounts: [
                {
                  providerAccountId: betaAccount.id,
                  harnessId: sectionHarnessId,
                  entries: [entry(betaAccount.id, "current", entryHarnessId)],
                },
              ],
              defaultEntry: entry(betaAccount.id, "current", entryHarnessId),
            }),
          ).pipe(Effect.map((profile) => profile.accounts[0]!.entries[0]!.resolvedHarnessId));
        const precedence = [
          yield* writeHarness(null, null),
          yield* writeHarness(ALPHA_HARNESS_ID, null),
          yield* writeHarness(null, ALPHA_HARNESS_ID),
        ];

        return { noRunner, ready, precedence };
      }),
    );

    const unsupported = await runWithProfiles(
      Effect.gen(function* () {
        const accountId = yield* addReadyKeyAccount("work");
        return yield* putEntry(accountId, "current");
      }),
      buildAccountPlugins().map((plugin) =>
        plugin.manifest.id === "alpha" ? declareNoTextGeneration(plugin) : plugin,
      ),
    );

    expect(supported.noRunner.canGenerateText).toBe(true);
    expect(supported.noRunner.problem?.reason).toBe("no-runner");
    expect(supported.ready).toMatchObject({
      resolvedHarnessId: ALPHA_HARNESS_ID,
      name: "Model current",
      imageInput: null,
      problem: null,
    });
    expect(supported.ready.options.map((option) => option.id)).toEqual(["effort"]);
    expect(supported.precedence).toEqual([BETA_HARNESS_ID, ALPHA_HARNESS_ID, ALPHA_HARNESS_ID]);
    expect(unsupported.canGenerateText).toBe(false);
  });

  it("reports account and runner problems: credential-missing, harness-missing, harness-not-allowed, and not-signed-in until signed in", async () => {
    const missingBinary = await runWithProfiles(
      Effect.gen(function* () {
        const accountId = yield* addReadyKeyAccount("work");
        yield* addRunner("laptop", { binaryPresent: false });
        return yield* putEntry(accountId, "current");
      }),
    );
    expect(missingBinary.problem).toMatchObject({ reason: "harness-missing" });

    const outcome = await runWithProfiles(
      Effect.gen(function* () {
        const laptop = yield* addRunner("laptop");
        yield* addRunner("desk");

        const noKey = yield* addAccount({ kind: KEY_KIND, label: "no-key" });
        yield* storeCatalog(noKey.id, [CURRENT]);
        const credentialMissing = yield* putEntry(noKey.id, "current");

        const betaAccount = yield* addAccount({
          kind: KEY_KIND,
          defaultHarnessId: BETA_HARNESS_ID,
        });
        const harnessNotAllowed = yield* putEntry(betaAccount.id, "current");

        const machine = yield* addAccount({ kind: MACHINE_KIND, label: "home" });
        yield* storeCatalog(machine.id, [CURRENT]);
        const notSignedIn = yield* putEntry(machine.id, "current");

        yield* addSnapshot(machine.id, ALPHA_HARNESS_ID, laptop, {
          harnessVersion: "1.2.3",
          usage: null,
          auth: { status: "ok", identity: "me@example.com" },
          models: [CURRENT],
        });
        const signedIn = yield* putEntry(machine.id, "current");

        return { credentialMissing, harnessNotAllowed, notSignedIn, signedIn };
      }),
    );

    expect(outcome.credentialMissing.problem).toEqual({
      reason: "credential-missing",
      message: expect.stringContaining("Add one") as unknown,
    });
    expect(outcome.harnessNotAllowed.problem).toMatchObject({
      reason: "harness-not-allowed",
      message: expect.stringContaining("cannot run") as unknown,
    });
    // beta declares text generation, but cannot run this account, so nothing may be picked there.
    expect(outcome.harnessNotAllowed.canGenerateText).toBe(false);
    expect(outcome.notSignedIn.problem).toEqual({
      reason: "not-signed-in",
      message: expect.stringMatching(/Acme · home.*laptop/) as unknown,
    });
    expect(outcome.signedIn.problem).toBeNull();
  });

  it("says to install a missing harness, and to update Hercule on a machine whose build has no adapter for it", async () => {
    // Each runner is in `harness-missing` for the account in alpha; what its
    // facts say decides the remedy.
    const problemWith = (
      runners: ReadonlyArray<{ readonly name: string } & Parameters<typeof addRunner>[1]>,
    ) =>
      runWithProfiles(
        Effect.gen(function* () {
          const accountId = yield* addReadyKeyAccount("work");
          for (const { name, ...facts } of runners) yield* addRunner(name, facts);
          return (yield* putEntry(accountId, "current")).problem;
        }),
      );

    const notInstalled = await problemWith([{ name: "laptop", binaryPresent: false }]);
    const noAdapter = await problemWith([{ name: "moss", adapters: [BETA_HARNESS_ID] }]);
    const both = await problemWith([
      { name: "laptop", binaryPresent: false },
      { name: "moss", adapters: [BETA_HARNESS_ID] },
    ]);
    const notReported = await problemWith([{ name: "fresh", saidHello: false }]);

    expect(notInstalled).toEqual({
      reason: "harness-missing",
      message: "Harness alpha is not installed on laptop. Install it there.",
    });
    expect(noAdapter).toEqual({
      reason: "harness-missing",
      message: "Hercule on moss cannot run Harness alpha. Update Hercule there.",
    });
    expect(both).toEqual({
      reason: "harness-missing",
      message:
        "Harness alpha is not installed on laptop. Install it there. Hercule on moss cannot run Harness alpha. Update Hercule there.",
    });
    // A runner that has not said hello has listed no adapters yet, so nothing says its build lacks one.
    expect(notReported).toEqual({
      reason: "harness-missing",
      message: "Harness alpha is not installed on fresh. Install it there.",
    });
  });

  it("reports catalog and probe model problems, tolerating unread catalogs and missing probes", async () => {
    const outcome = await runWithProfiles(
      Effect.gen(function* () {
        const runner = yield* addRunner("laptop");

        // Unread catalog: says nothing about the model.
        const unread = yield* addAccount({ kind: KEY_KIND, label: "unread" });
        yield* storeCredential(unread.id, "apiKey");
        const unreadEntry = yield* putEntry(unread.id, "current");

        // Missing probe: does not assume the harness lacks the model.
        const unprobedId = yield* addReadyKeyAccount("unprobed");
        const unprobedEntry = yield* putEntry(unprobedId, "current");

        // Model never in catalog / left catalog without a probe.
        const leftId = yield* addReadyKeyAccount("left", [SECOND]);
        const leftEntry = yield* putEntry(leftId, "current");

        // The catalog came from another machine, and this one still lists the model.
        yield* addSnapshot(leftId, ALPHA_HARNESS_ID, runner, {
          harnessVersion: "1.2.3",
          usage: null,
          auth: { status: "ok" },
          models: [CURRENT],
        });
        const leftWithProbe = (yield* readMain).accounts[0]!.entries[0]!;

        // Harness lists its own models and does not list this held entry.
        const lacksId = yield* addReadyKeyAccount("lacks");
        yield* putEntry(lacksId, "current");
        yield* addSnapshot(lacksId, ALPHA_HARNESS_ID, runner, {
          harnessVersion: "1.2.3",
          usage: null,
          auth: { status: "ok" },
          models: [SECOND],
        });
        const lacksEntry = (yield* readMain).accounts[0]!.entries[0]!;

        return { unreadEntry, unprobedEntry, leftEntry, leftWithProbe, lacksEntry };
      }),
    );

    expect(outcome.unreadEntry.problem).toBeNull();
    expect(outcome.unprobedEntry.problem).toBeNull();
    expect(outcome.leftEntry.problem).toEqual({
      reason: "model-left-catalog",
      message: expect.stringMatching(/^.* no longer lists current\.$/) as unknown,
    });
    expect(outcome.leftEntry.name).toBe("current");
    expect(outcome.leftWithProbe.problem).toBeNull();
    expect(outcome.leftWithProbe.name).toBe("Model current");
    expect(outcome.lacksEntry.problem).toEqual({
      reason: "harness-lacks-model",
      message: expect.stringContaining("current") as unknown,
    });
  });
});

describe("resolving an entry for a model the harness does not list", () => {
  const WIDE = "wide/wide";
  const API_PROVIDER = "apiprov/apiprov";

  /**
   * A provider that reads its catalog from its API, and `wide`, a harness that
   * runs any model of it (as pi runs any OpenRouter model), beside the Acme
   * fixtures.
   */
  const plugins = (): ReadonlyArray<Plugin> => [
    ...buildAccountPlugins(),
    createPluginFixture({
      id: "wide",
      definitions: [
        buildHarnessDefinition("wide", [
          {
            providerId: API_PROVIDER,
            kinds: [{ kind: "api-key", modelArgument: "{model}" }],
            models: "all",
          },
        ]),
      ],
    }).plugin,
    createPluginFixture({
      id: "apiprov",
      capabilities: ["providers"],
      definitions: [],
      providers: [
        {
          ...buildProviderDefinition("apiprov", [WIDE]),
          catalogSource: {
            kind: "provider-api",
            url: "https://api.example.com/v1/models",
            headers: { authorization: "Bearer {apiKey}" },
          },
        },
      ],
      providerOptions: { parseCatalogBody: () => [] },
    }).plugin,
  ];

  const VISION = buildModel("vision", { imageInput: { maxBytes: 2_000_000 } });
  const TEXT_ONLY = buildModel("text-only");

  it("uses catalog imageInput for wide harnesses, prefers harness-listed models with options, and ignores catalog imageInput for self-listing harnesses", async () => {
    const effort = {
      id: "effort",
      label: "Effort",
      kind: "select" as const,
      choices: [{ value: "high", label: "High" }],
      default: "high",
    };

    const outcome = await runWithProfiles(
      Effect.gen(function* () {
        const wideAccount = yield* addAccount({ providerId: API_PROVIDER, defaultHarnessId: WIDE });
        yield* storeCredential(wideAccount.id, "apiKey");
        yield* storeCatalog(wideAccount.id, [VISION, TEXT_ONLY]);

        const putOne = (accountId: string, model: string) =>
          Effect.flatMap(readMain, (main) =>
            update(main, {
              accounts: [
                {
                  providerAccountId: accountId,
                  harnessId: null,
                  entries: [entry(accountId, model)],
                },
              ],
              defaultEntry: entry(accountId, model),
            }),
          ).pipe(Effect.map((profile) => profile.accounts[0]!.entries[0]!));

        const vision = yield* putOne(wideAccount.id, "vision");
        const textOnly = yield* putOne(wideAccount.id, "text-only");

        const runner = yield* addRunner("laptop");
        yield* addSnapshot(wideAccount.id, WIDE, runner, {
          harnessVersion: "1.0.0",
          usage: null,
          auth: { status: "ok" },
          models: [buildModel("vision", { imageInput: null, options: [effort] })],
        });
        const harnessListed = yield* putOne(wideAccount.id, "vision");

        const selfListingId = yield* addReadyKeyAccount("work", [
          buildModel("current", { imageInput: { maxBytes: null } }),
        ]);
        const selfListing = yield* putOne(selfListingId, "current");

        return { vision, textOnly, harnessListed, selfListing };
      }),
      plugins(),
    );

    expect(outcome.vision).toMatchObject({ imageInput: { maxBytes: 2_000_000 }, options: [] });
    expect(outcome.textOnly).toMatchObject({ imageInput: null, options: [] });
    expect(outcome.harnessListed.imageInput).toBeNull();
    expect(outcome.harnessListed.options.map((option) => option.id)).toEqual(["effort"]);
    expect(outcome.selfListing.imageInput).toBeNull();
  });
});

describe("reading the starting entry", () => {
  it("resolves starting entry harness from entry, section, or account default, and returns none when absent", async () => {
    const outcome = await runWithProfiles(
      Effect.gen(function* () {
        const account = yield* addAccount({
          kind: KEY_KIND,
          label: "work",
          defaultHarnessId: BETA_HARNESS_ID,
        });
        const repository = yield* modelProfileRepository;
        const writeAndRead = (sectionHarnessId: string | null, entryHarnessId: string | null) =>
          Effect.gen(function* () {
            const main = yield* readMain;
            const chosen = entry(account.id, "current", entryHarnessId);
            yield* update(main, {
              accounts: [
                {
                  providerAccountId: account.id,
                  harnessId: sectionHarnessId,
                  entries: [chosen],
                },
              ],
              defaultEntry: chosen,
            });
            return yield* repository.readStartingEntry(main.id);
          });

        const fromEntry = yield* writeAndRead(null, ALPHA_HARNESS_ID);
        const fromSection = yield* writeAndRead(ALPHA_HARNESS_ID, null);
        const fromAccount = yield* writeAndRead(null, null);

        const main = yield* readMain;
        yield* update(main, { accounts: [], defaultEntry: null });
        const noDefault = yield* repository.readStartingEntry(main.id);
        const missingProfile = yield* repository.readStartingEntry(MISSING);

        return {
          accountId: account.id,
          fromEntry,
          fromSection,
          fromAccount,
          noDefault,
          missingProfile,
        };
      }),
    );

    expect(outcome.fromEntry).toEqual(
      Option.some({
        providerAccountId: outcome.accountId,
        harnessId: ALPHA_HARNESS_ID,
        model: "current",
      }),
    );
    expect(outcome.fromSection).toEqual(
      Option.some({
        providerAccountId: outcome.accountId,
        harnessId: ALPHA_HARNESS_ID,
        model: "current",
      }),
    );
    expect(outcome.fromAccount).toEqual(
      Option.some({
        providerAccountId: outcome.accountId,
        harnessId: undefined,
        model: "current",
      }),
    );
    expect(outcome.noDefault).toEqual(Option.none());
    expect(outcome.missingProfile).toEqual(Option.none());
  });
});

describe("an account's default harness", () => {
  it("refuses a change that would duplicate a model in a harness, and allows a non-colliding change", async () => {
    const outcome = await runWithProfiles(
      Effect.gen(function* () {
        yield* addRunner("laptop");
        const accounts = yield* ProviderAccountService;

        // The account follows beta, so "current" there and "current" in alpha are two entries.
        const colliding = yield* addAccount({ kind: KEY_KIND, defaultHarnessId: BETA_HARNESS_ID });
        yield* update(yield* readMain, {
          accounts: [
            {
              providerAccountId: colliding.id,
              harnessId: null,
              entries: [
                entry(colliding.id, "current"),
                entry(colliding.id, "current", ALPHA_HARNESS_ID),
              ],
            },
          ],
          defaultEntry: entry(colliding.id, "current"),
        });
        const failure = yield* Effect.flip(
          accounts.update({ id: colliding.id, defaultHarnessId: ALPHA_HARNESS_ID }),
        );
        const unchanged = yield* accounts.read(colliding.id);

        // Removing the duplicate entry allows the default harness to change.
        yield* update(yield* readMain, {
          accounts: [
            {
              providerAccountId: colliding.id,
              harnessId: null,
              entries: [entry(colliding.id, "current")],
            },
          ],
          defaultEntry: entry(colliding.id, "current"),
        });
        const changed = yield* accounts.update({
          id: colliding.id,
          defaultHarnessId: ALPHA_HARNESS_ID,
        });

        return { failure, unchanged, changed };
      }),
    );

    expect(outcome.failure).toMatchObject({
      error: {
        code: "validation",
        details: {
          issues: [
            {
              path: ["defaultHarnessId"],
              message: expect.stringContaining(
                '"Main" holds current in Harness beta and in Harness alpha',
              ) as unknown,
            },
          ],
        },
      },
    });
    expect(outcome.unchanged.defaultHarnessId).toBe(BETA_HARNESS_ID);
    expect(outcome.changed.defaultHarnessId).toBe(ALPHA_HARNESS_ID);
  });
});

describe("reading while an account is deleted", () => {
  it("never fails, and shows the account's entries entirely or not at all", async () => {
    const outcomes = await runWithProfiles(
      Effect.gen(function* () {
        const results: Array<{ sections: number; entries: number }> = [];
        for (let round = 0; round < 10; round += 1) {
          const accountId = yield* addReadyKeyAccount(`work ${String(round)}`);
          yield* update(yield* readMain, {
            accounts: [
              {
                providerAccountId: accountId,
                harnessId: null,
                entries: [entry(accountId, "current")],
              },
            ],
            defaultEntry: entry(accountId, "current"),
          });
          const accounts = yield* ProviderAccountService;
          const profiles = yield* ModelProfileService;
          const [read] = yield* Effect.all([profiles.query(), accounts.delete(accountId)], {
            concurrency: 2,
          });
          const [main] = read;
          results.push({
            sections: main!.accounts.length,
            entries: main!.accounts.flatMap((section) => section.entries).length,
          });
        }
        return results;
      }),
    );

    for (const outcome of outcomes) expect(outcome.sections).toBe(outcome.entries);
  });
});

/** Adds a project that names the profile (or none) and returns its id. */
const addProject = (name: string, modelProfileId?: string) =>
  Effect.flatMap(ProjectService, (projects) =>
    Effect.map(
      projects.create({ name, ...(modelProfileId === undefined ? {} : { modelProfileId }) }),
      (project) => project.id,
    ),
  );

const createProfile = (name: string, copyFromId?: string) =>
  Effect.flatMap(ModelProfileService, (profiles) =>
    profiles.create({ name, ...(copyFromId === undefined ? {} : { copyFromId }) }),
  );

describe("modelProfile.create", () => {
  it("creates an empty profile or independent copy at revision 1, audits it, and refuses duplicate name or missing copy source", async () => {
    const outcome = await runWithProfiles(
      Effect.gen(function* () {
        const profiles = yield* ModelProfileService;
        const created = yield* createProfile("Review");
        const listedAfterCreate = yield* profiles.query();
        const audit = yield* readEventsOfKind("modelProfile.created");

        const dupFailure = yield* Effect.flip(createProfile("Main"));
        const missingCopyFailure = yield* Effect.flip(createProfile("BadCopy", MISSING));
        const listedAfterFailures = yield* profiles.query();

        // Copy preserves stored body (including pending sections) and is independent of source.
        const accountId = yield* addReadyKeyAccount("work");
        const pendingId = (yield* addAccount({ kind: KEY_KIND, label: "pending" })).id;
        const source = yield* update(yield* readMain, {
          accounts: [
            {
              providerAccountId: accountId,
              harnessId: null,
              entries: [entry(accountId, "second"), entry(accountId, "current")],
            },
            { providerAccountId: pendingId, harnessId: null },
          ],
          defaultEntry: entry(accountId, "second"),
          dismissedNewModels: [{ providerAccountId: accountId, model: "future" }],
        });
        const copy = yield* createProfile("Copy", source.id);
        const changedCopy = yield* update(copy, { defaultEntry: entry(accountId, "current") });
        const sourceAfterCopyChange = yield* readMain;
        const changedSource = yield* update(sourceAfterCopyChange, { name: "Renamed" });
        const copyAfterSourceChange = yield* profiles.read(copy.id);

        return {
          created,
          listedAfterCreate,
          audit,
          dupFailure,
          missingCopyFailure,
          listedAfterFailures,
          source,
          copy,
          changedCopy,
          sourceAfterCopyChange,
          changedSource,
          copyAfterSourceChange,
        };
      }),
    );

    expect(outcome.created).toMatchObject({
      name: "Review",
      revision: 1,
      accounts: [],
      defaultEntry: null,
      dismissedNewModels: [],
    });
    expect(outcome.listedAfterCreate.map((profile) => profile.name)).toEqual(["Main", "Review"]);
    expect(outcome.audit).toHaveLength(1);
    expect(outcome.audit[0]).toMatchObject({
      actor: "user",
      payload: { modelProfileId: outcome.created.id, name: "Review" },
    });
    expect(outcome.dupFailure).toMatchObject({
      error: { code: "validation", details: { issues: [{ path: ["name"] }] } },
    });
    expect(outcome.missingCopyFailure).toMatchObject({ error: { code: "not_found" } });
    expect(outcome.listedAfterFailures.map((profile) => profile.name)).toEqual(["Main", "Review"]);
    expect(outcome.copy).toMatchObject({
      name: "Copy",
      revision: 1,
      accounts: outcome.source.accounts,
      defaultEntry: outcome.source.defaultEntry,
      dismissedNewModels: outcome.source.dismissedNewModels,
    });
    expect(outcome.copy.accounts[1]?.selectionPending).toBe(true);
    expect(outcome.sourceAfterCopyChange).toEqual(outcome.source);
    expect(outcome.copyAfterSourceChange).toEqual(outcome.changedCopy);
    expect(outcome.changedSource.name).toBe("Renamed");
  });

  it("refuses invalid_state at the limit, naming it, and creates nothing", async () => {
    const outcome = await runWithProfiles(
      Effect.gen(function* () {
        // "Main" is already there.
        for (let n = 1; n < MAX_MODEL_PROFILES; n++) yield* createProfile(`Profile ${String(n)}`);
        const failure = yield* Effect.flip(createProfile("One too many"));
        const profiles = yield* ModelProfileService;
        const listed = yield* profiles.query();
        yield* profiles.delete(listed[1]!.id);
        return { failure, count: listed.length, again: yield* createProfile("One too many") };
      }),
    );

    expect(outcome.count).toBe(MAX_MODEL_PROFILES);
    expect(outcome.failure).toMatchObject({
      error: {
        code: "invalid_state",
        message: expect.stringMatching(/32 Model Profiles.*Delete one/) as unknown,
      },
    });
    expect(outcome.again.name).toBe("One too many");
  });
});

describe("modelProfile.delete", () => {
  it("stamps the cleared projects, their events and its own event with one instant", async () => {
    // A clock that moves a millisecond on every read, so a second read in the
    // delete would show as a different instant.
    let millis = Date.UTC(2026, 9, 31, 12);
    const withTickingClock = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Clock.clockWith((real) =>
        // The real clock is a class instance, so a spread would drop its methods.
        Effect.provideService(
          effect,
          Clock.Clock,
          Object.assign(Object.create(real) as Clock.Clock, {
            currentTimeMillisUnsafe: () => millis++,
            currentTimeMillis: Effect.sync(() => millis++),
          }),
        ),
      );
    const outcome = await runWithProfiles(
      Effect.gen(function* () {
        const doomed = yield* createProfile("Review");
        const projectId = yield* addProject("Using", doomed.id);
        yield* withTickingClock((yield* ModelProfileService).delete(doomed.id));
        const sql = yield* SqlClient.SqlClient;
        return {
          projectId,
          project: yield* sql<{ readonly updated_at: string }>`
            SELECT updated_at FROM projects WHERE id = ${uuidFromString(projectId)}
          `,
          cleared: yield* readEventsOfKind("project.updated"),
          deleted: yield* readEventsOfKind("modelProfile.deleted"),
        };
      }),
    );

    const [deleted] = outcome.deleted;
    const cleared = outcome.cleared.filter(
      (event) => event.payload["projectId"] === outcome.projectId,
    );
    expect(cleared).toHaveLength(1);
    expect(cleared[0]?.receivedAt).toBe(deleted?.receivedAt);
    expect(outcome.project[0]?.updated_at).toBe(deleted?.receivedAt);
  });

  it("removes a profile, clears it from live and retired projects with audit events, and refuses deleting the last or missing profile", async () => {
    const outcome = await runWithProfiles(
      Effect.gen(function* () {
        const profiles = yield* ModelProfileService;
        const projects = yield* ProjectService;
        const main = yield* readMain;

        // Refuses deleting the only profile and missing id.
        const lastFailure = yield* Effect.flip(profiles.delete(main.id));
        const missingFailure = yield* Effect.flip(profiles.delete(MISSING));
        const listedAfterLast = yield* profiles.query();

        // Create two more profiles and attach projects (live, other, retired).
        const doomed = yield* createProfile("Review");
        const kept = yield* createProfile("Other");
        const usingId = yield* addProject("Using", doomed.id);
        const otherId = yield* addProject("Other user", kept.id);
        const retiredId = yield* addProject("Retired", doomed.id);
        yield* projects.delete(retiredId);

        const result = yield* profiles.delete(doomed.id);
        const readFailure = yield* Effect.flip(profiles.read(doomed.id));
        const sql = yield* SqlClient.SqlClient;

        return {
          main,
          lastFailure,
          missingFailure,
          listedAfterLast,
          doomed,
          kept,
          usingId,
          result,
          readFailure,
          listedAfterDelete: yield* profiles.query(),
          using: yield* projects.read(usingId),
          other: yield* projects.read(otherId),
          retiredRows: yield* sql<{ readonly model_profile_id: Uint8Array | null }>`
            SELECT model_profile_id FROM projects WHERE id = ${uuidFromString(retiredId)}
          `,
          updates: yield* readEventsOfKind("project.updated"),
          deletedAudit: yield* readEventsOfKind("modelProfile.deleted"),
        };
      }),
    );

    expect(outcome.lastFailure).toMatchObject({
      error: {
        code: "invalid_state",
        message: "This is your only Model Profile. Create another before you delete this one.",
      },
    });
    expect(outcome.missingFailure).toMatchObject({ error: { code: "not_found" } });
    expect(outcome.listedAfterLast).toEqual([outcome.main]);
    expect(outcome.result).toEqual({});
    expect(outcome.listedAfterDelete.map((profile) => profile.name)).toEqual(["Main", "Other"]);
    expect(outcome.readFailure).toMatchObject({ error: { code: "not_found" } });
    expect(outcome.deletedAudit).toHaveLength(1);
    expect(outcome.deletedAudit[0]).toMatchObject({
      actor: "user",
      payload: { modelProfileId: outcome.doomed.id, name: "Review" },
    });
    expect("modelProfileId" in outcome.using).toBe(false);
    expect(outcome.other.modelProfileId).toBe(outcome.kept.id);
    expect(outcome.retiredRows).toEqual([{ model_profile_id: null }]);
    const clearing = outcome.updates.filter((event) =>
      JSON.stringify(event.payload).includes(outcome.doomed.id),
    );
    expect(clearing).toHaveLength(1);
    expect(clearing[0]).toMatchObject({
      actor: "user",
      payload: {
        projectId: outcome.usingId,
        changes: { modelProfileId: { old: outcome.doomed.id, new: null } },
      },
    });
  });
});

describe("announcing new models", () => {
  const FIRST_READ = "2026-10-31T09:00:00.000Z";
  const SECOND_READ = "2026-10-31T13:00:00.000Z";
  const THIRD_READ = "2026-10-31T17:00:00.000Z";

  /** The new models of the first section of every profile, by profile name. */
  const readNewModels = Effect.gen(function* () {
    const profiles = yield* ModelProfileService;
    return Object.fromEntries(
      (yield* profiles.query()).map((profile) => [
        profile.name,
        profile.accounts[0]?.newModels.map((one) => one.model),
      ]),
    );
  });

  /**
   * Gives Main a section of the account that holds `models`, and makes the
   * profile "Review" a copy of it.
   */
  const holdInTwoProfiles = (
    accountId: string,
    models: ReadonlyArray<string> = ["current", "second"],
  ) =>
    Effect.gen(function* () {
      const main = yield* update(yield* readMain, {
        accounts: [
          {
            providerAccountId: accountId,
            harnessId: null,
            entries: models.map((model) => entry(accountId, model)),
          },
        ],
        defaultEntry: models[0] === undefined ? null : entry(accountId, models[0]),
      });
      yield* createProfile("Review", main.id);
    });

  /** Reads the profile with the name. */
  const readNamed = (name: string) =>
    Effect.gen(function* () {
      const profiles = yield* ModelProfileService;
      return (yield* profiles.query()).find((profile) => profile.name === name)!;
    });

  const FRESH = buildModel("fresh");

  /** The fixture plugins, with `beta/beta` also running Acme key accounts, so one model can be held in two harnesses. */
  const pluginsWhereBetaRunsAcme = (): ReadonlyArray<Plugin> => [
    ...buildAccountPlugins().slice(0, 2),
    createPluginFixture({
      id: "beta",
      definitions: [
        buildHarnessDefinition("beta", [
          {
            providerId: ACME_PROVIDER_ID,
            kinds: [
              { kind: KEY_KIND, modelArgument: "acme/{model}", credentialVariable: "ACME_API_KEY" },
            ],
            models: "all",
          },
        ]),
      ],
    }).plugin,
  ];

  it("does not announce a model the catalog already held under an alias", async () => {
    const newModels = await runWithProfiles(
      Effect.gen(function* () {
        const accountId = yield* addReadyKeyAccount("work", [CURRENT, buildModel("opus")]);
        yield* holdInTwoProfiles(accountId, ["current"]);
        yield* storeCatalog(
          accountId,
          [
            CURRENT,
            { ...buildModel("opus"), slug: "claude-opus-5-5" },
            { ...buildModel("claude-opus-5-6"), aliases: ["opus"] },
          ],
          SECOND_READ,
        );
        return yield* readNewModels;
      }),
    );

    expect(newModels).toEqual({ Main: ["claude-opus-5-6"], Review: ["claude-opus-5-6"] });
  });

  it("announces post-first-read non-legacy models in Default Selection order, including promoted legacy and first non-empty read", async () => {
    const outcome = await runWithProfiles(
      Effect.gen(function* () {
        const accountId = yield* addReadyKeyAccount("work");
        // Main holds only "current": "second" is in the first read and must not be announced.
        yield* holdInTwoProfiles(accountId, ["current"]);
        const before = yield* readNewModels;

        // A legacy model arriving in SECOND_READ is not announced while legacy.
        yield* storeCatalog(
          accountId,
          [
            buildModel("zeta"),
            CURRENT,
            SECOND,
            OLD,
            buildModel("promoted", { isLegacy: true }),
            buildModel("alpha"),
          ],
          SECOND_READ,
        );
        const afterSecond = yield* readNewModels;

        // Once promoted out of legacy, it is announced with its original firstSeenAt (SECOND_READ).
        yield* storeCatalog(
          accountId,
          [buildModel("zeta"), CURRENT, SECOND, OLD, buildModel("promoted"), buildModel("alpha")],
          THIRD_READ,
        );
        const profiles = yield* ModelProfileService;
        const afterThird = yield* profiles.query();

        // An account whose first read was empty announces models of the first non-empty read.
        const emptyFirst = yield* addReadyKeyAccount("empty-first", []);
        yield* update(yield* readNamed("Main"), {
          accounts: [{ providerAccountId: emptyFirst, harnessId: null, entries: [] }],
          defaultEntry: null,
        });
        yield* storeCatalog(emptyFirst, [CURRENT, SECOND], SECOND_READ);
        const afterEmptyFirst = (yield* readNamed("Main")).accounts[0]?.newModels.map(
          (one) => one.model,
        );

        return { before, afterSecond, afterThird, afterEmptyFirst };
      }),
    );

    expect(outcome.before).toEqual({ Main: [], Review: [] });
    expect(outcome.afterSecond).toEqual({ Main: ["zeta", "alpha"], Review: ["zeta", "alpha"] });
    expect(outcome.afterThird.map((profile) => profile.name)).toEqual(["Main", "Review"]);
    for (const profile of outcome.afterThird) {
      expect(profile.accounts[0]?.newModels).toEqual([
        { model: "zeta", name: "Model zeta", firstSeenAt: SECOND_READ },
        { model: "promoted", name: "Model promoted", firstSeenAt: SECOND_READ },
        { model: "alpha", name: "Model alpha", firstSeenAt: SECOND_READ },
      ]);
    }
    expect(outcome.afterEmptyFirst).toEqual(["current", "second"]);
  });

  it("stops announcing per profile when added in any harness or dismissed, and waits until a self-listing harness lists it", async () => {
    const outcome = await runWithProfiles(
      Effect.gen(function* () {
        const accountId = yield* addReadyKeyAccount("work");
        const runner = yield* addRunner("laptop");
        const probeListing = (...models: ReadonlyArray<ReturnType<typeof buildModel>>) =>
          addSnapshot(accountId, ALPHA_HARNESS_ID, runner, {
            harnessVersion: "1.2.3",
            usage: null,
            auth: { status: "ok" },
            models,
          });
        yield* probeListing(CURRENT, SECOND);
        yield* holdInTwoProfiles(accountId);
        yield* storeCatalog(
          accountId,
          [CURRENT, SECOND, OLD, FRESH, buildModel("other")],
          SECOND_READ,
        );

        // Neither fresh nor other is listed by alpha yet.
        const whileUnlisted = yield* readNewModels;

        // Once alpha lists them, both profiles announce them.
        yield* probeListing(CURRENT, SECOND, FRESH, buildModel("other"));
        const whenListed = yield* readNewModels;

        // Adding "fresh" in Main (even in beta harness) and dismissing "other" stops them only in Main.
        const added = yield* update(yield* readNamed("Main"), {
          accounts: [
            {
              providerAccountId: accountId,
              harnessId: null,
              entries: [
                entry(accountId, "current"),
                entry(accountId, "second"),
                entry(accountId, "fresh", BETA_HARNESS_ID),
              ],
            },
          ],
          dismissedNewModels: [{ providerAccountId: accountId, model: "other" }],
        });
        const afterMainAction = yield* readNewModels;
        // Another refresh keeps "other" dismissed in Main.
        yield* storeCatalog(
          accountId,
          [CURRENT, SECOND, OLD, FRESH, buildModel("other")],
          THIRD_READ,
        );
        const afterRefresh = yield* readNewModels;

        return { whileUnlisted, whenListed, added, afterMainAction, afterRefresh };
      }),
      pluginsWhereBetaRunsAcme(),
    );

    expect(outcome.whileUnlisted).toEqual({ Main: [], Review: [] });
    expect(outcome.whenListed).toEqual({ Main: ["fresh", "other"], Review: ["fresh", "other"] });
    expect(outcome.added.accounts[0]?.newModels).toEqual([]);
    expect(outcome.afterMainAction).toEqual({ Main: [], Review: ["fresh", "other"] });
    expect(outcome.afterRefresh).toEqual({ Main: [], Review: ["fresh", "other"] });
  });

  it("announces nothing for pending sections or providers with defaultSelection none, and stores no dismissals for them", async () => {
    const outcome = await runWithProfiles(
      Effect.gen(function* () {
        const pendingId = (yield* addAccount({ kind: KEY_KIND, label: "pending" })).id;
        const acme = yield* addReadyKeyAccount("work");
        const metered = yield* addAccount({
          providerId: METERED_PROVIDER_ID,
          kind: METERED_KEY_KIND,
        });
        yield* storeCatalog(metered.id, [CURRENT], FIRST_READ);
        yield* update(yield* readMain, {
          accounts: [
            { providerAccountId: pendingId, harnessId: null },
            {
              providerAccountId: acme,
              harnessId: null,
              entries: [entry(acme, "current"), entry(acme, "second")],
            },
            { providerAccountId: metered.id, harnessId: null, entries: [] },
          ],
          defaultEntry: entry(acme, "current"),
          dismissedNewModels: [
            { providerAccountId: metered.id, model: "fresh" },
            { providerAccountId: metered.id, model: "future" },
          ],
        });
        // Storing catalogs directly does not fill pending sections.
        yield* storeCatalog(pendingId, [CURRENT, SECOND], FIRST_READ);
        yield* storeCatalog(pendingId, [CURRENT, SECOND, FRESH], SECOND_READ);
        yield* storeCatalog(acme, [CURRENT, SECOND, FRESH], SECOND_READ);
        yield* storeCatalog(metered.id, [CURRENT, FRESH], SECOND_READ);
        return yield* readMain;
      }),
      [...buildAccountPlugins(), buildMeteredPlugin({ ...METERED, defaultSelection: "none" })],
    );

    expect(outcome.accounts[0]).toMatchObject({
      selectionPending: true,
      entries: [],
      newModels: [],
    });
    expect(outcome.accounts.slice(1).map((s) => s.newModels.map((m) => m.model))).toEqual([
      ["fresh"],
      [],
    ]);
    expect(outcome.dismissedNewModels).toEqual([]);
  });

  it("prunes irrelevant dismissals and enforces the stored-dismissal bound", async () => {
    const dismissals = (accountId: string, prefix: string, count: number) =>
      Array.from({ length: count }, (_, index) => ({
        providerAccountId: accountId,
        model: `${prefix}-${String(index)}`,
      }));

    const outcome = await runWithProfiles(
      Effect.gen(function* () {
        const accountId = yield* addReadyKeyAccount("work");
        yield* holdInTwoProfiles(accountId);
        yield* storeCatalog(accountId, [CURRENT, SECOND, OLD, FRESH], SECOND_READ);
        const dismiss = (model: string) => ({ providerAccountId: accountId, model });

        const pruned = yield* update(yield* readMain, {
          dismissedNewModels: [
            dismiss("second"),
            dismiss("old"),
            dismiss("fresh"),
            dismiss("future"),
          ],
        });

        // The 1025th is a model of the first read, which is dropped so the stored count stays at the bound.
        const atBoundWithDropped = yield* update(pruned, {
          accounts: [{ providerAccountId: accountId, harnessId: null, entries: [] }],
          defaultEntry: null,
          dismissedNewModels: [
            ...dismissals(accountId, "future", MAX_DISMISSED_NEW_MODELS),
            { providerAccountId: accountId, model: "second" },
          ],
        });

        const overBound = yield* Effect.flip(
          update(atBoundWithDropped, {
            accounts: [{ providerAccountId: accountId, harnessId: null, entries: [] }],
            defaultEntry: null,
            dismissedNewModels: dismissals(accountId, "future", MAX_DISMISSED_NEW_MODELS + 1),
          }),
        );

        return { pruned, atBoundWithDropped, overBound };
      }),
    );

    expect(outcome.pruned.dismissedNewModels.map((one) => one.model)).toEqual(["fresh", "future"]);
    expect(outcome.atBoundWithDropped.dismissedNewModels).toHaveLength(MAX_DISMISSED_NEW_MODELS);
    expect(outcome.overBound).toMatchObject({
      error: {
        code: "validation",
        details: {
          issues: [
            {
              path: ["dismissedNewModels"],
              message:
                "This profile has dismissed 1025 new models, the most it keeps (1024). Take some out of its dismissed list with `hercule model-profile update`.",
            },
          ],
        },
      },
    });
  });
});
