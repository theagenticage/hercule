/**
 * The branches of one checkout, as the starting revision menu offers them.
 *
 * A repository can have tens of thousands of branches, so the runner never
 * sends them all: it lists the newest ones whose name contains the text the
 * user typed, up to a limit, and says whether more match.
 */
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { MAX_FACT_LENGTH, type BranchListReport, type BranchListRequest } from "@hercule/protocol";
import { runGit, type GitEnv } from "./git";
import type { RegisteredCheckout } from "./registry";

/**
 * How long one listing may take. It stays under the controller's 10-second
 * wait, so the controller gets the runner's reason rather than none.
 */
const BRANCH_LIST_DEADLINE = Duration.seconds(9);

/**
 * Lists the local branches and the branches of the checkout's remote whose
 * name contains `text`, ignoring letter case. Each list is sorted by the date
 * of the branch's newest commit, newest first, and holds at most `maxBranches`
 * names. `truncated` is true when either list left a matching branch out.
 *
 * Remote branches are named without the remote, and the remote's `HEAD` is
 * not a branch, so it is left out. Fails with git's error when git cannot
 * list the refs, and when git takes longer than `BRANCH_LIST_DEADLINE`, which
 * stops it.
 */
export const listCheckoutBranches = (
  checkout: Pick<RegisteredCheckout, "path" | "remoteName">,
  { text, maxBranches }: Pick<BranchListRequest, "text" | "maxBranches">,
  env: GitEnv,
): Effect.Effect<Extract<BranchListReport["outcome"], { status: "listed" }>, Error> =>
  Effect.gen(function* () {
    const remotePrefix = `refs/remotes/${checkout.remoteName ?? "origin"}/`;
    // One git call lists both kinds, already sorted. The text is matched here,
    // never passed to git, where it would be read as a pattern. Sorting reads
    // each branch's newest commit, so a missing one must not be fetched from a
    // partial clone's promisor. The output is not trimmed, because a branch
    // name may end in a space git allows, such as a non-breaking one.
    const listed = yield* runGit(
      [
        "-C",
        checkout.path,
        "for-each-ref",
        "--sort=-committerdate",
        "--format=%(refname)",
        "refs/heads/",
        remotePrefix,
      ],
      { env: { ...env, GIT_NO_LAZY_FETCH: "1" }, keepWhitespace: true },
    ).pipe(
      Effect.timeoutOption(BRANCH_LIST_DEADLINE),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(new Error("git did not list the branches within 9 seconds.")),
          onSome: Effect.succeed,
        }),
      ),
    );
    if (!listed.ok) return yield* Effect.fail(new Error(listed.stderr));
    const needle = text.toLowerCase();
    const local: Array<string> = [];
    const remote: Array<string> = [];
    let truncated = false;
    for (const ref of listed.stdout.split("\n").filter((line) => line !== "")) {
      const [list, name] = ref.startsWith("refs/heads/")
        ? [local, ref.slice("refs/heads/".length)]
        : ref.startsWith(remotePrefix) && ref !== `${remotePrefix}HEAD`
          ? [remote, ref.slice(remotePrefix.length)]
          : [undefined, ""];
      // A name longer than the protocol carries cannot be sent.
      if (list === undefined || name.length > MAX_FACT_LENGTH) continue;
      if (!name.toLowerCase().includes(needle)) continue;
      if (list.length < maxBranches) list.push(name);
      else truncated = true;
    }
    return { status: "listed", local, remote, truncated };
  });
