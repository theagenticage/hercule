import { describe, expect, it } from "vitest";
import type { ProviderAccount, ProviderAccountReadinessState, Runner } from "@hercule/contract";
import { buildProviderRows } from "./provider-rows";
import {
  ANTHROPIC_IDENTITY,
  buildProviderAccount,
  buildSnapshot,
  HARNESSES,
  OPENAI_IDENTITY,
  PROVIDERS,
  WITH_CLAUDE,
  ZAI_IDENTITY,
} from "./providers.testing";

const buildProviderRow = (runner: Runner, one: ProviderAccount) =>
  buildProviderRows(runner, [one], PROVIDERS, HARNESSES)[0]!;

describe("buildProviderRows", () => {
  it("builds rows for signed-in, labelled, anonymous, backend-reported, version-flagged, missing-harness, and offline accounts", () => {
    expect(
      buildProviderRow(WITH_CLAUDE, buildProviderAccount(ANTHROPIC_IDENTITY, [buildSnapshot()])),
    ).toMatchObject({
      id: ANTHROPIC_IDENTITY.id,
      harnessId: "claude-code/claude-code",
      name: "Anthropic",
      harnessName: "Claude Code",
      version: "2.1.263",
      verdict: null,
      signedInAs: "rogier@example.com · Claude Max",
      models: "1 model",
      install: "none",
      signIn: true,
      signInLabel: "Sign in again",
      probe: true,
    });

    expect(
      buildProviderRow(
        WITH_CLAUDE,
        buildProviderAccount(
          ANTHROPIC_IDENTITY,
          [buildSnapshot()],
          [{ runnerId: WITH_CLAUDE.id, state: "not-signed-in" }],
        ),
      ),
    ).toMatchObject({ signedIn: false, signInLabel: "Sign in" });

    expect(
      buildProviderRow(
        WITH_CLAUDE,
        buildProviderAccount({ ...ANTHROPIC_IDENTITY, label: "work" }, []),
      ).name,
    ).toBe("Anthropic · work");

    expect(
      buildProviderRow(
        WITH_CLAUDE,
        buildProviderAccount(ANTHROPIC_IDENTITY, [buildSnapshot({ auth: { status: "ok" } })]),
      ).signedInAs,
    ).toBe("signed in");

    expect(
      buildProviderRow(
        WITH_CLAUDE,
        buildProviderAccount(ANTHROPIC_IDENTITY, [
          buildSnapshot({ auth: { status: "ok", backend: "ANTHROPIC_API_KEY" } }),
        ]),
      ).signedInAs,
    ).toBe("ANTHROPIC_API_KEY");

    expect(
      buildProviderRow(
        WITH_CLAUDE,
        buildProviderAccount(ANTHROPIC_IDENTITY, [
          buildSnapshot({ harnessVersion: "2.0.9", versionVerdict: "below-floor" }),
        ]),
      ).verdict,
    ).toMatch(/below/);

    const missingAdapter = buildProviderRow(WITH_CLAUDE, buildProviderAccount(OPENAI_IDENTITY, []));
    expect(missingAdapter).toMatchObject({
      install: "blocked",
      signIn: false,
      version: "not reported",
      signedInAs: "this machine's Hercule cannot run the harness",
    });

    expect(
      buildProviderRow(WITH_CLAUDE, {
        ...buildProviderAccount(ANTHROPIC_IDENTITY, []),
        snapshots: [buildSnapshot({ harnessId: "pi/pi", harnessVersion: "9.9.9" })],
      }),
    ).toMatchObject({ version: "not reported", signedIn: false });

    expect(
      buildProviderRows(
        WITH_CLAUDE,
        [{ ...buildProviderAccount(ANTHROPIC_IDENTITY, []), defaultHarnessId: "gone/gone" }],
        PROVIDERS,
        HARNESSES,
      ),
    ).toEqual([]);

    expect(
      buildProviderRow(
        { ...WITH_CLAUDE, connectivity: "offline" },
        buildProviderAccount(ANTHROPIC_IDENTITY, [buildSnapshot()]),
      ),
    ).toMatchObject({ install: "none", signIn: false, probe: false });
  });

  it("builds token-creation rows across ready, expired, and missing readiness states", () => {
    const tokenProviders = PROVIDERS.map((provider) =>
      provider.id === "anthropic/anthropic"
        ? {
            ...provider,
            kinds: [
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

    const freshAccount = buildProviderAccount(
      { ...ANTHROPIC_IDENTITY, kind: "subscription-token" },
      [],
    );
    expect(
      buildProviderRows(WITH_CLAUDE, [freshAccount], tokenProviders, HARNESSES)[0],
    ).toMatchObject({
      signIn: true,
      signInLabel: "Make the token",
      credentialFields: [],
    });

    const buildTokenRow = (state: ProviderAccountReadinessState) =>
      buildProviderRows(
        WITH_CLAUDE,
        [
          {
            ...buildProviderAccount(
              ANTHROPIC_IDENTITY,
              [buildSnapshot()],
              [{ runnerId: WITH_CLAUDE.id, state }],
            ),
            kind: "subscription-token",
          },
        ],
        tokenProviders,
        HARNESSES,
      )[0]!;

    expect(buildTokenRow("ready")).toMatchObject({
      signedIn: true,
      signInLabel: "Make a new token",
    });
    expect(buildTokenRow("token-expired")).toMatchObject({
      signedIn: false,
      signIn: true,
      signInLabel: "Make the token",
    });
    expect(buildTokenRow("credential-missing").signedIn).toBe(false);
  });

  it("builds credential-step rows with key labels, harness locations, and missing-harness suppression", () => {
    const field = { name: "apiKey", title: "API key", description: "" };
    const buildKeyed = (signedIn: boolean): ProviderAccount =>
      buildProviderAccount(ZAI_IDENTITY, [
        buildSnapshot(signedIn ? {} : { auth: { status: "unauthenticated" } }),
      ]);
    const withPi: Runner = {
      ...WITH_CLAUDE,
      facts: {
        ...WITH_CLAUDE.facts!,
        harnesses: [{ name: "pi", present: true, path: "/usr/local/bin/pi" }],
        adapters: ["pi/pi"],
      },
    };

    const unset = buildProviderRow(withPi, buildKeyed(false));
    expect(unset.credentialFields).toEqual([{ ...field, set: false, label: "Enter API key" }]);
    expect(unset.signIn).toBe(false);
    expect(unset).toMatchObject({ path: "/usr/local/bin/pi", location: "/usr/local/bin/pi" });

    expect(buildProviderRow(withPi, buildKeyed(true)).credentialFields).toEqual([
      { ...field, set: true, label: "Replace API key" },
    ]);

    expect(buildProviderRow(WITH_CLAUDE, buildKeyed(false))).toMatchObject({
      path: null,
      location: "this machine's Hercule cannot run the harness",
      credentialFields: [],
      signIn: false,
    });

    const withPiAdapter: Runner = {
      ...WITH_CLAUDE,
      facts: { ...WITH_CLAUDE.facts!, adapters: ["claude-code/claude-code", "pi/pi"] },
    };
    expect(buildProviderRow(withPiAdapter, buildKeyed(false)).location).toBe("not installed");

    const pathless: Runner = {
      ...withPi,
      facts: { ...withPi.facts!, harnesses: [{ name: "pi", present: true }] },
    };
    expect(buildProviderRow(pathless, buildKeyed(false))).toMatchObject({
      path: null,
      location: "installed",
    });
  });
});
