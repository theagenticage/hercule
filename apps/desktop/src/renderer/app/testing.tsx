/**
 * Test helpers that run the real renderer against a fake bridge and a stubbed
 * controller.
 *
 * Only the edges are replaced: `window.bridge`, which main provides, and the
 * global `fetch` and `WebSocket`, which reach the controller. Boot's context,
 * the client, the live connection, the router, the entry guard and the
 * screens are the ones that ship, so a change to any of them shows up in the
 * tests.
 */
import { onTestFinished, vi } from "vitest";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { RouterProvider } from "@tanstack/react-router";
import type { Live } from "@hercule/client-core";
import {
  buildErrorBody,
  createApiStub,
  stubWebSocketInto,
  type Answer,
  type Call,
  type Handler,
  type StubSocket,
} from "@hercule/client-core/testing";
import {
  buildAgentStreamTopic,
  buildAgentTapTopic,
  buildSessionStreamTopic,
  GITHUB_CONNECTION_TYPE,
  type Assistant,
  type Connection,
  type ConversationMessage,
  type Input,
  type ModelOption,
  type ModelProfile,
  type MutableLiveTopic,
  type ProviderAccount,
  type ReviewComment,
  type Session,
  type SessionSkill,
  type Subagent,
  type TapItem,
  type TranscriptRow,
} from "@hercule/contract";
import { DEFAULT_APPEARANCE, type TextSizeStep } from "../../ipc/appearance";
import type { Bridge } from "../../ipc/bridge";
import type { DesktopPlatform } from "../../ipc/platform/desktop-platform";
import type {
  Appearance,
  SettingSaveOutcome,
  ControllerUrlSaveOutcome,
  EncodedIpcPayload,
  EncodedIpcRequest,
  FirstRunProgress,
  FolderPickOutcome,
  LinkOpenOutcome,
  LocalControllerFindOutcome,
  LocalControllerStartOutcome,
  MenuCommand,
  SetupTokenReadOutcome,
  SkillArchiveBuildOutcome,
  SkillFoldersPickOutcome,
} from "../../ipc/contract";
import {
  BOOT_HANDLERS,
  FIXTURE_APPROVAL_REQUEST,
  FIXTURE_ACCOUNT_ID,
  FIXTURE_THREADS,
  FIXTURE_WORLD,
  buildSidebarHandlers,
  FIXTURE_THREAD_IDS,
  NO_SIDEBAR_RECORDS,
  pageTranscriptRows,
} from "./fake-controller";
import { buildRouterContext, type RouterContext } from "./context";
import { BODY_SILENCE_MS, HEADER_WAIT_MS } from "./controller-client";
import { SHARED_READ_WINDOW_MS } from "./live";
import { createAppRouter } from "./router";

/** The address of the stubbed controller. */
export const CONTROLLER_URL = "http://controller.test";

/** The bridge a test passes to the app, and what the app did with it. */
export interface FakeBridge {
  readonly bridge: Bridge;
  /** The tokens the app sent main to store, oldest first. `null` is a removal. */
  readonly tokenWrites: readonly (string | null)[];
  /** The addresses the app asked main to check and save, oldest first. */
  readonly savedUrls: readonly string[];
  /** Sends a menu command, as main does when the user picks the menu item. */
  readonly sendMenuCommand: (command: MenuCommand) => void;
  /** Each list of items the app sent main for the Go menu, oldest first. */
  readonly goMenus: readonly EncodedIpcRequest<"goMenu.set">[];
  /** Each list of Requests waiting on the user the app sent main, oldest first. */
  readonly waitingLists: readonly EncodedIpcRequest<"waiting.set">[];
  /** Each list of Now signals the app sent main for its notifications, oldest first. */
  readonly urgentSignalLists: readonly EncodedIpcRequest<"urgentSignals.set">[];
  /** Each list of Threads and their last turn ends the app sent main for its notifications, oldest first. */
  readonly turnResultLists: readonly EncodedIpcRequest<"turnResults.set">[];
  /**
   * Asks the app to open a thread or an assistant, as main does for a Go
   * menu item and a notification's click.
   */
  readonly openDestination: (destination: EncodedIpcPayload<"destination.open">) => void;
  /** What the app asked main to keep of the first run, oldest first. `null` forgets it. */
  readonly firstRunWrites: readonly (FirstRunProgress | null)[];
  /** Each Appearance the app asked main to save, oldest first. */
  readonly appearanceWrites: readonly Appearance[];
  /** Each choice of the turn end notifications switch the app asked main to save, oldest first. */
  readonly turnResultNotificationsWrites: readonly boolean[];
  /** The URLs the app asked main to open in the browser, oldest first. */
  readonly openedLinks: readonly string[];
  /** The skills the app asked main to build an archive of, oldest first. */
  readonly skillArchiveBuilds: readonly string[];
  /** How many times the app asked main to start Hercule on this Mac. */
  readonly startCount: () => number;
  /** How many times the app asked main to show the logs folder. */
  readonly logsFolderShowCount: () => number;
}

/**
 * Creates a bridge that answers as main would for a user whose settings hold
 * `controllerUrl` and whose Keychain holds `token`. `save` answers each
 * Connect; by default the controller checks out and the URL is saved.
 * `runnerIdentities` maps a loopback port to the runner id that answers
 * there; any other port answers nothing, as a Mac with no runner does.
 *
 * The first run's channels answer as on a Mac with no Hercule on it, no
 * setup token and no first run kept, unless a test passes its own: `find`
 * and `start` answer the look for and the start of Hercule on this Mac,
 * `setupToken` the setup token read, `pickFolder` the folder dialog, and
 * `firstRun` is what main keeps of the first run at launch. A write of the
 * first run replaces what a later read returns.
 *
 * `pickSkillFolders` answers the folder dialog of Settings > Skills, and
 * `buildSkillArchive` each archive the app asks for, by the skill's name.
 * By default the user cancels the dialog, and no archive is ever built.
 *
 * `appearance` is the Appearance main keeps at launch, the defaults unless a
 * test passes its own. A save of the Appearance replaces what a later read
 * returns, unless `saveAppearance` answers it as `NotSaved`. Every save is
 * recorded either way.
 *
 * `signInReturn` answers the browser's return from an MCP server's sign-in. By
 * default main cannot listen (`unavailable`), so a sign-in asks for the paste.
 *
 * `openLink` answers each link the app opens in the browser (`link.open`),
 * which is recorded either way. By default the system opens it.
 *
 * `platform` is the platform the app says it runs on: a Mac unless a test
 * passes another.
 */
export const createFakeBridge = ({
  controllerUrl = null,
  token = null,
  save = (url) => Promise.resolve({ _tag: "Saved", origin: url }),
  runnerIdentities = {},
  find = () => Promise.resolve({ _tag: "NotFound", line: null }),
  start = () => Promise.resolve({ _tag: "NotInstalled" }),
  setupToken = { _tag: "PasteNeeded" },
  pickFolder = () => Promise.resolve({ _tag: "Cancelled" }),
  pickSkillFolders = () => Promise.resolve({ _tag: "Cancelled" }),
  buildSkillArchive = () => Promise.reject(new Error("No skill archive is built in this test.")),
  firstRun = null,
  appearance = DEFAULT_APPEARANCE,
  saveAppearance = () => Promise.resolve({ _tag: "Saved" }),
  turnResultNotifications = true,
  saveTurnResultNotifications = () => Promise.resolve({ _tag: "Saved" }),
  signInReturn = {
    listen: () => Promise.resolve({ _tag: "unavailable" }),
    wait: () => Promise.resolve({ _tag: "cancelled" }),
    cancel: () => Promise.resolve(undefined),
  },
  openLink = () => Promise.resolve({ _tag: "Opened" }),
  platform = "mac",
}: {
  readonly controllerUrl?: string | null;
  readonly token?: string | null;
  readonly save?: (url: string) => Promise<ControllerUrlSaveOutcome>;
  readonly runnerIdentities?: Readonly<Record<number, string>>;
  readonly find?: () => Promise<LocalControllerFindOutcome>;
  readonly start?: () => Promise<LocalControllerStartOutcome>;
  readonly setupToken?: SetupTokenReadOutcome;
  readonly pickFolder?: () => Promise<FolderPickOutcome>;
  readonly pickSkillFolders?: () => Promise<SkillFoldersPickOutcome>;
  readonly buildSkillArchive?: (name: string) => Promise<SkillArchiveBuildOutcome>;
  readonly firstRun?: FirstRunProgress | null;
  readonly appearance?: Appearance;
  readonly saveAppearance?: (next: Appearance) => Promise<SettingSaveOutcome>;
  readonly turnResultNotifications?: boolean;
  readonly saveTurnResultNotifications?: (on: boolean) => Promise<SettingSaveOutcome>;
  readonly signInReturn?: Bridge["signInReturn"];
  readonly openLink?: (url: string) => Promise<LinkOpenOutcome>;
  readonly platform?: DesktopPlatform;
} = {}): FakeBridge => {
  const tokenWrites: (string | null)[] = [];
  const savedUrls: string[] = [];
  const firstRunWrites: (FirstRunProgress | null)[] = [];
  const appearanceWrites: Appearance[] = [];
  const turnResultNotificationsWrites: boolean[] = [];
  const openedLinks: string[] = [];
  const skillArchiveBuilds: string[] = [];
  let keptFirstRun = firstRun;
  let keptAppearance = appearance;
  let keptTurnResultNotifications = turnResultNotifications;
  let starts = 0;
  let logsFolderShows = 0;
  const menuListeners = new Set<(command: MenuCommand) => void>();
  const destinationListeners = new Set<(payload: EncodedIpcPayload<"destination.open">) => void>();
  const goMenus: EncodedIpcRequest<"goMenu.set">[] = [];
  const waitingLists: EncodedIpcRequest<"waiting.set">[] = [];
  const urgentSignalLists: EncodedIpcRequest<"urgentSignals.set">[] = [];
  const turnResultLists: EncodedIpcRequest<"turnResults.set">[] = [];
  return {
    bridge: {
      platform,
      hiddenWindowDraws: true,
      controllerUrl: {
        read: () => Promise.resolve(controllerUrl),
        save: (url) => {
          savedUrls.push(url);
          return save(url);
        },
      },
      token: {
        read: () => Promise.resolve(token),
        write: (next) => {
          tokenWrites.push(next);
          return Promise.resolve(undefined);
        },
      },
      runnerIdentity: {
        read: ({ port }) => Promise.resolve(runnerIdentities[port] ?? null),
      },
      firstScreen: {
        report: () => Promise.resolve(undefined),
      },
      goMenu: {
        set: (items) => {
          goMenus.push(items);
          return Promise.resolve(undefined);
        },
      },
      waiting: {
        set: (requests) => {
          waitingLists.push(requests);
          return Promise.resolve(undefined);
        },
      },
      urgentSignals: {
        set: (signals) => {
          urgentSignalLists.push(signals);
          return Promise.resolve(undefined);
        },
      },
      turnResults: {
        set: (results) => {
          turnResultLists.push(results);
          return Promise.resolve(undefined);
        },
      },
      localController: {
        find,
        start: () => {
          starts += 1;
          return start();
        },
      },
      logsFolder: {
        show: () => {
          logsFolderShows += 1;
          return Promise.resolve(undefined);
        },
      },
      setupToken: {
        read: () => Promise.resolve(setupToken),
      },
      macUser: {
        read: () => Promise.resolve({ username: "ada" }),
      },
      folder: {
        pick: pickFolder,
      },
      skillFolders: {
        pick: pickSkillFolders,
      },
      skillArchive: {
        build: ({ name }) => {
          skillArchiveBuilds.push(name);
          return buildSkillArchive(name);
        },
      },
      firstRunProgress: {
        read: () => Promise.resolve(keptFirstRun),
        save: (next) => {
          firstRunWrites.push(next);
          keptFirstRun = next;
          return Promise.resolve(undefined);
        },
      },
      appearance: {
        read: () => keptAppearance,
        save: async (next) => {
          appearanceWrites.push(next);
          const outcome = await saveAppearance(next);
          if (outcome._tag === "Saved") keptAppearance = next;
          return outcome;
        },
      },
      turnResultNotifications: {
        read: () => Promise.resolve(keptTurnResultNotifications),
        save: async (on) => {
          turnResultNotificationsWrites.push(on);
          const outcome = await saveTurnResultNotifications(on);
          if (outcome._tag === "Saved") keptTurnResultNotifications = on;
          return outcome;
        },
      },
      link: {
        open: ({ url }) => {
          openedLinks.push(url);
          return openLink(url);
        },
      },
      signInReturn,
      menu: {
        onCommand: (listener) => {
          menuListeners.add(listener);
          return () => menuListeners.delete(listener);
        },
      },
      destination: {
        onOpen: (listener) => {
          destinationListeners.add(listener);
          return () => destinationListeners.delete(listener);
        },
      },
    },
    tokenWrites,
    savedUrls,
    goMenus,
    waitingLists,
    urgentSignalLists,
    turnResultLists,
    firstRunWrites,
    appearanceWrites,
    turnResultNotificationsWrites,
    openedLinks,
    skillArchiveBuilds,
    startCount: () => starts,
    logsFolderShowCount: () => logsFolderShows,
    // Main sends these from outside React, so the updates they cause are
    // wrapped in `act`, which applies them before the test goes on.
    sendMenuCommand: (command) => {
      act(() => {
        for (const listener of menuListeners) listener(command);
      });
    },
    openDestination: (destination) => {
      act(() => {
        for (const listener of destinationListeners) listener(destination);
      });
    },
  };
};

// The fake API is shared with the web app's tests. A test imports it from
// here with the rest of the harness.
export { buildErrorBody, type Answer, type Call, type Handler } from "@hercule/client-core/testing";

// The stubbed controller's records and handlers live in a module with no test
// runner, so the counts check's page can use them too. A test imports them from
// here with the rest of the harness.
export {
  answerSignalQuery,
  buildFixtureAssistant,
  buildFixtureAssistantSession,
  buildMemoryDocument,
  buildSidebarHandlers,
  BY_PROJECT_SETTINGS,
  FIXTURE_THREAD_IDS,
  NO_SIDEBAR_RECORDS,
  pageTranscriptRows,
  SIDEBAR_FIXTURE,
  storeMemory,
  type AssistantRecords,
  type SidebarRecords,
} from "./fake-controller";

/** The error `fetch` rejects with when nothing answers at the address. */
export const refuseConnection = (): never => {
  throw new TypeError("Failed to fetch");
};

/**
 * Answers never, like a controller that accepts the connection and then
 * hangs. The request still ends when its signal aborts, as a real one does.
 */
export const neverAnswer = (): Promise<Answer> => new Promise(() => {});

/**
 * Returns a handler that holds its request until the test calls `answer`,
 * and `answer`, which answers the latest held request with `reply` inside
 * `act`. A test uses it to look at the screen while a request is on its way.
 *
 * A request reaches the handler a few ticks after the app starts it, so a
 * test can call `answer` before the first request has arrived. That reply is
 * kept and answers the first request as soon as it arrives. Without this, the
 * reply would be lost and the request would wait forever.
 *
 * The app gives up on a request that gets no answer within `HEADER_WAIT_MS`
 * of real time. A test that holds a request across steps that can be slow on
 * a busy machine calls `stopRequestTimeLimit` first.
 */
export const holdAnswer = (): {
  readonly handler: () => Promise<Answer>;
  readonly answer: (reply: Answer) => void;
} => {
  let heldRequest: ((reply: Answer) => void) | undefined;
  let earlyReply: Answer | undefined;
  return {
    handler: () =>
      new Promise<Answer>((resolve) => {
        heldRequest = resolve;
        if (earlyReply !== undefined) {
          const reply = earlyReply;
          earlyReply = undefined;
          act(() => {
            resolve(reply);
          });
        }
      }),
    answer: (reply) => {
      if (heldRequest === undefined) {
        earlyReply = reply;
        return;
      }
      const answerRequest = heldRequest;
      act(() => {
        answerRequest(reply);
      });
    },
  };
};

/**
 * Stops the app's two request time limits (`HEADER_WAIT_MS` and
 * `BODY_SILENCE_MS`) from firing for the rest of the test, so a request that
 * the test holds stays pending however slowly the test's other steps run. A
 * held answer has not sent its headers yet, so the header wait is the limit
 * that matters; `BODY_SILENCE_MS` is held too because it has the same length.
 * Without this, a busy machine can take longer than the limit, and the app
 * fails the held request with a `ConnectionError` the test did not plan. It
 * replaces each timer of either length with a real timer that never fires by
 * itself, and restores `setTimeout` when the test ends. Fake timers cannot be
 * used here: Testing Library's `findBy` and `waitFor` wait on a timer of its
 * own, which a fake clock never fires. Any other timer of either length is
 * held too.
 */
export const stopRequestTimeLimit = (): void => {
  const realSetTimeout = globalThis.setTimeout;
  const spy = vi
    .spyOn(globalThis, "setTimeout")
    .mockImplementation(((callback: () => void, delay?: number, ...rest: unknown[]) =>
      realSetTimeout(
        callback,
        delay === HEADER_WAIT_MS || delay === BODY_SILENCE_MS ? 2 ** 30 : delay,
        ...rest,
      )) as typeof setTimeout);
  onTestFinished(() => {
    spy.mockRestore();
  });
};

/**
 * Sets what `document.visibilityState` reads and fires `visibilitychange`,
 * as hiding or showing the window does. It runs inside `act`, so the renders
 * the change causes are done when it returns.
 */
export const setVisibility = (state: DocumentVisibilityState): void => {
  act(() => {
    Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
};

/**
 * Does what Chromium's light dismiss does to an open `popover="auto"` menu
 * at a pointer release outside it, which jsdom does not: at every
 * `pointerup` until the test ends, before the page's own handlers see it,
 * the menu `selector` finds is hidden and fires its `toggle`. Returns the
 * dismiss, for a test that closes the menu without a release.
 *
 * A menu that a right press opens on macOS or Linux, where `contextmenu`
 * fires on the press, is closed by the release that follows unless it waits
 * for that release. Only a test with this stub in place sees that.
 */
export const stubLightDismiss = (selector: string): (() => void) => {
  const dismiss = (): void => {
    const menu = document.querySelector<HTMLElement>(selector);
    if (menu === null) return;
    menu.hidePopover();
    menu.dispatchEvent(
      Object.assign(new Event("toggle"), { oldState: "open", newState: "closed" }),
    );
  };
  window.addEventListener("pointerup", dismiss, true);
  onTestFinished(() => {
    window.removeEventListener("pointerup", dismiss, true);
  });
  return dismiss;
};

/**
 * Replaces `ResizeObserver` with one whose callbacks the test calls, and
 * returns a function that calls them, as a resize would. Given an element,
 * the function calls only the observers watching it, so an observer that
 * reads sizes jsdom cannot give, such as a virtualized list's, is left out.
 */
export const stubResizeObserver = (): ((target?: Element) => void) => {
  const observed = new Map<() => void, Set<Element>>();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      readonly callback: () => void;
      constructor(callback: () => void) {
        this.callback = callback;
      }
      observe(element: Element): void {
        const elements = observed.get(this.callback) ?? new Set();
        observed.set(this.callback, elements.add(element));
      }
      unobserve(): void {}
      disconnect(): void {
        observed.delete(this.callback);
      }
    },
  );
  return (target) => {
    for (const [callback, elements] of observed) {
      if (target === undefined || elements.has(target)) callback();
    }
  };
};

/**
 * Gives every element `getAnimations`, which jsdom lacks, and returns a
 * function that sets whether a CSS animation is playing in each element.
 * None is playing until the function is called.
 *
 * jsdom plays no animation, so a test ends a change's motion itself: it sets
 * none playing and fires `animationend`.
 */
export const stubCssAnimations = (): ((isPlaying: boolean) => void) => {
  class StubCssAnimation extends EventTarget {}
  vi.stubGlobal("CSSAnimation", StubCssAnimation);
  let playing: Animation[] = [];
  Object.defineProperty(Element.prototype, "getAnimations", {
    configurable: true,
    value: () => playing,
  });
  return (isPlaying) => {
    playing = isPlaying ? [new StubCssAnimation() as unknown as Animation] : [];
  };
};

/**
 * Replaces `IntersectionObserver`, which jsdom lacks, with one that reports
 * each element on screen as soon as it is watched, as a browser does for a
 * row in view. Returns a function that reports `element` inside or outside
 * the visible part of its scroller, as a scroll would. The report runs
 * inside `act`, so the renders it causes are done when it returns.
 */
export const stubIntersectionObserver = (): ((element: Element, onScreen: boolean) => void) => {
  const callbacks = new Map<Element, IntersectionObserverCallback>();
  const buildEntry = (element: Element, onScreen: boolean): IntersectionObserverEntry =>
    ({ target: element, isIntersecting: onScreen }) as IntersectionObserverEntry;
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      readonly callback: IntersectionObserverCallback;
      constructor(callback: IntersectionObserverCallback) {
        this.callback = callback;
      }
      observe(element: Element): void {
        callbacks.set(element, this.callback);
        // A row watches from an effect, which already runs inside `act`.
        this.callback([buildEntry(element, true)], this as unknown as IntersectionObserver);
      }
      unobserve(element: Element): void {
        callbacks.delete(element);
      }
      disconnect(): void {
        callbacks.clear();
      }
    },
  );
  return (element, onScreen) => {
    act(() => {
      callbacks.get(element)?.([buildEntry(element, onScreen)], {} as IntersectionObserver);
    });
  };
};

/**
 * Makes every element measure `width` by `height` CSS pixels, until
 * `vi.restoreAllMocks` runs. jsdom lays nothing out, so every element would
 * measure 0, and a virtualized list, which reads its own size to know how
 * many rows fit, would draw none.
 */
export const stubElementSize = (width: number, height: number): void => {
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(width);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(height);
};

/**
 * Makes every element that carries a `data-index`, a block of a virtualized
 * list, measure `height` CSS pixels, or what `height` returns for it, until
 * the test ends: when it mounts, and
 * when the browser's resize observer reports it, which it does once for each
 * element it starts to watch. jsdom lays nothing out, so a block would
 * measure 0 and the virtualizer would draw every one of them. Other elements
 * are not watched, and measure as before.
 */
export const stubBlockSize = (height: number | ((block: Element) => number)): void => {
  const measure = (block: Element): number => (typeof height === "number" ? height : height(block));
  // Read before `vi.spyOn` replaces it, or the stub would call itself.
  const measured = Object.getOwnPropertyDescriptor(Element.prototype, "getBoundingClientRect")
    ?.value as (this: Element) => DOMRect;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return this.hasAttribute("data-index")
      ? new DOMRect(0, 0, 760, measure(this))
      : measured.call(this);
  });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      readonly callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
      }
      observe(target: Element): void {
        if (!target.hasAttribute("data-index")) return;
        queueMicrotask(() => {
          this.callback(
            [
              {
                target,
                borderBoxSize: [{ blockSize: measure(target) }],
              } as unknown as ResizeObserverEntry,
            ],
            this,
          );
        });
      }
      unobserve(): void {}
      disconnect(): void {}
    },
  );
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
};

/**
 * Changes the Text size the way a browser does, and waits until what watches
 * it has run. jsdom computes no `calc()`, so it cannot turn the step into the
 * row heights of styles/row-heights.css: `heights` names the custom
 * properties the new step changes, each with the length a browser would
 * compute for it, such as `{ "--side-height-thread-row": "56px" }`. They are
 * set on the root element, then `data-text-size` is set to `step`. When the
 * test ends, the properties and the attribute are put back as they were.
 */
export const changeTextSize = async (
  step: TextSizeStep,
  heights: Readonly<Record<string, string>>,
): Promise<void> => {
  const root = document.documentElement;
  const before = {
    step: root.dataset.textSize,
    heights: Object.keys(heights).map((name) => [name, root.style.getPropertyValue(name)] as const),
  };
  onTestFinished(() => {
    if (before.step === undefined) delete root.dataset.textSize;
    else root.dataset.textSize = before.step;
    for (const [name, value] of before.heights) root.style.setProperty(name, value);
  });
  await act(async () => {
    for (const [name, value] of Object.entries(heights)) root.style.setProperty(name, value);
    root.dataset.textSize = String(step);
    // The observer that reports the change runs in a microtask.
    await Promise.resolve();
  });
};

/**
 * Replaces `document.execCommand`, which jsdom lacks, with a spy that
 * returns true, and removes it again when the test ends. Returns the spy.
 */
export const spyOnExecCommand = () => {
  const execCommand = vi.fn<(command: string) => boolean>(() => true);
  Object.defineProperty(document, "execCommand", { value: execCommand, configurable: true });
  onTestFinished(() => {
    Reflect.deleteProperty(document, "execCommand");
  });
  return execCommand;
};

/**
 * Replaces `document.execCommand` with the browser's copy command: it fires a
 * `copy` event, so the listener of `copyText` supplies the text, and returns
 * `copies`. It is removed again when the test ends. Returns the clipboard it
 * fills, by type.
 */
export const stubCopyCommand = (copies: boolean): Map<string, string> => {
  const clipboard = new Map<string, string>();
  const execCommand = spyOnExecCommand();
  execCommand.mockImplementation((command) => {
    if (command !== "copy") return false;
    const event = new Event("copy", { cancelable: true }) as ClipboardEvent;
    Object.defineProperty(event, "clipboardData", {
      value: { setData: (type: string, text: string) => clipboard.set(type, text) },
    });
    document.dispatchEvent(event);
    return copies;
  });
  return clipboard;
};

/** Returns the text of one line of a message field, a skill chip written as `$name`. */
const readFieldLine = (line: Element): string =>
  [...line.childNodes]
    .map((node) =>
      node instanceof Element && node.hasAttribute("data-skill")
        ? `$${node.getAttribute("data-skill")}`
        : node.textContent,
    )
    .join("");

/**
 * Returns the text of a composer's message field: the text of each line,
 * joined by newlines, as the field hands it to `onTextChange`. A skill chip
 * reads as `$name`. `field` is the element with the textbox role.
 */
export const readFieldText = (field: Element): string =>
  [...field.querySelectorAll(":scope > p")].map(readFieldLine).join("\n");

/**
 * Returns the placeholder a composer's message field shows, or `null` when it
 * shows none because the field holds text. `field` is the element with the
 * textbox role.
 */
export const readFieldPlaceholder = (field: Element): string | null =>
  field.querySelector(":scope > p.is-editor-empty")?.getAttribute("data-placeholder") ?? null;

/** The reasoning effort the fixture models offer, as their one model option. */
export const EFFORT_OPTION: ModelOption = {
  id: "effort",
  label: "Reasoning effort",
  kind: "select",
  choices: [
    { value: "low", label: "Low" },
    { value: "medium", label: "Medium" },
    { value: "high", label: "High" },
  ],
  default: "medium",
};

/**
 * The Provider Account every fixture thread names, as moss probed it: Claude
 * Code, signed in, with the fixture turns' model as its default, a second
 * model, and an older one. Both current models offer `EFFORT_OPTION`.
 *
 * `SIDEBAR_FIXTURE` leaves it out, so its threads show their model's slug. A
 * test that needs model names adds it to the accounts, and
 * `FIXTURE_MODEL_PROFILE` to the model profiles.
 */
export const FIXTURE_ACCOUNT: ProviderAccount = {
  id: FIXTURE_ACCOUNT_ID,
  providerId: "anthropic/anthropic",
  kind: "subscription-per-machine",
  label: null,
  identity: "rogier@example.com",
  planLabel: "Claude Max",
  defaultHarnessId: "claude-code/claude-code",
  expiresAt: null,
  usage: [],
  failure: null,
  modelCount: 3,
  catalogReadAt: "2026-09-10T08:00:00.000Z",
  catalogError: null,
  readiness: [
    { harnessId: "claude-code/claude-code", runnerId: FIXTURE_WORLD.MOSS.id, state: "ready" },
  ],
  snapshots: [
    {
      runnerId: FIXTURE_WORLD.MOSS.id,
      harnessId: "claude-code/claude-code",
      probedAt: "2026-09-10T08:00:00.000Z",
      harnessVersion: "2.1.263",
      versionVerdict: "ok",
      auth: { status: "ok", identity: "rogier@example.com", planLabel: "Claude Max" },
      models: [
        {
          slug: "claude-sonnet-5",
          name: "Claude Sonnet 5",
          imageInput: { maxBytes: null },
          isDefault: true,
          options: [EFFORT_OPTION],
        },
        {
          slug: "claude-opus-5",
          name: "Claude Opus 5",
          imageInput: { maxBytes: null },
          options: [EFFORT_OPTION],
        },
        {
          slug: "claude-sonnet-4",
          name: "Claude Sonnet 4",
          imageInput: { maxBytes: null },
          isLegacy: true,
          options: [],
        },
      ],
    },
  ],
  createdAt: "2026-09-08T09:00:00.000Z",
  updatedAt: "2026-09-08T09:00:00.000Z",
};

/**
 * The Model Profile "Main" for `FIXTURE_ACCOUNT`: its two current models in
 * the order of the account's catalog (the Default Selection leaves out the
 * legacy one), the fixture turns' model first and the default. Every entry
 * can run on moss.
 */
export const FIXTURE_MODEL_PROFILE: ModelProfile = {
  id: "01a06d02-7800-7000-8000-000000000001",
  name: "Main",
  revision: 1,
  accounts: [
    {
      providerAccountId: FIXTURE_ACCOUNT_ID,
      harnessId: null,
      resolvedHarnessId: "claude-code/claude-code",
      selectionPending: false,
      entries: FIXTURE_ACCOUNT.snapshots[0]!.models.filter((model) => model.isLegacy !== true).map(
        (model) => ({
          providerAccountId: FIXTURE_ACCOUNT_ID,
          model: model.slug,
          harnessId: null,
          resolvedHarnessId: "claude-code/claude-code",
          name: model.name,
          options: model.options,
          imageInput: model.imageInput,
          problem: null,
          canGenerateText: true,
        }),
      ),
      newModels: [],
    },
  ],
  defaultEntry: {
    providerAccountId: FIXTURE_ACCOUNT_ID,
    model: "claude-sonnet-5",
    harnessId: null,
  },
  dismissedNewModels: [],
  createdAt: "2026-09-08T09:00:00.000Z",
  updatedAt: "2026-09-08T09:00:00.000Z",
};

/** A connected GitHub Connection, for the user "rogier". */
export const FIXTURE_GITHUB_CONNECTION: Connection = {
  id: "01a06d02-7700-7000-8000-000000000001",
  type: GITHUB_CONNECTION_TYPE,
  label: "rogier",
  displayName: "rogier",
  status: "connected",
  labels: [],
  config: {},
  feedIntervals: {},
  credentials: [],
  createdAt: "2026-09-05T09:00:00.000Z",
  updatedAt: "2026-09-05T09:00:00.000Z",
};

/**
 * A thread as the stubbed controller holds it: its session, its transcript,
 * its inputs, and its subagents with their transcripts.
 */
export interface ThreadRecords {
  readonly session: Session;
  /** The session's own agent's transcript rows, in position order. */
  readonly transcript: readonly TranscriptRow[];
  /** Every input the session was given, oldest first, whatever its status. */
  readonly inputs: readonly Input[];
  /** The session's subagents, oldest first; none when absent. */
  readonly subagents?: readonly Subagent[];
  /** Each subagent's transcript rows, in position order, by subagent id. */
  readonly subagentTranscripts?: Readonly<Record<string, readonly TranscriptRow[]>>;
  /** The skills the session has, for the composer's `$` list; none when absent. */
  readonly skills?: readonly SessionSkill[];
  /** The session's Review Comments the app draws, oldest first; none when absent. */
  readonly reviewComments?: readonly ReviewComment[];
}

/** A harness event, as a transcript row holds it. */
type HarnessEvent = TranscriptRow["event"];

/** Removes the fields every event has from each event type of `Event`. */
type OmitEventBase<Event> = Event extends unknown
  ? Omit<Event, "eventId" | "sessionId" | "at">
  : never;

/**
 * A harness event without the fields every event has, which `buildTranscript`
 * and `buildNextRows` fill in. The specimens' fixtures import it too, as a
 * type only, because this module imports vitest.
 */
export type EventBody = OmitEventBase<HarnessEvent>;

/** One event of a fixture transcript, and how many seconds after the transcript's start it happened. */
export type TranscriptStep = readonly [seconds: number, event: EventBody];

/**
 * Returns the transcript rows of `steps` for the session `sessionId`, with
 * positions from 1 and times counted from `startAt`.
 */
export const buildTranscript = (
  sessionId: string,
  startAt: string,
  steps: readonly TranscriptStep[],
): TranscriptRow[] =>
  steps.map(([seconds, body], index) => {
    const at = new Date(Date.parse(startAt) + seconds * 1000).toISOString();
    return {
      position: index + 1,
      at,
      event: { ...body, eventId: `event-${index + 1}`, sessionId, at },
    };
  });

/**
 * Returns the rows that follow `rows`, one per body, as the stream of the
 * session `sessionId` delivers them. Positions continue from the last row,
 * and every row has the last row's time. Throws when `rows` is empty.
 */
export const buildNextRows = (
  sessionId: string,
  rows: readonly TranscriptRow[],
  ...bodies: readonly EventBody[]
): TranscriptRow[] => {
  const last = rows.at(-1);
  if (last === undefined) throw new Error("buildNextRows needs at least one row to follow.");
  return bodies.map((body, index) => {
    const position = last.position + index + 1;
    return {
      position,
      at: last.at,
      event: { ...body, eventId: `event-${position}`, sessionId, at: last.at },
    };
  });
};

/** Returns the steps of a user message: its item starts and completes at once, holding the text. */
const writeUserMessage = (seconds: number, turnId: string, text: string): TranscriptStep[] => {
  const item = {
    turnId,
    itemId: `${turnId}-user`,
    kind: "user_message",
    detail: { text },
  } as const;
  return [
    [seconds, { _tag: "item.started", ...item }],
    [seconds, { _tag: "item.completed", ...item, status: "completed" }],
  ];
};

/**
 * Returns the steps of one item that runs from `from` to `to` seconds: its
 * start, the text it streams (as one row, as the controller stores a short
 * item's text) and its completion. `text` is left out for an item that
 * streams none.
 */
const runItem = (
  [from, to]: readonly [number, number],
  item: {
    readonly turnId: string;
    readonly itemId: string;
    readonly kind: Extract<HarnessEvent, { _tag: "item.started" }>["kind"];
    readonly detail?: Record<string, string>;
    readonly text?: { readonly streamKind: TapItem["streamKind"]; readonly delta: string };
  },
): TranscriptStep[] => {
  const { text, ...fields } = item;
  return [
    [from, { _tag: "item.started", ...fields }],
    ...(text === undefined
      ? []
      : [
          [
            to,
            { _tag: "content.delta", turnId: item.turnId, itemId: item.itemId, ...text },
          ] as const,
        ]),
    [to, { _tag: "item.completed", ...fields, status: "completed" }],
  ];
};

/** Returns an input the user sent to `sessionId` at `createdAt`, still queued. */
const buildQueuedInput = (
  id: string,
  sessionId: string,
  text: string,
  createdAt: string,
): Input => ({
  id,
  sessionId,
  source: "user",
  actor: "user",
  text,
  attachments: [],
  status: "queued",
  delivery: null,
  createdAt,
  deliveredAt: null,
  sentAt: null,
  reason: null,
  paused: false,
});

/** The item the running fixture thread's agent is writing, for a test that taps text into it. */
export const RUNNING_ITEM_ID = "turn-1-answer";

/** The rows of the running fixture thread, whose agent is writing its answer. */
const RUNNING_TRANSCRIPT = buildTranscript(FIXTURE_THREAD_IDS.flaky, "2026-09-10T09:03:30.000Z", [
  [0, { _tag: "turn.started", turnId: "turn-1", model: "claude-sonnet-5" }],
  ...writeUserMessage(
    0,
    "turn-1",
    "The webhook tests fail about one run in five. Find out why and fix it.",
  ),
  ...runItem([2, 21], {
    turnId: "turn-1",
    itemId: "turn-1-rerun",
    kind: "command_execution",
    detail: { command: "bun test test/webhooks --rerun-each 20" },
    text: { streamKind: "command_output", delta: "57 pass\n3 fail\n" },
  }),
  [
    22,
    { _tag: "item.started", turnId: "turn-1", itemId: RUNNING_ITEM_ID, kind: "assistant_message" },
  ],
  [
    24,
    {
      _tag: "content.delta",
      turnId: "turn-1",
      itemId: RUNNING_ITEM_ID,
      streamKind: "assistant_text",
      delta: "The three failures share one cause: ",
    },
  ],
]);

/** The subagent the `delegating` fixture thread's agent started, still running. */
export const FIXTURE_SUBAGENT: Subagent = {
  id: "agent-1",
  sessionId: FIXTURE_THREAD_IDS.flaky,
  itemId: "turn-1-delegate",
  description: "Find the flaky webhook test",
  agentType: "Explore",
  status: "running",
  toolCalls: 1,
  startedAt: "2026-09-10T09:03:40.000Z",
};

/** The item `FIXTURE_SUBAGENT` is writing, for a test that taps text into it. */
export const SUBAGENT_RUNNING_ITEM_ID = "agent-1-turn-1-answer";

/** The rows of `FIXTURE_SUBAGENT`'s transcript: its brief, one command, and the answer it is writing. */
const SUBAGENT_TRANSCRIPT = buildTranscript(FIXTURE_THREAD_IDS.flaky, "2026-09-10T09:03:40.000Z", [
  [0, { _tag: "turn.started", turnId: "agent-1-turn-1", model: "claude-haiku-5" }],
  ...writeUserMessage(0, "agent-1-turn-1", "Find which webhook test fails, and why."),
  ...runItem([1, 4], {
    turnId: "agent-1-turn-1",
    itemId: "agent-1-turn-1-grep",
    kind: "command_execution",
    detail: { command: "rg -l setTimeout test/webhooks" },
    text: { streamKind: "command_output", delta: "test/webhooks/retry.test.ts\n" },
  }),
  [
    5,
    {
      _tag: "item.started",
      turnId: "agent-1-turn-1",
      itemId: SUBAGENT_RUNNING_ITEM_ID,
      kind: "assistant_message",
    },
  ],
]);

/**
 * The fixture threads' records, for a test that opens a thread. Each thread
 * is the sidebar fixture's thread of the same name, so the sidebar and the
 * thread agree. Stub them with `buildThreadHandlers`.
 */
export const THREAD_FIXTURES = {
  /**
   * "Bump the Bun pin", idle: one finished turn with a user message, two
   * commands, an agent message, three edits, two more commands and a final
   * agent message in markdown.
   */
  finished: {
    session: FIXTURE_THREADS.bunPin,
    transcript: buildTranscript(FIXTURE_THREAD_IDS.bunPin, "2026-09-10T09:00:00.000Z", [
      [0, { _tag: "turn.started", turnId: "turn-1", model: "claude-sonnet-5" }],
      ...writeUserMessage(0, "turn-1", "Bump the Bun pin to 1.3.2 and make sure CI still passes."),
      ...runItem([2, 5], {
        turnId: "turn-1",
        itemId: "turn-1-reasoning",
        kind: "reasoning",
        text: { streamKind: "reasoning_text", delta: "Find every place the version is pinned." },
      }),
      ...runItem([5, 6], {
        turnId: "turn-1",
        itemId: "turn-1-cat",
        kind: "command_execution",
        detail: { command: "cat .bun-version" },
        text: { streamKind: "command_output", delta: "1.3.1\n" },
      }),
      ...runItem([6, 8], {
        turnId: "turn-1",
        itemId: "turn-1-search",
        kind: "command_execution",
        detail: { command: "rg -l 1.3.1 --glob '!node_modules'" },
        text: {
          streamKind: "command_output",
          delta: ".bun-version\n.github/workflows/ci.yml\n.github/workflows/release.yml\n",
        },
      }),
      ...runItem([9, 12], {
        turnId: "turn-1",
        itemId: "turn-1-plan",
        kind: "assistant_message",
        text: {
          streamKind: "assistant_text",
          delta: "The pin lives in `.bun-version` and in two workflows. I'll update all three.",
        },
      }),
      ...runItem([13, 14], {
        turnId: "turn-1",
        itemId: "turn-1-edit-version",
        kind: "file_change",
        detail: { path: ".bun-version" },
      }),
      ...runItem([14, 16], {
        turnId: "turn-1",
        itemId: "turn-1-edit-ci",
        kind: "file_change",
        detail: { path: ".github/workflows/ci.yml" },
      }),
      ...runItem([16, 18], {
        turnId: "turn-1",
        itemId: "turn-1-edit-release",
        kind: "file_change",
        detail: { path: ".github/workflows/release.yml" },
      }),
      ...runItem([19, 41], {
        turnId: "turn-1",
        itemId: "turn-1-install",
        kind: "command_execution",
        detail: { command: "bun install" },
        text: { streamKind: "command_output", delta: "412 packages installed [21.40s]\n" },
      }),
      ...runItem([41, 128], {
        turnId: "turn-1",
        itemId: "turn-1-test",
        kind: "command_execution",
        detail: { command: "bun test" },
        text: { streamKind: "command_output", delta: "1204 pass\n0 fail\n" },
      }),
      ...runItem([129, 134], {
        turnId: "turn-1",
        itemId: "turn-1-answer",
        kind: "assistant_message",
        text: {
          streamKind: "assistant_text",
          delta:
            "Done. The pin is now **1.3.2** in:\n\n- `.bun-version`\n- `.github/workflows/ci.yml`\n- `.github/workflows/release.yml`\n\n`bun install` and `bun test` pass.",
        },
      }),
      [134, { _tag: "turn.completed", turnId: "turn-1", state: "completed" }],
    ]),
    inputs: [],
  },
  /**
   * "Fix flaky webhook tests", busy: a turn that ran one command and whose
   * agent is writing its answer, `RUNNING_ITEM_ID`, with the first words
   * stored.
   */
  running: { session: FIXTURE_THREADS.flaky, transcript: RUNNING_TRANSCRIPT, inputs: [] },
  /**
   * "Write the retry runbook", busy and waiting on the user: the agent wrote
   * a file, said so, and asks to run `git push` (the session's open Request).
   */
  waiting: {
    session: FIXTURE_THREADS.runbook,
    transcript: buildTranscript(FIXTURE_THREAD_IDS.runbook, "2026-09-10T08:55:00.000Z", [
      [0, { _tag: "turn.started", turnId: "turn-1", model: "claude-sonnet-5" }],
      ...writeUserMessage(
        0,
        "turn-1",
        "Write a runbook for retrying failed webhook deliveries, then push it.",
      ),
      ...runItem([3, 40], {
        turnId: "turn-1",
        itemId: "turn-1-edit",
        kind: "file_change",
        detail: { path: "docs/runbooks/retry.md" },
      }),
      ...runItem([41, 43], {
        turnId: "turn-1",
        itemId: "turn-1-note",
        kind: "assistant_message",
        text: { streamKind: "assistant_text", delta: "The runbook is written. Pushing it now." },
      }),
      [
        44,
        {
          _tag: "item.started",
          turnId: "turn-1",
          itemId: FIXTURE_APPROVAL_REQUEST.itemId,
          kind: "command_execution",
          detail: { command: "git push" },
        },
      ],
      [44, { _tag: "request.opened", request: FIXTURE_APPROVAL_REQUEST }],
    ]),
    inputs: [],
  },
  /** The running thread with two messages queued behind its turn, oldest first. */
  queued: {
    session: FIXTURE_THREADS.flaky,
    transcript: RUNNING_TRANSCRIPT,
    inputs: [
      buildQueuedInput(
        "01a06d02-7700-7000-8000-000000000001",
        FIXTURE_THREAD_IDS.flaky,
        "Also check the retry test while you are there.",
        "2026-09-10T09:03:50.000Z",
      ),
      buildQueuedInput(
        "01a06d02-7700-7000-8000-000000000002",
        FIXTURE_THREAD_IDS.flaky,
        "And keep the fix to the webhooks package.",
        "2026-09-10T09:03:58.000Z",
      ),
    ],
  },
  /**
   * The running thread with one subagent, `FIXTURE_SUBAGENT`, which is
   * writing its answer.
   */
  delegating: {
    session: FIXTURE_THREADS.flaky,
    transcript: RUNNING_TRANSCRIPT,
    inputs: [],
    subagents: [FIXTURE_SUBAGENT],
    subagentTranscripts: { [FIXTURE_SUBAGENT.id]: SUBAGENT_TRANSCRIPT },
  },
  /** "Sketch the pricing page", idle: a turn that failed after its first command. */
  failed: {
    session: FIXTURE_THREADS.pricingPage,
    transcript: buildTranscript(FIXTURE_THREAD_IDS.pricingPage, "2026-09-10T09:00:30.000Z", [
      [0, { _tag: "turn.started", turnId: "turn-1", model: "claude-sonnet-5" }],
      ...writeUserMessage(0, "turn-1", "Sketch the pricing page: three tiers, monthly and yearly."),
      ...runItem([2, 3], {
        turnId: "turn-1",
        itemId: "turn-1-list",
        kind: "command_execution",
        detail: { command: "ls src/pages" },
        text: { streamKind: "command_output", delta: "index.tsx\nabout.tsx\n" },
      }),
      [
        4,
        {
          _tag: "turn.completed",
          turnId: "turn-1",
          state: "failed",
          error: "The harness stopped answering: rate limit reached.",
        },
      ],
    ]),
    inputs: [],
  },
} satisfies Readonly<Record<string, ThreadRecords>>;

/**
 * Returns the handlers that answer a thread's reads from `thread`: its
 * session, its subagents, each agent's transcript paged as the controller
 * pages it (`pageTranscriptRows`), and its inputs, newest first, as the app
 * asks for them. A transcript read for a
 * subagent the thread has no transcript for answers `not_found`.
 */
export const buildThreadHandlers = (thread: ThreadRecords): Readonly<Record<string, Handler>> => {
  const path = `/api/v1/sessions/${thread.session.id}`;
  return {
    [`GET ${path}`]: { body: thread.session },
    [`GET ${path}/subagents`]: { body: { items: thread.subagents ?? [] } },
    [`GET ${path}/transcript`]: (call) => {
      const subagentId = new URLSearchParams(call.search).get("subagentId");
      if (subagentId === null) return { body: pageTranscriptRows(thread.transcript, call.search) };
      const rows = thread.subagentTranscripts?.[subagentId];
      return rows === undefined
        ? { status: 404, body: buildErrorBody("not_found", `no subagent ${subagentId}`) }
        : { body: pageTranscriptRows(rows, call.search) };
    },
    [`GET ${path}/inputs`]: { body: { items: [...thread.inputs].reverse() } },
    [`GET ${path}/skills`]: { body: { items: thread.skills ?? [], skipped: [] } },
    [`GET ${path}/review-comments`]: { body: { items: thread.reviewComments ?? [] } },
  };
};

/** Returns the id the stubbed controller gives the `n`th comment it creates, from 1. */
export const buildCreatedCommentId = (n: number): string =>
  `01a23c00-0000-7000-8000-0000000c${String(n).padStart(4, "0")}`;

/** How many created comments the stub answers updates and deletes for. */
const CREATED_COMMENT_SLOTS = 5;

/**
 * Plays the controller's Review Comments of the session `sessionId`, which
 * hold `comments` at first: the list answers what the writes left; a create
 * stores an `open` comment of its anchor, body and origin, as the controller
 * does for the user's too, with the id `buildCreatedCommentId` gives it, or
 * answers the active comment that already quotes the same outside thread; an
 * update changes the comment; an include includes the comments it names; and
 * a delete removes it. `comments` is the live
 * array, so a test can read or change what the controller holds.
 */
export const buildReviewCommentHandlers = (
  sessionId: string,
  comments: ReviewComment[],
): Readonly<Record<string, Handler>> => {
  const at = "2026-09-10T09:20:00.000Z";
  let createdCount = 0;
  const ids = [
    ...comments.map((comment) => comment.id),
    ...Array.from({ length: CREATED_COMMENT_SLOTS }, (_, index) =>
      buildCreatedCommentId(index + 1),
    ),
  ];
  const writes = ids.flatMap((id): (readonly [string, Handler])[] => [
    [
      `PATCH /api/v1/review-comments/${id}`,
      (call) => {
        const index = comments.findIndex((comment) => comment.id === id);
        comments[index] = { ...comments[index]!, ...(call.body as object), updatedAt: at };
        return { body: comments[index] };
      },
    ],
    [
      `DELETE /api/v1/review-comments/${id}`,
      () => {
        comments.splice(
          comments.findIndex((comment) => comment.id === id),
          1,
        );
        return { body: {} };
      },
    ],
  ]);
  return {
    [`GET /api/v1/sessions/${sessionId}/review-comments`]: () => ({
      body: { items: comments.filter((comment) => comment.state !== "dismissed") },
    }),
    [`POST /api/v1/sessions/${sessionId}/review-comments/include`]: (call) => {
      const { commentIds } = call.body as { readonly commentIds: readonly string[] };
      const results = commentIds.map((id) => {
        const index = comments.findIndex((each) => each.id === id);
        comments[index] = { ...comments[index]!, state: "included", updatedAt: at };
        return { _tag: "included", comment: comments[index] };
      });
      return { body: { results } };
    },
    [`POST /api/v1/sessions/${sessionId}/review-comments`]: (call) => {
      const payload = call.body as Pick<ReviewComment, "anchor" | "body" | "origin">;
      // A comment that quotes an outside thread the session already has an active comment
      // for answers with that comment, as the controller does.
      const threadId = payload.origin?.externalThreadId;
      const twin = comments.find(
        (comment) =>
          threadId !== undefined &&
          comment.origin?.entityId === payload.origin?.entityId &&
          comment.origin?.externalThreadId === threadId &&
          (comment.state === "open" || comment.state === "included"),
      );
      if (twin !== undefined) return { body: twin };
      createdCount += 1;
      const comment: ReviewComment = {
        id: buildCreatedCommentId(createdCount),
        sessionId,
        anchor: payload.anchor,
        body: payload.body,
        ...(payload.origin === undefined ? {} : { origin: payload.origin }),
        state: "open",
        createdAt: at,
        createdBy: "user",
        updatedAt: at,
      };
      comments.push(comment);
      return { body: comment };
    },
    ...Object.fromEntries(writes),
  };
};

/** An assistant's Conversation as the stubbed controller holds it. */
export interface ConversationRecords {
  readonly assistant: Assistant;
  /** The current session of the assistant's main conversation, or `null` when none has started. */
  readonly session: Session | null;
  /**
   * The Conversation's messages, oldest first. The stubbed send adds the
   * message it stores to the end, and a test may add messages too, as the
   * controller does when a reply is stored.
   */
  readonly messages: ConversationMessage[];
  /** The current session's transcript, oldest first. None when absent. */
  readonly transcript?: readonly TranscriptRow[];
}

/** The time of the first fixture message; each later one is a minute after the one before. */
const FIRST_MESSAGE_AT = Date.parse("2026-09-10T09:00:00.000Z");

/**
 * Returns the message at `position` of `assistant`'s main conversation, with
 * every field the contract requires. It is the owner's unless `over` says
 * otherwise; a reply or a notice is signed with the assistant's name. Its time
 * is `position` minutes after 09:00 on 10 September 2026, unless `over` sets
 * `createdAt`.
 */
export const buildFixtureMessage = (
  assistant: Assistant,
  over: Partial<ConversationMessage> & Pick<ConversationMessage, "position" | "text">,
): ConversationMessage => {
  const senderRole = over.senderRole ?? "owner";
  return {
    id: `01a06d02-d000-7000-8000-${over.position.toString().padStart(12, "0")}`,
    conversationId: assistant.mainConversationId,
    containerKey: null,
    senderRole,
    senderLabel: senderRole === "owner" ? "rogier" : assistant.name,
    sessionId: null,
    turnId: null,
    itemId: null,
    actor: senderRole === "owner" ? "user" : "system",
    createdAt: new Date(FIRST_MESSAGE_AT + over.position * 60_000).toISOString(),
    ...over,
  };
};

/**
 * Answers a read of a page of `messages`, newest first, as the controller
 * does: `limit` messages at most, starting below the position the cursor
 * holds, with a cursor to the next page while older messages remain.
 */
const answerMessagePage = (messages: readonly ConversationMessage[], call: Call): Answer => {
  const search = new URLSearchParams(call.search);
  const limit = Number(search.get("limit") ?? "50");
  const before = Number(search.get("cursor") ?? Infinity);
  const older = messages.filter((message) => message.position < before).reverse();
  const items = older.slice(0, limit);
  const last = items.at(-1);
  return {
    body: {
      items,
      ...(older.length > limit && last !== undefined ? { nextCursor: String(last.position) } : {}),
    },
  };
};

/**
 * Returns the handlers that answer an assistant's Conversation from
 * `records`: its messages a page at a time, newest first; the send, which
 * stores the owner's message after the last one and returns it; and, when a
 * session has started, its transcript as one page, newest first, as the
 * Conversation reads its running turn.
 */
export const buildConversationHandlers = (
  records: ConversationRecords,
): Readonly<Record<string, Handler>> => {
  const { assistant, session, messages, transcript = [] } = records;
  const path = `/api/v1/conversations/${assistant.mainConversationId}/messages`;
  return {
    [`GET ${path}`]: (call) => answerMessagePage(messages, call),
    [`POST ${path}`]: (call) => {
      const message = buildFixtureMessage(assistant, {
        position: (messages.at(-1)?.position ?? 0) + 1,
        text: (call.body as { readonly text: string }).text,
      });
      messages.push(message);
      return { body: message };
    },
    ...(session === null
      ? {}
      : {
          [`GET /api/v1/sessions/${session.id}/transcript`]: {
            body: { items: [...transcript].reverse() },
          },
        }),
  };
};

/**
 * Stubs the global `fetch` for this test with one that responds from
 * `handlers`, keyed `METHOD /path`, and returns the calls it receives.
 *
 * Some reads answer by default, unless a handler says otherwise, because
 * every signed-in start makes them:
 *
 * - `GET /api/v1/setup` answers that setup is complete; the entry guard reads
 *   it on every start.
 * - `POST /api/v1/auth/ws-ticket` answers with a ticket, so the live
 *   connection opens.
 * - The sidebar's reads answer from `NO_SIDEBAR_RECORDS`.
 * - `GET /api/v1/runner-metrics` answers an empty page, because both Fleet
 *   pages read their graphs' history as they open.
 * - `GET /api/v1/initiatives` answers an empty page, because Work reads the
 *   open Initiatives as it opens and draws no board without them.
 *
 * Any other unstubbed path returns 404, so a test that forgot a route notices.
 */
export const stubApi = (handlers: Readonly<Record<string, Handler>> = {}): readonly Call[] => {
  const { fetch, calls } = createApiStub({
    ...BOOT_HANDLERS,
    ...buildSidebarHandlers(NO_SIDEBAR_RECORDS),
    ...handlers,
  });
  vi.stubGlobal("fetch", fetch);
  return calls;
};

/** The live connection of a rendered app, with the controller's end played by the test. */
export interface LiveStub {
  /** Returns the topics the app is subscribed to on its current socket, oldest first. */
  readonly readTopics: () => readonly string[];
  /**
   * Returns how many times the app has subscribed to `topic` on its current
   * socket, including subscriptions it has ended since. A subscription that
   * was dropped and made again counts twice, which `readTopics` cannot show.
   */
  readonly countSubscriptions: (topic: string) => number;
  /** Checks whether the app's current socket is open. `false` before the app opens one. */
  readonly isConnected: () => boolean;
  /**
   * Sends the app an invalidation on its subscription to `topic`, naming `ids`.
   * Throws when the app has no socket or no subscription to `topic`. The
   * `options` are:
   *
   * - `kind`: what happened to the ids; `updated` when left out.
   * - `conversationIds`: maps each session a `session` push names to its
   *   conversation, as the controller sends it; leave it out to play a
   *   controller that does not send it.
   * - `derived`: marks a `task` push as one the Task's sessions, runs or
   *   summary caused, with no change to its own record.
   */
  readonly pushInvalidation: (
    topic: MutableLiveTopic,
    ids?: readonly string[],
    options?: {
      readonly kind?: "created" | "updated" | "deleted";
      readonly conversationIds?: Readonly<Record<string, string | null>>;
      readonly derived?: boolean;
    },
  ) => void;
  /**
   * Sends the app stored rows on its subscription to `session:<sessionId>:stream`,
   * or to the subagent `subagentId`'s stream when it is given, with the last
   * row's position as the cursor, as the controller does. Throws when the app
   * has no socket or no such subscription.
   */
  readonly pushStreamRows: (
    sessionId: string,
    rows: readonly TranscriptRow[],
    subagentId?: string,
  ) => void;
  /**
   * Sends the app an empty replay on its subscription to
   * `session:<sessionId>:stream`, with the subscription's cursor. The
   * controller answers every stream subscription with the rows written after
   * its cursor first, even when there are none, so the rows pushed after the
   * replay are live rows. `subagentId` sends it on that subagent's stream.
   * Throws when the app has no socket or no such subscription.
   */
  readonly pushEmptyReplay: (sessionId: string, subagentId?: string) => void;
  /**
   * Sends the app token deltas on its subscription to `session:<sessionId>:tap`,
   * or to the subagent `subagentId`'s tap when it is given. Throws when the
   * app has no socket or no such subscription.
   */
  readonly pushTaps: (sessionId: string, taps: readonly TapItem[], subagentId?: string) => void;
  /**
   * Rejects the cursor of the app's subscription to `session:<sessionId>:stream`,
   * as the controller does when the transcript's log was replaced. The live
   * connection then tells the app to read the transcript again, and
   * subscribes again from the head.
   */
  readonly resetStream: (sessionId: string) => void;
  /**
   * Sends the app a message on `session:<sessionId>:stream` that it cannot
   * decode, as a newer controller sends after it changed a row's shape, on the
   * subagent `subagentId`'s stream when it is given. Throws when the app has
   * no socket or no such subscription.
   */
  readonly pushUnreadableStreamMessage: (sessionId: string, subagentId?: string) => void;
  /**
   * Stops the app's current socket from answering a new subscription to
   * `topic` with the controller's first push, so the test can play the time
   * before it arrives. `pushInvalidation` then sends it.
   */
  readonly withholdFirstPush: (topic: MutableLiveTopic) => void;
  /** Closes the app's current socket from the controller's end, as a restart or a sleep does. */
  readonly drop: () => void;
  /**
   * Waits until the app's socket is open with the shell's subscriptions, the
   * controller's first push on each has arrived, and the reads those pushes
   * started have finished. A test that counts the app's requests calls it
   * first, so the reads the first pushes cause are not counted as its own.
   */
  readonly waitForFirstPushes: () => Promise<void>;
}

/**
 * The live connections the current test's app built. A connection keeps its
 * keepalive and its reconnects running even after the app that started it
 * unmounts, so one left behind would still act during the next test.
 */
const started: Live[] = [];

const scheduleCleanup = (): void => {
  onTestFinished(async () => {
    // Unmount the app first. Otherwise a navigation still in flight could mount
    // the shell after the stop and start a connection that nothing stops.
    cleanup();
    await Promise.all(started.splice(0).map((live) => live.stop()));
    vi.unstubAllGlobals();
  });
};

/**
 * Stubs the global `WebSocket` for this test, builds the router context the
 * way `main.tsx` does with `fake` as the bridge, and returns the context with
 * a `LiveStub` for its live connection. The app builds its live connection
 * with no socket factory of its own, so the stub has to replace the global.
 */
export const buildTestContext = async (
  fake: FakeBridge,
): Promise<{ readonly context: RouterContext; readonly live: LiveStub }> => {
  const sockets: StubSocket[] = [];
  const dial = stubWebSocketInto(sockets);
  // A function called with `new` that returns an object gives that object,
  // so `new WebSocket(url)` returns the stub.
  vi.stubGlobal("WebSocket", function (url: string) {
    return dial(url);
  });
  scheduleCleanup();
  const context = await buildRouterContext(fake.bridge);
  // Tests never sleep through TanStack Query's 1s+2s+4s exponential backoff.
  context.queryClient.setDefaultOptions({
    ...context.queryClient.getDefaultOptions(),
    queries: { ...context.queryClient.getDefaultOptions().queries, retryDelay: 0 },
  });
  if (context.controller !== null) started.push(context.controller.live);

  const readSocket = (): StubSocket => {
    const socket = sockets.at(-1);
    if (socket === undefined) throw new Error("the app has not opened a socket");
    return socket;
  };
  const live: LiveStub = {
    readTopics: () =>
      sockets
        .at(-1)
        ?.subscriptions()
        .map((each) => each.topic) ?? [],
    countSubscriptions: (topic) =>
      sockets
        .at(-1)
        ?.calls("subscribe")
        .filter((frame) => (frame.payload as { readonly topic: string }).topic === topic).length ??
      0,
    isConnected: () => sockets.at(-1)?.readyState === 1,
    pushInvalidation: (
      topic,
      ids = [],
      { kind = "updated", conversationIds, derived = false } = {},
    ) => {
      readSocket().push(topic, {
        _tag: "invalidate",
        ids,
        kind,
        ...(conversationIds === undefined ? {} : { conversationIds }),
        ...(derived ? { derived: true } : {}),
      });
    },
    pushStreamRows: (sessionId, rows, subagentId) => {
      const last = rows.at(-1);
      readSocket().push(buildAgentStreamTopic(sessionId, subagentId), {
        _tag: "delta",
        ...(last === undefined ? {} : { cursor: String(last.position) }),
        items: rows,
      });
    },
    pushEmptyReplay: (sessionId, subagentId) => {
      const socket = readSocket();
      const topic = buildAgentStreamTopic(sessionId, subagentId);
      const { cursor } = socket.findSubscription(topic);
      socket.push(topic, { _tag: "delta", cursor, items: [] });
    },
    pushTaps: (sessionId, taps, subagentId) => {
      readSocket().push(buildAgentTapTopic(sessionId, subagentId), { _tag: "delta", items: taps });
    },
    resetStream: (sessionId) => {
      const socket = readSocket();
      socket.fail(socket.findSubscription(buildSessionStreamTopic(sessionId)).requestId, {
        error: {
          code: "validation",
          message: "cursor is past the end of the log",
          details: { issues: [] },
        },
      });
    },
    pushUnreadableStreamMessage: (sessionId, subagentId) => {
      readSocket().push(buildAgentStreamTopic(sessionId, subagentId), {
        _tag: "from-the-future",
      });
    },
    withholdFirstPush: (topic) => {
      readSocket().withholdFirstPush(topic);
    },
    drop: () => {
      readSocket().drop();
    },
    waitForFirstPushes: async () => {
      await waitFor(() => {
        if (!live.isConnected() || !live.readTopics().includes("session")) {
          throw new Error("the shell has not subscribed yet");
        }
      });
      // The stub answers a subscription in a microtask, and the reads the
      // answer starts begin after it is decoded, so let those run first.
      await new Promise((resolve) => setTimeout(resolve, 0));
      // The pushes gather for `SHARED_READ_WINDOW_MS` before any read starts, so a read they cause
      // does not exist yet. This timer is set after the window's own, so it ends after it.
      await new Promise((resolve) => setTimeout(resolve, SHARED_READ_WINDOW_MS));
      await waitFor(() => {
        if (context.queryClient.isFetching() > 0) throw new Error("reads are still running");
      });
    },
  };
  return { context, live };
};

/** What `startApp` and `renderApp` return. */
export interface RenderedApp {
  readonly router: ReturnType<typeof createAppRouter>;
  readonly context: RouterContext;
  readonly live: LiveStub;
}

/**
 * Boots the app the way `main.tsx` does, with `fake` as the bridge, and
 * renders it at once, while the first navigation is still running. For a test
 * of what the window shows while the entry guard waits. Stub the API with
 * `stubApi` first.
 */
export const startApp = async (fake: FakeBridge): Promise<RenderedApp> => {
  const { context, live } = await buildTestContext(fake);
  const router = createAppRouter(context);
  render(<RouterProvider router={router} />);
  return { router, context, live };
};

/**
 * Boots the app the way `main.tsx` does, with `fake` as the bridge, and
 * renders it once the first navigation, entry guard included, has settled.
 * Stub the API with `stubApi` first.
 *
 * The app starts where it would at launch, unless `path` is given: at `/`,
 * or at the last screen when one is stored for the controller (see
 * `last-screen.ts`). A path lets a test open a screen, such as a thread at
 * `/threads/<id>`, without clicking its way there.
 *
 * A read that fails is tried again three times, over seven seconds, before
 * its screen shows the failure. `retryFailedReads: false` shows it at once,
 * for a test of the failure.
 */
export const renderApp = async (
  fake: FakeBridge,
  {
    path,
    retryFailedReads = true,
  }: { readonly path?: string; readonly retryFailedReads?: boolean } = {},
): Promise<RenderedApp> => {
  const { context, live } = await buildTestContext(fake);
  if (!retryFailedReads) {
    context.queryClient.setDefaultOptions({
      ...context.queryClient.getDefaultOptions(),
      queries: { ...context.queryClient.getDefaultOptions().queries, retry: false },
    });
  }
  const router = createAppRouter(context);
  if (path !== undefined) router.history.replace(path);
  await router.load();
  render(<RouterProvider router={router} />);
  return { router, context, live };
};
