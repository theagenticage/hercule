/**
 * Tests reading a checkout's changes against real git repositories: what a
 * client would see for every kind of change and every form of checkout, that
 * a hostile repository runs none of its code, and that no byte from outside
 * the checkout ever reaches an answer. Nothing fakes git.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_CHANGED_FILES,
  MAX_FACT_LENGTH,
  type DiffScope,
  type FileDiff,
} from "@hercule/protocol";
import { DIFF_FRAME_BUDGET, measureFrameBytes } from "../../frame-size";
import { listChangesSince } from "../../sessions/checkout-edits";
import { buildSessionCheckouts } from "../../sessions/edited-files";
import type { RegisteredCheckout } from "../registry";
import {
  cleanTemporaries,
  cloneUserCheckout,
  createId,
  createTemporaryDir,
  makeRemote,
  runGitOrThrow,
} from "../testing";
import { MAX_LISTED_PATHS } from "./limits";
import { readChangeTotals, readChanges, readFileDiff, readFileDiffs } from "./read";
import { buildShadowRoot, makeShadowGitDir } from "./read-only-git";

/** The paths the one safe reader of working files was asked for, while recording. */
const safeReads = vi.hoisted(() => ({ isRecording: false, paths: [] as Array<string> }));

vi.mock("./safe-open", async (importOriginal) => {
  const original = await importOriginal<typeof import("./safe-open")>();
  return {
    ...original,
    readWorkingFile: (root: string, path: string, maxBytes: number) => {
      if (safeReads.isRecording) safeReads.paths.push(path);
      return original.readWorkingFile(root, path, maxBytes);
    },
  };
});

/**
 * The paths whose patch git is made to fail on, and how many git runs read a
 * patch; every git command still runs for real, but for those failures.
 */
const patchRuns = vi.hoisted(() => ({ failingPaths: [] as Array<string>, count: 0 }));

vi.mock("../git", async (importOriginal) => {
  const original = await importOriginal<typeof import("../git")>();
  return {
    ...original,
    runBoundedGit: (...call: Parameters<typeof original.runBoundedGit>) => {
      if (!call[0].includes("--patch")) return original.runBoundedGit(...call);
      patchRuns.count += 1;
      return patchRuns.failingPaths.some((path) => call[0].includes(`:(literal)${path}`))
        ? Effect.fail(new Error("git could not read the patch."))
        : original.runBoundedGit(...call);
    },
  };
});

afterAll(cleanTemporaries);
afterEach(() => {
  patchRuns.failingPaths.length = 0;
  patchRuns.count = 0;
});

/** The runner storage every read makes its shadow Git directory in. */
const STORAGE_DIR = createTemporaryDir("diff-storage-");

const git = runGitOrThrow;

const run = <A>(effect: Effect.Effect<A, Error>): Promise<A> => Effect.runPromise(effect);

/** Runs `effect` and returns its failure's message, failing the test when it succeeds. */
const failureOf = async (effect: Effect.Effect<unknown, Error>): Promise<string> => {
  const result = await Effect.runPromise(Effect.flip(effect));
  return result.message;
};

const write = (dir: string, path: string, content: string | Uint8Array): void => {
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), content);
};

/** Registers a checkout the way provisioning or attachment records a clone. */
const registerClone = (
  path: string,
  extra: Partial<RegisteredCheckout> = {},
): RegisteredCheckout => ({
  checkoutId: createId(),
  resourceId: createId(),
  remote: "file:///unused",
  path,
  canonicalRoot: realpathSync(path),
  remoteName: "origin",
  ...extra,
});

/** Registers a linked worktree of `common`, as the runner records managed and existing storage. */
const registerWorktree = (
  path: string,
  common: string,
  extra: Partial<RegisteredCheckout> = {},
): RegisteredCheckout =>
  registerClone(path, {
    commonDirectory: realpathSync(common),
    commonDirectoryIdentity: String(statSync(common).ino),
    ...extra,
  });

/**
 * Makes a worktree off a bare cache, as managed storage does: the cache holds
 * the remote's branches under `refs/remotes/origin`, and the worktree is on a
 * new branch started from `origin/main`.
 */
const makeManagedWorktree = (): {
  readonly checkout: RegisteredCheckout;
  readonly path: string;
} => {
  const remote = makeRemote();
  const under = createTemporaryDir("diff-managed-");
  const cache = join(under, "cache.git");
  git(under, "clone", "--bare", remote.url, cache);
  git(cache, "fetch", remote.url, "+refs/heads/*:refs/remotes/origin/*");
  git(cache, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  const path = join(under, "workspace");
  git(cache, "worktree", "add", "-b", "hercule/work", path, "refs/remotes/origin/main");
  const baseCommit = git(path, "rev-parse", "HEAD");
  return {
    path,
    checkout: registerWorktree(path, cache, {
      startingRevision: { kind: "remote", branch: "main" },
      baseCommit,
      form: "worktree",
    }),
  };
};

const UNCOMMITTED: DiffScope = { kind: "uncommitted" };

/** Any revision: the exact text of one is checked where it matters. */
const A_REVISION = expect.any(String) as string;

describe("the kinds of change", () => {
  it("lists added, modified, removed, renamed, untracked, binary, executable and link changes by path", async () => {
    const { path, checkout } = makeManagedWorktree();
    write(path, "keep.txt", "one\ntwo\nthree\n");
    write(path, "gone.txt", "bye\n");
    write(path, "old-name.txt", "a file that keeps its content when it moves\n".repeat(5));
    write(path, "staged.txt", "staged\n");
    git(path, "add", ".");
    git(path, "commit", "-m", "files");
    git(path, "add", "-N", ".");

    write(path, "keep.txt", "one\nTWO\nthree\nfour\n");
    rmSync(join(path, "gone.txt"));
    renameSync(join(path, "old-name.txt"), join(path, "new-name.txt"));
    write(path, "untracked.txt", "new\n");
    write(path, "image.bin", new Uint8Array([0, 1, 2, 0, 255]));
    write(path, "run.sh", "#!/bin/sh\n");
    chmodSync(join(path, "run.sh"), 0o755);
    symlinkSync("/etc/passwd", join(path, "link"));

    const changes = await run(readChanges(STORAGE_DIR, checkout, UNCOMMITTED));

    expect(changes.scope).toEqual(UNCOMMITTED);
    expect(changes.base).toBe(git(path, "rev-parse", "HEAD"));
    expect(changes.head).toBe(changes.base);
    expect(changes.files).toEqual([
      {
        path: "gone.txt",
        previousPath: null,
        change: "removed",
        additions: 0,
        deletions: 1,
        binary: false,
        revision: A_REVISION,
      },
      {
        path: "image.bin",
        previousPath: null,
        change: "added",
        additions: 0,
        deletions: 0,
        binary: true,
        revision: A_REVISION,
      },
      {
        path: "keep.txt",
        previousPath: null,
        change: "modified",
        additions: 2,
        deletions: 1,
        binary: false,
        revision: A_REVISION,
      },
      {
        path: "link",
        previousPath: null,
        change: "added",
        additions: 1,
        deletions: 0,
        binary: false,
        revision: A_REVISION,
      },
      {
        path: "new-name.txt",
        previousPath: "old-name.txt",
        change: "renamed",
        additions: 0,
        deletions: 0,
        binary: false,
        revision: A_REVISION,
      },
      {
        path: "run.sh",
        previousPath: null,
        change: "added",
        additions: 1,
        deletions: 0,
        binary: false,
        revision: A_REVISION,
      },
      {
        path: "untracked.txt",
        previousPath: null,
        change: "added",
        additions: 1,
        deletions: 0,
        binary: false,
        revision: A_REVISION,
      },
    ]);
    expect(changes).toMatchObject({ additions: 5, deletions: 2, truncated: false, commits: [] });

    const link = await run(readFileDiff(STORAGE_DIR, checkout, UNCOMMITTED, "link"));
    expect(link.patch).toContain("new file mode 120000");
    expect(link.patch).toContain("+/etc/passwd");
    expect(link.patch).not.toContain("root:");
    const script = await run(readFileDiff(STORAGE_DIR, checkout, UNCOMMITTED, "run.sh"));
    expect(script.patch).toContain("new file mode 100755");
    expect(await run(readFileDiff(STORAGE_DIR, checkout, UNCOMMITTED, "image.bin"))).toMatchObject({
      binary: true,
      patch: null,
      patchOmitted: "binary",
    });
    const renamed = await run(readFileDiff(STORAGE_DIR, checkout, UNCOMMITTED, "new-name.txt"));
    expect(renamed.patch).toContain("rename from old-name.txt");
    expect(renamed.patch).toContain("rename to new-name.txt");
    const modified = await run(readFileDiff(STORAGE_DIR, checkout, UNCOMMITTED, "keep.txt"));
    expect(modified.patch).toContain("diff --git a/keep.txt b/keep.txt");
    expect(modified.patch).toContain("+TWO");
  });

  it("leaves out the content of a file over 1 MiB and of a patch over 1 MiB, and keeps them listed", async () => {
    const { path, checkout } = makeManagedWorktree();
    write(path, "tracked.txt", `${"a".repeat(99)}\n`.repeat(9000));
    git(path, "add", ".");
    git(path, "commit", "-m", "a large text file");
    write(path, "tracked.txt", `${"b".repeat(99)}\n`.repeat(9000));
    write(path, "big.txt", "x".repeat(2 * 1024 * 1024));
    write(path, "big.bin", new Uint8Array(2 * 1024 * 1024));

    const changes = await run(readChanges(STORAGE_DIR, checkout, UNCOMMITTED));

    expect(changes.files).toEqual([
      {
        path: "big.bin",
        previousPath: null,
        change: "added",
        additions: 0,
        deletions: 0,
        binary: true,
        revision: null,
      },
      {
        path: "big.txt",
        previousPath: null,
        change: "added",
        additions: 0,
        deletions: 0,
        binary: false,
        revision: null,
      },
      {
        path: "tracked.txt",
        previousPath: null,
        change: "modified",
        additions: 9000,
        deletions: 9000,
        binary: false,
        revision: A_REVISION,
      },
    ]);
    expect(await run(readFileDiff(STORAGE_DIR, checkout, UNCOMMITTED, "big.txt"))).toMatchObject({
      patch: null,
      patchOmitted: "tooLarge",
    });
    expect(await run(readFileDiff(STORAGE_DIR, checkout, UNCOMMITTED, "big.bin"))).toMatchObject({
      patch: null,
      patchOmitted: "tooLarge",
    });
    expect(
      await run(readFileDiff(STORAGE_DIR, checkout, UNCOMMITTED, "tracked.txt")),
    ).toMatchObject({
      patch: null,
      patchOmitted: "tooLarge",
      additions: 9000,
    });
  });

  it("gives each file a revision that changes with its content or mode, holds on a repeat read, and is null where content was left out", async () => {
    const { path, checkout } = makeManagedWorktree();
    write(path, "edited.txt", "one\n");
    write(path, "chmod.sh", "#!/bin/sh\n");
    git(path, "add", ".");
    git(path, "commit", "-m", "two files");
    write(path, "edited.txt", "two\n");
    write(path, "chmod.sh", "#!/bin/sh\necho\n");
    write(path, "big.txt", "x".repeat(2 * 1024 * 1024));
    const readRevisions = async () =>
      Object.fromEntries(
        (await run(readChanges(STORAGE_DIR, checkout, UNCOMMITTED))).files.map((file) => [
          file.path,
          file.revision,
        ]),
      );

    const first = await readRevisions();
    const again = await readRevisions();
    write(path, "edited.txt", "three\n");
    const afterEdit = await readRevisions();
    chmodSync(join(path, "chmod.sh"), 0o755);
    const afterChmod = await readRevisions();

    expect(first["edited.txt"]).toMatch(/^100644:[0-9a-f]{40}:100644:[0-9a-f]{40}$/);
    expect(first["big.txt"]).toBeNull();
    expect(again).toEqual(first);
    expect(afterEdit["edited.txt"]).not.toBe(first["edited.txt"]);
    expect(afterEdit["chmod.sh"]).toBe(first["chmod.sh"]);
    // The same bytes with a new mode is a new revision.
    expect(afterChmod["chmod.sh"]).not.toBe(afterEdit["chmod.sh"]);
    expect(afterChmod["chmod.sh"]).toMatch(/:100755:/);
    expect(afterChmod["edited.txt"]).toBe(afterEdit["edited.txt"]);
    // A file's diff carries the revision its list entry has.
    expect(
      (await run(readFileDiff(STORAGE_DIR, checkout, UNCOMMITTED, "edited.txt"))).revision,
    ).toBe(afterChmod["edited.txt"]);
    expect(
      (await run(readFileDiff(STORAGE_DIR, checkout, UNCOMMITTED, "big.txt"))).revision,
    ).toBeNull();
  });

  it("reads special paths (spaces, unicode, newlines, quotes, tabs, backslashes, BOM), untracked and modified", async () => {
    const names = [
      "with space.txt",
      "ünïcødé/文件.txt",
      "new\nline.txt",
      '"leading quote.txt',
      "tab\there.txt",
      "back\\slash.txt",
      "\ufeffstarts with a byte order mark.txt",
    ];
    for (const name of names) {
      const { path, checkout } = makeManagedWorktree();
      write(path, `tracked-${name}`, "before\n");
      git(path, "add", ".");
      git(path, "commit", "-m", "tracked");
      write(path, `tracked-${name}`, "after\n");
      write(path, name, "content\n");

      const changes = await run(readChanges(STORAGE_DIR, checkout, UNCOMMITTED));
      expect(
        changes.files.map((file) => [file.path, file.change, file.additions, file.deletions]),
        name,
      ).toEqual(
        [
          [name, "added", 1, 0],
          [`tracked-${name}`, "modified", 1, 1],
        ].sort((left, right) => (left[0]! < right[0]! ? -1 : 1)),
      );
      expect(
        (await run(readFileDiff(STORAGE_DIR, checkout, UNCOMMITTED, name))).patch,
        `untracked ${name}`,
      ).toContain("+content");
      expect(
        (await run(readFileDiff(STORAGE_DIR, checkout, UNCOMMITTED, `tracked-${name}`))).patch,
        `tracked ${name}`,
      ).toContain("+after");
    }
  });

  it("lists a file left out of the snapshot even when its base held a one-byte NUL, and never pairs it as a rename", async () => {
    const { path, checkout } = makeManagedWorktree();
    write(path, "nul.bin", new Uint8Array([0]));
    write(path, "old.bin", new Uint8Array([0]));
    git(path, "add", ".");
    git(path, "commit", "-m", "two one-byte files");
    rmSync(join(path, "nul.bin"));
    Bun.spawnSync(["mkfifo", join(path, "nul.bin")]);
    rmSync(join(path, "old.bin"));
    write(path, "big.bin", new Uint8Array(2 * 1024 * 1024));

    const changes = await run(readChanges(STORAGE_DIR, checkout, UNCOMMITTED));

    expect(changes.files).toEqual([
      {
        path: "big.bin",
        previousPath: null,
        change: "added",
        additions: 0,
        deletions: 0,
        binary: true,
        revision: null,
      },
      {
        path: "nul.bin",
        previousPath: null,
        change: "modified",
        additions: 0,
        deletions: 0,
        binary: true,
        revision: null,
      },
      {
        path: "old.bin",
        previousPath: null,
        change: "removed",
        additions: 0,
        deletions: 0,
        binary: true,
        revision: A_REVISION,
      },
    ]);
  });

  it("reads the patch of exactly the path asked for, where a file and a folder swapped places", async () => {
    const { path, checkout } = makeManagedWorktree();
    write(path, "place", "a file\n");
    git(path, "add", ".");
    git(path, "commit", "-m", "a file");
    rmSync(join(path, "place"));
    write(path, "place/child.txt", "a folder now\n");

    const changes = await run(readChanges(STORAGE_DIR, checkout, UNCOMMITTED));
    const removed = await run(readFileDiff(STORAGE_DIR, checkout, UNCOMMITTED, "place"));

    expect(changes.files.map((file) => [file.path, file.change])).toEqual([
      ["place", "removed"],
      ["place/child.txt", "added"],
    ]);
    expect(removed.patch).toContain("-a file");
    expect(removed.patch).not.toContain("child.txt");
  });

  it("makes its shadow Git directory under the runner storage, outside every workspace, and removes it", async () => {
    const { path, checkout } = makeManagedWorktree();
    write(path, "x.txt", "x\n");
    const storage = createTemporaryDir("diff-own-storage-");

    await run(readChanges(storage, checkout, UNCOMMITTED));

    const root = buildShadowRoot(storage);
    expect(root).toBe(join(storage, "shadows"));
    expect(readdirSync(root)).toEqual([]);
    const made = await Effect.runPromise(
      Effect.scoped(
        Effect.map(
          makeShadowGitDir(storage, {
            workTree: path,
            gitDir: path,
            commonDir: path,
            objectFormat: "sha1",
          }),
          (shadow) => ({
            shadow,
            existed: existsSync(shadow),
          }),
        ),
      ),
    );
    expect(made.existed).toBe(true);
    expect(made.shadow.startsWith(`${root}/`)).toBe(true);
    expect(made.shadow.startsWith(realpathSync(path))).toBe(false);
    expect(existsSync(made.shadow)).toBe(false);
  });

  it("reads only the asked-for file's content for its diff, out of 50 changed files", async () => {
    const { path, checkout } = makeManagedWorktree();
    for (let index = 0; index < 25; index += 1) {
      write(path, `tracked-${String(index).padStart(2, "0")}.txt`, "before\n");
    }
    git(path, "add", ".");
    git(path, "commit", "-m", "25 files");
    for (let index = 0; index < 25; index += 1) {
      write(path, `tracked-${String(index).padStart(2, "0")}.txt`, "after\n");
      write(path, `new-${String(index).padStart(2, "0")}.txt`, "new\n");
    }
    expect((await run(readChanges(STORAGE_DIR, checkout, UNCOMMITTED))).files).toHaveLength(50);

    safeReads.paths.length = 0;
    safeReads.isRecording = true;
    try {
      const file = await run(readFileDiff(STORAGE_DIR, checkout, UNCOMMITTED, "tracked-07.txt"));
      expect(file.patch).toContain("+after");
    } finally {
      safeReads.isRecording = false;
    }
    expect(safeReads.paths).toEqual(["tracked-07.txt"]);
  });

  it("fails for a path that did not change, and never reads one that leaves the checkout", async () => {
    const { path, checkout } = makeManagedWorktree();
    write(path, "changed.txt", "x\n");
    for (const asked of ["README.md", "../outside", "/etc/passwd"])
      expect(await failureOf(readFileDiff(STORAGE_DIR, checkout, UNCOMMITTED, asked))).toBe(
        `${asked} did not change in this scope.`,
      );
  });
});

describe("reading several paths in one pass", () => {
  it("answers each path as the single read does, reading only those paths' content, and keeps a rename's previous path", async () => {
    const { path, checkout } = makeManagedWorktree();
    write(path, "keep.txt", "one\n");
    write(path, "old-name.txt", "a rather long line that survives a rename\nsecond\nthird\n");
    write(path, "image.bin", new Uint8Array([0, 1, 2]));
    for (let index = 0; index < 20; index += 1) write(path, `other-${String(index)}.txt`, "x\n");
    git(path, "add", ".");
    git(path, "commit", "-m", "base");
    write(path, "keep.txt", "TWO\n");
    git(path, "mv", "old-name.txt", "new-name.txt");
    write(
      path,
      "new-name.txt",
      "a rather long line that survives a rename\nsecond\nthird\nfourth\n",
    );
    write(path, "image.bin", new Uint8Array([0, 9, 9, 9]));
    write(path, "untracked.txt", "fresh\n");
    for (let index = 0; index < 20; index += 1) write(path, `other-${String(index)}.txt`, "y\n");
    const asked = ["untracked.txt", "new-name.txt", "image.bin", "keep.txt"];

    safeReads.paths.length = 0;
    safeReads.isRecording = true;
    let results;
    try {
      results = await run(readFileDiffs(STORAGE_DIR, checkout, UNCOMMITTED, asked));
    } finally {
      safeReads.isRecording = false;
    }

    expect([...safeReads.paths].sort()).toEqual([...asked].sort());
    const single = await Promise.all(
      asked.map((one) => run(readFileDiff(STORAGE_DIR, checkout, UNCOMMITTED, one))),
    );
    expect(results).toEqual(single.map((file) => ({ _tag: "read", file })));
    expect(single[1]).toMatchObject({ change: "renamed", previousPath: "old-name.txt" });
  });

  it("reads every patch of a batch in one git run, each the same as its own read, for every kind of change and unusual names", async () => {
    const { path, checkout } = makeManagedWorktree();
    const unusualNames = [
      "with space.txt",
      "ünïcødé/文件.txt",
      '"leading quote.txt',
      "tab\there.txt",
      "back\\slash.txt",
      "new\nline.txt",
    ];
    write(path, "keep.txt", "one\ntwo\n");
    write(path, "gone.txt", "bye\n");
    write(path, "old-name.txt", "a rather long line that survives a rename\nsecond\nthird\n");
    write(path, "mode.sh", "#!/bin/sh\n");
    write(path, "typed", "a regular file that becomes a link\n");
    for (const name of unusualNames) write(path, name, "before\n");
    git(path, "add", ".");
    git(path, "commit", "-m", "base");
    write(path, "keep.txt", "one\nTWO\n");
    rmSync(join(path, "gone.txt"));
    git(path, "mv", "old-name.txt", "new-name.txt");
    write(
      path,
      "new-name.txt",
      "a rather long line that survives a rename\nsecond\nthird\nfourth\n",
    );
    chmodSync(join(path, "mode.sh"), 0o755);
    rmSync(join(path, "typed"));
    symlinkSync("keep.txt", join(path, "typed"));
    write(path, "empty.txt", "");
    write(path, "image.bin", new Uint8Array([0, 1, 2]));
    for (const name of unusualNames) write(path, name, "after\n");
    const changes = await run(readChanges(STORAGE_DIR, checkout, UNCOMMITTED));
    const asked = changes.files.map((file) => file.path);
    expect(asked).toHaveLength(13);
    expect(changes.files.find((file) => file.path === "typed")?.change).toBe("modified");

    patchRuns.count = 0;
    const results = await run(readFileDiffs(STORAGE_DIR, checkout, UNCOMMITTED, asked));

    expect(patchRuns.count).toBe(1);
    const single = await Promise.all(
      asked.map((one) => run(readFileDiff(STORAGE_DIR, checkout, UNCOMMITTED, one))),
    );
    expect(results).toEqual(single.map((file) => ({ _tag: "read", file })));
    const typed = single[asked.indexOf("typed")]!.patch!;
    expect(typed).toContain("deleted file mode 100644");
    expect(typed).toContain("new file mode 120000");
  });

  it("reads a rename into or out of its own folder as a rename, without the other changed files in that folder, alone and in a batch", async () => {
    const { path, checkout } = makeManagedWorktree();
    write(path, "place", "same contents\n");
    write(path, "other.txt", "before\n");
    write(path, "another.txt", "before\n");
    git(path, "add", ".");
    git(path, "commit", "-m", "base");
    rmSync(join(path, "place"));
    write(path, "place/child", "same contents\n");
    write(path, "place/sibling.txt", "a sibling of the moved file\n");
    write(path, "other.txt", "after\n");
    write(path, "another.txt", "after\n");
    git(path, "add", "-A");
    git(path, "commit", "-m", "into a folder");
    const intoFolder = git(path, "rev-parse", "HEAD");
    rmSync(join(path, "place"), { recursive: true });
    write(path, "place", "same contents\n");
    write(path, "other.txt", "again\n");
    write(path, "another.txt", "again\n");
    git(path, "add", "-A");
    git(path, "commit", "-m", "back to a file");
    const backToFile = git(path, "rev-parse", "HEAD");

    for (const [sha, moved, from] of [
      [intoFolder, "place/child", "place"],
      [backToFile, "place", "place/child"],
    ] as const) {
      const scope: DiffScope = { kind: "commit", sha };
      const changes = await run(readChanges(STORAGE_DIR, checkout, scope));
      expect(
        changes.files.find((file) => file.path === moved),
        moved,
      ).toMatchObject({ change: "renamed", previousPath: from });
      expect(changes.files.map((file) => file.path)).toContain("place/sibling.txt");
      const asked = [moved, "other.txt", "another.txt"];

      patchRuns.count = 0;
      const results = await run(readFileDiffs(STORAGE_DIR, checkout, scope, asked));

      // The joint run for the two unrelated files, then the moved file alone.
      expect(patchRuns.count, moved).toBe(2);
      const single = await Promise.all(
        asked.map((one) => run(readFileDiff(STORAGE_DIR, checkout, scope, one))),
      );
      expect(results, moved).toEqual(single.map((file) => ({ _tag: "read", file })));
      // Plain git in the checkout, told to leave the sibling out, is the oracle.
      const expected = git(
        path,
        "diff",
        "--patch",
        "--no-color",
        "--find-renames",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        `${sha}^`,
        sha,
        "--",
        `:(literal)${from}`,
        `:(literal)${moved}`,
        ":(exclude,literal)place/sibling.txt",
      );
      expect(single[0]!.patch!.trimEnd(), moved).toBe(expected);
      expect(expected).toContain(`rename from ${from}\nrename to ${moved}`);
    }

    rmSync(join(path, "place"));
    write(path, "place/child", "same contents\n");
    write(path, "place/sibling.txt", "a sibling of the moved file\n");
    const working = await run(readFileDiff(STORAGE_DIR, checkout, UNCOMMITTED, "place/child"));
    expect(working).toMatchObject({ change: "renamed", previousPath: "place" });
    expect(working.patch).toContain("rename from place\nrename to place/child");
    expect(working.patch).not.toContain("sibling");
  });

  it("reads on its own a file whose patch git had not finished when the joint run reached its cap", async () => {
    const { path, checkout } = makeManagedWorktree();
    // Four patches of about 900 KiB pass the cap of the joint run, an answer's room and one patch, in the fourth.
    const lines = `${"x".repeat(80)}\n`.repeat(11_000);
    for (const name of ["a", "b", "c", "d"]) write(path, `${name}.txt`, lines);
    const asked = ["d.txt", "c.txt", "b.txt", "a.txt"];

    patchRuns.count = 0;
    const results = await run(readFileDiffs(STORAGE_DIR, checkout, UNCOMMITTED, asked));

    // The joint run, then d.txt alone; b.txt no longer fits in the answer.
    expect(patchRuns.count).toBe(2);
    const single = await Promise.all(
      ["d.txt", "c.txt"].map((one) => run(readFileDiff(STORAGE_DIR, checkout, UNCOMMITTED, one))),
    );
    expect(results).toEqual(single.map((file) => ({ _tag: "read", file })));
    expect(single.map((file) => file.patchOmitted)).toEqual([undefined, undefined]);
  });

  it("answers unchanged or git-failed paths as failed while still reading the others", async () => {
    {
      const { path, checkout } = makeManagedWorktree();
      write(path, "changed.txt", "x\n");
      write(path, "also-changed.txt", "y\n");
      const results = await run(
        readFileDiffs(STORAGE_DIR, checkout, UNCOMMITTED, [
          "changed.txt",
          "README.md",
          "also-changed.txt",
        ]),
      );
      expect(
        results.map((result) => (result._tag === "read" ? result.file.path : result.path)),
      ).toEqual(["changed.txt", "README.md", "also-changed.txt"]);
      expect(results[1]).toEqual({
        _tag: "failed",
        path: "README.md",
        message: "It did not change in this scope.",
      });
      const patches = results.map((result) => (result._tag === "read" ? result.file.patch : null));
      expect(patches[0]).toContain("+x");
      expect(patches[2]).toContain("+y");
    }

    {
      const { path, checkout } = makeManagedWorktree();
      for (const name of ["a.txt", "b.txt", "c.txt"]) write(path, name, `${name}\n`);
      patchRuns.failingPaths.push("b.txt");
      const results = await run(
        readFileDiffs(STORAGE_DIR, checkout, UNCOMMITTED, ["a.txt", "b.txt", "c.txt"]),
      );
      expect(results.map((result) => result._tag)).toEqual(["read", "failed", "read"]);
      expect(results[1]).toEqual({
        _tag: "failed",
        path: "b.txt",
        message: "git could not read the patch.",
      });
    }
  });

  // Rename matching runs among the requested added files and every deletion, so
  // which of two identical new files pairs with the deletion depends on which
  // files share the read. The listing of the whole scope stays the authority.
  it("may pair a deletion with a different requested file than a read of each file alone does", async () => {
    const { path, checkout } = makeManagedWorktree();
    write(path, "a.txt", "the same content, long enough to match\n");
    git(path, "add", ".");
    git(path, "commit", "-m", "add a");
    rmSync(join(path, "a.txt"));
    write(path, "b.txt", "the same content, long enough to match\n");
    write(path, "c.txt", "the same content, long enough to match\n");
    const changeOf = async (asked: ReadonlyArray<string>) =>
      (await run(readFileDiffs(STORAGE_DIR, checkout, UNCOMMITTED, asked))).map((result) =>
        result._tag === "read"
          ? [result.file.path, result.file.change, result.file.previousPath]
          : [result.path, "failed", null],
      );

    expect(await changeOf(["b.txt", "c.txt"])).toEqual([
      ["b.txt", "renamed", "a.txt"],
      ["c.txt", "added", null],
    ]);
    expect(await changeOf(["b.txt"])).toEqual([["b.txt", "renamed", "a.txt"]]);
    expect(await changeOf(["c.txt"])).toEqual([["c.txt", "renamed", "a.txt"]]);
  });

  it("answers the prefix of paths whose results fit in a frame", async () => {
    const { path, checkout } = makeManagedWorktree();
    const lines = `${"x".repeat(80)}\n`.repeat(7500);
    const asked = ["a", "b", "c", "d", "e"].map((name) => `${name}.txt`);
    for (const name of asked) write(path, name, lines);

    const results = await run(readFileDiffs(STORAGE_DIR, checkout, UNCOMMITTED, asked));

    expect(
      results.map((result) => (result._tag === "read" ? result.file.path : result.path)),
    ).toEqual(asked.slice(0, 3));
    expect(
      measureFrameBytes({
        _tag: "workspaceFileDiffsReport",
        requestId: "x".repeat(MAX_FACT_LENGTH),
        result: { _tag: "read", results: [...results] },
      }),
    ).toBeLessThanOrEqual(DIFF_FRAME_BUDGET);
  });
});

describe("reading one path", () => {
  it("leaves a patch in whose single frame fits the budget, which a batch's own answer would not have room for", async () => {
    const { path, checkout } = makeManagedWorktree();
    const singleFrameBytes = (file: FileDiff): number =>
      measureFrameBytes({
        _tag: "workspaceFileDiffReport",
        requestId: "r",
        result: { _tag: "read", file },
      });
    // A control character takes 6 bytes of JSON, so under 1 MiB of patch passes 1.9 MiB of frame.
    const controls = "\u0001".repeat(330_000);
    write(path, "big.txt", `${controls}\n`);
    const probe = await run(readFileDiff(STORAGE_DIR, checkout, UNCOMMITTED, "big.txt"));
    const padding = DIFF_FRAME_BUDGET - singleFrameBytes(probe);
    write(path, "big.txt", `${controls}${"a".repeat(padding)}\n`);

    const file = await run(readFileDiff(STORAGE_DIR, checkout, UNCOMMITTED, "big.txt"));

    expect(singleFrameBytes(file)).toBe(DIFF_FRAME_BUDGET);
    expect(file.patchOmitted).toBeUndefined();
  });
});

describe("the scopes", () => {
  it("compares the branch with its merge base, lists its commits newest first, and defaults to it", async () => {
    const { path, checkout } = makeManagedWorktree();
    const base = git(path, "rev-parse", "HEAD");
    write(path, "one.txt", "1\n");
    git(path, "add", ".");
    git(path, "commit", "-m", "first change");
    write(path, "two.txt", "2\n");
    git(path, "add", ".");
    git(path, "commit", "-m", "second change");
    write(path, "three.txt", "3\n");

    const changes = await run(readChanges(STORAGE_DIR, checkout, null));

    expect(changes.scope).toEqual({ kind: "branch" });
    expect(changes.base).toBe(base);
    expect(changes.head).toBe(git(path, "rev-parse", "HEAD"));
    expect(changes.files.map((file) => file.path)).toEqual(["one.txt", "three.txt", "two.txt"]);
    expect(changes.commits.map((commit) => commit.subject)).toEqual([
      "second change",
      "first change",
    ]);
    expect(changes.commits[0]!.sha).toBe(changes.head);
    expect(changes.commits[0]!.authoredAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z$/);

    expect(await run(readChangeTotals(STORAGE_DIR, checkout))).toEqual({
      files: 3,
      additions: 3,
      deletions: 0,
      unpushed: null,
    });
    const uncommitted = await run(readChanges(STORAGE_DIR, checkout, UNCOMMITTED));
    expect(uncommitted.files.map((file) => file.path)).toEqual(["three.txt"]);
    expect(uncommitted.commits).toEqual([]);
  });

  it("reads one commit against its parent, and a root commit against the empty tree", async () => {
    const { path, checkout } = makeManagedWorktree();
    write(path, "one.txt", "1\n");
    git(path, "add", ".");
    git(path, "commit", "-m", "change");
    const commit = git(path, "rev-parse", "HEAD");
    const root = git(path, "rev-list", "--max-parents=0", "HEAD");
    write(path, "later.txt", "not part of the commit\n");

    const one = await run(readChanges(STORAGE_DIR, checkout, { kind: "commit", sha: commit }));
    expect(one.base).toBe(git(path, "rev-parse", "HEAD^"));
    expect(one.files.map((file) => file.path)).toEqual(["one.txt"]);
    expect(
      (await run(readFileDiff(STORAGE_DIR, checkout, { kind: "commit", sha: commit }, "one.txt")))
        .patch,
    ).toContain("+1");

    const first = await run(readChanges(STORAGE_DIR, checkout, { kind: "commit", sha: root }));
    expect(first.base).toBeNull();
    expect(first.files).toEqual([
      {
        path: "README.md",
        previousPath: null,
        change: "added",
        additions: 1,
        deletions: 0,
        binary: false,
        revision: `000000:${"0".repeat(40)}:100644:${git(path, "rev-parse", `${root}:README.md`)}`,
      },
    ]);
    expect(
      await failureOf(readChanges(STORAGE_DIR, checkout, { kind: "commit", sha: "0".repeat(40) })),
    ).toBe(`The commit ${"0".repeat(40)} is not in this checkout's repository.`);
  });

  it("handles missing base refs, unresolved bases, unborn HEAD, and unpushed commit counts", async () => {
    // 1. Falls back to recorded baseCommit when base branch ref is missing.
    {
      const { path, checkout } = makeManagedWorktree();
      const common = checkout.commonDirectory!;
      git(common, "update-ref", "-d", "refs/remotes/origin/main");
      write(path, "x.txt", "x\n");
      const changes = await run(readChanges(STORAGE_DIR, checkout, null));
      expect(changes, "recorded base fallback").toMatchObject({
        scope: { kind: "branch" },
        base: checkout.baseCommit,
      });
    }

    // 2. Offers only uncommitted when no base resolves, and explains why branch is unavailable.
    {
      const path = cloneUserCheckout(makeRemote());
      git(path, "remote", "remove", "origin");
      const checkout = registerClone(path);
      write(path, "x.txt", "x\n");
      expect((await run(readChanges(STORAGE_DIR, checkout, null))).scope, "no base").toEqual(
        UNCOMMITTED,
      );
      expect(await failureOf(readChanges(STORAGE_DIR, checkout, { kind: "branch" }))).toMatch(
        /^The branch scope is unavailable/,
      );
    }

    // 3. Unborn HEAD lists staged and untracked files with null base/head.
    {
      const path = createTemporaryDir("diff-unborn-");
      git(path, "init", "-b", "main");
      write(path, "staged.txt", "s\n");
      git(path, "add", "staged.txt");
      write(path, "untracked.txt", "u\n");
      const checkout = registerClone(path);
      const changes = await run(readChanges(STORAGE_DIR, checkout, null));
      expect(changes, "unborn").toMatchObject({ scope: UNCOMMITTED, base: null, head: null });
      expect(changes.files.map((file) => [file.path, file.change])).toEqual([
        ["staged.txt", "added"],
        ["untracked.txt", "added"],
      ]);
      expect(await run(readChangeTotals(STORAGE_DIR, checkout))).toEqual({
        files: 2,
        additions: 2,
        deletions: 0,
        unpushed: null,
      });
    }

    // 4. Counts unpushed commits.
    {
      const path = cloneUserCheckout(makeRemote());
      write(path, "a.txt", "a\n");
      git(path, "add", ".");
      git(path, "commit", "-m", "local");
      expect((await run(readChangeTotals(STORAGE_DIR, registerClone(path))))!.unpushed).toBe(1);
    }
  });
});

describe("the forms of a checkout", () => {
  it("reads linked worktrees, split indexes, sparse checkouts, SHA-256 repos, and moved submodules", async () => {
    // 1. Linked worktree.
    {
      const clone = cloneUserCheckout(makeRemote());
      const path = join(createTemporaryDir("diff-linked-"), "linked");
      git(clone, "worktree", "add", "-b", "side", path);
      write(path, "x.txt", "x\n");
      const changes = await run(
        readChanges(STORAGE_DIR, registerWorktree(path, join(clone, ".git")), null),
      );
      expect(changes.scope, "linked worktree").toEqual({ kind: "branch" });
      expect(changes.files.map((file) => file.path)).toEqual(["x.txt"]);
    }

    // 2. Split index & sparse checkout.
    {
      const split = cloneUserCheckout(makeRemote());
      git(split, "update-index", "--split-index");
      write(split, "README.md", "changed\n");
      git(split, "add", "README.md");
      write(split, "README.md", "changed twice\n");
      expect(readdirSync(join(split, ".git")).some((name) => name.startsWith("sharedindex."))).toBe(
        true,
      );
      expect(
        (await run(readChanges(STORAGE_DIR, registerClone(split), UNCOMMITTED))).files.map(
          (file) => file.path,
        ),
        "split index",
      ).toEqual(["README.md"]);

      const remote = makeRemote();
      write(remote.work, "inside/a.txt", "a\n");
      write(remote.work, "outside/b.txt", "b\n");
      git(remote.work, "add", ".");
      git(remote.work, "commit", "-m", "two folders");
      git(remote.work, "push", remote.path, "main");
      const sparse = cloneUserCheckout(remote);
      git(sparse, "sparse-checkout", "set", "--cone", "inside");
      expect(existsSync(join(sparse, "outside"))).toBe(false);
      write(sparse, "inside/a.txt", "changed\n");
      expect(
        (await run(readChanges(STORAGE_DIR, registerClone(sparse), UNCOMMITTED))).files.map(
          (file) => file.path,
        ),
        "sparse checkout",
      ).toEqual(["inside/a.txt"]);
    }

    // 3. SHA-256 repository.
    {
      const path = createTemporaryDir("diff-sha256-");
      git(path, "init", "--object-format=sha256", "-b", "main");
      write(path, "a.txt", "a\n");
      git(path, "add", ".");
      git(path, "commit", "-m", "first");
      write(path, "a.txt", "b\n");
      const checkout = registerClone(path);
      const changes = await run(readChanges(STORAGE_DIR, checkout, null));
      expect(changes.head, "sha256").toMatch(/^[0-9a-f]{64}$/);
      expect(changes.files.map((file) => file.path)).toEqual(["a.txt"]);
      expect((await run(readFileDiff(STORAGE_DIR, checkout, null, "a.txt"))).patch).toContain("+b");
    }

    // 4. Moved submodule.
    {
      const sub = cloneUserCheckout(makeRemote());
      const path = cloneUserCheckout(makeRemote());
      git(path, "-c", "protocol.file.allow=always", "submodule", "add", sub, "sub");
      git(path, "commit", "-m", "submodule");
      const recorded = git(join(path, "sub"), "rev-parse", "HEAD");
      write(join(path, "sub"), "inside.txt", "in the submodule\n");
      git(join(path, "sub"), "add", ".");
      git(join(path, "sub"), "commit", "-m", "moved");
      const moved = git(join(path, "sub"), "rev-parse", "HEAD");
      write(join(path, "sub"), "dirty.txt", "never read\n");
      const checkout = registerClone(path);
      const changes = await run(readChanges(STORAGE_DIR, checkout, UNCOMMITTED));
      expect(
        changes.files.map((file) => [file.path, file.change]),
        "submodule",
      ).toEqual([["sub", "modified"]]);
      const patch = (await run(readFileDiff(STORAGE_DIR, checkout, UNCOMMITTED, "sub"))).patch;
      expect(patch).toContain(`-Subproject commit ${recorded}`);
      expect(patch).toContain(`+Subproject commit ${moved}`);
    }
  });
});

/**
 * Makes a repository whose own config and attributes would run commands at
 * every chance git gets, each of which leaves a marker file. Returns the
 * checkout and a function that lists the markers left so far.
 */
const makeHostileRepository = () => {
  const { path, checkout } = makeManagedWorktree();
  const markers = createTemporaryDir("diff-markers-");
  const programs = createTemporaryDir("diff-programs-");
  const common = checkout.commonDirectory!;
  const mark = (name: string) => `touch ${join(markers, name)}`;
  const program = (name: string, body: string) => {
    const file = join(programs, `${name}.sh`);
    writeFileSync(file, `#!/bin/sh\n${mark(name)}\n${body}\n`);
    chmodSync(file, 0o755);
    return file;
  };
  write(path, "tracked.txt", "before\n");
  write(path, "racy.txt", "same size\n");
  git(path, "add", ".");
  git(path, "commit", "-m", "tracked");

  const configure = (dir: string, prefix: string) => {
    git(dir, "config", "core.fsmonitor", program(`${prefix}fsmonitor`, "exit 1"));
    git(dir, "config", "filter.evil.clean", program(`${prefix}clean`, "cat"));
    git(dir, "config", "filter.evil.smudge", "cat");
    git(dir, "config", "filter.evil.process", program(`${prefix}process`, "exit 1"));
    git(dir, "config", "filter.evil.required", "true");
    git(dir, "config", "diff.external", program(`${prefix}external`, "exit 0"));
    git(dir, "config", "diff.evil.textconv", program(`${prefix}textconv`, 'cat "$1"'));
    git(dir, "config", "log.showSignature", "true");
    git(dir, "config", "gpg.program", program(`${prefix}gpg`, "exit 1"));
  };
  // A hostile submodule, with its own config, whose recorded commit moved.
  const sub = cloneUserCheckout(makeRemote());
  git(path, "-c", "protocol.file.allow=always", "submodule", "add", sub, "sub");
  git(path, "commit", "-m", "submodule");
  configure(path, "");
  mkdirSync(join(common, "info"), { recursive: true });
  writeFileSync(join(common, "info", "attributes"), "* filter=evil diff=evil\n");
  write(path, ".gitattributes", "* filter=evil diff=evil\n");
  configure(join(path, "sub"), "sub-");
  write(join(path, "sub"), "inner.txt", "inner\n");
  git(
    join(path, "sub"),
    "-c",
    "core.fsmonitor=false",
    "-c",
    "filter.evil.required=false",
    "add",
    "inner.txt",
  );
  git(join(path, "sub"), "-c", "core.fsmonitor=false", "commit", "-m", "moved");
  write(path, "tracked.txt", "after\n");
  write(path, "untracked.txt", "new\n");
  // Racily clean: the index records a modification time that is not older
  // than the index itself, so git cannot trust it and reads the file's content
  // to tell whether it changed. That read runs the clean filter (#1392).
  write(path, "racy.txt", "same SIZE\n");
  const future = new Date(Date.now() + 365 * 24 * 3600 * 1000);
  utimesSync(join(path, "racy.txt"), future, future);
  // The test's own add must get past the failing process filter.
  git(path, "config", "--unset", "filter.evil.process");
  git(path, "-c", "core.fsmonitor=false", "add", "racy.txt");
  git(path, "config", "filter.evil.process", join(programs, "process.sh"));
  rmSync(markers, { recursive: true, force: true });
  mkdirSync(markers);
  return { path, checkout, listMarkers: () => readdirSync(markers) };
};

describe("a hostile repository", () => {
  it("runs none of its fsmonitor, filters, external diff, textconv or signing program", async () => {
    const { checkout, listMarkers } = makeHostileRepository();

    const changes = await run(readChanges(STORAGE_DIR, checkout, null));
    for (const file of changes.files)
      await run(readFileDiff(STORAGE_DIR, checkout, null, file.path));
    await run(readChanges(STORAGE_DIR, checkout, UNCOMMITTED));
    await run(readChangeTotals(STORAGE_DIR, checkout));
    const edits = await Effect.runPromise(
      listChangesSince(
        [
          {
            checkout: buildSessionCheckouts([checkout])[0]!,
            fileCtimes: new Map(),
            reflogLength: 0,
          },
        ],
        { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
        STORAGE_DIR,
      ),
    );

    expect(changes.files.map((file) => file.path)).toEqual(
      expect.arrayContaining(["racy.txt", "sub", "tracked.txt", "untracked.txt"]),
    );
    expect(changes.commits.length).toBeGreaterThan(0);
    expect(edits.files.map((edit) => edit.file.path)).toEqual(
      expect.arrayContaining(["racy.txt", "tracked.txt", "untracked.txt"]),
    );
    expect(listMarkers()).toEqual([]);
  });

  it("is hostile for real: plain git in the checkout runs its filter on the racy file", () => {
    const { path, listMarkers } = makeHostileRepository();
    Bun.spawnSync(["git", "-C", path, "diff-index", "--name-only", "HEAD"], {
      env: {
        PATH: process.env["PATH"] ?? "",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    });
    expect(listMarkers()).toEqual(expect.arrayContaining(["fsmonitor", "process"]));
  });

  describe("with variables the runner inherited", () => {
    const saved = { ...process.env };
    afterEach(() => {
      for (const name of [
        "GIT_DIR",
        "GIT_EXTERNAL_DIFF",
        "GIT_CONFIG_PARAMETERS",
        "GIT_INDEX_FILE",
      ])
        if (saved[name] === undefined) delete process.env[name];
        else process.env[name] = saved[name];
    });

    it("drops GIT_DIR, GIT_EXTERNAL_DIFF and GIT_CONFIG_PARAMETERS", async () => {
      const { checkout, listMarkers } = makeHostileRepository();
      const markers = createTemporaryDir("diff-inherited-");
      process.env["GIT_DIR"] = join(markers, "nowhere");
      process.env["GIT_INDEX_FILE"] = join(markers, "no-index");
      process.env["GIT_EXTERNAL_DIFF"] = `touch ${join(markers, "external")}`;
      process.env["GIT_CONFIG_PARAMETERS"] = `'core.pager'='touch ${join(markers, "pager")}'`;

      const changes = await run(readChanges(STORAGE_DIR, checkout, UNCOMMITTED));
      await run(readFileDiff(STORAGE_DIR, checkout, UNCOMMITTED, "tracked.txt"));

      expect(changes.files.map((file) => file.path)).toContain("tracked.txt");
      expect(readdirSync(markers)).toEqual([]);
      expect(listMarkers()).toEqual([]);
    });
  });
});

describe("a partial clone whose promisor remote runs a program", () => {
  it("never makes git fetch a missing object, in any read or in the edit listing", async () => {
    const { path, checkout: managed } = makeManagedWorktree();
    const common = managed.commonDirectory!;
    // The checkout started from `origin/feature`, which is also its
    // upstream. The commit that ref names goes missing, as in a partial clone
    // that never fetched it: resolving the base or counting unpushed commits
    // makes plain git look it up, and so fetch it.
    const checkout = {
      ...managed,
      startingRevision: { kind: "remote" as const, branch: "feature" },
    };
    git(path, "checkout", "-q", "-b", "feature-tip");
    write(path, "feature.txt", "only on the remote's feature branch\n");
    git(path, "add", ".");
    git(path, "commit", "-m", "feature");
    const missing = git(path, "rev-parse", "HEAD");
    git(path, "update-ref", "refs/remotes/origin/feature", missing);
    git(path, "checkout", "-q", "hercule/work");
    git(path, "branch", "-q", "-D", "feature-tip");
    git(common, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
    git(common, "config", "branch.hercule/work.remote", "origin");
    git(common, "config", "branch.hercule/work.merge", "refs/heads/feature");
    // HEAD's reflog is emptied, so the edit listing's own reflog read (its
    // exposure is tracked in #1394) never meets the missing commit.
    git(path, "reflog", "expire", "--expire=now", "--all");
    write(path, "changed.txt", "uncommitted\n");
    const loose = join(common, "objects", missing.slice(0, 2), missing.slice(2));
    expect(existsSync(loose)).toBe(true);
    rmSync(loose);
    const markers = createTemporaryDir("diff-promisor-markers-");
    git(common, "config", "extensions.partialClone", "origin");
    git(common, "config", "remote.origin.promisor", "true");
    git(common, "config", "protocol.ext.allow", "always");
    git(common, "config", "remote.origin.url", `ext::sh -c touch% ${join(markers, "fetched")}`);

    const changes = await run(readChanges(STORAGE_DIR, checkout, null));
    await run(readFileDiff(STORAGE_DIR, checkout, null, "changed.txt"));
    const totals = await run(readChangeTotals(STORAGE_DIR, checkout));
    const edits = await Effect.runPromise(
      listChangesSince(
        [
          {
            checkout: buildSessionCheckouts([checkout])[0]!,
            fileCtimes: new Map(),
            reflogLength: 0,
          },
        ],
        { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
        STORAGE_DIR,
      ),
    );

    // The base falls back to the recorded base commit, and nothing is unpushed
    // that can be counted.
    expect(changes).toMatchObject({ scope: { kind: "branch" }, base: checkout.baseCommit });
    expect(totals).toMatchObject({ files: 1, unpushed: null });
    expect(edits.files.map((edit) => edit.file.path)).toEqual(["changed.txt"]);
    expect(readdirSync(markers)).toEqual([]);

    // The control: plain git in the checkout does run the promisor.
    Bun.spawnSync(["git", "-C", path, "merge-base", "HEAD", "refs/remotes/origin/feature"], {
      env: {
        PATH: process.env["PATH"] ?? "",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    });
    expect(readdirSync(markers)).toEqual(["fetched"]);
  });
});

describe("containment", () => {
  const SECRET = "the secret outside the checkout";

  const makeOutside = () => {
    const outside = createTemporaryDir("diff-outside-");
    writeFileSync(join(outside, "secret.txt"), `${SECRET}\n`);
    mkdirSync(join(outside, "dir"));
    writeFileSync(join(outside, "dir", "file.txt"), `${SECRET}\n`);
    return outside;
  };

  it("never follows a link to a file or a directory outside the checkout", async () => {
    const outside = makeOutside();
    const { path, checkout } = makeManagedWorktree();
    write(path, "dir/file.txt", "inside\n");
    git(path, "add", ".");
    git(path, "commit", "-m", "a folder");
    symlinkSync(join(outside, "secret.txt"), join(path, "secret-link"));
    rmSync(join(path, "dir"), { recursive: true });
    symlinkSync(join(outside, "dir"), join(path, "dir"));

    const changes = await run(readChanges(STORAGE_DIR, checkout, UNCOMMITTED));
    const diffs = await Promise.all(
      changes.files.map((file) => run(readFileDiff(STORAGE_DIR, checkout, UNCOMMITTED, file.path))),
    );

    expect(changes.files.map((file) => [file.path, file.change])).toEqual([
      ["dir", "added"],
      ["dir/file.txt", "removed"],
      ["secret-link", "added"],
    ]);
    expect(JSON.stringify([changes, diffs])).not.toContain(SECRET);
  });

  it("refuses redirected .git or alternates, and lists tracked FIFOs as binary without opening them", async () => {
    {
      const { path, checkout } = makeManagedWorktree();
      const other = cloneUserCheckout(makeRemote());
      writeFileSync(join(path, ".git"), `gitdir: ${join(other, ".git")}\n`);
      expect(await failureOf(readChanges(STORAGE_DIR, checkout, null)), "redirected .git").toMatch(
        /^The checkout's Git storage is not the one this runner registered/,
      );
      expect(await failureOf(readChangeTotals(STORAGE_DIR, checkout))).toMatch(
        /not the one this runner registered/,
      );
    }

    {
      const path = cloneUserCheckout(makeRemote());
      const other = cloneUserCheckout(makeRemote());
      writeFileSync(
        join(path, ".git", "objects", "info", "alternates"),
        `${join(other, ".git", "objects")}\n`,
      );
      expect(
        await failureOf(readChanges(STORAGE_DIR, registerClone(path), null)),
        "alternates",
      ).toMatch(/^The checkout's Git storage is not the one this runner registered/);
    }

    {
      const { path, checkout } = makeManagedWorktree();
      rmSync(join(path, "README.md"));
      Bun.spawnSync(["mkfifo", join(path, "README.md")]);
      const changes = await run(readChanges(STORAGE_DIR, checkout, UNCOMMITTED));
      expect(changes.files, "FIFO").toEqual([
        {
          path: "README.md",
          previousPath: null,
          change: "modified",
          additions: 0,
          deletions: 0,
          binary: true,
          revision: null,
        },
      ]);
      expect(
        await run(readFileDiff(STORAGE_DIR, checkout, UNCOMMITTED, "README.md")),
      ).toMatchObject({
        patch: null,
        patchOmitted: "binary",
      });
    }
  });

  it("never answers with the secret while a file and a folder are swapped for outside links 500 times", async () => {
    const outside = makeOutside();
    const { path, checkout } = makeManagedWorktree();
    write(path, "swap.txt", "public\n");
    write(path, "dir/file.txt", "public\n");
    git(path, "add", ".");
    git(path, "commit", "-m", "files that will be swapped");
    write(path, "swap.txt", "public, changed\n");
    write(path, "dir/file.txt", "public, changed\n");
    const script = [
      "i=0",
      "while [ $i -lt 500 ]; do",
      "  printf 'public, changed\\n' > swap.tmp && mv -f swap.tmp swap.txt",
      `  ln -sfn ${join(outside, "secret.txt")} swap.tmp && mv -fT swap.tmp swap.txt`,
      "  mkdir -p dir.tmp && printf 'public, changed\\n' > dir.tmp/file.txt && rm -rf dir.old && mv -fT dir dir.old 2>/dev/null; mv -fT dir.tmp dir",
      `  ln -sfn ${join(outside, "dir")} dir.tmp && rm -rf dir.old && mv -fT dir dir.old && mv -fT dir.tmp dir`,
      "  rm -rf dir.old",
      "  i=$((i+1))",
      "done",
    ].join("\n");
    const swapper = Bun.spawn(["sh", "-c", script], {
      cwd: path,
      stdout: "ignore",
      stderr: "ignore",
    });
    const answers: Array<unknown> = [];
    let swapping = true;
    void swapper.exited.then(() => {
      swapping = false;
    });
    while (swapping) {
      const read = await Effect.runPromise(
        Effect.all(
          [
            Effect.result(readChanges(STORAGE_DIR, checkout, UNCOMMITTED)),
            Effect.result(readFileDiff(STORAGE_DIR, checkout, UNCOMMITTED, "swap.txt")),
            Effect.result(readFileDiff(STORAGE_DIR, checkout, UNCOMMITTED, "dir/file.txt")),
          ],
          { concurrency: "unbounded" },
        ),
      );
      answers.push(read);
    }

    expect(answers.length).toBeGreaterThan(0);
    expect(JSON.stringify(answers)).not.toContain(SECRET);
  }, 60_000);
});

describe("the caps", () => {
  it("lists the first 500 files by path and counts them all in the totals", async () => {
    const { path, checkout } = makeManagedWorktree();
    for (let index = 0; index <= MAX_CHANGED_FILES; index += 1)
      write(path, `file-${String(index).padStart(4, "0")}.txt`, "x\n");

    const changes = await run(readChanges(STORAGE_DIR, checkout, UNCOMMITTED));

    expect(changes.files).toHaveLength(MAX_CHANGED_FILES);
    expect(changes.files.at(-1)!.path).toBe("file-0499.txt");
    expect(changes).toMatchObject({ truncated: true, additions: MAX_CHANGED_FILES });
    expect((await run(readChangeTotals(STORAGE_DIR, checkout)))!.files).toBe(MAX_CHANGED_FILES + 1);
  });

  it("stops counting past 10,000 changed paths, and publishes no totals then", async () => {
    const { path, checkout } = makeManagedWorktree();
    mkdirSync(join(path, "many"));
    for (let index = 0; index <= MAX_LISTED_PATHS; index += 1)
      writeFileSync(join(path, "many", `${String(index)}.txt`), "");

    const changes = await run(readChanges(STORAGE_DIR, checkout, UNCOMMITTED));

    expect(changes.truncated).toBe(true);
    // Partial counts would read as exact, so there are no totals.
    expect(await run(readChangeTotals(STORAGE_DIR, checkout))).toBeNull();
  }, 60_000);

  it("leaves out the content past 64 MiB of snapshot, and keeps the files listed", async () => {
    const { path, checkout } = makeManagedWorktree();
    const content = `${"y".repeat(1023)}\n`.repeat(1024);
    for (let index = 0; index < 66; index += 1)
      write(path, `big-${String(index).padStart(2, "0")}.txt`, content);

    const changes = await run(readChanges(STORAGE_DIR, checkout, UNCOMMITTED));

    expect(changes.files).toHaveLength(66);
    expect(changes.truncated).toBe(true);
    const last = changes.files.at(-1)!;
    expect(last).toMatchObject({ additions: 0, binary: false });
    expect(await run(readFileDiff(STORAGE_DIR, checkout, UNCOMMITTED, last.path))).toMatchObject({
      patch: null,
      patchOmitted: "tooLarge",
    });
  }, 60_000);
});
