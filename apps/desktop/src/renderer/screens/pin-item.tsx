import type { JSX } from "react";
import type { GroupRow } from "@hercule/client-core";
import { useTogglePin } from "../app/pin";
import { PinIcon } from "../icons/pin";
import type { usePopoverMenu } from "./use-popover-menu";

/**
 * Renders the menu item that pins `row`, or unpins it while it is pinned:
 * "Pin" or "Unpin". Pressing it calls `onPress`, which closes the menu, then
 * makes the change (`useTogglePin`).
 */
export function PinItem({
  row,
  itemProps,
  onPress,
}: {
  readonly row: GroupRow;
  readonly itemProps: ReturnType<ReturnType<typeof usePopoverMenu>["buildItemProps"]>;
  readonly onPress: () => void;
}): JSX.Element {
  const togglePin = useTogglePin(row);
  return (
    <button
      type="button"
      {...itemProps}
      onClick={() => {
        onPress();
        togglePin();
      }}
    >
      <PinIcon size={14} />
      <span>{row.pinnedAt === null ? "Pin" : "Unpin"}</span>
    </button>
  );
}
