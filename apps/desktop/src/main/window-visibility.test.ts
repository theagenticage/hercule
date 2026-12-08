import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bounds, WindowState } from "./app-settings";
import {
  FIRST_SCREEN_TIMEOUT_MS,
  makeWindowVisibility,
  SHOWN_WITHOUT_FIRST_SCREEN_ERROR,
  type ShowableWindow,
} from "./window-visibility";

/** Where the stand-in window is created. */
const CREATED_AT: Bounds = { x: 40, y: 60, width: 1440, height: 900 };
/** Where the user moves it. */
const MOVED_TO: Bounds = { x: 200, y: 100, width: 1200, height: 800 };

/**
 * The arguments after the event of a `did-fail-load` for the page itself:
 * the error code, its description, the URL, and whether the main frame
 * failed.
 */
const PAGE_FAILED_TO_LOAD = [-6, "ERR_FILE_NOT_FOUND", "app://hercule/", true] as const;

/**
 * A stand-in for the window. It records each call that shows, hides or
 * focuses the window, or changes its full screen, each save and each error,
 * in `calls`.
 *
 * Like Electron's, its normal bounds are stale in full screen: they are the
 * bounds it was created at, whatever the user did since. Entering and leaving
 * full screen take an animation, so each ends only when the test calls
 * `finishEnteringFullScreen` or `finishLeavingFullScreen`.
 */
const makeWindow = () => {
  const calls: Array<string> = [];
  const saved: Array<WindowState> = [];
  const errors: Array<string> = [];
  // The listeners take the arguments Electron passes after the event, each
  // typed by the interface the stand-in fills.
  type Listener = (event: never, ...args: Array<never>) => void;
  const listeners: Array<{ event: string; listener: Listener; once: boolean }> = [];
  const emitWithEvent = (event: string, eventObject: unknown, ...args: ReadonlyArray<unknown>) => {
    for (const entry of listeners.filter((entry) => entry.event === event)) {
      if (entry.once) listeners.splice(listeners.indexOf(entry), 1);
      entry.listener(eventObject as never, ...(args as Array<never>));
    }
  };
  const emit = (event: string, ...args: ReadonlyArray<unknown>) =>
    emitWithEvent(event, {}, ...args);
  const on = (event: string, listener: Listener) =>
    listeners.push({ event, listener, once: false });
  const once = (event: string, listener: Listener) =>
    listeners.push({ event, listener, once: true });
  let fullScreen = false;
  let destroyed = false;
  let bounds = CREATED_AT;

  const window: ShowableWindow = {
    show: () => calls.push("show"),
    hide: () => calls.push("hide"),
    focus: () => calls.push("focus"),
    setFullScreen: (flag) => calls.push(`setFullScreen(${String(flag)})`),
    // Like Electron's, a destroyed window throws when it is asked anything.
    isFullScreen: () => {
      if (destroyed) throw new Error("Object has been destroyed");
      return fullScreen;
    },
    getNormalBounds: () => {
      if (destroyed) throw new Error("Object has been destroyed");
      return fullScreen ? CREATED_AT : bounds;
    },
    on,
    once,
    off: (event, listener) => {
      const index = listeners.findIndex(
        (entry) => entry.event === event && entry.listener === listener,
      );
      if (index !== -1) listeners.splice(index, 1);
    },
    webContents: { on, once },
  };
  const saveWindowState = (state: WindowState) => {
    calls.push("save");
    saved.push(state);
  };
  const logError = (message: string) => {
    calls.push("error");
    errors.push(message);
  };

  return {
    calls,
    saved,
    errors,
    /**
     * Takes over showing and hiding the stand-in, for a window saved in full
     * screen or not, whose closing hides it unless `closingWindow` says it
     * quits the app.
     */
    makeVisibility: ({
      restoreFullScreen = false,
      closingWindow = "hides",
    }: { restoreFullScreen?: boolean; closingWindow?: "hides" | "quits" } = {}) =>
      makeWindowVisibility(window, {
        restoreFullScreen,
        closingWindow,
        quitApp: () => calls.push("quitApp"),
        saveWindowState,
        logError,
      }),
    /** Emits `event`, as Electron does on the window or its web contents. */
    emit,
    /**
     * Closes the window, as the user does with its close button. Returns
     * whether the window closed: Electron closes it unless a listener
     * prevents the default.
     */
    close: () => {
      let prevented = false;
      emitWithEvent("close", {
        preventDefault: () => {
          prevented = true;
        },
      });
      return !prevented;
    },
    /** Moves the window, as the user does by dragging it. */
    moveTo: (next: Bounds) => {
      bounds = next;
      emit("moved");
    },
    /** Destroys the window, as Electron does once it has closed: it then throws when asked anything. */
    destroy: () => {
      destroyed = true;
    },
    /** Ends the animation into full screen, which resizes the window. */
    finishEnteringFullScreen: () => {
      fullScreen = true;
      emit("resized");
    },
    /** Ends the animation out of full screen. */
    finishLeavingFullScreen: () => {
      fullScreen = false;
      emit("resized");
      emit("leave-full-screen");
    },
  };
};

/**
 * Makes a stand-in window, and a visibility for it that has shown the window.
 * Closing the window hides it unless `closingWindow` says it quits the app.
 */
const makeShownWindow = (closingWindow: "hides" | "quits" = "hides") => {
  const stand = makeWindow();
  const visibility = stand.makeVisibility({ closingWindow });
  visibility.showWindowFirstTime();
  stand.calls.length = 0;
  return { ...stand, visibility };
};

beforeEach(() => {
  // Only the timers are faked: a fake `performance` would drop the marks.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(() => {
  vi.useRealTimers();
  performance.clearMarks("window-shown");
});

describe("the first show", () => {
  it("shows once on first screen report (not ready-to-show), marks performance, and restores full screen", () => {
    const { calls, makeVisibility, emit } = makeWindow();
    const visibility = makeVisibility();
    emit("ready-to-show");
    expect(calls).toEqual([]);

    visibility.showWindowFirstTime();
    visibility.showWindowFirstTime();
    vi.advanceTimersByTime(FIRST_SCREEN_TIMEOUT_MS);
    emit("did-fail-load", ...PAGE_FAILED_TO_LOAD);
    emit("render-process-gone", { reason: "crashed" });
    expect(calls).toEqual(["show"]);
    expect(performance.getEntriesByName("window-shown")).toHaveLength(1);

    const fullScreen = makeWindow();
    fullScreen.makeVisibility({ restoreFullScreen: true }).showWindowFirstTime();
    expect(fullScreen.calls).toEqual(["show", "setFullScreen(true)"]);
  });

  it("shows after 3s from ready-to-show when first screen never reports, and never if closed first", () => {
    const { calls, errors, makeVisibility, emit } = makeWindow();
    makeVisibility();
    vi.advanceTimersByTime(10 * FIRST_SCREEN_TIMEOUT_MS);
    expect(calls).toEqual([]);

    emit("ready-to-show");
    vi.advanceTimersByTime(FIRST_SCREEN_TIMEOUT_MS - 1);
    expect(calls).toEqual([]);

    vi.advanceTimersByTime(1);
    expect(calls).toEqual(["error", "show"]);
    expect(errors[0]!.startsWith(SHOWN_WITHOUT_FIRST_SCREEN_ERROR)).toBe(true);

    const closedEarly = makeWindow();
    closedEarly.makeVisibility();
    closedEarly.emit("ready-to-show");
    closedEarly.emit("closed");
    vi.advanceTimersByTime(FIRST_SCREEN_TIMEOUT_MS);
    expect(closedEarly.calls).toEqual([]);
  });

  it("shows immediately on main-frame load failure or renderer exit, ignoring subframes and ERR_ABORTED", () => {
    const loadFail = makeWindow();
    loadFail.makeVisibility();
    loadFail.emit(
      "did-fail-load",
      -105,
      "ERR_NAME_NOT_RESOLVED",
      "https://example.invalid/",
      false,
    );
    loadFail.emit("did-fail-load", -3, "ERR_ABORTED", "app://hercule/", true);
    expect(loadFail.calls).toEqual([]);

    loadFail.emit("did-fail-load", ...PAGE_FAILED_TO_LOAD);
    expect(loadFail.calls).toEqual(["error", "show"]);
    expect(loadFail.errors[0]).toContain("its page failed to load");

    const crashed = makeWindow();
    crashed.makeVisibility();
    crashed.emit("ready-to-show");
    crashed.emit("render-process-gone", { reason: "crashed" });
    expect(crashed.calls).toEqual(["error", "show"]);
    expect(crashed.errors[0]).toContain("its renderer process exited (crashed)");
  });
});

describe("showWindow", () => {
  it("ignores calls before first show, and shows and focuses afterward", () => {
    const unshown = makeWindow();
    unshown.makeVisibility().showWindow();
    expect(unshown.calls).toEqual([]);

    const { visibility, calls } = makeShownWindow();
    visibility.showWindow();
    expect(calls).toEqual(["show", "focus"]);
  });
});

describe("closing the window, where it hides the window", () => {
  it("saves bounds and hides a normal window", () => {
    const { close, calls, saved, moveTo } = makeShownWindow();
    moveTo(MOVED_TO);
    expect(close()).toBe(false);
    expect(calls).toEqual(["save", "hide"]);
    expect(saved).toEqual([{ bounds: MOVED_TO, fullScreen: false }]);
  });

  it("saves pre-fullscreen bounds and exits full screen before hiding", () => {
    const { close, calls, saved, moveTo, finishEnteringFullScreen, finishLeavingFullScreen } =
      makeShownWindow();
    moveTo(MOVED_TO);
    finishEnteringFullScreen();

    close();
    expect(calls).toEqual(["save", "setFullScreen(false)"]);
    expect(saved).toEqual([{ bounds: MOVED_TO, fullScreen: true }]);

    finishLeavingFullScreen();
    expect(calls).toEqual(["save", "setFullScreen(false)", "hide"]);
  });

  it("cancels pending hide if re-shown while leaving full screen (even if closed twice)", () => {
    const { visibility, close, calls, finishEnteringFullScreen, finishLeavingFullScreen } =
      makeShownWindow();
    finishEnteringFullScreen();

    close();
    close();
    visibility.showWindow();
    finishLeavingFullScreen();
    expect(calls).toContain("show");
    expect(calls).not.toContain("hide");
  });
});

describe("closing the window, where it quits the app", () => {
  it("quits on close, saves once on prepareToQuit, allows closing, and does not touch a destroyed window", () => {
    const { visibility, close, destroy, calls, saved, moveTo } = makeShownWindow("quits");
    moveTo(MOVED_TO);

    expect(close()).toBe(false);
    expect(calls).toEqual(["quitApp"]);

    visibility.prepareToQuit();
    expect(close()).toBe(true);
    destroy();
    expect(() => visibility.prepareToQuit()).not.toThrow();
    expect(calls).toEqual(["quitApp", "save"]);
    expect(saved).toEqual([{ bounds: MOVED_TO, fullScreen: false }]);
  });
});

describe("prepareToQuit", () => {
  it("saves nothing before first show, saves pre-fullscreen bounds, and lets hidden windows close", () => {
    const unshown = makeWindow();
    unshown.makeVisibility().prepareToQuit();
    expect(unshown.saved).toEqual([]);

    const full = makeShownWindow();
    full.moveTo(MOVED_TO);
    full.finishEnteringFullScreen();
    full.visibility.prepareToQuit();
    expect(full.saved).toEqual([{ bounds: MOVED_TO, fullScreen: true }]);

    const hidden = makeShownWindow();
    hidden.finishEnteringFullScreen();
    expect(hidden.close()).toBe(false);
    hidden.finishLeavingFullScreen();
    hidden.visibility.prepareToQuit();
    expect(hidden.saved).toEqual([{ bounds: CREATED_AT, fullScreen: true }]);
    expect(hidden.close()).toBe(true);
  });

  it("saves again once a hidden window is shown again", () => {
    const { visibility, close, saved, moveTo } = makeShownWindow();
    close();
    visibility.showWindow();
    moveTo(MOVED_TO);

    visibility.prepareToQuit();
    expect(saved).toEqual([
      { bounds: CREATED_AT, fullScreen: false },
      { bounds: MOVED_TO, fullScreen: false },
    ]);
  });
});
