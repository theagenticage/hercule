/**
 * Tests the tracker of the folders the runner could not remove. These tests
 * check that:
 *
 * - a failure with `EACCES` is diagnosed by finding a folder owned by another
 *   user, from the error's path or, as on Bun, by searching the tree: it gives
 *   the reason and a quoted `sudo rm` command, and every other failure gives the
 *   error's message and no command;
 * - a problem clears when a removal of its path or of a folder above it
 *   succeeds, and by path component, never by text prefix;
 * - a held path that is seen to be gone clears after a minute, and one that
 *   merely cannot be looked at does not;
 * - the oldest 20 problems are reported after hello and after each change, and
 *   changes that arrive together are reported once;
 * - the start folders are removed child by child, so every stuck leftover is
 *   held against its own path and never against the folder in use.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duration, Effect, Fiber, type Scope } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, describe, expect, it } from "vitest";
import {
  describeOwner,
  makeFolderProblems,
  removeFolder,
  removeFolderChildren,
  type FolderProblems,
} from "./folder-problems";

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

/** Runs `body` with a tracker that lives until the body ends, on a clock the test moves. */
const withTracker = <A>(
  body: (problems: FolderProblems) => Effect.Effect<A, never, Scope.Scope>,
  options: { readonly runnerUid?: number } = {},
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(Effect.flatMap(makeFolderProblems(options), body)).pipe(
      Effect.provide(TestClock.layer()),
    ),
  );

/** Removes `path` with the tracker and returns the error that stopped it, or undefined. */
const tryRemove = (problems: FolderProblems, path: string): unknown => {
  try {
    removeFolder(problems, path);
    return undefined;
  } catch (error) {
    return error;
  }
};

describe("describeOwner", () => {
  const passwd = [
    "root:x:0:0:root:/root:/bin/bash",
    "rogier:x:1001:1001::/home/rogier:/bin/zsh",
    "broken",
  ].join("\n");

  it.each([
    { uid: 0, passwd: "", expected: "root" },
    { uid: 1001, passwd, expected: "rogier" },
    { uid: 1002, passwd, expected: "user 1002" },
    { uid: 1001, passwd: "", expected: "user 1001" },
  ])("reads uid $uid as $expected", ({ uid, passwd: text, expected }) => {
    expect(describeOwner(uid, text)).toBe(expected);
  });
});

describe.skipIf(isRoot)("the diagnosis of a folder that cannot be removed", () => {
  it("offers a quoted command when a folder inside is owned by another user", async () => {
    const root = createRoot();
    // A single quote in the path, which the command has to escape.
    const stuck = createStuckFolder(root, "it's here");
    // The error names the entry that could not be removed, as Node's does.
    const error = Object.assign(new Error("EACCES: permission denied, unlink"), {
      code: "EACCES",
      path: join(stuck, "locked", "file"),
    });

    const [problem] = await withTracker(
      (problems) =>
        Effect.gen(function* () {
          problems.couldNotRemove(stuck, error);
          return yield* problems.current;
        }),
      // The folder is the test user's own. Another uid makes it look foreign.
      { runnerUid: OWN_UID + 1 },
    );

    expect(problem?.path).toBe(stuck);
    expect(problem?.reason).toMatch(/^It holds folders owned by .+, such as locked\.$/);
    expect(problem?.fix).toBe(`sudo rm -rf -- '${root}/it'\\''s here'`);
    expect(problem?.since).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it("gives the error's message and no command when the folder is the runner's own", async () => {
    const root = createRoot();
    const stuck = createStuckFolder(root, "own");

    const [problem] = await withTracker((problems) =>
      Effect.gen(function* () {
        tryRemove(problems, stuck);
        return yield* problems.current;
      }),
    );

    expect(problem?.reason).toContain("EACCES");
    expect(problem?.fix).toBeNull();
  });

  it("finds the folder by searching when the error names only the folder that was removed, as Bun's does", async () => {
    const root = createRoot();
    const stuck = createStuckFolder(root, "it's here");
    // A real failing removal: on Bun the error's path is the folder itself.
    const [problem] = await withTracker(
      (problems) =>
        Effect.gen(function* () {
          expect(tryRemove(problems, stuck)).toBeInstanceOf(Error);
          return yield* problems.current;
        }),
      // The folders are the test user's own. Another uid makes them look foreign.
      { runnerUid: OWN_UID + 1 },
    );

    expect(problem?.reason).toMatch(/^It holds folders owned by .+, such as locked\.$/);
    expect(problem?.fix).toBe(`sudo rm -rf -- '${root}/it'\\''s here'`);
  });

  it("replaces control and direction characters in the reason with U+FFFD, and leaves the path and the command alone", async () => {
    const root = createRoot();
    const stuck = join(root, "target");
    // A folder named by an agent: a newline and a right-to-left override.
    const sneaky = "line\nbreak\u202Eevil";
    mkdirSync(join(stuck, sneaky, "locked"), { recursive: true });
    writeFileSync(join(stuck, sneaky, "locked", "file"), "");
    chmodSync(join(stuck, sneaky, "locked"), 0o500);
    locked.push(join(stuck, sneaky, "locked"));

    const [problem] = await withTracker(
      (problems) =>
        Effect.gen(function* () {
          tryRemove(problems, stuck);
          return yield* problems.current;
        }),
      { runnerUid: OWN_UID + 1 },
    );

    expect(problem?.reason).toMatch(/such as line\uFFFDbreak\uFFFDevil\.$/);
    expect(problem?.fix).toBe(`sudo rm -rf -- '${stuck}'`);
  });

  it.each([
    { name: "EPERM", code: "EPERM" },
    { name: "an error that is not about permission", code: "EBUSY" },
  ])(
    "gives no command for $name, even when another user owns a folder inside",
    async (scenario) => {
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
            return yield* problems.current;
          }),
        { runnerUid: OWN_UID + 1 },
      );

      expect(problem).toMatchObject({ path: target, reason: "not allowed", fix: null });
    },
  );
});

describe("clearing a problem", () => {
  const failure = (path: string): unknown => Object.assign(new Error("busy"), { path });

  it("clears the paths at and under a removed path, by component, and keeps its siblings", async () => {
    const remaining = await withTracker((problems) =>
      Effect.gen(function* () {
        for (const path of ["/data/a/b", "/data/a/b/c", "/data/a/bc", "/data/a"]) {
          problems.couldNotRemove(path, failure(path));
        }
        problems.removed("/data/a/b");
        return (yield* problems.current).map((problem) => problem.path);
      }),
    );

    // `/data/a/bc` starts with the text `/data/a/b` and must stay.
    expect(remaining).toEqual(["/data/a/bc", "/data/a"]);
  });

  it("keeps the first `since` and the place of a path that fails again", async () => {
    const [first, second] = await withTracker((problems) =>
      Effect.gen(function* () {
        problems.couldNotRemove("/data/one", failure("/data/one"));
        const before = yield* problems.current;
        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 5)));
        problems.couldNotRemove("/data/two", failure("/data/two"));
        problems.couldNotRemove("/data/one", new Error("changed"));
        const after = yield* problems.current;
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

    const paths = await withTracker((problems) =>
      Effect.gen(function* () {
        problems.couldNotRemove(folder, failure(folder));
        yield* TestClock.adjust(Duration.seconds(60));
        const whileThere = (yield* problems.current).length;
        rmSync(folder, { recursive: true });
        yield* TestClock.adjust(Duration.seconds(59));
        const justBefore = (yield* problems.current).length;
        yield* TestClock.adjust(Duration.seconds(1));
        return { whileThere, justBefore, after: (yield* problems.current).length };
      }),
    );

    expect(paths).toEqual({ whileThere: 1, justBefore: 1, after: 0 });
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
        return (yield* problems.current).length;
      }),
    );

    expect(held).toBe(1);
  });

  it("holds at most 1,000 problems and keeps the oldest", async () => {
    const held = await withTracker((problems) =>
      Effect.gen(function* () {
        for (let index = 0; index < 1001; index++) {
          problems.couldNotRemove(`/data/${index}`, failure(`/data/${index}`));
        }
        return (yield* problems.current).map((problem) => problem.path);
      }),
    );

    expect(held).toHaveLength(1000);
    expect(held[0]).toBe("/data/0");
    expect(held).not.toContain("/data/1000");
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
        return (yield* problems.current).map((problem) => problem.path);
      }),
    );

    expect([...held].sort()).toEqual([stuckOne, stuckTwo]);
    expect(existsSync(join(start, "free"))).toBe(false);
  });

  it("removes the root when every child went, and does nothing for a root that is not there", async () => {
    const root = createRoot();
    const start = join(root, "scratch");
    mkdirSync(join(start, "free"), { recursive: true });

    const held = await withTracker((problems) =>
      Effect.gen(function* () {
        removeFolderChildren(problems, start);
        removeFolderChildren(problems, start);
        return yield* problems.current;
      }),
    );

    expect(held).toEqual([]);
    expect(existsSync(start)).toBe(false);
  });

  it("clears a held child when a later removal of it succeeds", async () => {
    const root = createRoot();
    const stuck = createStuckFolder(root, "one");

    const held = await withTracker((problems) =>
      Effect.gen(function* () {
        const error = tryRemove(problems, stuck);
        expect(error).toBeInstanceOf(Error);
        chmodSync(join(stuck, "locked"), 0o700);
        tryRemove(problems, stuck);
        return yield* problems.current;
      }),
    );

    expect(held).toEqual([]);
  });
});
