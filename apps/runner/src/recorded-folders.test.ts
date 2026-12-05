/**
 * Tests the record of the folders harness adapters make. These tests check that:
 *
 * - a folder is made private, with a record that exists before it does, and
 *   removing it removes the record too;
 * - the sweep at runner start removes exactly the recorded folders, and leaves
 *   a folder with a matching name that the runner never recorded;
 * - a folder that cannot be removed is logged with its path and the reason,
 *   keeps its record for the next start, and does not stop the sweep;
 * - a record with no folder path in it is dropped.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  renameSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Logger } from "effect";
import type { FolderProblem } from "@hercule/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { makeFolderProblems } from "./folder-problems";
import { readReportedProblems, unobservedFolderProblems } from "./folder-problems.testing";
import { makeRecordedFolders, sweepRecordedFolders } from "./recorded-folders";

/** The credential socket of the daemon that makes the folders in these tests. Nobody listens at it. */
const OWNER = "/tmp/hercule-test-owner.sock";

/** Makes a file look two minutes old, as the empty record of a crash is by the next start. */
const ageFile = (path: string): void => {
  const longAgo = new Date(Date.now() - 2 * 60 * 1000);
  utimesSync(path, longAgo, longAgo);
};

const scratch: Array<string> = [];
const locked: Array<string> = [];
const listeners: Array<Server> = [];

afterEach(() => {
  for (const server of listeners.splice(0)) server.close();
  for (const folder of locked.splice(0)) chmodSync(folder, 0o700);
  for (const folder of scratch.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const createScratch = (): string => {
  const folder = mkdtempSync(join(tmpdir(), "hercule-recorded-folders-"));
  scratch.push(folder);
  return folder;
};

/**
 * Runs the sweep with a real tracker of folder problems, and returns what was
 * logged, each line with its level, and the problems the tracker holds.
 */
const sweepAndReadLog = async (
  recordsDir: string,
): Promise<{ log: ReadonlyArray<string>; problems: ReadonlyArray<FolderProblem> }> => {
  const lines: Array<string> = [];
  const logger = Logger.make<unknown, void>((options) => {
    lines.push(`${options.logLevel}: ${String(options.message)}`);
  });
  const problems = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const tracker = yield* makeFolderProblems();
        yield* sweepRecordedFolders(recordsDir, OWNER, tracker);
        return yield* readReportedProblems(tracker);
      }),
    ).pipe(Effect.provide(Logger.layer([logger]))),
  );
  return { log: lines, problems };
};

describe("making and removing a recorded folder", () => {
  it("makes a private folder and a record of it, and removes both together", () => {
    const root = createScratch();
    const recordsDir = join(root, "records");
    const folders = makeRecordedFolders(recordsDir, OWNER, unobservedFolderProblems);

    const folder = folders.make(root, "hercule-pi-agent-");

    expect(folder.startsWith(join(root, "hercule-pi-agent-"))).toBe(true);
    expect(statSync(folder).mode & 0o777).toBe(0o700);
    expect(readdirSync(recordsDir)).toHaveLength(1);

    folders.remove(folder);

    expect(existsSync(folder)).toBe(false);
    expect(readdirSync(recordsDir)).toEqual([]);
  });

  it("throws and keeps the record when a folder cannot be removed, reports it, and clears the report once it is removed", async () => {
    const root = createScratch();
    const recordsDir = join(root, "records");
    const lockedParent = join(root, "locked");
    mkdirSync(lockedParent);

    const held = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const problems = yield* makeFolderProblems();
          const folders = makeRecordedFolders(recordsDir, OWNER, problems);
          const folder = folders.make(lockedParent, "hercule-agy-");
          chmodSync(lockedParent, 0o500);
          locked.push(lockedParent);

          expect(() => folders.remove(folder)).toThrow();
          const whileStuck = (yield* readReportedProblems(problems)).map((problem) => problem.path);
          expect(readdirSync(recordsDir)).toHaveLength(1);

          chmodSync(lockedParent, 0o700);
          folders.remove(folder);
          expect(readdirSync(recordsDir)).toEqual([]);
          return { whileStuck, folder, after: yield* readReportedProblems(problems) };
        }),
      ),
    );

    expect(held.whileStuck).toEqual([held.folder]);
    expect(held.after).toEqual([]);
  });

  it("makes a different folder each time", () => {
    const root = createScratch();
    const folders = makeRecordedFolders(join(root, "records"), OWNER, unobservedFolderProblems);

    expect(folders.make(root, "x-")).not.toBe(folders.make(root, "x-"));
  });

  it("makes no folder when its record cannot be written", () => {
    const root = createScratch();
    const recordsDir = join(root, "records");
    mkdirSync(recordsDir);
    chmodSync(recordsDir, 0o500);
    locked.push(recordsDir);

    expect(() =>
      makeRecordedFolders(recordsDir, OWNER, unobservedFolderProblems).make(root, "hercule-x-"),
    ).toThrow();

    expect(readdirSync(root)).toEqual(["records"]);
  });

  it("leaves no record when the folder cannot be made", () => {
    const root = createScratch();
    const recordsDir = join(root, "records");

    expect(() =>
      makeRecordedFolders(recordsDir, OWNER, unobservedFolderProblems).make(
        join(root, "missing"),
        "x-",
      ),
    ).toThrow();

    expect(readdirSync(recordsDir)).toEqual([]);
  });
});

describe("the sweep at runner start", () => {
  it("removes the recorded folders and their records, and leaves a folder it never recorded", async () => {
    const root = createScratch();
    const recordsDir = join(root, "records");
    const folders = makeRecordedFolders(recordsDir, OWNER, unobservedFolderProblems);
    const first = folders.make(root, "hercule-agy-");
    const second = folders.make(root, "hercule-log-");
    writeFileSync(join(first, "note.txt"), "left by an agent's command");
    // Same name pattern, made by someone else: a process of another runner.
    const stranger = join(root, "hercule-agy-another-runners");
    mkdirSync(stranger);

    const { log } = await sweepAndReadLog(recordsDir);

    expect(existsSync(first)).toBe(false);
    expect(existsSync(second)).toBe(false);
    expect(existsSync(stranger)).toBe(true);
    expect(readdirSync(recordsDir)).toEqual([]);
    expect(log.toSorted()).toEqual(
      [
        `Info: removed the leftover folder ${first} of an earlier run`,
        `Info: removed the leftover folder ${second} of an earlier run`,
      ].toSorted(),
    );
  });

  it("does nothing when there is no record yet", async () => {
    const root = createScratch();

    expect((await sweepAndReadLog(join(root, "never-made"))).log).toEqual([]);
  });

  it("reports a folder it cannot remove with its path and reason, keeps its record, and goes on", async () => {
    const root = createScratch();
    const recordsDir = join(root, "records");
    const folders = makeRecordedFolders(recordsDir, OWNER, unobservedFolderProblems);
    // A folder in a parent that has no write permission: what a container
    // running as root leaves behind, without the test needing root.
    const lockedParent = join(root, "locked");
    mkdirSync(lockedParent);
    const blocked = folders.make(lockedParent, "hercule-agy-");
    chmodSync(lockedParent, 0o500);
    locked.push(lockedParent);
    const removable = folders.make(root, "hercule-agy-");

    const { log, problems } = await sweepAndReadLog(recordsDir);

    expect(existsSync(removable)).toBe(false);
    expect(existsSync(blocked)).toBe(true);
    expect(readdirSync(recordsDir)).toHaveLength(1);
    expect(problems.map((problem) => problem.path)).toEqual([blocked]);
    expect(problems[0]?.reason).toContain("EACCES");
    expect(log.filter((line) => line.startsWith("Warn:") && line.includes(blocked))).toHaveLength(
      1,
    );
  });

  it("drops a record that holds no folder path", async () => {
    const root = createScratch();
    const recordsDir = join(root, "records");
    mkdirSync(recordsDir);
    writeFileSync(join(recordsDir, "half-written"), "");
    ageFile(join(recordsDir, "half-written"));

    const { log } = await sweepAndReadLog(recordsDir);

    expect(readdirSync(recordsDir)).toEqual([]);
    expect(log).toHaveLength(1);
    expect(log[0]).toContain("does not name a folder this runner made");
  });

  it("leaves an empty record alone for a minute, because a daemon may be writing it", async () => {
    const root = createScratch();
    const recordsDir = join(root, "records");
    mkdirSync(recordsDir);
    writeFileSync(join(recordsDir, "being-written"), "");

    const { log } = await sweepAndReadLog(recordsDir);

    expect(readdirSync(recordsDir)).toEqual(["being-written"]);
    expect(log).toEqual([]);
  });

  it("never removes a path a record names when the record is not the runner's own", async () => {
    const root = createScratch();
    const recordsDir = join(root, "records");
    const home = join(root, "harness-home");
    mkdirSync(home);
    writeFileSync(join(home, "login.json"), "the account's login");
    const lookalike = join(root, "hercule-agy-abcdef");
    mkdirSync(lookalike);
    // A record in the right shape, named after the wrong thing: its file name
    // is not the hash of the path it holds.
    mkdirSync(recordsDir);
    writeFileSync(join(recordsDir, "planted"), JSON.stringify({ folder: home, owner: OWNER }));
    writeFileSync(
      join(recordsDir, "planted-lookalike"),
      JSON.stringify({ folder: lookalike, owner: OWNER }),
    );

    const { log } = await sweepAndReadLog(recordsDir);

    expect(existsSync(join(home, "login.json"))).toBe(true);
    expect(existsSync(lookalike)).toBe(true);
    expect(readdirSync(recordsDir)).toEqual([]);
    expect(log).toHaveLength(2);
  });

  it("does not stop the start when a record cannot be dropped", async () => {
    const root = createScratch();
    const recordsDir = join(root, "records");
    mkdirSync(recordsDir);
    writeFileSync(join(recordsDir, "half-written"), "");
    ageFile(join(recordsDir, "half-written"));
    chmodSync(recordsDir, 0o500);
    locked.push(recordsDir);

    const { log } = await sweepAndReadLog(recordsDir);

    expect(log).toHaveLength(1);
    expect(log[0]).toMatch(/^Warn: could not handle the record/);
  });
});

/** Starts a server that listens at `path`, as the credential socket of a running daemon does. */
const listenAt = (path: string): Promise<void> =>
  new Promise((resolve) => {
    const server = createServer();
    listeners.push(server);
    server.listen(path, resolve);
  });

describe("the sweep when another runner shares the Hercule Home", () => {
  it("keeps the folders of a runner that still listens, and removes those of one that does not", async () => {
    const root = createScratch();
    const recordsDir = join(root, "records");
    const liveSocket = join(root, "live.sock");
    const deadSocket = join(root, "dead.sock");
    const live = makeRecordedFolders(recordsDir, liveSocket, unobservedFolderProblems).make(
      root,
      "hercule-agy-",
    );
    const dead = makeRecordedFolders(recordsDir, deadSocket, unobservedFolderProblems).make(
      root,
      "hercule-agy-",
    );
    await listenAt(liveSocket);

    const { log } = await sweepAndReadLog(recordsDir);

    expect(existsSync(live)).toBe(true);
    expect(existsSync(dead)).toBe(false);
    expect(readdirSync(recordsDir)).toHaveLength(1);
    expect(log).toContain(
      `Info: kept the folder ${live}: the runner that made it may still run (its socket ${liveSocket} answers, or could not be checked)`,
    );
  });

  it("removes the folders of its own earlier run even though it listens at the same socket itself", async () => {
    const root = createScratch();
    const recordsDir = join(root, "records");
    const ownSocket = join(root, "own.sock");
    const folder = makeRecordedFolders(recordsDir, ownSocket, unobservedFolderProblems).make(
      root,
      "hercule-agy-",
    );
    // The daemon that sweeps has already bound its socket.
    await listenAt(ownSocket);

    await Effect.runPromise(sweepRecordedFolders(recordsDir, ownSocket, unobservedFolderProblems));

    expect(existsSync(folder)).toBe(false);
  });

  it("removes the folders of an owner whose socket file is left over with nobody behind it", async () => {
    const root = createScratch();
    const recordsDir = join(root, "records");
    const staleSocket = join(root, "stale.sock");
    // A path that exists but is not a socket anyone listens at.
    writeFileSync(staleSocket, "");
    const folder = makeRecordedFolders(recordsDir, staleSocket, unobservedFolderProblems).make(
      root,
      "hercule-agy-",
    );

    await sweepAndReadLog(recordsDir);

    expect(existsSync(folder)).toBe(false);
  });

  it("keeps the folders of an owner whose socket cannot be checked", async () => {
    const root = createScratch();
    const recordsDir = join(root, "records");
    // A socket in a folder the runner may not enter: the answer is "unknown", not "gone".
    const closedFolder = join(root, "closed");
    mkdirSync(closedFolder);
    const folder = makeRecordedFolders(
      recordsDir,
      join(closedFolder, "daemon.sock"),
      unobservedFolderProblems,
    ).make(root, "hercule-agy-");
    chmodSync(closedFolder, 0o000);
    locked.push(closedFolder);

    await sweepAndReadLog(recordsDir);

    expect(existsSync(folder)).toBe(true);
    expect(readdirSync(recordsDir)).toHaveLength(1);
  });

  it("finds the owner of a record after the Hercule Home was moved", async () => {
    const root = createScratch();
    const oldHome = join(root, "old-home");
    const newHome = join(root, "new-home");
    mkdirSync(oldHome);
    const folder = makeRecordedFolders(
      join(oldHome, "records"),
      join(oldHome, "live.sock"),
      unobservedFolderProblems,
    ).make(root, "hercule-agy-");
    await listenAt(join(oldHome, "live.sock"));
    // The daemon keeps running while its Home is renamed.
    renameSync(oldHome, newHome);

    await sweepAndReadLog(join(newHome, "records"));

    expect(existsSync(folder)).toBe(true);
  });
});
