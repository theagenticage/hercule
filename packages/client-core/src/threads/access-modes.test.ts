/**
 * Tests the access modes as the user picks them: `buildAccessModeMenu`, the
 * rows of the composer's menu, and `buildAccessModeSetting`, the control of a
 * setting that holds a mode. A mode the harness does not declare `native` is
 * greyed out with its reason (spec 06 §8.4). When it is the current value, the
 * reason adds the mode it runs as, the nearest less permissive native mode.
 */
import { describe, expect, it } from "vitest";
import type { AccessMode, Harness } from "@hercule/contract";
import { ANTHROPIC_IDENTITY, buildProviderAccount, HARNESSES } from "../providers.testing";
import { buildAccessModeMenu, buildAccessModeSetting } from "./access-modes";

const ALL_NATIVE: Record<AccessMode, "native" | "unsupported"> = {
  "approval-required": "native",
  "auto-accept-edits": "native",
  auto: "native",
  "full-access": "native",
};

const NO_AUTO = { ...ALL_NATIVE, auto: "unsupported" } as const;

/** Returns a harness named `displayName` that declares `accessModes`. */
const buildHarness = (
  displayName: string,
  accessModes: Harness["declared"]["accessModes"],
): Pick<Harness, "displayName" | "declared"> => ({
  displayName,
  declared: { ...HARNESSES[0]!.declared, accessModes },
});

const readReasons = (rows: ReturnType<typeof buildAccessModeMenu>) =>
  rows.map((row) => [row.mode, row.unsupportedReason]);

describe("buildAccessModeMenu", () => {
  it("lists the four modes in order with their name and fixed meaning, none greyed out when every mode is native", () => {
    const rows = buildAccessModeMenu(buildHarness("Claude Code", ALL_NATIVE), "approval-required");

    expect(rows.map((row) => [row.mode, row.label, row.meaning, row.unsupportedReason])).toEqual([
      ["approval-required", "Approval required", "asks for every side-effecting action", null],
      ["auto-accept-edits", "Auto-accept edits", "allows file edits, asks for the rest", null],
      ["auto", "Auto", "lets a harness-side reviewer judge routine actions", null],
      ["full-access", "Full access", "allows everything", null],
    ]);
  });

  it("greys out each mode the harness does not support, naming the harness", () => {
    const rows = buildAccessModeMenu(
      buildHarness("pi", { ...NO_AUTO, "approval-required": "unsupported" }),
      "full-access",
    );

    expect(readReasons(rows)).toEqual([
      ["approval-required", "not supported by pi"],
      ["auto-accept-edits", null],
      ["auto", "not supported by pi"],
      ["full-access", null],
    ]);
  });

  it("says what the current mode runs as when the harness does not support it, walking past unsupported modes", () => {
    const rows = buildAccessModeMenu(
      buildHarness("Antigravity", { ...NO_AUTO, "full-access": "unsupported" }),
      "full-access",
    );

    expect(readReasons(rows)).toEqual([
      ["approval-required", null],
      ["auto-accept-edits", null],
      ["auto", "not supported by Antigravity"],
      ["full-access", "not supported by Antigravity\u00a0· runs as Auto-accept edits"],
    ]);
  });
});

describe("buildAccessModeSetting", () => {
  const ACCOUNT = buildProviderAccount(ANTHROPIC_IDENTITY);
  const withModes = (accessModes: Harness["declared"]["accessModes"]): readonly Harness[] =>
    HARNESSES.map((harness) =>
      harness.id === ACCOUNT.defaultHarnessId
        ? { ...harness, declared: { ...harness.declared, accessModes } }
        : harness,
    );

  it("reads the account's default harness when the entry names none, and lists what it does not support", () => {
    const setting = buildAccessModeSetting(
      withModes({ ...NO_AUTO, "full-access": "unsupported" }),
      [ACCOUNT],
      { providerAccountId: ACCOUNT.id, harnessId: null },
      "approval-required",
    );

    expect(readReasons(setting.rows)).toEqual([
      ["approval-required", null],
      ["auto-accept-edits", null],
      ["auto", "not supported by Claude Code"],
      ["full-access", "not supported by Claude Code"],
    ]);
    expect(setting.note).toBe("Claude Code does not support Auto or Full access.");
  });

  it("adds what the stored mode runs as when the harness does not support it", () => {
    const setting = buildAccessModeSetting(
      withModes(NO_AUTO),
      [ACCOUNT],
      { providerAccountId: ACCOUNT.id, harnessId: null },
      "auto",
    );

    expect(setting.note).toBe("Claude Code does not support Auto. Auto runs as Auto-accept edits.");
  });

  it("reads the harness the entry names over the account's default", () => {
    const setting = buildAccessModeSetting(
      withModes(NO_AUTO),
      [ACCOUNT],
      { providerAccountId: ACCOUNT.id, harnessId: "pi/pi" },
      "auto",
    );

    expect(setting.note).toBeNull();
    expect(setting.rows.every((row) => row.unsupportedReason === null)).toBe(true);
  });

  it("lets every mode be picked when the account is unknown, because nothing says what it supports", () => {
    const setting = buildAccessModeSetting(
      withModes(NO_AUTO),
      [],
      { providerAccountId: "gone", harnessId: null },
      "auto",
    );

    expect(setting.note).toBeNull();
    expect(setting.rows.every((row) => row.unsupportedReason === null)).toBe(true);
  });
});
