import type { JSX } from "react";
import { IconFrame, type IconProps } from "./icon-frame";

/**
 * Renders the stacked-diff icon: two full-width rows, one above the other, as
 * the old and new lines sit in a stacked diff. The Bureau book has no such
 * icon, so this one is drawn on the same 16-unit grid as the others, like
 * `WrapIcon`; `SplitIcon` is its pair, the same two shapes side by side.
 */
export function StackedIcon(props: IconProps): JSX.Element {
  return (
    <IconFrame {...props}>
      <rect x="2.5" y="3" width="11" height="4" rx="1.5" />
      <rect x="2.5" y="9" width="11" height="4" rx="1.5" />
    </IconFrame>
  );
}
