import type { JSX } from "react";
import type { SettingsSectionPath } from "../../app/last-settings-section";
import type { IconProps } from "../../icons/icon-frame";
import { BoundIcon } from "../../icons/bound";
import { CardIcon } from "../../icons/card";
import { ConnectionsIcon } from "../../icons/connections";
import { CpuIcon } from "../../icons/cpu";
import { CrewIcon } from "../../icons/crew";
import { FleetIcon } from "../../icons/fleet";
import { IdIcon } from "../../icons/id";
import { InboxIcon } from "../../icons/inbox";
import { KeyIcon } from "../../icons/key";
import { LinkIcon } from "../../icons/link";
import { PaletteIcon } from "../../icons/palette";
import { PuzzleIcon } from "../../icons/puzzle";
import { ShieldIcon } from "../../icons/shield";
import { SkillIcon } from "../../icons/skill";
import { SystemIcon } from "../../icons/system";
import { ThreadsIcon } from "../../icons/threads";
import { ToolsIcon } from "../../icons/tools";
import { UserIcon } from "../../icons/user";
import {
  CONNECTION_ATTENTION,
  CONNECTIONS_SECTION,
  MACHINES_SECTION,
  SettingsNavRow,
} from "./settings-nav-row";

/** One row of the Settings list. */
interface SettingsListRow {
  readonly label: string;
  readonly Icon: (props: IconProps) => JSX.Element;
  /** The section's route, or `null` while the section is not built: the row is drawn but inert. */
  readonly to: SettingsSectionPath | null;
  /** Whether the row carries the dot that shows a Connection needs attention. */
  readonly carriesConnectionDot?: true;
}

/**
 * The Settings list, in the book's groups and order (spec 17 §Settings, The
 * frame). Building a section means giving its row a `to`.
 */
const SETTINGS_GROUPS: ReadonlyArray<{
  readonly heading: string;
  readonly rows: ReadonlyArray<SettingsListRow>;
}> = [
  {
    heading: "You",
    rows: [
      { label: "Profile", Icon: UserIcon, to: "/settings/profile" },
      { label: "Appearance", Icon: PaletteIcon, to: "/settings/appearance" },
      { label: "Threads", Icon: ThreadsIcon, to: null },
      { label: "Signals", Icon: InboxIcon, to: "/settings/signals" },
      { label: "Thread card", Icon: CardIcon, to: "/settings/thread-card" },
    ],
  },
  {
    heading: "Crew",
    rows: [
      { label: "Assistants", Icon: CrewIcon, to: "/settings/assistants" },
      { label: "Triage", Icon: LinkIcon, to: "/settings/triage" },
      { label: "Skills", Icon: SkillIcon, to: "/settings/skills" },
      { label: "MCP servers", Icon: ToolsIcon, to: "/settings/mcp-servers" },
      {
        label: "Connections",
        Icon: ConnectionsIcon,
        to: CONNECTIONS_SECTION,
        carriesConnectionDot: true,
      },
      { label: "Providers", Icon: CpuIcon, to: "/settings/providers" },
      { label: "Machines", Icon: FleetIcon, to: MACHINES_SECTION },
    ],
  },
  {
    heading: "Safety",
    rows: [
      { label: "Identities", Icon: IdIcon, to: null },
      { label: "Permission profiles", Icon: ShieldIcon, to: "/settings/permission-profiles" },
      { label: "Secrets", Icon: KeyIcon, to: null },
      { label: "Bounds", Icon: BoundIcon, to: null },
    ],
  },
  {
    heading: "System",
    rows: [
      { label: "Plugins", Icon: PuzzleIcon, to: null },
      { label: "System", Icon: SystemIcon, to: "/settings/system" },
    ],
  },
];

/** The rows of the Settings list whose section is built, in the list's order, for what opens a section by name. */
export const BUILT_SETTINGS_ROWS: ReadonlyArray<
  SettingsListRow & { readonly to: SettingsSectionPath }
> = SETTINGS_GROUPS.flatMap((group) =>
  group.rows.flatMap((row) => (row.to === null ? [] : [{ ...row, to: row.to }])),
);

/**
 * Renders the Settings list beside a section's body: the book's four groups
 * of rows (spec 17 §Settings, The frame).
 *
 * - A built row is a link to its section; a row whose section is not built
 *   yet is drawn but inert (`SettingsNavRow`).
 * - The Connections row carries a red dot while `someConnectionNeedsAttention`
 *   is true, whether its section is built or not.
 */
export function SettingsList({
  someConnectionNeedsAttention,
}: {
  readonly someConnectionNeedsAttention: boolean;
}): JSX.Element {
  return (
    <nav className="set-nav" aria-label="Settings">
      {SETTINGS_GROUPS.map((group) => (
        <section key={group.heading} className="side-sec">
          <h3 className="side-h">
            <span>{group.heading}</span>
          </h3>
          {group.rows.map(({ label, Icon, to, carriesConnectionDot }) => (
            <SettingsNavRow
              key={label}
              label={label}
              Icon={Icon}
              to={to}
              attentionLabel={
                carriesConnectionDot === true && someConnectionNeedsAttention
                  ? CONNECTION_ATTENTION
                  : undefined
              }
            />
          ))}
        </section>
      ))}
    </nav>
  );
}
