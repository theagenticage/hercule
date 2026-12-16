/**
 * The Changes benchmark: how the desktop app's Changes tab feels on a large
 * change. `pnpm --filter @hercule/desktop perf:changes --label before`.
 *
 * It starts the specimen server, opens the benchmark page
 * (src/renderer/specimens/changes-perf.tsx: the real app over a stubbed
 * controller holding 60 changed files and about 5,000 changed lines, one of
 * them 3,000) in Playwright's Chromium at 1440 x 900, and times what a user
 * would feel, as the median of `--runs` runs (default 5). Each part of a run
 * starts on a fresh page, so no part inherits another's cache:
 *
 * - **open**: from the press on "Changes" to the first diff line drawn, and
 *   to every diff in the viewport drawn;
 * - **reopen**: the Changes tab closed and opened again, the same two times;
 * - **layout**: from the press on "Split" to every diff in the viewport
 *   redrawn in split, the longest task meanwhile, and the file diff reads it
 *   causes;
 * - **scroll**: the list scrolled from top to bottom at about 4,000 px/s:
 *   long tasks (over 50 ms) and dropped frames (over 25 ms between frames);
 * - **second file**: a file far down picked from the compact file list, to
 *   its diff drawn;
 * - **huge file**: the one very large file, which starts folded (so the
 *   scroll above passes it folded), picked from the compact file list, which
 *   unfolds it, to its diff drawn (`hugeJump`);
 *   then scrolled through from its top to its bottom at the same speed
 *   (`hugeScroll`), counting the frames whose view of it showed no line
 *   (`blankFrames`); then switched to split there (`hugeSplit`). Each part
 *   sums the main thread's blocking time, the part of every long task past
 *   50 ms (`blockingMs`).
 *
 * The page's stubbed runner answers after `--listMs` and `--fileMs`
 * milliseconds (both 0 by default), the stand-in for a real runner's latency.
 * A read of several files' diffs takes `--fileMs` plus `--pathMs` (default 4)
 * for each file after the first.
 *
 * Every part also counts the requests it made: `readChanges`, the file diff
 * requests (`fileDiffRequests`: one per read of a file's diff, single or
 * batched, however many paths it names) and the paths they asked for
 * (`pathsRead`: the sum of those paths over all the requests). The times come from the page:
 * a PerformanceObserver for long tasks, and a requestAnimationFrame loop for
 * frame gaps and for the moment each wanted state first holds.
 *
 * The code of the Changes tab loads from the dev server in this harness, and
 * from disk in the packaged app, so the page loads it, and the diff
 * highlighter, before the first press: the numbers are what the tab does, not
 * what Vite's module serving costs.
 *
 * Options:
 *
 * - `--label before|after`: names the run in its output (default `before`);
 * - `--runs <n>`: how many runs (default 5);
 * - `--listMs <n>`, `--fileMs <n>`, `--pathMs <n>`: the stubbed runner's delays;
 * - `--out <file>`: the JSON file (default `out/perf-changes/<label>.json`);
 * - `--video <dir>`: also records one run at a human pace, as `<label>.webm`
 *   in `dir`: open, scroll, switch to split.
 *
 * Chromium on a Linux machine without its system libraries needs
 * `LD_LIBRARY_PATH` set: see the docstring of scripts/capture-ui.ts.
 *
 * It runs on plain Node, like the other scripts, so its imports name the
 * `.ts` file.
 */
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import type { BrowserContext, Page } from "playwright";
import { startSpecimenServer } from "./sheet-server.ts";
import { launchCaptureBrowser } from "./ui-capture.ts";

const packageDir = fileURLToPath(new URL("..", import.meta.url));

/** The window the benchmark measures in. */
const VIEWPORT = { width: 1440, height: 900 };

/** How fast the measured scroll goes, in pixels per second. */
const SCROLL_SPEED = 4000;

/** How fast the recorded scroll goes: a person's quick flick, not a machine's. */
const VIDEO_SCROLL_SPEED = 1500;

/** A task longer than this, in milliseconds, is a long task. */
const LONG_TASK_MS = 50;

/** A gap between two frames longer than this, in milliseconds, is a dropped frame. */
const DROPPED_FRAME_MS = 25;

/** The row of the compact file list the second-file part picks: far down the 60 files. */
const FAR_FILE_ROW = 50;

/** How long any wait for the page may take, in milliseconds. */
const WAIT_TIMEOUT_MS = 60_000;

/**
 * The uncaught errors the page threw so far. A handler cannot throw them
 * itself: that would crash Node before `main` closes the browser and the
 * server. `failOnPageErrors` throws them at a point where cleanup still runs.
 */
const pageErrors: Error[] = [];

/** Throws if the page threw an uncaught error since the run began, naming every one. */
function failOnPageErrors(): void {
  if (pageErrors.length === 0) return;
  const messages = pageErrors.map((error) => error.stack ?? error.message).join("\n");
  throw new Error(`The page threw ${String(pageErrors.length)} uncaught error(s):\n${messages}`);
}

/** The measurements one part of a run takes, by name. */
type Reading = Record<string, number>;

/** One run's readings, by part. */
type RunReadings = Record<string, Reading>;

/**
 * The code that runs in the page. It is a string, not a function, so no
 * build step touches it, and installs `window.benchmark` before the app
 * loads:
 *
 * - `begin()` clears the last reading and starts the frame loop;
 * - `watch(name, kind, path)` records the time `name` first holds, from the
 *   last press: `kind` is `firstDrawn` (some diff line is drawn),
 *   `visibleDrawn` (every diff in the viewport is drawn), `visibleSplit`
 *   (the same, in the split layout) or `fileDrawn` (the diff of `path` is
 *   drawn and in the viewport);
 * - `scroll(speed)` scrolls the list to its bottom and resolves when it is
 *   there;
 * - `end()` stops the frame loop and returns the reading.
 *
 * The press is the last `click` or `keydown`, as the browser stamps it.
 */
const INSTRUMENT = `(() => {
  let pressAt = 0;
  for (const type of ["click", "keydown"]) {
    document.addEventListener(type, (event) => { pressAt = event.timeStamp; }, true);
  }
  let longTasks = [];
  new PerformanceObserver((list) => { longTasks.push(...list.getEntries().map((e) => ({ start: e.startTime, duration: e.duration }))); })
    .observe({ type: "longtask", buffered: false });
  let watchers = [];
  let marks = {};
  let gaps = [];
  let running = false;
  const findScroller = () => {
    let node = document.querySelector(".changes-files");
    while (node && !(["auto", "scroll"].includes(getComputedStyle(node).overflowY))) node = node.parentElement;
    return node;
  };
  const isDrawn = (file) => {
    const body = file.querySelector(".changes-file-body");
    if (!body) return false;
    if (body.querySelector(".changes-file-reading")) return false;
    if (body.querySelector(".changes-file-note")) return true;
    return body.querySelector("diffs-container")?.shadowRoot?.querySelector("[data-line]") != null;
  };
  const isSplit = (file) =>
    file.querySelector("diffs-container")?.shadowRoot?.querySelector("[data-diff-type='split']") != null;
  const visibleFiles = () => {
    const scroller = findScroller();
    if (!scroller) return [];
    const view = scroller.getBoundingClientRect();
    return [...document.querySelectorAll(".changes-file[data-file-path]")].filter((file) => {
      const box = file.getBoundingClientRect();
      return box.bottom > view.top && box.top < view.bottom;
    });
  };
  const holds = (kind, path) => {
    if (kind === "firstDrawn") return [...document.querySelectorAll(".changes-file")].some((file) => isDrawn(file) && file.querySelector("diffs-container") !== null);
    const files = visibleFiles();
    if (kind === "visibleDrawn") return files.length > 0 && files.every(isDrawn);
    if (kind === "visibleSplit") return files.length > 0 && files.every((file) => isDrawn(file) && (isSplit(file) || !file.querySelector("diffs-container")));
    const file = files.find((each) => each.dataset.filePath === path);
    return file !== undefined && isDrawn(file);
  };
  // A frame is blank when the file \`blankPath\` fills the view and none of three points down the
  // view's middle lands on a drawn row of its diff.
  let blankPath;
  let blankFrames = 0;
  const isBlank = () => {
    const scroller = findScroller();
    const file = document.querySelector(\`.changes-file[data-file-path="\${blankPath}"]\`);
    const host = file?.querySelector("diffs-container");
    if (!scroller || !host?.shadowRoot) return false;
    const view = scroller.getBoundingClientRect();
    const box = host.getBoundingClientRect();
    if (box.top > view.top || box.bottom < view.bottom) return false;
    const x = view.left + view.width / 2;
    return [0.25, 0.5, 0.75].every((at) => {
      const hit = host.shadowRoot.elementFromPoint(x, view.top + view.height * at);
      return hit?.closest("[data-line], [data-separator], [data-annotation-slot], [data-line-annotation]") == null;
    });
  };
  const frame = (now) => {
    if (!running) return;
    if (frame.last !== undefined) gaps.push(now - frame.last);
    frame.last = now;
    if (blankPath !== undefined && isBlank()) blankFrames += 1;
    for (const watcher of watchers) {
      if (marks[watcher.name] === undefined && holds(watcher.kind, watcher.path)) marks[watcher.name] = now - pressAt;
    }
    requestAnimationFrame(frame);
  };
  window.benchmark = {
    begin() {
      longTasks = []; watchers = []; marks = {}; gaps = []; blankPath = undefined; blankFrames = 0;
      frame.last = undefined; running = true;
      requestAnimationFrame(frame);
    },
    watch(name, kind, path) { watchers.push({ name, kind, path }); },
    marks: () => marks,
    blankFrames: () => blankFrames,
    watchBlank(path) { blankPath = path; },
    scrollBy(distance, speed) {
      const scroller = findScroller();
      const from = scroller.scrollTop;
      return new Promise((resolve) => {
        const startedAt = performance.now();
        const step = () => {
          const moved = Math.min(distance, ((performance.now() - startedAt) * speed) / 1000);
          scroller.scrollTop = from + moved;
          if (moved >= distance) resolve();
          else requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      });
    },
    scroll(speed) {
      const scroller = findScroller();
      return new Promise((resolve) => {
        const startedAt = performance.now();
        const step = () => {
          const target = ((performance.now() - startedAt) * speed) / 1000;
          scroller.scrollTop = target;
          if (target >= scroller.scrollHeight - scroller.clientHeight) resolve();
          else requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      });
    },
    end() {
      running = false;
      return { marks, longTasks: longTasks.map((task) => task.duration), gaps, blankFrames };
    },
    warm: async () => {
      const surface = await import("/screens/changes/changes-surface.tsx");
      await surface.preloadDiffHighlighter();
    },
  };
})();`;

/** What `window.benchmark.end()` returns. */
interface PageReading {
  readonly marks: Record<string, number>;
  readonly longTasks: readonly number[];
  readonly gaps: readonly number[];
  readonly blankFrames: number;
}

/** Returns the median of `values`, rounded to 0.1. NaN when there are none. */
const computeMedian = (values: readonly number[]): number => {
  if (values.length === 0) return Number.NaN;
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
  return Math.round(median * 10) / 10;
};

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** Returns the longest of `values`, or 0. */
const findLongest = (values: readonly number[]): number => Math.max(0, ...values);

/** Returns the main thread's blocking time in `tasks`: the part of each past `LONG_TASK_MS`, summed. */
const sumBlocking = (tasks: readonly number[]): number =>
  Math.round(tasks.reduce((sum, task) => sum + Math.max(0, task - LONG_TASK_MS), 0) * 10) / 10;

/** How many requests of each kind the page's app has sent so far, and how many paths its file diff requests named. */
interface RequestCounts {
  readonly list: number;
  readonly diffs: number;
  readonly paths: number;
}

const countRequests = async (page: Page): Promise<RequestCounts> => {
  const requests = await page.evaluate<readonly string[]>("window.changesPerf.listRequests()");
  return {
    list: requests.filter((request) => request.endsWith("/changes")).length,
    diffs: requests.filter(
      (request) => request.endsWith("/file-diff") || request.endsWith("/file-diffs"),
    ).length,
    paths: await page.evaluate<number>("window.changesPerf.countPathsRead()"),
  };
};

/**
 * Waits until no read or write runs and no request was sent for 400 ms, so a
 * step's request count includes what its last frame set off. Fails after
 * `WAIT_TIMEOUT_MS`.
 */
async function waitForQuiet(page: Page): Promise<void> {
  const deadline = Date.now() + WAIT_TIMEOUT_MS;
  let seen = -1;
  let since = Date.now();
  while (Date.now() < deadline) {
    const idle = await page.evaluate<boolean>("window.changesPerf.isIdle()");
    const count = await page.evaluate<number>("window.changesPerf.listRequests().length");
    if (!idle || count !== seen) {
      seen = count;
      since = Date.now();
    } else if (Date.now() - since >= 400) return;
    await sleep(50);
  }
  throw new Error("The page never went quiet: a read kept running or kept being sent.");
}

/** Waits until the benchmark's marks hold every name in `names`. Fails naming the missing one. */
async function waitForMarks(page: Page, names: readonly string[]): Promise<void> {
  try {
    await page.waitForFunction(
      `(${JSON.stringify(names)}).every((name) => window.benchmark.marks()[name] !== undefined)`,
      undefined,
      { timeout: WAIT_TIMEOUT_MS },
    );
  } catch (error) {
    const marks = await page.evaluate<Record<string, number>>("window.benchmark.marks()");
    throw new Error(
      `The page never reached ${names.join(" and ")}. Marks: ${JSON.stringify(marks)}.`,
      {
        cause: error,
      },
    );
  }
}

/** Opens the benchmark page in a new page of `context` and returns it once the thread is drawn. */
async function openThread(
  context: BrowserContext,
  url: string,
  delays: { listMs: number; fileMs: number; pathMs: number },
): Promise<Page> {
  const page = await context.newPage();
  await page.addInitScript(INSTRUMENT);
  page.on("pageerror", (error) => {
    pageErrors.push(error);
  });
  const query = new URLSearchParams({
    listMs: String(delays.listMs),
    fileMs: String(delays.fileMs),
    pathMs: String(delays.pathMs),
  });
  await page.goto(`${url}?${query.toString()}`);
  await page.waitForSelector('.header-end button[aria-label="Side pane"]', {
    timeout: WAIT_TIMEOUT_MS,
  });
  await page.evaluate("window.benchmark.warm()");
  return page;
}

/**
 * Presses "Changes" where the app offers it: the chooser of an empty side
 * pane, or the "Open a surface" menu beside the tabs. Opens the side pane
 * first when it is closed. The press is the click on the Changes row.
 */
async function pressChanges(page: Page): Promise<void> {
  if ((await page.$(".side-pane")) === null) {
    await page.click('.header-end button[aria-label="Side pane"]');
  }
  await page.waitForSelector(".side-pane");
  if ((await page.$(".side-pane-chooser")) === null) {
    await page.click('button[aria-label="Open a surface"]');
  }
  const row = page
    .locator(
      '.side-pane-chooser button, [role="menu"][aria-label="Open a surface"] [role="menuitem"]',
    )
    .filter({ hasText: /^Changes/ })
    .first();
  await row.click();
}

/** Reads what the benchmark in the page measured since `begin()`, and the requests made since `before`. */
async function readStep(
  page: Page,
  before: RequestCounts,
): Promise<{ page: PageReading; requests: RequestCounts }> {
  await waitForQuiet(page);
  const reading = await page.evaluate<PageReading>("window.benchmark.end()");
  const after = await countRequests(page);
  return {
    page: reading,
    requests: {
      list: after.list - before.list,
      diffs: after.diffs - before.diffs,
      paths: after.paths - before.paths,
    },
  };
}

/** Opens the Changes tab on `page` and times it: the marks are `firstLine` and `visibleDrawn`. */
async function timeOpening(page: Page): Promise<Reading> {
  const before = await countRequests(page);
  await page.evaluate("window.benchmark.begin()");
  await page.evaluate(
    `window.benchmark.watch("firstLine", "firstDrawn"); window.benchmark.watch("visibleDrawn", "visibleDrawn")`,
  );
  await pressChanges(page);
  await waitForMarks(page, ["firstLine", "visibleDrawn"]);
  const { page: reading, requests } = await readStep(page, before);
  return {
    firstLineMs: reading.marks.firstLine!,
    visibleDrawnMs: reading.marks.visibleDrawn!,
    longestTaskMs: findLongest(reading.longTasks),
    readChanges: requests.list,
    fileDiffRequests: requests.diffs,
    pathsRead: requests.paths,
  };
}

/** Part one of a run: open, reopen, and the layout switch, on one page. */
async function measureOpenReopenLayout(
  context: BrowserContext,
  url: string,
  delays: { listMs: number; fileMs: number; pathMs: number },
): Promise<RunReadings> {
  const page = await openThread(context, url, delays);
  try {
    const open = await timeOpening(page);
    await page.click(".side-pane-tab-close");
    await page.waitForSelector(".changes-files", { state: "detached" });
    await sleep(300);
    const reopen = await timeOpening(page);

    const before = await countRequests(page);
    await page.evaluate("window.benchmark.begin()");
    await page.evaluate(`window.benchmark.watch("redrawn", "visibleSplit")`);
    await page.click('.changes-layout button[aria-label="Split"]');
    await waitForMarks(page, ["redrawn"]);
    const { page: reading, requests } = await readStep(page, before);
    const layout = {
      redrawnMs: reading.marks.redrawn!,
      longestTaskMs: findLongest(reading.longTasks),
      fileDiffRequests: requests.diffs,
      pathsRead: requests.paths,
    };
    return { open, reopen, layout };
  } finally {
    await page.close();
  }
}

/** Part two of a run: scroll the opened list from top to bottom at `SCROLL_SPEED`. */
async function measureScroll(
  context: BrowserContext,
  url: string,
  delays: { listMs: number; fileMs: number; pathMs: number },
): Promise<RunReadings> {
  const page = await openThread(context, url, delays);
  try {
    await timeOpening(page);
    const before = await countRequests(page);
    await page.evaluate("window.benchmark.begin()");
    await page.evaluate(`window.benchmark.scroll(${String(SCROLL_SPEED)})`);
    const { page: reading, requests } = await readStep(page, before);
    return {
      scroll: {
        longTasks: reading.longTasks.filter((duration) => duration > LONG_TASK_MS).length,
        longestTaskMs: findLongest(reading.longTasks),
        blockingMs: sumBlocking(reading.longTasks),
        droppedFrames: reading.gaps.filter((gap) => gap > DROPPED_FRAME_MS).length,
        longestFrameGapMs: findLongest(reading.gaps),
        fileDiffRequests: requests.diffs,
        pathsRead: requests.paths,
      },
    };
  } finally {
    await page.close();
  }
}

/** Part three of a run: pick a file far down in the compact file list, and time its diff. */
async function measureSecondFile(
  context: BrowserContext,
  url: string,
  delays: { listMs: number; fileMs: number; pathMs: number },
): Promise<RunReadings> {
  const page = await openThread(context, url, delays);
  try {
    await timeOpening(page);
    await page.click(".changes-file-count");
    const row = page.locator(".changes-file-row").nth(FAR_FILE_ROW);
    const path = await row.getAttribute("title");
    if (path === null) throw new Error(`The file list has no row ${String(FAR_FILE_ROW)}.`);
    const before = await countRequests(page);
    await page.evaluate("window.benchmark.begin()");
    await page.evaluate(`window.benchmark.watch("drawn", "fileDrawn", ${JSON.stringify(path)})`);
    await row.click();
    await waitForMarks(page, ["drawn"]);
    const { page: reading, requests } = await readStep(page, before);
    return {
      secondFile: {
        drawnMs: reading.marks.drawn!,
        longestTaskMs: findLongest(reading.longTasks),
        fileDiffRequests: requests.diffs,
        pathsRead: requests.paths,
      },
    };
  } finally {
    await page.close();
  }
}

/** The one very large file of the benchmark's change (changes-perf-world.ts). */
const HUGE_FILE_PATH = "src/platform/generated/api-types.ts";

/**
 * Part four of a run: the huge file picked from the compact file list, to its
 * diff drawn; scrolled through from its top to its bottom; and switched to
 * split there.
 */
async function measureHugeFile(
  context: BrowserContext,
  url: string,
  delays: { listMs: number; fileMs: number; pathMs: number },
): Promise<RunReadings> {
  const page = await openThread(context, url, delays);
  try {
    await timeOpening(page);
    const file = `.changes-file[data-file-path="${HUGE_FILE_PATH}"]`;
    await page.click(".changes-file-count");
    const row = page.locator(`.changes-file-row[title="${HUGE_FILE_PATH}"]`);

    let before = await countRequests(page);
    await page.evaluate("window.benchmark.begin()");
    await page.evaluate(
      `window.benchmark.watch("drawn", "fileDrawn", ${JSON.stringify(HUGE_FILE_PATH)})`,
    );
    await row.click();
    await waitForMarks(page, ["drawn"]);
    let step = await readStep(page, before);
    const hugeJump = {
      drawnMs: step.page.marks.drawn!,
      longestTaskMs: findLongest(step.page.longTasks),
      blockingMs: sumBlocking(step.page.longTasks),
      fileDiffRequests: step.requests.diffs,
    };

    // From the file's top at the view's top to its bottom at the view's bottom.
    const distance = await page.evaluate<number>(`(() => {
      const section = document.querySelector(${JSON.stringify(file)});
      let scroller = section.parentElement;
      while (!["auto", "scroll"].includes(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
      scroller.scrollTop += section.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      return section.offsetHeight - scroller.clientHeight;
    })()`);
    await sleep(300);
    await waitForQuiet(page);
    before = await countRequests(page);
    await page.evaluate("window.benchmark.begin()");
    await page.evaluate(`window.benchmark.watchBlank(${JSON.stringify(HUGE_FILE_PATH)})`);
    await page.evaluate(`window.benchmark.scrollBy(${String(distance)}, ${String(SCROLL_SPEED)})`);
    step = await readStep(page, before);
    const hugeScroll = {
      distancePx: distance,
      longTasks: step.page.longTasks.filter((duration) => duration > LONG_TASK_MS).length,
      longestTaskMs: findLongest(step.page.longTasks),
      blockingMs: sumBlocking(step.page.longTasks),
      droppedFrames: step.page.gaps.filter((gap) => gap > DROPPED_FRAME_MS).length,
      longestFrameGapMs: findLongest(step.page.gaps),
      blankFrames: step.page.blankFrames,
    };

    before = await countRequests(page);
    await page.evaluate("window.benchmark.begin()");
    await page.evaluate(`window.benchmark.watch("redrawn", "visibleSplit")`);
    await page.click('.changes-layout button[aria-label="Split"]');
    await waitForMarks(page, ["redrawn"]);
    step = await readStep(page, before);
    const hugeSplit = {
      redrawnMs: step.page.marks.redrawn!,
      longestTaskMs: findLongest(step.page.longTasks),
      blockingMs: sumBlocking(step.page.longTasks),
    };
    return { hugeJump, hugeScroll, hugeSplit };
  } finally {
    await page.close();
  }
}

/** Records one run at a human pace to `<label>.webm` in `directory`: open, scroll, switch to split. */
async function recordVideo(
  browser: Awaited<ReturnType<typeof launchCaptureBrowser>>,
  url: string,
  delays: { listMs: number; fileMs: number; pathMs: number },
  directory: string,
  label: string,
): Promise<string> {
  await mkdir(directory, { recursive: true });
  const context = await browser.newContext({
    viewport: VIEWPORT,
    recordVideo: { dir: directory, size: VIEWPORT },
    locale: "en-US",
    timezoneId: "UTC",
  });
  const page = await openThread(context, url, delays);
  const video = page.video();
  await sleep(1200);
  await timeOpening(page);
  await sleep(1500);
  await page.evaluate("window.benchmark.begin()");
  await page.evaluate(`window.benchmark.scroll(${String(VIDEO_SCROLL_SPEED)})`);
  await page.evaluate("window.benchmark.end()");
  await sleep(1500);
  await page.evaluate(
    "window.scrollTo(0, 0); document.querySelector('.changes-files').parentElement.scrollTop = 0",
  );
  await sleep(1000);
  await page.click('.changes-layout button[aria-label="Split"]');
  await sleep(2500);
  const recorded = await video!.path();
  await context.close();
  const target = join(directory, `${label}.webm`);
  await rename(recorded, target);
  return target;
}

/** Prints one row per measurement, with its median over the runs, as a table. */
function printTable(medians: Record<string, Reading>): void {
  const rows = Object.entries(medians).flatMap(([part, reading]) =>
    Object.entries(reading).map(([name, value]) => ({ part, measurement: name, median: value })),
  );
  const width = Math.max(...rows.map((row) => row.part.length + row.measurement.length + 1));
  for (const row of rows) {
    const name = `${row.part}.${row.measurement}`;
    process.stdout.write(`${name.padEnd(width + 2)}${String(row.median).padStart(10)}\n`);
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      label: { type: "string", default: "before" },
      runs: { type: "string", default: "5" },
      listMs: { type: "string", default: "0" },
      fileMs: { type: "string", default: "0" },
      pathMs: { type: "string", default: "4" },
      out: { type: "string" },
      video: { type: "string" },
    },
  });
  const runs = Number(values.runs);
  const delays = {
    listMs: Number(values.listMs),
    fileMs: Number(values.fileMs),
    pathMs: Number(values.pathMs),
  };
  if (!Number.isInteger(runs) || runs < 1) {
    throw new Error("--runs must be a whole number of at least 1.");
  }
  const label = values.label;
  const outFile = resolve(values.out ?? join(packageDir, "out", "perf-changes", `${label}.json`));

  const server = await startSpecimenServer();
  const browser = await launchCaptureBrowser();
  try {
    const url = `${server.specimensUrl}changes-perf.html`;
    const newContext = (): Promise<BrowserContext> =>
      browser.newContext({ viewport: VIEWPORT, locale: "en-US", timezoneId: "UTC" });
    // A throwaway run first: it makes the server transform every module, so no run pays for that.
    const warmContext = await newContext();
    await (await openThread(warmContext, url, delays)).close();
    await warmContext.close();
    failOnPageErrors();

    const perRun: RunReadings[] = [];
    for (let run = 0; run < runs; run++) {
      const context = await newContext();
      try {
        const readings = {
          ...(await measureOpenReopenLayout(context, url, delays)),
          ...(await measureScroll(context, url, delays)),
          ...(await measureSecondFile(context, url, delays)),
          ...(await measureHugeFile(context, url, delays)),
        };
        perRun.push(readings);
        process.stdout.write(`run ${String(run + 1)} of ${String(runs)} done\n`);
      } finally {
        await context.close();
      }
      failOnPageErrors();
    }

    const medians: Record<string, Reading> = {};
    for (const [part, reading] of Object.entries(perRun[0]!)) {
      medians[part] = Object.fromEntries(
        Object.keys(reading).map((name) => [
          name,
          computeMedian(perRun.map((each) => each[part]![name]!)),
        ]),
      );
    }
    printTable(medians);
    await mkdir(dirname(outFile), { recursive: true });
    await writeFile(
      outFile,
      `${JSON.stringify({ label, runs, ...delays, viewport: VIEWPORT, scrollSpeedPxPerSecond: SCROLL_SPEED, medians, perRun }, null, 2)}\n`,
    );
    process.stdout.write(`wrote ${outFile}\n`);

    if (values.video !== undefined) {
      const video = await recordVideo(browser, url, delays, resolve(values.video), label);
      process.stdout.write(`wrote ${video}\n`);
      failOnPageErrors();
    }
  } finally {
    await browser.close();
    await server.close();
  }
}

try {
  await main();
} catch (error) {
  process.stderr.write(
    `FAILED: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  );
  process.exitCode = 1;
}
