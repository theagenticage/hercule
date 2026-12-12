import type { JSX } from "react";

/** One key in a keyboard legend under a list, such as the project picker's or the palette's. */
export function Keycap({ children }: { readonly children: string }): JSX.Element {
  return (
    <kbd className="mr-1 rounded-[4px] border border-line px-[5px] font-mono text-[10.5px] text-muted">
      {children}
    </kbd>
  );
}
