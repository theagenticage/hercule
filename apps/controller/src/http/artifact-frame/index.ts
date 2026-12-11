/**
 * Serves the artifact frame (spec 13, "The artifact frame"): the one document
 * every client embeds in `<iframe sandbox="allow-scripts">` to show an
 * Artifact, at `/artifact-frame/`, and the app's fonts it uses, at
 * `/artifact-frame/fonts/<file>`. Neither holds user data: a host reads a
 * revision with its own bearer and posts it into the frame.
 *
 * They are routes rather than files of the web bundle, so they are served
 * with no bundle, and a request for a font that does not exist gets a 404
 * rather than the web app's `index.html`.
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

/**
 * The frame's own policy, which sandboxes it even where a host forgets to:
 * its scripts and styles are inline or the controller's, its images are
 * inline, its fonts the controller's, and it connects nowhere and posts no
 * form. It names no `frame-ancestors`, because every client embeds it.
 */
const FRAME_POLICY = [
  "sandbox allow-scripts",
  "default-src 'none'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src data: blob:",
  "font-src 'self'",
  "connect-src 'none'",
  "form-action 'none'",
].join("; ");

/**
 * The headers of every response under `/artifact-frame/`. A sandboxed frame's
 * origin is opaque, so its own requests for the fonts are cross-origin, and
 * the files are public.
 */
const headers = (cacheControl: string) => ({
  "cache-control": cacheControl,
  "content-security-policy": FRAME_POLICY,
  "access-control-allow-origin": "*",
  "x-content-type-options": "nosniff",
});

/**
 * The frame's files. The module loads once, on the first request, and every
 * later `import` returns it (see `./frame.ts`).
 */
const frame = Effect.promise(() => import("./frame"));

export const ArtifactFrameRouteLayer = Layer.mergeAll(
  HttpRouter.add(
    "GET",
    "/artifact-frame/",
    Effect.map(frame, ({ frameDocument }) =>
      HttpServerResponse.text(frameDocument, {
        contentType: "text/html; charset=utf-8",
        headers: headers("no-cache"),
      }),
    ),
  ),
  HttpRouter.add(
    "GET",
    "/artifact-frame/fonts/:file",
    Effect.gen(function* () {
      const { fontFiles } = yield* frame;
      const { file } = yield* HttpRouter.params;
      const path = fontFiles.get(file ?? "");
      return path === undefined
        ? HttpServerResponse.empty({ status: 404 })
        : HttpServerResponse.raw(Bun.file(path), {
            contentType: "font/woff2",
            headers: headers("public, max-age=86400"),
          });
    }),
  ),
);
