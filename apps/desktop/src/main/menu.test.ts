import { beforeEach, describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import type { Menu as ElectronMenu, MenuItemConstructorOptions } from "electron";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { GoMenuItem } from "../ipc/contract";
import type { DesktopPlatform } from "../ipc/platform/desktop-platform";
import { MainMenu, makeMainMenuLayer } from "./menu";
import {
  makeFakeMainWindow,
  makeTemporarySettingsFile,
  type TemporarySettingsFile,
} from "./testing";

type MenuTemplate = Array<MenuItemConstructorOptions>;

/** Returns every role in a template, depth first. */
const listRoles = (items: MenuTemplate): Array<string> =>
  items.flatMap((item) => [
    ...(item.role === undefined ? [] : [item.role]),
    ...(Array.isArray(item.submenu) ? listRoles(item.submenu) : []),
  ]);

/**
 * Returns the items of the menu of `menuBar` labelled `name`, or with the
 * role `name` when it has no label, as the app menu has.
 */
const listMenuItems = (menuBar: MenuTemplate, name: string): MenuTemplate => {
  const submenu = menuBar.find((item) => (item.label ?? item.role) === name)?.submenu;
  if (!Array.isArray(submenu)) throw new Error(`the ${name} menu has no list of items`);
  return submenu;
};

/** Returns the item labelled `label` in the menu `name` of `menuBar`, if there is one. */
const findMenuItem = (menuBar: MenuTemplate, name: string, label: string) =>
  listMenuItems(menuBar, name).find((item) => item.label === label);

/**
 * Returns whether each item only a signed-in user can choose is enabled in
 * `menuBar`: Settings…, Sign Out, New Thread, View's Threads, Work, Toggle
 * Sidebar, Maximize Side Pane and Toggle Changes, Search…, Office, Inbox and
 * Workflows, in that order.
 */
const readSignedInItemsEnabled = (menuBar: MenuTemplate): Array<boolean | undefined> =>
  [
    findMenuItem(menuBar, "appMenu", "Settings…"),
    findMenuItem(menuBar, "appMenu", "Sign Out"),
    findMenuItem(menuBar, "File", "New Thread"),
    findMenuItem(menuBar, "View", "Threads"),
    findMenuItem(menuBar, "View", "Work"),
    findMenuItem(menuBar, "View", "Toggle Sidebar"),
    findMenuItem(menuBar, "View", "Maximize Side Pane"),
    findMenuItem(menuBar, "View", "Toggle Changes"),
    findMenuItem(menuBar, "Go", "Search…"),
    findMenuItem(menuBar, "Go", "Office"),
    findMenuItem(menuBar, "Go", "Inbox"),
    findMenuItem(menuBar, "Go", "Workflows"),
  ].map((item) => item?.enabled);

/** Chooses an item of the menu bar, as the user does, by its menu's name and its label. */
type ChooseMenuItem = (name: string, label: string) => Effect.Effect<void>;

/** What a run of the service left behind. */
interface MenuRun {
  /** The menu bar the app installed last. */
  readonly menuBar: MenuTemplate;
  /** Each call the menu made to the window, as the fake window records it. */
  readonly window: Array<string>;
}

const GO_ITEMS: ReadonlyArray<GoMenuItem> = [
  { destination: { kind: "thread", sessionId: "session-1" }, title: "Fix the login bug" },
  { destination: { kind: "thread", sessionId: "session-2" }, title: "Write the release notes" },
  { destination: { kind: "assistant", assistantId: "assistant-1" }, title: "Ada" },
];

/** The controller URL a settings file with a stored token names. */
const CONTROLLER_URL = "http://127.0.0.1:4937";

let settingsFile: TemporarySettingsFile;

beforeEach(() => {
  settingsFile = makeTemporarySettingsFile();
  return settingsFile.remove;
});

/**
 * Runs `use` against the service built on a fake of Electron's `Menu`, a fake
 * window and the temporary settings file, on macOS and in the packaged app
 * unless `platform` and `development` say otherwise. `use` receives the service and a function that
 * chooses an item of the menu bar installed last. Returns that menu bar and
 * the calls made to the window.
 */
const runWithMenu = async (
  use: (menu: MainMenu["Service"], choose: ChooseMenuItem) => Effect.Effect<unknown>,
  development = false,
  platform: DesktopPlatform = "mac",
): Promise<MenuRun> => {
  let menuBar: MenuTemplate = [];
  // The fake builds no menu: the template stands in for the menu it builds.
  const Menu = {
    buildFromTemplate: (template: MenuTemplate) => template as unknown as ElectronMenu,
    setApplicationMenu: (menu: ElectronMenu | null) => {
      menuBar = menu as unknown as MenuTemplate;
    },
  };
  // Electron passes a click the item, the focused window and the event; the
  // app's items read none of them.
  const choose: ChooseMenuItem = (name, label) =>
    Effect.sync(() => (findMenuItem(menuBar, name, label)?.click as () => void)());
  const window = makeFakeMainWindow();
  const layer = makeMainMenuLayer(Menu, development, platform).pipe(
    Layer.provide(Layer.mergeAll(settingsFile.layer, window.layer)),
  );
  await Effect.runPromise(
    Effect.provide(
      MainMenu.use((menu) => use(menu, choose)),
      layer,
    ),
  );
  return { menuBar, window: window.calls };
};

/**
 * Returns the menu bar the service installs at start, on macOS and in the
 * packaged app unless `development` and `platform` say otherwise.
 */
const readFirstMenuBar = async (
  development = false,
  platform: DesktopPlatform = "mac",
): Promise<MenuTemplate> => (await runWithMenu(() => Effect.void, development, platform)).menuBar;

describe("MainMenu", () => {
  it("builds menus in order with documented accelerators, Edit items, and no dev/zoom roles in packaged mode", async () => {
    const menuBar = await readFirstMenuBar();
    expect(menuBar.map((item) => item.label ?? item.role)).toEqual([
      "appMenu",
      "File",
      "Edit",
      "View",
      "Go",
      "Thread",
      "windowMenu",
    ]);
    expect(findMenuItem(menuBar, "Go", "No Threads")?.enabled).toBe(false);
    expect(findMenuItem(menuBar, "Thread", "Send")?.enabled).toBeUndefined();
    expect(findMenuItem(menuBar, "Edit", "Undo")?.role).toBeUndefined();
    expect(findMenuItem(menuBar, "Edit", "Redo")?.role).toBeUndefined();

    const bindings = [
      ["appMenu", "Settings…", "CmdOrCtrl+,"],
      ["File", "New Thread", "CmdOrCtrl+N"],
      ["File", "close", "CmdOrCtrl+W"],
      ["Edit", "Undo", "CmdOrCtrl+Z"],
      ["Edit", "Redo", "Shift+CmdOrCtrl+Z"],
      ["View", "Threads", "Alt+CmdOrCtrl+1"],
      ["View", "Work", "Alt+CmdOrCtrl+2"],
      ["View", "Toggle Sidebar", "CmdOrCtrl+B"],
      ["View", "Maximize Side Pane", "CmdOrCtrl+Shift+M"],
      ["View", "Toggle Changes", "CmdOrCtrl+Shift+D"],
      ["Go", "Search…", "CmdOrCtrl+K"],
      ["Go", "Office", "CmdOrCtrl+Shift+O"],
      ["Go", "Inbox", "CmdOrCtrl+Shift+I"],
      ["Go", "Workflows", "CmdOrCtrl+Shift+W"],
      ["Thread", "Send", "CmdOrCtrl+Enter"],
    ] as const;
    for (const [menu, name, accelerator] of bindings) {
      const item = listMenuItems(menuBar, menu).find(
        (entry) => (entry.label ?? entry.role) === name,
      );
      expect(item?.accelerator, `${menu} > ${name}`).toBe(accelerator);
    }

    const roles = listRoles(menuBar);
    for (const role of [
      "reload",
      "forceReload",
      "toggleDevTools",
      "viewMenu",
      "zoomIn",
      "resetZoom",
    ]) {
      expect(roles).not.toContain(role);
    }
  });

  it("enables signed-in items based on stored token and setSignedIn transitions", async () => {
    expect(readSignedInItemsEnabled(await readFirstMenuBar())).toEqual(Array(12).fill(false));

    writeFileSync(
      settingsFile.path,
      JSON.stringify({ controllerUrl: CONTROLLER_URL, token: "AAEC" }),
    );
    expect(readSignedInItemsEnabled(await readFirstMenuBar())).toEqual(Array(12).fill(true));

    const readEnabled = async (use: (menu: MainMenu["Service"]) => Effect.Effect<unknown>) =>
      readSignedInItemsEnabled((await runWithMenu(use)).menuBar);
    expect(await readEnabled((menu) => menu.setSignedIn(true))).toEqual(Array(12).fill(true));
    expect(
      await readEnabled((menu) => Effect.all([menu.setSignedIn(true), menu.setSignedIn(false)])),
    ).toEqual(Array(12).fill(false));
  });

  it("dispatches menu commands for appMenu, File, View, Go, and Thread items", async () => {
    const commands = [
      ["appMenu", "Settings…", "openSettings"],
      ["appMenu", "Sign Out", "signOut"],
      ["File", "New Thread", "newThread"],
      ["View", "Threads", "showThreadsFace"],
      ["View", "Work", "showOrchestrationFace"],
      ["View", "Toggle Sidebar", "toggleSidebar"],
      ["View", "Maximize Side Pane", "toggleSidePaneMaximized"],
      ["View", "Toggle Changes", "toggleChanges"],
      ["Go", "Search…", "openPalette"],
      ["Go", "Office", "openOffice"],
      ["Go", "Inbox", "openInbox"],
      ["Go", "Workflows", "openWorkflows"],
      ["Thread", "Send", "send"],
    ] as const;

    const { window } = await runWithMenu((menu, choose) =>
      Effect.all([menu.setSignedIn(true), ...commands.map(([m, label]) => choose(m, label))]),
    );
    expect(window).toEqual(commands.map(([, , cmd]) => `showAndSend menu.command "${cmd}"`));
  });

  it("populates Go items with ⌘1..N when signed in, opens destinations, and clears on sign-out", async () => {
    const { menuBar, window } = await runWithMenu((menu, choose) =>
      Effect.all([
        menu.setSignedIn(true),
        menu.setGoItems(GO_ITEMS),
        choose("Go", "Write the release notes"),
        choose("Go", "Ada"),
      ]),
    );
    expect(listMenuItems(menuBar, "Go").map((item) => [item.label, item.accelerator])).toEqual([
      ["Search…", "CmdOrCtrl+K"],
      [undefined, undefined],
      ["Office", "CmdOrCtrl+Shift+O"],
      ["Inbox", "CmdOrCtrl+Shift+I"],
      ["Workflows", "CmdOrCtrl+Shift+W"],
      [undefined, undefined],
      ["Fix the login bug", "CmdOrCtrl+1"],
      ["Write the release notes", "CmdOrCtrl+2"],
      ["Ada", "CmdOrCtrl+3"],
    ]);
    expect(window).toEqual([
      'showAndSend destination.open {"kind":"thread","sessionId":"session-2"}',
      'showAndSend destination.open {"kind":"assistant","assistantId":"assistant-1"}',
    ]);

    const afterSignOut = await runWithMenu((menu) =>
      Effect.all([
        menu.setSignedIn(true),
        menu.setGoItems(GO_ITEMS),
        menu.setSignedIn(false),
        menu.setGoItems(GO_ITEMS),
      ]),
    );
    expect(listMenuItems(afterSignOut.menuBar, "Go").map((item) => item.label)).toEqual([
      "Search…",
      undefined,
      "Office",
      "Inbox",
      "Workflows",
      undefined,
      "No Threads",
    ]);
  });

  it("steps history in focused contents for Undo/Redo without showing the window", async () => {
    const { window } = await runWithMenu((_menu, choose) =>
      Effect.all([choose("Edit", "Undo"), choose("Edit", "Redo")]),
    );
    expect(window).toEqual([
      "stepHistoryInFocusedContents undo",
      "stepHistoryInFocusedContents redo",
    ]);
  });

  it("adds Reload and Toggle Developer Tools to View in development", async () => {
    const items = listMenuItems(await readFirstMenuBar(true), "View");
    expect(items.map((item) => item.label ?? item.role ?? item.type)).toEqual([
      "Threads",
      "Work",
      "separator",
      "Toggle Sidebar",
      "Maximize Side Pane",
      "Toggle Changes",
      "separator",
      "reload",
      "toggleDevTools",
    ]);
  });
});

describe("MainMenu on Linux", () => {
  /** Returns the roles and labels of the items of `items`, with a submenu's own inside a list. */
  const describeItems = (items: MenuTemplate): Array<unknown> =>
    items.map((item) =>
      Array.isArray(item.submenu)
        ? [item.label, describeItems(item.submenu)]
        : (item.role ?? item.label ?? item.type),
    );

  it("uses named Hercule app menu, omits macOS-only Edit submenus, and keeps commands working", async () => {
    const { menuBar, window } = await runWithMenu(
      (menu, choose) =>
        Effect.all([
          menu.setSignedIn(true),
          choose("Hercule", "Settings…"),
          choose("Hercule", "Sign Out"),
        ]),
      false,
      "linux",
    );
    expect(menuBar.map((item) => item.label ?? item.role)).toEqual([
      "Hercule",
      "File",
      "Edit",
      "View",
      "Go",
      "Thread",
      "windowMenu",
    ]);
    expect(describeItems(listMenuItems(menuBar, "Hercule"))).toEqual([
      "about",
      "separator",
      "Settings…",
      "separator",
      "Sign Out",
      "separator",
      "quit",
    ]);
    expect(describeItems(listMenuItems(menuBar, "Edit"))).toEqual([
      "Undo",
      "Redo",
      "separator",
      "cut",
      "copy",
      "paste",
      "pasteAndMatchStyle",
      "delete",
      "selectAll",
    ]);
    expect(window).toEqual([
      'showAndSend menu.command "openSettings"',
      'showAndSend menu.command "signOut"',
    ]);
  });

  it("moves Toggle Developer Tools off Ctrl+Shift+I (which Go > Inbox takes) in development", async () => {
    const menuBar = await readFirstMenuBar(true, "linux");
    const toggle = listMenuItems(menuBar, "View").find((item) => item.role === "toggleDevTools");
    const inbox = findMenuItem(menuBar, "Go", "Inbox");
    expect([toggle?.accelerator, inbox?.accelerator]).toEqual(["F12", "CmdOrCtrl+Shift+I"]);
  });
});
