#!/usr/bin/env bun
/**
 * Measures how fast the runner reads a checkout's changes (spec 03 section
 * 6.10), so a change to that code can be shown to help or hurt.
 *
 * It builds one realistic checkout out of real git repositories (nothing
 * fakes git, as in `read.integration.test.ts`): 300 TypeScript files on
 * `main` with an `origin` remote, then a feature branch with 60 changed
 * files and about 5,000 changed lines. Part of the change is committed on the
 * branch and part is left uncommitted in the working tree. One of the files
 * is very large (about 3,000 changed lines) but under `MAX_PATCH_BYTES`, so
 * its patch is drawn.
 *
 * It then times these reads under the default scope, each after warmup runs
 * and over several repetitions:
 *
 * - `readChanges` once;
 * - `readFileDiff` for one typical file;
 * - `readFileDiff` for every changed file, one after the other;
 * - `readFileDiff` for every changed file, 4 at a time, as the client does;
 * - `readFileDiffs` for every changed file, in batches of
 *   `MAX_FILE_DIFFS_PER_READ`, one batch after the other, and 4 batches at
 *   a time, as the client does;
 * - `readFileDiffs` for the first screen's paths, and for one full batch;
 * - `readChangeTotals` once.
 *
 * Before it times anything, it checks that every batch answers the same
 * File Diffs as reading each file alone, and stops when one differs.
 *
 * It also counts the git processes each read starts, by counting the calls
 * to `Bun.spawn` that start `git`. That needs no change to the runner, which
 * starts every git process of a read through `Bun.spawn`.
 *
 * Usage: `bun scripts/bench-changes-read.ts [--out <file>]`. The table goes
 * to the standard output. The JSON goes to `--out` when it is given, and
 * nowhere otherwise. Everything the run creates is in the system's temporary
 * directory and is deleted afterwards.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import * as Effect from "effect/Effect";
import { MAX_FILE_DIFFS_PER_READ } from "../packages/protocol/src/workspaces";
import { MAX_PATCH_BYTES } from "../apps/runner/src/workspaces/changes/limits";
import {
  readChangeTotals,
  readChanges,
  readFileDiff,
  readFileDiffs,
} from "../apps/runner/src/workspaces/changes/read";
import type { RegisteredCheckout } from "../apps/runner/src/workspaces/registry";
import {
  cleanTemporaries,
  cloneUserCheckout,
  createTemporaryDir,
  makeRemote,
  registerTestCheckout,
  runGitOrThrow,
  type Remote,
} from "../apps/runner/src/workspaces/testing";

const git = runGitOrThrow;

/**
 * What `readChanges` returns, and one of its files. The types come from the
 * function because the repository root does not depend on `@hercule/protocol`.
 */
type WorkspaceChanges = Effect.Success<ReturnType<typeof readChanges>>;
type ChangedFile = WorkspaceChanges["files"][number];

/** How many TypeScript files the base branch holds. */
const BASE_FILE_COUNT = 300;

/** How many lines a regular base file has. */
const LINES_PER_FILE = 60;

/** How many lines the very large file has; the change replaces all of them, so it changes twice as many. */
const LARGE_FILE_LINES = 1500;

/** Where the very large file lives. */
const LARGE_FILE_PATH = "src/generated/large-table.ts";

/** How many files the change touches, the very large one included. */
const CHANGED_FILE_COUNT = 60;

/** How many files the change adds; the rest are modified, plus one removed and one renamed. */
const ADDED_FILE_COUNT = 4;

/** How many untimed runs come before the timed ones. */
const WARMUP_RUNS = 2;

/** How many timed runs a read of one frame's size gets. */
const SINGLE_READ_RUNS = 9;

/** How many timed runs a read of all the changed files gets. */
const ALL_FILES_RUNS = 5;

/** How many file diffs the client reads at once. */
const CLIENT_CONCURRENCY = 4;

/** How many paths the first screen of the Changes view asks for. */
const FIRST_SCREEN_PATHS = 6;

/** Returns one plausible line of TypeScript. `variant` makes the same line differ between a file's versions. */
const buildLine = (file: number, line: number, variant: number): string => {
  // Derived from the position, never random: a file read twice must come out the same.
  const pick = (file * 7 + line * 3) % 4;
  const name = `value${String(file)}x${String(line)}v${String(variant)}`;
  switch (pick) {
    case 0:
      return `export const ${name} = (input: number): number => input * ${String(line + variant + 2)} + ${String(file)};`;
    case 1:
      return `const ${name}: ReadonlyArray<string> = ["alpha", "beta", "gamma", "${String(variant)}-${String(line)}"];`;
    case 2:
      return `// ${name}: explains why the next step runs before the one that follows it.`;
    default:
      return `if (${name.length} > ${String(line + variant)}) throw new Error("module ${String(file)} line ${String(line)} is out of range");`;
  }
};

/** Returns the text of a file with `lineCount` lines, in the given variant. */
const buildFileText = (file: number, lineCount: number, variant: number): string =>
  Array.from({ length: lineCount }, (_, line) => buildLine(file, line, variant)).join("\n") + "\n";

/** Returns the path of base file `index`, spread over folders the way a repository is. */
const buildBasePath = (index: number): string =>
  `src/area-${String(index % 12)}/module-${String(index).padStart(3, "0")}.ts`;

/**
 * Returns `text` with `count` lines starting at line `start` replaced, so the
 * file changes by `count` additions and `count` deletions.
 */
const replaceLines = (text: string, start: number, count: number, file: number): string => {
  const lines = text.split("\n");
  for (let line = start; line < start + count; line += 1) lines[line] = buildLine(file, line, 99);
  return lines.join("\n");
};

/** What the benchmark's checkout holds, in numbers. */
interface FixtureShape {
  readonly baseFiles: number;
  readonly changedFiles: number;
  readonly changedLines: number;
  readonly largestFileChangedLines: number;
  readonly scope: string;
  readonly commitsOnBranch: number;
}

/** A checkout ready to be read, and what is in it. */
interface Fixture {
  readonly checkout: RegisteredCheckout;
  readonly storageDir: string;
  readonly shape: FixtureShape;
  readonly changes: WorkspaceChanges;
}

/** Writes the base branch to the remote, so the checkout cloned from it has an `origin/main` to compare with. */
const pushBaseFiles = (remote: Remote): void => {
  for (let index = 0; index < BASE_FILE_COUNT; index += 1)
    writeFixtureFile(remote.work, buildBasePath(index), buildFileText(index, LINES_PER_FILE, 0));
  writeFixtureFile(remote.work, LARGE_FILE_PATH, buildFileText(0, LARGE_FILE_LINES, 0));
  git(remote.work, "add", ".");
  git(remote.work, "commit", "-m", "the base files");
  git(remote.work, "push", remote.path, "main");
};

const writeFixtureFile = (root: string, path: string, content: string): void => {
  const full = join(root, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
};

/**
 * Builds the checkout: a clone on a feature branch, with the change in two
 * commits and the rest in the working tree. The change is:
 *
 * - the very large file, rewritten (committed);
 * - one file removed and one renamed with a small edit (committed);
 * - modified files, the even-numbered ones committed and the others not;
 * - added files, not committed and not staged.
 */
const buildFixture = async (): Promise<Fixture> => {
  const remote = makeRemote();
  pushBaseFiles(remote);
  const path = cloneUserCheckout(remote);
  git(path, "checkout", "-b", "feature/changes");

  const modifiedCount = CHANGED_FILE_COUNT - 1 - ADDED_FILE_COUNT - 2;
  const removedIndex = 1;
  const renamedIndex = 2;
  const modifiedIndexes = Array.from({ length: modifiedCount }, (_, step) => 10 + step);
  const readBase = (index: number): string => buildFileText(index, LINES_PER_FILE, 0);

  writeFixtureFile(path, LARGE_FILE_PATH, buildFileText(0, LARGE_FILE_LINES, 1));
  git(path, "rm", "-q", buildBasePath(removedIndex));
  const renamedTo = `src/area-renamed/module-${String(renamedIndex).padStart(3, "0")}.ts`;
  git(path, "rm", "-q", buildBasePath(renamedIndex));
  writeFixtureFile(path, renamedTo, replaceLines(readBase(renamedIndex), 5, 3, renamedIndex));
  const isCommitted = (step: number): boolean => step % 2 === 0;
  const editModified = (step: number): void => {
    const index = modifiedIndexes[step]!;
    // 6 to 29 replaced lines per file: about 2,000 changed lines for all of them.
    const count = 6 + ((step * 7) % 24);
    const start = 4 + ((step * 5) % (LINES_PER_FILE - count - 8));
    writeFixtureFile(
      path,
      buildBasePath(index),
      replaceLines(readBase(index), start, count, index),
    );
  };
  modifiedIndexes.forEach((_, step) => {
    if (isCommitted(step)) editModified(step);
  });
  git(path, "add", ".");
  git(path, "commit", "-m", "rewrite the table, remove a file, move another");

  // A second commit, so the branch has more than one.
  git(path, "commit", "--allow-empty", "-m", "an empty step, as a rebase leaves behind");

  modifiedIndexes.forEach((_, step) => {
    if (!isCommitted(step)) editModified(step);
  });
  for (let added = 0; added < ADDED_FILE_COUNT; added += 1)
    writeFixtureFile(
      path,
      `src/added/new-module-${String(added)}.ts`,
      buildFileText(1000 + added, 40 + added * 10, 0),
    );

  const checkout = registerTestCheckout(path);
  const storageDir = createTemporaryDir("bench-storage-");
  const changes = await Effect.runPromise(readChanges(storageDir, checkout, null));
  const largest = changes.files.find((file) => file.path === LARGE_FILE_PATH);
  if (changes.scope.kind !== "branch")
    throw new Error(`The default scope should be branch, and is ${changes.scope.kind}.`);
  if (changes.files.length !== CHANGED_FILE_COUNT || changes.truncated)
    throw new Error(
      `The checkout should have ${String(CHANGED_FILE_COUNT)} changed files and is ${String(changes.files.length)}${changes.truncated ? " (truncated)" : ""}.`,
    );
  if (largest === undefined) throw new Error("The very large file is not among the changes.");
  const largeDiff = await Effect.runPromise(
    readFileDiff(storageDir, checkout, null, LARGE_FILE_PATH),
  );
  if (largeDiff.patch === null || Buffer.byteLength(largeDiff.patch) >= MAX_PATCH_BYTES)
    throw new Error("The very large file's patch should be drawn and under MAX_PATCH_BYTES.");

  return {
    checkout,
    storageDir,
    changes,
    shape: {
      baseFiles: BASE_FILE_COUNT + 1,
      changedFiles: changes.files.length,
      changedLines: changes.additions + changes.deletions,
      largestFileChangedLines: largest.additions + largest.deletions,
      scope: changes.scope.kind,
      commitsOnBranch: changes.commits.length,
    },
  };
};

/** The git processes started through `Bun.spawn` since the last reset, by git's subcommand. */
const gitProcesses = new Map<string, number>();

/** Returns the subcommand in git's arguments, skipping the options before it and the values of `-c` and `-C`. */
const readGitSubcommand = (args: ReadonlyArray<string>): string => {
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === "-c" || argument === "-C") index += 1;
    else if (!argument.startsWith("-")) return argument;
  }
  return "git";
};

/** Counts every `git` process `Bun.spawn` starts from now on. */
const startCountingGitProcesses = (): void => {
  const original = Bun.spawn;
  const counting = (...parameters: Array<unknown>): unknown => {
    const command = (Array.isArray(parameters[0]) ? parameters[0] : undefined) as
      | Array<string>
      | undefined;
    if (command?.[0] === "git") {
      const subcommand = readGitSubcommand(command.slice(1));
      gitProcesses.set(subcommand, (gitProcesses.get(subcommand) ?? 0) + 1);
    }
    return (original as (...rest: Array<unknown>) => unknown)(...parameters);
  };
  Object.assign(Bun, { spawn: counting });
};

/** Returns the total of a count by subcommand. */
const sumCounts = (counts: ReadonlyMap<string, number>): number =>
  [...counts.values()].reduce((sum, count) => sum + count, 0);

/** Returns the value `fraction` of the way up the sorted `samples`, by nearest rank. */
const readPercentile = (samples: ReadonlyArray<number>, fraction: number): number => {
  const sorted = [...samples].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.ceil(fraction * sorted.length) - 1)]!;
};

/** What one measured read came to. */
interface Measurement {
  readonly name: string;
  readonly runs: number;
  readonly medianMs: number;
  readonly p90Ms: number;
  readonly samplesMs: ReadonlyArray<number>;
  /** The git processes one run started, in total and by git subcommand. */
  readonly gitProcesses: number;
  readonly gitProcessesBySubcommand: Readonly<Record<string, number>>;
}

/**
 * Runs `read` `WARMUP_RUNS` times untimed, then `runs` times timed, and
 * returns the wall time of each timed run with the git processes of the last
 * one. Every run does the same work, so the last count stands for all.
 */
const measure = async (
  name: string,
  runs: number,
  read: () => Promise<unknown>,
): Promise<Measurement> => {
  for (let warmup = 0; warmup < WARMUP_RUNS; warmup += 1) await read();
  const samplesMs: Array<number> = [];
  let counts = new Map<string, number>();
  for (let run = 0; run < runs; run += 1) {
    gitProcesses.clear();
    const started = performance.now();
    await read();
    samplesMs.push(performance.now() - started);
    counts = new Map(gitProcesses);
  }
  return {
    name,
    runs,
    medianMs: readPercentile(samplesMs, 0.5),
    p90Ms: readPercentile(samplesMs, 0.9),
    samplesMs,
    gitProcesses: sumCounts(counts),
    gitProcessesBySubcommand: Object.fromEntries(counts),
  };
};

/** Picks a typical file: a modified one with the median number of changed lines. */
const pickTypicalFile = (files: ReadonlyArray<ChangedFile>): ChangedFile => {
  const modified = files
    .filter((file) => file.change === "modified" && file.path !== LARGE_FILE_PATH)
    .sort((left, right) => left.additions + left.deletions - (right.additions + right.deletions));
  return modified[Math.floor(modified.length / 2)]!;
};

/**
 * Checks that reading every changed file in batches of
 * `MAX_FILE_DIFFS_PER_READ` answers each batch whole, and with the same File
 * Diffs as reading each file alone. Throws, naming the first file that
 * differs, when it does not: a faster read that answers differently is no
 * gain.
 */
const checkBatchesMatchSingleReads = async (fixture: Fixture): Promise<void> => {
  const { checkout, storageDir, changes } = fixture;
  const paths = changes.files.map((file) => file.path);
  for (let next = 0; next < paths.length; next += MAX_FILE_DIFFS_PER_READ) {
    const batch = paths.slice(next, next + MAX_FILE_DIFFS_PER_READ);
    const results = await Effect.runPromise(readFileDiffs(storageDir, checkout, null, batch));
    if (results.length !== batch.length)
      throw new Error(
        `A batch answered ${String(results.length)} of ${String(batch.length)} files.`,
      );
    for (const [index, path] of batch.entries()) {
      const single = await Effect.runPromise(readFileDiff(storageDir, checkout, null, path));
      if (!Bun.deepEquals(results[index], { _tag: "read", file: single }, true))
        throw new Error(`The batch read of ${path} differs from its single read.`);
    }
  }
};

/** Measures every read and returns the results in the order they print. */
const measureReads = async (fixture: Fixture): Promise<ReadonlyArray<Measurement>> => {
  const { checkout, storageDir, changes } = fixture;
  const typical = pickTypicalFile(changes.files);
  const readDiff = (path: string): Promise<unknown> =>
    Effect.runPromise(readFileDiff(storageDir, checkout, null, path));
  const paths = changes.files.map((file) => file.path);
  const readDiffs = (batch: ReadonlyArray<string>) =>
    Effect.runPromise(readFileDiffs(storageDir, checkout, null, batch));
  const batches = Array.from(
    { length: Math.ceil(paths.length / MAX_FILE_DIFFS_PER_READ) },
    (_, index) =>
      paths.slice(index * MAX_FILE_DIFFS_PER_READ, (index + 1) * MAX_FILE_DIFFS_PER_READ),
  );
  return [
    await measure("readChanges", SINGLE_READ_RUNS, () =>
      Effect.runPromise(readChanges(storageDir, checkout, null)),
    ),
    await measure(`readFileDiff (one typical file, ${typical.path})`, SINGLE_READ_RUNS, () =>
      readDiff(typical.path),
    ),
    await measure(`readFileDiff x${String(paths.length)}, sequential`, ALL_FILES_RUNS, async () => {
      for (const path of paths) await readDiff(path);
    }),
    await measure(
      `readFileDiff x${String(paths.length)}, ${String(CLIENT_CONCURRENCY)} at a time`,
      ALL_FILES_RUNS,
      () =>
        Effect.runPromise(
          Effect.forEach(paths, (path) => Effect.promise(() => readDiff(path)), {
            concurrency: CLIENT_CONCURRENCY,
          }),
        ),
    ),
    await measure(
      `readFileDiffs, all ${String(paths.length)} in batches of ${String(MAX_FILE_DIFFS_PER_READ)}`,
      ALL_FILES_RUNS,
      async () => {
        // A batch answers a prefix that fits a frame; the next one starts after it.
        for (let next = 0; next < paths.length;) {
          const answered = await readDiffs(paths.slice(next, next + MAX_FILE_DIFFS_PER_READ));
          next += answered.length;
        }
      },
    ),
    await measure(
      `readFileDiffs, all ${String(paths.length)} in batches of ${String(MAX_FILE_DIFFS_PER_READ)}, ${String(CLIENT_CONCURRENCY)} at a time`,
      ALL_FILES_RUNS,
      () =>
        Effect.runPromise(
          // Every batch of this checkout fits in one answer, which `checkBatchesMatchSingleReads` makes sure of.
          Effect.forEach(batches, (batch) => Effect.promise(() => readDiffs(batch)), {
            concurrency: CLIENT_CONCURRENCY,
          }),
        ),
    ),
    await measure(
      `readFileDiffs, ${String(FIRST_SCREEN_PATHS)} paths (first screen)`,
      SINGLE_READ_RUNS,
      () => readDiffs(paths.slice(0, FIRST_SCREEN_PATHS)),
    ),
    await measure(`readFileDiffs, ${String(MAX_FILE_DIFFS_PER_READ)} paths`, SINGLE_READ_RUNS, () =>
      readDiffs(paths.slice(0, MAX_FILE_DIFFS_PER_READ)),
    ),
    await measure("readChangeTotals", SINGLE_READ_RUNS, () =>
      Effect.runPromise(readChangeTotals(storageDir, checkout)),
    ),
  ];
};

/** Formats milliseconds with one decimal. */
const formatMs = (value: number): string => value.toFixed(1);

/** Prints the measurements as a table. */
const printTable = (shape: FixtureShape, measurements: ReadonlyArray<Measurement>): void => {
  const rows = measurements.map((measurement) => [
    measurement.name,
    String(measurement.runs),
    formatMs(measurement.medianMs),
    formatMs(measurement.p90Ms),
    String(measurement.gitProcesses),
  ]);
  const header = ["read", "runs", "median ms", "p90 ms", "git processes"];
  const widths = header.map((title, column) =>
    Math.max(title.length, ...rows.map((row) => row[column]!.length)),
  );
  const line = (cells: ReadonlyArray<string>): string =>
    cells
      .map((cell, column) =>
        column === 0 ? cell.padEnd(widths[0]!) : cell.padStart(widths[column]!),
      )
      .join("  ");
  console.log(
    `checkout: ${String(shape.changedFiles)} changed files, ${String(shape.changedLines)} changed lines (largest file ${String(shape.largestFileChangedLines)}), scope ${shape.scope}, ${String(shape.commitsOnBranch)} commits`,
  );
  console.log(line(header));
  for (const row of rows) console.log(line(row));
};

const main = async (): Promise<void> => {
  const { values } = parseArgs({ options: { out: { type: "string" } } });
  const out = values.out;
  startCountingGitProcesses();
  try {
    const fixture = await buildFixture();
    await checkBatchesMatchSingleReads(fixture);
    const measurements = await measureReads(fixture);
    printTable(fixture.shape, measurements);
    if (out !== undefined) {
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(
        out,
        `${JSON.stringify(
          {
            measuredAt: new Date().toISOString(),
            git: Bun.spawnSync(["git", "--version"]).stdout.toString().trim(),
            bun: Bun.version,
            cpus: cpus().length,
            fixture: fixture.shape,
            measurements,
          },
          null,
          2,
        )}\n`,
      );
      console.log(`wrote ${out}`);
    }
  } finally {
    await cleanTemporaries();
  }
};

await main();
