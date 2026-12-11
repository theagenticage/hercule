/**
 * The security hooks main installs on every web contents and every session
 * the app creates. Spec 17 (§Security baseline) owns the rules. Every rule
 * refuses outright except one: which links open in the browser. `isHttpUrl`
 * makes that decision and is tested without Electron.
 */
import { shell, type Session, type WebContents } from "electron";
import * as Effect from "effect/Effect";
import { isHttpUrl } from "../ipc/http-url";
import type { LinkOpenOutcome } from "../ipc/contract";

/**
 * Opens an `http:` or `https:` URL in the default browser. Returns `Opened`,
 * or `NotOpened` with a sentence for the user when the URL is not a web
 * address or the system could not open it. The returned effect never fails.
 *
 * A URL can carry the one-time `state` of a sign-in in its query, so neither
 * the returned reason nor the log line holds more than the scheme and host,
 * and neither holds the system's own error message, which may repeat the URL.
 *
 * `shell.openExternal` is read when a link is opened, not when this module
 * loads, so an end-to-end test can replace it and see the URL without a
 * browser opening.
 */
export const openInBrowser = (url: string): Effect.Effect<LinkOpenOutcome> =>
  isHttpUrl(url)
    ? Effect.tryPromise(() => shell.openExternal(url)).pipe(
        Effect.as({ _tag: "Opened" } as const),
        Effect.catch(() =>
          Effect.logWarning(`Could not open a link to ${new URL(url).origin} in the browser.`).pipe(
            Effect.as({
              _tag: "NotOpened",
              reason: "The system could not open your default browser. Check that one is set.",
            } as const),
          ),
        ),
      )
    : Effect.succeed({
        _tag: "NotOpened",
        reason: "Only a web address opens in the browser.",
      } as const);

/**
 * Opens a URL `window.open` asked for: a `mailto:` address in the mail app,
 * because an artifact's page may open one (spec 13 §13) and opens its links
 * through `window.open`; any other as `openInBrowser` does. The log line
 * names no address.
 */
const openFromWindowOpen = (url: string): Effect.Effect<unknown> =>
  /^mailto:/i.test(url)
    ? Effect.tryPromise(() => shell.openExternal(url)).pipe(
        Effect.catch(() => Effect.logWarning("Could not open a mail address in the mail app.")),
      )
    : openInBrowser(url);

/** Checks whether `url` is the artifact frame's document: `/artifact-frame/` over http or https. */
export const isArtifactFrameUrl = (url: string): boolean =>
  isHttpUrl(url) && new URL(url).pathname === "/artifact-frame/";

/**
 * Installs the security hooks on `contents`, a web contents just created:
 *
 * - it never navigates and never follows a redirect: the page stays on
 *   `app://hercule`. A link to an `http:` or `https:` URL opens in the
 *   browser instead;
 * - it opens no window: `window.open` and links to a new window are denied,
 *   and an `http:` or `https:` URL opens in the browser instead, a `mailto:`
 *   address in the mail app.
 * - a frame inside it loads the artifact frame (`/artifact-frame/`) and
 *   nothing else. An artifact's page can navigate its own frame anywhere,
 *   which no Content-Security-Policy stops, and the request would tell that
 *   address the user's IP and what the page put in the URL. The policy's
 *   `frame-src` keeps frames to the controller's origin.
 *
 * Electron's hooks are synchronous, so the link is opened by the effect
 * `runEffect` is given, which runs it on main's runtime and so logs like the
 * rest of main.
 *
 * Pinch-to-zoom needs no hook: Electron turns visual zoom off by default.
 *
 * Call it from the app's `web-contents-created` event, which fires before any
 * page loads in the new web contents.
 */
export const secureWebContents = (
  contents: WebContents,
  runEffect: (effect: Effect.Effect<void>) => void,
): void => {
  contents.on("will-navigate", (event) => {
    event.preventDefault();
    runEffect(Effect.asVoid(openInBrowser(event.url)));
  });
  contents.on("will-redirect", (event) => event.preventDefault());
  contents.on("will-frame-navigate", (event) => {
    if (!event.isMainFrame && !isArtifactFrameUrl(event.url)) event.preventDefault();
  });
  contents.setWindowOpenHandler(({ url }) => {
    runEffect(Effect.asVoid(openFromWindowOpen(url)));
    return { action: "deny" };
  });
};

/**
 * Makes `session` grant no permission, whatever a page asks for. That
 * includes the local network ones: Electron 44 turns Chromium's Local
 * Network Access checks off, so the renderer reaches a controller on
 * loopback or on the local network without them.
 *
 * Call it from the app's `session-created` event, registered before the app
 * is ready. Electron creates the default session once the app is ready, and
 * emits the event for it too, so every session the app uses is covered.
 */
export const secureSession = (session: Session): void => {
  session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.setPermissionCheckHandler(() => false);
};
