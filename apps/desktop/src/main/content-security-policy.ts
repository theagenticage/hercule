/**
 * The Content-Security-Policy main sends with every file of the renderer.
 * Spec 17 (§Content-Security-Policy) owns the policy; this module builds it.
 */

/** Returns the WebSocket origin that goes with an http or https URL: `ws:` or `wss:`, same host. */
const buildWebSocketOrigin = (url: URL): string =>
  `${url.protocol === "https:" ? "wss:" : "ws:"}//${url.host}`;

/** Returns the origins the page may connect to at `url`: its HTTP origin and its WebSocket origin. */
const buildConnectSources = (url: string): ReadonlyArray<string> => {
  const parsed = new URL(url);
  return [parsed.origin, buildWebSocketOrigin(parsed)];
};

/**
 * Builds the renderer's Content-Security-Policy.
 *
 * - `controllerUrl` is the saved controller's URL, or `null` before one is
 *   saved. The page may connect to that controller's origin, over HTTP and
 *   over its WebSocket, and nowhere else. With no controller it may connect
 *   nowhere: `connect-src 'none'`.
 * - `devServerUrl` is the renderer's Vite dev server in development, and
 *   `null` in the packaged app. In development the page also connects to the
 *   dev server for hot reloading, and runs the inline script Vite injects.
 *   The packaged app never allows either.
 *
 * Both URLs must be http or https URLs. The settings only ever hold such a
 * URL, and the dev script always passes one.
 *
 * Two relaxations hold in the packaged app too:
 *
 * - `script-src` allows `'wasm-unsafe-eval'`: the syntax highlighter compiles
 *   its WebAssembly from bytes inside its own chunk. It allows no `eval` and
 *   no inline script;
 * - `style-src` allows `'unsafe-inline'`: the diff view draws with inline
 *   `style` attributes and `<style>` elements in its shadow roots.
 *
 * Frames may come from the controller's origin only, and with no controller
 * from nowhere: the artifact frame (spec 13 §The artifact frame), which the
 * renderer embeds sandboxed, is served by the controller.
 *
 * Images may also come from:
 *
 * - `blob:` URLs: the renderer reads an attached image with the token in a
 *   header and shows its bytes through an object URL, so the token never
 *   goes into an image's URL;
 * - any HTTPS address: a signal's blocks carry images from their source,
 *   such as an author's avatar, and the Inbox draws them inline. What loading
 *   them tells their host is tracked in #503.
 */
export const buildContentSecurityPolicy = (
  controllerUrl: string | null,
  devServerUrl: string | null,
): string => {
  const connectSources = [
    ...(controllerUrl === null ? [] : buildConnectSources(controllerUrl)),
    ...(devServerUrl === null ? [] : buildConnectSources(devServerUrl)),
  ];
  const inlineScript = devServerUrl === null ? "" : " 'unsafe-inline'";
  return [
    "default-src 'self'",
    `script-src 'self' 'wasm-unsafe-eval'${inlineScript}`,
    `connect-src ${connectSources.length === 0 ? "'none'" : connectSources.join(" ")}`,
    `frame-src ${controllerUrl === null ? "'none'" : new URL(controllerUrl).origin}`,
    "img-src 'self' data: blob: https:",
    "font-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'none'",
  ].join("; ");
};
