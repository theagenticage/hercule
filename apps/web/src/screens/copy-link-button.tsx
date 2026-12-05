/**
 * Compact button that copies a Markdown `hercule://` link to the clipboard via
 * Web's `copyText` helper (which works over plain HTTP on a LAN too).
 */
import { useEffect, useRef, useState, type JSX } from "react";
import { formatAppLink, type AppLinkKind } from "@hercule/client-core";
import { copyText } from "./clipboard";

const COPY_RESULT_MS = 1500;

/** Renders a button that copies `[label](hercule://<kind>/<target>)`. */
export function CopyLinkButton({
  kind,
  target,
  label,
}: {
  readonly kind: AppLinkKind;
  readonly target: string;
  readonly label: string;
}): JSX.Element {
  const [status, setStatus] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const text = status === "copied" ? "Copied" : status === "failed" ? "Copy failed" : "Copy link";

  return (
    <button
      type="button"
      className="rounded-control border border-line-soft px-2 py-[3px] text-fine whitespace-nowrap text-muted hover:text-ink hover:border-line focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-live"
      aria-label={text}
      title="Copy link"
      onClick={() => {
        void copyText(formatAppLink(kind, target, label)).then((ok) => {
          setStatus(ok ? "copied" : "failed");
          window.clearTimeout(timer.current);
          timer.current = window.setTimeout(() => setStatus("idle"), COPY_RESULT_MS);
        });
      }}
    >
      {text}
    </button>
  );
}
