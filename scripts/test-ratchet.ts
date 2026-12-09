/**
 * Enforces the Test Quality Doctrine & Anti-Flake Policy (`docs/testing-doctrine.md`):
 * 1. Ratchets per-file counts of banned test patterns so no PR can add new sleeps,
 *    wall-clock timing checks, or CSS/class structure assertions.
 * 2. Refuses DDL-only migration test files whose migration contains no row rewrite
 *    and no constraint refusal.
 *
 * Run `bun run scripts/test-ratchet.ts` to verify against the baseline, or
 * `bun run scripts/test-ratchet.ts --update` to tighten the baseline after cleaning files.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const BASELINE_PATH = join(import.meta.dirname, "test-ratchet.baseline.json");

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "out", "vendor", ".claude"]);

export interface FileMetrics {
  readonly setTimeout?: number;
  readonly setInterval?: number;
  readonly bunSleep?: number;
  readonly effectSleep?: number;
  readonly wallClock?: number;
  readonly classAssert?: number;
}

type MetricKey = keyof FileMetrics;
const METRIC_KEYS: ReadonlyArray<MetricKey> = [
  "setTimeout",
  "setInterval",
  "bunSleep",
  "effectSleep",
  "wallClock",
  "classAssert",
];

/** Recursively lists all `*.test.{ts,tsx}` files under `dir`, relative to `ROOT`. */
const listTestFiles = (dir: string, out: Array<string> = []): Array<string> => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    const rel = relative(ROOT, full);
    if (rel === "apps/android" || rel === "packages/acp/vendor") continue;
    if (entry.isDirectory()) {
      listTestFiles(full, out);
    } else if (/\.test\.(ts|tsx)$/.test(entry.name)) {
      out.push(rel);
    }
  }
  return out.sort();
};

/** Counts banned anti-flake and anti-junk patterns in a single test file. */
const measureFile = (rel: string, content: string): FileMetrics => {
  const isSpeedFile = /\.speed\.test\.(ts|tsx)$/.test(rel);
  const usesTestClock = /\bTestClock\b/.test(content);

  // Match setTimeout(...) except explicit 0-delay flushes like setTimeout(r, 0).
  const setTimeoutMatches = [...content.matchAll(/\bsetTimeout\s*\([^)]*\)/g)].filter(
    (m) => !/,\s*0\s*\)$/.test(m[0]),
  ).length;
  const setIntervalMatches = (content.match(/\bsetInterval\s*\(/g) ?? []).length;
  const bunSleepMatches = (content.match(/\bBun\.sleep\s*\(/g) ?? []).length;
  const effectSleepMatches = usesTestClock
    ? 0
    : (content.match(/\bEffect\.sleep\s*\(/g) ?? []).length;
  const wallClockMatches = isSpeedFile
    ? 0
    : (content.match(/\bperformance\.now\s*\(/g) ?? []).length;
  const classAssertMatches = (
    content.match(
      /\btoHaveClass\s*\(|\bclassList\.contains\s*\(|\bquerySelector(?:All)?\(\s*["']\./g,
    ) ?? []
  ).length;

  const metrics: { [K in MetricKey]?: number } = {};
  if (setTimeoutMatches > 0) metrics.setTimeout = setTimeoutMatches;
  if (setIntervalMatches > 0) metrics.setInterval = setIntervalMatches;
  if (bunSleepMatches > 0) metrics.bunSleep = bunSleepMatches;
  if (effectSleepMatches > 0) metrics.effectSleep = effectSleepMatches;
  if (wallClockMatches > 0) metrics.wallClock = wallClockMatches;
  if (classAssertMatches > 0) metrics.classAssert = classAssertMatches;
  return metrics;
};

/** Checks that every migration test file corresponds to a row-rewriting or constraint-refusing migration. */
const checkMigrationTests = (files: ReadonlyArray<string>): Array<string> => {
  const errors: Array<string> = [];
  const migPrefix = "apps/controller/src/db/migrations/";
  for (const rel of files) {
    if (!rel.startsWith(migPrefix)) continue;
    const migPath = join(ROOT, rel.replace(/\.test\.ts$/, ".ts"));
    if (!existsSync(migPath)) continue;
    const migSource = readFileSync(migPath, "utf8");
    const testSource = readFileSync(join(ROOT, rel), "utf8");
    const hasRowRewrite =
      /\b(UPDATE|INSERT\s+INTO|DELETE\s+FROM|DROP\s+TABLE|DROP\s+COLUMN)\b/i.test(migSource);
    const hasConstraintRefusal =
      /\b(CHECK|UNIQUE|FOREIGN\s+KEY|REFERENCES|PRIMARY\s+KEY)\b/i.test(migSource) &&
      /\b(refus|reject|fail|Failure|flip|Exit|throw|toThrow|error|constraint|cascade|duplicate)/i.test(
        testSource,
      );
    const hasQueryPlan = /\bEXPLAIN\s+QUERY\s+PLAN\b/i.test(testSource);
    if (!hasRowRewrite && !hasConstraintRefusal && !hasQueryPlan) {
      errors.push(
        `DDL-only migration test forbidden (docs/testing-doctrine.md §3): ${rel} has no row rewrite or constraint refusal.`,
      );
    }
  }
  return errors;
};

const run = (): void => {
  const update = process.argv.includes("--update");
  const files = listTestFiles(ROOT);
  const current: Record<string, FileMetrics> = {};

  for (const rel of files) {
    const content = readFileSync(join(ROOT, rel), "utf8");
    const metrics = measureFile(rel, content);
    if (Object.keys(metrics).length > 0) current[rel] = metrics;
  }

  const migrationErrors = checkMigrationTests(files);

  if (update) {
    writeFileSync(BASELINE_PATH, `${JSON.stringify(current, null, 2)}\n`);
    console.log(
      `test-ratchet: wrote baseline for ${Object.keys(current).length} files (${files.length} test files scanned).`,
    );
    if (migrationErrors.length > 0) {
      for (const err of migrationErrors) console.error(err);
      process.exit(1);
    }
    return;
  }

  if (!existsSync(BASELINE_PATH)) {
    console.error(`test-ratchet: missing ${BASELINE_PATH}. Run with --update to create it.`);
    process.exit(1);
  }

  const baseline = JSON.parse(readFileSync(BASELINE_PATH, "utf8")) as Record<string, FileMetrics>;
  const failures: Array<string> = [...migrationErrors];

  for (const [rel, metrics] of Object.entries(current)) {
    const allowed = baseline[rel] ?? {};
    for (const key of METRIC_KEYS) {
      const now = metrics[key] ?? 0;
      const max = allowed[key] ?? 0;
      if (now > max) {
        failures.push(
          `${rel}: ${key} increased from ${max} to ${now} (docs/testing-doctrine.md). Remove the real-time wait / class assertion instead of bumping the baseline.`,
        );
      }
    }
  }

  if (failures.length > 0) {
    console.error(`test-ratchet: ${failures.length} violation(s):`);
    for (const f of failures) console.error(`  - ${f}`);
    process.exit(1);
  }

  console.log(`test-ratchet: clean (${files.length} test files checked against baseline).`);
};

run();
