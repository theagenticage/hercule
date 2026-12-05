/**
 * The access modes as the user reads them: each mode's name, the access mode
 * menu, and the access mode control of a setting.
 *
 * Every place the user picks an access mode lists the four modes, always in
 * the same order. A mode the harness does not declare `native` is greyed out
 * with its reason and cannot be picked, so a mode picked from a menu always
 * runs as picked. A mode reaches a session without a menu too (a stored
 * default, `hercule session spawn --access-mode`, an Agent's mode), and the
 * controller then runs it in the nearest less permissive mode,
 * `findNearestSupportedAccessMode`, and says so. When the current value is
 * such a mode, its row says what it runs as. Spec 06 §8.4 owns the rule.
 */
import {
  ACCESS_MODE_CHAIN,
  findNearestSupportedAccessMode,
  formatAccessMode,
  type AccessMode,
  type DeclaredCapabilities,
  type Harness,
  type ProviderAccount,
} from "@hercule/contract";
import { formatNameList } from "../name-list";
import { resolveThreadHarnessId } from "../provider-accounts";

export interface AccessModeMenuItem {
  readonly mode: AccessMode;
  /** The mode's name as the user reads it, from `formatAccessMode`. */
  readonly label: string;
  readonly meaning: string;
  /**
   * Why the harness cannot run this mode, such as "not supported by pi", or
   * `null` when it can. A row with a reason is greyed out and cannot be picked.
   */
  readonly unsupported: string | null;
}

const MEANINGS: Readonly<Record<AccessMode, string>> = {
  "approval-required": "asks for every side-effecting action",
  "auto-accept-edits": "allows file edits, asks for the rest",
  auto: "lets a harness-side reviewer judge routine actions",
  "full-access": "allows everything",
};

/**
 * Returns the rows of the access mode menu, in order from the most asking mode
 * to the least. `value` is the mode the menu shows as current: when the harness
 * does not support it, its reason adds the mode it runs as, such as "not
 * supported by pi · runs as Auto-accept edits".
 */
export const buildAccessModeMenu = (
  declared: DeclaredCapabilities["accessModes"],
  /** The harness's display name, which the reason names. */
  harnessName: string,
  value: AccessMode,
): readonly AccessModeMenuItem[] =>
  ACCESS_MODE_CHAIN.map((mode) => ({
    mode,
    label: formatAccessMode(mode),
    meaning: MEANINGS[mode],
    unsupported:
      declared[mode] === "native"
        ? null
        : [
            `not supported by ${harnessName}`,
            mode === value ? describeRunsAs(mode, declared) : null,
          ]
            .filter((part) => part !== null)
            .join(" · "),
  }));

/** An access mode control in settings: its four rows, and the line under them. */
export interface AccessModeSetting {
  readonly rows: readonly AccessModeMenuItem[];
  /**
   * The line under the control when the harness does not support every mode,
   * such as "pi does not support Auto or Full access.", or `null`. When the
   * value is one of them, the line adds what it runs as: "Auto runs as
   * Auto-accept edits.".
   */
  readonly note: string | null;
}

/**
 * Returns the access mode control of a setting that holds a mode for the
 * account and harness `entry`: the thread default, or an assistant's mode. A
 * `null` harness is the account's default harness. When the account or the
 * harness is unknown, every mode can be picked, because nothing says which
 * modes it supports.
 */
export const buildAccessModeSetting = (
  harnesses: readonly Harness[],
  accounts: readonly ProviderAccount[],
  entry: { readonly providerAccountId: string | null; readonly harnessId: string | null },
  value: AccessMode,
): AccessModeSetting => {
  const account = accounts.find((each) => each.id === entry.providerAccountId);
  const harnessId =
    account === undefined ? entry.harnessId : resolveThreadHarnessId(account, entry.harnessId);
  const harness = harnesses.find((each) => each.id === harnessId);
  if (harness === undefined) {
    return { rows: buildAccessModeMenu(ALL_NATIVE, "", value), note: null };
  }
  const declared = harness.declared.accessModes;
  const unsupported = ACCESS_MODE_CHAIN.filter((mode) => declared[mode] !== "native");
  const runsAs = declared[value] === "native" ? null : describeRunsAs(value, declared);
  return {
    rows: buildAccessModeMenu(declared, harness.displayName, value),
    note:
      unsupported.length === 0
        ? null
        : [
            `${harness.displayName} does not support ${formatNameList(unsupported.map(formatAccessMode), "or")}.`,
            runsAs === null ? null : `${formatAccessMode(value)} ${runsAs}.`,
          ]
            .filter((part) => part !== null)
            .join(" "),
  };
};

const ALL_NATIVE: DeclaredCapabilities["accessModes"] = {
  "approval-required": "native",
  "auto-accept-edits": "native",
  auto: "native",
  "full-access": "native",
};

/** Returns "runs as <mode>" for the mode `mode` falls back to, or `null` when there is none. */
const describeRunsAs = (
  mode: AccessMode,
  declared: DeclaredCapabilities["accessModes"],
): string | null => {
  const fallback = findNearestSupportedAccessMode(mode, declared);
  return fallback === undefined ? null : `runs as ${formatAccessMode(fallback)}`;
};
