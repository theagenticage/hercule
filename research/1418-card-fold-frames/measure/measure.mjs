/**
 * Frame cost of the Thread Card's folds (#1418).
 *   LD_LIBRARY_PATH=$HOME/.cache/chromium-libs/root/usr/lib/x86_64-linux-gnu \
 *     /tmp/orch-1205/heavy node measure.mjs <repo> <label> <inline|floating> <normal|reduced> <out.json> [rows] [cycles]
 * One Vite server, one headless Chromium, one trace per fold (CDP Tracing).
 */
import { createRequire } from "node:module";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createServer as createNetServer } from "node:net";

const [repoArg, label, placement, motion, outFile, rowsArg = "300", cyclesArg = "10"] = process.argv.slice(2);
const repo = resolve(repoArg);
const here = dirname(fileURLToPath(import.meta.url));
const desktop = join(repo, "apps/desktop");
const requireFromDesktop = createRequire(join(desktop, "package.json"));
const { createServer } = await import(pathToFileURL(requireFromDesktop.resolve("vite")).href);
const playwright = await import(pathToFileURL(requireFromDesktop.resolve("playwright")).href);
const chromium = playwright.chromium ?? playwright.default.chromium;
const CYCLES = Number(cyclesArg);
const REVERSALS = Number(process.env.REVERSALS ?? 5);

const freePort = () =>
  new Promise((ok, fail) => {
    const server = createNetServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => ok(port));
    });
    server.on("error", fail);
  });

const generated = join(here, "specimen/generated");
await mkdir(generated, { recursive: true });
const entryPath = join(generated, `entry-${label}.tsx`);
await writeFile(entryPath, await readFile(join(here, "specimen/entry.template.tsx"), "utf8"));
const html = `<!doctype html><html lang="en"><head><meta charset="UTF-8" /><title>m</title></head>
<body><div id="root"></div><script type="module" src="/@fs${entryPath}"></script></body></html>`;
const HOOK_FROM = /fetch:\s*\(url, init\)\s*=>\s*cleanupSession\?\.answer\(url, init\)\s*\?\?\s*fetchWithEntities\(url, init\)/;
const plugin = () => ({
  name: "measure",
  enforce: "pre",
  configureServer(server) {
    server.middlewares.use(async (request, response, next) => {
      if (!request.url?.startsWith("/specimens/measure.html")) return next();
      response.setHeader("content-type", "text/html");
      response.end(await server.transformIndexHtml(request.url, html));
    });
  },
  transform(code, id) {
    if (!id.endsWith("/specimens/shell-page.tsx")) return undefined;
    if (!HOOK_FROM.test(code)) throw new Error("shell-page.tsx changed: update HOOK_FROM");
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
  plugins: [plugin()],
  logLevel: "warn",
});
await server.listen();

const browser = await chromium.launch({
  channel: process.env.CHANNEL || undefined,
  args: ["--force-color-profile=srgb", "--hide-scrollbars"],
});
const width = placement === "floating" ? 1000 : 1440;
const context = await browser.newContext({
  viewport: { width, height: 900 },
  deviceScaleFactor: 1,
  timezoneId: "UTC",
  locale: "en-US",
  reducedMotion: motion === "reduced" ? "reduce" : "no-preference",
});
const page = await context.newPage();
const problems = [];
page.on("pageerror", (e) => problems.push(String(e)));
await page.goto(`http://127.0.0.1:${String(port)}/specimens/measure.html?theme=whitehaven&siblings=8&motion=1&rows=${rowsArg}&float=${placement === "floating" ? "1" : "0"}`, { timeout: 180_000 });
await page.waitForSelector("html[data-ready]", { timeout: 90_000 });

if (placement === "floating") {
  await page.locator('button[aria-label="Thread card"]').click();
}
await page.waitForSelector('aside[aria-label="Thread card"] .thread-card-row', { timeout: 10_000 });

if (process.env.CONTROL === "nofilter") {
  await page.addStyleTag({ content: ".thread-card { backdrop-filter: none !important; -webkit-backdrop-filter: none !important; }" });
}
if (process.env.CONTROL === "fade") {
  await page.addStyleTag({ content: ".thread-card-fold { transition: opacity var(--dur-2) var(--ease-out), content-visibility var(--dur-2) allow-discrete !important; }" });
}
if (process.env.CONTROL === "hovertx") {
  await page.addStyleTag({ content: "button.thread-card-press { transition: background var(--dur-2) var(--ease-out); }" });
}
const info = await page.evaluate(() => ({
  transcriptRows: globalThis.__transcriptRows,
  domNodesInTranscript: document.querySelector(".transcript")?.querySelectorAll("*").length,
  cardClass: document.querySelector('aside[aria-label="Thread card"]').className,
  cardHeight: document.querySelector('aside[aria-label="Thread card"]').getBoundingClientRect().height,
  cardRows: document.querySelectorAll('aside[aria-label="Thread card"] .thread-card-row').length,
  foldClassPresent: document.querySelectorAll(".thread-card-fold").length,
  buttons: [...document.querySelectorAll(`aside[aria-label="Thread card"] button`)].map((b) => b.getAttribute("aria-label") ?? b.textContent.trim().slice(0, 40)),
  innerWidth: innerWidth,
  reduced: matchMedia("(prefers-reduced-motion: reduce)").matches,
  backdrop: getComputedStyle(document.querySelector('aside[aria-label="Thread card"]')).backdropFilter,
}));
console.log(JSON.stringify(info));

// In-page driver: clicks, a requestAnimationFrame log and a mark per click.
await page.evaluate(() => {
  const card = () => document.querySelector('aside[aria-label="Thread card"]');
  const nameOf = (b) => (b.getAttribute("aria-label") ?? b.textContent ?? "").trim();
  const FINDERS = {
    own: (n) => /^This thread's subagents/.test(n),
    tests: (n) => /^Subagents of (tests|Cover declined)/.test(n),
    docs: (n) => /^Subagents of (docs|Write the 3-D)/.test(n),
    linked: (n) => /^Linked/.test(n),
    rest: (n) => /^\d+ (more|at rest)/.test(n),
  };
  const find = (fold) => {
    const hits = [...card().querySelectorAll("button")].filter((b) => FINDERS[fold](nameOf(b)));
    if (hits.length !== 1) throw new Error(`fold ${fold}: ${String(hits.length)} buttons`);
    return hits[0];
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const raf = [];
  const marks = [];
  (function loop(t) { raf.push(t); requestAnimationFrame(loop); })(performance.now());
  const click = (fold, id) => {
    const b = find(fold);
    marks.push({ id, t: performance.now() });
    performance.mark(id);
    console.timeStamp(id);
    b.click();
  };
  globalThis.__fold = {
    find: (fold) => ({ expanded: find(fold).getAttribute("aria-expanded"), name: nameOf(find(fold)) }),
    async run(fold, cycles, reversals) {
      raf.length = 0; marks.length = 0;
      for (let i = 0; i < cycles; i++) {
        click(fold, `open-${i}`); await sleep(500);
        click(fold, `close-${i}`); await sleep(500);
      }
      for (let i = 0; i < reversals; i++) {
        click(fold, `rev-${i}-a`); await sleep(90);
        click(fold, `rev-${i}-b`); await sleep(500);
      }
      return { raf: [...raf], marks: [...marks] };
    },
  };
});

const cdp = await context.newCDPSession(page);
const CATEGORIES = [
  "devtools.timeline", "disabled-by-default-devtools.timeline", "disabled-by-default-devtools.timeline.frame",
  "blink.user_timing", "cc", "gpu", "viz", "benchmark", "disabled-by-default-devtools.timeline.invalidationTracking".slice(0,0),
].filter(Boolean).join(",");

async function trace(run) {
  await cdp.send("Tracing.start", { categories: CATEGORIES, transferMode: "ReturnAsStream", streamFormat: "json" });
  const result = await run();
  const done = new Promise((ok) => cdp.once("Tracing.tracingComplete", ok));
  await cdp.send("Tracing.end");
  const { stream } = await done;
  let text = "";
  for (;;) {
    const chunk = await cdp.send("IO.read", { handle: stream });
    text += chunk.data;
    if (chunk.eof) break;
  }
  await cdp.send("IO.close", { handle: stream });
  return { result, events: JSON.parse(text).traceEvents ?? JSON.parse(text) };
}

const folds = (process.env.FOLDS ?? "own,tests,docs,linked,rest").split(",");
const out = { label, placement, motion, info, repo, load: (await readFile("/proc/loadavg", "utf8")).trim(), folds: {} };
for (const fold of folds) {
  const before = fold === "hover" ? {} : await page.evaluate((f) => globalThis.__fold.find(f), fold);
  const driver = fold === "hover"
    ? async () => {
        out.animated = await page.evaluate(() => [...document.querySelectorAll('aside[aria-label="Thread card"] *')].map((e) => { const c = getComputedStyle(e); return { cls: String(e.className.baseVal ?? e.className), tag: e.tagName, p: c.transitionProperty, d: c.transitionDuration, an: c.animationName }; }).filter((x) => /[1-9]/.test(x.d.replace(/0s|0\.0+s/g, "")) || x.an !== "none"));
        console.log(JSON.stringify(out.animated));
        const target = await page.evaluateHandle(() => [...document.querySelectorAll('aside[aria-label="Thread card"] *')].find((e) => { const c = getComputedStyle(e); return /background|all|color/.test(c.transitionProperty) && /[1-9]/.test(c.transitionDuration.replace(/0s/g, "")) && e.getBoundingClientRect().width > 0 && !e.matches(".thread-card-fold, .thread-card-fold *"); }));
        const el = target.asElement();
        if (!el) { out.hoverTransition = "none found"; return { raf: [], marks: [] }; }
        const box = await el.boundingBox();
        out.hoverTransition = await el.evaluate((b) => { const c = getComputedStyle(b); return { cls: String(b.className), property: c.transitionProperty, duration: c.transitionDuration }; });
        await page.evaluate(() => { globalThis.__hm = []; });
        await page.evaluate(() => { globalThis.__raf0 = []; (function l(t) { globalThis.__raf0.push(t); if (!globalThis.__stop) requestAnimationFrame(l); })(performance.now()); });
        for (let i = 0; i < CYCLES; i++) {
          await page.evaluate((id) => { __hm.push({ id, t: performance.now() }); performance.mark(id); console.timeStamp(id); }, `open-${i}`);
          await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
          await page.waitForTimeout(500);
          await page.evaluate((id) => { __hm.push({ id, t: performance.now() }); performance.mark(id); console.timeStamp(id); }, `close-${i}`);
          await page.mouse.move(5, 5);
          await page.waitForTimeout(500);
        }
        return page.evaluate(() => { globalThis.__stop = true; return { raf: globalThis.__raf0, marks: globalThis.__hm }; });
      }
    : () => page.evaluate(([f, c, r]) => globalThis.__fold.run(f, c, r), [fold, CYCLES, REVERSALS]);
  const { result, events } = await trace(driver);
  // Reduce to what the analysis reads: a few names, keeping the file small.
  const keep = new Set(["BeginMainThreadFrame", "UpdateLayoutTree", "Layout", "PrePaint", "Paint", "Layerize", "Commit",
    "RasterTask", "GPUTask", "Display::DrawAndSwap", "CompositeLayers", "TimeStamp", "ImageDecodeTask", "UpdateLayer", "Decode Image",
    "DrawFrame", "ProxyMain::BeginMainFrame", "ThreadControllerImpl::RunTask", "Scheduler::BeginFrame", "RunTask", "SwapBuffers",
    "DisplayCompositor::DrawAndSwap", "SkiaOutputSurfaceImplOnGpu::SwapBuffers", "FunctionCall", "FireAnimationFrame", "EventDispatch", "RunMicrotasks", "UserTiming"]);
  const slim = events.filter((e) => keep.has(e.name) || e.ph === "M").map((e) => ({ name: e.name, ph: e.ph, ts: e.ts, dur: e.dur, pid: e.pid, tid: e.tid, cat: e.cat, a: e.name === "TimeStamp" ? e.args?.data : undefined }));
  out.folds[fold] = { before, raf: result.raf, marks: result.marks, events: slim, totalEvents: events.length };
  console.log(fold, "events", events.length, "marks", result.marks.length);
  if (fold !== "hover" && before.expanded !== (await page.evaluate((f) => globalThis.__fold.find(f).expanded, fold))) console.log("WARN: state not restored for", fold);
}
// Names in the trace, for choosing the paint/raster/composite events.
out.problems = problems;
await writeFile(outFile, JSON.stringify(out));
await context.close();
await browser.close();
await server.close();
console.log("wrote", outFile, problems.length ? problems : "");
