/** Observes current filesystem and Git facts without changing preparation receipts. */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { ChangeTotals, CheckoutReport, WorkspaceReport } from "@hercule/protocol";
import { CHANGE_TOTALS_DEADLINE } from "./changes/limits";
import { readChangeTotals } from "./changes/read";
import { describeReadFailure } from "./changes/read-only-git";
import { readCurrentBranch, readDefaultBranch, runGit, type GitEnv } from "./git";
import { hasExpectedCheckoutIdentity } from "./identity";
import { isStillOnDisk, type RegisteredCheckout, type RegisteredWorkspace } from "./registry";

const inspectCheckout = (
  checkout: RegisteredCheckout,
  env: GitEnv,
): Effect.Effect<CheckoutReport, Error> =>
  Effect.gen(function* () {
    const remoteName = checkout.remoteName ?? "origin";
    const [branch, defaultBranch, head, form] = yield* Effect.all(
      [
        readCurrentBranch(checkout.path, env),
        readDefaultBranch(checkout.path, env, remoteName),
        // HEAD as a ref, never peeled: peeling reads an object, and a partial
        // clone's promisor would run to fetch one it lacks.
        runGit(["-C", checkout.path, "rev-parse", "--verify", "--quiet", "HEAD"], { env }),
        runGit(
          [
            "-C",
            checkout.path,
            "rev-parse",
            "--path-format=absolute",
            "--git-dir",
            "--git-common-dir",
          ],
          { env },
        ),
      ],
      { concurrency: "unbounded" },
    );
    const [gitDirectory, commonDirectory] = form.stdout.split("\n");
    // Reads the one remote-tracking ref, as of the last fetch, never every
    // branch. `show-ref --verify` takes the exact ref name, where `rev-parse`
    // would also take a tag named `refs/remotes/<remote>/<branch>`.
    const branchOnRemote =
      branch !== null &&
      (yield* runGit(
        [
          "-C",
          checkout.path,
          "show-ref",
          "--verify",
          "--quiet",
          `refs/remotes/${remoteName}/${branch}`,
        ],
        { env },
      )).ok;
    return {
      checkoutId: checkout.checkoutId,
      branch,
      // An older controller still requires the key; a current one reads
      // branches live with a `BranchListRequest`.
      branches: [],
      // An older controller reads the remote branches only to see whether
      // the checkout's branch is among them, so this list of at most that
      // one name keeps its branch links working. A current one reads
      // `branchOnRemote`.
      remoteBranches: branchOnRemote && branch !== null ? [branch] : [],
      defaultBranch,
      headCommit: head.ok ? head.stdout : null,
      baseCommit: checkout.baseCommit ?? null,
      startingRevision: checkout.startingRevision ?? null,
      branchOnRemote,
      form: checkout.form ?? (gitDirectory !== commonDirectory ? "worktree" : "clone"),
    };
  });

/**
 * Returns the checkout's Change Totals, or null when they cannot be read
 * within `CHANGE_TOTALS_DEADLINE`. Never fails: a report is never held up or
 * failed by its totals.
 */
const readTotalsInTime = (
  storageDir: string,
  checkout: RegisteredCheckout,
): Effect.Effect<ChangeTotals | null> =>
  readChangeTotals(storageDir, checkout).pipe(
    Effect.timeoutOption(CHANGE_TOTALS_DEADLINE),
    Effect.map((totals) => Option.getOrNull(totals) ?? null),
    Effect.catch((error) =>
      Effect.as(
        Effect.logDebug(
          `The Change Totals of ${checkout.path} could not be read: ${describeReadFailure(error)}`,
        ),
        null,
      ),
    ),
    Effect.catchCause((cause) =>
      Effect.as(
        Effect.logDebug(`The Change Totals of ${checkout.path} could not be read`, cause),
        null,
      ),
    ),
  );

/**
 * Returns current checkout facts and the recorded preparation state, with a
 * fresh observation time. Every checkout's Change Totals are read at the same
 * time as the facts, each within the same deadline from the start.
 */
export const observeWorkspace = (
  entry: RegisteredWorkspace,
  env: GitEnv,
  storageDir: string,
): Effect.Effect<WorkspaceReport, Error> =>
  Effect.gen(function* () {
    const recorded = entry.preparation?.phase === "terminal" ? entry.preparation.report : undefined;
    const available = isStillOnDisk(entry) && (yield* hasExpectedCheckoutIdentity(entry, env));
    const incomplete =
      entry.ownership !== "adopted" &&
      entry.preparation !== undefined &&
      entry.preparation.phase !== "terminal";
    const status = available && !incomplete && recorded?.status !== "failed" ? "ready" : "failed";
    const message = !available
      ? "The recorded workspace checkout or Git repository is unavailable. Restore its original files and refresh the workspace."
      : incomplete
        ? "Workspace preparation is incomplete. Wait for preparation or create a fresh workspace after interruption."
        : recorded?.message;
    return {
      _tag: "workspaceReport",
      workspaceId: entry.workspaceId,
      status,
      observedAt: new Date().toISOString(),
      available,
      ownership: entry.ownership ?? "managed",
      ...(entry.ownership === "adopted" ? { path: entry.root } : {}),
      checkouts: available
        ? yield* Effect.all(
            entry.checkouts.map((checkout) =>
              Effect.map(
                Effect.all(
                  [inspectCheckout(checkout, env), readTotalsInTime(storageDir, checkout)],
                  {
                    concurrency: "unbounded",
                  },
                ),
                ([report, changeTotals]) => ({ ...report, changeTotals }),
              ),
            ),
            { concurrency: "unbounded" },
          )
        : [],
      ...(message === undefined ? {} : { message }),
      ...(recorded?.warnings === undefined ? {} : { warnings: recorded.warnings }),
    };
  });
