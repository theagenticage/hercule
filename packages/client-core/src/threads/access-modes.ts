/**
 * The access modes as the user reads them: each mode's name, the access mode
 * menu, and the access mode control of a setting.
 *
 * Every place the user picks an access mode lists the four modes, always in
 * the same order. A mode the harness does not declare `native` is greyed out
 * with its reason and cannot be picked, except in Settings > Threads: that
 * default applies to every new thread, whatever harness it runs. A mode can
 * still reach a harness that does not support it: from a stored default, from
 * a harness picked after the mode, or with no menu at all (`hercule session
 * spawn --access-mode`, an Agent's mode). The controller then runs the
 * session in the nearest less permissive mode,
 * `findNearestSupportedAccessMode`, and writes a Runtime Notice. When the current value is such a mode, its row's reason names the
 * mode it runs as. Spec 06 §8.4 owns the rule.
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
  readonly unsupportedReason: string | null;
}

/** Each says what the mode is, short, and promises nothing about one harness: what a harness does under a mode is its own (spec 06 §8). */
const MEANINGS: Readonly<Record<AccessMode, string>> = {
  "approval-required": "approval for actions",
  "auto-accept-edits": "edits allowed, approval for the rest",
  auto: "routine actions judged automatically",
  "full-access": "everything allowed",
};

/**
 * Returns the rows of the access mode menu, in order from the most asking mode
 * to the least. `value` is the mode the menu shows as current: when `harness`
 * does not support it, its reason adds the mode it runs as, such as "not
 * supported by pi · runs as Auto-accept edits". When `harness` is `undefined`,
 * no row has a reason, because nothing is known about what it supports.
 */
export const buildAccessModeMenu = (
  harness: Pick<Harness, "displayName" | "declared"> | undefined,
  value: AccessMode,
): readonly AccessModeMenuItem[] =>
  ACCESS_MODE_CHAIN.map((mode) => ({
    mode,
    label: formatAccessMode(mode),
    meaning: MEANINGS[mode],
    unsupportedReason:
      harness === undefined || harness.declared.accessModes[mode] === "native"
        ? null
        : [
            `not supported by ${harness.displayName}`,
            mode === value ? describeRunsAs(mode, harness.declared.accessModes) : null,
          ]
            .filter((part) => part !== null)
            // A no-break space keeps the dot on the first line when a menu
            // wraps the reason.
            .join("\u00a0· "),
  }));

/** An access mode control in settings: its four rows, and the line under them. */
export interface AccessModeSetting {
  readonly rows: readonly AccessModeMenuItem[];
  /**
   * The line under the control when the harness does not support every mode,
   * such as "pi does not support Auto or Full access.", or `null`. In an
   * assistant's settings, when the value is one of them, the line adds what it
   * runs as: "Auto runs as Auto-accept edits.".
   */
  readonly note: string | null;
}

/**
 * Returns the access mode control of an assistant's settings, for the account
 * and harness `entry` the assistant runs on. A `null` harness is the account's
 * default harness. A mode that harness does not support is greyed out. When
 * the account or the harness is unknown, every mode can be picked, because
 * nothing says which modes it supports.
 */
export const buildAssistantAccessModeSetting = (
  harnesses: readonly Harness[],
  accounts: readonly ProviderAccount[],
  entry: SettingEntry,
  value: AccessMode,
): AccessModeSetting => {
  const harness = findSettingHarness(harnesses, accounts, entry);
  const unsupported = describeUnsupportedModes(harness);
  const fallback =
    harness === undefined || harness.declared.accessModes[value] === "native"
      ? null
      : describeRunsAs(value, harness.declared.accessModes);
  return {
    rows: buildAccessModeMenu(harness, value),
    note:
      fallback === null ? unsupported : `${unsupported} ${formatAccessMode(value)} ${fallback}.`,
  };
};

/**
 * Returns the access mode control of Settings > Threads, for the default model
 * `entry`. No mode is greyed out: the default applies to every new thread, also
 * in a project whose Model Profile runs another harness. The note lists the
 * modes the default model's harness does not support, so the user still
 * knows. It leaves out what the value runs as, because that holds only on
 * that harness (spec 06 §8.4).
 */
export const buildThreadDefaultAccessModeSetting = (
  harnesses: readonly Harness[],
  accounts: readonly ProviderAccount[],
  entry: SettingEntry,
  value: AccessMode,
): AccessModeSetting => ({
  // With no harness, the menu greys out no mode.
  rows: buildAccessModeMenu(undefined, value),
  note: describeUnsupportedModes(findSettingHarness(harnesses, accounts, entry)),
});

/** The account and harness a setting's mode is for. */
interface SettingEntry {
  readonly providerAccountId: string | null;
  readonly harnessId: string | null;
}

/**
 * Returns the harness `entry` names, or its account's default harness when it
 * names none. Returns `undefined` when the account or the harness is unknown.
 */
const findSettingHarness = (
  harnesses: readonly Harness[],
  accounts: readonly ProviderAccount[],
  entry: SettingEntry,
): Harness | undefined => {
  const account = accounts.find((each) => each.id === entry.providerAccountId);
  const harnessId =
    account === undefined ? entry.harnessId : resolveThreadHarnessId(account, entry.harnessId);
  return harnesses.find((each) => each.id === harnessId);
};

/**
 * Returns the line that lists the modes `harness` does not support, such as
 * "pi does not support Auto or Full access.", or `null` when `harness` is
 * unknown or supports every mode.
 */
const describeUnsupportedModes = (harness: Harness | undefined): string | null => {
  if (harness === undefined) return null;
  const unsupported = ACCESS_MODE_CHAIN.filter(
    (mode) => harness.declared.accessModes[mode] !== "native",
  );
  return unsupported.length === 0
    ? null
    : `${harness.displayName} does not support ${formatNameList(unsupported.map(formatAccessMode), "or")}.`;
};

/** Returns "runs as <mode>" for the mode `mode` falls back to, or `null` when there is none. */
const describeRunsAs = (
  mode: AccessMode,
  declared: DeclaredCapabilities["accessModes"],
): string | null => {
  const fallback = findNearestSupportedAccessMode(mode, declared);
  return fallback === undefined ? null : `runs as ${formatAccessMode(fallback)}`;
};
