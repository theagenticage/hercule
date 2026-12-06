/**
 * Workspaces on the wire: what the controller asks a machine to make or tear
 * down, what the machine reports back, and the git credential exchange that
 * runs while it does.
 *
 * Managed paths are resolved on the runner. Explicit attachment paths are
 * scoped to their named runner and are never sent to another machine.
 *
 * A credential is requested per operation and granted for that request only:
 * the machine holds no token, and the controller grants one only when the
 * remote git is about to use belongs to a checkout the requester already has.
 */
import { Schema } from "effect";

import {
  Bytes,
  Fact,
  HarnessHome,
  MAX_FACT_LENGTH,
  Message,
  StorageId,
  Subdirectory,
  Timestamp,
} from "./primitives";
import { MAX_REPOSITORY_SKILLS, MAX_SKIPPED_REASON_LENGTH, RepositorySkill } from "./skills";

/** The most checkouts one workspace holds; a multi-repo workspace is a handful. */
export const MAX_CHECKOUTS = 32;

/**
 * The most branches a runner older than `BRANCH_LIST_CAPABILITY` reports for
 * one checkout. A current runner reports none (`CheckoutReport.branches`).
 */
export const MAX_BRANCHES = 1024;

/** The most branches of each kind, local and remote, one `BranchListReport` holds. */
export const MAX_LISTED_BRANCHES = 100;

/**
 * Means the runner answers `BranchListRequest` with a `BranchListReport`. The
 * controller sends the request only to a runner that lists it: the frames are
 * new, and a runner without it would close the socket on a frame it cannot
 * decode. `PROTOCOL_VERSION` does not change, because a runner without it
 * still works for everything else.
 */
export const BRANCH_LIST_CAPABILITY = "branchList";

/** Negotiates attachment and the safe workspace lifecycle as one coherent feature. */
export const WORKSPACE_LIFECYCLE_CAPABILITY = "workspaceLifecycle";

/** Checks whether the negotiated capabilities support the selected-repository workspace lifecycle. */
export const supportsWorkspaceLifecycle = (capabilities: ReadonlyArray<string>): boolean =>
  capabilities.includes(WORKSPACE_LIFECYCLE_CAPABILITY);

/**
 * Means the runner honours `archivedSessions` on a workspace dispose and deletes
 * those sessions' harness files. The controller sends the field only to a runner
 * that lists it.
 */
export const ARCHIVED_SESSION_FILES_CAPABILITY = "archivedSessionFiles";

/**
 * Means the runner measures the disk space of its workspaces, repository caches
 * and Harness Homes, and sends a `DiskUsageReport`. The runner sends the frame
 * only to a controller that lists it.
 */
export const DISK_USAGE_CAPABILITY = "diskUsage";

/**
 * Means the runner reads several files' diffs in one pass (`workspaceFileDiffsRequest`).
 * The controller sends the frame only to a runner that lists it; to an older
 * runner it asks for one file at a time.
 */
export const FILE_DIFFS_CAPABILITY = "fileDiffs";

/** The most paths one `WorkspaceFileDiffsRequest` names, and so the most results one answer holds. */
export const MAX_FILE_DIFFS_PER_READ = 16;

/** The most workspaces one `DiskUsageReport` lists. A runner with more sends the most recently used. */
export const MAX_MEASURED_WORKSPACES = 2000;

/**
 * The most archived sessions one dispose lists. Each entry is at most about 1.4 KB,
 * so 1000 of them stay inside `MAX_FRAME_BYTES` (2 MiB).
 */
export const MAX_ARCHIVED_SESSIONS = 1000;

/** An explicitly supplied absolute path on one supported runner. */
export const WorkspacePath = Schema.String.check(
  Schema.isBetweenLength(1, 4096),
  // eslint-disable-next-line no-control-regex
  Schema.isPattern(/^\/[^\u0000]*$/, { title: "workspace path", description: "an absolute path" }),
);

/** A configured Git remote name, passed to Git as an argument rather than shell text. */
export const GitRemoteName = Schema.String.check(
  Schema.isBetweenLength(1, 255),
  // eslint-disable-next-line no-control-regex
  Schema.isPattern(/^(?!-)[^\u0000-\u0020\u007f]+$/, { title: "Git remote name" }),
);

export const WorkspaceOwnership = Schema.Literals(["managed", "adopted"]);

export type WorkspaceOwnership = Schema.Schema.Type<typeof WorkspaceOwnership>;

/** Chooses the Git repository that supplies worktrees on one runner. */
export const RepositoryMode = Schema.Literals(["managed", "existing"]);

export type RepositoryMode = Schema.Schema.Type<typeof RepositoryMode>;

export const WorkspaceAttachment = Schema.Struct({
  path: WorkspacePath,
  remoteName: GitRemoteName,
});

export type WorkspaceAttachment = Schema.Schema.Type<typeof WorkspaceAttachment>;

/** Chooses committed state in the selected local repository without an implicit local fallback. */
export const StartingRevision = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("current") }),
  Schema.Struct({ kind: Schema.Literal("local"), branch: Fact }),
  Schema.Struct({ kind: Schema.Literal("remote"), branch: Schema.optionalKey(Fact) }),
]);

export type StartingRevision = Schema.Schema.Type<typeof StartingRevision>;

/** How a working copy was made: cloned in full, or a worktree off the cache. */
export const CheckoutForm = Schema.Literals(["clone", "worktree"]);

export type CheckoutForm = Schema.Schema.Type<typeof CheckoutForm>;

/**
 * The two kinds of working area: the resource's own long-lived checkout, shared
 * by whatever runs in it, and one made for a piece of work and thrown away.
 */
export const WorkspaceKind = Schema.Literals(["primary", "ephemeral"]);

export type WorkspaceKind = Schema.Schema.Type<typeof WorkspaceKind>;

/** One working copy the machine is asked to make. */
export const ProvisionCheckout = Schema.Struct({
  checkoutId: StorageId,
  resourceId: StorageId,
  /** The remote as the user wrote it, which is what git is given. */
  remote: Fact,
  /** Where under the workspace this copy goes; null puts it at the root. */
  subdirectory: Schema.NullOr(Subdirectory),
  /** The branch to create, for a worktree; null leaves the branch alone. */
  branch: Schema.NullOr(Fact),
  /** What that branch starts from; null means the resource's default branch. */
  baseBranch: Schema.NullOr(Fact),
  /** Run in the checkout once it is ready; null runs nothing. */
  setupCommand: Schema.NullOr(Message),
  /** Whether the primary's `.workspaceinclude` is copied into this copy. */
  workspaceInclude: Schema.Boolean,
  /** The selected existing main workspace on this runner; absence never transfers another runner's path. */
  repositoryWorkspaceId: Schema.optionalKey(StorageId),
  startingRevision: Schema.optionalKey(StartingRevision),
});

export type ProvisionCheckout = Schema.Schema.Type<typeof ProvisionCheckout>;

export const WorkspaceProvision = Schema.Struct({
  _tag: Schema.Literal("workspaceProvision"),
  workspaceId: StorageId,
  kind: WorkspaceKind,
  attachment: Schema.optionalKey(WorkspaceAttachment),
  /** An empty list makes a scratch workspace: a directory with no working copy at all. */
  checkouts: Schema.Array(ProvisionCheckout).check(Schema.isMaxLength(MAX_CHECKOUTS)),
});

export type WorkspaceProvision = Schema.Schema.Type<typeof WorkspaceProvision>;

/** Checks whether provisioning requires the runner's selected-repository lifecycle support. */
export const requiresWorkspaceLifecycle = (frame: WorkspaceProvision): boolean =>
  frame.attachment !== undefined ||
  frame.checkouts.some(
    (checkout) =>
      checkout.repositoryWorkspaceId !== undefined ||
      checkout.startingRevision !== undefined ||
      checkout.baseBranch !== null,
  );

/** An archived session whose harness files are deleted together with its workspace. */
export const ArchivedSession = Schema.Struct({
  harnessId: Fact,
  /** The session's Harness Home as the controller names it in a session start. */
  harnessHome: HarnessHome,
  nativeSessionId: Fact,
});

export type ArchivedSession = Schema.Schema.Type<typeof ArchivedSession>;

export const WorkspaceDispose = Schema.Struct({
  _tag: Schema.Literal("workspaceDispose"),
  workspaceId: StorageId,
  requestId: Schema.optionalKey(Fact),
  discardChanges: Schema.optionalKey(Schema.Boolean),
  /** The sessions whose harness files the runner deletes once the workspace is removed. */
  archivedSessions: Schema.optionalKey(
    Schema.Array(ArchivedSession).check(Schema.isMaxLength(MAX_ARCHIVED_SESSIONS)),
  ),
});

export type WorkspaceDispose = Schema.Schema.Type<typeof WorkspaceDispose>;

/** Forgets an attached registration without changing the checkout or its Git repository. */
export const WorkspaceDetach = Schema.Struct({
  _tag: Schema.Literal("workspaceDetach"),
  workspaceId: StorageId,
  requestId: Schema.optionalKey(Fact),
});

export type WorkspaceDetach = Schema.Schema.Type<typeof WorkspaceDetach>;

/** Removes managed files or forgets an existing checkout registration. */
export const WorkspaceRemoval = Schema.Union([WorkspaceDispose, WorkspaceDetach]);

export type WorkspaceRemoval = Schema.Schema.Type<typeof WorkspaceRemoval>;

/** The most Changed Files one `WorkspaceChanges` lists. */
export const MAX_CHANGED_FILES = 500;

/** The most commits one `WorkspaceChanges` lists, newest first. */
export const MAX_CHANGE_COMMITS = 100;

/** The longest path of a Changed File, in characters. The runner also leaves out a path over 4,096 bytes of UTF-8. */
export const MAX_DIFF_PATH_LENGTH = 4096;

/** The longest commit subject in a `CommitSummary`, in characters. The runner cuts it at 512 bytes of UTF-8. */
export const MAX_COMMIT_SUBJECT_LENGTH = 512;

/** A commit's full object name: 40 hex digits for SHA-1, 64 for SHA-256. */
export const CommitSha = Schema.String.check(
  Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/, {
    title: "commit",
    description: "a full commit hash of 40 or 64 lowercase hex digits",
  }),
);

export type CommitSha = Schema.Schema.Type<typeof CommitSha>;

/**
 * A file's path inside a checkout, relative and in POSIX form: segments
 * joined by `/`, none of them empty, `.` or `..`, and no NUL anywhere. So it
 * has no leading or trailing `/`. Git paths never break these rules, so a
 * path that does is a request that tries to leave the checkout.
 */
export const DiffPath = Schema.String.check(
  Schema.isBetweenLength(1, MAX_DIFF_PATH_LENGTH),
  Schema.makeFilter<string>((path) =>
    !path.includes("\0") &&
    path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..")
      ? undefined
      : "a relative path inside the checkout: no empty, . or .. segment, no leading or trailing /, no NUL",
  ),
);

/**
 * Which two states of a checkout a diff compares (GLOSSARY Diff Scope):
 * `branch` compares the branch's base with the working tree, `uncommitted`
 * compares HEAD with the working tree, and `commit` compares one commit with
 * its first parent.
 */
export const DiffScope = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("branch") }),
  Schema.Struct({ kind: Schema.Literal("uncommitted") }),
  Schema.Struct({ kind: Schema.Literal("commit"), sha: CommitSha }),
]);

export type DiffScope = Schema.Schema.Type<typeof DiffScope>;

const LineCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** One file in a diff (GLOSSARY Changed File). */
export const ChangedFile = Schema.Struct({
  path: DiffPath,
  /** The path before a rename; null unless `change` is `renamed`. */
  previousPath: Schema.NullOr(DiffPath),
  change: Schema.Literals(["added", "modified", "removed", "renamed"]),
  additions: LineCount,
  deletions: LineCount,
  binary: Schema.Boolean,
  /**
   * An opaque text that changes whenever the file's content or mode changes
   * in this diff, and stays the same on a repeat read without edits; a
   * client keys a per-file Viewed mark on it. Null when the runner left the
   * file's content out (too large, a special file, or past the snapshot
   * cap), because a change then cannot be seen. Optional so a runner that
   * predates it still speaks version 21; absent reads as null.
   */
  revision: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isBetweenLength(1, 200)))),
});

export type ChangedFile = Schema.Schema.Type<typeof ChangedFile>;

/**
 * One Changed File with its unified patch (GLOSSARY File Diff). `patch` is
 * null exactly when `patchOmitted` says why it was left out: the file is
 * binary, or the patch is too large to send.
 */
export const FileDiff = Schema.Struct({
  ...ChangedFile.fields,
  patch: Schema.NullOr(Schema.String),
  patchOmitted: Schema.optionalKey(Schema.Literals(["binary", "tooLarge"])),
}).check(
  Schema.makeFilter((file) =>
    (file.patch === null) === (file.patchOmitted !== undefined)
      ? undefined
      : "patch is null exactly when patchOmitted is set",
  ),
);

export type FileDiff = Schema.Schema.Type<typeof FileDiff>;

/** One commit of a `branch` diff. */
export const CommitSummary = Schema.Struct({
  sha: CommitSha,
  subject: Schema.String.check(Schema.isMaxLength(MAX_COMMIT_SUBJECT_LENGTH)),
  authoredAt: Timestamp,
});

export type CommitSummary = Schema.Schema.Type<typeof CommitSummary>;

/** A checkout's Changed Files under one Diff Scope, as the runner read them. */
export const WorkspaceChanges = Schema.Struct({
  checkoutId: StorageId,
  /** The scope the runner used: the one asked for, or the checkout's default. */
  scope: DiffScope,
  /** The resolved base commit; null on an unborn HEAD and for a root commit. */
  base: Schema.NullOr(CommitSha),
  /** HEAD's commit, whatever the scope; null on an unborn HEAD. */
  head: Schema.NullOr(CommitSha),
  /** At most `MAX_CHANGED_FILES`, ordered by path. */
  files: Schema.Array(ChangedFile).check(Schema.isMaxLength(MAX_CHANGED_FILES)),
  /** The lines added in the listed files. */
  additions: LineCount,
  /** The lines removed in the listed files. */
  deletions: LineCount,
  /** True when some files or commits were left out. */
  truncated: Schema.Boolean,
  /** The commits from the base to HEAD, newest first; filled for `branch` only. */
  commits: Schema.Array(CommitSummary).check(Schema.isMaxLength(MAX_CHANGE_COMMITS)),
});

export type WorkspaceChanges = Schema.Schema.Type<typeof WorkspaceChanges>;

/**
 * How much a checkout has changed under its default Diff Scope (GLOSSARY
 * Change Totals). `unpushed` counts the commits on HEAD its upstream does not
 * have, and is null when the branch has no upstream.
 */
export const ChangeTotals = Schema.Struct({
  files: LineCount,
  additions: LineCount,
  deletions: LineCount,
  unpushed: Schema.NullOr(LineCount),
});

export type ChangeTotals = Schema.Schema.Type<typeof ChangeTotals>;

/** Asks the runner for one checkout's Changed Files. `scope: null` asks for the default scope. */
export const WorkspaceChangesRequest = Schema.Struct({
  _tag: Schema.Literal("workspaceChangesRequest"),
  requestId: Fact,
  workspaceId: StorageId,
  checkoutId: StorageId,
  scope: Schema.NullOr(DiffScope),
});

export type WorkspaceChangesRequest = Schema.Schema.Type<typeof WorkspaceChangesRequest>;

/** The runner's answer to a `WorkspaceChangesRequest` with the same `requestId`. */
export const WorkspaceChangesReport = Schema.Struct({
  _tag: Schema.Literal("workspaceChangesReport"),
  requestId: Fact,
  result: Schema.Union([
    Schema.Struct({ _tag: Schema.Literal("read"), changes: WorkspaceChanges }),
    Schema.Struct({ _tag: Schema.Literal("failed"), message: Message }),
  ]),
});

export type WorkspaceChangesReport = Schema.Schema.Type<typeof WorkspaceChangesReport>;

/** Asks the runner for one file's File Diff. `scope: null` asks for the default scope. */
export const WorkspaceFileDiffRequest = Schema.Struct({
  _tag: Schema.Literal("workspaceFileDiffRequest"),
  requestId: Fact,
  workspaceId: StorageId,
  checkoutId: StorageId,
  scope: Schema.NullOr(DiffScope),
  path: DiffPath,
});

export type WorkspaceFileDiffRequest = Schema.Schema.Type<typeof WorkspaceFileDiffRequest>;

/** The runner's answer to a `WorkspaceFileDiffRequest` with the same `requestId`. */
export const WorkspaceFileDiffReport = Schema.Struct({
  _tag: Schema.Literal("workspaceFileDiffReport"),
  requestId: Fact,
  result: Schema.Union([
    Schema.Struct({ _tag: Schema.Literal("read"), file: FileDiff }),
    Schema.Struct({ _tag: Schema.Literal("failed"), message: Message }),
  ]),
});

export type WorkspaceFileDiffReport = Schema.Schema.Type<typeof WorkspaceFileDiffReport>;

/**
 * One requested path's answer in a batch: its File Diff, or why that path
 * alone could not be read (it did not change in the scope). The other paths of
 * the batch are read regardless.
 */
export const FileDiffResult = Schema.Union([
  Schema.TaggedStruct("read", { file: FileDiff }),
  Schema.TaggedStruct("failed", { path: DiffPath, message: Message }),
]);

export type FileDiffResult = Schema.Schema.Type<typeof FileDiffResult>;

/**
 * The answer to a batch: one result per requested path, in request order, for
 * a non-empty prefix of the paths. The paths after the prefix have no result
 * and the caller asks for them again: the answer's frame may have filled, or an
 * older runner answers one path.
 */
export const FileDiffResults = Schema.Struct({
  results: Schema.Array(FileDiffResult).check(Schema.isBetweenLength(1, MAX_FILE_DIFFS_PER_READ)),
});

export type FileDiffResults = Schema.Schema.Type<typeof FileDiffResults>;

/** The paths of a batch: one to `MAX_FILE_DIFFS_PER_READ`, each named once, in the order the answer lists them. */
export const FileDiffPaths = Schema.Array(DiffPath).check(
  Schema.isBetweenLength(1, MAX_FILE_DIFFS_PER_READ),
  Schema.isUnique({ message: "Each file can be listed once in paths; remove the repeated path." }),
);

/**
 * Asks the runner for the File Diffs of several paths of one checkout in one
 * pass. `scope: null` asks for the default scope. Sent only to a runner that
 * lists `FILE_DIFFS_CAPABILITY`.
 */
export const WorkspaceFileDiffsRequest = Schema.Struct({
  _tag: Schema.Literal("workspaceFileDiffsRequest"),
  requestId: Fact,
  workspaceId: StorageId,
  checkoutId: StorageId,
  scope: Schema.NullOr(DiffScope),
  paths: FileDiffPaths,
});

export type WorkspaceFileDiffsRequest = Schema.Schema.Type<typeof WorkspaceFileDiffsRequest>;

/**
 * The runner's answer to a `WorkspaceFileDiffsRequest` with the same
 * `requestId`. `failed` is the whole read failing (the checkout is unknown, the
 * scope is unavailable, git failed, a file changed while it was read, the read
 * took too long); a path that alone cannot be read is a `failed` result.
 */
export const WorkspaceFileDiffsReport = Schema.Struct({
  _tag: Schema.Literal("workspaceFileDiffsReport"),
  requestId: Fact,
  result: Schema.Union([
    Schema.TaggedStruct("read", FileDiffResults.fields),
    Schema.Struct({ _tag: Schema.Literal("failed"), message: Message }),
  ]),
});

export type WorkspaceFileDiffsReport = Schema.Schema.Type<typeof WorkspaceFileDiffsReport>;

/** The state of one working copy, once the machine has made it. */
export const CheckoutReport = Schema.Struct({
  checkoutId: StorageId,
  /**
   * The branch checked out there now, or null when the machine could not read
   * one: a detached HEAD, or a git command that failed. Null rather than a
   * placeholder word, because the record holds only what the machine
   * reported.
   */
  branch: Schema.NullOr(Fact),
  /**
   * The local branches, as a runner older than `BRANCH_LIST_CAPABILITY`
   * reports them. The controller ignores them and reads branches live with
   * `BranchListRequest` instead, because a repository with thousands of
   * branches made every workspace record too large to read. A current runner
   * sends an empty list, so a controller that still requires the key can
   * decode the report.
   */
  branches: Schema.optionalKey(Schema.Array(Fact).check(Schema.isMaxLength(MAX_BRANCHES))),
  /** What `origin/HEAD` points to, or null when the machine could not read it. */
  defaultBranch: Schema.NullOr(Fact),
  form: Schema.optionalKey(CheckoutForm),
  /**
   * The remote branches a runner older than `BRANCH_LIST_CAPABILITY` reports.
   * The controller reads only whether `branch` is among them, as
   * `branchOnRemote`; a current runner sends `branchOnRemote` instead.
   */
  remoteBranches: Schema.optionalKey(Schema.Array(Fact).check(Schema.isMaxLength(MAX_BRANCHES))),
  /**
   * Whether the checkout's remote has a branch named like `branch`: its
   * remote-tracking ref exists, as of the last fetch. False when `branch` is
   * null. Absent from a runner older than `BRANCH_LIST_CAPABILITY`.
   */
  branchOnRemote: Schema.optionalKey(Schema.Boolean),
  headCommit: Schema.optionalKey(Schema.NullOr(Fact)),
  baseCommit: Schema.optionalKey(Schema.NullOr(Fact)),
  startingRevision: Schema.optionalKey(Schema.NullOr(StartingRevision)),
  /**
   * The checkout's Change Totals. Absent leaves what the controller stored,
   * null clears it and a value replaces it, as for `headCommit`. A runner on
   * protocol 21 always sends it; null when the calculation failed or ran out
   * of time.
   */
  changeTotals: Schema.optionalKey(Schema.NullOr(ChangeTotals)),
});

export type CheckoutReport = Schema.Schema.Type<typeof CheckoutReport>;

/**
 * The status of a workspace, as the machine reports it. `deleted` is the reply
 * to a dispose; the other two are replies to a provision.
 */
export const WorkspaceReport = Schema.Struct({
  _tag: Schema.Literal("workspaceReport"),
  workspaceId: StorageId,
  /** Correlates a removal outcome with its durable instruction. */
  requestId: Schema.optionalKey(Fact),
  status: Schema.Literals(["ready", "failed", "deleted"]),
  /** The normalized attached root, never an ordinary managed directory. */
  path: Schema.optionalKey(WorkspacePath),
  ownership: Schema.optionalKey(WorkspaceOwnership),
  /** The actual observation time; replay keeps the original receipt's time. */
  observedAt: Schema.optionalKey(Timestamp),
  /** The registered managed workspaces sharing this adopted checkout's recorded Git source. */
  derivedWorkspaceIds: Schema.optionalKey(Schema.NullOr(Schema.Array(StorageId))),
  /** Whether the recorded working files and Git binding exist, independent of preparation success. */
  available: Schema.optionalKey(Schema.Boolean),
  checkouts: Schema.optionalKey(
    Schema.Array(CheckoutReport).check(Schema.isMaxLength(MAX_CHECKOUTS)),
  ),
  /** Why it failed, in a message the user can act on. */
  message: Schema.optionalKey(Message),
  /** What was skipped without failing the workspace. */
  warnings: Schema.optionalKey(Schema.Array(Message).check(Schema.isMaxLength(MAX_CHECKOUTS))),
});

export type WorkspaceReport = Schema.Schema.Type<typeof WorkspaceReport>;

/** Requests current facts without fetching, running setup or changing the working files. */
export const WorkspaceInspect = Schema.Struct({
  _tag: Schema.Literal("workspaceInspect"),
  requestId: Fact,
  workspaceId: StorageId,
});

export type WorkspaceInspect = Schema.Schema.Type<typeof WorkspaceInspect>;

/** Correlates an inspection result with the request that produced it. */
export const WorkspaceInspection = Schema.Struct({
  _tag: Schema.Literal("workspaceInspection"),
  requestId: Fact,
  report: WorkspaceReport,
});

export type WorkspaceInspection = Schema.Schema.Type<typeof WorkspaceInspection>;

/**
 * Asks the runner for the branches of a main workspace's checkout, newest
 * commit first, so a client can offer them as starting revisions. It changes
 * nothing on disk and fetches nothing. The runner answers with a
 * `BranchListReport` that has the same `requestId` and `workspaceId`. Sent
 * only to a runner that lists `BRANCH_LIST_CAPABILITY`.
 */
export const BranchListRequest = Schema.Struct({
  _tag: Schema.Literal("branchListRequest"),
  requestId: Fact,
  workspaceId: StorageId,
  /**
   * Lists only the branches whose name contains this text, ignoring letter
   * case. The empty text lists every branch.
   */
  text: Schema.String.check(Schema.isMaxLength(MAX_FACT_LENGTH)),
  /** The most branches of each kind to list. */
  maxBranches: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_LISTED_BRANCHES })),
});

export type BranchListRequest = Schema.Schema.Type<typeof BranchListRequest>;

/**
 * Answers a `BranchListRequest`, matched by `requestId`.
 *
 * - `local` holds the local branches and `remote` the branches of the
 *   checkout's remote, without the remote's name and without its `HEAD`. Each
 *   list is sorted by the date of the branch's newest commit, newest first.
 * - `truncated` is true when more branches match the text than either list holds,
 *   so a client can tell the user to type more of a name to find an older
 *   branch.
 * - `failed` carries the reason the runner could not list them, such as a
 *   workspace it does not have.
 */
export const BranchListReport = Schema.Struct({
  _tag: Schema.Literal("branchListReport"),
  requestId: Fact,
  workspaceId: StorageId,
  outcome: Schema.Union([
    Schema.Struct({
      status: Schema.Literal("listed"),
      local: Schema.Array(Fact).check(Schema.isMaxLength(MAX_LISTED_BRANCHES)),
      remote: Schema.Array(Fact).check(Schema.isMaxLength(MAX_LISTED_BRANCHES)),
      truncated: Schema.Boolean,
    }),
    Schema.Struct({ status: Schema.Literal("failed"), message: Message }),
  ]),
});

export type BranchListReport = Schema.Schema.Type<typeof BranchListReport>;

/**
 * Asks the runner to read the skills in the checkouts of one workspace: each
 * checkout's `.agents/skills` and `.claude/skills` folders. It changes nothing
 * on disk. Sent only to a runner that lists `REPOSITORY_SKILLS_CAPABILITY`.
 */
export const RepositorySkillsInspect = Schema.Struct({
  _tag: Schema.Literal("repositorySkillsInspect"),
  requestId: Fact,
  workspaceId: StorageId,
});

export type RepositorySkillsInspect = Schema.Schema.Type<typeof RepositorySkillsInspect>;

/**
 * One repo of a workspace that a Thread has not started yet: the checkout it
 * would get, and where the runner reads its skills from.
 */
export const RepositorySkillsPreviewCheckout = Schema.Struct({
  remote: Fact,
  /**
   * Where the checkout would sit in the workspace, which names its skills
   * (`formatCheckoutName`). Null when the checkout is the workspace root, as
   * with one repo; set when the workspace has two or more.
   */
  subdirectory: Schema.NullOr(Subdirectory),
  /**
   * The repo's ready main workspace on this runner, whose files the runner
   * reads. Null when the repo has none here: the checkout still reserves its
   * skill name, and the answer reports it as skipped.
   */
  workspaceId: Schema.NullOr(StorageId),
});

export type RepositorySkillsPreviewCheckout = Schema.Schema.Type<
  typeof RepositorySkillsPreviewCheckout
>;

/**
 * Asks the runner which skills a workspace would offer before it exists: the
 * runner lists the given checkouts the way it lists a real workspace, reading
 * each from the main workspace of its repo. It changes nothing on disk. The
 * runner answers with a `RepositorySkillsInspection` that has the same
 * `requestId` and no `workspaceId`. Sent only to a runner that lists
 * `REPOSITORY_SKILLS_CAPABILITY`.
 */
export const RepositorySkillsPreview = Schema.Struct({
  _tag: Schema.Literal("repositorySkillsPreview"),
  requestId: Fact,
  checkouts: Schema.Array(RepositorySkillsPreviewCheckout).check(
    Schema.isBetweenLength(1, MAX_CHECKOUTS),
  ),
});

export type RepositorySkillsPreview = Schema.Schema.Type<typeof RepositorySkillsPreview>;

/** A skill folder the runner found but cannot offer, and why. */
export const SkippedRepositorySkill = Schema.Struct({
  /**
   * The skipped folder relative to the workspace root, such as
   * `web/.agents/skills/My_Skill`, or `.agents/skills/My_Skill` for a
   * checkout at the root.
   */
  path: Fact,
  /** A plain-text message, at most `MAX_SKIPPED_REASON_LENGTH` characters. */
  reason: Schema.String.check(Schema.isMaxLength(MAX_SKIPPED_REASON_LENGTH)),
});

export type SkippedRepositorySkill = Schema.Schema.Type<typeof SkippedRepositorySkill>;

/**
 * Answers a `RepositorySkillsInspect` or a `RepositorySkillsPreview`, matched
 * by `requestId`.
 *
 * `skipped` names the skill folders and checkouts the runner found but cannot
 * offer, each with a reason. These are skipped:
 *
 * - a folder with an invalid name, no `SKILL.md`, or no valid description;
 * - a folder that is, or holds, a link to a place outside its checkout (or a
 *   link with an absolute target), or holds a second `SKILL.md`;
 * - a skills folder or checkout that cannot be read, and a repo with no ready
 *   main workspace on this runner (a preview);
 * - everything of a checkout whose skill prefix another checkout already has.
 *
 * Two kinds of entry are not listed in `skipped`: a plain file in a skills
 * folder, and a link to a file whose name is not a valid skill name. Neither
 * can be a skill, and a repository may hold any number of them.
 *
 * `truncated` is true when something the runner found is missing from the
 * answer: the skipped list was full when another folder needed a place in it,
 * or the runner stopped reading because the workspace holds too many files and
 * folders to look at, so folders after that point were not read. A valid skill
 * past `MAX_REPOSITORY_SKILLS` is not a reason for `truncated`: it is shown in
 * `skipped`, so nothing is missing. A client must say so when `truncated` is
 * true.
 *
 * `workspaceId` is the workspace an inspection asked about, and is absent from
 * the answer to a preview, which names no workspace.
 */
export const RepositorySkillsInspection = Schema.Struct({
  _tag: Schema.Literal("repositorySkillsInspection"),
  requestId: Fact,
  workspaceId: Schema.optionalKey(StorageId),
  outcome: Schema.Union([
    Schema.Struct({
      status: Schema.Literal("listed"),
      skills: Schema.Array(RepositorySkill).check(Schema.isMaxLength(MAX_REPOSITORY_SKILLS)),
      skipped: Schema.Array(SkippedRepositorySkill).check(
        Schema.isMaxLength(MAX_REPOSITORY_SKILLS),
      ),
      truncated: Schema.Boolean,
    }),
    Schema.Struct({ status: Schema.Literal("failed"), message: Message }),
  ]),
});

export type RepositorySkillsInspection = Schema.Schema.Type<typeof RepositorySkillsInspection>;

/**
 * A machine's request for the credential git is about to need, with the remote
 * and who is asking. There is exactly one requester: a session, identified by
 * the token it was started with, or the machine itself while it provisions
 * that workspace. Two union members rather than one struct with two optional
 * fields, so the controller sees one requester and cannot use the other. A
 * frame that has both is treated as the session, which is the stronger claim.
 */
const asking = {
  _tag: Schema.Literal("credentialRequest"),
  requestId: Fact,
  /** `<host>/<owner>/<repo>`, as git gave it; the controller converts it to canonical form. */
  remote: Fact,
} as const;

export const SessionCredentialRequest = Schema.Struct({ ...asking, sessionToken: Fact });

export const WorkspaceCredentialRequest = Schema.Struct({ ...asking, workspaceId: Fact });

export const CredentialRequest = Schema.Union([
  SessionCredentialRequest,
  WorkspaceCredentialRequest,
]);

export type CredentialRequest = Schema.Schema.Type<typeof CredentialRequest>;

/** Why no credential is sent, so the machine can let git fall back to its other helpers. */
export const CredentialRefusal = Schema.Literals(["unauthorized", "no_connection"]);

export type CredentialRefusal = Schema.Schema.Type<typeof CredentialRefusal>;

/**
 * The reply to one credential request: either a credential to use, or the
 * reason there is none. Two union members rather than one struct of optional
 * fields, so a reply cannot be both and a reader cannot forget to check which
 * it is. The git identity is not included here: it belongs to the session and
 * is sent once, on `SessionStart.gitIdentity`. A credential exchange is not
 * the place to decide who a commit is by.
 */
export const CredentialGranted = Schema.Struct({
  _tag: Schema.Literal("credentialAnswer"),
  requestId: Fact,
  token: Fact,
  username: Fact,
});

export type CredentialGranted = Schema.Schema.Type<typeof CredentialGranted>;

export const CredentialRefused = Schema.Struct({
  _tag: Schema.Literal("credentialAnswer"),
  requestId: Fact,
  error: CredentialRefusal,
});

export type CredentialRefused = Schema.Schema.Type<typeof CredentialRefused>;

export const CredentialAnswer = Schema.Union([CredentialGranted, CredentialRefused]);

export type CredentialAnswer = Schema.Schema.Type<typeof CredentialAnswer>;

/**
 * How much disk space one workspace takes, as its runner last measured it. It
 * counts allocated blocks, not file lengths, and reads nothing from Git.
 */
export const WorkspaceDiskUsage = Schema.Struct({
  /** The space the workspace's files take. Shown beside one workspace and never added up. */
  sizeBytes: Bytes,
  /**
   * The part of `sizeBytes` that removing the workspace gives back: the files
   * no other path links to. A file pnpm hard-linked from its store takes space
   * but frees none.
   */
  freesBytes: Bytes,
  /** When the runner measured it. */
  measuredAt: Timestamp,
});

export type WorkspaceDiskUsage = Schema.Schema.Type<typeof WorkspaceDiskUsage>;

/**
 * The longest reason a runner gives for a failed measurement, in UTF-16 code
 * units. With three-byte characters (the widest that JSON writes as they are),
 * 2,000 entries of 250 stay near 1.5 MB; 300 would pass 2 MiB.
 */
export const MAX_DISK_USAGE_ERROR_LENGTH = 250;

/**
 * Matches a lone surrogate. With the `u` flag a surrogate pair is one
 * character, so only an unpaired half matches. (`String.isWellFormed` does the
 * same, but the project's TypeScript library setting does not include it.)
 */
const LONE_SURROGATE = /\p{Surrogate}/u;

/** Control characters (`Cc`: C0, DEL and C1) and bidirectional controls: the embedding, override and isolate controls. */
const DISK_USAGE_ERROR_REFUSED_CHARACTERS = /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u;

/**
 * Why measuring a workspace failed, such as "Measuring took longer than 10
 * minutes". It is short and well-formed Unicode with no control characters:
 * no C0, DEL or C1 control, no bidirectional control, and no lone surrogate
 * (JSON writes each lone surrogate as six bytes). So a report of
 * `MAX_MEASURED_WORKSPACES` entries, each with the longest reason, still fits
 * in one frame (`MAX_FRAME_BYTES`). A runner shortens a longer reason before it
 * sends it.
 */
export const DiskUsageError = Schema.String.check(
  Schema.isMaxLength(MAX_DISK_USAGE_ERROR_LENGTH),
  Schema.makeFilter<string>((text) => {
    if (LONE_SURROGATE.test(text)) return "must be well-formed Unicode, with no lone surrogate";
    if (DISK_USAGE_ERROR_REFUSED_CHARACTERS.test(text))
      return "must hold no control or bidirectional control characters";
    return undefined;
  }),
);

/** What a runner knows about the disk usage of one of its workspaces. */
export const WorkspaceDiskUsageEntry = Schema.Struct({
  workspaceId: StorageId,
  /** The latest successful measurement, or `null` when none has succeeded yet. */
  diskUsage: Schema.NullOr(WorkspaceDiskUsage),
  /** Why the newest attempt failed, or `null` when it succeeded. */
  error: Schema.NullOr(DiskUsageError),
});

export type WorkspaceDiskUsageEntry = Schema.Schema.Type<typeof WorkspaceDiskUsageEntry>;

/**
 * What the runner last measured outside its workspaces. Each count includes
 * only files with a single link, so it never overlaps a workspace's
 * `freesBytes`.
 */
export const RunnerDiskUsage = Schema.Struct({
  /** The runner's managed repositories, the bare storage new worktrees come from. */
  repositoryCacheBytes: Bytes,
  /** Every Harness Home on the runner, where the harnesses keep their logins and session files. */
  harnessHomeBytes: Bytes,
  /** When the runner measured them. */
  measuredAt: Timestamp,
});

export type RunnerDiskUsage = Schema.Schema.Type<typeof RunnerDiskUsage>;

/** Everything a runner has measured: its managed workspaces and the space outside them. */
export const RunnerDiskUsageReport = Schema.Struct({
  /**
   * One entry per managed workspace the runner holds. Past
   * `MAX_MEASURED_WORKSPACES`, the most recently used ones, with `truncated`.
   */
  workspaces: Schema.Array(WorkspaceDiskUsageEntry).check(
    Schema.isMaxLength(MAX_MEASURED_WORKSPACES),
  ),
  /** Whether the runner holds more workspaces than the list shows. */
  truncated: Schema.Boolean,
  /** What the runner last measured outside its workspaces, or `null` before the first measurement. */
  runner: Schema.NullOr(RunnerDiskUsage),
});

export type RunnerDiskUsageReport = Schema.Schema.Type<typeof RunnerDiskUsageReport>;

/**
 * A runner's latest disk usage, sent right after hello and after measurements,
 * at most once every 10 seconds. Never buffered: only the latest report
 * matters.
 */
export const DiskUsageReport = Schema.Struct({
  _tag: Schema.Literal("diskUsageReport"),
  diskUsage: RunnerDiskUsageReport,
});

export type DiskUsageReport = Schema.Schema.Type<typeof DiskUsageReport>;
