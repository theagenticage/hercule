/**
 * A compact icon button that copies an internal `hercule://` Markdown link
 * (`[Title](hercule://<kind>/<target>)`) to the clipboard via `useCopyResult`.
 */
import type { JSX } from "react";
import { formatAppLink, type AppLinkKind } from "@hercule/client-core";
import { CheckIcon } from "../icons/check";
import { LinkIcon } from "../icons/link";
import { useCopyResult } from "./use-copy-result";

/** Renders a button that copies a Markdown link for `{ kind, target, label }`. */
export function CopyLinkButton({
  kind,
  target,
  label,
  title: titleProp,
  className: classNameProp,
}: {
  readonly kind: AppLinkKind;
  readonly target: string;
  readonly label: string;
  readonly title?: string;
  readonly className?: string;
}): JSX.Element {
  const title = titleProp ?? "Copy link";
  const className = classNameProp ?? "icon-btn";
  const { result, copy } = useCopyResult();
  const statusLabel =
    result === "copied" ? "Link copied" : result === "failed" ? "Copy failed" : title;
  return (
    <button
      type="button"
      className={className}
      aria-label={statusLabel}
      title={statusLabel}
      onClick={() => {
        copy(formatAppLink(kind, target, label));
      }}
    >
      {result === "copied" ? <CheckIcon /> : <LinkIcon />}
    </button>
  );
}
