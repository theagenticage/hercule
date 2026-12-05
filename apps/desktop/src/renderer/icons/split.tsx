import type { JSX } from "react";
import { IconFrame, type IconProps } from "./icon-frame";

/**
 * Renders the split-diff icon: a file box divided by a vertical rule, with a
 * short line either side of it. The Bureau book has no such icon, so this one
 * is drawn on the same 16-unit grid as the others, like `WrapIcon`.
 */
export function SplitIcon(props: IconProps): JSX.Element {
  return (
    <IconFrame {...props}>
      <rect x="2.5" y="2.5" width="11" height="11" rx="2" />
      <path d="M8 2.5v11M4.5 6H6M10 6h1.5M4.5 10H6M10 10h1.5" />
    </IconFrame>
  );
}
