/**
 * Tests what the Models section draws from a Model Profile: the sections in
 * the profile's order, the default entry, "in pi" for an entry that runs in
 * another harness than its section, and which problems show under a row.
 */
import { describe, expect, it } from "vitest";
import {
  ANTHROPIC_API_KEY_IDENTITY,
  ANTHROPIC_IDENTITY,
  HARNESSES,
  HARNESSES_WITH_ANTHROPIC_API_KEY,
  OPENAI_IDENTITY,
  PROVIDERS,
  PROVIDERS_WITH_ANTHROPIC_API_KEY,
  WITH_CLAUDE,
  WITH_CLAUDE_AND_PI,
  ZAI_IDENTITY,
  buildModelProfile,
  buildProfileEntry,
  buildProfileSection,
  buildProviderAccount,
  buildSnapshot,
} from "../providers.testing";
import { buildModelProfileSections } from "./profile-sections";

const ACCOUNTS = [
  buildProviderAccount(ANTHROPIC_IDENTITY),
  buildProviderAccount({ ...OPENAI_IDENTITY, label: "work" }),
  buildProviderAccount(ZAI_IDENTITY),
];
const CATALOGS = {
  accounts: ACCOUNTS,
  providers: PROVIDERS,
  harnesses: HARNESSES,
  runners: [WITH_CLAUDE],
};
const DATES = { now: new Date("2026-10-31T12:00:00Z"), timezone: "UTC" };

const CLAUDE = "claude-code/claude-code";
const PI = "pi/pi";
const KEY = ANTHROPIC_API_KEY_IDENTITY;
const KEY_IN_PI = { ...KEY, harnessId: PI };
const OTHER_MACHINE = { ...WITH_CLAUDE, id: "runner-beelink", name: "beelink" };
const inPi = { harnessId: PI, resolvedHarnessId: PI };

const piModels = (...slugs: string[]) =>
  buildSnapshot({
    harnessId: PI,
    models: slugs.map((slug) => ({
      slug,
      name: slug,
      imageInput: { maxBytes: null },
      options: [],
    })),
  });

const readSection = (
  entries: Parameters<typeof buildProfileSection>[1],
  fields: Parameters<typeof buildProfileSection>[2] = {},
  catalogs: Partial<Parameters<typeof buildModelProfileSections>[1]> = {},
  identity = KEY,
) =>
  buildModelProfileSections(
    buildModelProfile([buildProfileSection(identity, entries, fields)]),
    {
      accounts: [buildProviderAccount(identity, [piModels("opus")])],
      providers: PROVIDERS_WITH_ANTHROPIC_API_KEY,
      harnesses: HARNESSES_WITH_ANTHROPIC_API_KEY,
      runners: [WITH_CLAUDE_AND_PI],
      ...catalogs,
    },
    DATES,
  )[0]!;

describe("buildModelProfileSections", () => {
  it("orders sections, carries new models, marks defaults and other harnesses, tracks followers, filters problems, and drops missing accounts", () => {
    const ordered = buildModelProfileSections(
      buildModelProfile([
        buildProfileSection(OPENAI_IDENTITY, [buildProfileEntry(OPENAI_IDENTITY, "gpt-6")]),
        buildProfileSection(ANTHROPIC_IDENTITY, "pending"),
      ]),
      CATALOGS,
      DATES,
    );
    expect(
      ordered.map(({ name, pluginId, selectionPending }) => [name, pluginId, selectionPending]),
    ).toEqual([
      ["OpenAI · work", "openai", false],
      ["Anthropic", "anthropic", true],
    ]);
    expect(ordered[0]!.rows.map(({ name }) => name)).toEqual(["gpt-6"]);

    const [anthropic, openai] = buildModelProfileSections(
      buildModelProfile([
        buildProfileSection(ANTHROPIC_IDENTITY, [buildProfileEntry(ANTHROPIC_IDENTITY, "sonnet")], {
          newModels: [
            { model: "opus-5.6", name: "Opus 5.6", firstSeenAt: "2026-10-26T08:00:00.000Z" },
            { model: "haiku-5", name: "Haiku 5", firstSeenAt: "2025-03-02T08:00:00.000Z" },
          ],
        }),
        buildProfileSection(OPENAI_IDENTITY, "pending"),
      ]),
      CATALOGS,
      DATES,
    );
    expect(anthropic!.newModels).toEqual([
      {
        providerAccountId: ANTHROPIC_IDENTITY.id,
        model: "opus-5.6",
        name: "Opus 5.6",
        arrivalText: "arrived 26 Oct",
      },
      {
        providerAccountId: ANTHROPIC_IDENTITY.id,
        model: "haiku-5",
        name: "Haiku 5",
        arrivalText: "arrived 2 Mar 2025",
      },
    ]);
    expect(openai!.newModels).toEqual([]);

    const sonnet = buildProfileEntry(ANTHROPIC_IDENTITY, "sonnet");
    const sonnetInPi = buildProfileEntry(ANTHROPIC_IDENTITY, "sonnet", inPi);
    const [defaultSec] = buildModelProfileSections(
      buildModelProfile([buildProfileSection(ANTHROPIC_IDENTITY, [sonnet, sonnetInPi])], {
        defaultEntry: {
          providerAccountId: ANTHROPIC_IDENTITY.id,
          model: "sonnet",
          harnessId: PI,
        },
      }),
      CATALOGS,
      DATES,
    );
    expect(defaultSec!.rows.map(({ isDefault }) => isDefault)).toEqual([false, true]);
    expect(defaultSec!.rows.map(({ otherHarnessName }) => otherHarnessName)).toEqual([null, "pi"]);

    const [customHarnessSec] = buildModelProfileSections(
      buildModelProfile([
        buildProfileSection(
          ANTHROPIC_IDENTITY,
          [
            buildProfileEntry(ANTHROPIC_IDENTITY, "sonnet", { resolvedHarnessId: PI }),
            buildProfileEntry(ANTHROPIC_IDENTITY, "opus", { resolvedHarnessId: CLAUDE }),
          ],
          { harnessId: PI },
        ),
      ]),
      CATALOGS,
      DATES,
    );
    expect(customHarnessSec!.rows.map(({ otherHarnessName }) => otherHarnessName)).toEqual([
      null,
      "Claude Code",
    ]);

    const [followerSec] = buildModelProfileSections(
      buildModelProfile([
        buildProfileSection(ANTHROPIC_IDENTITY, [
          buildProfileEntry(ANTHROPIC_IDENTITY, "sonnet"),
          buildProfileEntry(ANTHROPIC_IDENTITY, "opus", inPi),
        ]),
      ]),
      CATALOGS,
      DATES,
    );
    expect(followerSec!.sectionHarnessModels).toEqual(["sonnet"]);

    const [explicitFollowerSec] = buildModelProfileSections(
      buildModelProfile([
        buildProfileSection(ANTHROPIC_IDENTITY, [
          buildProfileEntry(ANTHROPIC_IDENTITY, "sonnet", {
            harnessId: ANTHROPIC_IDENTITY.harnessId,
          }),
        ]),
      ]),
      CATALOGS,
      DATES,
    );
    expect(explicitFollowerSec!.sectionHarnessModels).toEqual(["sonnet"]);

    const [problemSec] = buildModelProfileSections(
      buildModelProfile([
        buildProfileSection(ANTHROPIC_IDENTITY, [
          buildProfileEntry(ANTHROPIC_IDENTITY, "gone", {
            problem: { reason: "model-left-catalog", message: "Anthropic no longer lists gone." },
          }),
          buildProfileEntry(ANTHROPIC_IDENTITY, "sonnet", {
            problem: { reason: "not-signed-in", message: "Sign in to Claude Code." },
          }),
          buildProfileEntry(ANTHROPIC_IDENTITY, "opus"),
        ]),
      ]),
      CATALOGS,
      DATES,
    );
    expect(problemSec!.rows.map(({ problem }) => problem)).toEqual([
      "Anthropic no longer lists gone.",
      null,
      null,
    ]);

    const filtered = buildModelProfileSections(
      buildModelProfile([
        buildProfileSection(ANTHROPIC_IDENTITY, []),
        buildProfileSection(ZAI_IDENTITY, []),
      ]),
      { ...CATALOGS, accounts: [ACCOUNTS[0]!] },
      DATES,
    );
    expect(filtered.map(({ providerAccountId }) => providerAccountId)).toEqual([
      ANTHROPIC_IDENTITY.id,
    ]);
  });

  it("builds section harness pill choices, isFixed, machine notes, and unavailability reasons", () => {
    expect(readSection([]).harness.choices.find(({ isCurrent }) => isCurrent)).toMatchObject({
      harnessId: null,
      resolvedHarnessId: CLAUDE,
      name: "Same as the account · Claude Code",
    });

    expect(
      readSection([], inPi).harness.choices.map(({ harnessId, name, isCurrent }) => [
        harnessId,
        name,
        isCurrent,
      ]),
    ).toEqual([
      [null, "Same as the account · Claude Code", false],
      [CLAUDE, "Claude Code", false],
      ["codex/codex", "Codex", false],
      [PI, "pi", true],
    ]);

    const fixedCases = [
      {
        when: "single-harness kind",
        read: () =>
          buildModelProfileSections(
            buildModelProfile([buildProfileSection(ANTHROPIC_IDENTITY, [])]),
            CATALOGS,
            DATES,
          )[0]!,
        isFixed: true,
      },
      { when: "two pickable harnesses", read: () => readSection([]), isFixed: false },
      {
        when: "stuck in struck harness with another pickable",
        read: () => readSection([], inPi, { runners: [WITH_CLAUDE] }),
        isFixed: false,
      },
      {
        when: "only current harness is pickable",
        read: () => readSection([], {}, { runners: [WITH_CLAUDE] }),
        isFixed: true,
      },
    ];
    for (const c of fixedCases) {
      expect(c.read().harness.isFixed, c.when).toBe(c.isFixed);
    }

    const subHarness = buildModelProfileSections(
      buildModelProfile([buildProfileSection(ANTHROPIC_IDENTITY, [])]),
      CATALOGS,
      DATES,
    )[0]!.harness;
    expect(subHarness.choices.find(({ harnessId }) => harnessId === PI)).toMatchObject({
      unavailableReason: "Anthropic allows a Claude subscription only in Claude Code",
    });

    const noPiRunners = { runners: [WITH_CLAUDE] };
    expect(
      readSection([], {}, noPiRunners).harness.choices.find(({ harnessId }) => harnessId === PI),
    ).toMatchObject({ unavailableReason: "pi is on no machine" });
    expect(
      readSection([], inPi, noPiRunners).harness.choices.find(({ isCurrent }) => isCurrent),
    ).toMatchObject({ harnessId: PI, unavailableReason: "pi is on no machine" });

    expect(
      readSection([], {}, { runners: [WITH_CLAUDE_AND_PI, OTHER_MACHINE] }).harness.choices.map(
        ({ harnessId, note }) => [harnessId, note],
      ),
    ).toEqual([
      [null, null],
      [CLAUDE, null],
      ["codex/codex", null],
      [PI, "Not on beelink"],
    ]);

    expect(
      readSection([
        buildProfileEntry(KEY, "sonnet", { name: "Sonnet 5" }),
        buildProfileEntry(KEY, "haiku", { name: "Haiku 5" }),
        buildProfileEntry(KEY, "opus", { name: "Opus 5" }),
      ]).harness.choices.find(({ harnessId }) => harnessId === PI),
    ).toMatchObject({ unavailableReason: "pi doesn't know Sonnet 5 and Haiku 5" });

    expect(
      readSection(
        [buildProfileEntry(KEY_IN_PI, "sonnet", { name: "Sonnet 5" })],
        {},
        {},
        KEY_IN_PI,
      ).harness.choices.find(({ harnessId }) => harnessId === PI),
    ).toMatchObject({ unavailableReason: null, isCurrent: false });

    expect(
      readSection(
        [
          buildProfileEntry(KEY, "sonnet", { name: "Sonnet 5" }),
          buildProfileEntry(KEY, "sonnet", { name: "Sonnet 5", ...inPi }),
        ],
        {},
        { accounts: [buildProviderAccount(KEY, [piModels("sonnet")])] },
      ).harness.choices.find(({ harnessId }) => harnessId === PI),
    ).toMatchObject({ unavailableReason: "Sonnet 5 would be in the menu twice in pi" });

    expect(
      readSection(
        [buildProfileEntry(KEY_IN_PI, "sonnet", { name: "Sonnet 5", resolvedHarnessId: CLAUDE })],
        { harnessId: CLAUDE, resolvedHarnessId: CLAUDE },
        {},
        KEY_IN_PI,
      ).harness.choices[0],
    ).toMatchObject({
      harnessId: null,
      resolvedHarnessId: PI,
      isCurrent: false,
      unavailableReason: "pi doesn't know Sonnet 5",
    });

    expect(
      readSection(
        [buildProfileEntry(KEY_IN_PI, "opus", { harnessId: CLAUDE, resolvedHarnessId: CLAUDE })],
        { harnessId: CLAUDE, resolvedHarnessId: CLAUDE },
        { accounts: [buildProviderAccount(KEY_IN_PI, [piModels("sonnet")])] },
        KEY_IN_PI,
      ).harness.choices[0],
    ).toMatchObject({ harnessId: null, unavailableReason: null });

    expect(
      readSection([], inPi, {}, { ...KEY, harnessId: "gone/gone" }).harness.choices[0],
    ).toMatchObject({
      harnessId: null,
      name: "Same as the account · gone/gone",
      unavailableReason: "gone/gone is not installed in this Hercule",
    });

    expect(
      readSection([buildProfileEntry(KEY, "sonnet", inPi)], inPi).harness.choices.find(
        ({ harnessId }) => harnessId === PI,
      ),
    ).toMatchObject({ unavailableReason: null, isCurrent: true });

    expect(
      readSection([], {
        harnessId: "gone/gone",
        resolvedHarnessId: "gone/gone",
      }).harness.choices.at(-1),
    ).toMatchObject({
      harnessId: "gone/gone",
      name: "gone/gone",
      isCurrent: true,
      unavailableReason: "gone/gone is not installed in this Hercule",
    });
  });

  it("builds row runsIn and alsoOfferIn harness choices and strikes unavailable or duplicate harnesses", () => {
    const [opusRow] = readSection([buildProfileEntry(KEY, "opus")]).rows;
    expect(
      opusRow!.runsIn.map(({ harnessId, name, isCurrent }) => [harnessId, name, isCurrent]),
    ).toEqual([
      [null, "Claude Code", true],
      [PI, "pi", false],
    ]);

    const [namedSectionRow] = readSection(
      [buildProfileEntry(KEY, "opus", { harnessId: CLAUDE, resolvedHarnessId: CLAUDE })],
      inPi,
    ).rows;
    expect(
      namedSectionRow!.runsIn.map(({ harnessId, isCurrent }) => [harnessId, isCurrent]),
    ).toEqual([
      [null, false],
      [CLAUDE, true],
    ]);

    const [unknownInPi] = readSection([buildProfileEntry(KEY, "sonnet")]).rows;
    expect(unknownInPi!.runsIn[1]).toMatchObject({
      unavailableReason: "pi doesn't know this model",
    });
    expect(unknownInPi!.alsoOfferIn).toEqual([]);

    const [claudeRow, piRow] = readSection([
      buildProfileEntry(KEY, "opus"),
      buildProfileEntry(KEY, "opus", inPi),
    ]).rows;
    expect(claudeRow!.runsIn[1]).toMatchObject({ unavailableReason: "Already in the menu in pi" });
    expect(piRow!.runsIn[0]).toMatchObject({
      unavailableReason: "Already in the menu in Claude Code",
    });

    const [goneRow] = readSection([
      buildProfileEntry(KEY, "opus", { harnessId: "gone/gone", resolvedHarnessId: "gone/gone" }),
    ]).rows;
    expect(goneRow!.runsIn.map(({ name, isCurrent }) => [name, isCurrent])).toEqual([
      ["Claude Code", false],
      ["pi", false],
      ["gone/gone", true],
    ]);

    const [singleHarnessSec] = buildModelProfileSections(
      buildModelProfile([
        buildProfileSection(ANTHROPIC_IDENTITY, [buildProfileEntry(ANTHROPIC_IDENTITY, "opus")]),
      ]),
      CATALOGS,
      DATES,
    );
    expect(singleHarnessSec!.rows[0]).toMatchObject({ runsIn: [], alsoOfferIn: [] });

    const [followingRow, namedRow] = readSection(
      [
        buildProfileEntry(KEY, "opus", { resolvedHarnessId: PI }),
        buildProfileEntry(KEY, "opus", { harnessId: CLAUDE, resolvedHarnessId: CLAUDE }),
      ],
      inPi,
    ).rows;
    expect(followingRow!.alsoOfferIn).toEqual([]);
    expect(namedRow!.alsoOfferIn).toEqual([]);

    const [soleRow] = readSection(
      [buildProfileEntry(KEY, "opus", { resolvedHarnessId: PI })],
      inPi,
    ).rows;
    expect(soleRow!.alsoOfferIn).toMatchObject([
      { harnessId: CLAUDE, resolvedHarnessId: CLAUDE, name: "Claude Code" },
    ]);

    const [offeredRow] = readSection(
      [buildProfileEntry(KEY, "opus", { harnessId: CLAUDE, resolvedHarnessId: CLAUDE })],
      inPi,
    ).rows;
    expect(offeredRow!.alsoOfferIn).toMatchObject([
      { harnessId: null, resolvedHarnessId: PI, name: "pi" },
    ]);
  });
});
