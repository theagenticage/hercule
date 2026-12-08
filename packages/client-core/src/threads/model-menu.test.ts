/**
 * Tests `buildModelMenu(catalogs, current, view)`, which builds what the model
 * selector renders from the user's Model Profiles:
 *
 * - a draft shows every profile as a head, one unfolded; the unfolded profile
 *   shows Recent, then one lane per account with its entries, and a filter
 *   shows for more than eight entries in all profiles together;
 * - an entry that cannot run is dimmed with its reason, and offers a sign-in
 *   when signing in would fix it;
 * - a running thread shows one flat list of its account and harness.
 */
import { describe, expect, it } from "vitest";
import type { ProviderAccount, ResolvedModelProfileEntry, Runner } from "@hercule/contract";
import {
  ANTHROPIC_IDENTITY,
  HARNESSES,
  OPENAI_IDENTITY,
  PROVIDERS,
  WITH_AGENTS,
  ZAI_IDENTITY,
  buildModelProfile,
  buildProfileEntry,
  buildProfileSection,
  buildProviderAccount,
} from "../providers.testing";
import type { ThreadCatalogs } from "./config";
import {
  buildModelMenu,
  buildProfileLanes,
  type ModelMenu,
  type ModelMenuView,
} from "./model-menu";

const buildRunner = (overrides: Partial<Runner> & { id: string }): Runner => ({
  ...WITH_AGENTS,
  ...overrides,
});

const MOSS = buildRunner({ id: "r-moss", name: "moss" });
const COVE = buildRunner({ id: "r-cove", name: "cove" });

const CLAUDE_HARNESS = ANTHROPIC_IDENTITY.harnessId;
const CODEX_HARNESS = OPENAI_IDENTITY.harnessId;

/** Anthropic: ready on both machines. */
const CLAUDE = buildProviderAccount(
  ANTHROPIC_IDENTITY,
  [],
  [{ runnerId: MOSS.id }, { runnerId: COVE.id }],
);
/** OpenAI: signed in on cove only. */
const CODEX = buildProviderAccount(
  OPENAI_IDENTITY,
  [],
  [{ runnerId: MOSS.id, state: "not-signed-in" }, { runnerId: COVE.id }],
);
/** Z.ai: pi is on neither machine. */
const ZAI = buildProviderAccount(
  ZAI_IDENTITY,
  [],
  [
    { runnerId: MOSS.id, state: "harness-missing" },
    { runnerId: COVE.id, state: "harness-missing" },
  ],
);

const SONNET = buildProfileEntry(ANTHROPIC_IDENTITY, "claude-sonnet-5", { name: "Sonnet 5" });
const OPUS = buildProfileEntry(ANTHROPIC_IDENTITY, "claude-opus-5", { name: "Opus 5" });
const GPT = buildProfileEntry(OPENAI_IDENTITY, "gpt-6", { name: "GPT-6" });
const GLM = buildProfileEntry(ZAI_IDENTITY, "glm-5.3", { name: "GLM 5.3" });

const buildCatalogs = (
  modelProfiles: ThreadCatalogs["modelProfiles"],
  accounts: readonly ProviderAccount[] = [CLAUDE, CODEX, ZAI],
  runners: readonly Runner[] = [MOSS, COVE],
): ThreadCatalogs => ({
  accounts,
  runners,
  thisMacRunnerId: MOSS.id,
  providers: PROVIDERS,
  harnesses: HARNESSES,
  modelProfiles,
});

/** The open profile: Claude's two models, Codex's, and Z.ai's. Opus is the default. */
const MAIN = buildModelProfile(
  [
    buildProfileSection(ANTHROPIC_IDENTITY, [SONNET, OPUS]),
    buildProfileSection(OPENAI_IDENTITY, [GPT]),
    buildProfileSection(ZAI_IDENTITY, [GLM]),
  ],
  { defaultEntry: { providerAccountId: CLAUDE.id, model: "claude-opus-5", harnessId: null } },
);

const CURRENT = {
  providerAccountId: CLAUDE.id,
  harnessId: null,
  model: "claude-sonnet-5",
  runnerId: null,
};

const DRAFT: ModelMenuView = {
  kind: "draft",
  filter: "",
  recent: [],
  runnerId: null,
  openedProfileId: null,
  lastOpenProfileId: null,
  now: new Date("2026-10-31T12:00:00Z"),
  timezone: "UTC",
};

const readDraft = (menu: ModelMenu) => {
  if (menu.kind !== "draft") throw new Error("expected a draft menu");
  return menu;
};

const readDraftProfile = (menu: ModelMenu) => {
  const profile = readDraft(menu).profiles.find((each) => each.unfolded);
  if (profile === undefined) throw new Error("expected an unfolded profile");
  return profile;
};

const readActive = (menu: ModelMenu) => {
  if (menu.kind !== "active") throw new Error("expected a running thread's menu");
  return menu;
};

describe("buildModelMenu for a draft", () => {
  it("builds lanes, row fields, harness labels, current/default flags, account labels, and empty states", () => {
    expect(buildModelMenu(buildCatalogs([]), CURRENT, DRAFT)).toEqual({
      kind: "draft",
      filterable: false,
      hasHeads: false,
      profiles: [],
      empty: "No Model Profile yet.",
    });

    const mainMenu = buildModelMenu(buildCatalogs([MAIN]), CURRENT, DRAFT);
    expect(mainMenu).toMatchObject({ empty: null, hasHeads: false });
    const profile = readDraftProfile(mainMenu);
    expect(profile).toMatchObject({ profileId: MAIN.id, name: "Main" });
    expect(
      profile.lanes.map((lane) => [lane.name, lane.providerId, lane.rows.map((row) => row.name)]),
    ).toEqual([
      ["Anthropic", "anthropic/anthropic", ["Sonnet 5", "Opus 5"]],
      ["OpenAI", "openai/openai", ["GPT-6"]],
      ["Z.ai", "zai/zai", ["GLM 5.3"]],
    ]);

    const [sonnet, opus] = profile.lanes[0]!.rows;
    expect(sonnet).toEqual({
      providerAccountId: CLAUDE.id,
      providerId: "anthropic/anthropic",
      harnessId: CLAUDE_HARNESS,
      model: "claude-sonnet-5",
      name: "Sonnet 5",
      inHarness: null,
      isDefault: false,
      isCurrent: true,
      problem: null,
    });
    expect(opus).toMatchObject({ isDefault: true, isCurrent: false });

    // Alternate harness vs section harness, and current matched by harness too
    const inPi = buildProfileEntry(ANTHROPIC_IDENTITY, "claude-sonnet-5", {
      name: "Sonnet 5",
      harnessId: "pi/pi",
      resolvedHarnessId: "pi/pi",
    });
    const dualProfile = buildModelProfile([
      buildProfileSection(ANTHROPIC_IDENTITY, [SONNET, inPi]),
    ]);
    const claudeWithPi = buildProviderAccount(
      ANTHROPIC_IDENTITY,
      [],
      [{ runnerId: MOSS.id }, { runnerId: MOSS.id, harnessId: "pi/pi" }],
    );
    expect(
      readDraftProfile(
        buildModelMenu(buildCatalogs([dualProfile], [claudeWithPi]), CURRENT, DRAFT),
      ).lanes[0]!.rows.map((row) => [row.harnessId, row.inHarness, row.isCurrent]),
    ).toEqual([
      [CLAUDE_HARNESS, null, true],
      ["pi/pi", "pi", false],
    ]);
    expect(
      readDraftProfile(
        buildModelMenu(buildCatalogs([dualProfile]), { ...CURRENT, harnessId: "pi/pi" }, DRAFT),
      ).lanes[0]!.rows.map((row) => row.isCurrent),
    ).toEqual([false, true]);

    const sectionPiProfile = buildModelProfile([
      buildProfileSection(
        ANTHROPIC_IDENTITY,
        [buildProfileEntry(ANTHROPIC_IDENTITY, "claude-sonnet-5", { resolvedHarnessId: "pi/pi" })],
        { harnessId: "pi/pi" },
      ),
    ]);
    expect(
      readDraftProfile(buildModelMenu(buildCatalogs([sectionPiProfile]), CURRENT, DRAFT)).lanes[0]!
        .rows[0]!.inHarness,
    ).toBeNull();

    // Account label
    const work = buildProviderAccount({ ...ANTHROPIC_IDENTITY, id: "account-work", label: "work" });
    const workIdentity = { ...ANTHROPIC_IDENTITY, id: "account-work" };
    const workProfile = buildModelProfile([
      buildProfileSection(workIdentity, [buildProfileEntry(workIdentity, "claude-opus-5")]),
    ]);
    expect(
      readDraftProfile(
        buildModelMenu(
          buildCatalogs([workProfile], [work, CLAUDE]),
          { ...CURRENT, model: null },
          DRAFT,
        ),
      ).lanes.map((lane) => lane.name),
    ).toEqual(["Anthropic · work"]);

    // Empty / missing account / empty profile
    const emptyProfile = buildModelProfile([buildProfileSection(ANTHROPIC_IDENTITY, [])]);
    const emptyMenu = buildModelMenu(buildCatalogs([emptyProfile]), CURRENT, DRAFT);
    expect(emptyMenu).toMatchObject({ empty: null });
    expect(readDraftProfile(emptyMenu).empty).toBe("No models in this profile yet.");

    const sparseProfile = buildModelProfile([
      buildProfileSection(ANTHROPIC_IDENTITY, []),
      buildProfileSection(OPENAI_IDENTITY, [GPT]),
    ]);
    expect(
      readDraftProfile(buildModelMenu(buildCatalogs([sparseProfile]), CURRENT, DRAFT)).lanes.map(
        (lane) => lane.name,
      ),
    ).toEqual(["OpenAI"]);
    expect(
      readDraftProfile(buildModelMenu(buildCatalogs([MAIN], [CLAUDE]), CURRENT, DRAFT)).lanes.map(
        (lane) => lane.name,
      ),
    ).toEqual(["Anthropic"]);
  });

  it("filters entries and Recent by display name, model id, and multi-word queries, and enables filter past 8 entries", () => {
    const entries = (count: number) =>
      Array.from({ length: count }, (_, index) =>
        buildProfileEntry(ANTHROPIC_IDENTITY, `model-${String(index)}`),
      );
    const filterable = (count: number) =>
      buildModelMenu(
        buildCatalogs([
          buildModelProfile([buildProfileSection(ANTHROPIC_IDENTITY, entries(count))]),
        ]),
        CURRENT,
        DRAFT,
      ).filterable;
    expect(filterable(8)).toBe(false);
    expect(filterable(9)).toBe(true);

    const splitNine = buildModelProfile([
      buildProfileSection(
        ANTHROPIC_IDENTITY,
        Array.from({ length: 5 }, (_, i) =>
          buildProfileEntry(ANTHROPIC_IDENTITY, `a-${String(i)}`),
        ),
      ),
      buildProfileSection(
        OPENAI_IDENTITY,
        Array.from({ length: 4 }, (_, i) => buildProfileEntry(OPENAI_IDENTITY, `o-${String(i)}`)),
      ),
    ]);
    expect(buildModelMenu(buildCatalogs([splitNine]), CURRENT, DRAFT).filterable).toBe(true);

    const catalogs = buildCatalogs([MAIN]);
    expect(
      readDraftProfile(buildModelMenu(catalogs, CURRENT, { ...DRAFT, filter: " opus " })).lanes.map(
        (lane) => lane.rows.map((row) => row.model),
      ),
    ).toEqual([["claude-opus-5"]]);
    expect(
      readDraftProfile(buildModelMenu(catalogs, CURRENT, { ...DRAFT, filter: "GPT-6" })).lanes.map(
        (lane) => lane.name,
      ),
    ).toEqual(["OpenAI"]);
    expect(
      readDraftProfile(buildModelMenu(catalogs, CURRENT, { ...DRAFT, filter: "opus 5" })).lanes.map(
        (lane) => lane.rows.map((row) => row.model),
      ),
    ).toEqual([["claude-opus-5"]]);
    expect(buildModelMenu(catalogs, CURRENT, { ...DRAFT, filter: "zzz" })).toMatchObject({
      profiles: [],
      empty: "No model matches.",
    });

    const recent = [
      { providerAccountId: CLAUDE.id, harnessId: CLAUDE_HARNESS, model: "claude-opus-5" },
      { providerAccountId: CODEX.id, harnessId: CODEX_HARNESS, model: "gpt-6" },
    ];
    expect(
      readDraftProfile(
        buildModelMenu(catalogs, CURRENT, { ...DRAFT, filter: "gpt", recent }),
      ).recent.map((row) => row.model),
    ).toEqual(["gpt-6"]);
  });

  it("populates Recent up to three matching entries and qualifies account name only when ambiguous", () => {
    const fourRecent = [
      { providerAccountId: CODEX.id, harnessId: CODEX_HARNESS, model: "gpt-6" },
      { providerAccountId: CLAUDE.id, harnessId: CLAUDE_HARNESS, model: "claude-opus-5" },
      { providerAccountId: ZAI.id, harnessId: "pi/pi", model: "glm-5.3" },
      { providerAccountId: CLAUDE.id, harnessId: CLAUDE_HARNESS, model: "claude-sonnet-5" },
    ];
    expect(
      readDraftProfile(
        buildModelMenu(buildCatalogs([MAIN]), CURRENT, { ...DRAFT, recent: fourRecent }),
      ).recent.map((row) => row.name),
    ).toEqual(["GPT-6", "Opus 5", "GLM 5.3"]);

    const mismatched = [
      { providerAccountId: CLAUDE.id, harnessId: CLAUDE_HARNESS, model: "claude-haiku-5" },
      { providerAccountId: CLAUDE.id, harnessId: "pi/pi", model: "claude-opus-5" },
      { providerAccountId: CLAUDE.id, harnessId: CLAUDE_HARNESS, model: "claude-opus-5" },
    ];
    expect(
      readDraftProfile(
        buildModelMenu(buildCatalogs([MAIN]), CURRENT, { ...DRAFT, recent: mismatched }),
      ).recent.map((row) => row.model),
    ).toEqual(["claude-opus-5"]);

    const singleRecent = [
      { providerAccountId: CLAUDE.id, harnessId: CLAUDE_HARNESS, model: "claude-opus-5" },
    ];
    expect(
      readDraftProfile(
        buildModelMenu(buildCatalogs([MAIN]), CURRENT, { ...DRAFT, recent: singleRecent }),
      ).recent[0],
    ).toMatchObject({ isDefault: true, account: null });

    const work = buildProviderAccount({ ...ANTHROPIC_IDENTITY, id: "account-work", label: "work" });
    expect(
      readDraftProfile(
        buildModelMenu(buildCatalogs([MAIN], [CLAUDE, work, CODEX, ZAI]), CURRENT, {
          ...DRAFT,
          recent: singleRecent,
        }),
      ).recent[0],
    ).toMatchObject({ account: "Anthropic" });
  });

  it("reports readiness problems and sign-in actions on a selected machine", () => {
    expect(
      readDraftProfile(
        buildModelMenu(buildCatalogs([MAIN]), CURRENT, { ...DRAFT, runnerId: MOSS.id }),
      ).lanes[1]!.rows[0]!.problem,
    ).toEqual({
      message: "not signed in on moss",
      signIn: { providerAccountId: CODEX.id, runnerId: MOSS.id, subject: "OpenAI on moss" },
    });

    expect(
      readDraftProfile(
        buildModelMenu(buildCatalogs([MAIN]), CURRENT, { ...DRAFT, runnerId: COVE.id }),
      ).lanes[1]!.rows[0]!.problem,
    ).toBeNull();

    // Entry harness readiness vs missing adapter
    const inPi = buildProfileEntry(ANTHROPIC_IDENTITY, "claude-sonnet-5", {
      harnessId: "pi/pi",
      resolvedHarnessId: "pi/pi",
    });
    const mossWithPi = {
      ...MOSS,
      facts: { ...MOSS.facts!, adapters: [...MOSS.facts!.adapters, "pi/pi"] },
    };
    expect(
      readDraftProfile(
        buildModelMenu(
          buildCatalogs(
            [buildModelProfile([buildProfileSection(ANTHROPIC_IDENTITY, [SONNET, inPi])])],
            [CLAUDE, CODEX, ZAI],
            [mossWithPi, COVE],
          ),
          CURRENT,
          { ...DRAFT, runnerId: MOSS.id },
        ),
      ).lanes[0]!.rows.map((row) => row.problem?.message ?? null),
    ).toEqual([null, "pi is not on moss"]);

    expect(
      readDraftProfile(
        buildModelMenu(
          buildCatalogs([buildModelProfile([buildProfileSection(ANTHROPIC_IDENTITY, [inPi])])]),
          CURRENT,
          { ...DRAFT, runnerId: MOSS.id },
        ),
      ).lanes[0]!.rows[0]!.problem?.message,
    ).toBe("Hercule on moss cannot run pi");

    // Controller-reported states on selected machine
    const states = [
      ["not-signed-in", "not signed in on moss"],
      ["credential-missing", "no key"],
      ["token-expired", "expired"],
      ["harness-missing", "Claude Code is not on moss"],
      ["harness-too-old", "Claude Code on moss is too old"],
    ] as const;
    for (const [state, message] of states) {
      const claude = buildProviderAccount(ANTHROPIC_IDENTITY, [], [{ runnerId: MOSS.id, state }]);
      expect(
        readDraftProfile(
          buildModelMenu(buildCatalogs([MAIN], [claude, CODEX, ZAI]), CURRENT, {
            ...DRAFT,
            runnerId: MOSS.id,
          }),
        ).lanes[0]!.rows[0]!.problem?.message,
        state,
      ).toBe(message);
    }

    // Sign-in only for not-signed-in on online/draining runners
    const offline = buildRunner({ id: MOSS.id, name: "moss", connectivity: "offline" });
    const draining = buildRunner({ id: MOSS.id, name: "moss", lifecycle: "draining" });
    const expiredClaude = buildProviderAccount(
      ANTHROPIC_IDENTITY,
      [],
      [{ runnerId: MOSS.id, state: "token-expired" }],
    );
    expect(
      readDraftProfile(
        buildModelMenu(buildCatalogs([MAIN], [expiredClaude, CODEX, ZAI]), CURRENT, {
          ...DRAFT,
          runnerId: MOSS.id,
        }),
      ).lanes[0]!.rows[0]!.problem?.signIn,
    ).toBeNull();

    const signInOn = (runners: readonly Runner[]) =>
      readDraftProfile(
        buildModelMenu(buildCatalogs([MAIN], [CLAUDE, CODEX, ZAI], runners), CURRENT, {
          ...DRAFT,
          runnerId: MOSS.id,
        }),
      ).lanes[1]!.rows[0]!.problem;
    expect(signInOn([offline, COVE])).toMatchObject({
      message: "not signed in on moss",
      signIn: null,
    });
    expect(signInOn([draining, COVE])?.signIn).toMatchObject({ runnerId: MOSS.id });
  });

  it("handles token-creating accounts, model/harness-level problems, and no-machine-selected problems", () => {
    const TOKEN_KIND = {
      id: "subscription-token",
      title: "Claude subscription token",
      description: "A token made once and used on every machine.",
      setup: [{ kind: "harness-login", method: "create-token" }],
      harnesses: [CLAUDE_HARNESS],
    } as const;
    const providers = PROVIDERS.map((provider) =>
      provider.id === ANTHROPIC_IDENTITY.providerId
        ? { ...provider, kinds: [...provider.kinds, TOKEN_KIND] }
        : provider,
    );
    const tokenAccount = (state: "credential-missing" | "token-expired") => ({
      ...buildProviderAccount(ANTHROPIC_IDENTITY, [], [{ runnerId: MOSS.id, state }]),
      kind: TOKEN_KIND.id,
    });
    for (const [state, message] of [
      ["credential-missing", "no token"],
      ["token-expired", "expired"],
    ] as const) {
      expect(
        readDraftProfile(
          buildModelMenu(
            { ...buildCatalogs([MAIN], [tokenAccount(state), CODEX, ZAI]), providers },
            CURRENT,
            { ...DRAFT, runnerId: MOSS.id },
          ),
        ).lanes[0]!.rows[0]!.problem,
        state,
      ).toEqual({
        message,
        signIn: {
          providerAccountId: CLAUDE.id,
          runnerId: MOSS.id,
          subject: "Anthropic on moss",
        },
      });
    }

    const expiredEntry: ResolvedModelProfileEntry = {
      ...SONNET,
      problem: { reason: "token-expired", message: "controller words" },
    };
    expect(
      readDraftProfile(
        buildModelMenu(
          {
            ...buildCatalogs(
              [buildModelProfile([buildProfileSection(ANTHROPIC_IDENTITY, [expiredEntry])])],
              [tokenAccount("token-expired")],
            ),
            providers,
          },
          CURRENT,
          DRAFT,
        ),
      ).lanes[0]!.rows[0]!.problem,
    ).toMatchObject({ message: "expired", signIn: { runnerId: MOSS.id } });

    // Model-level and harness-not-allowed problems keep controller wording with no sign-in
    const modelProblems = buildModelProfile([
      buildProfileSection(ANTHROPIC_IDENTITY, [
        {
          ...SONNET,
          problem: {
            reason: "model-left-catalog",
            message: "Anthropic no longer lists this model",
          },
        },
        {
          ...OPUS,
          problem: { reason: "harness-lacks-model", message: "pi does not list this model" },
        },
        {
          ...SONNET,
          model: "claude-refused",
          problem: { reason: "harness-not-allowed", message: "controller words" },
        },
      ]),
    ]);
    for (const runnerId of [null, MOSS.id]) {
      const rows = readDraftProfile(
        buildModelMenu(buildCatalogs([modelProblems]), CURRENT, { ...DRAFT, runnerId }),
      ).lanes[0]!.rows;
      expect(
        rows.map((row) => row.problem),
        String(runnerId),
      ).toEqual([
        { message: "Anthropic no longer lists this model", signIn: null },
        { message: "pi does not list this model", signIn: null },
        { message: "controller words", signIn: null },
      ]);
    }

    // No machine selected
    expect(
      readDraftProfile(buildModelMenu(buildCatalogs([MAIN]), CURRENT, DRAFT)).lanes.every(
        (lane) => lane.rows[0]!.problem === null,
      ),
    ).toBe(true);

    const withProblem = (
      entry: ResolvedModelProfileEntry,
      problem: ResolvedModelProfileEntry["problem"],
    ) => buildModelProfile([buildProfileSection(OPENAI_IDENTITY, [{ ...entry, problem }])]);

    const codexOnCove = buildProviderAccount(
      OPENAI_IDENTITY,
      [],
      [
        { runnerId: MOSS.id, state: "harness-missing" },
        { runnerId: COVE.id, state: "not-signed-in" },
      ],
    );
    expect(
      readDraftProfile(
        buildModelMenu(
          buildCatalogs(
            [withProblem(GPT, { reason: "not-signed-in", message: "controller words" })],
            [codexOnCove],
          ),
          CURRENT,
          DRAFT,
        ),
      ).lanes[0]!.rows[0]!.problem,
    ).toEqual({
      message: "not signed in on cove",
      signIn: { providerAccountId: codexOnCove.id, runnerId: COVE.id, subject: "OpenAI on cove" },
    });

    const codexBoth = buildProviderAccount(
      OPENAI_IDENTITY,
      [],
      [
        { runnerId: MOSS.id, state: "not-signed-in" },
        { runnerId: COVE.id, state: "not-signed-in" },
      ],
    );
    const offlineMoss = buildRunner({ id: MOSS.id, name: "moss", connectivity: "offline" });
    expect(
      readDraftProfile(
        buildModelMenu(
          buildCatalogs(
            [withProblem(GPT, { reason: "not-signed-in", message: "controller words" })],
            [codexBoth],
            [offlineMoss, COVE],
          ),
          CURRENT,
          DRAFT,
        ),
      ).lanes[0]!.rows[0]!.problem?.signIn,
    ).toMatchObject({ runnerId: COVE.id });

    const otherReasons = [
      ["credential-missing", "no key"],
      ["token-expired", "expired"],
      ["harness-missing", "Codex is not on any machine"],
      ["harness-too-old", "Codex is too old"],
      ["no-runner", "no machine is connected"],
    ] as const;
    for (const [reason, message] of otherReasons) {
      const profile = withProblem(GPT, { reason, message: "controller words" });
      expect(
        readDraftProfile(buildModelMenu(buildCatalogs([profile], [CODEX]), CURRENT, DRAFT))
          .lanes[0]!.rows[0]!.problem,
        reason,
      ).toEqual({ message, signIn: null });
    }
  });

  it("handles pending sections and new models across menu filtering and Settings lanes", () => {
    const pending = buildModelProfile([
      buildProfileSection(ANTHROPIC_IDENTITY, [SONNET]),
      buildProfileSection(OPENAI_IDENTITY, "pending"),
    ]);
    expect(
      readDraftProfile(buildModelMenu(buildCatalogs([pending]), CURRENT, DRAFT)).lanes.map(
        (lane) => [lane.name, lane.rows.length, lane.note],
      ),
    ).toEqual([
      ["Anthropic", 1, null],
      ["OpenAI", 0, "Reading models…"],
    ]);
    expect(
      readDraftProfile(
        buildModelMenu(buildCatalogs([pending]), CURRENT, { ...DRAFT, filter: "son" }),
      ).lanes.map((lane) => lane.name),
    ).toEqual(["Anthropic"]);

    const OPUS_56 = {
      model: "claude-opus-5.6",
      name: "Opus 5.6",
      firstSeenAt: "2026-10-26T08:00:00.000Z",
    };
    const GPT_61 = { model: "gpt-6.1", name: "GPT-6.1", firstSeenAt: "2025-12-02T08:00:00.000Z" };
    const withNew = buildModelProfile([
      buildProfileSection(ANTHROPIC_IDENTITY, [SONNET, OPUS], { newModels: [OPUS_56] }),
      buildProfileSection(OPENAI_IDENTITY, [], { newModels: [GPT_61] }),
    ]);

    const drawn = buildModelMenu(buildCatalogs([withNew]), CURRENT, DRAFT);
    expect(readDraft(drawn).profiles[0]?.entryCount).toBe(2);
    expect(
      readDraftProfile(drawn).lanes.map((lane) => [lane.name, lane.newModels, lane.rows.length]),
    ).toEqual([
      [
        "Anthropic",
        [
          {
            providerAccountId: CLAUDE.id,
            model: "claude-opus-5.6",
            name: "Opus 5.6",
            arrivalText: "arrived 26 Oct",
          },
        ],
        2,
      ],
      [
        "OpenAI",
        [
          {
            providerAccountId: CODEX.id,
            model: "gpt-6.1",
            name: "GPT-6.1",
            arrivalText: "arrived 2 Dec 2025",
          },
        ],
        0,
      ],
    ]);

    const onlyNew = buildModelProfile([
      buildProfileSection(ANTHROPIC_IDENTITY, [], { newModels: [OPUS_56] }),
    ]);
    const onlyNewDrawn = readDraftProfile(buildModelMenu(buildCatalogs([onlyNew]), CURRENT, DRAFT));
    expect(onlyNewDrawn.lanes.map((lane) => lane.name)).toEqual(["Anthropic"]);
    expect(onlyNewDrawn.empty).toBeNull();

    expect(
      readDraftProfile(
        buildModelMenu(buildCatalogs([withNew]), CURRENT, { ...DRAFT, filter: "5.6" }),
      ).lanes.map((lane) => [lane.name, lane.newModels.length, lane.rows.length]),
    ).toEqual([["Anthropic", 1, 0]]);
    expect(
      readDraftProfile(
        buildModelMenu(buildCatalogs([withNew]), CURRENT, { ...DRAFT, filter: "gpt-6.1" }),
      ).lanes.map((lane) => lane.name),
    ).toEqual(["OpenAI"]);

    expect(
      buildProfileLanes(buildCatalogs([withNew]), withNew).map((lane) => [
        lane.name,
        lane.newModels,
      ]),
    ).toEqual([["Anthropic", []]]);
  });
});

describe("buildModelMenu for a draft with several profiles", () => {
  const WORK_PROFILE = buildModelProfile(
    [buildProfileSection(ANTHROPIC_IDENTITY, [SONNET, OPUS])],
    { id: "profile-work", name: "Work" },
  );
  const HOME_PROFILE = buildModelProfile(
    [buildProfileSection(OPENAI_IDENTITY, [GPT]), buildProfileSection(ZAI_IDENTITY, [GLM])],
    { id: "profile-home", name: "Home" },
  );
  const SHARED_PROFILE = buildModelProfile([buildProfileSection(ANTHROPIC_IDENTITY, [SONNET])], {
    id: "profile-shared",
    name: "Shared",
  });
  const PROFILES = [WORK_PROFILE, HOME_PROFILE];
  const ON_GPT = { ...CURRENT, providerAccountId: CODEX.id, model: "gpt-6" };
  const ON_NOTHING = { ...CURRENT, model: "claude-haiku-5" };

  const unfoldedIds = (menu: ModelMenu) =>
    readDraft(menu)
      .profiles.filter((profile) => profile.unfolded)
      .map((profile) => profile.profileId);
  const project = (modelProfileId: string | undefined) => ({
    ...buildCatalogs(PROFILES),
    projects: [
      {
        id: "p-1",
        name: "mono",
        mcpServerIds: [],
        createdAt: "2026-09-05T09:00:00.000Z",
        updatedAt: "2026-09-05T09:00:00.000Z",
        ...(modelProfileId === undefined ? {} : { modelProfileId }),
      },
    ],
  });

  it("shows profile heads and resolves which profile unfolds by user pick, current entry, project, last-open, or first", () => {
    const menu = readDraft(buildModelMenu(buildCatalogs(PROFILES), CURRENT, DRAFT));
    expect(menu.hasHeads).toBe(true);
    expect(
      menu.profiles.map((profile) => [profile.name, profile.entryCount, profile.unfolded]),
    ).toEqual([
      ["Work", 2, true],
      ["Home", 2, false],
    ]);
    expect(menu.profiles[0]!.lanes).toHaveLength(1);
    expect(menu.profiles[1]).toMatchObject({ recent: [], lanes: [], empty: null });

    // Opened head wins and does not move the current check mark
    const openedHome = buildModelMenu(buildCatalogs(PROFILES), CURRENT, {
      ...DRAFT,
      openedProfileId: HOME_PROFILE.id,
      lastOpenProfileId: WORK_PROFILE.id,
    });
    expect(unfoldedIds(openedHome)).toEqual([HOME_PROFILE.id]);
    expect(
      readDraft(openedHome).profiles.flatMap((p) =>
        p.lanes.flatMap((l) => l.rows.filter((r) => r.isCurrent)),
      ),
    ).toEqual([]);

    // Current entry -> project tie-break -> lastOpen tie-break -> first
    expect(unfoldedIds(buildModelMenu(buildCatalogs(PROFILES), ON_GPT, DRAFT))).toEqual([
      HOME_PROFILE.id,
    ]);
    expect(
      unfoldedIds(
        buildModelMenu(
          {
            ...project(SHARED_PROFILE.id),
            modelProfiles: [WORK_PROFILE, SHARED_PROFILE, HOME_PROFILE],
          },
          { ...CURRENT, projectId: "p-1" },
          DRAFT,
        ),
      ),
    ).toEqual([SHARED_PROFILE.id]);
    expect(
      unfoldedIds(
        buildModelMenu(buildCatalogs([WORK_PROFILE, SHARED_PROFILE, HOME_PROFILE]), CURRENT, {
          ...DRAFT,
          lastOpenProfileId: SHARED_PROFILE.id,
        }),
      ),
    ).toEqual([SHARED_PROFILE.id]);
    expect(
      unfoldedIds(
        buildModelMenu(buildCatalogs([HOME_PROFILE, SHARED_PROFILE, WORK_PROFILE]), CURRENT, DRAFT),
      ),
    ).toEqual([SHARED_PROFILE.id]);

    // No profile holds current entry -> project -> lastOpen -> first, ignoring deleted ids
    expect(
      unfoldedIds(
        buildModelMenu(
          project(HOME_PROFILE.id),
          { ...ON_NOTHING, projectId: "p-1" },
          { ...DRAFT, lastOpenProfileId: WORK_PROFILE.id },
        ),
      ),
    ).toEqual([HOME_PROFILE.id]);
    expect(
      unfoldedIds(
        buildModelMenu(
          project(undefined),
          { ...ON_NOTHING, projectId: "p-1" },
          { ...DRAFT, lastOpenProfileId: HOME_PROFILE.id },
        ),
      ),
    ).toEqual([HOME_PROFILE.id]);
    expect(unfoldedIds(buildModelMenu(buildCatalogs(PROFILES), ON_NOTHING, DRAFT))).toEqual([
      WORK_PROFILE.id,
    ]);
    const gone = "profile-deleted";
    expect(
      unfoldedIds(
        buildModelMenu(
          project(gone),
          { ...ON_NOTHING, projectId: "p-1" },
          { ...DRAFT, openedProfileId: gone, lastOpenProfileId: gone },
        ),
      ),
    ).toEqual([WORK_PROFILE.id]);
  });

  it("scopes Recent per profile and filters across multiple profiles", () => {
    const recent = [
      { providerAccountId: CLAUDE.id, harnessId: CLAUDE_HARNESS, model: "claude-opus-5" },
      { providerAccountId: CODEX.id, harnessId: CODEX_HARNESS, model: "gpt-6" },
      { providerAccountId: CLAUDE.id, harnessId: CLAUDE_HARNESS, model: "claude-sonnet-5" },
    ];
    expect(
      readDraftProfile(
        buildModelMenu(buildCatalogs(PROFILES), CURRENT, { ...DRAFT, recent }),
      ).recent.map((row) => row.name),
    ).toEqual(["Opus 5", "Sonnet 5"]);
    expect(
      readDraftProfile(
        buildModelMenu(buildCatalogs(PROFILES), CURRENT, {
          ...DRAFT,
          recent,
          openedProfileId: HOME_PROFILE.id,
        }),
      ).recent.map((row) => row.name),
    ).toEqual(["GPT-6"]);

    const lots = [...Array.from({ length: 10 }, () => recent[1]!), recent[0]!, recent[2]!];
    expect(
      readDraftProfile(
        buildModelMenu(buildCatalogs(PROFILES), CURRENT, { ...DRAFT, recent: lots }),
      ).recent.map((row) => row.name),
    ).toEqual(["Opus 5", "Sonnet 5"]);

    // Multi-profile filter
    const profiles = [
      buildModelProfile(
        [
          buildProfileSection(
            ANTHROPIC_IDENTITY,
            Array.from({ length: 5 }, (_, i) =>
              buildProfileEntry(ANTHROPIC_IDENTITY, `claude-${String(i)}`),
            ),
          ),
        ],
        { id: "profile-a", name: "A" },
      ),
      buildModelProfile(
        [buildProfileSection(OPENAI_IDENTITY, [GPT, buildProfileEntry(OPENAI_IDENTITY, "gpt-7")])],
        { id: "profile-b", name: "B" },
      ),
      buildModelProfile(
        [buildProfileSection(ZAI_IDENTITY, [GLM, buildProfileEntry(ZAI_IDENTITY, "glm-6")])],
        { id: "profile-c", name: "C" },
      ),
    ];
    expect(buildModelMenu(buildCatalogs(profiles), CURRENT, DRAFT)).toMatchObject({
      filterable: true,
    });
    expect(buildModelMenu(buildCatalogs(profiles.slice(0, 2)), CURRENT, DRAFT)).toMatchObject({
      filterable: false,
    });

    const singleMatch = readDraft(
      buildModelMenu(buildCatalogs(profiles), CURRENT, { ...DRAFT, filter: "gpt" }),
    );
    expect(
      singleMatch.profiles.map((p) => [
        p.profileId,
        p.unfolded,
        p.lanes.flatMap((l) => l.rows.map((r) => r.model)),
      ]),
    ).toEqual([["profile-b", true, ["gpt-6", "gpt-7"]]]);

    const multiMatch = readDraft(
      buildModelMenu(buildCatalogs(profiles), CURRENT, { ...DRAFT, filter: "6" }),
    );
    expect(multiMatch.profiles.map((p) => [p.profileId, p.unfolded])).toEqual([
      ["profile-b", true],
      ["profile-c", true],
    ]);

    const cleared = buildModelMenu(buildCatalogs(profiles), ON_NOTHING, { ...DRAFT, filter: "  " });
    expect(unfoldedIds(cleared)).toEqual(["profile-a"]);
    expect(readDraft(cleared).profiles).toHaveLength(3);

    expect(
      buildModelMenu(buildCatalogs(profiles), CURRENT, { ...DRAFT, filter: "zzz" }),
    ).toMatchObject({ profiles: [], empty: "No model matches." });
  });
});

describe("buildModelMenu for a running thread", () => {
  const ACTIVE = { ...CURRENT, runnerId: MOSS.id };
  const view: ModelMenuView = { ...DRAFT, kind: "active" };

  it("builds a flat deduplicated list for the session's account and harness, with note, custom fallback, and filter", () => {
    const main = readActive(buildModelMenu(buildCatalogs([MAIN]), ACTIVE, view));
    expect(main.rows.map((row) => [row.name, row.isCurrent])).toEqual([
      ["Sonnet 5", true],
      ["Opus 5", false],
    ]);
    expect(main.note).toBe("Other models start a new thread.");
    expect(main.empty).toBeNull();
    expect(main).not.toHaveProperty("recent");
    expect(main.rows.every((row) => !row.isDefault && row.inHarness === null)).toBe(true);

    expect(buildModelMenu(buildCatalogs([MAIN]), ACTIVE, { ...view, filter: "zzz" })).toMatchObject(
      { rows: [], empty: "No model matches.", note: "Other models start a new thread." },
    );

    const sameAccount = buildModelProfile([
      buildProfileSection(ANTHROPIC_IDENTITY, [SONNET, OPUS]),
    ]);
    expect(readActive(buildModelMenu(buildCatalogs([sameAccount]), ACTIVE, view)).note).toBeNull();

    expect(
      buildModelMenu(
        buildCatalogs([MAIN]),
        { ...ACTIVE, providerAccountId: "account-unknown" },
        view,
      ),
    ).toMatchObject({ rows: [], empty: "No models in your profiles yet." });

    // Deduplicates across profiles (first wins) and excludes other accounts/harnesses/new models
    const first = buildModelProfile([buildProfileSection(ANTHROPIC_IDENTITY, [OPUS])], {
      id: "profile-first",
    });
    const second = buildModelProfile(
      [buildProfileSection(ANTHROPIC_IDENTITY, [{ ...OPUS, name: "Opus (second)" }, SONNET])],
      { id: "profile-second" },
    );
    expect(
      readActive(buildModelMenu(buildCatalogs([first, second]), ACTIVE, view)).rows.map(
        (row) => row.name,
      ),
    ).toEqual(["Opus 5", "Sonnet 5"]);

    const inPi = buildProfileEntry(ANTHROPIC_IDENTITY, "claude-haiku-5", {
      harnessId: "pi/pi",
      resolvedHarnessId: "pi/pi",
    });
    const mixed = buildModelProfile([
      buildProfileSection(ANTHROPIC_IDENTITY, [SONNET, inPi], {
        newModels: [
          { model: "claude-opus-5.6", name: "Opus 5.6", firstSeenAt: "2026-10-26T08:00:00.000Z" },
        ],
      }),
      buildProfileSection(OPENAI_IDENTITY, [GPT]),
    ]);
    expect(
      readActive(buildModelMenu(buildCatalogs([mixed]), ACTIVE, view)).rows.map((row) => row.model),
    ).toEqual(["claude-sonnet-5"]);

    // Current model missing from profiles / no profiles at all
    const unlisted = readActive(
      buildModelMenu(buildCatalogs([MAIN]), { ...ACTIVE, model: "claude-haiku-5" }, view),
    );
    expect(unlisted.rows[0]).toMatchObject({
      model: "claude-haiku-5",
      name: "claude-haiku-5",
      isCurrent: true,
      problem: null,
      harnessId: CLAUDE_HARNESS,
    });
    expect(unlisted.rows.slice(1).map((row) => row.isCurrent)).toEqual([false, false]);

    expect(
      readActive(buildModelMenu(buildCatalogs([]), ACTIVE, view)).rows.map((row) => [
        row.model,
        row.isCurrent,
      ]),
    ).toEqual([["claude-sonnet-5", true]]);

    // Readiness on session's runner and filter past 8 entries
    const claude = buildProviderAccount(ANTHROPIC_IDENTITY, [], [{ runnerId: MOSS.id }]);
    const broken: ResolvedModelProfileEntry = {
      ...OPUS,
      problem: { reason: "model-left-catalog", message: "Anthropic no longer lists this model" },
    };
    const brokenProfile = buildModelProfile([
      buildProfileSection(ANTHROPIC_IDENTITY, [SONNET, broken]),
    ]);
    expect(
      readActive(
        buildModelMenu(
          buildCatalogs([brokenProfile], [claude]),
          { ...ACTIVE, runnerId: MOSS.id },
          view,
        ),
      ).rows.map((row) => row.problem?.message ?? null),
    ).toEqual([null, "Anthropic no longer lists this model"]);
    expect(
      readActive(
        buildModelMenu(
          buildCatalogs([brokenProfile], [claude]),
          { ...ACTIVE, runnerId: COVE.id },
          view,
        ),
      ).rows[0]!.problem?.message,
    ).toBe("Claude Code is not on cove");

    const nineModels = buildModelProfile([
      buildProfileSection(
        ANTHROPIC_IDENTITY,
        Array.from({ length: 9 }, (_, index) =>
          buildProfileEntry(ANTHROPIC_IDENTITY, `model-${String(index)}`),
        ),
      ),
    ]);
    expect(readActive(buildModelMenu(buildCatalogs([nineModels]), ACTIVE, view)).filterable).toBe(
      true,
    );
    expect(
      readActive(
        buildModelMenu(buildCatalogs([nineModels]), ACTIVE, { ...view, filter: "model-3" }),
      ).rows.map((row) => row.model),
    ).toEqual(["model-3"]);
  });
});
