import type { JSX } from "react";
import { IconFrame, type IconProps } from "./icon-frame";

/**
 * Renders the download icon: an arrow down onto a tray. The Bureau book has
 * no download icon, so this one is drawn on the same 16-unit grid as the
 * others.
 */
export function DownloadIcon(props: IconProps): JSX.Element {
  return (
    <IconFrame {...props}>
      <path d="M8 2.5v8" />
      <path d="M4.5 7L8 10.5L11.5 7" />
      <path d="M2.5 11v2.5h11V11" />
    </IconFrame>
  );
}
