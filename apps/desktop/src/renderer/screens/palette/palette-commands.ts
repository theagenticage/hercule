/**
 * The command palette's commands: one table, built from what the shell can
 * do. A command never repeats the logic of the thing it does: it calls the
 * shell's own action, such as opening the project picker, navigating, saving
 * the appearance or marking a thread done.
 */
import type { JSX } from "react";
import type { useNavigate } from "@tanstack/react-router";
import type { GroupRow } from "@hercule/client-core";
import { MENU_ACCELERATORS } from "../../../ipc/menu-accelerators";
import { THEMES, type Theme } from "../../../ipc/appearance";
import type { SettingsSectionPath } from "../../app/last-settings-section";
import { CheckIcon } from "../../icons/check";
import { ComposeIcon } from "../../icons/compose";
import { DiscussionsIcon } from "../../icons/discussions";
import { FleetIcon } from "../../icons/fleet";
import type { IconProps } from "../../icons/icon-frame";
import { InboxIcon } from "../../icons/inbox";
import { OfficeIcon } from "../../icons/office";
import { PaletteIcon } from "../../icons/palette";
import { SidebarIcon } from "../../icons/sidebar";
import { SlidersIcon } from "../../icons/sliders";
import { TasksIcon } from "../../icons/tasks";
import { UndoIcon } from "../../icons/undo";
import { WikiIcon } from "../../icons/wiki";
import { WorkflowsIcon } from "../../icons/workflows";
import { THEME_NAMES } from "../settings/appearance/theme-names";

/** A command of the palette. */
export interface PaletteCommand {
  readonly key: string;
  readonly title: string;
  /** Other words that find the command. */
  readonly keywords?: readonly string[];
  /** The menu command whose shortcut the row shows. The menu owns the shortcut; the palette only displays it. */
  readonly shortcut?: keyof typeof MENU_ACCELERATORS;
  /** Whether the command is listed while the query is empty. */
  readonly suggested?: boolean;
  /** The row's icon, when one is obvious. */
  readonly Icon?: (props: IconProps) => JSX.Element;
  readonly run: () => void;
}

/** What the commands act on. */
export interface PaletteCommandContext {
  readonly navigate: ReturnType<typeof useNavigate>;
  readonly openNewThread: () => void;
  readonly toggleSidebar: () => void;
  /** Saves `theme` as the theme in use, and stops following the system, as the Appearance page does. */
  readonly saveTheme: (theme: Theme) => void;
  /**
   * The open thread's row and the shell's Done moves, or `null` when no
   * thread with a row is open. `row` is the row as it was when the palette
   * opened, and decides which command is listed. `readRow` returns the row as
   * it is when the command runs, or `undefined` when the thread has no row
   * any more, so a command acts only while it still applies.
   */
  readonly openThread: {
    readonly row: GroupRow;
    readonly readRow: () => GroupRow | undefined;
    readonly markDone: (sessionIds: readonly string[]) => void;
    readonly reopen: (sessionIds: readonly string[]) => void;
  } | null;
}

/** The Settings sections the palette opens, with the names the Settings list shows. */
const SETTINGS_SECTIONS: ReadonlyArray<{
  readonly label: string;
  readonly to: SettingsSectionPath;
}> = [
  { label: "Appearance", to: "/settings/appearance" },
  { label: "Providers", to: "/settings/providers" },
  { label: "Connections", to: "/settings/connections" },
  { label: "Profile", to: "/settings/profile" },
  { label: "MCP servers", to: "/settings/mcp-servers" },
  { label: "Skills", to: "/settings/skills" },
  { label: "Assistants", to: "/settings/assistants" },
  { label: "Permission profiles", to: "/settings/permission-profiles" },
  { label: "Signals", to: "/settings/signals" },
  { label: "System", to: "/settings/system" },
  { label: "Thread card", to: "/settings/thread-card" },
];

/**
 * Returns the palette's commands for `context`, in the order the palette
 * lists them while the query is empty and for `>`. The commands that need a
 * thread are there only while one is open.
 */
export const buildPaletteCommands = (context: PaletteCommandContext): PaletteCommand[] => {
  const { navigate, openThread } = context;
  const go = (
    key: string,
    title: string,
    to:
      | "/inbox"
      | "/work"
      | "/office"
      | "/workflows"
      | "/fleet"
      | "/discussions"
      | "/wiki"
      | "/settings",
    extra: Pick<PaletteCommand, "keywords" | "shortcut" | "suggested" | "Icon"> = {},
  ): PaletteCommand => ({
    key,
    title,
    ...extra,
    run: () => {
      void navigate({ to });
    },
  });
  return [
    ...(openThread === null
      ? []
      : [
          openThread.row.doneIds.length > 0
            ? {
                key: "mark-done",
                title: "Mark done",
                suggested: true,
                Icon: CheckIcon,
                run: () => {
                  // Only threads the palette showed, so a sibling added since never joins.
                  const live = openThread.readRow();
                  const ids =
                    live === undefined
                      ? []
                      : openThread.row.doneIds.filter((id) => live.doneIds.includes(id));
                  if (ids.length > 0) openThread.markDone(ids);
                },
              }
            : {
                key: "reopen",
                title: "Reopen",
                suggested: true,
                Icon: UndoIcon,
                run: () => {
                  const live = openThread.readRow();
                  const ids =
                    live === undefined || live.doneIds.length > 0
                      ? []
                      : openThread.row.threadIds.filter((id) => live.threadIds.includes(id));
                  if (ids.length > 0) openThread.reopen(ids);
                },
              },
        ]),
    {
      key: "new-thread",
      title: "New thread",
      shortcut: "newThread",
      suggested: true,
      Icon: ComposeIcon,
      run: context.openNewThread,
    },
    go("go-inbox", "Go to Inbox", "/inbox", {
      shortcut: "openInbox",
      suggested: true,
      Icon: InboxIcon,
    }),
    go("go-work", "Go to Work", "/work", { suggested: true, Icon: TasksIcon }),
    go("go-office", "Go to Office", "/office", { shortcut: "openOffice", Icon: OfficeIcon }),
    go("go-workflows", "Go to Workflows", "/workflows", {
      shortcut: "openWorkflows",
      Icon: WorkflowsIcon,
    }),
    go("go-machines", "Go to Machines", "/fleet", {
      keywords: ["fleet", "runners"],
      Icon: FleetIcon,
    }),
    go("go-discussions", "Go to Discussions", "/discussions", { Icon: DiscussionsIcon }),
    go("go-wiki", "Go to Wiki", "/wiki", { Icon: WikiIcon }),
    go("go-settings", "Go to Settings", "/settings", {
      keywords: ["preferences"],
      shortcut: "openSettings",
      Icon: SlidersIcon,
    }),
    ...SETTINGS_SECTIONS.map(({ label, to }): PaletteCommand => ({
      key: `settings:${to}`,
      title: `Settings: ${label}`,
      keywords: ["preferences"],
      run: () => {
        void navigate({ to });
      },
    })),
    ...THEMES.map((theme): PaletteCommand => ({
      key: `theme:${theme}`,
      title: `Theme: ${THEME_NAMES[theme]}`,
      keywords: ["theme", "appearance", "colour"],
      Icon: PaletteIcon,
      run: () => {
        context.saveTheme(theme);
      },
    })),
    {
      key: "toggle-sidebar",
      title: "Toggle sidebar",
      keywords: ["hide show"],
      shortcut: "toggleSidebar",
      Icon: SidebarIcon,
      run: context.toggleSidebar,
    },
  ];
};
