import type { JSX } from "react";
import { IconFrame, type IconProps } from "./icon-frame";

/**
 * Renders the stacked-diff icon: a file box with two full-width lines, one
 * above the other. The Bureau book has no such icon, so this one is drawn on
 * the same 16-unit grid as the others, like `WrapIcon`.
 */
export function StackedIcon(props: IconProps): JSX.Element {
  return (
    <IconFrame {...props}>
      <rect x="2.5" y="2.5" width="11" height="11" rx="2" />
      <path d="M5.5 6h5M5.5 10h5" />
    </IconFrame>
  );
}
