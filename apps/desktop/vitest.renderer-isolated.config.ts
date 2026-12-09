import { defineProject } from "vitest/config";
import react, { reactCompilerPreset } from "@vitejs/plugin-react";
import babel from "@rolldown/plugin-babel";
import { findIsolatedRendererTests } from "./vitest.renderer.config.ts";

const HANG_LIMIT_MS = 60_000;

/**
 * The `desktop-renderer-isolated` project: renderer test files that replace
 * modules or browser globals, so each file gets its own module cache.
 */
export default defineProject({
  plugins: [react(), babel({ presets: [reactCompilerPreset()] })],
  test: {
    name: "desktop-renderer-isolated",
    environment: "jsdom",
    css: true,
    isolate: true,
    globals: true,
    testTimeout: HANG_LIMIT_MS,
    hookTimeout: HANG_LIMIT_MS,
    setupFiles: ["../../scripts/test-timer-trap.ts", "src/renderer/test-setup.ts"],
    include: findIsolatedRendererTests(),
  },
});
