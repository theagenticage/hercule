/**
 * Removes the checkouts of a workspace. This is the only part of removal that
 * knows Git: a checkout is a worktree of a repository, and removing it
 * unregisters the worktree there, so the repository keeps no record of a
 * folder that is gone. The workspace's own removal (`dispose.ts`) deletes
 * what is left of its folder afterwards.
 */
import { existsSync, realpathSync } from "node:fs";
import { relative, resolve } from "node:path";
import * as Effect from "effect/Effect";
import { buildCacheDir, removeWorktree, runGit } from "./git";
import {
  hasExpectedCheckoutIdentity,
  logReplacedGitDirectory,
  readDirectoryIdentity,
} from "./identity";
import { observeWorkspace } from "./inspection";
import {
  isInsideDirectory,
  makeDirectoriesWritable,
  normalizeError,
  validateManagedPath,
} from "./managed-paths";
import type { RegisteredCheckout, RegisteredWorkspace } from "./registry";
import type { Substrate } from "./substrate";

/** The steps that remove every checkout of one workspace. */
export interface CheckoutRemovals {
  /**
   * One warning for each checkout whose worktree was not unregistered from its
   * Git repository. This is not empty only when changes are discarded: such a
   * checkout is skipped by the steps below, and its folder is deleted with the
   * workspace. The steps add to it as they run, so read it after they end.
   */
  readonly warnings: ReadonlyArray<string>;
  /** Runs `work` while holding the coordination of every repository the checkouts belong to. */
  readonly coordinate: <A>(work: Effect.Effect<A, Error>) => Effect.Effect<A, Error>;
  /**
   * Checks that every checkout is still the one the workspace recorded. Unless
   * changes are discarded, it also refuses a checkout that holds tracked,
   * untracked or ignored files. When changes are discarded, a checkout that is
   * no longer the one recorded is skipped with a warning instead. Changes
   * nothing. Run inside `coordinate`.
   */
  readonly preflight: Effect.Effect<void, Error>;
  /**
   * Removes each checkout and unregisters its worktree, calling `onRemoved`
   * with the path of every checkout once it is gone. Fails at the first
   * checkout it cannot remove; the ones already removed stay removed. When
   * changes are discarded, it first makes the checkout's folders writable, and
   * a checkout Git still will not remove is skipped with a warning instead.
   * Run inside `coordinate`.
   */
  readonly removeAll: (onRemoved: (path: string) => void) => Effect.Effect<void, Error>;
}

const checkWorkingFiles = (
  substrate: Substrate,
  checkout: RegisteredCheckout,
): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    if (!existsSync(checkout.path)) return;
    const status = yield* runGit(
      [
        "-C",
        checkout.path,
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=all",
        "--ignored=matching",
      ],
      { env: { ...substrate.gitEnv, GIT_OPTIONAL_LOCKS: "0" } },
    );
    if (!status.ok)
      return yield* Effect.fail(
        new Error(
          `Cannot inspect remaining checkout files. Restore its Git repository before disposal: ${status.stderr}`,
        ),
      );
    if (status.stdout.length > 0)
      return yield* Effect.fail(
        new Error(
          "Tracked changes, untracked files or ignored files remain. Preserve those files or explicitly choose discard changes.",
        ),
      );
  });

/** The recorded repository of a checkout no longer exists on disk. */
class RepositoryMissing extends Error {}

/**
 * Finds the repository a checkout belongs to, with its symbolic links
 * resolved. Fails with `RepositoryMissing` when the repository's path is known
 * and nothing is there any more. Any other failure, such as Git not being able
 * to say where the repository is, means the repository is unknown, not gone.
 */
const findCheckoutRepository = (
  substrate: Substrate,
  checkout: RegisteredCheckout,
): Effect.Effect<string, Error> =>
  Effect.gen(function* () {
    let common = checkout.commonDirectory;
    if (common === undefined && existsSync(checkout.path)) {
      const found = yield* runGit(
        ["-C", checkout.path, "rev-parse", "--path-format=absolute", "--git-common-dir"],
        { env: substrate.gitEnv },
      );
      if (!found.ok)
        return yield* Effect.fail(
          new Error(
            "The recorded checkout Git repository is unavailable. Restore it before disposal.",
          ),
        );
      common = found.stdout;
    }
    common ??= buildCacheDir(substrate.storageDir, checkout.resourceId);
    const source = common;
    return yield* Effect.try({
      try: () => realpathSync(source),
      catch: (error) =>
        (error as NodeJS.ErrnoException).code === "ENOENT"
          ? new RepositoryMissing(normalizeError(error).message)
          : normalizeError(error),
    });
  });

/**
 * Finds the Git repository of every checkout and returns the steps that remove
 * the checkouts. Fails when a repository lies inside the workspace being
 * removed, since removing the workspace would destroy it, and, unless changes
 * are discarded, when a repository cannot be found. `canonicalRoot` is the
 * workspace root with its symbolic links resolved.
 *
 * When changes are discarded, no Git check refuses the removal: the workspace
 * and everything in it are going, and its folder is deleted whatever Git says
 * (spec 03 section 6.9). A checkout that fails a check is only skipped, so
 * its worktree is not unregistered, and a warning says so.
 */
export const planCheckoutRemovals = (
  substrate: Substrate,
  entry: RegisteredWorkspace,
  canonicalRoot: string,
  discardChanges: boolean,
): Effect.Effect<CheckoutRemovals, Error> =>
  Effect.gen(function* () {
    const sources = new Map<string, string>();
    const warnings: Array<string> = [];
    /**
     * Fails with `refusal`, or, when changes are discarded, skips the checkout
     * and warns that `what`, so its worktree stays registered.
     */
    const refuse = (
      checkout: RegisteredCheckout,
      refusal: Error,
      what: string,
    ): Effect.Effect<void, Error> =>
      discardChanges
        ? Effect.sync(() => {
            sources.delete(checkout.checkoutId);
            warnings.push(
              `${what}, so its worktree was not unregistered there. Its folder was deleted anyway.`,
            );
          })
        : Effect.fail(refusal);
    for (const checkout of entry.checkouts) {
      const canonical = yield* findCheckoutRepository(substrate, checkout).pipe(
        Effect.catch((error) => (discardChanges ? Effect.succeed(error) : Effect.fail(error))),
      );
      if (canonical instanceof Error) {
        yield* refuse(
          checkout,
          canonical,
          `The Git repository of the checkout at ${checkout.path} could not be ${canonical instanceof RepositoryMissing ? "found" : "determined"}`,
        );
        continue;
      }
      if (
        canonical ===
          (yield* Effect.try({
            try: () => realpathSync(substrate.storageDir),
            catch: normalizeError,
          })) ||
        canonical === canonicalRoot ||
        isInsideDirectory(canonicalRoot, canonical)
      )
        return yield* Effect.fail(
          new Error(
            "This workspace contains its source Git repository. Preserve the standalone main repository; it cannot be discarded.",
          ),
        );
      sources.set(checkout.checkoutId, canonical);
    }
    const keys = [...new Set(sources.values())].sort();
    const coordinate = <A>(work: Effect.Effect<A, Error>): Effect.Effect<A, Error> => {
      const lock = (at: number): Effect.Effect<A, Error> =>
        at === keys.length
          ? work
          : substrate.coordinateRepository(`git:${keys[at]!}`, lock(at + 1));
      return lock(0);
    };
    const preflight = Effect.gen(function* () {
      for (const checkout of entry.checkouts) {
        const common = sources.get(checkout.checkoutId);
        if (common === undefined) continue;
        const identity = yield* Effect.try({
          try: () => readDirectoryIdentity(common),
          catch: normalizeError,
        });
        if (
          checkout.commonDirectoryIdentity !== undefined &&
          checkout.commonDirectoryIdentity !== identity
        ) {
          yield* logReplacedGitDirectory(common, checkout.commonDirectoryIdentity, identity);
          yield* refuse(
            checkout,
            new Error(
              "The recorded source Git repository was replaced. Restore the original repository before disposal.",
            ),
            `The Git repository of the checkout at ${checkout.path} was replaced`,
          );
          continue;
        }
        if (
          existsSync(checkout.path) &&
          !(yield* hasExpectedCheckoutIdentity(
            { ...entry, root: checkout.path, checkouts: [checkout] },
            substrate.gitEnv,
          ))
        ) {
          yield* refuse(
            checkout,
            new Error(
              "The recorded checkout Git binding changed. Preserve its files and restore the original repository before disposal.",
            ),
            `The checkout at ${checkout.path} no longer matches its recorded Git repository and remote`,
          );
          continue;
        }
        if (!discardChanges) yield* checkWorkingFiles(substrate, checkout);
      }
    });
    const removeCheckout = (
      checkout: RegisteredCheckout,
      onRemoved: (path: string) => void,
    ): Effect.Effect<void, Error> =>
      Effect.gen(function* () {
        const common = sources.get(checkout.checkoutId);
        if (common === undefined) return;
        const listed = yield* runGit(["-C", common, "worktree", "list", "--porcelain", "-z"], {
          env: substrate.gitEnv,
        });
        if (!listed.ok)
          return yield* refuse(
            checkout,
            new Error(`Cannot inspect the recorded worktree registration: ${listed.stderr}`),
            `Git could not list the worktrees of the repository of the checkout at ${checkout.path} (${listed.stderr})`,
          );
        const canonicalCheckoutRoot =
          checkout.canonicalRoot ??
          (yield* Effect.try({
            try: () =>
              resolve(
                realpathSync(substrate.storageDir),
                relative(resolve(substrate.storageDir), resolve(checkout.path)),
              ),
            catch: normalizeError,
          }));
        const registered = listed.stdout.split("\0").includes(`worktree ${canonicalCheckoutRoot}`);
        if (existsSync(checkout.path) || registered) {
          yield* validateManagedPath(substrate, checkout.path);
          if (
            existsSync(checkout.path) &&
            !(yield* hasExpectedCheckoutIdentity(
              { ...entry, root: checkout.path, checkouts: [checkout] },
              substrate.gitEnv,
            ))
          )
            return yield* refuse(
              checkout,
              new Error(
                "The checkout changed after preflight. Preserve the remaining files and restore its original Git binding.",
              ),
              `The checkout at ${checkout.path} changed while it was being removed`,
            );
          if (!discardChanges) yield* checkWorkingFiles(substrate, checkout);
          // Git cannot delete what a read-only folder holds, such as a Go module
          // cache, and stops half way. The workspace goes whole, so its folders
          // may change first.
          if (discardChanges) makeDirectoriesWritable(checkout.path);
          const result = yield* removeWorktree(
            common,
            checkout.path,
            substrate.gitEnv,
            discardChanges,
          );
          if (!result.ok)
            return yield* refuse(
              checkout,
              new Error(
                `Git refused to remove the checkout: ${result.stderr}. Preserve its files before retrying disposal.`,
              ),
              `Git refused to remove the checkout at ${checkout.path} (${result.stderr})`,
            );
          onRemoved(checkout.path);
        }
      });
    const removeAll = (onRemoved: (path: string) => void): Effect.Effect<void, Error> =>
      Effect.gen(function* () {
        for (const checkout of entry.checkouts) yield* removeCheckout(checkout, onRemoved);
      });
    return { warnings, coordinate, preflight, removeAll };
  });

/**
 * Reads the facts of a workspace whose removal failed, for the failure report:
 * its checkouts' branches and whether the recorded checkouts are all still
 * there with their Git binding. `available` is false for a workspace the
 * runner holds no record of.
 */
export const observeCheckoutsAfterFailedRemoval = (
  substrate: Substrate,
  entry: RegisteredWorkspace | undefined,
) =>
  Effect.gen(function* () {
    if (entry === undefined) return { available: false };
    const observation = yield* observeWorkspace(entry, substrate.gitEnv, substrate.storageDir);
    return { ...observation, available: observation.available === true };
  });
