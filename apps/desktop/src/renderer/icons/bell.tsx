import type { JSX } from "react";
import { IconFrame, type IconProps } from "./icon-frame";

/**
 * Renders the bell icon, for Notifications. The Bureau book has no bell, so
 * it is drawn here on the book's grid and stroke: a bell over its rim, and
 * the clapper below.
 */
export function BellIcon(props: IconProps): JSX.Element {
  return (
    <IconFrame {...props}>
      <path d="M4.2 11.2V7.4a3.8 3.8 0 0 1 7.6 0v3.8l1.1 1.1H3.1z" />
      <path d="M6.7 14a1.4 1.4 0 0 0 2.6 0" />
    </IconFrame>
  );
}
