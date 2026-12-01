/** Reads checkout identity without mutating Git or the working files. */
import { realpathSync, statSync } from "node:fs";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import { GitRemoteName } from "@hercule/protocol";
import { runGit, type GitEnv } from "./git";
import { describeRemoteMismatch, isSameRepository } from "./remote-match";
import type { RegisteredCheckout, RegisteredWorkspace } from "./registry";

/**
 * Returns the identity a Git directory is recorded with: its inode number.
 * Fails when the directory cannot be read.
 *
 * The device number is left out on purpose. macOS renumbers an APFS volume's
 * device at every boot, and so do Linux filesystems such as btrfs, NFS and
 * FUSE at every mount, so a recorded device number stops matching after a
 * reboot while nothing on disk changed. A repository deleted and cloned again
 * at the recorded path gets a new inode on the filesystems in use, which is
 * what the identity exists to catch. What the inode alone no longer catches is
 * another volume mounted at the same path whose Git directory happens to have
 * the same inode; the recorded path and remote are checked as well, and Node
 * offers no portable volume identifier that survives a reboot.
 *
 * The inode is read as a number, as older runners recorded it, so their
 * records still compare equal. Above 2^53 two inodes can round to one number;
 * a replacement would have to land on exactly such a neighbour to go unseen.
 */
export const readDirectoryIdentity = (directory: string): string => String(statSync(directory).ino);

/**
 * Logs that a recorded Git directory now has another inode, so a refusal the
 * user sees as "replaced" is explained in the runner's log.
 */
export const logReplacedGitDirectory = (
  directory: string,
  recorded: string | undefined,
  current: string,
): Effect.Effect<void> =>
  Effect.logWarning(
    `The Git directory ${directory} was replaced: its inode is ${current}, not ${recorded ?? "unrecorded"}`,
  );

/** Returns the normalized checkout root and common Git directory, or fails with a recovery action. */
export const inspectCheckoutIdentity = (
  path: string,
  remoteName: string,
  remote: string,
  env: GitEnv,
): Effect.Effect<
  { root: string; commonDirectory: string; commonDirectoryIdentity: string },
  Error
> =>
  Effect.gen(function* () {
    if (!Schema.is(GitRemoteName)(remoteName))
      return yield* Effect.fail(
        new Error("The selected remote name is invalid. Choose an existing Git remote."),
      );
    const chosen = yield* Effect.try({
      try: () => realpathSync(path),
      catch: () =>
        new Error(
          "The selected checkout path is unavailable. Restore it and attach the same path again.",
        ),
    });
    const root = yield* runGit(["-C", chosen, "rev-parse", "--show-toplevel"], { env });
    const common = yield* runGit(
      ["-C", chosen, "rev-parse", "--path-format=absolute", "--git-common-dir"],
      { env },
    );
    const configured = yield* runGit(
      ["-C", chosen, "config", "--get", `remote.${remoteName}.url`],
      {
        env,
      },
    );
    if (!root.ok || !common.ok)
      return yield* Effect.fail(
        new Error(
          "The selected path is not an available Git checkout. Restore the repository before attaching it.",
        ),
      );
    if (!configured.ok)
      return yield* Effect.fail(
        new Error(
          `The selected checkout has no remote named "${remoteName}". Choose an existing Git remote.`,
        ),
      );
    if (!(yield* isSameRepository(configured.stdout, remote, env, root.stdout)))
      return yield* Effect.fail(
        new Error(describeRemoteMismatch(remoteName, configured.stdout, remote)),
      );
    return yield* Effect.try({
      try: () => {
        const commonDirectory = realpathSync(common.stdout);
        return {
          root: realpathSync(root.stdout),
          commonDirectory,
          commonDirectoryIdentity: readDirectoryIdentity(commonDirectory),
        };
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    });
  });

/**
 * Reads a checkout's current Git remote URL, provided the checkout is still
 * the one recorded: same root, same Git directory. Returns `{ mismatch }`
 * with the reason when the checkout is unreadable or was replaced. Does not
 * compare the remote with the resource's repository; the caller does that.
 */
const readRecordedCheckoutRemote = (
  checkout: RegisteredCheckout,
  env: GitEnv,
): { remote: string } | { mismatch: string } => {
  try {
    const expectedRoot = checkout.canonicalRoot ?? realpathSync(checkout.path);
    const actualRoot = realpathSync(checkout.path);
    if (actualRoot !== expectedRoot)
      return { mismatch: `the path now resolves to ${actualRoot}, not ${expectedRoot}` };
    const inspect = (args: ReadonlyArray<string>): string | undefined => {
      const result = Bun.spawnSync(["git", "-C", checkout.path, ...args], {
        env: { ...env },
        stdout: "pipe",
        stderr: "pipe",
      });
      return result.exitCode === 0 ? result.stdout.toString().trim() : undefined;
    };
    const remoteName = checkout.remoteName ?? "origin";
    const root = inspect(["rev-parse", "--show-toplevel"]);
    const common = inspect(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    const remote = inspect(["config", "--get", `remote.${remoteName}.url`]);
    if (root === undefined || common === undefined)
      return { mismatch: "Git cannot read the path as a checkout" };
    if (remote === undefined) return { mismatch: `the checkout has no remote named ${remoteName}` };
    const actualCheckoutRoot = realpathSync(root);
    if (actualCheckoutRoot !== expectedRoot)
      return { mismatch: `the checkout root is now ${actualCheckoutRoot}, not ${expectedRoot}` };
    const directory = realpathSync(common);
    if (checkout.commonDirectory !== undefined && directory !== checkout.commonDirectory)
      return {
        mismatch: `the Git directory is now ${directory}, not ${checkout.commonDirectory}`,
      };
    const identity = readDirectoryIdentity(directory);
    if (
      checkout.commonDirectoryIdentity !== undefined &&
      identity !== checkout.commonDirectoryIdentity
    )
      return {
        mismatch: `the Git directory ${directory} was replaced: its inode is ${identity}, not ${checkout.commonDirectoryIdentity}`,
      };
    return { remote };
  } catch (error) {
    return { mismatch: error instanceof Error ? error.message : String(error) };
  }
};

/**
 * Checks every recorded checkout's current Git binding before admitting work
 * to its files. Returns false at the first checkout that no longer matches,
 * and logs a warning naming the workspace, the checkout and the reason, so an
 * unavailable workspace can be explained from the runner's log.
 */
export const hasExpectedCheckoutIdentity = (
  entry: RegisteredWorkspace,
  env: GitEnv,
): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    for (const checkout of entry.checkouts) {
      const read = readRecordedCheckoutRemote(checkout, env);
      const mismatch =
        "mismatch" in read
          ? read.mismatch
          : (yield* isSameRepository(read.remote, checkout.remote, env, checkout.path))
            ? undefined
            : `its remote ${checkout.remoteName ?? "origin"} now points at another repository`;
      if (mismatch !== undefined) {
        yield* Effect.logWarning(
          `Workspace ${entry.workspaceId} is unavailable: checkout ${checkout.path} no longer matches its record, because ${mismatch}`,
        );
        return false;
      }
    }
    return true;
  });
