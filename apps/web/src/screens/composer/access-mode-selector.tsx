import type { JSX } from "react";
import { formatAccessMode, type AccessModeMenuItem } from "@hercule/client-core";
import type { AccessMode } from "@hercule/contract";
import { MenuRow } from "./menu";
import { SelectorShell } from "./selector-shell";

/**
 * The selector for the four access modes. The menu has no header, because the
 * mode names are clear on their own.
 *
 * A mode the harness does not support keeps its row, greyed out, and cannot
 * be picked. Its reason is drawn in the attention hue below the mode's
 * description, so the mode is never hidden.
 */
export function AccessModeSelector({
  mode,
  items,
  locked,
  open,
  onOpenChange,
  onPick,
}: {
  readonly mode: AccessMode;
  readonly items: readonly AccessModeMenuItem[];
  readonly locked: string | null;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onPick: (mode: AccessMode) => void;
}): JSX.Element {
  return (
    <SelectorShell
      label={formatAccessMode(mode)}
      locked={locked}
      open={open}
      onOpenChange={onOpenChange}
    >
      {items.map((item) => (
        <MenuRow
          key={item.mode}
          name={item.label}
          current={item.mode === mode}
          sub={
            <>
              <span className="block">{item.meaning}</span>
              {item.unsupportedReason === null ? null : (
                // The reason wraps rather than being cut, because its end,
                // the mode it runs as, matters most.
                <span className="block whitespace-normal text-balance text-attn">
                  {item.unsupportedReason}
                </span>
              )}
            </>
          }
          inert={item.unsupportedReason !== null}
          onPick={() => {
            onPick(item.mode);
            onOpenChange(false);
          }}
        />
      ))}
    </SelectorShell>
  );
}
