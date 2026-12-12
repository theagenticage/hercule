import * as Effect from "effect/Effect";
/**
 * Tests the git helpers against real repositories.
 *
 * The assertions check what a user would find afterwards: an edit they had not
 * committed is still there, and a branch is still theirs.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { fetchRemote, runBoundedGit, switchBranch } from "./git";
import {
  addBranch,
  cloneUserCheckout,
  cleanTemporaries,
  createTemporaryDir,
  runGitOrThrow,
  makeRemote,
} from "./testing";

afterAll(cleanTemporaries);

const ENV: Record<string, string> = { PATH: process.env["PATH"] ?? "/usr/bin:/bin" };

describe("switching a checkout to a branch", () => {
  it("switches to the branch that was named", async () => {
    const remote = makeRemote();
    addBranch(remote, "release");
    const folder = cloneUserCheckout(remote);

    const outcome = await Effect.runPromise(switchBranch(folder, "release", ENV));

    expect(outcome.ok).toBe(true);
    expect(runGitOrThrow(folder, "rev-parse", "--abbrev-ref", "HEAD")).toBe("release");
  });

  it("fails on a name that is a file rather than a branch, and keeps the uncommitted edit to that file", async () => {
    const remote = makeRemote();
    const folder = cloneUserCheckout(remote);
    // The user's uncommitted work, in a file whose name could be read as a
    // branch: `git checkout README.md` would silently restore it from HEAD.
    writeFileSync(join(folder, "README.md"), "what the user was in the middle of\n");

    const outcome = await Effect.runPromise(switchBranch(folder, "README.md", ENV));

    expect(outcome.ok).toBe(false);
    expect(outcome.stderr).toContain("README.md");
    expect(readFileSync(join(folder, "README.md"), "utf8")).toBe(
      "what the user was in the middle of\n",
    );
  });
});

describe("running git with a bounded output", () => {
  it("keeps the output up to the cap, says it overflowed, and stops git", async () => {
    const folder = cloneUserCheckout(makeRemote());
    writeFileSync(join(folder, "big.txt"), "z".repeat(1024 * 1024));
    runGitOrThrow(folder, "add", ".");
    runGitOrThrow(folder, "commit", "-m", "big");

    const outcome = await Effect.runPromise(
      runBoundedGit(["-C", folder, "cat-file", "-p", "HEAD:big.txt"], {
        env: ENV,
        maxOutputBytes: 1000,
      }),
    );

    expect(outcome.overflowed).toBe(true);
    expect(outcome.stdout.byteLength).toBe(1000);
  });

  it("streams standard input and reads the whole output under the cap", async () => {
    const outcome = await Effect.runPromise(
      runBoundedGit(["hash-object", "--stdin"], {
        env: ENV,
        maxOutputBytes: 1000,
        writeInput: async (input) => {
          await input.write("hello\n");
          await input.flush();
        },
      }),
    );
    expect(outcome).toMatchObject({ exitCode: 0, overflowed: false });
    expect(new TextDecoder().decode(outcome.stdout)).toBe(
      "ce013625030ba8dba906f756967f9e9ca394464a\n",
    );
  });

  it("kills git and every process it started when it is interrupted", async () => {
    // A stand-in for git that starts a child and waits, as a slow git would.
    const bin = createTemporaryDir("hercule-hanging-git-");
    const pids = join(bin, "pids");
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\nsleep 30 &\necho $! >> "${pids}"\necho $$ >> "${pids}"\nwait\n`,
    );
    chmodSync(join(bin, "git"), 0o755);

    const outcome = await Effect.runPromise(
      Effect.timeoutOption(
        runBoundedGit(["status"], {
          env: { PATH: `${bin}:${process.env["PATH"] ?? ""}` },
          maxOutputBytes: 1000,
        }),
        "300 millis",
      ),
    );

    expect(outcome._tag).toBe("None");
    expect(existsSync(pids)).toBe(true);
    // A killed child whose parent died waits a moment to be reaped, and until
    // then it is a zombie: it runs no more, so it counts as gone.
    const isRunning = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
      } catch {
        return false;
      }
      const stat = existsSync(`/proc/${String(pid)}/stat`)
        ? readFileSync(`/proc/${String(pid)}/stat`, "utf8")
        : "";
      return !/\) Z /.test(stat);
    };
    const started = readFileSync(pids, "utf8").trim().split("\n").map(Number);
    await vi.waitFor(() => expect(started.filter(isRunning)).toEqual([]));
  });
});

describe("fetching a remote into a shared clone", () => {
  /**
   * A shared clone of a remote, and a stand-in for git that counts the
   * fetches and runs `onFetch` before each, with `$n` the fetch's number,
   * `$LOCK` the lock file of the clone's `origin/main` and `$REAL_GIT` the
   * real git.
   */
  const setUp = (onFetch = "") => {
    const remote = makeRemote();
    const clone = join(createTemporaryDir("hercule-shared-clone-"), "cache.git");
    runGitOrThrow(remote.work, "clone", "--bare", remote.url, clone);
    const lock = join(clone, "refs", "remotes", "origin", "main.lock");
    mkdirSync(join(clone, "refs", "remotes", "origin"), { recursive: true });
    const bin = createTemporaryDir("hercule-counting-git-");
    const fetches = join(bin, "fetches");
    writeFileSync(fetches, "");
    writeFileSync(
      join(bin, "git"),
      [
        "#!/bin/sh",
        `REAL_GIT="${Bun.which("git") ?? "git"}"`,
        `LOCK="${lock}"`,
        'if [ "$3" = fetch ]; then',
        `  echo fetch >> "${fetches}"`,
        `  n=$(wc -l < "${fetches}")`,
        onFetch,
        "fi",
        'exec "$REAL_GIT" "$@"',
      ].join("\n"),
    );
    chmodSync(join(bin, "git"), 0o755);
    return {
      remote,
      clone,
      lock,
      fetch: () =>
        Effect.runPromise(
          fetchRemote(clone, "origin", remote.url, {
            PATH: `${bin}:${process.env["PATH"] ?? ""}`,
          }),
        ),
      fetchCount: () => readFileSync(fetches, "utf8").split("\n").filter(Boolean).length,
    };
  };

  it("fetches once when nothing else is fetching", async () => {
    const shared = setUp();

    expect(await shared.fetch()).toBe("main");

    expect(shared.fetchCount()).toBe(1);
    expect(runGitOrThrow(shared.clone, "rev-parse", "refs/remotes/origin/main")).toBe(
      runGitOrThrow(shared.remote.work, "rev-parse", "HEAD"),
    );
  });

  it.each([
    [
      "another fetch held the ref's lock",
      // Real git, failing on a lock another process holds for its whole run.
      `  if [ "$n" = 1 ]; then touch "$LOCK"; "$REAL_GIT" "$@"; code=$?; rm -f "$LOCK"; exit $code; fi`,
    ],
    [
      "another fetch moved the ref under it",
      // The error #693 reported, which only a race of two real fetches gives.
      `  if [ "$n" = 1 ]; then echo "error: cannot lock ref 'refs/remotes/origin/main': is at 0556734949e08ccb25da343a97bf364240572e09 but expected d09e0b9fec9f2b9080723241bcdd92878b7c3e71" >&2; exit 1; fi`,
    ],
  ])("fetches a second time when %s, and the branch arrives", async (_, onFetch) => {
    const shared = setUp(onFetch);
    const pushed = addBranch(shared.remote, "feat/moved");

    expect(await shared.fetch()).toBe("main");

    expect(shared.fetchCount()).toBe(2);
    expect(runGitOrThrow(shared.clone, "rev-parse", "refs/remotes/origin/feat/moved")).toBe(pushed);
  });

  it("gives up after three fetches while another process keeps the lock, and says so", async () => {
    const shared = setUp();
    writeFileSync(shared.lock, "");

    await expect(shared.fetch()).rejects.toThrow(
      /kept losing a ref lock to another git process.*cannot lock ref 'refs\/remotes\/origin\/main'/s,
    );
    expect(shared.fetchCount()).toBe(3);
  });

  it("fails after one fetch on any other failure, with git's error", async () => {
    const shared = setUp();
    rmSync(shared.remote.path, { recursive: true });

    await expect(shared.fetch()).rejects.toThrow(
      /Check the repository Connection.*does not appear to be a git repository/s,
    );
    expect(shared.fetchCount()).toBe(1);
  });
});
