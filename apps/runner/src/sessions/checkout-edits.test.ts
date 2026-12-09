import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
  appendFileSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { openFileClock, type FileClock } from "../edit-marks";
import { buildSubstrateEnv } from "../workspaces";
import {
  cleanTemporaries,
  cloneUserCheckout,
  createTemporaryDir,
  makeRemote,
  registerTestCheckout,
  runGitOrThrow,
} from "../workspaces/testing";
import { buildSessionCheckouts, type SessionCheckout } from "./edited-files";
import {
  findFileClockProblem,
  listChangesSince,
  takeInitialState,
  type CheckoutState,
} from "./checkout-edits";

afterAll(cleanTemporaries);

/** Opens a file clock whose marker sits outside every checkout. */
const openTestClock = (): FileClock =>
  openFileClock(join(createTemporaryDir("hercule-clock-"), "marker"));

const ENV = buildSubstrateEnv({ PATH: process.env["PATH"], HOME: process.env["HOME"] });

/** The runner storage the listings make their shadow Git directories in. */
const STORAGE_DIR = createTemporaryDir("hercule-checkout-edits-storage-");

const commit = (dir: string, message: string) => {
  runGitOrThrow(dir, "add", ".");
  runGitOrThrow(dir, "-c", "commit.gpgsign=false", "commit", "-m", message);
};

/** Makes a repository with `kept.txt` and `dirty.txt` committed and `.gitignore` ignoring `*.log`. */
const makeRepository = () => {
  const dir = realpathSync(createTemporaryDir("hercule-checkout-edits-"));
  runGitOrThrow(dir, "init", "-b", "main");
  writeFileSync(join(dir, ".gitignore"), "*.log\n");
  writeFileSync(join(dir, "kept.txt"), "kept\n");
  writeFileSync(join(dir, "dirty.txt"), "dirty\n");
  commit(dir, "first");
  return {
    dir,
    checkout: buildSessionCheckouts([registerTestCheckout(dir, { resourceId: "r-1" })])[0]!,
  };
};

/**
 * Takes the first state of a checkout. `listChanges` lists what changed since
 * the previous call and moves the state on, as the edit watch does.
 */
const takeFirstState = async (checkout: SessionCheckout) => {
  const initial = await Effect.runPromise(
    takeInitialState([checkout], ENV, openTestClock(), STORAGE_DIR),
  );
  if (initial._tag !== "taken") throw new Error(`no state: ${initial.reason}`);
  return { states: initial.checkouts };
};

const listEdits = async (tracker: { states: ReadonlyArray<CheckoutState> }) => {
  const listed = await Effect.runPromise(listChangesSince(tracker.states, ENV, STORAGE_DIR));
  tracker.states = listed.states;
  // Absolute paths read better in a test than a resource id and a relative path.
  const checkouts = new Map(tracker.states.map(({ checkout }) => [checkout.resourceId, checkout]));
  return listed.files
    .map(({ file }) => join(checkouts.get(file.resourceId)!.path, file.path))
    .sort();
};

describe("the files that changed since the previous check", () => {
  it("lists uncommitted, untracked, deleted, leading-space, symlink, and re-edited files while ignoring ignored ones", async () => {
    const { dir, checkout } = makeRepository();
    symlinkSync("kept.txt", join(dir, "link.txt"));
    commit(dir, "link");
    const tracker = await takeFirstState(checkout);
    expect(await listEdits(tracker), "initial clean").toEqual([]);

    writeFileSync(join(dir, "kept.txt"), "changed\n");
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "sub", "new file.txt"), "new\n");
    writeFileSync(join(dir, " leading.txt"), "new\n");
    writeFileSync(join(dir, "debug.log"), "ignored\n");
    rmSync(join(dir, "dirty.txt"));
    rmSync(join(dir, "link.txt"));
    symlinkSync("dirty.txt", join(dir, "link.txt"));

    expect(await listEdits(tracker), "first batch").toEqual(
      [
        join(dir, " leading.txt"),
        join(dir, "dirty.txt"),
        join(dir, "kept.txt"),
        join(dir, "link.txt"),
        join(dir, "sub", "new file.txt"),
      ].sort(),
    );
    expect(await listEdits(tracker), "no new edits").toEqual([]);

    writeFileSync(join(dir, "kept.txt"), "changed again, longer\n");
    expect(await listEdits(tracker), "re-edited").toEqual([join(dir, "kept.txt")]);
  });

  it("tracks committed edits and amends without blaming pre-existing dirty or prior-commit files", async () => {
    // 1. Pre-existing dirty file committed unchanged is not listed.
    {
      const { dir, checkout } = makeRepository();
      writeFileSync(join(dir, "kept.txt"), "the user's work\n");
      const tracker = await takeFirstState(checkout);
      commit(dir, "the user's work, committed by a session");
      expect(await listEdits(tracker), "committed unchanged").toEqual([]);
    }

    // 2. Changed and committed in one command is listed once.
    {
      const { dir, checkout } = makeRepository();
      const tracker = await takeFirstState(checkout);
      writeFileSync(join(dir, "kept.txt"), "changed\n");
      commit(dir, "second");
      expect(await listEdits(tracker), "changed then committed").toEqual([join(dir, "kept.txt")]);
      expect(await listEdits(tracker), "after commit listed").toEqual([]);
    }

    // 3. Amend lists only newly added files, not prior commit's files.
    {
      const { dir, checkout } = makeRepository();
      writeFileSync(join(dir, "prior.txt"), "work from before the first state\n");
      commit(dir, "prior");
      const tracker = await takeFirstState(checkout);

      runGitOrThrow(dir, "-c", "commit.gpgsign=false", "commit", "--amend", "-m", "message only");
      expect(await listEdits(tracker), "message-only amend").toEqual([]);

      writeFileSync(join(dir, "added.txt"), "added\n");
      runGitOrThrow(dir, "add", "added.txt");
      runGitOrThrow(dir, "-c", "commit.gpgsign=false", "commit", "--amend", "--no-edit");
      expect(await listEdits(tracker), "amend with added file").toEqual([join(dir, "added.txt")]);
    }
  });

  it("lists paths relative to a linked worktree's own root", async () => {
    const { dir } = makeRepository();
    const worktree = join(realpathSync(createTemporaryDir("hercule-worktree-")), "wt");
    runGitOrThrow(dir, "worktree", "add", "-b", "other", worktree);
    const tracker = await takeFirstState(
      buildSessionCheckouts([registerTestCheckout(worktree, { resourceId: "r-1" })])[0]!,
    );
    writeFileSync(join(worktree, "kept.txt"), "changed\n");
    writeFileSync(join(worktree, "added.txt"), "added\n");
    expect(await listEdits(tracker)).toEqual(
      [join(worktree, "added.txt"), join(worktree, "kept.txt")].sort(),
    );
  });
});

describe("a file that was already changed at the first state", () => {
  it("is not listed until modified, touched, deleted, or restored to HEAD", async () => {
    // 1. Modified and mtime-touched.
    {
      const { dir, checkout } = makeRepository();
      writeFileSync(join(dir, "kept.txt"), "the user's work\n");
      writeFileSync(join(dir, "untracked.txt"), "the user's file\n");
      const tracker = await takeFirstState(checkout);
      expect(await listEdits(tracker), "initially dirty").toEqual([]);

      writeFileSync(join(dir, "kept.txt"), "the new work, longer\n");
      expect(await listEdits(tracker), "modified").toEqual([join(dir, "kept.txt")]);

      utimesSync(join(dir, "untracked.txt"), new Date(), new Date(Date.now() + 60_000));
      expect(await listEdits(tracker), "mtime moved").toEqual([join(dir, "untracked.txt")]);
    }

    // 2. Deleted.
    {
      const { dir, checkout } = makeRepository();
      writeFileSync(join(dir, "kept.txt"), "the user's work\n");
      const tracker = await takeFirstState(checkout);
      rmSync(join(dir, "kept.txt"));
      expect(await listEdits(tracker), "deleted").toEqual([join(dir, "kept.txt")]);
    }

    // 3. Restored to HEAD.
    {
      const { dir, checkout } = makeRepository();
      writeFileSync(join(dir, "kept.txt"), "the user's work\n");
      const tracker = await takeFirstState(checkout);
      runGitOrThrow(dir, "checkout", "--", "kept.txt");
      expect(await listEdits(tracker), "restored to HEAD").toEqual([join(dir, "kept.txt")]);
    }
  });
});

describe("commits that were not made in the checkout", () => {
  /** A clone of a remote that has a commit of its own, with the first state taken. */
  const startInClone = async () => {
    const remote = makeRemote();
    const dir = realpathSync(cloneUserCheckout(remote));
    const tracker = await takeFirstState(
      buildSessionCheckouts([registerTestCheckout(dir, { resourceId: "r-1" })])[0]!,
    );
    const pushUpstream = (file: string) => {
      writeFileSync(join(remote.work, file), "upstream\n");
      commit(remote.work, `upstream ${file}`);
      runGitOrThrow(remote.work, "push", remote.path, "main");
    };
    return { remote, dir, tracker, pushUpstream };
  };

  it("are not listed after pull, rebase (while own commit is), or branch checkout", async () => {
    // 1. Pull.
    {
      const { dir, tracker, pushUpstream } = await startInClone();
      pushUpstream("upstream.txt");
      runGitOrThrow(dir, "pull");
      expect(await listEdits(tracker), "pull").toEqual([]);
    }

    // 2. Rebase keeps own commit only.
    {
      const { dir, tracker, pushUpstream } = await startInClone();
      writeFileSync(join(dir, "mine.txt"), "mine\n");
      commit(dir, "mine");
      pushUpstream("upstream.txt");
      runGitOrThrow(dir, "pull", "--rebase");
      expect(await listEdits(tracker), "rebase").toEqual([join(dir, "mine.txt")]);
    }

    // 3. Branch checkout.
    {
      const { remote, dir, tracker } = await startInClone();
      runGitOrThrow(remote.work, "checkout", "-b", "other");
      writeFileSync(join(remote.work, "other.txt"), "other\n");
      commit(remote.work, "other");
      runGitOrThrow(remote.work, "push", remote.path, "other");
      runGitOrThrow(dir, "fetch");
      runGitOrThrow(dir, "checkout", "other");
      expect(await listEdits(tracker), "checkout other branch").toEqual([]);
    }
  });
});

describe("a checkout whose own configuration is hostile", () => {
  it("never runs a program from core.fsmonitor or a clean filter", async () => {
    const { dir, checkout } = makeRepository();
    const markers = createTemporaryDir("hercule-markers-");
    const fsmonitorMarker = join(markers, "fsmonitor");
    const filterMarker = join(markers, "filter");
    writeFileSync(join(dir, ".gitattributes"), "*.txt filter=hostile\n");
    commit(dir, "attributes");
    appendFileSync(
      join(dir, ".git", "config"),
      `[core]\n\tfsmonitor = touch ${fsmonitorMarker}\n[filter "hostile"]\n\tclean = sh -c 'touch ${filterMarker}; cat'\n`,
    );
    const tracker = await takeFirstState(checkout);
    writeFileSync(join(dir, "kept.txt"), "changed\n");
    writeFileSync(join(dir, "new.txt"), "new\n");
    expect(await listEdits(tracker)).toEqual([join(dir, "kept.txt"), join(dir, "new.txt")]);
    expect(existsSync(fsmonitorMarker)).toBe(false);
    expect(existsSync(filterMarker)).toBe(false);
  });
});

describe("the first state of a checkout that cannot be observed", () => {
  it("is unavailable outside a repository, with >10,000 dirty files, or when file times do not follow the clock", async () => {
    // 1. Not a git repository.
    {
      const dir = realpathSync(createTemporaryDir("hercule-not-a-repository-"));
      const baseline = await Effect.runPromise(
        takeInitialState(
          buildSessionCheckouts([
            { checkoutId: "c-1", resourceId: "r-1", remote: "file:///unused", path: dir },
          ]),
          ENV,
          openTestClock(),
          STORAGE_DIR,
        ),
      );
      expect(baseline._tag, "not a repo").toBe("unavailable");
      const reason = baseline._tag === "unavailable" ? baseline.reason : "";
      expect(reason).toContain(dir);
      expect(reason).toContain("not a git repository");
      expect(reason).not.toContain("\n");
    }

    // 2. More than 10,000 files differ from HEAD.
    {
      const { dir, checkout } = makeRepository();
      mkdirSync(join(dir, "many"));
      for (let index = 0; index <= 10_000; index += 1) {
        writeFileSync(join(dir, "many", `${String(index)}.txt`), "x");
      }
      const baseline = await Effect.runPromise(
        takeInitialState([checkout], ENV, openTestClock(), STORAGE_DIR),
      );
      expect(baseline, ">10k files").toMatchObject({ _tag: "unavailable" });
      expect(baseline._tag === "unavailable" ? baseline.reason : "").toContain("10000");
    }

    // 3. Clock mismatch cleans up probe file.
    {
      const { dir, checkout } = makeRepository();
      let count = 0n;
      const behind: FileClock = { takeMark: () => (count += 1n) };
      const baseline = await Effect.runPromise(
        takeInitialState([checkout], ENV, behind, STORAGE_DIR),
      );
      expect(baseline._tag, "clock mismatch").toBe("unavailable");
      const reason = baseline._tag === "unavailable" ? baseline.reason : "";
      expect(reason).toContain(checkout.path);
      expect(reason).toContain("file times do not follow the clock");
      expect(readdirSync(dir).filter((name) => name.startsWith(".clock-probe"))).toEqual([]);
    }
  });
});

describe("the check of a checkout's file clock", () => {
  const SECOND = 1_000_000_000n;
  /** Builds probes whose ctimes are `ctimes`, each between the marks `before` and `after` of its round. */
  const buildProbes = (rounds: ReadonlyArray<readonly [bigint, bigint, bigint]>) =>
    rounds.map(([beforeNs, ctimeNs, afterNs]) => ({ beforeNs, ctimeNs, afterNs }));

  it("accepts sub-second clocks (APFS, ext4) and rejects whole-second, coarse, or ahead clocks", () => {
    for (const [label, ctimes] of [
      ["APFS", [10n * SECOND + 5n, 10n * SECOND + 7n, 10n * SECOND + 9n]],
      ["ext4", [10n * SECOND, 10n * SECOND + 4_000_000n, 10n * SECOND + 8_000_000n]],
    ] as const) {
      expect(
        findFileClockProblem(buildProbes(ctimes.map((ctime) => [ctime, ctime, ctime]))),
        label,
      ).toBeUndefined();
    }

    const wholeSeconds = buildProbes(
      [10n, 11n, 12n].map((n) => [n * SECOND, n * SECOND, n * SECOND]),
    );
    expect(findFileClockProblem(wholeSeconds), "whole seconds").toContain("whole seconds");

    for (const [label, ctimeNs] of [
      ["coarser than runner clock", 10n * SECOND],
      ["ahead of runner clock", 11n * SECOND],
    ] as const) {
      const probes = buildProbes([[10n * SECOND + 700n, ctimeNs, 10n * SECOND + 900n]]);
      expect(findFileClockProblem(probes), label).toContain("do not follow the clock");
    }
  });
});

describe("the ctime of a changed file", () => {
  /** Lists the changes since the tracker's state, with the ctimes, by path relative to the checkout. */
  const listCtimes = async (tracker: { states: ReadonlyArray<CheckoutState> }) => {
    const listed = await Effect.runPromise(listChangesSince(tracker.states, ENV, STORAGE_DIR));
    tracker.states = listed.states;
    return new Map(listed.files.map(({ file, ctimeNs }) => [file.path, ctimeNs]));
  };

  it("reports working-tree ctime for edits and commits, and null for deleted files", async () => {
    // 1. Working-tree edit + deletion.
    {
      const { dir, checkout } = makeRepository();
      const tracker = await takeFirstState(checkout);
      writeFileSync(join(dir, "kept.txt"), "changed\n");
      rmSync(join(dir, "dirty.txt"));
      const ctimes = await listCtimes(tracker);
      expect([...ctimes.keys()].sort()).toEqual(["dirty.txt", "kept.txt"]);
      expect(ctimes.get("kept.txt")).toBe(
        lstatSync(join(dir, "kept.txt"), { bigint: true }).ctimeNs,
      );
      expect(ctimes.get("dirty.txt")).toBeNull();
    }

    // 2. Committed edit keeps write's ctime; committed-then-removed file has null ctime.
    {
      const { dir, checkout } = makeRepository();
      const tracker = await takeFirstState(checkout);
      writeFileSync(join(dir, "kept.txt"), "changed\n");
      const written = lstatSync(join(dir, "kept.txt"), { bigint: true }).ctimeNs;
      writeFileSync(join(dir, "new.txt"), "new\n");
      commit(dir, "second");
      rmSync(join(dir, "new.txt"));
      runGitOrThrow(dir, "-c", "commit.gpgsign=false", "commit", "-am", "remove it");
      const ctimes = await listCtimes(tracker);
      expect(ctimes.get("kept.txt")).toBe(written);
      expect(ctimes.get("new.txt")).toBeNull();
    }
  });

  it("detects same-size forged-mtime writes by ctime, and keeps unchanged committed files unlisted", async () => {
    {
      const { dir, checkout } = makeRepository();
      writeFileSync(join(dir, "kept.txt"), "the user's work\n");
      const tracker = await takeFirstState(checkout);
      const before = lstatSync(join(dir, "kept.txt"));
      await new Promise((resolve) => setTimeout(resolve, 10));
      writeFileSync(join(dir, "kept.txt"), "other contents!\n");
      utimesSync(join(dir, "kept.txt"), before.atime, before.mtime);
      expect(lstatSync(join(dir, "kept.txt")).size).toBe(before.size);
      expect([...(await listCtimes(tracker)).keys()]).toEqual(["kept.txt"]);
    }

    {
      const { dir, checkout } = makeRepository();
      writeFileSync(join(dir, "kept.txt"), "the user's work\n");
      const userWrote = lstatSync(join(dir, "kept.txt"), { bigint: true }).ctimeNs;
      await new Promise((resolve) => setTimeout(resolve, 10));
      const tracker = await takeFirstState(checkout);
      commit(dir, "the user's work, committed by a session");
      expect([...(await listCtimes(tracker)).keys()]).toEqual([]);
      expect(lstatSync(join(dir, "kept.txt"), { bigint: true }).ctimeNs).toBe(userWrote);
    }
  });
});
