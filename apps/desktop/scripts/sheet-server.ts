/**
 * Serves the specimen sheets and runs an Electron capture script against
 * them: what `pnpm compare:bureau` (scripts/compare-bureau.ts) and
 * scripts/capture-sidebar-states.ts share. It needs no build: the sheets are
 * served from source.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, type Plugin } from "vite";
import { buildAppEnv, exitCodeForSignal, findFreePort } from "./processes.ts";

const packageDir = fileURLToPath(new URL("..", import.meta.url));

/**
 * The folder of every design. The book's pages load files from outside the
 * book's own folder: session-active.html loads ../../shared/page.js.
 */
const designDir = fileURLToPath(new URL("../../../docs/design", import.meta.url));

/** The content type of each kind of file the designs serve. Anything else is not served. */
const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".css": "text/css",
  ".html": "text/html",
  ".js": "text/javascript",
  ".woff2": "font/woff2",
};

/**
 * Returns a Vite plugin that serves the designs' pages, stylesheets, scripts
 * and fonts from docs/design under /design/. Its middleware runs before
 * Vite's own, so Vite never transforms the designs' files: the reference
 * sheets load them exactly as the book does.
 */
function serveDesigns(): Plugin {
  return {
    name: "serve-designs",
    configureServer(server) {
      server.middlewares.use("/design", (request, response, next) => {
        // The URL parser drops any `..` segment, so the path stays inside docs/design.
        const { pathname } = new URL(request.url ?? "/", "http://design");
        const contentType = CONTENT_TYPES[extname(pathname)];
        if (contentType === undefined) return next();
        readFile(join(designDir, pathname)).then(
          (contents) => {
            response.setHeader("Content-Type", contentType);
            response.end(contents);
          },
          () => next(),
        );
      });
    },
  };
}

/** The artifact frame's runtime, its base sheet and the fonts the sheet asks for, as the controller embeds them. */
const frameDir = fileURLToPath(
  new URL("../../controller/src/http/artifact-frame/", import.meta.url),
);
const frameFontDirs = [
  fileURLToPath(new URL("../../../packages/ui/src/fonts/", import.meta.url)),
  fileURLToPath(new URL("../src/renderer/styles/fonts/", import.meta.url)),
];

/**
 * Returns a Vite plugin that serves the artifact frame under /artifact-frame/,
 * as the controller does (apps/controller/src/http/artifact-frame), so a
 * specimen whose controller is this server draws its artifacts in the real
 * frame. Only the document and its fonts are served.
 */
function serveArtifactFrame(): Plugin {
  return {
    name: "serve-artifact-frame",
    configureServer(server) {
      server.middlewares.use("/artifact-frame", (request, response, next) => {
        const { pathname } = new URL(request.url ?? "/", "http://frame");
        if (pathname === "/") {
          Promise.all([
            readFile(join(frameDir, "runtime.js"), "utf8"),
            readFile(join(frameDir, "runtime.css"), "utf8"),
          ]).then(([runtime, baseSheet]) => {
            response.setHeader("Content-Type", "text/html; charset=utf-8");
            response.end(
              `<!doctype html>\n<html><head><meta charset="utf-8"><style>${baseSheet}</style></head>\n<body><script>${runtime}</script></body></html>\n`,
            );
          }, next);
          return;
        }
        // The URL parser drops any `..` segment, so the name stays inside the font folders.
        const name = /^\/fonts\/([\w.-]+\.woff2)$/.exec(pathname)?.[1];
        if (name === undefined) return next();
        Promise.any(frameFontDirs.map((dir) => readFile(join(dir, name)))).then(
          (contents) => {
            // The frame's origin is opaque, as the controller's frame is, so its fonts need CORS.
            response.setHeader("Access-Control-Allow-Origin", "*");
            response.setHeader("Content-Type", "font/woff2");
            response.end(contents);
          },
          () => next(),
        );
      });
    },
  };
}

/**
 * Runs Electron with `captureScript` as its main file, which loads the sheets
 * from `sheetsUrl` and keeps its settings in `userDataDir`. Returns
 * Electron's exit code, or 128 plus the signal's number when a signal ended
 * it, as a shell reports it. A signal that stops this script is passed on to
 * Electron.
 */
async function runElectron(
  captureScript: URL,
  sheetsUrl: string,
  userDataDir: string,
): Promise<number> {
  // The `electron` package's main module is the path to the Electron binary.
  const electronPath = createRequire(import.meta.url)("electron") as string;
  const electron = spawn(
    electronPath,
    [
      fileURLToPath(captureScript),
      `--sheets-url=${sheetsUrl}`,
      // Every supported Mac's built-in display shows DPR 2, and one colour
      // profile makes the captures independent of the display they run on.
      "--force-device-scale-factor=2",
      "--force-color-profile=srgb",
      // The CPU draws the pages, not the GPU. With the GPU, a change in one
      // piece also shifts a few edge pixels in its neighbours: a face moved
      // by 1 px failed its own cell and 11 others, each by 1 to 4 pixels.
      // The CPU keeps each difference in its own cell, and draws the same
      // pixels on any machine, including CI's virtual Macs.
      "--disable-gpu-rasterization",
      // Each change to a page redraws its tiles whole. By default Chromium
      // redraws only the changed part of a tile, and an antialiased edge
      // that crosses that part's border can come out different. A book page
      // is drawn by the book's script and again after a capture module's
      // edits, and whether the first drawing had reached the tiles depends
      // on timing. So the same book page came out two ways, about one load
      // in two, though its layout was the same to the sub-pixel: the graph's
      // curved edges differed by up to 41 levels, and the Timeline button's
      // corner by 1.
      "--disable-partial-raster",
      // The app's scroll bars are the system's overlay scroll bars, which
      // macOS draws only while a page scrolls (spec 17). A captured window
      // draws its scroll bars all the time, and the book styles its own, so
      // no capture draws any.
      "--hide-scrollbars",
      `--user-data-dir=${userDataDir}`,
    ],
    // The pages draw times in the system time zone, as the app does. UTC
    // makes the fixtures' times read the same on every machine: 09:04 in the
    // fixture is 09:04 on the page.
    { env: { ...buildAppEnv(), TZ: "UTC" }, stdio: "inherit" },
  );
  const passOn = (signal: NodeJS.Signals) => electron.kill(signal);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, passOn);
  const [code, signal] = (await once(electron, "exit")) as [number | null, NodeJS.Signals | null];
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.off(signal, passOn);
  return signal === null ? (code ?? 1) : exitCodeForSignal(signal);
}

/** A running Vite dev server that serves the specimen sheets. */
export interface SpecimenServer {
  /** The address of the sheets, with a trailing slash: `http://127.0.0.1:<port>/specimens/`. */
  readonly specimensUrl: string;
  /** Stops the server. */
  close(): Promise<void>;
}

/**
 * Starts the renderer's Vite dev server on a free loopback port, serving the
 * specimen sheets under /specimens/, docs/design under /design/ and the
 * artifact frame under /artifact-frame/. Returns
 * the sheets' address and a function that stops the server. Fails when the
 * server cannot start.
 */
export async function startSpecimenServer(): Promise<SpecimenServer> {
  const port = await findFreePort();
  const server = await createServer({
    configFile: `${packageDir}/vite.renderer.config.ts`,
    // No file watching: nothing is edited while the sheets are captured,
    // and a change made elsewhere during the run must not reload a sheet.
    server: { port, watch: null },
    // Scans every specimen page for dependencies before the server answers.
    // Otherwise Vite finds a new dependency while a page loads, bundles it,
    // and reloads every open page, which destroys a page a capture is
    // reading. On a fresh machine, such as CI, that happened mid-run.
    optimizeDeps: { entries: ["specimens/*.html"] },
    plugins: [serveDesigns(), serveArtifactFrame()],
    logLevel: "warn",
  });
  await server.listen();
  return {
    specimensUrl: `http://127.0.0.1:${String(port)}/specimens/`,
    close: () => server.close(),
  };
}

/**
 * Runs a capture: starts the specimen server (see `startSpecimenServer`),
 * then runs Electron with `captureScript` as its main file (see
 * scripts/sheet-window.ts). Once Electron exits, it stops the server and
 * deletes the temporary folder Electron kept its settings in. Returns
 * Electron's exit code. Fails when the server cannot start.
 */
export async function runSheetCapture(captureScript: URL): Promise<number> {
  const userDataDir = await mkdtemp(join(tmpdir(), "sheet-capture-user-data-"));
  try {
    const server = await startSpecimenServer();
    try {
      return await runElectron(captureScript, server.specimensUrl, userDataDir);
    } finally {
      await server.close();
    }
  } finally {
    await rm(userDataDir, { recursive: true, force: true });
  }
}

/**
 * Runs `run`, a capture script's whole work, and sets this process's exit
 * code to the code `run` returns. When `run` fails, prints `FAILED:` and the
 * error's message on stderr and sets the exit code to 1, so a failed capture
 * ends with one line that says what went wrong.
 */
export async function runAndSetExitCode(run: () => Promise<number>): Promise<void> {
  try {
    process.exitCode = await run();
  } catch (error) {
    process.stderr.write(`FAILED: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
