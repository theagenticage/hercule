/**
 * The icon each kind of side pane tab shows, on its tab, in "Open a surface"
 * and in the "+" menu.
 */
import type { JSX } from "react";
import type { SidePaneTab } from "@hercule/client-core";
import { CrewIcon } from "../../icons/crew";
import { DiffIcon } from "../../icons/diff";
import { ExternalIcon } from "../../icons/external";

/** The icon of each kind of tab. Only the Subagents tab can be opened so far. */
export const SURFACE_ICONS: Readonly<Record<SidePaneTab["kind"], JSX.Element>> = {
  subagents: <CrewIcon size={14} />,
  changes: <DiffIcon size={14} />,
  entity: <ExternalIcon size={14} />,
};
