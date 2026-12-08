/**
 * Tests `resolveThreadConfig(catalogs, thread, picks)`, the one place that
 * decides what a thread runs with. Picks are built with `applyThreadChoice`,
 * the way the composer builds them, so each test is a sequence of choices and
 * the result they resolve to. The tests check that:
 *
 * - a pick the current model, account or runner cannot honour does not apply,
 *   but stays in the picks and applies again when it can;
 * - a draft's runner is the joined workspace's, else the picked one while the
 *   account has the harness there, else the account's own or default one;
 * - a pick of a menu row sets its account, harness and model together;
 * - a thread that has started always runs on its Session's account, runner,
 *   workspace and access mode, and only its model and options resolve from
 *   the picks;
 * - the input to a started thread carries only what changes (`outgoing`).
 */
import { describe, expect, it } from "vitest";
import type { ModelOption, ResolvedModelProfileEntry, Runner } from "@hercule/contract";
import {
  WITH_AGENTS,
  buildModelProfile,
  buildProfileEntry,
  buildProfileSection,
  buildProviderAccount,
  buildSnapshot,
  ANTHROPIC_IDENTITY,
  OPENAI_IDENTITY,
  HARNESSES,
  PROVIDERS,
} from "../providers.testing";
import type { ThreadCatalogs, ThreadConfig, ThreadPicks } from "./config";
import { resolveThreadConfig } from "./resolve-thread";
import { applyThreadChoice, type ThreadChoice } from "./thread-choice";
import {
  MOSS,
  PRIMARY,
  THREAD_3F1,
  WEBSHOP,
  WEBSHOP_PROJECT,
  buildSession,
} from "./workspaces.testing";

const buildRunner = (overrides: Partial<Runner> & { id: string }): Runner => ({
  ...WITH_AGENTS,
  ...overrides,
});

const LOCAL = buildRunner({ id: "r-local", name: "local" });
const REMOTE = buildRunner({ id: "r-remote", name: "cove" });
/** No account has a readiness row for it. */
const ISLAND = buildRunner({ id: "r-island", name: "atoll" });

const buildEffort = (...values: readonly string[]): ModelOption => ({
  id: "effort",
  label: "Reasoning effort",
  kind: "select",
  choices: values.map((value) => ({ value, label: value })),
  default: "low",
});

const THINKING: ModelOption = {
  id: "thinking",
  label: "Thinking",
  kind: "boolean",
  default: false,
};

const CLAUDE_IDENTITY = ANTHROPIC_IDENTITY;
const TEAM_IDENTITY = { ...OPENAI_IDENTITY, id: "account-team", label: "Team" };

const SONNET = buildProfileEntry(CLAUDE_IDENTITY, "claude-sonnet-5", {
  name: "Claude Sonnet 5",
  options: [buildEffort("low", "high")],
});
/** Offers one more effort level than Sonnet, and a thinking switch. */
const OPUS = buildProfileEntry(CLAUDE_IDENTITY, "claude-opus-5", {
  name: "Claude Opus 5",
  options: [buildEffort("low", "high", "max"), THINKING],
});
/** Offers no options at all. */
const HAIKU = buildProfileEntry(CLAUDE_IDENTITY, "claude-haiku-5", { name: "Claude Haiku 5" });
const GPT = buildProfileEntry(OPENAI_IDENTITY, "gpt-5", { name: "GPT-5" });
const GPT_MINI = buildProfileEntry(OPENAI_IDENTITY, "gpt-5-mini", { name: "GPT-5 mini" });
const TEAM_ENTRY = buildProfileEntry(TEAM_IDENTITY, "team-model", { name: "Team model" });
/** Claude's account offering GLM in pi, with the choices pi gives it. */
const GLM_IN_PI = buildProfileEntry(CLAUDE_IDENTITY, "glm-5.3", {
  name: "GLM 5.3",
  harnessId: "pi/pi",
  resolvedHarnessId: "pi/pi",
  options: [buildEffort("low", "high")],
});

const CLAUDE = buildProviderAccount(
  CLAUDE_IDENTITY,
  [],
  [
    { runnerId: LOCAL.id },
    { runnerId: REMOTE.id },
    { runnerId: MOSS.id },
    { runnerId: LOCAL.id, harnessId: "pi/pi" },
  ],
);

/** Ready on the remote runner only; on the local one it is installed but signed out, and moss does not have Codex. */
const CODEX = buildProviderAccount(
  OPENAI_IDENTITY,
  [],
  [
    { runnerId: LOCAL.id, state: "not-signed-in" },
    { runnerId: REMOTE.id },
    { runnerId: MOSS.id, state: "harness-missing" },
  ],
);

/** Ready on the local, remote and moss runners. */
const TEAM = buildProviderAccount(
  TEAM_IDENTITY,
  [],
  [{ runnerId: LOCAL.id }, { runnerId: REMOTE.id }, { runnerId: MOSS.id }],
);

const MAIN = buildModelProfile([
  buildProfileSection(CLAUDE_IDENTITY, [SONNET, OPUS, HAIKU, GLM_IN_PI]),
  buildProfileSection(OPENAI_IDENTITY, [GPT, GPT_MINI]),
  buildProfileSection(TEAM_IDENTITY, [TEAM_ENTRY]),
]);

const CATALOGS: ThreadCatalogs = {
  accounts: [CLAUDE, CODEX, TEAM],
  runners: [LOCAL, REMOTE, ISLAND, MOSS],
  thisMacRunnerId: LOCAL.id,
  providers: PROVIDERS,
  harnesses: HARNESSES,
  modelProfiles: [MAIN],
  workspaces: [PRIMARY, THREAD_3F1],
};

/** What a new draft starts with: Claude's Sonnet on the local runner, no options. */
const BASE: ThreadConfig = {
  providerAccountId: CLAUDE.id,
  harnessId: null,
  model: SONNET.model,
  accessMode: "approval-required",
  runnerId: LOCAL.id,
  profileId: "p-unrestricted",
  options: {},
};

/** Returns the picks after the user made `choices` in order. */
const applyThreadChoices = (...choices: readonly ThreadChoice[]): ThreadPicks =>
  choices.reduce(applyThreadChoice, {} as ThreadPicks);

const resolveDraft = (
  picks: ThreadPicks,
  catalogs: ThreadCatalogs = CATALOGS,
  base: ThreadConfig = BASE,
) => resolveThreadConfig(catalogs, { kind: "draft", config: base }, picks);

/** Returns the choice of a menu row: the entry's account, harness and model. */
const pickEntry = (entry: ResolvedModelProfileEntry): ThreadChoice => ({
  kind: "model",
  providerAccountId: entry.providerAccountId,
  harnessId: entry.resolvedHarnessId,
  model: entry.model,
});
/** Returns a model choice for a model no profile holds, in the account's default harness. */
const pickCustom = (model: string): ThreadChoice => ({
  kind: "model",
  providerAccountId: CLAUDE.id,
  harnessId: CLAUDE.defaultHarnessId,
  model,
});
const pickOption = (id: string, value: string | boolean): ThreadChoice => ({
  kind: "option",
  id,
  value,
});

describe("resolveThreadConfig", () => {
  it("resolves a draft's options across model switches, preserving held-back options and validating values", () => {
    const untouched = resolveDraft({});
    expect(untouched.config).toEqual({ ...BASE, workspace: { kind: "none" } });
    expect(untouched.description).toBe(SONNET);
    expect(untouched.resolvedHarnessId).toBe(CLAUDE.defaultHarnessId);

    expect(
      resolveDraft(applyThreadChoices(pickOption("effort", "high"), pickEntry(OPUS))).config,
    ).toMatchObject({ model: OPUS.model, options: { effort: "high" } });

    // X -> Y -> X restores an option the intermediate model did not support.
    const onOpus = applyThreadChoices(pickEntry(OPUS), pickOption("effort", "max"));
    expect(resolveDraft(onOpus).config.options).toEqual({ effort: "max" });
    const onSonnet = applyThreadChoice(onOpus, pickEntry(SONNET));
    expect(resolveDraft(onSonnet).config.options).toEqual({});
    expect(resolveDraft(applyThreadChoice(onSonnet, pickEntry(OPUS))).config.options).toEqual({
      effort: "max",
    });

    const baseWithOpts = { ...BASE, options: { effort: "high", bogus: "x" } };
    expect(resolveDraft({}, CATALOGS, baseWithOpts).config.options).toEqual({ effort: "high" });
    expect(
      resolveDraft(applyThreadChoices(pickOption("effort", "low")), CATALOGS, baseWithOpts).config
        .options,
    ).toEqual({ effort: "low" });
    expect(
      resolveDraft(applyThreadChoices(pickEntry(HAIKU)), CATALOGS, baseWithOpts).config.options,
    ).toEqual({});

    expect(
      resolveDraft(
        applyThreadChoices(
          pickEntry(OPUS),
          pickOption("effort", "max"),
          pickOption("effort", "low"),
        ),
      ).config.options,
    ).toEqual({ effort: "low" });

    const multiOpts = applyThreadChoices(pickOption("effort", "low"), pickOption("thinking", true));
    expect(resolveDraft(applyThreadChoice(multiOpts, pickEntry(OPUS))).config.options).toEqual({
      effort: "low",
      thinking: true,
    });
    expect(resolveDraft(applyThreadChoice(multiOpts, pickEntry(HAIKU))).config.options).toEqual({});
    expect(
      resolveDraft({ options: { thinking: "yes" }, model: OPUS.model }).config.options,
    ).toEqual({});
    expect(
      resolveDraft(applyThreadChoices(pickEntry(OPUS), pickOption("thinking", false))).config
        .options,
    ).toEqual({ thinking: false });
  });

  it("resolves a draft's account, harness, and model choices including custom models and empty accounts", () => {
    const custom = resolveDraft(
      applyThreadChoices(pickOption("effort", "low"), pickCustom("my-own")),
    );
    expect(custom.config).toMatchObject({ model: "my-own", options: {} });
    expect(custom.entry).toBeUndefined();

    const gpt = resolveDraft(applyThreadChoices(pickEntry(GPT)));
    expect(gpt.config).toMatchObject({
      providerAccountId: CODEX.id,
      harnessId: "codex/codex",
      model: GPT.model,
    });
    expect(gpt.entry).toBe(GPT);

    const glm = resolveDraft(applyThreadChoices(pickEntry(GLM_IN_PI)));
    expect(glm.config).toMatchObject({
      providerAccountId: CLAUDE.id,
      harnessId: "pi/pi",
      model: GLM_IN_PI.model,
    });
    expect(glm.resolvedHarnessId).toBe("pi/pi");
    expect(glm.entry).toBe(GLM_IN_PI);

    const inPi = { ...SONNET, harnessId: "pi/pi", resolvedHarnessId: "pi/pi", options: [] };
    const dualHarness = {
      ...CATALOGS,
      modelProfiles: [buildModelProfile([buildProfileSection(CLAUDE_IDENTITY, [SONNET, inPi])])],
    };
    expect(resolveDraft(applyThreadChoices(pickEntry(inPi)), dualHarness).entry).toBe(inPi);
    expect(resolveDraft(applyThreadChoices(pickEntry(SONNET)), dualHarness).entry).toBe(SONNET);

    const otherAccount = resolveDraft({ providerAccountId: CODEX.id });
    expect(otherAccount.config).toMatchObject({
      providerAccountId: CODEX.id,
      harnessId: null,
      model: null,
      runnerId: REMOTE.id,
    });
    expect(otherAccount.resolvedHarnessId).toBe("codex/codex");
    expect(otherAccount.entry).toBeUndefined();

    expect(
      resolveDraft({ providerAccountId: CLAUDE.id }, CATALOGS, { ...BASE, model: OPUS.model })
        .config.model,
    ).toBe(OPUS.model);

    const empty = buildProviderAccount({ ...OPENAI_IDENTITY, id: "account-empty", label: "Empty" });
    const emptyResolved = resolveDraft(
      applyThreadChoices(pickOption("effort", "low")),
      { ...CATALOGS, accounts: [CLAUDE, empty] },
      { ...BASE, providerAccountId: empty.id, model: null, runnerId: null },
    );
    expect(emptyResolved.config).toMatchObject({
      providerAccountId: empty.id,
      model: null,
      runnerId: null,
      options: {},
    });
    expect(emptyResolved).toMatchObject({ runner: undefined, entry: undefined });
  });

  it("resolves a draft's runner from explicit picks, harness availability, and account defaults", () => {
    const offline = { ...REMOTE, connectivity: "offline" as const };
    const onOffline = resolveDraft(applyThreadChoices({ kind: "runner", runnerId: REMOTE.id }), {
      ...CATALOGS,
      runners: [LOCAL, offline],
    });
    expect(onOffline.config.runnerId).toBe(REMOTE.id);
    expect(onOffline).toMatchObject({
      kind: "draft",
      runner: offline,
      diagnosticRunner: undefined,
    });

    // Codex is installed on LOCAL but not signed in: keeps picked runner so composer can explain.
    expect(
      resolveDraft(
        applyThreadChoices({ kind: "runner", runnerId: LOCAL.id }, pickEntry(GPT)),
        CATALOGS,
        { ...BASE, runnerId: REMOTE.id },
      ).config,
    ).toMatchObject({ providerAccountId: CODEX.id, runnerId: LOCAL.id, model: "gpt-5" });

    expect(
      resolveDraft(
        applyThreadChoices({ kind: "runner", runnerId: REMOTE.id }, pickEntry(TEAM_ENTRY)),
      ).config,
    ).toMatchObject({ providerAccountId: TEAM.id, runnerId: REMOTE.id, model: TEAM_ENTRY.model });

    // Codex lacks harness on MOSS -> falls back to REMOTE, then MOSS returns when switching to TEAM.
    const pickedMoss = applyThreadChoices({ kind: "runner", runnerId: MOSS.id });
    const onCodex = applyThreadChoice(pickedMoss, pickEntry(GPT));
    expect(resolveDraft(onCodex).config).toMatchObject({ runnerId: REMOTE.id, model: GPT.model });
    const onTeam = applyThreadChoice(onCodex, pickEntry(TEAM_ENTRY));
    expect(resolveDraft(onTeam).config).toMatchObject({ runnerId: MOSS.id });
    expect(onTeam.runnerId).toBe(MOSS.id);

    expect(
      resolveDraft(applyThreadChoices(pickEntry(GLM_IN_PI)), CATALOGS, {
        ...BASE,
        runnerId: REMOTE.id,
      }).config.runnerId,
    ).toBe(LOCAL.id);

    const toCodex = applyThreadChoices(pickEntry(GPT));
    expect(resolveDraft(toCodex).config.runnerId).toBe(REMOTE.id);
    expect(resolveDraft(applyThreadChoice(toCodex, pickEntry(TEAM_ENTRY))).config).toMatchObject({
      runnerId: LOCAL.id,
    });

    const signedOut = buildProviderAccount(
      ANTHROPIC_IDENTITY,
      [],
      [{ runnerId: LOCAL.id, state: "not-signed-in" }],
    );
    const noDefault = resolveDraft(
      {},
      { ...CATALOGS, accounts: [signedOut] },
      { ...BASE, providerAccountId: signedOut.id, model: null, runnerId: null },
    );
    expect(noDefault.config.runnerId).toBeNull();
    expect(noDefault).toMatchObject({ runner: undefined, diagnosticRunner: LOCAL });
  });

  it("pins a draft's runner and menuRunnerId to a joined workspace and restores them when leaving", () => {
    const joined = { kind: "existing", workspaceId: THREAD_3F1.id } as const;
    const joinedChoice: ThreadChoice = { kind: "workspace", workspace: joined };
    const pickedRemote: ThreadChoice = { kind: "runner", runnerId: REMOTE.id };

    const whileJoined = resolveDraft(applyThreadChoices(pickedRemote, joinedChoice));
    expect(whileJoined.config.runnerId).toBe(MOSS.id);
    expect(whileJoined).toMatchObject({ joined: THREAD_3F1, runner: MOSS, menuRunnerId: MOSS.id });

    const left = applyThreadChoice(applyThreadChoices(pickedRemote, joinedChoice), {
      kind: "workspace",
      workspace: { kind: "none" },
    });
    expect(resolveDraft(left)).toMatchObject({ joined: undefined });
    expect(resolveDraft(left).config.runnerId).toBe(REMOTE.id);

    const leftWithoutPick = applyThreadChoices(joinedChoice, {
      kind: "workspace",
      workspace: { kind: "none" },
    });
    expect(resolveDraft(leftWithoutPick).config.runnerId).toBe(LOCAL.id);

    expect(resolveDraft(applyThreadChoices(pickedRemote)).menuRunnerId).toBe(REMOTE.id);
    expect(resolveDraft({}).menuRunnerId).toBeNull();

    expect(
      resolveDraft(applyThreadChoices(joinedChoice, pickEntry(TEAM_ENTRY))).config,
    ).toMatchObject({ runnerId: MOSS.id, model: TEAM_ENTRY.model });
    expect(resolveDraft(applyThreadChoices(joinedChoice, pickEntry(GPT))).config).toMatchObject({
      runnerId: MOSS.id,
      model: GPT.model,
    });
  });

  it("resolves a draft's default, named, and picked workspace and harness", () => {
    const withRepo: ThreadCatalogs = {
      ...CATALOGS,
      projects: [WEBSHOP_PROJECT],
      resources: [WEBSHOP],
    };
    const inProject: ThreadConfig = { ...BASE, projectId: WEBSHOP_PROJECT.id, workspace: null };

    expect(resolveDraft({}, withRepo, inProject).config.workspace).toEqual({
      kind: "ephemeral",
      checkouts: [{ resourceId: WEBSHOP.id }],
    });
    expect(
      resolveDraft({}, withRepo, { ...inProject, preferredWorkspace: "primary" }).config.workspace,
    ).toEqual({ kind: "primary", resourceId: WEBSHOP.id });

    const named: ThreadConfig = {
      ...inProject,
      workspace: { kind: "existing", workspaceId: PRIMARY.id },
    };
    expect(resolveDraft({}, withRepo, named).config.workspace).toEqual(named.workspace);
    expect(
      resolveDraft(
        applyThreadChoices({ kind: "workspace", workspace: { kind: "none" } }),
        withRepo,
        named,
      ).config.workspace,
    ).toEqual({ kind: "none" });
    expect(resolveDraft({}).config.workspace).toEqual({ kind: "none" });

    const piDraft = resolveDraft({}, CATALOGS, {
      ...BASE,
      harnessId: "pi/pi",
      model: GLM_IN_PI.model,
    });
    expect(piDraft.config.harnessId).toBe("pi/pi");
    expect(piDraft.resolvedHarnessId).toBe("pi/pi");
    expect(piDraft.entry?.name).toBe("GLM 5.3");

    expect(
      resolveDraft({}, CATALOGS, { ...BASE, harnessId: "pi/pi", model: SONNET.model }).entry,
    ).toBeUndefined();
    expect(resolveDraft({}).resolvedHarnessId).toBe(ANTHROPIC_IDENTITY.harnessId);

    const switchedAccount = resolveDraft({ providerAccountId: CODEX.id }, CATALOGS, {
      ...BASE,
      harnessId: "pi/pi",
    });
    expect(switchedAccount.config.harnessId).toBeNull();
    expect(switchedAccount.resolvedHarnessId).toBe(OPENAI_IDENTITY.harnessId);
  });

  it("locks an active thread to its session's account, runner, harness, workspace, and access mode, and falls back to probed models", () => {
    const buildActiveSession = (over: Partial<Parameters<typeof buildSession>[0]> = {}) =>
      buildSession({
        id: "s1",
        providerAccountId: CLAUDE.id,
        runnerId: LOCAL.id,
        workspaceId: THREAD_3F1.id,
        accessMode: "approval-required",
        modelSelection: { model: SONNET.model, options: { effort: "high" } },
        ...over,
      });
    const resolveActive = (picks: ThreadPicks, over?: Parameters<typeof buildActiveSession>[0]) =>
      resolveThreadConfig(CATALOGS, { kind: "active", session: buildActiveSession(over) }, picks);

    const locked = resolveActive(
      applyThreadChoices(
        { kind: "runner", runnerId: REMOTE.id },
        { kind: "workspace", workspace: { kind: "none" } },
        { kind: "accessMode", value: "full-access" },
        pickEntry(GPT),
      ),
    );
    expect(locked.config).toMatchObject({
      providerAccountId: CLAUDE.id,
      runnerId: LOCAL.id,
      workspace: { kind: "existing", workspaceId: THREAD_3F1.id },
      accessMode: "approval-required",
    });
    expect(locked).toMatchObject({ kind: "active", sessionId: "s1", runner: LOCAL });

    const onIsland = resolveActive({}, { runnerId: ISLAND.id });
    expect(onIsland.config.runnerId).toBe(ISLAND.id);
    expect(onIsland.description).toBe(SONNET);
    expect(onIsland.resolvedHarnessId).toBe(CLAUDE.defaultHarnessId);

    const piActive = resolveActive(
      {},
      { harnessId: "pi/pi", modelSelection: { model: GLM_IN_PI.model, options: {} } },
    );
    expect(piActive.config.harnessId).toBe("pi/pi");
    expect(piActive.resolvedHarnessId).toBe("pi/pi");
    expect(piActive.description?.name).toBe("GLM 5.3");

    // Probed fallback for models not in any profile
    const probed = (slug: string, name: string, probedAt: string, status: "ok" | "error" = "ok") =>
      buildSnapshot({
        harnessId: CLAUDE.defaultHarnessId,
        runnerId: LOCAL.id,
        probedAt,
        auth: status === "ok" ? { status: "ok" } : { status },
        models: [{ slug, name, imageInput: { maxBytes: null }, options: [buildEffort("low")] }],
      });
    const withSnapshots = (...snapshots: ReturnType<typeof probed>[]): ThreadCatalogs => ({
      ...CATALOGS,
      accounts: [{ ...CLAUDE, snapshots }, CODEX, TEAM],
    });
    const resolveWith = (catalogs: ThreadCatalogs, model: string) =>
      resolveThreadConfig(
        catalogs,
        { kind: "active", session: buildActiveSession({ modelSelection: { model, options: {} } }) },
        {},
      );

    const newestGood = resolveWith(
      withSnapshots(
        probed("retired-model", "Retired old", "2026-09-05T09:00:00.000Z"),
        probed("retired-model", "Retired new", "2026-09-05T10:00:00.000Z"),
      ),
      "retired-model",
    );
    expect(newestGood.description).toMatchObject({
      name: "Retired new",
      imageInput: { maxBytes: null },
      options: [expect.objectContaining({ id: "effort" })],
    });
    expect(newestGood.config.model).toBe("retired-model");

    expect(
      resolveWith(
        withSnapshots(
          probed("retired-model", "Failed probe", "2026-09-05T11:00:00.000Z", "error"),
          {
            ...probed("retired-model", "Other harness", "2026-09-05T12:00:00.000Z"),
            harnessId: "pi/pi",
          },
        ),
        "retired-model",
      ).description,
    ).toBeUndefined();

    expect(
      resolveWith(
        withSnapshots(probed(SONNET.model, "From the probe", "2026-09-05T10:00:00.000Z")),
        SONNET.model,
      ).description,
    ).toBe(SONNET);
  });

  it("computes outgoing deltas for an active thread on the same model and across model switches", () => {
    const buildActiveSession = (over: Partial<Parameters<typeof buildSession>[0]> = {}) =>
      buildSession({
        id: "s1",
        providerAccountId: CLAUDE.id,
        runnerId: LOCAL.id,
        workspaceId: THREAD_3F1.id,
        accessMode: "approval-required",
        modelSelection: { model: SONNET.model, options: { effort: "high" } },
        ...over,
      });
    const resolveActive = (picks: ThreadPicks, over?: Parameters<typeof buildActiveSession>[0]) =>
      resolveThreadConfig(CATALOGS, { kind: "active", session: buildActiveSession(over) }, picks);

    const idle = resolveActive({});
    expect(idle.config).toMatchObject({ model: SONNET.model, options: { effort: "high" } });
    expect(idle.outgoing).toEqual({});

    // Same model
    const overlaid = resolveActive(
      applyThreadChoices(
        pickOption("effort", "low"),
        pickOption("thinking", true),
        pickOption("bogus", "x"),
      ),
    );
    expect(overlaid.config.options).toEqual({ effort: "low" });
    expect(overlaid.outgoing).toEqual({ options: { effort: "low" } });

    const invalidVal = resolveActive(applyThreadChoices(pickOption("effort", "max")));
    expect(invalidVal.config.options).toEqual({ effort: "high" });
    expect(invalidVal.outgoing).toEqual({});

    expect(resolveActive(applyThreadChoices(pickOption("effort", "high"))).outgoing).toEqual({});
    expect(resolveActive(applyThreadChoices(pickEntry(SONNET))).outgoing).toEqual({});

    const customActive = resolveActive(applyThreadChoices(pickOption("depth", "5")), {
      modelSelection: { model: "my-own", options: { depth: "3" } },
    });
    expect(customActive.config.options).toEqual({ depth: "3" });
    expect(customActive.outgoing).toEqual({});

    const onIslandOpt = resolveActive(applyThreadChoices(pickOption("effort", "low")), {
      runnerId: ISLAND.id,
    });
    expect(onIslandOpt.config.options).toEqual({ effort: "low" });
    expect(onIslandOpt.outgoing).toEqual({ options: { effort: "low" } });

    // Switching models
    const toOpus = resolveActive(applyThreadChoices(pickEntry(OPUS)));
    expect(toOpus.config).toMatchObject({ model: OPUS.model, options: { effort: "high" } });
    expect(toOpus.outgoing).toEqual({ model: OPUS.model, options: { effort: "high" } });

    expect(
      resolveActive(
        applyThreadChoices(
          pickEntry(OPUS),
          pickOption("effort", "max"),
          pickOption("thinking", true),
        ),
      ).outgoing,
    ).toEqual({ model: OPUS.model, options: { effort: "max", thinking: true } });

    const toHaiku = resolveActive(applyThreadChoices(pickEntry(HAIKU)));
    expect(toHaiku.config.options).toEqual({});
    expect(toHaiku.outgoing).toEqual({ model: HAIKU.model });

    const backToSonnet = resolveActive(applyThreadChoices(pickEntry(HAIKU), pickEntry(SONNET)));
    expect(backToSonnet.config.options).toEqual({ effort: "high" });
    expect(backToSonnet.outgoing).toEqual({});

    expect(
      resolveActive(applyThreadChoices(pickOption("effort", "low"), pickCustom("my-own"))).outgoing,
    ).toEqual({ model: "my-own" });
  });
});
