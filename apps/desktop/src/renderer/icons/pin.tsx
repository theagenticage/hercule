import type { JSX } from "react";
import { IconFrame, type IconProps } from "./icon-frame";

/** Renders the pin icon: an upright drawing pin. */
export function PinIcon(props: IconProps): JSX.Element {
  return (
    <IconFrame {...props}>
      <path d="M5.4 2.2h5.2M6.2 2.2v4.3L4.2 9.2h7.6L9.8 6.5V2.2M8 9.2v4.6" />
    </IconFrame>
  );
}
