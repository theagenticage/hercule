import type { JSX } from "react";
import { IconFrame, type IconProps } from "./icon-frame";

/**
 * Renders the split-diff icon: two full-height columns side by side, as the
 * old and new sides sit in a split diff. The Bureau book has no such icon, so
 * this one is drawn on the same 16-unit grid as the others, like `WrapIcon`;
 * `StackedIcon` is its pair, the same two shapes one above the other.
 */
export function SplitIcon(props: IconProps): JSX.Element {
  return (
    <IconFrame {...props}>
      <rect x="3" y="2.5" width="4" height="11" rx="1.5" />
      <rect x="9" y="2.5" width="4" height="11" rx="1.5" />
    </IconFrame>
  );
}
