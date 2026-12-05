import type { JSX } from "react";
import type { AccessModeSetting } from "@hercule/client-core";
import type { AccessMode } from "@hercule/contract";
import { SegmentedControl, SegmentedControlItem } from "@hercule/ui";

/**
 * Renders a segmented control named "Access mode" that picks one of the four
 * access modes, in the compact style for the value column of a settings
 * `Row`. Each segment shows the mode's name, and `onChange` receives the
 * picked mode's value.
 *
 * A row with an unsupported reason is greyed out and cannot be picked. The
 * setting's note, which lists the modes the harness does not support, is
 * drawn under the control.
 */
export function AccessModeControl({
  value,
  setting,
  onChange,
}: {
  readonly value: AccessMode;
  readonly setting: AccessModeSetting;
  readonly onChange: (mode: AccessMode) => void;
}): JSX.Element {
  return (
    <div>
      <SegmentedControl
        aria-label="Access mode"
        compact
        value={value}
        onValueChange={(next) => {
          onChange(next as AccessMode);
        }}
      >
        {setting.rows.map((row) => (
          <SegmentedControlItem
            key={row.mode}
            value={row.mode}
            disabled={row.unsupportedReason !== null}
            title={row.unsupportedReason ?? undefined}
          >
            {row.label}
          </SegmentedControlItem>
        ))}
      </SegmentedControl>
      {setting.note === null ? null : <p className="pt-1 text-fine text-faint">{setting.note}</p>}
    </div>
  );
}
