/**
 * The IPC contract: every channel between the renderer and main, in Effect
 * Schema. Spec 17 (§The IPC contract) lists the channels; a new channel is one
 * more entry in one of the two tables here, added in the same change as its
 * row in that table.
 *
 * - A renderer-to-main channel has a request and a response. Main decodes
 *   every request against this contract before it answers.
 * - A main-to-renderer channel has a payload and no response. Main encodes
 *   every payload against this contract before it sends it.
 * - The preload exposes one function per channel, typed by `./bridge.ts`. It
 *   imports only this file's types, so it loads no Effect at run time, and it
 *   passes requests, responses and payloads through in their encoded form.
 *
 * How a channel reports that something went wrong:
 *
 * - An outcome the user can cause, such as typing an address where no
 *   controller answers, is part of the response, as a union of `_tag`ged
 *   structs. It cannot be a typed rejection: `contextBridge` copies only an
 *   Error's message to the page.
 * - A refusal means the renderer broke the contract. Main refuses a message
 *   from a sender other than the app's main frame, a request that does not
 *   decode, and a request that makes no sense in main's current state. Main
 *   logs the refusal once and replies with its reason, and the bridge function
 *   rejects with an Error that carries the reason. The renderer treats a
 *   refusal as a bug and never shows it to the user.
 * - A defect, a bug in main, makes the bridge function reject too, and
 *   Electron logs it.
 */
import { Schema } from "effect";
import type * as ClientCore from "@hercule/client-core";
import { IDENTITY_PORT, IDENTITY_PORT_COUNT } from "@hercule/contract";
import { DAY_THEMES, NIGHT_THEMES, TEXT_SIZE_STEPS, THEMES } from "./appearance";
import { isHttpUrl } from "./http-url";

/**
 * An IPC channel the renderer calls and main answers: the renderer sends one
 * request and waits for one response.
 */
export interface RendererToMainIpcChannel {
  /**
   * The request's schema. A channel that needs no request uses
   * `Schema.Undefined`, never `Schema.Void`, which accepts any value.
   */
  readonly request: Schema.Top;
  /**
   * The response's schema. A channel that returns nothing uses `Schema.Void`:
   * main encodes its own response, so accepting any value costs nothing, and
   * the bridge function returns `Promise<void>`.
   */
  readonly response: Schema.Top;
  /**
   * Set on a channel the renderer calls synchronously: the page waits, with
   * nothing painted, until main answers. `appearance.read` is one: the page
   * must know its theme before its first paint, and an asynchronous answer
   * arrives after it. Main answers such a channel from memory.
   */
  readonly synchronous?: true;
}

/**
 * The outcomes of the connect check for a controller origin, `origin`, where
 * something answered but the app cannot connect. ControllerUrlSaveOutcome
 * describes each; LocalControllerStartOutcome has them too.
 */
const ControllerRefusalCases = {
  Redirected: { origin: Schema.String, targetOrigin: Schema.String },
  NotController: { origin: Schema.String },
  OriginNotAllowed: { origin: Schema.String },
  PreflightRefused: { origin: Schema.String, methods: Schema.Array(Schema.String) },
};

/**
 * The outcomes of opening a web link in the default browser.
 *
 * - `Opened`: the system accepted the link.
 * - `NotOpened`: the system could not open it, for example because no browser
 *   is set. `reason` is a sentence for the user. It never holds the link, which
 *   can carry a one-time sign-in `state` in its query.
 */
export const LinkOpenOutcome = Schema.TaggedUnion({
  Opened: {},
  NotOpened: { reason: Schema.String },
});
export type LinkOpenOutcome = typeof LinkOpenOutcome.Type;

/**
 * The outcomes of saving a setting of this device in main's settings file,
 * such as the Appearance.
 *
 * - `Saved`: the file holds the new value.
 * - `NotSaved`: the file could not be written, for example because the disk
 *   is full. `reason` is a sentence for the user. The file still holds the
 *   value saved before.
 */
export const SettingSaveOutcome = Schema.TaggedUnion({
  Saved: {},
  NotSaved: { reason: Schema.String },
});
export type SettingSaveOutcome = typeof SettingSaveOutcome.Type;

/**
 * What happened when main was asked to save the controller URL the user
 * typed. Only `Saved` saves anything.
 *
 * Every outcome but `InvalidAddress` carries `origin`, the controller's origin
 * main parsed from the text and checked, such as `http://127.0.0.1:4937`.
 * The screen shows it rather than the text, which may differ in spaces,
 * capitals, a trailing `/` or a default port.
 *
 * - `Saved`: a controller answered, set up or not, and its URL is saved.
 *   When the controller is not set up and the text was a setup URL, main
 *   keeps the URL's token in memory, for `setupToken.read`.
 * - `InvalidAddress`: the text is neither an http or https URL with nothing
 *   after the host and port, nor a setup URL: such a URL followed by
 *   `/setup?token=<token>`, as `hercule setup-url` prints it.
 * - `Unreachable`: nothing answered within 5 seconds.
 * - `Redirected`: the origin redirects the controller's API to the same path
 *   at another origin, `targetOrigin`, such as a proxy sending http to https.
 *   Main does not follow it: the user connects to that origin instead. A
 *   redirect anywhere else is `NotController`.
 * - `NotController`: something answered, but not a Hercule controller.
 * - `OriginNotAllowed`: a controller answered, but it does not accept requests
 *   from the desktop app: it is older than the desktop app.
 * - `PreflightRefused`: the controller accepts the desktop app, but the CORS
 *   preflight refuses the app's calls with each method in `methods`, such as
 *   `DELETE`, as a proxy in front of the controller can.
 */
export const ControllerUrlSaveOutcome = Schema.TaggedUnion({
  Saved: { origin: Schema.String },
  InvalidAddress: {},
  Unreachable: { origin: Schema.String },
  ...ControllerRefusalCases,
});
export type ControllerUrlSaveOutcome = typeof ControllerUrlSaveOutcome.Type;

/**
 * What main found when it looked for Hercule on this Mac, with
 * `hercule service status --json`, at a launch with no controller URL saved.
 * Main saves nothing and checks nothing.
 *
 * - `Found`: the binary reported `origin`, the address Hercule's controller
 *   on this Mac opens at. Whether anything answers there is not checked.
 *   The renderer saves it through `controllerUrl.save`, which runs the
 *   connect check first: a controller that answers is saved and the window
 *   reloads, and any other outcome means Hercule was not found.
 * - `Runner`: this Mac's Service Unit runs a runner, not Hercule's
 *   controller. `running` is true when its process runs. Main never
 *   installs over it: that would restart the runner and end its sessions.
 * - `NotFound`: main found no address. `line` is the line the status command
 *   failed with, or null when nothing went wrong: there is no binary, or the
 *   default Hercule Home's `config.toml` cannot be read.
 */
export const LocalControllerFindOutcome = Schema.TaggedUnion({
  Found: { origin: Schema.String },
  Runner: { running: Schema.Boolean },
  NotFound: { line: Schema.NullOr(Schema.String) },
});
export type LocalControllerFindOutcome = typeof LocalControllerFindOutcome.Type;

/**
 * What happened when main started Hercule on this Mac with
 * `hercule service install --json`, or found it already running.
 *
 * - `Saved`: Hercule answered. Main saved its URL and reloaded the window.
 * - `Runner`: this Mac's Service Unit runs a runner; `running` is true when
 *   its process runs. Either the Service Unit already ran one, and main
 *   installed nothing, or the Hercule Home is a runner's, so the install set
 *   up the runner.
 * - `NotInstalled`: there is no Hercule binary at `~/.local/bin/hercule`.
 * - `StartFailed`: a step failed. `line` is the last line the binary wrote to
 *   stderr, without its `hercule: ` prefix, or why main could not read the
 *   user's `PATH` from their login shell.
 * - `NoAnswer`: Hercule was started, but nothing answered at `origin`
 *   within 30 seconds, or the command still ran after 90 seconds and main
 *   stopped it. `logsFolder` is the Hercule Home's logs folder, which may say
 *   why; `logsFolder.show` opens it.
 * - `Redirected`, `NotController`, `OriginNotAllowed` and
 *   `PreflightRefused`: something answered at `origin`, but the connect
 *   check refused it, as for `controllerUrl.save`. Main stops waiting at
 *   once: waiting would not change the answer.
 */
export const LocalControllerStartOutcome = Schema.TaggedUnion({
  Saved: { origin: Schema.String },
  Runner: { running: Schema.Boolean },
  NotInstalled: {},
  StartFailed: { line: Schema.String },
  NoAnswer: { origin: Schema.String, logsFolder: Schema.String },
  ...ControllerRefusalCases,
});
export type LocalControllerStartOutcome = typeof LocalControllerStartOutcome.Type;

/**
 * Where main found the setup token of the saved controller.
 *
 * - `Token`: the token, from the setup URL the user pasted, or from
 *   `hercule setup-url` on this Mac when it names the saved controller.
 * - `PasteNeeded`: main has no token for the saved controller. The user runs
 *   `hercule setup-url` on the controller's machine and pastes the setup
 *   URL it prints.
 */
export const SetupTokenReadOutcome = Schema.TaggedUnion({
  Token: { token: Schema.String },
  PasteNeeded: {},
});
export type SetupTokenReadOutcome = typeof SetupTokenReadOutcome.Type;

/**
 * The folder the user picked for a project, as git describes it. `name` is
 * the folder's own name, such as `api` for `/Users/me/code/api`, and
 * `branch` is the branch checked out, or null when none is (a detached
 * HEAD).
 *
 * - `Cancelled`: the user closed the dialog without picking a folder.
 * - `Repository`: a git repository whose `origin` remote is at `remote`,
 *   with no user name or password in it.
 * - `NoRemote`: a git repository with no `origin` remote.
 * - `NotGit`: a folder that is not in a git repository.
 * - `GitFailed`: git could not read the folder for another reason, such as
 *   git not being installed. `line` is the last line git wrote to stderr.
 */
export const FolderPickOutcome = Schema.TaggedUnion({
  Cancelled: {},
  Repository: {
    name: Schema.String,
    path: Schema.String,
    remote: Schema.String,
    branch: Schema.NullOr(Schema.String),
  },
  NoRemote: { name: Schema.String, path: Schema.String, branch: Schema.NullOr(Schema.String) },
  NotGit: { name: Schema.String },
  GitFailed: { name: Schema.String, line: Schema.String },
});
export type FolderPickOutcome = typeof FolderPickOutcome.Type;

/**
 * The GitHub source a `.skill-lock.json` gives a skill folder. Client-core
 * owns its shape, as `LockedSkillSource`. The shape is spelled again here,
 * checked against client-core's, because main imports client-core only as
 * types: a runtime import would add client-core to main's startup file.
 */
const LockedSkillSource = Schema.Struct({
  repo: Schema.String,
  path: Schema.String,
}) satisfies Schema.Codec<ClientCore.LockedSkillSource>;

/**
 * One skill folder main found in the folder the user picked for Settings >
 * Skills. `name` is the skill folder's name, the name `skillArchive.build`
 * takes. `source` is the GitHub source the nearest `.skill-lock.json` gives
 * the skill, or null when the lock file gives none, and the skill is then
 * imported as an upload.
 */
export const PickedSkill = Schema.Struct({
  name: Schema.String,
  source: Schema.NullOr(LockedSkillSource),
});
export type PickedSkill = typeof PickedSkill.Type;

/**
 * The skill folders in the folder the user picked for Settings > Skills.
 *
 * - `Cancelled`: the user closed the dialog without picking a folder.
 * - `Unreadable`: the picked folder itself cannot be read. `reason` is a
 *   sentence for the user that names the folder.
 * - `Picked`: the folder was read. `displayPath` is its path for showing
 *   only, with the home folder written `~`, such as `~/.agents/skills`; no
 *   channel takes it. `lockFileProblem` is one line about a
 *   `.skill-lock.json` that could not be read, or null. `skills` holds one
 *   entry per skill folder, sorted by name, and is empty when the folder
 *   holds none.
 */
export const SkillFoldersPickOutcome = Schema.TaggedUnion({
  Cancelled: {},
  Unreadable: { reason: Schema.String },
  Picked: {
    displayPath: Schema.String,
    lockFileProblem: Schema.NullOr(Schema.String),
    skills: Schema.Array(PickedSkill),
  },
});
export type SkillFoldersPickOutcome = typeof SkillFoldersPickOutcome.Type;

/**
 * The tar archive of one skill of the last `Picked` answer, read from its
 * folder again.
 *
 * - `Archive`: `archive` holds the archive's bytes, at most
 *   `MAX_SKILL_BYTES`, ready for `skill.import`.
 * - `TooLarge`: the archive would be over `MAX_SKILL_BYTES`, 10 MiB, so the
 *   controller would refuse it.
 * - `Unreadable`: the skill cannot be read. `reason` is a sentence for the
 *   user that names the file or link: a file that cannot be read, a link
 *   whose target is outside the skill's folder, a cycle of links, or a path
 *   too long for a tar archive.
 */
export const SkillArchiveBuildOutcome = Schema.TaggedUnion({
  Archive: { archive: Schema.Uint8Array },
  TooLarge: {},
  Unreadable: { reason: Schema.String },
});
export type SkillArchiveBuildOutcome = typeof SkillArchiveBuildOutcome.Type;

/**
 * A step of the first run, in the order the first run shows them. Client-core
 * owns the steps, as `FIRST_RUN_STEPS`. The list is spelled again here,
 * checked against client-core's, because main imports client-core only as
 * types: a runtime import would add client-core to main's startup file.
 */
export const FirstRunStep = Schema.Literals([
  "account",
  "providers",
  "github",
  "project",
] satisfies typeof ClientCore.FIRST_RUN_STEPS);
export type FirstRunStep = ClientCore.FirstRunStep;

/** What main keeps of the first run for the saved controller: the steps the user put off. */
export const FirstRunProgress = Schema.Struct({ putOff: Schema.Array(FirstRunStep) });
export type FirstRunProgress = typeof FirstRunProgress.Type;

/**
 * How the app looks on this Mac: every control of the Appearance page (spec
 * 17 §Settings, Appearance). Main keeps it in its settings file.
 *
 * - `theme`: the theme in use while `followSystem` is off.
 * - `followSystem`: whether the theme switches with macOS's appearance,
 *   between `dayTheme`, a light theme, and `nightTheme`, a dark one.
 * - `glassPercent`: the Glass level, from 0, solid, to 100.
 * - `reduceTransparency`: whether every glass surface is solid, whatever the
 *   Glass level. macOS's own setting has the same effect.
 * - `density`: how the sidebar draws its thread rows.
 * - `textSize`: the step of the text size, from 1 to 4; 2 is the tokens as
 *   they are.
 * - `openOn`: what a launch opens: the last screen the user had open, or the
 *   Office.
 * - `reduceMotion`: whether every animation stops. macOS's own setting has
 *   the same effect.
 * - `marks`: whether rows show the marks of the systems their work came from.
 */
export const Appearance = Schema.Struct({
  theme: Schema.Literals(THEMES),
  followSystem: Schema.Boolean,
  dayTheme: Schema.Literals(DAY_THEMES),
  nightTheme: Schema.Literals(NIGHT_THEMES),
  glassPercent: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  reduceTransparency: Schema.Boolean,
  density: Schema.Literals(["comfortable", "compact"]),
  textSize: Schema.Literals(TEXT_SIZE_STEPS),
  openOn: Schema.Literals(["lastScreen", "office"]),
  reduceMotion: Schema.Boolean,
  marks: Schema.Boolean,
});
export type Appearance = typeof Appearance.Type;

/**
 * An absolute `http:` or `https:` URL with no user name or password. The
 * refusal messages never repeat the URL: they reach the renderer and main's
 * log, and the URL of a sign-in carries a one-time `state` in its query, while
 * a URL with credentials carries a password. The messages still name the field.
 */
const HttpUrl = Schema.String.check(
  Schema.makeFilter((url: string) => {
    if (!isHttpUrl(url)) return "Expected an http: or https: URL";
    const { username, password } = new URL(url);
    return username === "" && password === ""
      ? undefined
      : "Expected a URL with no user name or password";
  }),
);

/**
 * What main answers when asked to start catching the browser's return from a
 * sign-in.
 *
 * - `listening`: main listens on `redirectUri`, which is
 *   `http://127.0.0.1:<port>/callback` for a port main picked. `listenerId`
 *   names this listener in `signInReturn.wait` and `signInReturn.cancel`.
 * - `unavailable`: main could not listen, for example because it could not
 *   bind a port. The user can sign in by pasting the browser's address
 *   instead.
 */
export const SignInReturnListenOutcome = Schema.TaggedUnion({
  listening: { listenerId: Schema.String, redirectUri: Schema.String },
  unavailable: {},
});
export type SignInReturnListenOutcome = typeof SignInReturnListenOutcome.Type;

/**
 * What main answers when asked to wait for the browser's return from a
 * sign-in. The listener is closed after any of them.
 *
 * - `received`: the browser came back with the right `state`.
 *   `callbackQuery` is the raw query string of that request, without the
 *   leading `?`. It goes to `mcpServer.finishSignIn` as it is.
 * - `cancelled`: `signInReturn.cancel` or a newer `signInReturn.listen` ended
 *   the listener, or `listenerId` is not a listener main has.
 * - `timed-out`: the browser did not come back within 10 minutes.
 */
export const SignInReturnWaitOutcome = Schema.TaggedUnion({
  received: { callbackQuery: Schema.String },
  cancelled: {},
  "timed-out": {},
});
export type SignInReturnWaitOutcome = typeof SignInReturnWaitOutcome.Type;

/**
 * A menu item the page carries out: Sign Out, New Thread, Search, Office,
 * Inbox, Workflows, Settings, Send, Edit > Undo, Edit > Redo, one of View's two
 * faces of the sidebar, or View > Toggle Sidebar, which hides or shows the
 * sidebar.
 * `showOrchestrationFace` is View > Hercule; the identifier leaves out the
 * product name.
 */
export const MenuCommand = Schema.Literals([
  "signOut",
  "newThread",
  "openPalette",
  "openOffice",
  "openInbox",
  "openWorkflows",
  "openSettings",
  "send",
  "undo",
  "redo",
  "showThreadsFace",
  "showOrchestrationFace",
  "toggleSidebar",
  "toggleSidePaneMaximized",
  "toggleChanges",
]);
export type MenuCommand = typeof MenuCommand.Type;

/** The two Edit menu items that move through a field's edit history. */
export type HistoryStep = Extract<MenuCommand, "undo" | "redo">;

/**
 * Where the page goes when the user chooses something outside the window,
 * such as a notification or a Go menu item:
 *
 * - `thread`: the thread of the session `sessionId`;
 * - `assistant`: the screen of the assistant `assistantId`;
 * - `entity`: the Inbox, with the External Entity `ref` in its pane.
 *
 * Main passes a destination back to the page as it was sent, and never acts
 * on its kind: only the page knows how to open each one.
 */
export const Destination = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("thread"), sessionId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("assistant"), assistantId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("entity"), ref: Schema.String }),
]);
export type Destination = typeof Destination.Type;

/** An item the Go menu lists: where it goes, and the title it shows. */
export const GoMenuItem = Schema.Struct({ destination: Destination, title: Schema.String });
export type GoMenuItem = typeof GoMenuItem.Type;

/**
 * A thread or an assistant waiting on the user, as its notification needs
 * it. The renderer sends one for each destination that waits, so a
 * destination is in the list once.
 *
 * - `destination`: where the notification goes when it is clicked.
 * - `requestId`: the newest open Request, the one the notification shows.
 * - `openRequestIds`: every open Request of the destination, `requestId`
 *   included, so main can tell a Request that opened from one that closed.
 * - `title` and `body`: the notification's text, ready to show.
 */
export const WaitingRequest = Schema.Struct({
  destination: Destination,
  requestId: Schema.String,
  openRequestIds: Schema.Array(Schema.String),
  title: Schema.String,
  body: Schema.String,
});
export type WaitingRequest = typeof WaitingRequest.Type;

/**
 * An open signal whose priority is `urgent`, as its notification needs it:
 * the signal's id, the ref of the External Entity it is about, whose Inbox
 * pane a click opens, and the notification's text, ready to show.
 */
export const UrgentSignal = Schema.Struct({
  signalId: Schema.String,
  ref: Schema.String,
  title: Schema.String,
  body: Schema.String,
});
export type UrgentSignal = typeof UrgentSignal.Type;

/**
 * A Thread and its last turn end, as its notification needs them. The
 * renderer sends one for each Thread that is not archived, a Thread with no
 * turn end yet included, so main can tell a turn that has just ended.
 *
 * - `title`: the notification's title.
 * - `lastTurn`: when the Thread's own agent last ended a turn, and how; null
 *   until one has ended, or while how is not recorded.
 * - `seen`: whether the user has seen that turn end.
 * - `snooze`: the Thread's snooze, `until` null for until it has news, or
 *   null while it is not snoozed.
 */
export const TurnResult = Schema.Struct({
  sessionId: Schema.String,
  title: Schema.String,
  lastTurn: Schema.NullOr(
    Schema.Struct({
      endedAt: Schema.String,
      state: Schema.Literals(["completed", "failed", "interrupted"]),
    }),
  ),
  seen: Schema.Boolean,
  snooze: Schema.NullOr(Schema.Struct({ until: Schema.NullOr(Schema.String) })),
});
export type TurnResult = typeof TurnResult.Type;

/**
 * The IPC channels from the renderer to main, keyed by name. A name is
 * `<entity>.<verb>`, like an operation id in the public API, and the bridge
 * exposes the channel as `window.bridge.<entity>.<verb>()`.
 */
export const RENDERER_TO_MAIN_IPC_CHANNELS = {
  /** Reads the controller URL saved in the app's settings, or null when none is saved yet. */
  "controllerUrl.read": {
    request: Schema.Undefined,
    response: Schema.NullOr(Schema.String),
  },
  /**
   * Checks the controller at the address the user typed and, when it is ready
   * for the desktop app, saves its URL and reloads the window. The address is
   * a controller's origin, or a setup URL, which carries the setup token
   * too. Saving a different controller signs the user out and removes the
   * stored token.
   */
  "controllerUrl.save": {
    request: Schema.String,
    response: ControllerUrlSaveOutcome,
  },
  /** Reads the stored login token, or null when there is none. */
  "token.read": {
    request: Schema.Undefined,
    response: Schema.NullOr(Schema.String),
  },
  /**
   * Stores the login token, encrypted with the system key store, or removes it when
   * the request is null. Refused when no controller URL is saved, because a
   * token belongs to one controller.
   */
  "token.write": {
    request: Schema.NullOr(Schema.NonEmptyString),
    response: Schema.Void,
  },
  /**
   * Returns the id of the runner that answers on 127.0.0.1 at the port, or
   * null when nothing answers there, or something that is not a runner does.
   * Main sends only `GET http://127.0.0.1:<port>/identity`: the request names
   * the port and nothing else. See spec 17 (§The "local" runner).
   *
   * Only the ten ports a runner's identity endpoint can listen on are
   * accepted. Any other port would let the page make main probe every
   * service on the Mac. The web app's Content Security Policy limits its page
   * to the same ten ports for the same reason.
   */
  "runnerIdentity.read": {
    request: Schema.Struct({
      port: Schema.Int.check(
        Schema.isBetween({
          minimum: IDENTITY_PORT,
          maximum: IDENTITY_PORT + IDENTITY_PORT_COUNT - 1,
        }),
      ),
    }),
    response: Schema.NullOr(Schema.String),
  },
  /**
   * Reports that the page's first screen is ready to show, fonts included:
   * on macOS the frame that draws it has reached the window, and on Linux,
   * where a hidden window presents no frame, the screen is laid out and
   * drawn. Main shows the window if it has not
   * shown yet, and otherwise does nothing: the page reports again after each
   * reload, and more than one screen can report at launch, so a second report
   * is normal and never refused.
   */
  "firstScreen.report": {
    request: Schema.Undefined,
    response: Schema.Void,
  },
  /**
   * Sends the first nine items the Go menu lists, top to bottom, each once:
   * one per shortcut, ⌘1 to ⌘9. Choosing one shows the window and opens its
   * destination through `destination.open`. Main cannot read the sidebar, so
   * the renderer sends the list each time it changes.
   */
  "goMenu.set": {
    request: Schema.Array(GoMenuItem).check(Schema.isMaxLength(9)),
    response: Schema.Void,
  },
  /**
   * Sends every Request waiting on the user, whenever one opens or is
   * answered. Main counts them on the dock badge and shows a native
   * notification for each Request that opens (see `WaitingNotifications`).
   * Main cannot read the threads or the assistants, so the renderer sends
   * the list; main keeps what it has shown, so a list sent twice, as after a
   * reload, shows nothing twice.
   */
  "waiting.set": {
    request: Schema.Array(WaitingRequest),
    response: Schema.Void,
  },
  /**
   * Sends every urgent signal open on To do, whenever the list changes. Main
   * shows a native notification for each signal that was not in the last
   * list, while the window is not focused, and removes the notification of a
   * signal that left it. None of them counts on the dock badge: a signal is
   * not an agent waiting. Main keeps what it has shown, so a list sent
   * twice, as after a reload, shows nothing twice.
   */
  "urgentSignals.set": {
    request: Schema.Array(UrgentSignal),
    response: Schema.Void,
  },
  /**
   * Sends every Thread that is not archived with its last turn end, whenever
   * the list changes. Main shows a native notification for each Thread whose
   * turn has just completed or failed, while the window is not focused (see
   * `TurnResultNotifications`). Main keeps what it has shown and the last
   * list, so a list sent twice, as after a reload, shows nothing twice.
   */
  "turnResults.set": {
    request: Schema.Array(TurnResult),
    response: Schema.Void,
  },
  /**
   * Looks for Hercule on this Mac and returns the address it opens at. Saves
   * nothing: the renderer saves the address through `controllerUrl.save`.
   * Refused when a controller URL is saved: the first run looks only before
   * one is.
   */
  "localController.find": {
    request: Schema.Undefined,
    response: LocalControllerFindOutcome,
  },
  /**
   * Starts Hercule on this Mac as a Service Unit, waits for it to answer, and
   * saves its URL. Takes up to two minutes. Refused when a controller URL is
   * saved, and while a start runs: the renderer waits for the first.
   */
  "localController.start": {
    request: Schema.Undefined,
    response: LocalControllerStartOutcome,
  },
  /**
   * Opens in Finder the logs folder of the Hercule Home on this Mac, as the
   * binary last reported it to `localController.find` or
   * `localController.start`. Refused before the binary has reported one.
   */
  "logsFolder.show": {
    request: Schema.Undefined,
    response: Schema.Void,
  },
  /**
   * Reads the setup token of the saved controller. A pasted token is
   * returned once. Refused when no controller URL is saved.
   */
  "setupToken.read": {
    request: Schema.Undefined,
    response: SetupTokenReadOutcome,
  },
  /** Reads the name of the user's account on this Mac, such as `rogier`. */
  "macUser.read": {
    request: Schema.Undefined,
    response: Schema.Struct({ username: Schema.String }),
  },
  /**
   * Asks the user to pick a folder in the system's dialog, and describes it
   * with git. Main never changes the folder.
   */
  "folder.pick": {
    request: Schema.Undefined,
    response: FolderPickOutcome,
  },
  /**
   * Asks the user to pick a folder of skills in the system's dialog, and
   * finds the skill folders in it. Main remembers which folder each skill of
   * a `Picked` answer is in, for `skillArchive.build`; the renderer never
   * sends a path. Main only reads the folder: it parses no YAML and checks no
   * content rule, because the controller checks every skill when it is
   * imported.
   */
  "skillFolders.pick": {
    request: Schema.Undefined,
    response: SkillFoldersPickOutcome,
  },
  /**
   * Reads the skill `name` of the last `Picked` answer from its folder again,
   * and builds its tar archive. A link inside the skill's folder is followed
   * only when its target is inside that folder, so main reads nothing but
   * the folder the user picked. Refused when `name` was not in the last
   * `Picked` answer, or there has been none, and while another archive is
   * being built: the renderer builds one archive at a time, so that at most
   * one crosses the bridge.
   */
  "skillArchive.build": {
    request: Schema.Struct({ name: Schema.String }),
    response: SkillArchiveBuildOutcome,
  },
  /**
   * Reads the first-run steps the user put off for the saved controller, or
   * null when main keeps none for that controller.
   */
  "firstRunProgress.read": {
    request: Schema.Undefined,
    response: Schema.NullOr(FirstRunProgress),
  },
  /**
   * Saves the first-run steps the user put off for the saved controller, or
   * removes them when the request is null. Refused when no controller URL is
   * saved.
   */
  "firstRunProgress.save": {
    request: Schema.NullOr(FirstRunProgress),
    response: Schema.Void,
  },
  /**
   * Reads the Appearance saved on this Mac, or the defaults when none is
   * saved. Synchronous, and answered from memory: `public/theme-init.js`
   * calls it before the page's first paint.
   */
  "appearance.read": {
    request: Schema.Undefined,
    response: Appearance,
    synchronous: true,
  },
  /**
   * Saves the Appearance, and paints the window's background with the theme
   * now in use. The page has already applied it to itself.
   */
  "appearance.save": {
    request: Appearance,
    response: SettingSaveOutcome,
  },
  /**
   * Reads whether this device notifies a Thread's turn that finishes or
   * fails while the window is not focused (see `TurnResultNotifications`):
   * on unless the user turned it off.
   */
  "turnResultNotifications.read": {
    request: Schema.Undefined,
    response: Schema.Boolean,
  },
  /**
   * Saves whether this device notifies a Thread's turn that finishes or
   * fails. It changes no other notification.
   */
  "turnResultNotifications.save": {
    request: Schema.Boolean,
    response: SettingSaveOutcome,
  },
  /**
   * Opens an `http:` or `https:` URL in the default browser. Refuses any other
   * URL, and a URL with a user name or password. Answers `NotOpened` when the system cannot open it.
   */
  "link.open": {
    request: Schema.Struct({ url: HttpUrl }),
    response: LinkOpenOutcome,
  },
  /**
   * Starts a listener on 127.0.0.1, on a port main picks, that catches the
   * browser's return from an MCP server's sign-in, and answers its redirect
   * URI. There is at most one listener: a new one ends the one before, and the
   * `signInReturn.wait` of that one answers `cancelled`. Main runs a server
   * only while a sign-in runs.
   */
  "signInReturn.listen": {
    request: Schema.Undefined,
    response: SignInReturnListenOutcome,
  },
  /**
   * Waits until the browser returns to the listener `listenerId`, then
   * closes the listener. Only a `GET /callback` whose `state` equals the one
   * in `authorizationUrl` ends the wait. Main answers every other request
   * with 404 and goes on waiting. Refused when `authorizationUrl` has no
   * `state`.
   */
  "signInReturn.wait": {
    request: Schema.Struct({ listenerId: Schema.String, authorizationUrl: HttpUrl }),
    response: SignInReturnWaitOutcome,
  },
  /**
   * Closes the listener `listenerId`, and its pending `signInReturn.wait`
   * answers `cancelled`. Does nothing when main has no such listener.
   */
  "signInReturn.cancel": {
    request: Schema.Struct({ listenerId: Schema.String }),
    response: Schema.Void,
  },
} as const satisfies Record<`${string}.${string}`, RendererToMainIpcChannel>;

/** The name of a renderer-to-main channel, such as `controllerUrl.read`. */
export type RendererToMainIpcChannelName = keyof typeof RENDERER_TO_MAIN_IPC_CHANNELS;

/** The request of the renderer-to-main channel `Name`, as main decodes it. */
export type IpcRequest<Name extends RendererToMainIpcChannelName> =
  (typeof RENDERER_TO_MAIN_IPC_CHANNELS)[Name]["request"]["Type"];

/** The request of the renderer-to-main channel `Name`, in the form the renderer sends it. */
export type EncodedIpcRequest<Name extends RendererToMainIpcChannelName> =
  (typeof RENDERER_TO_MAIN_IPC_CHANNELS)[Name]["request"]["Encoded"];

/** The response of the renderer-to-main channel `Name`, before main encodes it. */
export type IpcResponse<Name extends RendererToMainIpcChannelName> =
  (typeof RENDERER_TO_MAIN_IPC_CHANNELS)[Name]["response"]["Type"];

/** The response of the renderer-to-main channel `Name`, in the form the renderer receives it. */
export type EncodedIpcResponse<Name extends RendererToMainIpcChannelName> =
  (typeof RENDERER_TO_MAIN_IPC_CHANNELS)[Name]["response"]["Encoded"];

/**
 * An IPC channel main sends on and the renderer listens to. The renderer
 * sends nothing back.
 */
export interface MainToRendererIpcChannel {
  readonly payload: Schema.Top;
}

/**
 * The IPC channels from main to the renderer, keyed by name. A name is
 * `<entity>.<verb>`, and the bridge exposes the channel as
 * `window.bridge.<entity>.on<Verb>(listener)`, which returns a function that
 * removes the listener. The listener gets the payload alone, never Electron's
 * IPC event object, whose `sender` is `ipcRenderer` itself and would let the
 * page send anything on any channel.
 */
export const MAIN_TO_RENDERER_IPC_CHANNELS = {
  /**
   * Asks the renderer to carry out a menu item the user chose: Sign Out, New
   * Thread, Search, Office, Inbox, Workflows, Settings, Send, View > Threads,
   * View > Hercule or View > Toggle Sidebar.
   */
  "menu.command": {
    payload: MenuCommand,
  },
  /**
   * Asks the renderer to open a destination, a thread or an assistant: its
   * notification or its Go menu item was chosen.
   */
  "destination.open": {
    payload: Destination,
  },
} as const satisfies Record<`${string}.${string}`, MainToRendererIpcChannel>;

/** The name of a main-to-renderer channel, such as `menu.command`. */
export type MainToRendererIpcChannelName = keyof typeof MAIN_TO_RENDERER_IPC_CHANNELS;

/** The payload of the main-to-renderer channel `Name`, before main encodes it. */
export type IpcPayload<Name extends MainToRendererIpcChannelName> =
  (typeof MAIN_TO_RENDERER_IPC_CHANNELS)[Name]["payload"]["Type"];

/** The payload of the main-to-renderer channel `Name`, in the form the renderer receives it. */
export type EncodedIpcPayload<Name extends MainToRendererIpcChannelName> =
  (typeof MAIN_TO_RENDERER_IPC_CHANNELS)[Name]["payload"]["Encoded"];

/**
 * What main sends back for one message on a renderer-to-main channel: the
 * encoded response, or the reason main refused the message. A refusal is a
 * value rather than a rejected promise, because Electron prints every
 * rejected handler to the console and main logs each refusal itself.
 */
export type IpcReply<Response> = { readonly response: Response } | { readonly refusal: string };
