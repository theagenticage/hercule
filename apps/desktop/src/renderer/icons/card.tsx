import type { JSX } from "react";
import { IconFrame, type IconProps } from "./icon-frame";

/**
 * Renders the Thread Card's icon: a card with three lines on it. The Bureau
 * book has no such icon, so this one is drawn on the same 16-unit grid as the
 * others, as the change views prototype drew it.
 */
export function CardIcon(props: IconProps): JSX.Element {
  return (
    <IconFrame {...props}>
      <rect x="2.4" y="2.4" width="11.2" height="11.2" rx="2.4" />
      <path d="M5.2 5.8h5.6M5.2 8h5.6M5.2 10.2h5.6" />
    </IconFrame>
  );
}
