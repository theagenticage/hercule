import { globSync, readFileSync } from "node:fs";
import { defineProject } from "vitest/config";
import react, { reactCompilerPreset } from "@vitejs/plugin-react";
import babel from "@rolldown/plugin-babel";

/**
 * How long a test or a hook may run before vitest stops it. The same limit as
 * the other projects in the root `vitest.config.ts`, which explains it: it
 * catches a hang and is not a speed check.
 */
const HANG_LIMIT_MS = 60_000;

/**
 * Finds desktop-renderer test files that mutate modules or browser globals
 * (`vi.mock`, `vi.doMock`, `vi.resetModules`, `vi.stubGlobal`, `vi.spyOn` on
 * `globalThis`/`window`/`document`/`navigator`, or `Object.defineProperty` on
 * those globals). Those files run in `desktop-renderer-isolated` with their own
 * module cache; all other renderer files share one module cache per worker
 * (`isolate: false`).
 */
export const findIsolatedRendererTests = (): Array<string> =>
  globSync("src/renderer/**/*.test.{ts,tsx}", { cwd: import.meta.dirname }).filter((file) =>
    /\bvi\.(mock|doMock|resetModules|stubGlobal)\(|\bspyOn\((globalThis|window|document|navigator)\b|Object\.defineProperty\((window|document|navigator|globalThis)\b|\bstubIntersectionObserver\b|\bholdUndoWindow\b|toFake:[^\n]*(requestAnimationFrame|performance)/.test(
      readFileSync(`${import.meta.dirname}/${file}`, "utf8"),
    ),
  );

const isolatedRendererTests = findIsolatedRendererTests();

/**
 * The `desktop-renderer` project of the root `vitest.config.ts`: the
 * renderer's tests on jsdom, sharing one module cache per worker (`isolate: false`).
 *
 * The files of a worker also share one window, so before every test vitest
 * undoes each spy, stubbed global and stubbed environment variable that an
 * earlier test left (`restoreMocks`, `unstubGlobals`, `unstubEnvs`). A stub
 * made in `beforeEach` still holds for its test. Without this, a stub made by
 * a helper, which `findIsolatedRendererTests` cannot see in the test file,
 * reaches the next file in the worker: `holdAnimationFrames` held every
 * animation frame of the next file's first test.
 */
export default defineProject({
  plugins: [react(), babel({ presets: [reactCompilerPreset()] })],
  test: {
    name: "desktop-renderer",
    environment: "jsdom",
    css: true,
    isolate: false,
    restoreMocks: true,
    unstubGlobals: true,
    unstubEnvs: true,
    globals: true,
    testTimeout: HANG_LIMIT_MS,
    hookTimeout: HANG_LIMIT_MS,
    setupFiles: ["../../scripts/test-timer-trap.ts", "src/renderer/test-setup.ts"],
    include: ["src/renderer/**/*.test.{ts,tsx}"],
    exclude: isolatedRendererTests,
  },
});
