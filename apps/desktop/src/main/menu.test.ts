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
  it("has the app menu, File, Edit, View, Go, Thread and Window, in that order", async () => {
    expect((await readFirstMenuBar()).map((item) => item.label ?? item.role)).toEqual([
      "appMenu",
      "File",
      "Edit",
      "View",
      "Go",
      "Thread",
      "windowMenu",
    ]);
  });

  it("holds About, Settings…, Services, Hide, Hide Others, Show All, Sign Out and Quit in the app menu", async () => {
    expect(
      listMenuItems(await readFirstMenuBar(), "appMenu").flatMap(
        (item) => item.role ?? item.label ?? [],
      ),
    ).toEqual([
      "about",
      "Settings…",
      "services",
      "hide",
      "hideOthers",
      "unhide",
      "Sign Out",
      "quit",
    ]);
  });

  it("puts Settings… with ⌘, under About, between separators, in the app menu", async () => {
    const items = listMenuItems(await readFirstMenuBar(), "appMenu");
    expect(
      items.slice(0, 5).map((item) => [item.role ?? item.label ?? item.type, item.accelerator]),
    ).toEqual([
      ["about", undefined],
      ["separator", undefined],
      ["Settings…", "CmdOrCtrl+,"],
      ["separator", undefined],
      ["services", undefined],
    ]);
  });

  it("shows the window and sends the page openSettings when Settings… is chosen", async () => {
    const { window } = await runWithMenu((menu, choose) =>
      Effect.all([menu.setSignedIn(true), choose("appMenu", "Settings…")]),
    );
    expect(window).toEqual(['showAndSend menu.command "openSettings"']);
  });

  it("puts Sign Out above Quit, between separators, in the app menu", async () => {
    const items = listMenuItems(await readFirstMenuBar(), "appMenu");
    const signOut = items.findIndex((item) => item.label === "Sign Out");
    expect(items.slice(signOut - 1, signOut + 3).map((item) => item.type ?? item.role)).toEqual([
      "separator",
      undefined,
      "separator",
      "quit",
    ]);
  });

  it.each([
    [
      "enabled when a login token is stored",
      { controllerUrl: CONTROLLER_URL, token: "AAEC" },
      [true, true, true, true, true, true, true, true, true, true, true, true],
    ],
    [
      "disabled when none is stored",
      null,
      [false, false, false, false, false, false, false, false, false, false, false, false],
    ],
  ])(
    "starts with Settings…, Sign Out, New Thread, Threads, Work, Toggle Sidebar, Maximize Side Pane, Toggle Changes, Search…, Office, Inbox and Workflows %s",
    async (_case, settings, enabled) => {
      if (settings !== null) writeFileSync(settingsFile.path, JSON.stringify(settings));
      expect(readSignedInItemsEnabled(await readFirstMenuBar())).toEqual(enabled);
    },
  );

  it("enables Settings…, Sign Out, New Thread, Threads, Work, Toggle Sidebar, Maximize Side Pane, Toggle Changes, Search…, Office, Inbox and Workflows when the user signs in, and disables them when the user signs out", async () => {
    const readEnabled = async (use: (menu: MainMenu["Service"]) => Effect.Effect<unknown>) =>
      readSignedInItemsEnabled((await runWithMenu(use)).menuBar);
    expect(await readEnabled((menu) => menu.setSignedIn(true))).toEqual(Array(12).fill(true));
    expect(
      await readEnabled((menu) => Effect.all([menu.setSignedIn(true), menu.setSignedIn(false)])),
    ).toEqual(Array(12).fill(false));
  });

  it("shows the window and sends the page signOut when Sign Out is chosen", async () => {
    const { window } = await runWithMenu((menu, choose) =>
      Effect.all([menu.setSignedIn(true), choose("appMenu", "Sign Out")]),
    );
    expect(window).toEqual(['showAndSend menu.command "signOut"']);
  });

  it("has New Thread with ⌘N, then Close Window with ⌘W, in File", async () => {
    const items = listMenuItems(await readFirstMenuBar(), "File");
    expect(items.map((item) => [item.label ?? item.role ?? item.type, item.accelerator])).toEqual([
      ["New Thread", "CmdOrCtrl+N"],
      ["separator", undefined],
      ["close", "CmdOrCtrl+W"],
    ]);
  });

  it("shows the window and sends the page newThread when New Thread is chosen", async () => {
    const { window } = await runWithMenu((menu, choose) =>
      Effect.all([menu.setSignedIn(true), choose("File", "New Thread")]),
    );
    expect(window).toEqual(['showAndSend menu.command "newThread"']);
  });

  it("has Threads with ⌥⌘1, Work with ⌥⌘2, then a separator, Toggle Sidebar with ⌘B, Maximize Side Pane with ⌘⇧M and Toggle Changes with ⌘⇧D, in View", async () => {
    const items = listMenuItems(await readFirstMenuBar(), "View");
    expect(items.map((item) => [item.label ?? item.role ?? item.type, item.accelerator])).toEqual([
      ["Threads", "Alt+CmdOrCtrl+1"],
      ["Work", "Alt+CmdOrCtrl+2"],
      ["separator", undefined],
      ["Toggle Sidebar", "CmdOrCtrl+B"],
      ["Maximize Side Pane", "CmdOrCtrl+Shift+M"],
      ["Toggle Changes", "CmdOrCtrl+Shift+D"],
    ]);
  });

  it.each([
    ["Threads", "showThreadsFace"],
    ["Work", "showOrchestrationFace"],
    ["Toggle Sidebar", "toggleSidebar"],
    ["Maximize Side Pane", "toggleSidePaneMaximized"],
    ["Toggle Changes", "toggleChanges"],
  ])(
    "shows the window and sends the page its command when %s is chosen",
    async (label, command) => {
      const { window } = await runWithMenu((menu, choose) =>
        Effect.all([menu.setSignedIn(true), choose("View", label)]),
      );
      expect(window).toEqual([`showAndSend menu.command "${command}"`]);
    },
  );

  it("holds Search… with ⌘K, a separator, Office with ⌘⇧O, Inbox with ⌘⇧I, Workflows with ⌘⇧W, then a separator and one dimmed No Threads, in Go at start", async () => {
    const items = listMenuItems(await readFirstMenuBar(), "Go");
    expect(items.map((item) => [item.label ?? item.type, item.accelerator, item.enabled])).toEqual([
      ["Search…", "CmdOrCtrl+K", false],
      ["separator", undefined, undefined],
      ["Office", "CmdOrCtrl+Shift+O", false],
      ["Inbox", "CmdOrCtrl+Shift+I", false],
      ["Workflows", "CmdOrCtrl+Shift+W", false],
      ["separator", undefined, undefined],
      ["No Threads", undefined, false],
    ]);
  });

  it.each([
    ["Search…", "openPalette"],
    ["Office", "openOffice"],
    ["Inbox", "openInbox"],
    ["Workflows", "openWorkflows"],
  ])(
    "shows the window and sends the page its command when %s is chosen",
    async (label, command) => {
      const { window } = await runWithMenu((menu, choose) =>
        Effect.all([menu.setSignedIn(true), choose("Go", label)]),
      );
      expect(window).toEqual([`showAndSend menu.command "${command}"`]);
    },
  );

  it("lists the items the page sends in Go, with ⌘1, ⌘2 and on, while the user is signed in", async () => {
    const { menuBar } = await runWithMenu((menu) =>
      Effect.all([menu.setSignedIn(true), menu.setGoItems(GO_ITEMS)]),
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
  });

  it("shows the window and asks the page to open the item's destination when an item in Go is chosen", async () => {
    const { window } = await runWithMenu((menu, choose) =>
      Effect.all([
        menu.setSignedIn(true),
        menu.setGoItems(GO_ITEMS),
        choose("Go", "Write the release notes"),
        choose("Go", "Ada"),
      ]),
    );
    expect(window).toEqual([
      'showAndSend destination.open {"kind":"thread","sessionId":"session-2"}',
      'showAndSend destination.open {"kind":"assistant","assistantId":"assistant-1"}',
    ]);
  });

  it("empties Go when the user signs out, and ignores the items the page sends after", async () => {
    const { menuBar } = await runWithMenu((menu) =>
      Effect.all([
        menu.setSignedIn(true),
        menu.setGoItems(GO_ITEMS),
        menu.setSignedIn(false),
        menu.setGoItems(GO_ITEMS),
      ]),
    );
    expect(listMenuItems(menuBar, "Go").map((item) => item.label)).toEqual([
      "Search…",
      undefined,
      "Office",
      "Inbox",
      "Workflows",
      undefined,
      "No Threads",
    ]);
  });

  it("has Send with ⌘↵ in Thread, always enabled", async () => {
    const items = listMenuItems(await readFirstMenuBar(), "Thread");
    expect(items.map((item) => [item.label, item.accelerator, item.enabled])).toEqual([
      ["Send", "CmdOrCtrl+Enter", undefined],
    ]);
  });

  it("shows the window and sends the page send when Send is chosen", async () => {
    const { window } = await runWithMenu((_menu, choose) => choose("Thread", "Send"));
    expect(window).toEqual(['showAndSend menu.command "send"']);
  });

  it("holds the items of Electron's Edit menu on macOS, with its own Undo and Redo", async () => {
    const describeItems = (items: MenuTemplate): Array<unknown> =>
      items.map((item) =>
        Array.isArray(item.submenu)
          ? [item.label, describeItems(item.submenu)]
          : (item.role ?? item.label ?? item.type),
      );
    expect(describeItems(listMenuItems(await readFirstMenuBar(), "Edit"))).toEqual([
      "Undo",
      "Redo",
      "separator",
      "cut",
      "copy",
      "paste",
      "pasteAndMatchStyle",
      "delete",
      "selectAll",
      "separator",
      [
        "Substitutions",
        [
          "showSubstitutions",
          "separator",
          "toggleSmartQuotes",
          "toggleSmartDashes",
          "toggleTextReplacement",
        ],
      ],
      ["Speech", ["startSpeaking", "stopSpeaking"]],
    ]);
  });

  it("has Undo with ⌘Z and Redo with ⇧⌘Z in Edit, with no role, so that the page steps", async () => {
    const menuBar = await readFirstMenuBar();
    const undo = findMenuItem(menuBar, "Edit", "Undo");
    const redo = findMenuItem(menuBar, "Edit", "Redo");
    expect([undo?.accelerator, undo?.role]).toEqual(["CmdOrCtrl+Z", undefined]);
    expect([redo?.accelerator, redo?.role]).toEqual(["Shift+CmdOrCtrl+Z", undefined]);
  });

  it.each(["Undo", "Redo"])(
    "steps the history of the focused contents when %s is chosen, and shows no window",
    async (label) => {
      const { window } = await runWithMenu((_menu, choose) => choose("Edit", label));
      expect(window).toEqual([`stepHistoryInFocusedContents ${label.toLowerCase()}`]);
    },
  );

  it("has no reload, developer tools or zoom in the packaged app", async () => {
    const roles = listRoles(await readFirstMenuBar());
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

  it("adds Reload and Toggle Developer Tools to View, under a separator, in development", async () => {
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

  it("names the app menu itself, instead of using the role that only macOS names", async () => {
    const menuBar = await readFirstMenuBar(false, "linux");
    expect(menuBar.map((item) => item.label ?? item.role)).toEqual([
      "Hercule",
      "File",
      "Edit",
      "View",
      "Go",
      "Thread",
      "windowMenu",
    ]);
  });

  it("leaves Services, Hide, Hide Others and Show All out of the app menu, and keeps Settings…, Sign Out and Quit", async () => {
    expect(describeItems(listMenuItems(await readFirstMenuBar(false, "linux"), "Hercule"))).toEqual(
      ["about", "separator", "Settings…", "separator", "Sign Out", "separator", "quit"],
    );
  });

  it("leaves Substitutions and Speech out of Edit", async () => {
    expect(describeItems(listMenuItems(await readFirstMenuBar(false, "linux"), "Edit"))).toEqual([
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
  });

  it("keeps Settings… and Sign Out working", async () => {
    const { window } = await runWithMenu(
      (menu, choose) =>
        Effect.all([
          menu.setSignedIn(true),
          choose("Hercule", "Settings…"),
          choose("Hercule", "Sign Out"),
        ]),
      false,
      "linux",
    );
    expect(window).toEqual([
      'showAndSend menu.command "openSettings"',
      'showAndSend menu.command "signOut"',
    ]);
  });

  it("moves Toggle Developer Tools off Ctrl+Shift+I, which Go > Inbox takes, in development", async () => {
    const menuBar = await readFirstMenuBar(true, "linux");
    const toggle = listMenuItems(menuBar, "View").find((item) => item.role === "toggleDevTools");
    const inbox = findMenuItem(menuBar, "Go", "Inbox");
    expect([toggle?.accelerator, inbox?.accelerator]).toEqual(["F12", "CmdOrCtrl+Shift+I"]);
  });
});
