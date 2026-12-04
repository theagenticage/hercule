import type { ComponentType } from "react";
import { RunGlyph, TaskGlyph, WorkflowGlyph, type MarkProps } from "@hercule/ui";

/** Which sidebar face a screen belongs to. */
export type Face = "threads" | "orchestration";

/** One item of the orchestration nav, or the hairline between its two halves. */
export interface NavItem {
  readonly to: string;
  readonly label: string;
  /** Set only on the entity items (Tasks, Runs, Workflows); the others have no glyph. */
  readonly glyph?: ComponentType<MarkProps>;
  /** Which count this item shows beside its label, when that count is above zero. */
  readonly count?: "checkin" | "notifications";
  /** True when the item opens a section of several screens, not a single screen. */
  readonly section?: boolean;
}

export const SEPARATOR = "separator" as const;

/** The items of the orchestration face, in their fixed order. */
export const ORCHESTRATION_NAV: readonly (NavItem | typeof SEPARATOR)[] = [
  { to: "/check-in", label: "Check-in", count: "checkin" },
  { to: "/tasks", label: "Tasks", glyph: TaskGlyph },
  { to: "/runs", label: "Runs", glyph: RunGlyph },
  { to: "/workflows", label: "Workflows", glyph: WorkflowGlyph },
  SEPARATOR,
  { to: "/fleet", label: "Fleet" },
  { to: "/connections", label: "Connections" },
  { to: "/notifications", label: "Notifications", count: "notifications" },
  { to: "/settings/profile", label: "Settings", section: true },
];

/**
 * The eleven Settings screens, in the order the screen lists them. Thread card
 * follows Threads, whose card it sets. MCP servers
 * follows Assistants, where the desktop app puts it after Skills: both are
 * controller state the crew works with, and the web app has no Skills screen.
 */
export const SETTINGS_NAV: readonly { readonly to: string; readonly label: string }[] = [
  { to: "/settings/profile", label: "Profile" },
  { to: "/settings/threads", label: "Threads" },
  { to: "/settings/thread-card", label: "Thread card" },
  { to: "/settings/assistants", label: "Assistants" },
  { to: "/settings/mcp-servers", label: "MCP servers" },
  { to: "/settings/identities", label: "Identities" },
  { to: "/settings/permission-profiles", label: "Permission profiles" },
  { to: "/settings/secrets", label: "Secrets" },
  { to: "/settings/bounds", label: "Bounds" },
  { to: "/settings/plugins", label: "Plugins" },
  { to: "/settings/system", label: "System" },
];

/**
 * Returns the sidebar face for a path. Sessions (`/`), All sessions
 * (`/sessions`), thread pages (`/threads/...`) and assistant conversations
 * (`/assistants/...`) show the threads face; every other path shows the
 * orchestration face. On those paths the user gets the threads face back with
 * the segmented switch.
 *
 * A conversation is opened from the threads face's Assistants group, so the
 * face stays put and the open assistant's row stays in view.
 */
export const chooseFaceForPath = (pathname: string): Face =>
  pathname === "/" ||
  pathname === "/sessions" ||
  pathname.startsWith("/threads/") ||
  pathname.startsWith("/assistants/")
    ? "threads"
    : "orchestration";
