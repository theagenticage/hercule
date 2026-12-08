import { describe, expect, it } from "vitest";
import type { ProviderAccount, Runner } from "@hercule/contract";
import {
  ANTHROPIC_IDENTITY,
  BARE,
  buildProviderAccount,
  buildSnapshot,
  HARNESSES,
  PROVIDERS,
  WITH_CLAUDE,
  ZAI_IDENTITY,
} from "./providers.testing";
import {
  decideProviderAccountReach,
  listProviderAccountMachines,
} from "./provider-account-machines";

const ATLAS = { ...WITH_CLAUDE, id: "runner-atlas", name: "atlas" };

const SIGNED_IN_ON_MOSS = buildProviderAccount(
  ANTHROPIC_IDENTITY,
  [buildSnapshot({ runnerId: WITH_CLAUDE.id })],
  [{ runnerId: WITH_CLAUDE.id }, { runnerId: ATLAS.id, state: "not-signed-in" }],
);

const list = (account: ProviderAccount, runners: ReadonlyArray<Runner>) => {
  const machines = listProviderAccountMachines(account, runners, PROVIDERS, HARNESSES);
  if (machines === null) throw new Error("the account does not sign in on each machine");
  return machines;
};

describe("provider account machines and reach", () => {
  it("lists non-retired runners with readiness, identities, and problem text", () => {
    const retired = { ...ATLAS, id: "runner-gone", name: "gone", lifecycle: "retired" as const };
    expect(
      list(SIGNED_IN_ON_MOSS, [WITH_CLAUDE, retired, ATLAS]).map((machine) => machine.runnerName),
    ).toEqual(["moss", "atlas"]);

    const [moss, atlas] = list(SIGNED_IN_ON_MOSS, [WITH_CLAUDE, ATLAS]);
    expect(moss).toMatchObject({
      ready: true,
      identity: "rogier@example.com",
      problem: null,
      action: null,
    });
    expect(atlas).toMatchObject({ ready: false, identity: null });

    const anonymous = buildProviderAccount(
      ANTHROPIC_IDENTITY,
      [
        buildSnapshot({
          runnerId: WITH_CLAUDE.id,
          auth: { status: "ok", backend: "CLAUDE_CODE_OAUTH_TOKEN" },
        }),
      ],
      [{ runnerId: WITH_CLAUDE.id }],
    );
    expect(list(anonymous, [WITH_CLAUDE])[0]).toMatchObject({ ready: true, identity: null });

    for (const state of [
      "not-signed-in",
      "credential-missing",
      "token-expired",
      "harness-missing",
      "harness-too-old",
    ] as const) {
      const account = buildProviderAccount(
        ANTHROPIC_IDENTITY,
        [buildSnapshot({ runnerId: WITH_CLAUDE.id })],
        [{ runnerId: WITH_CLAUDE.id, state }],
      );
      expect(list(account, [WITH_CLAUDE])[0], state).toMatchObject({
        ready: false,
        identity: null,
      });
    }

    expect(
      list(
        buildProviderAccount(ANTHROPIC_IDENTITY, [buildSnapshot({ runnerId: WITH_CLAUDE.id })]),
        [WITH_CLAUDE],
      )[0]?.ready,
    ).toBe(false);
    expect(
      list(
        buildProviderAccount(
          ANTHROPIC_IDENTITY,
          [],
          [{ runnerId: WITH_CLAUDE.id, harnessId: "pi/pi" }],
        ),
        [WITH_CLAUDE],
      )[0]?.ready,
    ).toBe(false);

    const problemOf = (state: "not-signed-in" | "token-expired" | "harness-missing") =>
      list(buildProviderAccount(ANTHROPIC_IDENTITY, [], [{ runnerId: WITH_CLAUDE.id, state }]), [
        WITH_CLAUDE,
      ])[0]?.problem;
    expect(problemOf("not-signed-in")).toBe("Not signed in");
    expect(problemOf("token-expired")).toBe("Token expired");
    expect(problemOf("harness-missing")).toBe("Claude Code is not installed");
  });

  it("chooses update, sign-in, install, offline, or unavailable actions and returns null for shared/unknown accounts", () => {
    const tooOld = buildProviderAccount(
      ANTHROPIC_IDENTITY,
      [buildSnapshot({ runnerId: WITH_CLAUDE.id, harnessVersion: "2.0.1" })],
      [{ runnerId: WITH_CLAUDE.id, state: "harness-too-old" }],
    );
    expect(list(tooOld, [WITH_CLAUDE])[0]).toMatchObject({
      ready: false,
      problem: "Claude Code 2.0.1 is too old",
      action: { kind: "update", reason: null },
    });
    expect(list(tooOld, [{ ...WITH_CLAUDE, connectivity: "offline" }])[0]?.action).toMatchObject({
      kind: "offline",
    });

    const fresh = buildProviderAccount(ANTHROPIC_IDENTITY, []);
    expect(list(fresh, [WITH_CLAUDE])[0]?.action).toEqual({ kind: "sign-in", reason: null });
    expect(list(fresh, [BARE])[0]?.action).toEqual({ kind: "install", reason: null });
    expect(list(fresh, [{ ...WITH_CLAUDE, connectivity: "offline" }])[0]?.action).toEqual({
      kind: "offline",
      reason: "moss is offline.",
    });

    const noAdapter = { ...WITH_CLAUDE, facts: { ...WITH_CLAUDE.facts!, adapters: [] } };
    const reason = "moss runs a Hercule build that cannot run Claude Code.";
    expect(list(fresh, [noAdapter])[0]).toMatchObject({
      action: { kind: "unavailable", reason },
      problem: "Cannot run Claude Code",
    });
    expect(
      list(fresh, [{ ...BARE, facts: { ...BARE.facts!, adapters: [] } }])[0]?.action,
    ).toMatchObject({ kind: "unavailable" });

    expect(
      listProviderAccountMachines(
        { ...fresh, defaultHarnessId: "gone/gone" },
        [WITH_CLAUDE],
        PROVIDERS,
        HARNESSES,
      ),
    ).toBeNull();
    expect(
      listProviderAccountMachines(
        buildProviderAccount(ZAI_IDENTITY, []),
        [WITH_CLAUDE],
        PROVIDERS,
        HARNESSES,
      ),
    ).toBeNull();
  });

  it("decides per-machine, shared, and unknown reach", () => {
    const decideReachForAccount = (account: ProviderAccount, providers = PROVIDERS) =>
      decideProviderAccountReach(account, [WITH_CLAUDE, ATLAS], providers, HARNESSES);

    const perMachine = decideReachForAccount(SIGNED_IN_ON_MOSS);
    expect(perMachine.kind).toBe("per-machine");
    expect(
      perMachine.kind === "per-machine" && perMachine.machines.map((each) => each.runnerName),
    ).toEqual(["moss", "atlas"]);

    const retired = { ...ATLAS, lifecycle: "retired" as const };
    expect(decideProviderAccountReach(SIGNED_IN_ON_MOSS, [retired], PROVIDERS, HARNESSES)).toEqual({
      kind: "per-machine",
      machines: [],
    });

    expect(decideReachForAccount(buildProviderAccount(ZAI_IDENTITY, []))).toEqual({
      kind: "shared",
    });

    expect(
      decideReachForAccount({
        ...buildProviderAccount(ANTHROPIC_IDENTITY, []),
        defaultHarnessId: "gone/gone",
      }),
    ).toEqual({ kind: "unknown" });
    expect(
      decideReachForAccount({
        ...buildProviderAccount(ZAI_IDENTITY, []),
        defaultHarnessId: "gone/gone",
      }),
    ).toEqual({ kind: "unknown" });
    expect(decideReachForAccount(buildProviderAccount(ANTHROPIC_IDENTITY, []), [])).toEqual({
      kind: "unknown",
    });
  });
});
