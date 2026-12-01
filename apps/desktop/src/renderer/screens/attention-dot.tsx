import type { JSX } from "react";

/**
 * Renders the red dot that says something needs the user, the one the
 * Connections row ends in: a small tomato circle (`dot dot--fail`). It has no
 * words of its own, so `label` is both its tooltip and its accessible name,
 * and it says what needs the user, such as "A Connection needs attention".
 *
 * The Connections rows (the sidebar's and Settings'), the sidebar's Fleet
 * row, and a machine's card and row all draw this dot, so the five look the
 * same.
 */
export function AttentionDot({ label }: { readonly label: string }): JSX.Element {
  return <i className="dot dot--fail" role="img" aria-label={label} title={label} />;
}
