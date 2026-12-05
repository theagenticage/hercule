/**
 * The access modes as the user reads them: each mode's name, and the access
 * mode menu.
 *
 * The menu lists the four access modes, always in the same order. A mode the
 * harness does not support is dimmed, with a note naming the mode it falls
 * back to. The fallback uses the same downward-only rule the controller uses
 * when it starts a session, `findNearestSupportedAccessMode`, so a mode the
 * menu shows as available is one the controller actually grants. Spec 06 §8.4
 * owns the fallback rule.
 */
import {
  ACCESS_MODE_CHAIN,
  findNearestSupportedAccessMode,
  formatAccessMode,
  type AccessMode,
  type DeclaredCapabilities,
} from "@hercule/contract";

export interface AccessModeMenuItem {
  readonly mode: AccessMode;
  /** The mode's name as the user reads it, from `formatAccessMode`. */
  readonly label: string;
  readonly meaning: string;
  readonly dimmed: string | null;
}

/** Each says what the mode asks the harness to do, never what the harness then does: that is the harness's own (spec 06 §8). */
const MEANINGS: Readonly<Record<AccessMode, string>> = {
  "approval-required": "asks the harness to request approval",
  "auto-accept-edits": "asks the harness to allow edits without approval",
  auto: "asks the harness to judge routine actions",
  "full-access": "asks the harness to allow everything",
};

/** Returns the rows of the access mode menu, in order from the most asking mode to the least. */
export const buildAccessModeMenu = (
  declared: DeclaredCapabilities["accessModes"],
  /** The harness's display name, used in the dimmed note to say which harness falls back. */
  harnessName: string,
): readonly AccessModeMenuItem[] =>
  ACCESS_MODE_CHAIN.map((mode) => {
    const fallback = findNearestSupportedAccessMode(mode, declared);
    const dimmed =
      fallback === undefined || fallback === mode
        ? null
        : `runs as ${formatAccessMode(fallback)} on ${harnessName}`;
    return { mode, label: formatAccessMode(mode), meaning: MEANINGS[mode], dimmed };
  });
