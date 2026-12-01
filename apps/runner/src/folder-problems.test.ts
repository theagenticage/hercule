/**
 * Tests the tracker of the folders the runner could not remove, through what
 * it reports to a connection and what it logs. These tests check that:
 *
 * - a failure with `EACCES` is diagnosed by finding a folder owned by another
 *   user, from the error's path or, as on Bun, by searching the tree: it gives
 *   the reason and marks the problem fixable, and every other failure gives the
 *   error's message and is not fixable;
 * - the reason and the logged path hold no control or direction character, and
 *   the reason fits the protocol;
 * - a problem clears when a removal of its path or of a folder above it
 *   succeeds, when the runner takes the path into use again, and when the path
 *   is seen to be gone a minute later, and not before;
 * - the oldest 20 problems are reported after hello and after each change,
 *   changes that arrive together are reported once, and a problem the protocol
 *   would refuse is left out and logged once;
 * - the start folders are removed child by child, never through a link, and
 *   never in a way that holds a folder the runner uses.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duration, Effect, Fiber, Logger, Schema, type Scope } from "effect";
import { TestClock } from "effect/testing";
import { FolderProblem } from "@hercule/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  makeFolderProblems,
  removeFolder,
  removeFolderChildren,
  type FolderProblems,
} from "./folder-problems";
import { readReportedProblems } from "./folder-problems.testing";

const isRoot = process.getuid?.() === 0;
const OWN_UID = process.getuid?.() ?? 1000;

const roots: Array<string> = [];
const locked: Array<string> = [];

afterEach(() => {
  for (const folder of locked.splice(0)) if (existsSync(folder)) chmodSync(folder, 0o700);
  for (const folder of roots.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const createRoot = (): string => {
  const folder = mkdtempSync(join(tmpdir(), "hercule-folder-problems-"));
  roots.push(folder);
  return folder;
};

/** Makes `<parent>/<name>/locked/file`, where `locked` has no write permission: the user cannot remove `file`. */
const createStuckFolder = (parent: string, name: string): string => {
  const folder = join(parent, name);
  const lockedFolder = join(folder, "locked");
  mkdirSync(lockedFolder, { recursive: true });
  writeFileSync(join(lockedFolder, "file"), "");
  chmodSync(lockedFolder, 0o500);
  locked.push(lockedFolder);
  return folder;
};

/**
 * Runs `body` with a tracker that lives until the body ends, on a clock the
 * test moves. `logs` receives each warning the tracker writes.
 */
const withTracker = <A>(
  body: (problems: FolderProblems) => Effect.Effect<A, never, Scope.Scope>,
  options: { readonly runnerUid?: number; readonly logs?: Array<string> } = {},
): Promise<A> => {
  const logger = Logger.make<unknown, void>((entry) => {
    options.logs?.push(String(entry.message));
  });
  return Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(
        makeFolderProblems(options.runnerUid === undefined ? {} : { runnerUid: options.runnerUid }),
        body,
      ),
    ).pipe(Effect.provide(TestClock.layer()), Effect.provide(Logger.layer([logger]))),
  );
};

/** Removes `path` with the tracker and returns the error that stopped it, or undefined. */
const tryRemove = (problems: FolderProblems, path: string): unknown => {
  try {
    removeFolder(problems, path);
    return undefined;
  } catch (error) {
    return error;
  }
};

/** The name of a session's folder, which is the kind of leftover a command is offered for. */
const SESSION_FOLDER = "0199e0e7-2222-7000-8000-000000000000";

const failure = (path: string): unknown => Object.assign(new Error("busy"), { path });

describe.skipIf(isRoot)("the diagnosis of a folder that cannot be removed", () => {
  it("finds the folder by searching when the error names only the folder that was removed, as Bun's does", async () => {
    const root = createRoot();
    // A single quote in a parent, which the command has to quote.
    const stuck = createStuckFolder(join(root, "it's here"), SESSION_FOLDER);
    const logs: Array<string> = [];

    // A real failing removal: on Bun the error's path is the folder itself.
    const [problem] = await withTracker(
      (problems) =>
        Effect.gen(function* () {
          expect(tryRemove(problems, stuck)).toBeInstanceOf(Error);
          return yield* readReportedProblems(problems);
        }),
      // The folders are the test user's own. Another uid makes them look foreign.
      { runnerUid: OWN_UID + 1, logs },
    );

    expect(problem).toMatchObject({ path: stuck, fixable: true });
    expect(problem?.reason).toMatch(/^It holds folders owned by .+, such as locked\.$/);
    expect(logs).toEqual([
      `could not remove the folder ${stuck}. ${problem?.reason} To remove it, run: sudo rm -rf -- '${root}/it'\\''s here/${SESSION_FOLDER}'`,
    ]);
  });

  it("checks the parent of the entry that Node names in the error", async () => {
    const root = createRoot();
    const stuck = createStuckFolder(root, SESSION_FOLDER);
    const error = Object.assign(new Error("EACCES: permission denied, unlink"), {
      code: "EACCES",
      path: join(stuck, "locked", "file"),
    });

    const [problem] = await withTracker(
      (problems) =>
        Effect.gen(function* () {
          problems.couldNotRemove(stuck, error);
          return yield* readReportedProblems(problems);
        }),
      { runnerUid: OWN_UID + 1 },
    );

    expect(problem).toMatchObject({ path: stuck, fixable: true });
    expect(problem?.reason).toMatch(/such as locked\.$/);
  });

  it("gives the error's message, not fixable, when every folder is the runner's own", async () => {
    const root = createRoot();
    const stuck = createStuckFolder(root, "own");

    const [problem] = await withTracker((problems) =>
      Effect.gen(function* () {
        tryRemove(problems, stuck);
        return yield* readReportedProblems(problems);
      }),
    );

    expect(problem?.reason).toContain("EACCES");
    expect(problem?.fixable).toBe(false);
  });

  it.each([
    { name: "EPERM", code: "EPERM" },
    { name: "an error that is not about permission", code: "EBUSY" },
  ])("is not fixable for $name, even when another user owns a folder inside", async (scenario) => {
    const root = createRoot();
    const target = join(root, "target");
    mkdirSync(join(target, "inner"), { recursive: true });
    const error = Object.assign(new Error("not allowed"), {
      code: scenario.code,
      path: join(target, "inner", "file"),
    });

    const [problem] = await withTracker(
      (problems) =>
        Effect.gen(function* () {
          problems.couldNotRemove(target, error);
          return yield* readReportedProblems(problems);
        }),
      { runnerUid: OWN_UID + 1 },
    );

    expect(problem).toMatchObject({ path: target, reason: "not allowed", fixable: false });
  });

  it("replaces control and direction characters in the reason with U+FFFD", async () => {
    const root = createRoot();
    const stuck = join(root, "target");
    // A folder named by an agent: a newline and a right-to-left override.
    const sneaky = "line\nbreak‮evil";
    mkdirSync(join(stuck, sneaky, "locked"), { recursive: true });
    writeFileSync(join(stuck, sneaky, "locked", "file"), "");
    chmodSync(join(stuck, sneaky, "locked"), 0o500);
    locked.push(join(stuck, sneaky, "locked"));

    const [problem] = await withTracker(
      (problems) =>
        Effect.gen(function* () {
          tryRemove(problems, stuck);
          return yield* readReportedProblems(problems);
        }),
      { runnerUid: OWN_UID + 1 },
    );

    expect(problem?.reason).toMatch(/such as line�break�evil\.$/);
  });

  it("writes a path with control characters to the log with U+FFFD, and does not make it fixable", async () => {
    const root = createRoot();
    const stuck = createStuckFolder(root, "line\nbreak");
    const logs: Array<string> = [];

    const [problem] = await withTracker(
      (problems) =>
        Effect.gen(function* () {
          tryRemove(problems, stuck);
          return yield* readReportedProblems(problems);
        }),
      { runnerUid: OWN_UID + 1, logs },
    );

    expect(problem).toMatchObject({ path: stuck, fixable: false });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("line�break");
    expect(logs[0]).not.toContain("\n");
    expect(logs[0]).toContain("Remove it by hand.");
  });
});

describe("the reason", () => {
  it("is cut to the protocol's bound, and the problem still fits the protocol", async () => {
    const [problem] = await withTracker((problems) =>
      Effect.gen(function* () {
        problems.couldNotRemove("/data/one", new Error("x".repeat(5000)));
        return yield* readReportedProblems(problems);
      }),
    );

    expect(problem?.reason).toHaveLength(4096);
    expect(Schema.is(FolderProblem)(problem)).toBe(true);
  });
});

describe("clearing a problem", () => {
  const reportedPaths = (problems: FolderProblems) =>
    Effect.map(readReportedProblems(problems), (report) => report.map((problem) => problem.path));

  it("clears the paths at and under a removed path, by component, and keeps its siblings", async () => {
    const remaining = await withTracker((problems) =>
      Effect.gen(function* () {
        for (const path of ["/data/a/b", "/data/a/b/c", "/data/a/bc", "/data/a"]) {
          problems.couldNotRemove(path, failure(path));
        }
        problems.removed("/data/a/b");
        return yield* reportedPaths(problems);
      }),
    );

    // `/data/a/bc` starts with the text `/data/a/b` and must stay.
    expect(remaining).toEqual(["/data/a/bc", "/data/a"]);
  });

  it("clears the paths at and under a folder the runner takes into use again", async () => {
    const remaining = await withTracker((problems) =>
      Effect.gen(function* () {
        for (const path of ["/data/a/b", "/data/a/b/c", "/data/a/bc"]) {
          problems.couldNotRemove(path, failure(path));
        }
        problems.reused("/data/a/b");
        return yield* reportedPaths(problems);
      }),
    );

    expect(remaining).toEqual(["/data/a/bc"]);
  });

  it("holds and clears a path by its normalized form", async () => {
    const held = await withTracker((problems) =>
      Effect.gen(function* () {
        problems.couldNotRemove("/data/./a/../b", failure("/data/b"));
        const before = yield* reportedPaths(problems);
        problems.removed("/data/b");
        return { before, after: yield* reportedPaths(problems) };
      }),
    );

    expect(held).toEqual({ before: ["/data/b"], after: [] });
  });

  it("keeps the first `since` and the place of a path that fails again", async () => {
    const [first, second] = await withTracker((problems) =>
      Effect.gen(function* () {
        problems.couldNotRemove("/data/one", failure("/data/one"));
        const before = yield* readReportedProblems(problems);
        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 5)));
        problems.couldNotRemove("/data/two", failure("/data/two"));
        problems.couldNotRemove("/data/one", new Error("changed"));
        const after = yield* readReportedProblems(problems);
        expect(after[0]?.since).toBe(before[0]?.since);
        return after;
      }),
    );

    expect(first).toMatchObject({ path: "/data/one", reason: "changed" });
    expect(second?.path).toBe("/data/two");
  });

  it("clears a held path after a minute once it is gone, and not before", async () => {
    const root = createRoot();
    const folder = join(root, "stuck");
    mkdirSync(folder);

    const counts = await withTracker((problems) =>
      Effect.gen(function* () {
        problems.couldNotRemove(folder, failure(folder));
        yield* TestClock.adjust(Duration.seconds(60));
        const whileThere = (yield* readReportedProblems(problems)).length;
        rmSync(folder, { recursive: true });
        yield* TestClock.adjust(Duration.seconds(59));
        const justBefore = (yield* readReportedProblems(problems)).length;
        yield* TestClock.adjust(Duration.seconds(1));
        return { whileThere, justBefore, after: (yield* readReportedProblems(problems)).length };
      }),
    );

    expect(counts).toEqual({ whileThere: 1, justBefore: 1, after: 0 });
  });

  it.skipIf(isRoot)("does not take a path for gone when it cannot be looked at", async () => {
    const root = createRoot();
    const hidden = join(root, "closed");
    const folder = join(hidden, "stuck");
    mkdirSync(folder, { recursive: true });
    chmodSync(hidden, 0o000);
    locked.push(hidden);

    const held = await withTracker((problems) =>
      Effect.gen(function* () {
        problems.couldNotRemove(folder, failure(folder));
        yield* TestClock.adjust(Duration.seconds(60));
        return (yield* readReportedProblems(problems)).length;
      }),
    );

    expect(held).toBe(1);
  });

  it("holds at most 1,000 problems and keeps the oldest, without diagnosing the one it drops", async () => {
    const logs: Array<string> = [];

    const reported = await withTracker(
      (problems) =>
        Effect.gen(function* () {
          for (let index = 0; index < 1001; index++) {
            problems.couldNotRemove(`/data/${index}`, failure(`/data/${index}`));
          }
          // 981 removed leaves 19 of the first 1,000, and `/data/1000` if it was held.
          for (let index = 0; index <= 980; index++) problems.removed(`/data/${index}`);
          return yield* reportedPaths(problems);
        }),
      { logs },
    );

    expect(reported).toEqual(Array.from({ length: 19 }, (_, index) => `/data/${index + 981}`));
    expect(logs.at(-1)).toContain("already holds 1,000");
  });
});

describe("reporting the problems", () => {
  /** Starts `reportTo` in the background and returns what it has sent so far. */
  const startReporting = (problems: FolderProblems) =>
    Effect.gen(function* () {
      const sent: Array<ReadonlyArray<string>> = [];
      const fiber = yield* Effect.forkScoped(
        problems.reportTo((list) => Effect.sync(() => void sent.push(list.map((p) => p.path)))),
      );
      yield* Effect.yieldNow;
      return { sent, fiber };
    });

  it("sends the empty list at once, then the list again after each change", async () => {
    const sent = await withTracker((problems) =>
      Effect.gen(function* () {
        const reporting = yield* startReporting(problems);
        problems.couldNotRemove("/data/one", new Error("busy"));
        yield* Effect.yieldNow;
        problems.removed("/data/one");
        yield* Effect.yieldNow;
        yield* Fiber.interrupt(reporting.fiber);
        return reporting.sent;
      }),
    );

    expect(sent).toEqual([[], ["/data/one"], []]);
  });

  it("sends changes that arrive together once, and only the oldest 20 problems", async () => {
    const sent = await withTracker((problems) =>
      Effect.gen(function* () {
        const reporting = yield* startReporting(problems);
        for (let index = 0; index < 25; index++) {
          problems.couldNotRemove(`/data/${index}`, new Error("busy"));
        }
        yield* Effect.yieldNow;
        yield* Fiber.interrupt(reporting.fiber);
        return reporting.sent;
      }),
    );

    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(Array.from({ length: 20 }, (_, index) => `/data/${index}`));
  });

  it("stops watching for changes when the report ends", async () => {
    const sent = await withTracker((problems) =>
      Effect.gen(function* () {
        const reporting = yield* startReporting(problems);
        yield* Fiber.interrupt(reporting.fiber);
        problems.couldNotRemove("/data/one", new Error("busy"));
        yield* Effect.yieldNow;
        return reporting.sent;
      }),
    );

    expect(sent).toEqual([[]]);
  });

  it("leaves out a problem the protocol would refuse, logs it once, and still sends the others", async () => {
    const tooLong = `/${"a".repeat(5000)}`;
    const logs: Array<string> = [];

    const sent = await withTracker(
      (problems) =>
        Effect.gen(function* () {
          problems.couldNotRemove(tooLong, new Error("busy"));
          problems.couldNotRemove("/data/fine", new Error("busy"));
          const first = yield* readReportedProblems(problems);
          const second = yield* readReportedProblems(problems);
          return [first, second].map((report) => report.map((problem) => problem.path));
        }),
      { logs },
    );

    expect(sent).toEqual([["/data/fine"], ["/data/fine"]]);
    expect(logs.filter((line) => line.startsWith("left the folder"))).toHaveLength(1);
  });
});

describe.skipIf(isRoot)("removing the folders of a start", () => {
  it("holds each stuck child against its own path, removes the others, and keeps the root", async () => {
    const root = createRoot();
    const start = join(root, "scratch");
    const stuckOne = createStuckFolder(start, "one");
    const stuckTwo = createStuckFolder(start, "two");
    mkdirSync(join(start, "free"));

    const held = await withTracker((problems) =>
      Effect.gen(function* () {
        removeFolderChildren(problems, start);
        return (yield* readReportedProblems(problems)).map((problem) => problem.path);
      }),
    );

    expect([...held].sort()).toEqual([stuckOne, stuckTwo]);
    expect(existsSync(join(start, "free"))).toBe(false);
    expect(existsSync(start)).toBe(true);
  });

  it("removes the root when every child went, and does nothing for a root that is not there", async () => {
    const root = createRoot();
    const start = join(root, "scratch");
    mkdirSync(join(start, "free"), { recursive: true });

    const held = await withTracker((problems) =>
      Effect.gen(function* () {
        removeFolderChildren(problems, start);
        removeFolderChildren(problems, start);
        return yield* readReportedProblems(problems);
      }),
    );

    expect(held).toEqual([]);
    expect(existsSync(start)).toBe(false);
  });

  it("removes a root that is a link as one entry, and leaves what the link points to", async () => {
    const root = createRoot();
    const target = join(root, "elsewhere");
    mkdirSync(target);
    writeFileSync(join(target, "sentinel"), "must survive");
    const start = join(root, "scratch");
    symlinkSync(target, start);

    await withTracker((problems) => Effect.sync(() => removeFolderChildren(problems, start)));

    expect(existsSync(join(target, "sentinel"))).toBe(true);
    expect(existsSync(start)).toBe(false);
  });

  it("never reaches a nested start folder through a root that is a link", async () => {
    const root = createRoot();
    const target = join(root, "elsewhere");
    mkdirSync(join(target, "sessions", "one"), { recursive: true });
    writeFileSync(join(target, "sessions", "one", "sentinel"), "must survive");
    const marks = join(root, "edit-marks");
    symlinkSync(target, marks);

    await withTracker((problems) =>
      Effect.sync(() => removeFolderChildren(problems, marks, [join(marks, "sessions")])),
    );

    expect(existsSync(join(target, "sessions", "one", "sentinel"))).toBe(true);
    expect(existsSync(marks)).toBe(false);
  });

  it("skips a nested start folder, and keeps the root while it remains", async () => {
    const root = createRoot();
    const marks = join(root, "edit-marks");
    const sessions = join(marks, "sessions");
    const stuck = createStuckFolder(sessions, "one");
    mkdirSync(join(marks, "leftover"));

    const held = await withTracker((problems) =>
      Effect.gen(function* () {
        removeFolderChildren(problems, marks, [sessions]);
        return (yield* readReportedProblems(problems)).map((problem) => problem.path);
      }),
    );

    // The folder the runner makes marks folders in is never held, only the stuck one inside it.
    expect(held).toEqual([stuck]);
    expect(existsSync(join(marks, "leftover"))).toBe(false);
    expect(existsSync(sessions)).toBe(true);
  });

  it("clears a held child when a later removal of it succeeds", async () => {
    const root = createRoot();
    const stuck = createStuckFolder(root, "one");

    const held = await withTracker((problems) =>
      Effect.gen(function* () {
        expect(tryRemove(problems, stuck)).toBeInstanceOf(Error);
        chmodSync(join(stuck, "locked"), 0o700);
        tryRemove(problems, stuck);
        return yield* readReportedProblems(problems);
      }),
    );

    expect(held).toEqual([]);
  });
});
