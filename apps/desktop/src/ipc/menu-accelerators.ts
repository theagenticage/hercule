/**
 * The shortcut of each menu command that has one, and how a shortcut reads
 * on screen. Main builds the menu's items from `MENU_ACCELERATORS`, and the
 * renderer shows the same shortcuts, so a shortcut is declared once.
 *
 * The file imports only the contract's and the platform's types, so the
 * renderer loads no Effect with it.
 */
import type { MenuCommand } from "./contract";
import type { DesktopPlatform } from "./platform/desktop-platform";

/**
 * The Electron accelerator of each menu command that has a shortcut. Sign
 * Out has none. A menu item outside this table, such as Close Window or a
 * thread in Go, has its accelerator in `main/menu.ts`.
 */
export const MENU_ACCELERATORS = {
  openPalette: "CmdOrCtrl+K",
  newThread: "CmdOrCtrl+N",
  openOffice: "CmdOrCtrl+Shift+O",
  openInbox: "CmdOrCtrl+Shift+I",
  openWorkflows: "CmdOrCtrl+Shift+W",
  openSettings: "CmdOrCtrl+,",
  send: "CmdOrCtrl+Enter",
  undo: "CmdOrCtrl+Z",
  redo: "Shift+CmdOrCtrl+Z",
  showThreadsFace: "Alt+CmdOrCtrl+2",
  showOrchestrationFace: "Alt+CmdOrCtrl+1",
  toggleSidebar: "CmdOrCtrl+B",
  toggleSidePaneMaximized: "CmdOrCtrl+Shift+M",
  toggleChanges: "CmdOrCtrl+Shift+D",
} as const satisfies Partial<Record<MenuCommand, string>>;

/**
 * Returns the accelerator of the sidebar rail's tile at `position`, counted
 * from 0 down the rail: ⌥⌘1 to ⌥⌘9 (Ctrl+Alt on Linux) for its first nine
 * tiles, or `null` past them. Work is first and Threads second, so they match
 * `showOrchestrationFace` and `showThreadsFace`.
 */
export const railAccelerator = (position: number): string | null =>
  position < 9 ? `Alt+CmdOrCtrl+${String(position + 1)}` : null;

/** The keys a Mac writes as a glyph rather than as their name. */
const MAC_KEY_LABELS: Readonly<Record<string, string>> = { Enter: "↵", Plus: "+", "-": "−" };

/**
 * Returns how `accelerator` reads on `platform`. A Mac writes the modifiers
 * as glyphs in the order its own menus use, ⌃⌥⇧⌘, then the key: `⌥⌘1`,
 * `⌘↵`. Linux spells them out, joined by "+": `Ctrl+Alt+1`. The primary
 * modifier, `CmdOrCtrl`, is ⌘ on a Mac and Ctrl on Linux. `accelerator`
 * uses the modifiers `CmdOrCtrl`, `Alt` and `Shift`, in any order. Its key
 * `Plus` reads "+" on both, and `-` reads as the minus sign "−" on a Mac, as
 * a Mac's own menus write it: `⌘−`, `Ctrl+-`.
 */
export const formatAccelerator = (accelerator: string, platform: DesktopPlatform): string => {
  const parts = accelerator.split("+");
  const key = parts.pop()!;
  const has = (modifier: string): boolean => parts.includes(modifier);
  if (platform === "mac") {
    const keyLabel = MAC_KEY_LABELS[key] ?? key.toUpperCase();
    return `${has("Alt") ? "⌥" : ""}${has("Shift") ? "⇧" : ""}${has("CmdOrCtrl") ? "⌘" : ""}${keyLabel}`;
  }
  const keyLabel = key === "Plus" ? "+" : key.length === 1 ? key.toUpperCase() : key;
  return [
    ...(has("CmdOrCtrl") ? ["Ctrl"] : []),
    ...(has("Alt") ? ["Alt"] : []),
    ...(has("Shift") ? ["Shift"] : []),
    keyLabel,
  ].join("+");
};
