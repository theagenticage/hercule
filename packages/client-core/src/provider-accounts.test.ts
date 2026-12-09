import { describe, expect, it } from "vitest";
import type { Runner } from "@hercule/contract";
import {
  ANTHROPIC_IDENTITY,
  buildProviderAccount,
  buildSnapshot,
  OPENAI_IDENTITY,
  PROVIDERS,
  WITH_CLAUDE,
  ZAI_IDENTITY,
} from "./providers.testing";
import {
  buildProviderAccountName,
  describeProviderAccountIdentity,
  findDefaultHarnessSnapshot,
  findHarnessLoginMethod,
  findProviderAccountKind,
  findProviderAccountNameIfAmbiguous,
  findProviderAccountReadiness,
  findProviderPluginId,
  listProviderAccountCredentialFields,
  listSignedInDefaultHarnessSnapshots,
  resolveThreadHarnessId,
  signsInPerMachine,
} from "./provider-accounts";

const ANTHROPIC = buildProviderAccount(ANTHROPIC_IDENTITY);
const OPENAI = buildProviderAccount(OPENAI_IDENTITY);
const ZAI = buildProviderAccount(ZAI_IDENTITY);

const TOKEN_PROVIDERS = PROVIDERS.map((provider) =>
  provider.id === "anthropic/anthropic"
    ? {
        ...provider,
        kinds: [
          ...provider.kinds,
          {
            id: "subscription-token",
            title: "Claude subscription, every machine",
            description: "Sign in once.",
            setup: [{ kind: "harness-login" as const, method: "create-token" as const }],
            harnesses: ["claude-code/claude-code"],
          },
        ],
      }
    : provider,
);

describe("provider account names, kinds, identity, and login methods", () => {
  it("formats account names, ambiguity names, identities, and resolves plugin and harness ids", () => {
    expect(buildProviderAccountName(PROVIDERS, ANTHROPIC)).toBe("Anthropic");
    expect(buildProviderAccountName(PROVIDERS, ZAI)).toBe("Z.ai");
    expect(buildProviderAccountName(PROVIDERS, { ...OPENAI, label: "work" })).toBe("OpenAI · work");
    expect(buildProviderAccountName([], { ...ANTHROPIC, label: "work" })).toBe(
      "anthropic/anthropic · work",
    );

    const work = { ...ANTHROPIC, id: "account-anthropic-work", label: "work" };
    expect(findProviderAccountNameIfAmbiguous([ANTHROPIC, work], PROVIDERS, work)).toBe(
      "Anthropic · work",
    );
    expect(findProviderAccountNameIfAmbiguous([ANTHROPIC, work], PROVIDERS, ANTHROPIC)).toBe(
      "Anthropic",
    );
    expect(
      findProviderAccountNameIfAmbiguous([ANTHROPIC, OPENAI], PROVIDERS, ANTHROPIC),
    ).toBeNull();

    expect(
      describeProviderAccountIdentity(PROVIDERS, {
        ...ANTHROPIC,
        identity: "rogier@acme.com",
        planLabel: "Max",
      }),
    ).toEqual({ text: "rogier@acme.com", plan: "Max" });
    expect(
      describeProviderAccountIdentity(PROVIDERS, { ...ANTHROPIC, identity: "rogier@acme.com" }),
    ).toEqual({ text: "rogier@acme.com", plan: null });
    expect(describeProviderAccountIdentity(PROVIDERS, ZAI)).toEqual({
      text: "API key",
      plan: null,
    });
    expect(describeProviderAccountIdentity([], ZAI)).toEqual({ text: "api-key", plan: null });

    expect(resolveThreadHarnessId(ANTHROPIC, "pi/pi")).toBe("pi/pi");
    expect(resolveThreadHarnessId(ANTHROPIC, null)).toBe("claude-code/claude-code");
    expect(resolveThreadHarnessId(ANTHROPIC, undefined)).toBe("claude-code/claude-code");

    expect(findProviderPluginId(PROVIDERS, ZAI)).toBe("zai");
    expect(findProviderPluginId([], ZAI)).toBeNull();
  });

  it("looks up provider kinds, per-machine sign-in rules, harness login methods, and credential fields", () => {
    expect(findProviderAccountKind(PROVIDERS, ZAI)?.id).toBe("api-key");
    expect(findProviderAccountKind([], ZAI)).toBeUndefined();
    expect(findProviderAccountKind(PROVIDERS, { ...ZAI, kind: "gone" })).toBeUndefined();

    expect(signsInPerMachine(PROVIDERS, ANTHROPIC)).toBe(true);
    expect(signsInPerMachine(PROVIDERS, OPENAI)).toBe(true);
    expect(signsInPerMachine(TOKEN_PROVIDERS, { ...ANTHROPIC, kind: "subscription-token" })).toBe(
      false,
    );
    expect(signsInPerMachine(PROVIDERS, ZAI)).toBe(false);
    expect(signsInPerMachine([], ANTHROPIC)).toBe(false);
    expect(signsInPerMachine(PROVIDERS, { ...ANTHROPIC, kind: "gone" })).toBe(false);

    expect(findHarnessLoginMethod(PROVIDERS, ANTHROPIC)).toBe("sign-in");
    expect(
      findHarnessLoginMethod(TOKEN_PROVIDERS, {
        providerId: ANTHROPIC.providerId,
        kind: "subscription-token",
      }),
    ).toBe("create-token");
    expect(findHarnessLoginMethod(PROVIDERS, buildProviderAccount(ZAI_IDENTITY))).toBeNull();
    expect(findHarnessLoginMethod([], ANTHROPIC)).toBeNull();

    expect(listProviderAccountCredentialFields(PROVIDERS, ZAI)).toEqual([
      { name: "apiKey", label: "API key" },
    ]);
    expect(listProviderAccountCredentialFields(PROVIDERS, ANTHROPIC)).toEqual([]);
  });
});

describe("provider account snapshots and readiness", () => {
  it("filters default-harness snapshots and resolves per-runner readiness states", () => {
    const onMoss = buildSnapshot({ runnerId: "moss", harnessId: ANTHROPIC.defaultHarnessId });
    const onAtlas = buildSnapshot({
      runnerId: "atlas",
      harnessId: ANTHROPIC.defaultHarnessId,
      auth: { status: "unauthenticated" },
    });
    const otherHarness = buildSnapshot({ runnerId: "moss", harnessId: "pi/pi" });
    const withSnapshots = { ...ANTHROPIC, snapshots: [onMoss, onAtlas, otherHarness] };

    expect(findDefaultHarnessSnapshot(withSnapshots, "atlas")).toBe(onAtlas);
    expect(findDefaultHarnessSnapshot(withSnapshots, "nowhere")).toBeUndefined();
    expect(
      findDefaultHarnessSnapshot({ ...withSnapshots, snapshots: [otherHarness] }, "moss"),
    ).toBeUndefined();
    expect(listSignedInDefaultHarnessSnapshots(withSnapshots)).toEqual([onMoss]);
    expect(
      listSignedInDefaultHarnessSnapshots({ ...withSnapshots, snapshots: [otherHarness] }),
    ).toEqual([]);

    const account = buildProviderAccount(
      ANTHROPIC_IDENTITY,
      [],
      [
        { runnerId: "moss" },
        { runnerId: "atlas", state: "not-signed-in" },
        { runnerId: "moss", harnessId: "pi/pi", state: "harness-too-old" },
      ],
    );
    const adapters = ["claude-code/claude-code", "codex/codex", "pi/pi"];
    const runner = (id: string, withFacts = true): Runner => ({
      ...WITH_CLAUDE,
      id,
      facts: withFacts ? { ...WITH_CLAUDE.facts!, adapters } : null,
    });

    expect(findProviderAccountReadiness(account, "claude-code/claude-code", runner("moss"))).toBe(
      "ready",
    );
    expect(findProviderAccountReadiness(account, "claude-code/claude-code", runner("atlas"))).toBe(
      "not-signed-in",
    );
    expect(findProviderAccountReadiness(account, "pi/pi", runner("moss"))).toBe("harness-too-old");
    expect(findProviderAccountReadiness(account, "claude-code/claude-code", runner("cove"))).toBe(
      "harness-missing",
    );
    expect(findProviderAccountReadiness(account, "codex/codex", runner("moss"))).toBe(
      "harness-missing",
    );

    const oldRunner = { ...runner("cove"), facts: { ...runner("cove").facts!, adapters: [] } };
    expect(findProviderAccountReadiness(account, "claude-code/claude-code", oldRunner)).toBe(
      "no-adapter",
    );
    expect(
      findProviderAccountReadiness(account, "claude-code/claude-code", runner("cove", false)),
    ).toBe("harness-missing");
  });
});
