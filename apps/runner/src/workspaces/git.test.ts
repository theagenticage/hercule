import * as Effect from "effect/Effect";
/**
 * Tests the git helpers against real repositories.
 *
 * The assertions check what a user would find afterwards: an edit they had not
 * committed is still there, and a branch is still theirs.
 */
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { runBoundedGit, switchBranch } from "./git";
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
