/**
 * Measures one ready specimen page for `pnpm ui:metrics`
 * (scripts/ui-metrics.ts): the page is loaded once, and every metric is read
 * from it in place, each change to the page undone before the next. The
 * browser side is the UI probe (src/renderer/specimens/ui-probe.ts); this
 * file takes the screenshots, does the pixel checks (scripts/ui-pixels.ts)
 * and turns the facts into numbers (scripts/ui-summary.ts).
 *
 * Runs on plain Node by stripping types, so it uses only syntax that
 * stripping can erase: no enums, namespaces or parameter properties.
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PNG } from "pngjs";
import type { Page } from "playwright";
import type {
  ClippingFacts,
  DisciplineFacts,
  FocusOutcome,
  GlyphSpecimen,
  Perturbation,
  ProbeRect,
  ProbeTarget,
  ProseFacts,
  TextFragment,
  ThemeTokens,
} from "../src/renderer/specimens/ui-probe-types.ts";
import { SCROLL_TIMERS_FUNCTION, screenshotVariant } from "./ui-capture.ts";
import {
  COMPOSER_SELECTOR,
  GLASS_PERCENTS,
  isDarkTheme,
  RUN_WIDE_THEME,
  UI_SCREENS,
  WINDOW_SIZE,
  type UiVariant,
} from "./ui-screens.ts";
import {
  checkFocusRing,
  checkNonTextPart,
  measureBoundaryContrast,
  countDifferingPixels,
  measureFragmentContrast,
  type DecodedImage,
} from "./ui-pixels.ts";
import {
  summarizeContrast,
  summarizeDiscipline,
  summarizeGlyphs,
  summarizeProse,
  summarizeResilience,
  summarizeTargets,
  summarizeText,
  summarizeTokens,
  type MeasuredFragment,
  type MeasuredGlyphPair,
  rankElements,
  type MetricSummary,
  type MetricValues,
} from "./ui-summary.ts";
import type { MetricElement, MetricElements } from "./ui-ratchet.ts";

/** The scale the metrics are measured at. 2x would only repeat 1x with finer pixels. */
export const METRICS_SCALE = 1;

/** The glass level the page loads with, and the level the contrast is also measured at. */
const [DEFAULT_GLASS_PERCENT, SOLID_GLASS_PERCENT] = GLASS_PERCENTS;

/** The size of the window the reflow check shrinks to, in CSS px: the window of 1440 px at 150% zoom is 960 px wide. */
const REFLOW_WINDOW = { width: 960, height: 600 } as const;

/** How far around a target the focus check looks for a ring, in CSS px. A ring with an offset reaches beyond the target's box. */
const FOCUS_CLIP_MARGIN_PX = 12;

/** The address the probe module is served at, from the origin of every specimen page. */
const PROBE_URL = "/specimens/ui-probe.ts";

/** The probe's functions as the page defines them (src/renderer/specimens/ui-probe.ts). */
interface ProbeFunctions {
  resolveThemeTokens(): ThemeTokens;
  collectText(): TextFragment[];
  hideText(): void;
  showText(): void;
  hideOpacityGroups(ids: ReadonlyArray<number>): void;
  showOpacityGroups(): void;
  setGlass(percent: number): void;
  collectDiscipline(): DisciplineFacts;
  collectTargets(): ProbeTarget[];
  focusTarget(id: number): FocusOutcome;
  blurTarget(): void;
  measureParts(selectors: ReadonlyArray<string>): ProbeRect[][];
  applyPerturbation(perturbation: Perturbation): void;
  removePerturbation(): void;
  measureClipping(): ClippingFacts;
  measureProse(): ProseFacts;
  showGlyphSpecimen(): GlyphSpecimen[];
  hideGlyphSpecimen(): void;
}

/** The probe as this program calls it: each function runs in the page and returns a promise. */
type PageProbe = {
  [Name in keyof ProbeFunctions]: (
    ...args: Parameters<ProbeFunctions[Name]>
  ) => Promise<ReturnType<ProbeFunctions[Name]>>;
};

/**
 * Returns the probe of `page`: an object whose methods run the probe's
 * functions of the same name inside the page. The page imports the module on
 * the first call; later calls reuse that instance, so the state the probe
 * keeps (hidden text, the focused target, a perturbation) survives between
 * calls.
 */
function bindProbe(page: Page): PageProbe {
  return new Proxy({} as PageProbe, {
    get: (_target, name) => {
      // An `await` on the probe itself would otherwise look for a `then`.
      if (name === "then") return undefined;
      return (...args: unknown[]) =>
        page.evaluate(
          // Runs in the page, where the annotation is already stripped.
          ([url, functionName, functionArguments]) =>
            import(url).then((probe: Record<string, (...input: unknown[]) => unknown>) =>
              probe[functionName]!(...functionArguments),
            ),
          [PROBE_URL, String(name), args] as const,
        );
    },
  });
}

/** How many times the page is waited for or measured, at most, while it settles. */
const MAXIMUM_SETTLE_ATTEMPTS = 20;

/** The id of the style element that stops the page's motion. */
const FREEZE_STYLE_ID = "ui-metrics-freeze";

/**
 * The style that ends the page's motion at once: every animation and
 * transition lasts no time, so the page shows what they end with, and the
 * caret is hidden. It does not remove them (`animation: none` would drop the
 * end state of an animation that fills forwards), and it is not what a
 * screenshot with `animations: "disabled"` does to infinite animations, but
 * it gives the same pixels on these pages.
 */
const FREEZE_STYLE =
  "*, *::before, *::after { animation-duration: 0s !important; animation-delay: 0s !important; " +
  "animation-iteration-count: 1 !important; transition-duration: 0s !important; " +
  "transition-delay: 0s !important; caret-color: transparent !important; }";

/** Takes screenshots of a page whose motion is stopped. */
interface Camera {
  /** Returns a screenshot of the window, or of the part of it in `clip` (CSS px, on the window), decoded. */
  capture(clip?: ProbeRect): Promise<DecodedImage>;
  /** Lets the page move again. The camera takes no more screenshots after this. */
  release(): Promise<void>;
}

/**
 * Stops the motion of the page and returns a camera for it. The golden is
 * taken before, with Playwright's `animations: "disabled"`. Every screenshot
 * after it comes from here, because Playwright prepares each screenshot with
 * several round trips to the page (finish the animations, hide the caret, put
 * it all back), and most of the measurement is screenshots. With nothing
 * moving, that work has no effect, so the camera asks the browser for the
 * picture directly and for the fast PNG encoding, which holds the same pixels
 * in more bytes. The page also settles sooner after a change, because
 * transitions have nothing to wait for.
 *
 * The text-resilience checks must not run while the page is stopped. On two
 * screens, since removed, a narrow window measured about 650 more clipped
 * characters with the motion stopped than with it running (the cause was not
 * tracked down), and the measure should be what a user sees. Call
 * `release` before them. Fails when the browser refuses a debugging session.
 */
async function stopPageMotion(page: Page): Promise<Camera> {
  // A string, because this program has no DOM types.
  await page.evaluate(`(() => {
    const style = document.createElement("style");
    style.id = ${JSON.stringify(FREEZE_STYLE_ID)};
    style.textContent = ${JSON.stringify(FREEZE_STYLE)};
    document.head.append(style);
  })()`);
  const session = await page.context().newCDPSession(page);
  return {
    capture: async (clip) => {
      const { data } = await session.send("Page.captureScreenshot", {
        format: "png",
        optimizeForSpeed: true,
        ...(clip === undefined
          ? {}
          : {
              clip: {
                x: clip.left,
                y: clip.top,
                width: clip.right - clip.left,
                height: clip.bottom - clip.top,
                scale: 1,
              },
            }),
      });
      return PNG.sync.read(Buffer.from(data, "base64"));
    },
    release: async () => {
      await session.detach();
      await page.evaluate(`document.getElementById(${JSON.stringify(FREEZE_STYLE_ID)})?.remove()`);
    },
  };
}

/**
 * Waits until the page has drawn what a change of its size or style makes it
 * draw: every animation and transition that ends has ended, the virtual lists
 * no longer count as scrolling, and two frames have passed. Animations that
 * never end, such as a working face, are not waited for. Fails when the page
 * has not settled after `MAXIMUM_SETTLE_ATTEMPTS` rounds, because a measure
 * taken then could differ from run to run.
 *
 * - A window that shrinks starts transitions, some of them after a delay, so
 *   a measure taken before they end differs from run to run.
 * - A list that still counts as scrolling lays out the next change
 *   differently, by how much time has passed since its last scroll (see
 *   `SCROLL_TIMERS_SCRIPT` in scripts/ui-capture.ts).
 */
async function waitForPageToSettle(page: Page): Promise<void> {
  // A string, because this program has no DOM types.
  await page.evaluate(`(async () => {
    const nextFrames = () =>
      new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    for (let round = 0; round < ${String(MAXIMUM_SETTLE_ATTEMPTS)}; round += 1) {
      await nextFrames();
      const ending = document
        .getAnimations()
        .filter((animation) => Number.isFinite(animation.effect?.getComputedTiming().endTime ?? 0));
      if (!ending.every((animation) => animation.playState === "finished")) {
        await Promise.all(ending.map((animation) => animation.finished.catch(() => undefined)));
        continue;
      }
      // A list that stops counting as scrolling renders again, so the frames are waited for again.
      if (!(await window[${JSON.stringify(SCROLL_TIMERS_FUNCTION)}]())) return;
    }
    throw new Error("The page did not settle within ${String(MAXIMUM_SETTLE_ATTEMPTS)} rounds: an animation or a scroll kept starting again.");
  })()`);
}

/**
 * Measures how much text is clipped or overlapping, once the page has stopped
 * moving. A change of the text or of the window can set off a second layout
 * in the page (a virtual list that renders other rows, a field that grows),
 * and a measure taken in between differs from run to run. So it waits two
 * frames, measures, and repeats until two measures in a row are the same.
 * Fails when the page does not settle within 20 measures, which means the
 * numbers could not be repeated. The element lists (clipped texts, overlaps)
 * come from the last of the settled measures.
 */
async function measureSettledClipping(page: Page, probe: PageProbe): Promise<ClippingFacts> {
  let previous: ClippingFacts | undefined;
  for (let attempt = 0; attempt < MAXIMUM_SETTLE_ATTEMPTS; attempt += 1) {
    await waitForPageToSettle(page);
    const facts = await probe.measureClipping();
    if (
      previous?.clippedCharacters === facts.clippedCharacters &&
      previous.overlappingPairs === facts.overlappingPairs
    ) {
      return facts;
    }
    previous = facts;
  }
  throw new Error(
    `The text of the page kept changing: ${String(MAXIMUM_SETTLE_ATTEMPTS)} measures in a row differed.`,
  );
}

/**
 * Reads the contrast of every line of text on the page as it is drawn now.
 * Takes one screenshot with the text hidden, and a second with the outermost
 * opacity groups hidden as well, only when some text sits in one. Returns the
 * lines that have pixels to measure on; the others are scrolled away or
 * clipped. Leaves the page as it found it.
 */
async function measureTextContrast(camera: Camera, probe: PageProbe): Promise<MeasuredFragment[]> {
  const fragments = await probe.collectText();
  await probe.hideText();
  const textHidden = await camera.capture();
  const groupIds = [
    ...new Set(
      fragments.flatMap(({ opacityGroups }) => opacityGroups.slice(0, 1).map((g) => g.id)),
    ),
  ];
  let behind: DecodedImage | null = null;
  if (groupIds.length > 0) {
    await probe.hideOpacityGroups(groupIds);
    behind = await camera.capture();
    await probe.showOpacityGroups();
  }
  await probe.showText();

  const measured: MeasuredFragment[] = [];
  for (const fragment of fragments) {
    const contrast = measureFragmentContrast(fragment, textHidden, behind, METRICS_SCALE);
    if (contrast !== null) measured.push({ fragment, contrast });
  }
  return measured;
}

/** Returns `box` grown by the focus margin, cut to the window and rounded outwards to whole pixels. */
function buildFocusClip(box: ProbeRect): ProbeRect {
  return {
    left: Math.max(0, Math.floor(box.left - FOCUS_CLIP_MARGIN_PX)),
    top: Math.max(0, Math.floor(box.top - FOCUS_CLIP_MARGIN_PX)),
    right: Math.min(WINDOW_SIZE.width, Math.ceil(box.right + FOCUS_CLIP_MARGIN_PX)),
    bottom: Math.min(WINDOW_SIZE.height, Math.ceil(box.bottom + FOCUS_CLIP_MARGIN_PX)),
  };
}

/**
 * Takes the focus off whatever has it and waits for the page to settle, so
 * that no control shows a focus ring. Fails when a control still matches
 * `:focus-visible` afterwards, because the page took the focus back.
 */
async function removeFocusFromPage(page: Page): Promise<void> {
  await page.evaluate(`(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  })()`);
  await waitForPageToSettle(page);
  const stillFocused = await page.evaluate<boolean>(
    `document.querySelector(":focus-visible") !== null`,
  );
  if (stillFocused) {
    throw new Error(
      "A control kept the focus after it was removed, so no unfocused capture exists.",
    );
  }
}

/**
 * Focuses each target that lies wholly in the window, as a keyboard user
 * does, and returns the ones that show no focus ring: the focus did not land, or
 * the pixels around the target did not change enough from an unfocused
 * capture of the page. Every control is checked on its own, because a
 * component can style its focus differently in one place than in another.
 *
 * It takes the focus off the page first and compares with a capture taken
 * after that, never with the golden. The golden may show the ring of a control
 * that had the focus when the page loaded, and a control without a ring of
 * its own, next to it, would then pass on the pixels where that ring was.
 *
 * Each control costs one call into the page (`focusTarget`, which also blurs
 * the control before it) and one small screenshot of the clip around it.
 * Leaves the page with nothing focused.
 *
 * Focusing a control can re-render others before their turn: on the Inbox,
 * focus on a row makes that thing current, and the pane then draws its
 * controls. A control replaced that way is skipped, not counted, and named on
 * the output under `label`, because whether it is replaced before its turn
 * depends on when the page's reads answer.
 */
async function listTargetsWithoutFocusRing(
  page: Page,
  camera: Camera,
  probe: PageProbe,
  targets: ReadonlyArray<ProbeTarget>,
  label: string,
): Promise<MetricSummary> {
  await removeFocusFromPage(page);
  const unfocused = await camera.capture();
  const missing: MetricElement[] = [];
  const replacedNames: string[] = [];
  let hasFocusedTarget = false;
  for (const target of targets) {
    if (!target.inWindow) continue;
    const { focused, replaced } = await probe.focusTarget(target.id);
    if (replaced) {
      replacedNames.push(target.name);
      continue;
    }
    hasFocusedTarget = true;
    let hasRing = false;
    if (focused) {
      const clip = buildFocusClip(target.box);
      const clipped = await camera.capture(clip);
      hasRing = checkFocusRing(unfocused, clipped, clip, target.box, METRICS_SCALE).visible;
    }
    if (!hasRing) missing.push({ element: target.element, contribution: 1 });
  }
  if (hasFocusedTarget) await probe.blurTarget();
  if (replacedNames.length > 0) {
    console.log(
      `${label}: ${String(replacedNames.length)} controls were re-rendered by an earlier control's focus, so their focus ring was not checked: ${replacedNames.join(", ")}`,
    );
  }
  return {
    values: { "focus.missing": missing.length },
    elements: missing.length === 0 ? {} : { "focus.missing": rankElements(missing, "sum") },
  };
}

/**
 * Draws the confusable glyph pairs in the page, takes one screenshot, and
 * returns how many pixels differ between the two glyphs of each pair. The
 * specimen is removed again before this returns.
 */
async function measureGlyphPairs(camera: Camera, probe: PageProbe): Promise<MeasuredGlyphPair[]> {
  const specimens = await probe.showGlyphSpecimen();
  const image = await camera.capture();
  await probe.hideGlyphSpecimen();
  return specimens.map(({ pair, first, second }) => ({
    pair,
    differingPixels: countDifferingPixels(image, first, second, METRICS_SCALE),
  }));
}

/**
 * Checks the borders and marks that `variant`'s screen names in
 * `nonTextParts` against the golden, and returns the ones that fail, each named
 * by its selector and its place in the matches, with the share of the required
 * contrasting pixels it reached as its contribution (the lowest first). Fails
 * when a selector matches nothing visible: the screen changed and its list did not.
 */
async function listFailingNonTextParts(
  probe: PageProbe,
  golden: DecodedImage,
  variant: UiVariant,
): Promise<MetricSummary> {
  const parts = variant.screen.nonTextParts;
  const boxesPerPart = await probe.measureParts(parts.map(({ selector }) => selector));
  const failing: MetricElement[] = [];
  parts.forEach(({ selector, kind }, index) => {
    const boxes = boxesPerPart[index]!;
    if (boxes.length === 0) {
      throw new Error(
        `The non-text selector "${selector}" of the screen ${variant.screen.name} matches nothing visible. Fix nonTextParts in scripts/ui-screens.ts.`,
      );
    }
    boxes.forEach((box, position) => {
      const result = checkNonTextPart(golden, box, kind, METRICS_SCALE);
      if (!result.passes) {
        failing.push({
          element: `${selector} (match ${String(position + 1)} of ${String(boxes.length)})`,
          contribution:
            result.requiredPixels === 0 ? 0 : result.qualifyingPixels / result.requiredPixels,
        });
      }
    });
  });
  failing.sort((a, b) => a.contribution - b.contribution);
  return {
    values: { "nonText.failing": failing.length },
    elements: failing.length === 0 ? {} : { "nonText.failing": failing },
  };
}

/**
 * Returns `nonText.composerBoundary` for a screen that has a composer: the
 * WCAG ratio its edge reaches (the lowest of its boxes), read from the golden.
 * Returns nothing for a screen without a composer.
 */
async function measureComposerBoundary(
  probe: PageProbe,
  golden: DecodedImage,
  variant: UiVariant,
): Promise<MetricSummary> {
  const hasComposer = variant.screen.nonTextParts.some(
    ({ selector }) => selector === COMPOSER_SELECTOR,
  );
  if (!hasComposer) return { values: {}, elements: {} };
  const [boxes] = await probe.measureParts([COMPOSER_SELECTOR]);
  const ratio = Math.min(
    ...(boxes ?? []).map((box) => measureBoundaryContrast(golden, box, METRICS_SCALE)),
  );
  // The composer is named by its selector, which is the one element the value comes from.
  return {
    values: { "nonText.composerBoundary": ratio },
    elements: { "nonText.composerBoundary": [{ element: COMPOSER_SELECTOR, contribution: ratio }] },
  };
}

/** How long each kind of work took on one page, in seconds. */
export interface PageTimings {
  readonly contrast: number;
  readonly focus: number;
  readonly resilience: number;
  readonly other: number;
}

/** What `measurePage` returns. */
export interface PageMeasurement {
  /** Metric keys (`<theme>/<screen>/<metric>`, and the theme's tokens and the run's own keys on the pages that measure them) to numbers. */
  readonly values: MetricValues;
  /** The elements behind each key of `values` that has any, keyed the same way, worst first. See `MetricSummary`. */
  readonly elements: MetricElements;
  readonly timings: PageTimings;
}

/** Returns whether `variant` is the first screen of its theme, which also measures the theme's tokens. */
function isFirstScreen(variant: UiVariant): boolean {
  return variant.screen === UI_SCREENS[0];
}

/**
 * Measures the ready page of `variant` and returns all its metrics, with the
 * keys `<theme>/<screen>/<metric>`. The page is measured in this order, and
 * each change is undone before the next:
 *
 * 1. the golden screenshot, written to `<outputDir>/<theme>/<screen>.png`;
 * 2. the contrast of the text at glass 40 and at glass 0;
 * 3. the type, shape and spacing values;
 * 4. the borders and marks of the controls, against the golden;
 * 5. the click targets and their focus rings, which first takes the focus off
 *    the page;
 * 6. the prose measure (only on the long thread);
 * 7. the theme's tokens and the glyphs, where the page is asked for them;
 * 8. how the text survives a narrow window, the spacing of WCAG 1.4.12 and
 *    the largest Text size.
 *
 * Steps 2 to 7 run with the motion of the page stopped (see `stopPageMotion`)
 * and step 8 with it running again. The one change that stays is the focus:
 * step 5 takes it off the page, and the steps after it run on a page with
 * nothing focused.
 *
 * The prose is read before the window shrinks, because a narrow window can
 * leave the scroll positions of a long transcript changed. The narrow window
 * comes before the other two changes of the text, because the thread screens
 * do not always return to their first layout once the text size or spacing is
 * removed, and the narrow window then measured one of two layouts at random.
 *
 * On the first screen of a theme it adds the theme's token metrics
 * (`<theme>/tokens/...`), and on the first screen of the first theme the
 * glyph metrics (`run/...`). Fails when the screenshot is blank or the wrong
 * size, or when a probe call fails.
 */
export async function measurePage(
  page: Page,
  variant: UiVariant,
  outputDir: string,
): Promise<PageMeasurement> {
  const probe = bindProbe(page);
  const prefix = `${variant.theme}/${variant.screen.name}/`;
  const dark = isDarkTheme(variant.theme);
  const values: MetricValues = {};
  const elements: Record<string, ReadonlyArray<MetricElement>> = {};
  const addWithPrefix = (keyPrefix: string, summary: MetricSummary, suffix = ""): void => {
    for (const [name, value] of Object.entries(summary.values)) {
      values[`${keyPrefix}${name}${suffix}`] = value;
    }
    for (const [name, list] of Object.entries(summary.elements)) {
      elements[`${keyPrefix}${name}${suffix}`] = list;
    }
  };
  const add = (summary: MetricSummary, suffix = ""): void => addWithPrefix(prefix, summary, suffix);
  const timings = { contrast: 0, focus: 0, resilience: 0, other: 0 };
  const startedAt = performance.now();
  let mark = startedAt;
  const lap = (kind: keyof PageTimings): void => {
    const now = performance.now();
    timings[kind] += (now - mark) / 1000;
    mark = now;
  };

  const { png } = await screenshotVariant(page, variant);
  await writeFile(join(outputDir, variant.theme, `${variant.screen.name}.png`), png);
  const golden: DecodedImage = PNG.sync.read(png);
  const camera = await stopPageMotion(page);
  lap("other");

  const measured = await measureTextContrast(camera, probe);
  add(summarizeContrast(measured, dark));
  add(summarizeText(measured));
  await probe.setGlass(SOLID_GLASS_PERCENT);
  await waitForPageToSettle(page);
  add(summarizeContrast(await measureTextContrast(camera, probe), dark), "@glass0");
  await probe.setGlass(DEFAULT_GLASS_PERCENT);
  await waitForPageToSettle(page);
  lap("contrast");

  const discipline = await probe.collectDiscipline();
  const expectedSamples = variant.screen.fixedSizeSamples ?? 0;
  if (discipline.fixedSizeSamples !== expectedSamples) {
    throw new Error(
      `The screen ${variant.screen.name} has ${String(discipline.fixedSizeSamples)} text samples exempt from the type scale, and expects ${String(expectedSamples)}. ` +
        "Fix fixedSizeSamples in scripts/ui-screens.ts, or the exemption in the probe (src/renderer/specimens/ui-probe.ts).",
    );
  }
  add(summarizeDiscipline(discipline));
  lap("other");

  add(await listFailingNonTextParts(probe, golden, variant));
  add(await measureComposerBoundary(probe, golden, variant));

  const targets = await probe.collectTargets();
  add(summarizeTargets(targets));
  lap("other");
  add(
    await listTargetsWithoutFocusRing(
      page,
      camera,
      probe,
      targets,
      `${variant.theme}/${variant.screen.name}`,
    ),
  );
  lap("focus");

  if (variant.screen.name === "thread-long") {
    add(summarizeProse(await probe.measureProse()));
  }
  if (isFirstScreen(variant)) {
    addWithPrefix(`${variant.theme}/tokens/`, summarizeTokens(await probe.resolveThemeTokens()));
    if (variant.theme === RUN_WIDE_THEME) {
      addWithPrefix("run/", summarizeGlyphs(await measureGlyphPairs(camera, probe)));
    }
  }
  await camera.release();
  lap("other");

  add(summarizeResilience("rest", await measureSettledClipping(page, probe)));
  await page.setViewportSize(REFLOW_WINDOW);
  add(summarizeResilience("reflow", await measureSettledClipping(page, probe)));
  await page.setViewportSize(WINDOW_SIZE);
  await waitForPageToSettle(page);
  for (const [perturbation, prefixName] of [
    ["text-spacing", "textSpacing"],
    ["largest-text-size", "textSize"],
  ] as const) {
    await probe.applyPerturbation(perturbation);
    add(summarizeResilience(prefixName, await measureSettledClipping(page, probe)));
    await probe.removePerturbation();
    // Lets the page draw the layout it returns to before the next change.
    // Without the wait, the next change can land in the same frame, and the
    // page then handles the scroll event of the first one against the layout
    // of the second: a transcript that was at the bottom reads it as a
    // scroll up, stops following the bottom, and the text it leaves under
    // the header is counted as overlapping.
    await waitForPageToSettle(page);
  }
  lap("resilience");
  return { values, elements, timings };
}
