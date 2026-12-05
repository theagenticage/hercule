/**
 * Renders the agents-list evidence (#1418) from the real desktop renderer.
 *
 *   LD_LIBRARY_PATH=$HOME/.cache/chromium-libs/root/usr/lib/x86_64-linux-gnu \
 *     /tmp/orch-1205/heavy node /tmp/agents-1205/evidence/render.mjs <repo> <out dir>
 *
 * <repo> is a checkout with node_modules installed (the main worktree for
 * "before", the branch worktree for "after"). It writes PNGs (2x), a .webm of
 * the folds and nothing into <repo> except what Vite itself rewrites
 * (routeTree.gen.ts, when out of date). The fake records are in
 * specimen/agents-entry.template.tsx; no controller, no Electron.
 */
import { createRequire } from "node:module";
import { mkdir, readFile, writeFile, rm, readdir, rename } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createServer as createNetServer } from "node:net";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";

const [repoArg, outArg] = process.argv.slice(2);
if (repoArg === undefined || outArg === undefined) {
  console.error("usage: render.mjs <repo> <out dir>");
  process.exit(2);
}
const repo = resolve(repoArg);
const out = resolve(outArg);
const here = dirname(fileURLToPath(import.meta.url));
const desktop = join(repo, "apps/desktop");
const requireFromDesktop = createRequire(join(desktop, "package.json"));
const { createServer } = await import(pathToFileURL(requireFromDesktop.resolve("vite")).href);
const playwright = await import(pathToFileURL(requireFromDesktop.resolve("playwright")).href);
const chromium = playwright.chromium ?? playwright.default.chromium;

const freePort = () =>
  new Promise((ok, fail) => {
    const server = createNetServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => ok(port));
    });
    server.on("error", fail);
  });

// The page's entry, with the repo path filled in.
const generated = join(here, "specimen/generated");
await mkdir(generated, { recursive: true });
const entryPath = join(generated, "agents-entry.tsx");
await writeFile(
  entryPath,
  (await readFile(join(here, "specimen/agents-entry.template.tsx"), "utf8")).replaceAll(
    "__REPO__",
    repo.replace(/^\//, ""),
  ),
);
const html = `<!doctype html><html lang="en"><head><meta charset="UTF-8" /><title>Agents evidence</title></head>
<body><div id="root"></div><script type="module" src="/@fs${entryPath}"></script></body></html>`;

// Lets the page answer the sibling rows' subagent reads, which the shell specimen refuses.
const HOOK_FROM = /fetch:\s*\(url, init\)\s*=>\s*cleanupSession\?\.answer\(url, init\)\s*\?\?\s*fetchWithEntities\(url, init\)/;
const specimenPlugin = () => ({
  name: "agents-evidence",
  enforce: "pre",
  configureServer(server) {
    server.middlewares.use(async (request, response, next) => {
      if (!request.url?.startsWith("/specimens/agents-evidence.html")) return next();
      response.setHeader("content-type", "text/html");
      response.end(await server.transformIndexHtml(request.url, html));
    });
  },
  transform(code, id) {
    if (!id.endsWith("/specimens/shell-page.tsx")) return undefined;
    if (!HOOK_FROM.test(code)) {
      throw new Error("shell-page.tsx changed: update HOOK_FROM in render.mjs. Saw: " + code.slice(code.indexOf("createClient(") , code.indexOf("createClient(") + 300));
    }
    return code.replace(
      HOOK_FROM,
      "fetch: (url, init) => globalThis.__specimenFetch?.(url, init) ?? cleanupSession?.answer(url, init) ?? fetchWithEntities(url, init)",
    );
  },
});

const port = await freePort();
const server = await createServer({
  configFile: join(desktop, "vite.renderer.config.ts"),
  server: { port, strictPort: true, watch: null, fs: { allow: [repo, here] } },
  optimizeDeps: { entries: ["specimens/thread-card.html"] },
  plugins: [specimenPlugin()],
  logLevel: "warn",
});
await server.listen();
const base = `http://127.0.0.1:${String(port)}/specimens/agents-evidence.html`;

const browser = await chromium.launch({
  args: ["--force-color-profile=srgb", "--disable-gpu-rasterization", "--disable-partial-raster", "--hide-scrollbars"],
});
const THEMES = { light: "whitehaven", dark: "orient-express" };

async function openPage(theme, query, contextOptions = {}) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 2,
    timezoneId: "UTC",
    locale: "en-US",
    colorScheme: theme === "dark" ? "dark" : "light",
    ...contextOptions,
  });
  const page = await context.newPage();
  const problems = [];
  page.on("pageerror", (error) => problems.push(String(error)));
  page.on("console", (message) => message.type() === "error" && problems.push(message.text()));
  await page.goto(`${base}?theme=${THEMES[theme]}&${query}`, { timeout: 180_000 });
  await page.waitForSelector("html[data-ready]", { timeout: 60_000 }).catch((e) => { console.log("PAGE PROBLEMS", problems); throw e; });
  return { page, context, problems };
}

const card = (page) => page.locator('aside[aria-label="Thread card"]').first();
const own = (page) => page.getByRole("button", { name: "This thread's subagents" });
const sibling = (page, name) => page.getByRole("button", { name: new RegExp(`^Subagents of (${name}|Cover declined cards with tests)`) });
const linked = (page) => card(page).getByRole("button", { name: /^Linked/ });

async function shot(page, locator, file) {
  await page.waitForTimeout(400);
  await locator.screenshot({ path: file });
  console.log("wrote", file);
}

try {
  for (const theme of ["light", "dark"]) {
    const dir = join(out, theme);
    await mkdir(dir, { recursive: true });

    let { page, context, problems } = await openPage(theme, "siblings=4");
    await shot(page, card(page), join(dir, "01-card-folds-closed.png"));
    await shot(page, page.locator("body"), join(dir, "01-window-folds-closed.png"));
    await own(page).click();
    await shot(page, card(page), join(dir, "02-card-own-subagents-unfolded.png"));
    await card(page).getByText("Cover declined cards").first().hover();
    await shot(page, card(page), join(dir, "02b-card-hover-working-row.png"));
    await card(page).getByText("Review the 3-D").first().hover();
    await shot(page, card(page), join(dir, "02c-card-hover-question-row.png"));
    await own(page).click();
    await sibling(page, "tests").click();
    await shot(page, card(page), join(dir, "03-card-sibling-subagents-unfolded.png"));
    await sibling(page, "tests").click();
    await linked(page).click();
    await shot(page, card(page), join(dir, "04-card-linked-open.png"));
    if (problems.length > 0) throw new Error(`page errors:\n${problems.join("\n")}`);
    await context.close();

    ({ page, context, problems } = await openPage(theme, "siblings=8"));
    await shot(page, card(page), join(dir, "05-card-eight-siblings-folded.png"));
    await card(page).getByRole("button", { name: /^\d+ (more|at rest)/ }).click();
    await shot(page, card(page), join(dir, "06-card-eight-siblings-fold-open.png"));
    await context.close();

    ({ page, context, problems } = await openPage(theme, "siblings=4&pane=subagents"));
    await shot(page, page.locator("body"), join(dir, "07-window-subagents-pane.png"));
    await shot(page, page.locator(".side-pane").first(), join(dir, "08-subagents-pane.png"));
    if (problems.length > 0) throw new Error(`page errors:\n${problems.join("\n")}`);
    await context.close();
  }

  // The recording: the folds opening and closing, 1x, cropped to the card afterwards (see README).
  const videoDir = join(out, "video-raw");
  await rm(videoDir, { recursive: true, force: true });
  const videoStart = Date.now();
  const { page, context } = await openPage("light", "siblings=4&motion=1", {
    deviceScaleFactor: 1,
    recordVideo: { dir: videoDir, size: { width: 1440, height: 900 } },
  });
  // The video starts when the page opens, and the app takes a few seconds to draw: skip that.
  const skipSeconds = ((Date.now() - videoStart) / 1000).toFixed(2);
  const box = await card(page).boundingBox();
  await writeFile(join(out, "video-card-box.json"), JSON.stringify(box));
  const pause = () => page.waitForTimeout(900);
  await pause();
  for (const toggle of [own(page), sibling(page, "tests"), linked(page)]) {
    await toggle.click();
    await pause();
    await pause();
    await toggle.click();
    await pause();
  }
  await context.close();
  const [raw] = await readdir(videoDir);
  await rename(join(videoDir, raw), join(out, "folds-full-window.webm"));
  await rm(videoDir, { recursive: true, force: true });
  // Crop to the card, with room for it to grow when a fold opens, and double the size so it reads on a phone.
  const ffmpegDir = (await readdir(join(homedir(), ".cache/ms-playwright"))).find((name) => name.startsWith("ffmpeg-"));
  const crop = `crop=280:560:${String(Math.round(box.x) - 8)}:${String(Math.round(box.y) - 8)},scale=560:-2`;
  execFileSync(join(homedir(), ".cache/ms-playwright", ffmpegDir, "ffmpeg-linux"), [
    "-hide_banner", "-loglevel", "error", "-y", "-ss", skipSeconds, "-i", join(out, "folds-full-window.webm"),
    "-vf", crop, "-c:v", "libvpx", "-b:v", "1M", join(out, "folds-card.webm"),
  ]);
  console.log("wrote", join(out, "folds-card.webm"));
} finally {
  await browser.close();
  await server.close();
}
