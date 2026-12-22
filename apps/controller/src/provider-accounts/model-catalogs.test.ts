/**
 * Tests Model Catalogs on a real database and the real plugin host: what a
 * read stores, what a failed or late read leaves alone, which reads are due
 * and where they go, and the readiness rows beside the catalog on the
 * account's record.
 */
import { describe, expect, it } from "vitest";
import { Duration, Effect } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { HarnessDefinition } from "@hercule/plugin-host";
import type { CatalogModel, ModelDescriptor, ProbeResult } from "@hercule/protocol";
import { nowIso, withTransaction } from "../db";
import { readEventsOfKind } from "../events/testing";
import { ModelProfileService } from "../model-profiles";
import { runWithProfiles } from "../model-profiles/testing";
import {
  buildHarnessDefinition,
  buildProviderDefinition,
  createPluginFixture,
} from "../plugins/testing";
import { ModelCatalogs, computeArrivedModels, computeDefaultSelection } from "./model-catalogs";
import { modelCatalogRepository } from "./model-catalog-repository";
import { ProviderAccountProbes } from "./probes";
import { providerAccountRepository } from "./repository";
import { ProviderAccountService } from "./service";
import {
  addAccount,
  addRunner,
  addSnapshot,
  ALPHA_HARNESS_ID,
  BETA_HARNESS_ID,
  buildAccountPlugins,
  buildCataloguedPlugin,
  CATALOGUED_KEY_KIND,
  CATALOGUED_PROVIDER_ID,
  KEY_KIND,
  MACHINE_KIND,
  runWithAccounts,
  setTokenExpiry,
  storeCredential,
  TOKEN_KIND,
} from "./testing";

const MISSING = "0199e0e7-9999-7000-8000-000000000000";

const model = (slug: string, extra: Partial<ModelDescriptor> = {}): ModelDescriptor => ({
  slug,
  name: slug,
  imageInput: null,
  options: [],
  ...extra,
});

const signedInWith = (...models: ReadonlyArray<ModelDescriptor>): ProbeResult => ({
  harnessVersion: "1.2.3",
  auth: { status: "ok", identity: "someone@example.com" },
  models,
  usage: null,
});

const signedOut = (message?: string): ProbeResult => ({
  harnessVersion: "1.2.3",
  auth: { status: "unauthenticated", ...(message === undefined ? {} : { message }) },
  models: [],
  usage: null,
});

/** The time a probe was sent, `n` seconds into a fixed minute. */
const sentAt = (n: number): string => `2026-10-31T10:00:${String(n).padStart(2, "0")}.000Z`;

/** Stores a probe's result as the read of the account's catalog, as the controller daemon does. */
const recordRead = (
  runnerId: string,
  accountId: string,
  result: ProbeResult,
  sentSeconds: number,
  readsCatalog = true,
) =>
  Effect.flatMap(ProviderAccountProbes, (probes) =>
    probes.recordProbe(
      runnerId,
      accountId,
      ALPHA_HARNESS_ID,
      result,
      { sentAt: sentAt(sentSeconds), credentialGeneration: 0, readUsage: false },
      { readsCatalog },
    ),
  );

const readCatalog = (accountId: string) =>
  Effect.flatMap(ModelCatalogs, (catalogs) => catalogs.read(accountId));

/** Reads the profile "Main", which the migration made. */
const readMain = Effect.gen(function* () {
  const profiles = yield* ModelProfileService;
  const [main] = yield* profiles.query();
  return main!;
});

/** Puts the account into "Main" as a section that waits for the account's first catalog read. */
const joinMain = (accountId: string) =>
  Effect.gen(function* () {
    const profiles = yield* ModelProfileService;
    const main = yield* readMain;
    yield* profiles.update({
      id: main.id,
      expectedRevision: main.revision,
      name: main.name,
      accounts: [{ providerAccountId: accountId, harnessId: null }],
      defaultEntry: null,
      dismissedNewModels: [],
    });
  });

/** A key account with its key stored, ready on every runner that has the harness. */
const addKeyAccount = (label: string | null = null) =>
  Effect.gen(function* () {
    const account = yield* addAccount({ kind: KEY_KIND, label });
    yield* storeCredential(account.id, "apiKey");
    return account;
  });

describe("computeArrivedModels and computeDefaultSelection", () => {
  it("computes arrived models respecting firstReadAt and defaultSelectionMaker", () => {
    expect(
      computeArrivedModels(
        { defaultSelection: "current-models" },
        { models: [], firstReadAt: null },
      ),
    ).toEqual([]);

    const arrived = (slug: string, maker?: string): CatalogModel & { firstSeenAt: string } => ({
      ...model(slug, maker === undefined ? {} : { maker }),
      firstSeenAt: "2026-11-02T00:00:00.000Z",
    });
    const announced = computeArrivedModels(
      { defaultSelection: "current-models", defaultSelectionMaker: "Google" },
      {
        models: [arrived("gemini", "Google"), arrived("claude", "Anthropic"), arrived("unknown")],
        firstReadAt: "2026-11-01T00:00:00.000Z",
      },
    );
    expect(announced.map((one) => one.model)).toEqual(["gemini"]);
  });

  it("computes Default Selection for current-models, legacy defaults, none, and exact maker matching", () => {
    const models = [
      model("old", { isLegacy: true }),
      model("new"),
      model("best", { isDefault: true }),
    ];
    expect(computeDefaultSelection({ defaultSelection: "current-models" }, models)).toEqual({
      models: ["new", "best"],
      defaultModel: "best",
    });
    expect(
      computeDefaultSelection({ defaultSelection: "current-models" }, [
        model("a"),
        model("b", { isDefault: true, isLegacy: true }),
      ]),
    ).toEqual({ models: ["a"], defaultModel: null });
    expect(computeDefaultSelection({ defaultSelection: "none" }, models)).toEqual({
      models: [],
      defaultModel: null,
    });

    const google = { defaultSelection: "current-models", defaultSelectionMaker: "Google" } as const;
    expect(
      computeDefaultSelection(google, [
        model("flash", { maker: "Google" }),
        model("sonnet", { maker: "Anthropic" }),
        model("lowercase", { maker: "google" }),
        model("unknown"),
        model("old-gemini", { maker: "Google", isLegacy: true }),
        model("pro", { maker: "Google" }),
      ]).models,
    ).toEqual(["flash", "pro"]);

    const others = [model("flash", { maker: "Google" }), model("opus", { maker: "Anthropic" })];
    expect(
      computeDefaultSelection(google, [others[0]!, { ...others[1]!, isDefault: true }]),
    ).toEqual({ models: ["flash"], defaultModel: null });
    expect(
      computeDefaultSelection(google, [{ ...others[0]!, isDefault: true }, others[1]!]),
    ).toEqual({ models: ["flash"], defaultModel: "flash" });
  });
});

describe("a catalog read", () => {
  it("stores models with firstSeenAt (including Object.prototype slugs), preserves firstSeenAt across removal/return, keeps models on failure, records wrong-person error, and ignores non-catalog probes", async () => {
    const outcome = await runWithAccounts(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const accounts = yield* providerAccountRepository;
        const runner = yield* addRunner("laptop");

        // Ordinary probe with readsCatalog=false leaves catalog untouched.
        const ignored = yield* addKeyAccount("ignored");
        yield* recordRead(runner, ignored.id, signedInWith(model("a")), 1, false);
        const ignoredCatalog = yield* readCatalog(ignored.id);

        // Wrong person identity is recorded as a failed catalog read.
        const wrongPerson = yield* addKeyAccount("wrong");
        yield* withTransaction(
          sql,
          accounts.setIdentityIfUnset(
            wrongPerson.id,
            "owner@example.com",
            "Max",
            sentAt(0),
            sentAt(0),
          ),
        );
        yield* recordRead(runner, wrongPerson.id, signedInWith(model("a")), 1);
        const wrongPersonCatalog = yield* readCatalog(wrongPerson.id);

        // Failure -> success -> remove -> return + Object.prototype slugs -> later failure keeps models.
        const account = yield* addKeyAccount("main");
        yield* recordRead(runner, account.id, signedOut("Sign in on a machine first."), 1);
        const initialFailed = yield* readCatalog(account.id);

        yield* recordRead(
          runner,
          account.id,
          signedInWith(
            model("a", { maker: "Google" }),
            model("b"),
            model("constructor"),
            model("__proto__"),
            model("toString"),
          ),
          2,
        );
        const first = yield* readCatalog(account.id);

        yield* Effect.sleep(Duration.millis(5));
        yield* recordRead(runner, account.id, signedInWith(model("a")), 3);
        const withoutB = yield* readCatalog(account.id);

        yield* Effect.sleep(Duration.millis(5));
        yield* recordRead(
          runner,
          account.id,
          signedInWith(
            model("a", { maker: "Google" }),
            model("b"),
            model("constructor"),
            model("__proto__"),
            model("c"),
          ),
          4,
        );
        const returned = yield* readCatalog(account.id);

        yield* recordRead(runner, account.id, signedOut("Sign in on a machine first."), 5);
        const afterLaterFailure = yield* readCatalog(account.id);

        return {
          ignoredCatalog,
          wrongPersonCatalog,
          initialFailed,
          first,
          withoutB,
          returned,
          afterLaterFailure,
        };
      }),
    );

    expect(outcome.ignoredCatalog).toMatchObject({ models: [], readAt: null, error: null });
    expect(outcome.wrongPersonCatalog.models).toEqual([]);
    expect(outcome.wrongPersonCatalog.error).toContain(
      "Signed in as someone@example.com; this account is owner@example.com",
    );
    expect(outcome.initialFailed).toMatchObject({
      models: [],
      readAt: null,
      error: "Sign in on a machine first.",
    });
    expect(outcome.first.models.map((one) => [one.slug, one.maker])).toEqual([
      ["a", "Google"],
      ["b", undefined],
      ["constructor", undefined],
      ["__proto__", undefined],
      ["toString", undefined],
    ]);
    expect(outcome.first.readAt).not.toBeNull();
    expect(outcome.first.error).toBeNull();
    expect(outcome.withoutB.models.map((one) => one.slug)).toEqual(["a"]);

    const firstSeen = (catalog: typeof outcome.returned, slug: string) =>
      catalog.models.find((one) => one.slug === slug)?.firstSeenAt;
    expect(firstSeen(outcome.returned, "b")).toBe(firstSeen(outcome.first, "b"));
    expect(firstSeen(outcome.returned, "constructor")).toBe(outcome.first.readAt);
    expect(firstSeen(outcome.returned, "__proto__")).toBe(outcome.first.readAt);
    expect(firstSeen(outcome.returned, "c")).toBe(outcome.returned.readAt);
    expect(firstSeen(outcome.returned, "c")).not.toBe(outcome.first.readAt);

    expect(outcome.afterLaterFailure.models).toEqual(outcome.returned.models);
    expect(outcome.afterLaterFailure.readAt).toBe(outcome.returned.readAt);
    expect(outcome.afterLaterFailure.error).toBe("Sign in on a machine first.");
  });

  it("replaces the aliases a profile holds with exact models, by the name the user saw where it is still listed", async () => {
    const outcome = await runWithProfiles(
      Effect.gen(function* () {
        const account = yield* addKeyAccount();
        const runner = yield* addRunner("laptop");
        yield* joinMain(account.id);
        yield* recordRead(
          runner,
          account.id,
          signedInWith(
            model("default", { name: "Default (recommended)", isDefault: true }),
            model("opus", { name: "Opus 5.5" }),
            model("sonnet", { name: "Sonnet 5" }),
            model("haiku", { name: "Haiku 5" }),
          ),
          1,
        );
        const before = yield* readMain;
        // A newer harness reports exact ids. Its `opus` has moved to Opus 5.6,
        // and it lists no model under the old Haiku's name, so that entry takes
        // the Haiku the alias stands for now.
        yield* recordRead(
          runner,
          account.id,
          signedInWith(
            model("claude-opus-5-6", {
              name: "Opus 5.6",
              aliases: ["default", "opus"],
              isDefault: true,
            }),
            model("claude-opus-5-5", { name: "Opus 5.5" }),
            model("claude-sonnet-5", { name: "Sonnet 5", aliases: ["sonnet"] }),
            model("claude-haiku-5-5", { name: "Haiku 5.5", aliases: ["haiku"] }),
          ),
          2,
        );
        return { before, after: yield* readMain };
      }),
    );

    expect(outcome.before.accounts[0]?.entries.map((one) => one.model)).toEqual([
      "default",
      "opus",
      "sonnet",
      "haiku",
    ]);
    expect(outcome.after.accounts[0]?.entries.map((one) => one.model)).toEqual([
      "claude-opus-5-6",
      "claude-opus-5-5",
      "claude-sonnet-5",
      "claude-haiku-5-5",
    ]);
    expect(outcome.after.defaultEntry?.model).toBe("claude-opus-5-6");
  });

  it("keeps one entry when two aliases become the same model in one harness, moves the default to it, and records the change as the system's", async () => {
    const outcome = await runWithProfiles(
      Effect.gen(function* () {
        const account = yield* addKeyAccount();
        const runner = yield* addRunner("laptop");
        yield* recordRead(runner, account.id, signedInWith(model("default"), model("opus")), 1);
        const profiles = yield* ModelProfileService;
        const main = yield* readMain;
        // One entry follows the account's default harness, the other names it.
        const followed = { providerAccountId: account.id, model: "default", harnessId: null };
        const named = { providerAccountId: account.id, model: "opus", harnessId: ALPHA_HARNESS_ID };
        const held = yield* profiles.update({
          id: main.id,
          expectedRevision: main.revision,
          name: main.name,
          accounts: [
            { providerAccountId: account.id, harnessId: null, entries: [followed, named] },
          ],
          defaultEntry: named,
          dismissedNewModels: [],
        });
        yield* recordRead(
          runner,
          account.id,
          signedInWith(model("claude-opus-5-6", { aliases: ["default", "opus"] })),
          2,
        );
        return {
          held,
          after: yield* readMain,
          audits: yield* readEventsOfKind("modelProfile.updated"),
          kept: { ...followed, model: "claude-opus-5-6" },
        };
      }),
    );

    expect(outcome.after.accounts[0]?.entries).toHaveLength(1);
    expect(outcome.after.accounts[0]?.entries[0]).toMatchObject(outcome.kept);
    expect(outcome.after.defaultEntry).toMatchObject(outcome.kept);
    expect(outcome.after.revision).toBe(outcome.held.revision + 1);
    expect(outcome.audits.at(-1)).toMatchObject({
      actor: "system",
      payload: { modelProfileId: outcome.after.id, revision: outcome.after.revision },
    });
  });

  it("fills the account's section of Main on the first successful read, once: entries, default and revision", async () => {
    const outcome = await runWithProfiles(
      Effect.gen(function* () {
        const account = yield* addKeyAccount();
        const runner = yield* addRunner("laptop");
        yield* joinMain(account.id);
        const pending = yield* readMain;
        yield* recordRead(runner, account.id, signedOut(), 1);
        const afterFailure = yield* readMain;
        yield* recordRead(
          runner,
          account.id,
          signedInWith(model("old", { isLegacy: true }), model("new", { isDefault: true })),
          2,
        );
        const filled = yield* readMain;
        yield* recordRead(runner, account.id, signedInWith(model("other")), 3);
        yield* recordRead(runner, account.id, signedOut("Sign in on a machine first."), 4);
        return { account, pending, afterFailure, filled, last: yield* readMain };
      }),
    );

    expect(outcome.pending.accounts[0]).toMatchObject({ selectionPending: true, entries: [] });
    expect(outcome.afterFailure).toEqual(outcome.pending);
    expect(outcome.filled.accounts[0]?.entries.map((one) => one.model)).toEqual(["new"]);
    expect(outcome.filled.accounts[0]?.selectionPending).toBe(false);
    expect(outcome.filled.defaultEntry).toMatchObject({
      providerAccountId: outcome.account.id,
      model: "new",
    });
    expect(outcome.filled.revision).toBe(outcome.pending.revision + 1);
    expect(outcome.last.revision).toBe(outcome.filled.revision);
    expect(outcome.last.accounts[0]?.entries.map((one) => one.model)).toEqual(["new"]);
  });

  it("orders late/out-of-order probes, failures, and ordinary probes without regressing newer outcomes", async () => {
    const outcome = await runWithAccounts(
      Effect.gen(function* () {
        const near = yield* addRunner("near");
        const far = yield* addRunner("far");

        // Newer success beats older success and older failure.
        const a1 = yield* addKeyAccount("a1");
        yield* recordRead(near, a1.id, signedInWith(model("newer")), 20);
        const a1AfterNewer = yield* readCatalog(a1.id);
        yield* recordRead(far, a1.id, signedInWith(model("older")), 10);
        yield* recordRead(far, a1.id, signedOut("late failure"), 5);
        const a1Final = yield* readCatalog(a1.id);

        // Older success arriving after newer failure stores models while keeping the failure error; even older is dropped.
        const a2 = yield* addKeyAccount("a2");
        yield* recordRead(near, a2.id, signedOut("Sign in on a machine first."), 20);
        yield* recordRead(far, a2.id, signedInWith(model("older")), 10);
        const a2AfterOlder = yield* readCatalog(a2.id);
        yield* recordRead(far, a2.id, signedInWith(model("oldest")), 5);
        const a2Final = yield* readCatalog(a2.id);

        // Ordinary probe sent after a forced read wins snapshot, while forced read still updates catalog.
        const a3 = yield* addKeyAccount("a3");
        yield* recordRead(near, a3.id, signedInWith(model("ordinary")), 20, false);
        const forced = yield* recordRead(near, a3.id, signedInWith(model("forced")), 10);
        const a3Catalog = yield* readCatalog(a3.id);
        const a3Snapshots = yield* Effect.flatMap(providerAccountRepository, (accounts) =>
          accounts.listSnapshots(a3.id),
        );

        return { a1AfterNewer, a1Final, a2AfterOlder, a2Final, forced, a3Catalog, a3Snapshots };
      }),
    );

    expect(outcome.a1Final).toEqual(outcome.a1AfterNewer);
    expect(outcome.a1Final.models.map((one) => one.slug)).toEqual(["newer"]);
    expect(outcome.a2AfterOlder.models.map((one) => one.slug)).toEqual(["older"]);
    expect(outcome.a2AfterOlder.readAt).not.toBeNull();
    expect(outcome.a2AfterOlder.error).toBe("Sign in on a machine first.");
    expect(outcome.a2Final).toEqual(outcome.a2AfterOlder);
    expect(outcome.forced).toEqual({ _tag: "superseded" });
    expect(outcome.a3Catalog.models.map((one) => one.slug)).toEqual(["forced"]);
    expect(outcome.a3Snapshots.map((s) => s.models.map((one) => one.slug))).toEqual([["ordinary"]]);
  });

  it("refuses a read sent before the account's credential changed, even when its snapshot would be stale anyway", async () => {
    const outcome = await runWithAccounts(
      Effect.gen(function* () {
        const probes = yield* ProviderAccountProbes;
        const account = yield* addKeyAccount();
        const runner = yield* addRunner("laptop");
        yield* recordRead(runner, account.id, signedInWith(model("ordinary")), 20, false);
        yield* probes.acceptDeviceSignIn(account.id, runner, ALPHA_HARNESS_ID);
        const refused = yield* recordRead(runner, account.id, signedInWith(model("old-key")), 10);
        return { refused, catalog: yield* readCatalog(account.id) };
      }),
    );

    expect(outcome.refused).toEqual({ _tag: "superseded" });
    expect(outcome.catalog).toMatchObject({ models: [], readAt: null, error: null });
  });
});

describe("reading stored catalogs and firstReadAt", () => {
  it("lists catalogs, summarises on account records, hides firstReadAt publicly, and fails not_found for missing", async () => {
    const outcome = await runWithAccounts(
      Effect.gen(function* () {
        const catalogs = yield* ModelCatalogs;
        const service = yield* ProviderAccountService;
        const read = yield* addKeyAccount();
        const unread = yield* addKeyAccount("second");
        const runner = yield* addRunner("laptop");
        const before = yield* service.read(read.id);

        yield* recordRead(runner, read.id, signedInWith(model("a"), model("b")), 1);
        yield* recordRead(runner, read.id, signedOut("Sign in on a machine first."), 2);
        return {
          ids: [read.id, unread.id],
          before,
          all: yield* catalogs.listCatalogs(),
          catalog: yield* service.readCatalog(read.id),
          record: (yield* service.query())[0]!,
          missingCatalog: yield* Effect.flip(catalogs.read(MISSING)),
          missingService: yield* Effect.flip(service.readCatalog(MISSING)),
        };
      }),
    );

    expect(outcome.all.map((catalog) => catalog.providerAccountId)).toEqual(outcome.ids);
    expect(outcome.all.map((catalog) => catalog.models.length)).toEqual([2, 0]);
    expect(outcome.all[1]).toMatchObject({ readAt: null, error: null });
    expect(outcome.before).toMatchObject({
      modelCount: 0,
      catalogReadAt: null,
      catalogError: null,
    });
    expect(outcome.catalog.models).toHaveLength(2);
    expect(outcome.catalog).not.toHaveProperty("firstReadAt");
    expect(outcome.record).toMatchObject({
      modelCount: 2,
      catalogReadAt: outcome.catalog.readAt,
      catalogError: "Sign in on a machine first.",
    });
    expect(outcome.missingCatalog).toMatchObject({ error: { code: "not_found" } });
    expect(outcome.missingService).toMatchObject({ error: { code: "not_found" } });
  });

  it("anchors firstReadAt on the first successful read (even empty) and handles backwards clock steps", async () => {
    const outcome = await runWithAccounts(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const repository = yield* modelCatalogRepository;
        const catalogs = yield* ModelCatalogs;
        const runner = yield* addRunner("laptop");

        const a1 = yield* addKeyAccount("empty-first");
        const firstReadAt = () =>
          Effect.map(
            catalogs.listCatalogs(),
            (all) => all.find((c) => c.providerAccountId === a1.id)?.firstReadAt ?? null,
          );
        yield* recordRead(runner, a1.id, signedOut(), 1);
        const afterFailure = yield* firstReadAt();
        yield* recordRead(runner, a1.id, signedInWith(), 2);
        const afterEmptyRead = yield* firstReadAt();
        yield* Effect.sleep(Duration.millis(5));
        yield* recordRead(runner, a1.id, signedInWith(model("a")), 3);
        const afterLaterRead = yield* firstReadAt();
        const a1Catalog = (yield* catalogs.listCatalogs()).find(
          (c) => c.providerAccountId === a1.id,
        )!;

        // Backwards clock step dates newly appearing models after firstReadAt.
        const a2 = yield* addKeyAccount("clock-back");
        yield* withTransaction(
          sql,
          repository.recordSuccess(a2.id, [model("a")], "2026-10-31T09:00:00.000Z", sentAt(1)),
        );
        yield* withTransaction(
          sql,
          repository.recordSuccess(
            a2.id,
            [model("a"), model("b")],
            "2026-10-31T08:00:00.000Z",
            sentAt(2),
          ),
        );
        const a2Catalog = (yield* catalogs.listCatalogs()).find(
          (c) => c.providerAccountId === a2.id,
        )!;

        return {
          afterFailure,
          afterEmptyRead,
          afterLaterRead,
          arrivedAfterEmpty: computeArrivedModels(
            { defaultSelection: "current-models" },
            a1Catalog,
          ),
          arrivedClockBack: computeArrivedModels({ defaultSelection: "current-models" }, a2Catalog),
        };
      }),
    );

    expect(outcome.afterFailure).toBeNull();
    expect(outcome.afterEmptyRead).not.toBeNull();
    expect(outcome.afterLaterRead).toBe(outcome.afterEmptyRead);
    expect(outcome.arrivedAfterEmpty.map((one) => one.model)).toEqual(["a"]);
    expect(outcome.arrivedClockBack).toEqual([
      { model: "b", name: "b", firstSeenAt: "2026-10-31T09:00:00.001Z" },
    ]);
  });
});

describe("which catalog reads are due, and where they go", () => {
  const choose = (
    options: { force?: boolean; localRunnerId?: string; accountIds?: ReadonlyArray<string> } = {},
  ) =>
    Effect.flatMap(ModelCatalogs, (catalogs) =>
      catalogs.chooseDueReads({
        force: options.force ?? false,
        localRunnerId: options.localRunnerId,
        ...(options.accountIds === undefined ? {} : { accountIds: options.accountIds }),
      }),
    );

  it("chooses due harness reads respecting local runner preference, 4h staleness, force, accountIds, and signed-in runners", async () => {
    const outcome = await runWithAccounts(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const key1 = yield* addKeyAccount("k1");
        const key2 = yield* addKeyAccount("k2");
        const machine = yield* addAccount({ kind: MACHINE_KIND, label: "m" });
        const first = yield* addRunner("first");
        const local = yield* addRunner("local");
        yield* addSnapshot(machine.id, ALPHA_HARNESS_ID, local);

        const withLocal = yield* choose({ localRunnerId: local, accountIds: [key1.id] });
        const withoutLocal = yield* choose({ accountIds: [key1.id] });
        const forMachine = yield* choose({ accountIds: [machine.id] });

        yield* recordRead(first, key1.id, signedInWith(model("a")), 1);
        const fresh = yield* choose({ accountIds: [key1.id] });
        const forced = yield* choose({ force: true, accountIds: [key1.id] });
        yield* withTransaction(
          sql,
          sql`UPDATE model_catalogs SET read_at = '2020-01-01T00:00:00.000Z'`,
        );
        const stale = yield* choose({ accountIds: [key1.id] });
        const onlyKey2 = yield* choose({ accountIds: [key2.id] });

        return {
          key1,
          key2,
          first,
          local,
          withLocal,
          withoutLocal,
          forMachine,
          fresh,
          forced,
          stale,
          onlyKey2,
        };
      }),
    );

    const pair = (runnerId: string, accountId: string) => ({
      reads: [{ runnerId, providerAccountId: accountId, harnessId: ALPHA_HARNESS_ID }],
      apiReads: [],
      unserved: [],
    });
    expect(outcome.withLocal).toEqual(pair(outcome.local, outcome.key1.id));
    expect(outcome.withoutLocal).toEqual(pair(outcome.first, outcome.key1.id));
    expect(outcome.forMachine.reads.map((read) => read.runnerId)).toEqual([outcome.local]);
    expect(outcome.fresh.reads).toEqual([]);
    expect(outcome.forced.reads).toHaveLength(1);
    expect(outcome.stale.reads).toHaveLength(1);
    expect(outcome.onlyKey2.reads.map((read) => read.providerAccountId)).toEqual([outcome.key2.id]);
  });

  it("reports unserved accounts when runners are offline, harness is missing (keeping prior models), or machine account is signed out", async () => {
    const offline = await runWithAccounts(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* addKeyAccount();
        yield* addRunner("laptop");
        yield* withTransaction(sql, sql`UPDATE runners SET connectivity = 'offline'`);
        return yield* choose();
      }),
    );
    expect(offline.reads).toEqual([]);
    expect(offline.unserved[0]?.message).toContain("Connect one to list this account's models");

    const missingBinary = await runWithAccounts(
      Effect.gen(function* () {
        const catalogs = yield* ModelCatalogs;
        const probes = yield* ProviderAccountProbes;
        const account = yield* addKeyAccount();
        const bare = yield* addRunner("bare", { binaryPresent: false });
        yield* recordRead(bare, account.id, signedInWith(model("a")), 1);
        const chosen = yield* choose({ force: true });
        yield* catalogs.recordCatalogRead(
          account.id,
          { _tag: "failed", message: chosen.unserved[0]!.message },
          yield* probes.buildReadStamp(account.id),
        );
        return { chosen, catalog: yield* readCatalog(account.id) };
      }),
    );
    expect(missingBinary.chosen.reads).toEqual([]);
    expect(missingBinary.catalog.error).toContain("not installed on any connected machine");
    expect(missingBinary.catalog.models.map((one) => one.slug)).toEqual(["a"]);

    const signedOutMachine = await runWithAccounts(
      Effect.gen(function* () {
        yield* addAccount({ kind: MACHINE_KIND });
        yield* addRunner("laptop");
        return yield* choose();
      }),
    );
    expect(signedOutMachine.reads).toEqual([]);
    expect(signedOutMachine.unserved[0]?.message).toContain(
      "not signed in on any connected machine",
    );
  });

  it("chooses due provider-API reads without a runner, respects 4h staleness, and skips refused keys until forced", async () => {
    const outcome = await runWithAccounts(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const catalogs = yield* ModelCatalogs;
        const probes = yield* ProviderAccountProbes;
        const accounts = yield* providerAccountRepository;
        const account = yield* addAccount({
          providerId: CATALOGUED_PROVIDER_ID,
          kind: CATALOGUED_KEY_KIND,
        });

        const initial = yield* choose();
        yield* catalogs.recordCatalogRead(
          account.id,
          { _tag: "listed", models: [model("a")] },
          yield* probes.buildReadStamp(account.id),
        );
        const fresh = yield* choose();
        const forcedFresh = yield* choose({ force: true });

        yield* withTransaction(
          sql,
          sql`UPDATE model_catalogs SET read_at = '2020-01-01T00:00:00.000Z'`,
        );
        const stale = yield* choose();

        yield* withTransaction(
          sql,
          accounts.markCredentialRefused(
            account.id,
            account.credentialGeneration,
            "Key revoked",
            "2026-10-31T10:00:00.000Z",
          ),
        );
        const refused = yield* choose();
        const forcedRefused = yield* choose({ force: true });

        return { account, initial, fresh, forcedFresh, stale, refused, forcedRefused };
      }),
      undefined,
      [...buildAccountPlugins(), buildCataloguedPlugin()],
    );

    const apiRead = [{ providerAccountId: outcome.account.id }];
    expect(outcome.initial).toEqual({ reads: [], apiReads: apiRead, unserved: [] });
    expect(outcome.fresh.apiReads).toEqual([]);
    expect(outcome.forcedFresh.apiReads).toEqual(apiRead);
    expect(outcome.stale.apiReads).toEqual(apiRead);
    expect(outcome.refused.apiReads).toEqual([]);
    expect(outcome.forcedRefused.apiReads).toEqual(apiRead);
  });
});

describe("the readiness rows of an account", () => {
  const readinessOf = (accountId: string) =>
    Effect.map(
      Effect.flatMap(ProviderAccountService, (service) => service.read(accountId)),
      (account) => account.readiness,
    );

  it("reports readiness for key, expired token, per-machine, missing binary, and excludes retired runners", async () => {
    const outcome = await runWithAccounts(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const key = yield* addAccount({ kind: KEY_KIND, label: "k" });
        const token = yield* addAccount({ kind: TOKEN_KIND, label: "t" });
        const machine = yield* addAccount({ kind: MACHINE_KIND, label: "m" });

        const signedIn = yield* addRunner("signed-in");
        const signedOutRunner = yield* addRunner("signed-out");
        const bare = yield* addRunner("bare", { binaryPresent: false });
        const retired = yield* addRunner("gone");
        yield* withTransaction(
          sql,
          sql`UPDATE runners SET lifecycle = 'retired' WHERE name = 'gone'`,
        );

        const keyWithoutCred = yield* readinessOf(key.id);
        yield* storeCredential(key.id, "apiKey");
        const keyWithCred = yield* readinessOf(key.id);

        yield* storeCredential(token.id, "token");
        yield* setTokenExpiry(token.id, "2020-01-01T00:00:00.000Z");
        const tokenRows = yield* readinessOf(token.id);

        yield* addSnapshot(machine.id, ALPHA_HARNESS_ID, signedIn);
        const machineRows = yield* readinessOf(machine.id);

        return {
          signedIn,
          signedOutRunner,
          bare,
          retired,
          keyWithoutCred,
          keyWithCred,
          tokenRows,
          machineRows,
        };
      }),
    );

    expect(outcome.keyWithoutCred.some((row) => row.runnerId === outcome.retired)).toBe(false);
    expect(outcome.keyWithoutCred.map((row) => row.state)).toEqual([
      "credential-missing",
      "credential-missing",
      "credential-missing",
    ]);
    expect(outcome.keyWithCred.some((row) => row.harnessId === BETA_HARNESS_ID)).toBe(false);
    expect(outcome.keyWithCred).toEqual([
      { harnessId: ALPHA_HARNESS_ID, runnerId: outcome.signedIn, state: "ready" },
      { harnessId: ALPHA_HARNESS_ID, runnerId: outcome.signedOutRunner, state: "ready" },
      { harnessId: ALPHA_HARNESS_ID, runnerId: outcome.bare, state: "harness-missing" },
    ]);
    expect(outcome.tokenRows.map((row) => row.state)).toEqual([
      "token-expired",
      "token-expired",
      "token-expired",
    ]);
    expect(outcome.machineRows).toEqual([
      { harnessId: ALPHA_HARNESS_ID, runnerId: outcome.signedIn, state: "ready" },
      { harnessId: ALPHA_HARNESS_ID, runnerId: outcome.signedOutRunner, state: "not-signed-in" },
      { harnessId: ALPHA_HARNESS_ID, runnerId: outcome.bare, state: "harness-missing" },
    ]);
  });
});

describe("deleting an account", () => {
  it("deletes its catalog and takes it out of the Model Profiles in the same transaction", async () => {
    const outcome = await runWithProfiles(
      Effect.gen(function* () {
        const service = yield* ProviderAccountService;
        const account = yield* addKeyAccount();
        const runner = yield* addRunner("laptop");
        yield* joinMain(account.id);
        yield* recordRead(runner, account.id, signedInWith(model("a")), 1);
        const before = yield* readMain;
        yield* service.delete(account.id);
        return {
          before,
          after: yield* readMain,
          catalogRead: yield* Effect.flip(readCatalog(account.id)),
        };
      }),
    );

    expect(outcome.before.accounts).toHaveLength(1);
    expect(outcome.after.accounts).toEqual([]);
    expect(outcome.after.defaultEntry).toBeNull();
    expect(outcome.after.revision).toBe(outcome.before.revision + 1);
    expect(outcome.catalogRead).toMatchObject({ error: { code: "not_found" } });
  });
});

describe("the declarations a frame carries for a catalog", () => {
  const WIDE = "wide/wide";
  const NARROW = "narrow/narrow";
  const OTHER = "other/other";
  const API_PROVIDER = "apiprov/apiprov";
  const PROBED_PROVIDER = "probed/probed";

  const runs = (providerId: string, models: "all" | "own-list") => ({
    providerId,
    kinds: [{ kind: "api-key", modelArgument: "{model}" }],
    models,
  });

  const buildPlugins = () => {
    const harness = (id: string, supports: HarnessDefinition["runs"]) =>
      createPluginFixture({ id, definitions: [buildHarnessDefinition(id, supports)] }).plugin;
    return [
      harness("wide", [runs(API_PROVIDER, "all"), runs(PROBED_PROVIDER, "all")]),
      harness("narrow", [runs(API_PROVIDER, "own-list")]),
      harness("other", [runs(PROBED_PROVIDER, "all")]),
      createPluginFixture({
        id: "apiprov",
        capabilities: ["providers"],
        definitions: [],
        providers: [
          {
            ...buildProviderDefinition("apiprov", [WIDE, NARROW]),
            catalogSource: {
              kind: "provider-api",
              url: "https://api.example.com/v1/models",
              headers: { authorization: "Bearer {apiKey}" },
            },
          },
        ],
        providerOptions: { parseCatalogBody: () => [] },
      }).plugin,
      createPluginFixture({
        id: "probed",
        capabilities: ["providers"],
        definitions: [],
        providers: [buildProviderDefinition("probed", [WIDE, OTHER])],
      }).plugin,
    ];
  };

  const catalogModel = (slug: string, extra: Partial<CatalogModel> = {}): CatalogModel => ({
    slug,
    name: `Model ${slug}`,
    imageInput: null,
    options: [],
    ...extra,
  });

  const WITH_DETAILS = { maker: "Maker", contextWindow: 200_000, inputPrice: 1.5, reasoning: true };
  const catalog = [
    catalogModel("a"),
    catalogModel("b", WITH_DETAILS),
    catalogModel("c", { contextWindow: 8_000 }),
  ];

  const storeCatalog = (accountId: string, models: ReadonlyArray<CatalogModel>) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const catalogs = yield* modelCatalogRepository;
      yield* withTransaction(
        sql,
        catalogs.recordSuccess(accountId, models, yield* nowIso, "2026-10-31T10:00:00.000Z"),
      );
    });

  const findDeclarations = (accountId: string, harnessId: string) =>
    Effect.flatMap(ModelCatalogs, (catalogs) =>
      catalogs.findModelDeclarations(accountId, harnessId),
    );

  it("returns runner-needed catalog declarations for wide harnesses, empty list for empty read, and undefined for narrow/unread/source harnesses", async () => {
    const outcome = await runWithAccounts(
      Effect.gen(function* () {
        const unread = yield* addAccount({
          providerId: API_PROVIDER,
          label: "unread",
          defaultHarnessId: WIDE,
        });
        const empty = yield* addAccount({
          providerId: API_PROVIDER,
          label: "empty",
          defaultHarnessId: WIDE,
        });
        yield* storeCatalog(empty.id, []);

        const full = yield* addAccount({
          providerId: API_PROVIDER,
          label: "full",
          defaultHarnessId: WIDE,
        });
        yield* storeCatalog(full.id, catalog);
        const runner = yield* addRunner("laptop");
        yield* addSnapshot(full.id, WIDE, runner, {
          harnessVersion: "1.0.0",
          auth: { status: "ok" },
          models: [catalogModel("a")],
          usage: null,
        });

        const probed = yield* addAccount({ providerId: PROBED_PROVIDER, defaultHarnessId: WIDE });
        yield* storeCatalog(probed.id, catalog);

        return {
          wideFull: yield* findDeclarations(full.id, WIDE),
          narrowFull: yield* findDeclarations(full.id, NARROW),
          wideEmpty: yield* findDeclarations(empty.id, WIDE),
          wideUnread: yield* findDeclarations(unread.id, WIDE),
          probedSource: yield* findDeclarations(probed.id, WIDE),
          probedOther: yield* findDeclarations(probed.id, OTHER),
        };
      }),
      undefined,
      buildPlugins(),
    );

    expect(outcome.wideFull).toEqual([
      { slug: "a", name: "Model a", imageInput: null },
      {
        slug: "b",
        name: "Model b",
        imageInput: null,
        contextWindow: 200_000,
        reasoning: true,
      },
      { slug: "c", name: "Model c", imageInput: null, contextWindow: 8_000 },
    ]);
    expect(outcome.narrowFull).toBeUndefined();
    expect(outcome.wideEmpty).toEqual([]);
    expect(outcome.wideUnread).toBeUndefined();
    expect(outcome.probedSource).toBeUndefined();
    expect(outcome.probedOther?.map((one) => one.slug)).toEqual(["a", "b", "c"]);
  });
});
