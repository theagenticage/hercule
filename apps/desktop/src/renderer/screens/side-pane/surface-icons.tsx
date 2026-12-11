/**
 * The icon each kind of side pane tab shows, on its tab, in "Open a surface"
 * and in the "+" menu.
 */
import type { JSX } from "react";
import type { SidePaneTab } from "@hercule/client-core";
import type { EntityStatus } from "@hercule/contract";
import { CrewIcon } from "../../icons/crew";
import { DiffIcon } from "../../icons/diff";
import { ExternalIcon } from "../../icons/external";
import { PaletteIcon } from "../../icons/palette";
import { EntityStatusIcon } from "../desk/status-shape";

/** The icon of each kind of tab. */
export const SURFACE_ICONS: Readonly<Record<SidePaneTab["kind"], JSX.Element>> = {
  subagents: <CrewIcon size={14} />,
  changes: <DiffIcon size={14} />,
  entity: <ExternalIcon size={14} />,
  artifacts: <PaletteIcon size={14} />,
};

/**
 * Returns the icon `tab` shows: an Entity tab's entity's status, as
 * `statuses` holds it by entity id, and otherwise its kind's icon.
 */
export const renderTabIcon = (
  tab: SidePaneTab,
  statuses: ReadonlyMap<string, EntityStatus>,
): JSX.Element => {
  const status = tab.kind === "entity" ? statuses.get(tab.entityId) : undefined;
  return status === undefined ? (
    SURFACE_ICONS[tab.kind]
  ) : (
    <EntityStatusIcon status={status} size={14} />
  );
};
