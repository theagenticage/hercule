/**
 * Runtime anti-flake trap loaded by Vitest `setupFiles` (docs/testing-doctrine.md P1/P2).
 *
 * Wraps `globalThis.setTimeout`, `globalThis.setInterval`, and `Bun.sleep` so that any
 * test file not on the shrinking legacy ratchet baseline immediately throws if it attempts
 * a real-time wait (`delay > 0`).
 *
 * - When `vi.useFakeTimers()` is active, Vitest replaces `globalThis.setTimeout` / `setInterval`,
 *   so deterministic fake-timer tests pass through untouched.
 * - Production frames calling `setTimeout` (e.g., debounces, retries) pass through untouched.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const BASELINE_PATH = join(import.meta.dirname, "test-ratchet.baseline.json");

interface BaselineEntry {
  readonly setTimeout?: number;
  readonly setInterval?: number;
  readonly bunSleep?: number;
}

const loadLegacyTimerFiles = (): ReadonlySet<string> => {
  if (!existsSync(BASELINE_PATH)) return new Set();
  const raw = JSON.parse(readFileSync(BASELINE_PATH, "utf8")) as Record<string, BaselineEntry>;
  const allowed = new Set<string>();
  for (const [rel, entry] of Object.entries(raw)) {
    if ((entry.setTimeout ?? 0) > 0 || (entry.setInterval ?? 0) > 0 || (entry.bunSleep ?? 0) > 0) {
      allowed.add(rel);
    }
  }
  return allowed;
};

const legacyTimerFiles = loadLegacyTimerFiles();

/** Returns the repo-relative path of the direct caller if it is a test file (ignores library/prod timers). */
const findCallingTestFile = (): string | undefined => {
  const stack = new Error().stack;
  if (!stack) return undefined;
  for (const line of stack.split("\n").slice(1)) {
    if (line.includes("test-timer-trap.ts") || line.includes("assertNotBannedTestWait")) continue;
    // Only blame direct calls from test files; library internals (e.g. TanStack Query gcTime,
    // Testing Library waitFor) and production timers pass through untouched.
    if (line.includes("node_modules")) return undefined;
    const match = line.match(/([/\\][^\s):]+\.test\.tsx?)/);
    if (!match) return undefined;
    const abs = match[1]!;
    const rel = abs.startsWith(ROOT) ? abs.slice(ROOT.length + 1) : abs;
    return rel.replaceAll("\\", "/");
  }
  return undefined;
};

const assertNotBannedTestWait = (api: string, delay: unknown): void => {
  const ms = typeof delay === "number" ? delay : Number(delay ?? 0);
  if (!Number.isFinite(ms) || ms <= 0) return;
  const caller = findCallingTestFile();
  if (!caller || legacyTimerFiles.has(caller)) return;
  throw new Error(
    `Banned real-time wait (${api} with ${ms}ms) in ${caller}. ` +
      "Use fake timers, TestClock, Deferred, or Queue instead (docs/testing-doctrine.md P1/P2).",
  );
};

/**
 * Marks the trap as installed in this worker. Vitest runs a setup file again
 * before every test file, also when the files of a worker share one module
 * cache (`isolate: false`), and each run would wrap the wrappers the run
 * before installed, so a call would pass through one wrapper per file the
 * worker has run.
 */
const INSTALLED = Symbol.for("hercule.test-timer-trap");

if (!(INSTALLED in globalThis)) {
  Object.defineProperty(globalThis, INSTALLED, { value: true });

  const originalSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((...args: Parameters<typeof globalThis.setTimeout>) => {
    assertNotBannedTestWait("setTimeout", args[1]);
    return originalSetTimeout(...args);
  }) as typeof globalThis.setTimeout;

  const originalSetInterval = globalThis.setInterval;
  globalThis.setInterval = ((...args: Parameters<typeof globalThis.setInterval>) => {
    assertNotBannedTestWait("setInterval", args[1]);
    return originalSetInterval(...args);
  }) as typeof globalThis.setInterval;

  if (typeof globalThis.Bun !== "undefined" && typeof globalThis.Bun.sleep === "function") {
    const originalBunSleep = globalThis.Bun.sleep.bind(globalThis.Bun);
    globalThis.Bun.sleep = (ms: number | Date) => {
      assertNotBannedTestWait("Bun.sleep", ms instanceof Date ? ms.getTime() - Date.now() : ms);
      return originalBunSleep(ms);
    };
  }
}
