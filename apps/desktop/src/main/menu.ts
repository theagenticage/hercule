/**
 * The app's menu bar: the app menu, File, Edit, View, Go, Thread and Window,
 * and the MainMenu service, through which main changes it while the app runs.
 *
 * Main carries out none of the app's own items itself. It shows the window
 * and sends the page a menu command, or asks it to open a destination, and
 * the page acts on it.
 *
 * The packaged app's View menu holds only the sidebar's two faces, Toggle
 * Sidebar, Maximize Side Pane and Toggle Changes, so it has no page zoom and
 * no reload. In development, View adds Reload and Toggle Developer Tools.
 *
 * This module imports only Electron's types, and the layer takes Electron's
 * `Menu` as an argument, so unit tests can use the module without Electron.
 */
import type { Menu as ElectronMenu, MenuItemConstructorOptions } from "electron";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import type { Destination, GoMenuItem, HistoryStep, MenuCommand } from "../ipc/contract";
import { MENU_ACCELERATORS } from "../ipc/menu-accelerators";
import type { DesktopPlatform } from "../ipc/platform/desktop-platform";
import { AppSettings } from "./app-settings";
import { MainWindow } from "./main-window";
import { PLATFORM_BEHAVIOUR } from "./platform-behaviour";

/**
 * The name of the app menu where the platform does not name it. macOS names
 * the app menu itself, after the app, whatever label it has.
 */
const APP_MENU_LABEL = "Hercule";

/**
 * The shortcut of Toggle Developer Tools where the platform has no macOS
 * menu. Electron's role takes Ctrl+Shift+I there, which is also the shortcut
 * of Go > Inbox.
 */
const TOGGLE_DEVELOPER_TOOLS_ACCELERATOR = "F12";

/**
 * Builds the Edit menu: the items of Electron's `editMenu` role on macOS,
 * spelled out, except that Undo and Redo call `stepHistory` instead of the
 * roles' own. Substitutions and Speech are macOS's own, and `hasMacMenu`
 * false leaves them out.
 *
 * The roles ask Chromium to undo or redo, and Chromium relies on its own
 * edit history for that. An editor such as the message field keeps a history
 * of its own and handles some edits itself, such as a paste into an empty
 * field, so Chromium's history can be empty:
 *
 * - Chromium sends the page a `historyUndo` event only when it has an edit
 *   to undo. After a paste into an empty message field it has none, so the
 *   role's Undo does nothing.
 * - Chromium sends the page a `historyRedo` event only for an edit it
 *   undid itself. The message field undoes by itself, so the role's Redo
 *   does nothing.
 *
 * So the page steps instead: it asks the focused editor, and falls back to
 * the native step for a plain text field. With the keyboard, the editor
 * takes ⌘Z and ⇧⌘Z before the menu does, so the items matter when they are
 * chosen with the mouse.
 *
 * The items never show or focus the window, as the roles never did: they act
 * where the keyboard focus is, see `MainWindow.stepHistoryInFocusedContents`.
 */
const buildEditMenu = (
  stepHistory: (step: HistoryStep) => void,
  hasMacMenu: boolean,
): MenuItemConstructorOptions => {
  const macOnlyItems: Array<MenuItemConstructorOptions> = [
    { type: "separator" },
    {
      label: "Substitutions",
      submenu: [
        { role: "showSubstitutions" },
        { type: "separator" },
        { role: "toggleSmartQuotes" },
        { role: "toggleSmartDashes" },
        { role: "toggleTextReplacement" },
      ],
    },
    {
      label: "Speech",
      submenu: [{ role: "startSpeaking" }, { role: "stopSpeaking" }],
    },
  ];
  return {
    label: "Edit",
    submenu: [
      { label: "Undo", accelerator: MENU_ACCELERATORS.undo, click: () => stepHistory("undo") },
      { label: "Redo", accelerator: MENU_ACCELERATORS.redo, click: () => stepHistory("redo") },
      { type: "separator" },
      { role: "cut" },
      { role: "copy" },
      { role: "paste" },
      { role: "pasteAndMatchStyle" },
      { role: "delete" },
      { role: "selectAll" },
      ...(hasMacMenu ? macOnlyItems : []),
    ],
  };
};

/**
 * Builds the menu bar's template, for `Menu.buildFromTemplate`.
 *
 * - The app menu holds what Electron's own app menu holds: About, Services,
 *   Hide, Hide Others, Show All and Quit. Settings… (⌘,) sits under About,
 *   between separators, where macOS apps place it, and calls `openSettings`.
 *   Sign Out sits above Quit, between separators, and calls `signOut`.
 *   Where `hasMacMenu` is false, it is an ordinary menu named
 *   `APP_MENU_LABEL`, without Services, Hide, Hide Others and Show All: they
 *   are macOS's own.
 * - File holds New Thread, ⌘N, which calls `newThread`, and Close Window,
 *   ⌘W, where macOS users look for it. Closing the window hides it; the app
 *   keeps running. Where closing the window quits the app, the item is
 *   Electron's, labelled Close, and quits it too.
 * - View holds Work, ⌥⌘1, which calls `showOrchestrationFace`, and Threads,
 *   ⌥⌘2, which calls `showThreadsFace`: they switch the sidebar's face, as
 *   the first two tiles of the sidebar's rail do. They take ⌥⌘ because ⌘1 to
 *   ⌘9 already pick an item in Go. The page presses the rail's tiles on ⌥⌘1
 *   to ⌥⌘9 itself, and so stops these two items while the rail is drawn. Below
 *   a separator, Toggle Sidebar, ⌘B, calls `toggleSidebar`, which hides or
 *   shows the sidebar, Maximize Side Pane, ⌘⇧M, calls
 *   `toggleSidePaneMaximized`, which maximizes the open thread's side pane
 *   or returns it to the split, and Toggle Changes, ⌘⇧D, calls
 *   `toggleChanges`, which shows or hides the open thread's Changes tab.
 *   Maximize takes ⇧ because ⌘M is macOS's Minimize.
 *   `development` adds Reload and Toggle Developer Tools, under a separator.
 *   Where `hasMacMenu` is false, Toggle Developer Tools takes
 *   `TOGGLE_DEVELOPER_TOOLS_ACCELERATOR`.
 * - Go starts with Search…, ⌘K, which calls `openPalette`, and a separator.
 *   Then come Office, ⌘⇧O, which calls `openOffice`, then Inbox,
 *   ⌘⇧I, which calls `openInbox`, then Workflows, ⌘⇧W, which calls
 *   `openWorkflows`, because all three are places to go, as a thread is.
 *   Below a separator it lists `goItems`, the first nine the page sends,
 *   with ⌘1 to ⌘9, each with its title. Choosing one calls
 *   `openDestination` with its destination. With no item, one dimmed
 *   "No Threads" stands in for them.
 * - Thread holds Send, ⌘↵, which calls `send`. It is always enabled: main
 *   cannot tell whether the page has anything to send, and with nothing to
 *   send the page does nothing, as ⏎ in an empty field does.
 * - Edit holds what Electron's own Edit menu holds on macOS, except that
 *   Undo, ⌘Z, and Redo, ⇧⌘Z, call `stepHistory`, for the reason
 *   `buildEditMenu` gives, and that it has no Substitutions and Speech where
 *   `hasMacMenu` is false. Window is Electron's own.
 * - Settings…, Sign Out, New Thread, Work, Threads, Toggle Sidebar,
 *   Maximize Side Pane, Toggle Changes, Search…, Office, Inbox and Workflows
 *   are enabled only when
 *   `signedIn` is true. Only the shell
 *   carries them out, and the shell never shows while signed out, so they
 *   are dimmed then rather than doing nothing. Main knows only whether a
 *   login token is stored, so from the first run's account step to its end
 *   they stay enabled and do nothing.
 *
 * The app menu lists its items itself, because Electron's own app menu takes
 * no extra item. On macOS its role names it after the app.
 *
 * The page sees a key press before the menu does, and a page that handles
 * the press stops the menu's item. So ⌘1 to ⌘9 pick a project while the
 * project picker is open, and ⌘↵ in a message field sends once, from the
 * field.
 */
const buildMenuTemplate = (options: {
  readonly hasMacMenu: boolean;
  readonly development: boolean;
  readonly signedIn: boolean;
  readonly goItems: ReadonlyArray<GoMenuItem>;
  readonly signOut: () => void;
  readonly openPalette: () => void;
  readonly newThread: () => void;
  readonly openOffice: () => void;
  readonly openInbox: () => void;
  readonly openWorkflows: () => void;
  readonly showThreadsFace: () => void;
  readonly showOrchestrationFace: () => void;
  readonly toggleSidebar: () => void;
  readonly toggleSidePaneMaximized: () => void;
  readonly toggleChanges: () => void;
  readonly openSettings: () => void;
  readonly openDestination: (destination: Destination) => void;
  readonly send: () => void;
  readonly stepHistory: (step: HistoryStep) => void;
}): Array<MenuItemConstructorOptions> => {
  const macOnlyAppMenuItems: Array<MenuItemConstructorOptions> = [
    { role: "services" },
    { type: "separator" },
    { role: "hide" },
    { role: "hideOthers" },
    { role: "unhide" },
    { type: "separator" },
  ];
  const appMenuItems: Array<MenuItemConstructorOptions> = [
    { role: "about" },
    { type: "separator" },
    {
      label: "Settings…",
      accelerator: MENU_ACCELERATORS.openSettings,
      enabled: options.signedIn,
      click: options.openSettings,
    },
    { type: "separator" },
    ...(options.hasMacMenu ? macOnlyAppMenuItems : []),
    {
      id: "signOut",
      label: "Sign Out",
      enabled: options.signedIn,
      click: options.signOut,
    },
    { type: "separator" },
    { role: "quit" },
  ];
  // The `appMenu` role is for macOS only: elsewhere Electron gives it the
  // app's `name`, which is the package's, not the product's.
  const appMenu: MenuItemConstructorOptions = options.hasMacMenu
    ? { role: "appMenu", submenu: appMenuItems }
    : { label: APP_MENU_LABEL, submenu: appMenuItems };
  const developmentViewItems: Array<MenuItemConstructorOptions> = [
    { type: "separator" },
    { role: "reload" },
    options.hasMacMenu
      ? { role: "toggleDevTools" }
      : { role: "toggleDevTools", accelerator: TOGGLE_DEVELOPER_TOOLS_ACCELERATOR },
  ];
  return [
    appMenu,
    {
      label: "File",
      submenu: [
        {
          label: "New Thread",
          accelerator: MENU_ACCELERATORS.newThread,
          enabled: options.signedIn,
          click: options.newThread,
        },
        { type: "separator" },
        // The accelerator is the role's own; it is spelled out so that a test
        // can check it without Electron.
        { role: "close", accelerator: "CmdOrCtrl+W" },
      ],
    },
    buildEditMenu(options.stepHistory, options.hasMacMenu),
    {
      label: "View",
      submenu: [
        {
          label: "Work",
          accelerator: MENU_ACCELERATORS.showOrchestrationFace,
          enabled: options.signedIn,
          click: options.showOrchestrationFace,
        },
        {
          label: "Threads",
          accelerator: MENU_ACCELERATORS.showThreadsFace,
          enabled: options.signedIn,
          click: options.showThreadsFace,
        },
        { type: "separator" },
        {
          label: "Toggle Sidebar",
          accelerator: MENU_ACCELERATORS.toggleSidebar,
          enabled: options.signedIn,
          click: options.toggleSidebar,
        },
        {
          label: "Maximize Side Pane",
          accelerator: MENU_ACCELERATORS.toggleSidePaneMaximized,
          enabled: options.signedIn,
          click: options.toggleSidePaneMaximized,
        },
        {
          label: "Toggle Changes",
          accelerator: MENU_ACCELERATORS.toggleChanges,
          enabled: options.signedIn,
          click: options.toggleChanges,
        },
        ...(options.development ? developmentViewItems : []),
      ],
    },
    {
      label: "Go",
      submenu: [
        {
          label: "Search…",
          accelerator: MENU_ACCELERATORS.openPalette,
          enabled: options.signedIn,
          click: options.openPalette,
        },
        { type: "separator" },
        {
          label: "Office",
          accelerator: MENU_ACCELERATORS.openOffice,
          enabled: options.signedIn,
          click: options.openOffice,
        },
        {
          label: "Inbox",
          accelerator: MENU_ACCELERATORS.openInbox,
          enabled: options.signedIn,
          click: options.openInbox,
        },
        {
          label: "Workflows",
          accelerator: MENU_ACCELERATORS.openWorkflows,
          enabled: options.signedIn,
          click: options.openWorkflows,
        },
        { type: "separator" },
        ...(options.goItems.length === 0
          ? [{ label: "No Threads", enabled: false }]
          : options.goItems.map((item, index) => ({
              label: item.title,
              accelerator: `CmdOrCtrl+${String(index + 1)}`,
              click: () => options.openDestination(item.destination),
            }))),
      ],
    },
    {
      label: "Thread",
      submenu: [{ label: "Send", accelerator: MENU_ACCELERATORS.send, click: options.send }],
    },
    { role: "windowMenu" },
  ];
};

/** The app's menu bar, as main changes it while the app runs. */
export class MainMenu extends Context.Service<
  MainMenu,
  {
    /**
     * Enables Settings…, Sign Out, New Thread, View's Threads, Work, Toggle
     * Sidebar, Maximize Side Pane and Toggle Changes, Search…, Office, Inbox
     * and Workflows when `signedIn` is true. Otherwise
     * disables them and removes the Go menu's items, which the app can no
     * longer open.
     */
    readonly setSignedIn: (signedIn: boolean) => Effect.Effect<void>;

    /**
     * Replaces the items the Go menu lists, the first nine the page sends.
     * Does nothing while the user is signed out: a page that is still
     * leaving the shell may send its items after the user signed out.
     */
    readonly setGoItems: (items: ReadonlyArray<GoMenuItem>) => Effect.Effect<void>;
  }
>()("hercule/desktop/MainMenu") {}

/**
 * Builds the MainMenu service on Electron's `Menu`, for `platform`: it builds
 * the menu bar and makes it the app's. The items only a signed-in user can choose, such as
 * Sign Out, start enabled when a login token is stored, and Go lists no
 * item until the page sends its items.
 *
 * Choosing Settings…, Sign Out, New Thread, Threads, Work, Toggle
 * Sidebar, Maximize Side Pane, Toggle Changes, Search…, Office, Inbox, Workflows or
 * Send shows the
 * window and sends the page that menu command. Choosing an item in Go shows the window and asks
 * the page to open its destination. Choosing Undo or Redo shows no window,
 * see `MainWindow.stepHistoryInFocusedContents`. `development` adds Reload
 * and Toggle Developer Tools to the View menu.
 *
 * Each change builds the menu bar again, because macOS does not show a new
 * label on an item that is already built.
 *
 * The layer needs the window, which is built only once the app is ready, so
 * the menu is also made the app's only then, as Electron requires.
 */
export const makeMainMenuLayer = (
  Menu: Pick<typeof ElectronMenu, "buildFromTemplate" | "setApplicationMenu">,
  development: boolean,
  platform: DesktopPlatform,
): Layer.Layer<MainMenu, never, AppSettings | MainWindow> =>
  Layer.effect(MainMenu)(
    Effect.gen(function* () {
      const window = yield* MainWindow;
      const settings = yield* AppSettings;
      const runFork = yield* FiberSet.makeRuntime();
      /** Shows the window and sends the page `command`. */
      const sendMenuCommand = (command: MenuCommand): void => {
        runFork(window.showAndSend("menu.command", command));
      };
      // Read from the settings file, so that the items only a signed-in user
      // can choose are right in the first menu bar, while the page still
      // loads; the page's first token read sets it again. The waiting
      // notifications start signed out, for the reason
      // makeWaitingNotificationsLayer gives.
      let signedIn = (yield* settings.readEncryptedToken) !== null;
      let goItems: ReadonlyArray<GoMenuItem> = [];

      /** Builds the menu bar from the current state and makes it the app's. */
      const installMenuBar = (): void => {
        Menu.setApplicationMenu(
          Menu.buildFromTemplate(
            buildMenuTemplate({
              hasMacMenu: PLATFORM_BEHAVIOUR[platform].hasMacMenu,
              development,
              signedIn,
              goItems,
              signOut: () => sendMenuCommand("signOut"),
              openPalette: () => sendMenuCommand("openPalette"),
              newThread: () => sendMenuCommand("newThread"),
              openOffice: () => sendMenuCommand("openOffice"),
              openInbox: () => sendMenuCommand("openInbox"),
              openWorkflows: () => sendMenuCommand("openWorkflows"),
              showThreadsFace: () => sendMenuCommand("showThreadsFace"),
              showOrchestrationFace: () => sendMenuCommand("showOrchestrationFace"),
              toggleSidebar: () => sendMenuCommand("toggleSidebar"),
              toggleSidePaneMaximized: () => sendMenuCommand("toggleSidePaneMaximized"),
              toggleChanges: () => sendMenuCommand("toggleChanges"),
              openSettings: () => sendMenuCommand("openSettings"),
              send: () => sendMenuCommand("send"),
              stepHistory: (step) => runFork(window.stepHistoryInFocusedContents(step)),
              openDestination: (destination) =>
                runFork(window.showAndSend("destination.open", destination)),
            }),
          ),
        );
      };
      installMenuBar();

      return {
        setSignedIn: (next) =>
          Effect.sync(() => {
            signedIn = next;
            if (!next) goItems = [];
            installMenuBar();
          }),
        setGoItems: (items) =>
          Effect.sync(() => {
            if (!signedIn) return;
            goItems = items;
            installMenuBar();
          }),
      };
    }),
  );
