/**
 * Times how long the desktop renderer takes to show a long thread's latest
 * turn after a click in the sidebar, against the controller
 * `thread-open-seed.ts` started. It loads a production build of the
 * renderer in Playwright's Chromium, with a fake bridge, through a proxy
 * that models a network link. Three opens, each repeated:
 *
 * - cold: a fresh browser profile, so no saved copy and no cached read;
 * - copy: the page reloaded after the thread was opened once, so the thread
 *   opens from its saved copy in IndexedDB;
 * - revisit: the thread opened again in the same page, after another thread.
 *
 *     node apps/desktop/scripts/thread-open-bench.ts <state.json> <renderer dir> <rttMs> <kbps> <runs>
 */
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage } from "node:http";
import { connect } from "node:net";
import { extname, join } from "node:path";
import { chromium, type Page } from "playwright";

const [statePath, rendererDir, rttArgument, kbpsArgument, runsArgument] = process.argv.slice(2);
if (statePath === undefined || rendererDir === undefined) throw new Error("see the docstring");
const state = JSON.parse(readFileSync(statePath, "utf8")) as {
  url: string;
  token: string;
  sessionId: string;
  title: string;
  rowCount: number;
};
const rttMs = Number(rttArgument ?? "0");
/** Bytes per millisecond the link carries, 0 for unlimited. */
const bytesPerMs = (Number(kbpsArgument ?? "0") * 1000) / 8 / 1000;
const runs = Number(runsArgument ?? "5");
const controller = new URL(state.url);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const TYPES: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".json": "application/json",
};

const pages = createServer((request, response) => {
  const path = new URL(request.url ?? "/", "http://x").pathname;
  let file = join(rendererDir, path === "/" ? "index.html" : path);
  if (!existsSync(file) || statSync(file).isDirectory()) file = join(rendererDir, "index.html");
  response.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
  createReadStream(file).pipe(response);
});
await new Promise<void>((resolve) => pages.listen(0, "127.0.0.1", resolve));
const pageOrigin = `http://127.0.0.1:${(pages.address() as { port: number }).port}`;

/** The link: one queue all answers share, so bodies do not get the bandwidth twice. */
let linkFreeAt = 0;
const sendOverLink = async (bytes: number): Promise<void> => {
  if (bytesPerMs === 0) return;
  const start = Math.max(Date.now(), linkFreeAt);
  linkFreeAt = start + bytes / bytesPerMs;
  await sleep(linkFreeAt - Date.now());
};

const forwardHeaders = (incoming: IncomingMessage): Record<string, string | string[]> => {
  const headers: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(incoming.headers)) {
    if (value !== undefined) headers[name] = value;
  }
  headers.host = controller.host;
  if (headers.origin !== undefined) headers.origin = "app://hercule";
  // What the desktop app's main process asks the controller for
  // (`controller-encoding.ts`), whatever this Chromium offered.
  headers["accept-encoding"] = "gzip, deflate, br";
  return headers;
};

const proxy = createServer((request, response) => {
  void (async () => {
    await sleep(rttMs / 2);
    const upstream = httpRequest(
      {
        host: controller.hostname,
        port: controller.port,
        method: request.method,
        path: request.url,
        headers: forwardHeaders(request),
      },
      (answer) => {
        void (async () => {
          await sleep(rttMs / 2);
          const headers = { ...answer.headers };
          if (headers["access-control-allow-origin"] !== undefined) {
            headers["access-control-allow-origin"] = pageOrigin;
          }
          headers["timing-allow-origin"] = "*";
          response.writeHead(answer.statusCode ?? 502, headers);
          for await (const chunk of answer) {
            await sendOverLink((chunk as Buffer).length);
            if (response.destroyed) {
              answer.destroy();
              return;
            }
            response.write(chunk);
          }
          response.end();
        })();
      },
    );
    upstream.on("error", () => response.destroy());
    request.pipe(upstream);
  })();
});
proxy.on("upgrade", (request, socket, head) => {
  const upstream = connect(Number(controller.port), controller.hostname, () => {
    const headers = forwardHeaders(request);
    const lines = [`${request.method} ${request.url} HTTP/1.1`];
    for (const [name, value] of Object.entries(headers)) {
      for (const one of Array.isArray(value) ? value : [value]) lines.push(`${name}: ${one}`);
    }
    upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
    upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on("error", () => socket.destroy());
  socket.on("error", () => upstream.destroy());
});
await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
const apiUrl = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;

/** The bridge main would expose, with only what the thread screens use. */
const fakeBridge = ({ url, token }: { url: string; token: string }): void => {
  const menuListeners = new Set<(command: unknown) => void>();
  const resolved = (value?: unknown) => () => Promise.resolve(value);
  (window as unknown as { bridge: unknown; benchMenu: unknown }).benchMenu = menuListeners;
  (window as unknown as { bridge: unknown }).bridge = {
    platform: "linux",
    hiddenWindowDraws: true,
    controllerUrl: { read: resolved(url), save: (u: string) => Promise.resolve({ _tag: "Saved", origin: u }) },
    token: { read: resolved(token), write: resolved() },
    runnerIdentity: { read: resolved(null) },
    firstScreen: { report: resolved() },
    goMenu: { set: resolved() },
    waiting: { set: resolved() },
    urgentSignals: { set: resolved() },
    localController: { find: resolved({ _tag: "NotFound", line: null }), start: resolved({ _tag: "NotInstalled" }) },
    logsFolder: { show: resolved() },
    setupToken: { read: resolved({ _tag: "PasteNeeded" }) },
    macUser: { read: resolved({ username: "ada" }) },
    folder: { pick: resolved({ _tag: "Cancelled" }) },
    skillFolders: { pick: resolved({ _tag: "Cancelled" }) },
    skillArchive: { build: () => Promise.reject(new Error("no")) },
    firstRunProgress: { read: resolved(null), save: resolved() },
    appearance: {
      read: () => ({
        theme: "whitehaven",
        followSystem: false,
        dayTheme: "whitehaven",
        nightTheme: "orient-express",
        glassPercent: 40,
        reduceTransparency: false,
        density: "comfortable",
        textSize: 2,
        openOn: "newThread",
        reduceMotion: true,
        marks: true,
      }),
      save: resolved({ _tag: "Saved" }),
    },
    link: { open: resolved({ _tag: "Opened" }) },
    signInReturn: {
      listen: resolved({ _tag: "unavailable" }),
      wait: resolved({ _tag: "cancelled" }),
      cancel: resolved(),
    },
    menu: {
      onCommand: (listener: (command: unknown) => void) => {
        menuListeners.add(listener);
        return () => menuListeners.delete(listener);
      },
    },
    destination: { onOpen: () => () => undefined },
  };
};

/** The text of the latest turn's first message: on screen once the thread shows its end. */
const latestTurnText = `Turn ${Math.round(state.rowCount / 26) - 1}: let me look`;

/**
 * Clicks the sidebar row titled `title` and returns the milliseconds from the
 * click until `text` is drawn inside the transcript's visible box and the
 * browser has had the next frame to paint it (`shown`), and until the last
 * transcript read's response ended (`whole`: when the bytes arrived, not
 * when they were drawn), read in the page.
 */
const timeOpen = async (
  page: Page,
  title: string,
  text: string,
): Promise<{ readonly shown: number; readonly whole: number }> => {
  const row = page.locator(".sidebar a, nav a").filter({ hasText: title }).first();
  await row.waitFor({ state: "visible", timeout: 30_000 });
  const done = page.evaluate(
    (wanted) =>
      new Promise<{ shown: number; whole: number }>((resolve) => {
        let clickedAt = 0;
        addEventListener("click", () => (clickedAt = performance.now()), {
          capture: true,
          once: true,
        });
        const check = (): void => {
          // Drawn inside the transcript's visible box, not only mounted.
          const view = document.querySelector('section[aria-label="Transcript"]')?.getBoundingClientRect();
          const found =
            clickedAt > 0 &&
            view !== undefined &&
            [...document.querySelectorAll("main *")].some((element) => {
              if (element.childElementCount !== 0 || !(element.textContent ?? "").includes(wanted)) {
                return false;
              }
              const box = element.getBoundingClientRect();
              return box.height > 0 && box.top >= view.top && box.bottom <= view.bottom;
            });
          if (found) {
            // The next frame is the one that painted it.
            requestAnimationFrame(() =>
              setTimeout(() => {
                const shown = performance.now() - clickedAt;
                // The whole history has arrived when the last transcript read
                // that started after the click has ended, and none has
                // started for half a second.
                const readEnds = (): number[] =>
                  performance
                    .getEntriesByType("resource")
                    .filter((entry) => entry.name.includes("/transcript") && entry.startTime >= clickedAt)
                    .map((entry) => (entry as PerformanceResourceTiming).responseEnd);
                let seen = -1;
                const waitWhole = (): void => {
                  const ends = readEnds();
                  if (ends.length !== seen) {
                    seen = ends.length;
                    setTimeout(waitWhole, 500);
                    return;
                  }
                  resolve({ shown, whole: Math.max(shown, Math.max(...ends) - clickedAt) });
                };
                waitWhole();
              }),
            );
          } else requestAnimationFrame(check);
        };
        requestAnimationFrame(check);
      }),
    text,
  );
  await sleep(50);
  await row.click();
  return await done;
};

const browser = await chromium.launch();
const results: Record<string, number[]> = { cold: [], coldWhole: [], copy: [], revisit: [] };
const screenshotDir = process.env.BENCH_SCREENSHOTS;
const otherTitle = "Short thread 0";
if (screenshotDir !== undefined) {
  // One extra cold open that takes pictures instead of timings: the window a
  // fixed time after the click, then the top of what the transcript holds.
  const shotAt = Number(process.env.BENCH_SHOT_AT ?? "500");
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.addInitScript(fakeBridge, { url: apiUrl, token: state.token });
  const page = await context.newPage();
  await page.goto(pageOrigin);
  await page.waitForLoadState("networkidle");
  await sleep(1000);
  const row = page.locator(".sidebar a, nav a").filter({ hasText: state.title }).first();
  await row.click();
  // Off the rows, so no row's hover card covers the transcript.
  await page.mouse.move(130, 620);
  await sleep(shotAt);
  await page.screenshot({ path: join(screenshotDir, `after-${shotAt}ms.png`) });
  await page.getByText(latestTurnText).first().waitFor({ timeout: 60_000 });
  const scroller = page.getByRole("region", { name: "Transcript" });
  await scroller.evaluate((element) => element.scrollTo({ top: 0 }));
  await sleep(400);
  await page.screenshot({ path: join(screenshotDir, "top-while-reading.png") });
  await page.waitForFunction(
    () => !(document.querySelector("main")?.textContent ?? "").includes("Reading earlier turns"),
    undefined,
    { timeout: 60_000 },
  );
  await sleep(400);
  await page.screenshot({ path: join(screenshotDir, "top-when-whole.png") });
  await context.close();
}
if (process.env.BENCH_PLACE !== undefined) {
  // Tracks, frame by frame in one run, where one user prompt sits while the
  // earlier turns arrive above it: from the top of the latest turns ("top"),
  // from a prompt mid-list ("mid"), or at the bottom, following ("bottom").
  // It also counts the blocks in view at the start that were drawn again
  // (no longer the same elements) by the end.
  const where = process.env.BENCH_PLACE;
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.addInitScript(fakeBridge, { url: apiUrl, token: state.token });
  const page = await context.newPage();
  page.on("console", (message) => {
    if (message.text().startsWith("PROBE")) console.log(message.text());
  });
  await page.goto(pageOrigin);
  await page.waitForLoadState("networkidle");
  await sleep(1000);
  await page.locator(".sidebar a, nav a").filter({ hasText: state.title }).first().click();
  await page.mouse.move(130, 620);
  await page.getByText(latestTurnText).first().waitFor({ timeout: 60_000 });
  const last = Math.round(state.rowCount / 26) - 1;
  const target = where === "top" ? last - 6 : last - 3;
  const trace = await page.evaluate(
    `new Promise((resolve) => {
      const scroller = document.querySelector('section[aria-label="Transcript"]');
      const prompts = () => [...scroller.querySelectorAll("*")].filter((e) => e.childElementCount === 0 && / the checkout test fails again[.] Can you find out why[?]$/.test(e.textContent ?? ""));
      if (${JSON.stringify(where)} === "top") scroller.scrollTo({ top: 0 });
      else if (${JSON.stringify(where)} === "mid") scroller.scrollTo({ top: Math.round((scroller.scrollHeight - scroller.clientHeight) / 2) });
      // The blocks in view once the scroll has drawn, to see whether the
      // earlier turns arriving remount any of them.
      let inView = [];
      // The prompt nearest the middle of the view, once the scroll has drawn.
      let text = "Turn ${target}: the checkout test fails again. Can you find out why?";
      const find = () => prompts().find((e) => e.textContent === text);
      const samples = [];
      const started = performance.now();
      const tick = () => {
        // After the frame is drawn: what the reader saw.
        setTimeout(() => {
          const element = find();
          samples.push({ t: Math.round(performance.now() - started), painted: true, y: element === undefined ? null : Math.round(element.getBoundingClientRect().top), scrollTop: Math.round(scroller.scrollTop), scrollHeight: scroller.scrollHeight });
        });
        const element = find();
        samples.push({
          t: Math.round(performance.now() - started),
          y: element === undefined ? null : Math.round(element.getBoundingClientRect().top),
          scrollTop: Math.round(scroller.scrollTop),
          scrollHeight: scroller.scrollHeight,
        });
        if (performance.now() - started < 12000) requestAnimationFrame(tick);
        else resolve([...samples, { inView: inView.length, remounted: inView.filter((e) => !e.isConnected).length }]);
      };
      setTimeout(() => {
        if (${JSON.stringify(where)} !== "top") {
          const nearest = prompts().sort((a, b) => Math.abs(a.getBoundingClientRect().top - 400) - Math.abs(b.getBoundingClientRect().top - 400))[0];
          if (nearest !== undefined) text = nearest.textContent;
        }
        samples.push({ tracking: text });
        inView = [...scroller.querySelectorAll(".tx-item")].filter((e) => { const r = e.getBoundingClientRect(); return r.bottom > 0 && r.top < innerHeight; });
        requestAnimationFrame(tick);
      }, 300);
    })`,
  );
  const samples = trace as { t: number; y: number | null; scrollTop: number; scrollHeight: number }[];
  console.log(JSON.stringify(samples.at(-1)));
  samples.pop();
  const changes = samples.filter(
    (sample, index) =>
      index <= 1 ||
      sample.y !== samples[index - 1]!.y ||
      sample.scrollHeight !== samples[index - 1]!.scrollHeight,
  );
  console.log(JSON.stringify({ where, target, changes }));
  await page.screenshot({ path: `/tmp/ts-bench/place-${where}-end.png` });
  await context.close();
  process.exit(0);
}
for (let run = 0; run < runs; run += 1) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addInitScript(fakeBridge, { url: apiUrl, token: state.token });
  const page = await context.newPage();
  page.on("pageerror", (error) => console.error("page error:", error.message));
  await page.goto(pageOrigin);
  await page.waitForLoadState("networkidle");
  await sleep(1000);
  const cold = await timeOpen(page, state.title, latestTurnText);
  results.cold!.push(cold.shown);
  results.coldWhole!.push(cold.whole);
  await sleep(1500);
  await timeOpen(page, otherTitle, "Turn 0: let me look");
  await sleep(1500);
  results.revisit!.push((await timeOpen(page, state.title, latestTurnText)).shown);
  await sleep(500);
  await timeOpen(page, otherTitle, "Turn 0: let me look");
  // The copy is written when the browser is idle, within about a second.
  await sleep(2500);
  await page.reload();
  await page.waitForLoadState("networkidle");
  await sleep(1000);
  results.copy!.push((await timeOpen(page, state.title, latestTurnText)).shown);
  await context.close();
  console.error(
    `run ${run + 1}: cold ${results.cold!.at(-1)!.toFixed(0)} ms (whole ${results.coldWhole!.at(-1)!.toFixed(0)} ms), revisit ${results.revisit!.at(-1)!.toFixed(0)} ms, copy ${results.copy!.at(-1)!.toFixed(0)} ms`,
  );
}
await browser.close();
const median = (values: number[]): number => {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)]!;
};
console.log(
  JSON.stringify({
    rows: state.rowCount,
    rttMs,
    kbps: Number(kbpsArgument ?? "0"),
    medians: Object.fromEntries(Object.entries(results).map(([key, values]) => [key, median(values)])),
    results,
  }),
);
pages.close();
proxy.close();
process.exit(0);
