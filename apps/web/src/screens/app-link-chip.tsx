/**
 * Renders an internal `hercule://` link chip in Web Markdown prose.
 *
 * Routable kinds inside the shell render as a `<button type="button">` that
 * navigates via TanStack Router without intent-preloading on hover. Kinds
 * without a web route yet (`discussion`, `wiki`, `project`, `inbox`) render as
 * a non-clickable `<span>`.
 */
import type { JSX } from "react";
import {
  describeAppLinkFallback,
  describeAppLinkKind,
  type AppLinkKind,
} from "@hercule/client-core";
import { isWebRoutableAppLink, useOpenAppLink } from "./app-link-navigation";

const CHIP_BASE =
  "inline-flex items-center gap-1 rounded-control bg-line-soft px-1.5 py-px align-baseline " +
  "font-emph text-[0.92em] text-ink whitespace-nowrap";
const CHIP_INTERACTIVE =
  `${CHIP_BASE} cursor-pointer hover:bg-line focus-visible:outline-2 ` +
  "focus-visible:outline-offset-1 focus-visible:outline-live";

/** Renders an internal link chip inside Web Markdown. */
export function AppLinkChip({
  kind,
  target,
  label,
}: {
  readonly kind: AppLinkKind;
  readonly target: string;
  readonly label: string | undefined;
}): JSX.Element {
  const openAppLink = useOpenAppLink();
  const display = label ?? describeAppLinkFallback(kind, target);
  const title = `${describeAppLinkKind(kind)}: ${display}`;
  const interactive = openAppLink !== undefined && isWebRoutableAppLink(kind);

  if (interactive) {
    return (
      <button
        type="button"
        className={CHIP_INTERACTIVE}
        data-app-link-kind={kind}
        data-app-link-target={target}
        title={title}
        onClick={() => {
          openAppLink({ kind, target });
        }}
      >
        <span className="text-muted text-[0.85em] font-normal">{describeAppLinkKind(kind)}</span>
        <span>{display}</span>
      </button>
    );
  }
  return (
    <span
      className={CHIP_BASE}
      data-app-link-kind={kind}
      data-app-link-target={target}
      title={title}
    >
      <span className="text-muted text-[0.85em] font-normal">{describeAppLinkKind(kind)}</span>
      <span>{display}</span>
    </span>
  );
}
