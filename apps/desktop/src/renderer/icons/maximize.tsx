import type { JSX } from "react";
import { IconFrame, type IconProps } from "./icon-frame";

/**
 * Renders the maximize icon: two arrows pointing out to opposite corners.
 * The Bureau book has no maximize icon, so this one is drawn on the same
 * 16-unit grid as the others.
 */
export function MaximizeIcon(props: IconProps): JSX.Element {
  return (
    <IconFrame {...props}>
      <path d="M9.5 2.5h4v4" />
      <path d="M13.5 2.5L9 7" />
      <path d="M6.5 13.5h-4v-4" />
      <path d="M2.5 13.5L7 9" />
    </IconFrame>
  );
}
