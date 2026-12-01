import type { JSX } from "react";
import { Link } from "@tanstack/react-router";
import type { SettingsSectionPath } from "../../app/last-settings-section";
import type { IconProps } from "../../icons/icon-frame";
import { AttentionDot } from "../attention-dot";
import { SELECTED_LINK_PROPS } from "../selected-link-props";

/** The text of the Connections row's dot, as its tooltip and its accessible name. */
export const CONNECTION_ATTENTION = "A Connection needs attention";

/**
 * The Machines section's route, or `null` while the section is not built.
 * Settings' Machines row leads here, so building the section turns it into a
 * link. The Hercule face's Fleet row opens the Fleet screen instead.
 */
export const MACHINES_SECTION: SettingsSectionPath | null = null;

/**
 * The Connections section's route, or `null` while the section is not built.
 * Both Settings' Connections row and the Hercule face's Connections row lead
 * here.
 */
export const CONNECTIONS_SECTION: SettingsSectionPath | null = "/settings/connections";

/**
 * Renders a row that leads to a Settings section, as the Settings list and
 * the Hercule face draw it.
 *
 * - With a `to`, the row is a link to the section, selected while the
 *   section is open.
 * - With `to` set to `null`, the section is not built yet, and the row is
 *   drawn but inert: it shows its hover state, does nothing when pressed, and
 *   carries `aria-disabled` and the tooltip "Not built yet". It is drawn so
 *   the list keeps the book's shape and does not change shape when the
 *   section is built.
 * - With an `attentionLabel`, the row ends in the red dot that shows
 *   something needs the user, and the label is the dot's tooltip and its
 *   accessible name.
 */
export function SettingsNavRow({
  label,
  Icon,
  to,
  attentionLabel,
}: {
  readonly label: string;
  readonly Icon: (props: IconProps) => JSX.Element;
  readonly to: SettingsSectionPath | null;
  readonly attentionLabel?: string | undefined;
}): JSX.Element {
  const content = (
    <>
      <Icon />
      <span>{label}</span>
      {attentionLabel !== undefined && <AttentionDot label={attentionLabel} />}
    </>
  );
  return to === null ? (
    <button type="button" className="nav-row" aria-disabled="true" title="Not built yet">
      {content}
    </button>
  ) : (
    <Link to={to} className="nav-row" activeProps={SELECTED_LINK_PROPS}>
      {content}
    </Link>
  );
}
