import { describe, expect, it } from "vitest";
import type { TextGenerationStatus } from "@hercule/contract";
import {
  ANTHROPIC_IDENTITY,
  buildModelProfile,
  buildProfileEntry,
  buildProfileSection,
  buildProviderAccount,
  buildSnapshot,
  HARNESSES,
  OPENAI_IDENTITY,
  PROVIDERS,
  ZAI_IDENTITY,
} from "./providers.testing";
import {
  buildTextGenerationField,
  describeTextGenerationModel,
  describeTextGenerationProblem,
  describeTextGenerationRecap,
} from "./text-generation";

const model = (slug: string, name: string, extra: { isLegacy?: boolean } = {}) => ({
  slug,
  name,
  imageInput: { maxBytes: null },
  options: [],
  ...extra,
});

const CODEX = buildProviderAccount(OPENAI_IDENTITY, [
  buildSnapshot({ models: [model("gpt-6-luna", "GPT-6 Luna"), model("gpt-6", "GPT-6")] }),
]);
const CLAUDE = buildProviderAccount(ANTHROPIC_IDENTITY, [
  buildSnapshot({ models: [model("claude-haiku-5", "Haiku 5")] }),
]);
const SIGNED_OUT = buildProviderAccount(ZAI_IDENTITY, [
  buildSnapshot({
    auth: { status: "unauthenticated" },
    models: [model("glm-5.3-flash", "GLM 5.3 Flash")],
  }),
]);

const MAIN = buildModelProfile([
  buildProfileSection(OPENAI_IDENTITY, [
    buildProfileEntry(OPENAI_IDENTITY, "gpt-6-luna", { name: "GPT-6 Luna" }),
    buildProfileEntry(OPENAI_IDENTITY, "gpt-6", { name: "GPT-6" }),
  ]),
  buildProfileSection(ANTHROPIC_IDENTITY, [
    buildProfileEntry(ANTHROPIC_IDENTITY, "claude-haiku-5", { name: "Haiku 5" }),
  ]),
  buildProfileSection(ZAI_IDENTITY, [
    buildProfileEntry(ZAI_IDENTITY, "glm-5.3-flash", {
      name: "GLM 5.3 Flash",
      problem: { reason: "not-signed-in", message: "Z.ai is not signed in on moss" },
    }),
  ]),
]);

const NOTHING: TextGenerationStatus = { model: null, unavailableReason: null, lastFailure: null };
const NOW = new Date("2026-09-05T10:00:00.000Z");

describe("text-generation settings and descriptions", () => {
  it("builds choices for Automatic, profile models, multi-harness entries, deduplication, and Off", () => {
    const all = buildTextGenerationField(
      undefined,
      PROVIDERS,
      [CODEX, CLAUDE, SIGNED_OUT],
      HARNESSES,
      [MAIN],
      NOTHING,
    );
    expect(all.choices.map((choice) => choice.label)).toEqual([
      "Automatic - no model available",
      "OpenAI · GPT-6 Luna",
      "OpenAI · GPT-6",
      "Anthropic · Haiku 5",
      "Z.ai · GLM 5.3 Flash (not signed in)",
      "Off",
    ]);

    const codexOnly = buildTextGenerationField(
      undefined,
      PROVIDERS,
      [CODEX],
      HARNESSES,
      [MAIN],
      NOTHING,
    );
    expect(codexOnly.choices.map((choice) => choice.setting)).toEqual([
      "automatic",
      { providerAccountId: CODEX.id, model: "gpt-6-luna" },
      { providerAccountId: CODEX.id, model: "gpt-6" },
      "off",
    ]);

    const second = buildModelProfile(MAIN.accounts, { id: "profile-second", name: "Second" });
    expect(
      buildTextGenerationField(undefined, PROVIDERS, [CODEX], HARNESSES, [MAIN, second], NOTHING)
        .choices,
    ).toHaveLength(4);

    const statusCodex: TextGenerationStatus = {
      model: { providerAccountId: CODEX.id, harnessId: "codex/codex", model: "gpt-6-luna" },
      unavailableReason: null,
      lastFailure: null,
    };
    for (const stored of [undefined, "automatic" as const]) {
      const auto = buildTextGenerationField(
        stored,
        PROVIDERS,
        [CODEX, CLAUDE],
        HARNESSES,
        [MAIN],
        statusCodex,
      );
      expect(auto.selectedKey).toBe("automatic");
      expect(auto.choices[0]?.label).toBe("Automatic - currently OpenAI · GPT-6 Luna");
    }

    const storedClaude = { providerAccountId: CLAUDE.id, model: "claude-haiku-5" };
    const explicit = buildTextGenerationField(
      storedClaude,
      PROVIDERS,
      [CODEX, CLAUDE],
      HARNESSES,
      [MAIN],
      {
        model: {
          providerAccountId: CLAUDE.id,
          harnessId: "claude-code/claude-code",
          model: "claude-haiku-5",
        },
        unavailableReason: null,
        lastFailure: null,
      },
    );
    expect(explicit.choices[0]?.label).toBe("Automatic");
    expect(explicit.choices.find((choice) => choice.key === explicit.selectedKey)?.setting).toEqual(
      storedClaude,
    );

    const off = buildTextGenerationField("off", PROVIDERS, [CODEX], HARNESSES, [MAIN], NOTHING);
    expect(off.selectedKey).toBe("off");
    expect(off.choices[0]?.label).toBe("Automatic");

    const multiHarness = buildTextGenerationField(
      undefined,
      PROVIDERS,
      [CODEX],
      HARNESSES,
      [
        buildModelProfile([
          buildProfileSection(OPENAI_IDENTITY, [
            buildProfileEntry(OPENAI_IDENTITY, "gpt-6", { name: "GPT-6" }),
            buildProfileEntry(OPENAI_IDENTITY, "gpt-6", {
              name: "GPT-6",
              harnessId: "pi/pi",
              resolvedHarnessId: "pi/pi",
            }),
          ]),
        ]),
      ],
      NOTHING,
    );
    expect(multiHarness.choices.map((choice) => choice.label)).toEqual([
      "Automatic - no model available",
      "OpenAI · GPT-6",
      "OpenAI · GPT-6 · in pi",
      "Off",
    ]);
    expect(multiHarness.choices[1]?.setting).toEqual({
      providerAccountId: CODEX.id,
      model: "gpt-6",
    });
    expect(multiHarness.choices[2]?.setting).toEqual({
      providerAccountId: CODEX.id,
      model: "gpt-6",
      harnessId: "pi/pi",
    });

    expect(
      buildTextGenerationField(undefined, PROVIDERS, [CODEX], HARNESSES, [], NOTHING).choices.map(
        (c) => c.label,
      ),
    ).toEqual(["Automatic - no model available", "Off"]);
  });

  it("handles non-text-generation entries, default-harness matching, and not-offered stored settings", () => {
    const profileWithBlocked = buildModelProfile([
      buildProfileSection(OPENAI_IDENTITY, [
        buildProfileEntry(OPENAI_IDENTITY, "gpt-6-luna", { name: "GPT-6 Luna" }),
        buildProfileEntry(OPENAI_IDENTITY, "gpt-6", {
          name: "GPT-6",
          harnessId: "pi/pi",
          resolvedHarnessId: "pi/pi",
          canGenerateText: false,
        }),
      ]),
    ]);
    const args = [PROVIDERS, [CODEX], HARNESSES, [profileWithBlocked], NOTHING] as const;

    expect(buildTextGenerationField(undefined, ...args).choices.map((c) => c.label)).toEqual([
      "Automatic - no model available",
      "OpenAI · GPT-6 Luna",
      "Off",
    ]);

    const blockedSetting = { providerAccountId: CODEX.id, harnessId: "pi/pi", model: "gpt-6" };
    const withBlocked = buildTextGenerationField(blockedSetting, ...args);
    const notOffered = withBlocked.choices.filter((c) => c.setting === blockedSetting);
    expect(notOffered).toHaveLength(1);
    expect(notOffered[0]!.label).toBe("OpenAI · gpt-6 (not offered)");
    expect(withBlocked.selectedKey).toBe(notOffered[0]!.key);
    expect(withBlocked.choices.map((c) => c.label)).toEqual([
      "Automatic",
      "OpenAI · GPT-6 Luna",
      "OpenAI · gpt-6 (not offered)",
      "Off",
    ]);

    const storedSignedOut = { providerAccountId: SIGNED_OUT.id, model: "glm-5.3-flash" };
    const signedOutField = buildTextGenerationField(
      storedSignedOut,
      PROVIDERS,
      [SIGNED_OUT],
      HARNESSES,
      [MAIN],
      NOTHING,
    );
    expect(signedOutField.choices.find((c) => c.key === signedOutField.selectedKey)).toMatchObject({
      label: "Z.ai · GLM 5.3 Flash (not signed in)",
      setting: storedSignedOut,
    });

    const removedFromProfile = buildTextGenerationField(
      storedSignedOut,
      PROVIDERS,
      [SIGNED_OUT],
      HARNESSES,
      [buildModelProfile([])],
      NOTHING,
    );
    expect(
      removedFromProfile.choices.find((c) => c.key === removedFromProfile.selectedKey),
    ).toMatchObject({
      label: "Z.ai · GLM 5.3 Flash (not offered)",
      setting: storedSignedOut,
    });

    const explicitDefaultHarness = buildTextGenerationField(
      { providerAccountId: CODEX.id, harnessId: "codex/codex", model: "gpt-6-luna" },
      PROVIDERS,
      [CODEX],
      HARNESSES,
      [MAIN],
      NOTHING,
    );
    expect(
      explicitDefaultHarness.choices.find((c) => c.key === explicitDefaultHarness.selectedKey)
        ?.label,
    ).toBe("OpenAI · GPT-6 Luna");

    const unknownHarness = buildTextGenerationField(
      { providerAccountId: CODEX.id, harnessId: "pi/pi", model: "gpt-6-luna" },
      PROVIDERS,
      [CODEX],
      HARNESSES,
      [MAIN],
      NOTHING,
    );
    expect(unknownHarness.choices.find((c) => c.key === unknownHarness.selectedKey)?.label).toBe(
      "OpenAI · gpt-6-luna (not offered)",
    );

    const deletedAccount = buildTextGenerationField(
      { providerAccountId: "gone", model: "gpt-6" },
      PROVIDERS,
      [CODEX],
      HARNESSES,
      [MAIN],
      NOTHING,
    );
    expect(deletedAccount.choices.find((c) => c.key === deletedAccount.selectedKey)?.label).toBe(
      "gpt-6 (not offered)",
    );
  });

  it("describes problems, recaps, and fallback model labels", () => {
    const failed = (
      reason: "unavailable" | "failed" | "timeout" | "invalid-output",
    ): TextGenerationStatus => ({
      model: null,
      unavailableReason: null,
      lastFailure: { reason, message: "The call went wrong.", at: "2026-09-05T09:55:00.000Z" },
    });

    expect(describeTextGenerationProblem(undefined, failed("timeout"), NOW)).toBe(
      "Last failure 5 minutes ago - timed out: The call went wrong.",
    );
    expect(describeTextGenerationProblem("automatic", failed("unavailable"), NOW)).toBe(
      "Last failure 5 minutes ago - unavailable: The call went wrong.",
    );
    expect(describeTextGenerationProblem("automatic", failed("failed"), NOW)).toBe(
      "Last failure 5 minutes ago - failed: The call went wrong.",
    );
    expect(
      describeTextGenerationProblem(
        { providerAccountId: CODEX.id, model: "gpt-6" },
        failed("invalid-output"),
        NOW,
      ),
    ).toBe("Last failure 5 minutes ago - invalid output: The call went wrong.");

    expect(describeTextGenerationProblem(undefined, NOTHING, NOW)).toBeNull();
    expect(
      describeTextGenerationProblem(
        undefined,
        { ...NOTHING, unavailableReason: "Codex makes no text generations" },
        NOW,
      ),
    ).toBe("Unavailable: Codex makes no text generations");
    expect(
      describeTextGenerationProblem(
        "automatic",
        { ...failed("timeout"), unavailableReason: "no runner is signed in" },
        NOW,
      ),
    ).toBe("Unavailable: no runner is signed in");
    expect(
      describeTextGenerationProblem(
        "off",
        { ...failed("timeout"), unavailableReason: "text generation is off in Settings" },
        NOW,
      ),
    ).toBeNull();

    expect(
      describeTextGenerationRecap(PROVIDERS, [CODEX], {
        model: { providerAccountId: CODEX.id, harnessId: "codex/codex", model: "gpt-6-luna" },
        unavailableReason: null,
        lastFailure: null,
      }),
    ).toBe("OpenAI · GPT-6 Luna");
    expect(describeTextGenerationRecap(PROVIDERS, [CODEX], NOTHING)).toBe("no model available");

    expect(
      describeTextGenerationModel(PROVIDERS, [], {
        providerAccountId: CODEX.id,
        model: "gpt-6-luna",
      }),
    ).toBe("gpt-6-luna");
  });
});
