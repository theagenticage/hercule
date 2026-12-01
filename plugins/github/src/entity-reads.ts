/**
 * Reads pull requests, issues and repositories from GitHub's GraphQL API and
 * builds their External Entity observations. The `entities` feed
 * (`ingest/entities.ts`) and the Add button's lookup (`entity-lookup.ts`)
 * share it, so a thing reads the same whichever way it was found.
 *
 * - The lookup reads a few named things in one request (`readTargets`) and
 *   searches with every field (`readSearchPage`).
 * - The feed lists what concerns the user with a light search
 *   (`readInventoryPage`), then reads the details of named things and of
 *   branches in small batches (`readTargetsInBatches`,
 *   `readPullRequestsByBranch`). GitHub gives up on a GraphQL query that
 *   runs longer than about ten seconds and answers 502 or 504, and a query
 *   of many pull requests with their check results can run that long. So a
 *   batch that fails that way is split in two and each half read again, and
 *   a single pull request that still fails is read once more without its
 *   check result. A `ReadBudget` bounds how many requests one poll sends.
 *
 * The callers decide how many pages to read and what a missing answer means.
 *
 * The plugin reports raw `fields` and a status key. The tables in
 * `entity-kinds.ts` say how a card shows them.
 */
import { Effect, Result, Schema } from "effect";
import type * as HttpClient from "effect/http/HttpClient";
import {
  MAX_ENTITY_TEXT_LENGTH,
  MAX_EVENT_TITLE_LENGTH,
  PluginError,
  type EntityObservation,
  type TrackedBranch,
} from "@hercule/plugin-host";
import { ISSUE_KIND, PULL_REQUEST_KIND, REPOSITORY_KIND } from "./entity-kinds";
import { describeRequestId } from "./api";
import {
  decodeGithubValue,
  fetchGraphql,
  isGatewayFailure,
  type GithubHttpError,
  type GraphqlError,
} from "./ingest/requests";
import {
  buildItemRef,
  buildRepoRef,
  buildRepoSubject,
  parseItemRef,
  parseRepoRef,
  splitRepoName,
} from "./subject";
import { cutText } from "./text";

/** How many assignees of an issue one read lists. */
const ASSIGNEES_READ = 5;

/** The concerns the `entities` feed reports. The host sets the others. */
export type EntityConcern = "opened" | "review-requested" | "assigned";

// ---------------------------------------------------------------------------
// What GitHub sends
// ---------------------------------------------------------------------------

/** The GraphQL fields of a repository, as a named fragment. The two item fragments spread it. */
const REPOSITORY_FRAGMENT = `fragment RepositoryFields on Repository { nameWithOwner createdAt }`;

/** The GraphQL fields of a pull request that every read asks for. */
const PULL_REQUEST_FIELDS = `__typename number title url bodyText isDraft state createdAt updatedAt
  author { login }
  repository { ...RepositoryFields }
  headRefName
  headRepository { nameWithOwner }
  reviewDecision additions deletions changedFiles`;

const PULL_REQUEST_FRAGMENT = `fragment PullRequestFields on PullRequest {
  ${PULL_REQUEST_FIELDS}
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
}`;

/**
 * The fields of a pull request without the check result of its latest
 * commit. GitHub computes that result from every check of the commit, and on
 * a commit with hundreds of checks it is what makes a query run past
 * GitHub's time limit. A pull request that failed to read with it is read
 * again with this fragment.
 */
const PULL_REQUEST_WITHOUT_CHECKS_FRAGMENT = `fragment PullRequestFieldsWithoutChecks on PullRequest {
  ${PULL_REQUEST_FIELDS}
}`;

const ISSUE_FRAGMENT = `fragment IssueFields on Issue {
  __typename number title url bodyText state stateReason updatedAt
  repository { ...RepositoryFields }
  assignees(first: ${String(ASSIGNEES_READ)}) { totalCount nodes { login } }
  labels(first: 5) { nodes { name } }
}`;

/**
 * Returns the fragment definitions a query needs, to be sent after the query.
 * The searches, the refresh and the lookup read the same fields through these
 * fragments. GraphQL refuses a document that defines a fragment nothing
 * spreads, so a query asks for exactly the item fragments it spreads
 * (`RepositoryFields` is always included: every selection reads it).
 */
const buildFragments = (spreads: {
  readonly pullRequest: boolean;
  readonly pullRequestWithoutChecks?: boolean;
  readonly issue: boolean;
}): string =>
  [
    REPOSITORY_FRAGMENT,
    ...(spreads.pullRequest ? [PULL_REQUEST_FRAGMENT] : []),
    ...(spreads.pullRequestWithoutChecks === true ? [PULL_REQUEST_WITHOUT_CHECKS_FRAGMENT] : []),
    ...(spreads.issue ? [ISSUE_FRAGMENT] : []),
  ].join("\n");

/** The fragments of a query that spreads both item fragments, as a search and a lookup do. */
const ITEM_FRAGMENTS = buildFragments({ pullRequest: true, issue: true });

const RepositoryNode = Schema.Struct({
  nameWithOwner: Schema.String,
  createdAt: Schema.String,
});

export type RepositoryNode = Schema.Schema.Type<typeof RepositoryNode>;

/** An account, or null for one GitHub deleted. */
const AccountNode = Schema.NullOr(Schema.Struct({ login: Schema.String }));

/** The fields of a pull request that every read decodes. */
const PULL_REQUEST_NODE_FIELDS = {
  __typename: Schema.Literal("PullRequest"),
  number: Schema.Int,
  title: Schema.String,
  url: Schema.String,
  /** The description as plain text, which may be empty. */
  bodyText: Schema.String,
  isDraft: Schema.Boolean,
  /** `OPEN`, `CLOSED` or `MERGED`. */
  state: Schema.String,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  author: AccountNode,
  repository: RepositoryNode,
  headRefName: Schema.String,
  /** Null when the fork the branch lives in was deleted. */
  headRepository: Schema.NullOr(Schema.Struct({ nameWithOwner: Schema.String })),
  /** `APPROVED`, `CHANGES_REQUESTED`, `REVIEW_REQUIRED`, or null when no review is required. */
  reviewDecision: Schema.NullOr(Schema.String),
  additions: Schema.Int,
  deletions: Schema.Int,
  changedFiles: Schema.Int,
};

const PullRequestNode = Schema.Struct({
  ...PULL_REQUEST_NODE_FIELDS,
  commits: Schema.Struct({
    nodes: Schema.NullOr(
      Schema.Array(
        Schema.NullOr(
          Schema.Struct({
            commit: Schema.Struct({
              /** Null when the latest commit has no checks. Its `state` is `SUCCESS`, `FAILURE`, `PENDING`, ... */
              statusCheckRollup: Schema.NullOr(Schema.Struct({ state: Schema.String })),
            }),
          }),
        ),
      ),
    ),
  }),
});

/** A pull request read with `PullRequestFieldsWithoutChecks`. */
const PullRequestNodeWithoutChecks = Schema.Struct(PULL_REQUEST_NODE_FIELDS);

/**
 * A pull request as the plugin keeps it. `commits` is absent when it was read
 * without its check result, so its `checks` field is null: unknown, never
 * passing.
 */
type PullRequestNode = Schema.Schema.Type<typeof PullRequestNodeWithoutChecks> & {
  readonly commits?: Schema.Schema.Type<typeof PullRequestNode>["commits"];
};

const IssueNode = Schema.Struct({
  __typename: Schema.Literal("Issue"),
  number: Schema.Int,
  title: Schema.String,
  url: Schema.String,
  /** The description as plain text, which may be empty. */
  bodyText: Schema.String,
  /** `OPEN` or `CLOSED`. */
  state: Schema.String,
  /** Why a closed issue closed: `COMPLETED`, `NOT_PLANNED` or `DUPLICATE`. Null on an old closed issue. */
  stateReason: Schema.NullOr(Schema.String),
  updatedAt: Schema.String,
  repository: RepositoryNode,
  assignees: Schema.Struct({
    /** How many assignees the issue has, of which the read lists the first few. */
    totalCount: Schema.Int,
    nodes: Schema.NullOr(Schema.Array(AccountNode)),
  }),
  labels: Schema.Struct({
    nodes: Schema.NullOr(Schema.Array(Schema.NullOr(Schema.Struct({ name: Schema.String })))),
  }),
});

type IssueNode = Schema.Schema.Type<typeof IssueNode>;

/** A pull request or an issue, as a search or `issueOrPullRequest` returns it. */
const ItemNode = Schema.Union([PullRequestNode, IssueNode]);

/** A pull request or an issue read without the pull request's check result. */
const ItemNodeWithoutChecks = Schema.Union([PullRequestNodeWithoutChecks, IssueNode]);

/** A pull request or an issue as the plugin keeps it, read with or without the check result. */
export type ItemNode = PullRequestNode | IssueNode;

/** The account the token belongs to: what `@me` means in a search. */
const ViewerNode = Schema.Struct({ login: Schema.String });

// ---------------------------------------------------------------------------
// From GitHub's words to observations
// ---------------------------------------------------------------------------

/** Checks whether `login` is the viewer's, ignoring case, as GitHub does. */
const isViewer = (login: string | undefined, viewerLogin: string): boolean =>
  login !== undefined && login.toLowerCase() === viewerLogin.toLowerCase();

/**
 * Returns the key of the pull request's status in the kind table: the state
 * that needs the most attention wins, so failed checks hide an approval.
 */
const decidePullRequestStatus = (node: PullRequestNode): string => {
  if (node.state === "MERGED") return "merged";
  if (node.state === "CLOSED") return "closed";
  if (node.isDraft) return "draft";
  const checks = node.commits?.nodes?.[0]?.commit.statusCheckRollup?.state;
  if (checks === "FAILURE" || checks === "ERROR") return "failing";
  if (node.reviewDecision === "CHANGES_REQUESTED") return "changes";
  if (node.reviewDecision === "APPROVED") return "approved";
  return "open";
};

/**
 * Returns the `checks` field value of a pull request: its latest commit's
 * rollup, or null when it has none or it was read without it.
 */
const decideChecksField = (node: PullRequestNode): string | null => {
  switch (node.commits?.nodes?.[0]?.commit.statusCheckRollup?.state) {
    case "SUCCESS":
      return "passing";
    case "FAILURE":
    case "ERROR":
      return "failing";
    case "PENDING":
    case "EXPECTED":
      return "pending";
    default:
      return null;
  }
};

const REVIEW_FIELD_BY_DECISION: Readonly<Record<string, string>> = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes",
  REVIEW_REQUIRED: "required",
};

/** The reason a card of the user's own pull request gives, by status. A status left out has none. */
const OWN_PULL_REQUEST_REASONS: Readonly<Record<string, string>> = {
  failing: "checks-failed",
  changes: "changes-requested",
  approved: "approved",
  open: "waiting",
  merged: "merged",
};

const PULL_REQUEST_LIFECYCLES: Readonly<Record<string, "open" | "completed" | "abandoned">> = {
  MERGED: "completed",
  CLOSED: "abandoned",
};

/**
 * Returns what a closed issue's `stateReason` means for its lifecycle.
 * `NOT_PLANNED` and `DUPLICATE` are abandoned. `COMPLETED`, and no reason at
 * all, are completed: an issue closed before GitHub kept a reason was closed
 * because it was done.
 */
const decideIssueLifecycle = (node: IssueNode): "open" | "completed" | "abandoned" => {
  if (node.state === "OPEN") return "open";
  return node.stateReason === "NOT_PLANNED" || node.stateReason === "DUPLICATE"
    ? "abandoned"
    : "completed";
};

/**
 * Returns the `texts` of an item: its description, which the host searches for
 * references to other things. An empty description reports an empty text,
 * which clears the hints its old description left.
 */
const buildItemTexts = (node: ItemNode): Pick<EntityObservation, "texts"> => ({
  texts: [
    {
      evidenceKey: "description",
      text: node.bodyText.trim() === "" ? "" : cutText(node.bodyText, MAX_ENTITY_TEXT_LENGTH),
      revision: node.updatedAt,
    },
  ],
});

/** What every address of a repository on GitHub starts with, as the core stores a remote. */
export const GITHUB_REMOTE_PREFIX = "github.com/";

/** Returns the address of a repository the way a plugin reports it: `github.com/owner/repo`, lowercase. */
const buildRemote = (nameWithOwner: string): string =>
  `${GITHUB_REMOTE_PREFIX}${nameWithOwner.toLowerCase()}`;

/** Returns the relations of an item: GitHub always knows its repository, and reports nothing else. */
const buildRelations = (repo: string) => ({
  complete: true,
  partOf: [buildRepoRef(repo)],
  linked: [],
});

/**
 * Builds the observation of a pull request. `viewerLogin` is the token's
 * account, which decides `ownedByYou`; `concerns` says why the pull request
 * concerns the user, and is empty for one read only to refresh it.
 */
const buildPullRequestObservation = (
  node: PullRequestNode,
  viewerLogin: string,
  concerns: ReadonlyArray<EntityConcern>,
): EntityObservation => {
  const repo = node.repository.nameWithOwner.toLowerCase();
  const status = decidePullRequestStatus(node);
  const ownedByYou = isViewer(node.author?.login, viewerLogin);
  const reason = ownedByYou ? OWN_PULL_REQUEST_REASONS[status] : undefined;
  return {
    kind: PULL_REQUEST_KIND,
    ref: buildItemRef({ repo, kind: "pr", number: node.number }),
    title: cutText(node.title, MAX_EVENT_TITLE_LENGTH),
    url: node.url,
    lifecycle: PULL_REQUEST_LIFECYCLES[node.state] ?? "open",
    status,
    repository: {
      target: { remote: buildRemote(repo) },
      ...(node.headRepository === null
        ? {}
        : {
            head: {
              remote: buildRemote(node.headRepository.nameWithOwner),
              branch: node.headRefName,
            },
          }),
    },
    relations: buildRelations(repo),
    ...buildItemTexts(node),
    fields: {
      number: node.number,
      repo: buildRepoRef(repo),
      author: node.author?.login ?? null,
      checks: decideChecksField(node),
      review:
        node.reviewDecision === null
          ? null
          : (REVIEW_FIELD_BY_DECISION[node.reviewDecision] ?? null),
      // The kind's `delta` fact reads this text: additions, then deletions.
      diff: `+${String(node.additions)} -${String(node.deletions)}`,
      files: node.changedFiles,
    },
    concerns,
    ownedByYou,
    ...(reason === undefined ? {} : { reason }),
    sourceCreatedAt: node.createdAt,
    sourceUpdatedAt: node.updatedAt,
  };
};

/**
 * The longest `labels` fact. The core shows the field as a word fact, which
 * the public API bounds at 80 characters, and refuses a whole inventory when
 * one card breaks a bound.
 */
const MAX_LABELS_FACT_LENGTH = 80;

/**
 * Returns the label names as one line for the `labels` fact: as many whole
 * names as fit, comma separated, and when some are left out, a closing count
 * such as "bug, checkout +2". Returns null for no labels. The line is never
 * longer than `MAX_LABELS_FACT_LENGTH`.
 */
const summarizeLabels = (names: ReadonlyArray<string>): string | null => {
  if (names.length === 0) return null;
  const all = names.join(", ");
  if (all.length <= MAX_LABELS_FACT_LENGTH) return all;
  for (let shown = names.length - 1; shown >= 1; shown--) {
    const line = `${names.slice(0, shown).join(", ")} +${String(names.length - shown)}`;
    if (line.length <= MAX_LABELS_FACT_LENGTH) return line;
  }
  // Not even the first name fits with a count: GitHub keeps label names to 50 characters, so this is only a guard.
  return cutText(all, MAX_LABELS_FACT_LENGTH);
};

/**
 * Decides whether the user is among an issue's assignees. Returns undefined
 * when that cannot be told:
 *
 * - The `assigned` concern comes from the search `assignee:@me`, which proves
 *   the user is assigned however many assignees there are.
 * - Otherwise the read lists only the first few assignees. The user in that
 *   list is assigned. The user missing from a complete list is not assigned.
 *   The user missing from a cut list may be the sixth, so nothing is claimed.
 */
const decideIssueOwnership = (
  node: IssueNode,
  assignees: ReadonlyArray<string>,
  viewerLogin: string,
  concerns: ReadonlyArray<EntityConcern>,
): boolean | undefined => {
  if (concerns.includes("assigned")) return true;
  if (assignees.some((login) => isViewer(login, viewerLogin))) return true;
  return node.assignees.totalCount > assignees.length ? undefined : false;
};

/** Builds the observation of an issue, as `buildPullRequestObservation` builds a pull request's. */
const buildIssueObservation = (
  node: IssueNode,
  viewerLogin: string,
  concerns: ReadonlyArray<EntityConcern>,
): EntityObservation => {
  const repo = node.repository.nameWithOwner.toLowerCase();
  const lifecycle = decideIssueLifecycle(node);
  const assignees = (node.assignees.nodes ?? []).flatMap((account) =>
    account === null ? [] : [account.login],
  );
  const labels = (node.labels.nodes ?? []).flatMap((label) => (label === null ? [] : [label.name]));
  const ownedByYou = decideIssueOwnership(node, assignees, viewerLogin, concerns);
  return {
    kind: ISSUE_KIND,
    ref: buildItemRef({ repo, kind: "issue", number: node.number }),
    title: cutText(node.title, MAX_EVENT_TITLE_LENGTH),
    url: node.url,
    lifecycle,
    status: lifecycle === "open" ? "open" : "closed",
    repository: { target: { remote: buildRemote(repo) } },
    relations: buildRelations(repo),
    ...buildItemTexts(node),
    fields: {
      number: node.number,
      repo: buildRepoRef(repo),
      assignee: assignees[0] ?? null,
      labels: summarizeLabels(labels),
    },
    concerns,
    ...(ownedByYou === undefined ? {} : { ownedByYou }),
    sourceUpdatedAt: node.updatedAt,
  };
};

/** Builds the observation of a pull request or an issue, as its kind does. */
export const buildItemObservation = (
  node: ItemNode,
  viewerLogin: string,
  concerns: ReadonlyArray<EntityConcern>,
): EntityObservation =>
  node.__typename === "PullRequest"
    ? buildPullRequestObservation(node, viewerLogin, concerns)
    : buildIssueObservation(node, viewerLogin, concerns);

/**
 * Builds the context observation of a repository: its name, no concerns and
 * no card. Its `sourceUpdatedAt` is the repository's creation time, because
 * a repository's name and address change only with a rename, which makes a
 * new ref, so no time is a better "last change" and a moving one would make
 * every push look like a change.
 */
export const buildRepositoryObservation = (repository: RepositoryNode): EntityObservation => ({
  kind: REPOSITORY_KIND,
  ref: buildRepoRef(repository.nameWithOwner),
  title: repository.nameWithOwner,
  url: buildRepoSubject(repository.nameWithOwner).url,
  fields: { name: repository.nameWithOwner },
  concerns: [],
  sourceUpdatedAt: repository.createdAt,
});

// ---------------------------------------------------------------------------
// Reading in bounded batches
// ---------------------------------------------------------------------------

/**
 * How many requests one poll may send for batched reads, and how many of
 * them may fail at GitHub's gateway, before the poll stops reading and leaves
 * the rest to the next poll. A request that GitHub's gateway gives up on
 * takes about ten seconds, and the host stops a poll after five minutes, so
 * without a bound a batch whose every half fails could hold the poll past
 * that limit.
 */
export class ReadBudget {
  private requestsLeft: number;
  private gatewayFailuresLeft: number;
  private stopReason: string | undefined;

  constructor(requests: number, gatewayFailures: number) {
    this.requestsLeft = requests;
    this.gatewayFailuresLeft = gatewayFailures;
  }

  /** Takes one request from the budget. Returns false, and takes nothing, when no request may be sent. */
  trySpend(): boolean {
    if (this.stopReason === undefined && this.requestsLeft === 0) {
      this.stopReason = "the poll sent as many requests as one poll may";
    }
    if (this.stopReason !== undefined) return false;
    this.requestsLeft -= 1;
    return true;
  }

  /**
   * Counts one failure at GitHub's gateway. Stops the budget once too many
   * failed, or at once when GitHub asked for a wait with `Retry-After`,
   * because sending more then only adds to GitHub's load.
   */
  recordGatewayFailure(error: GithubHttpError): void {
    this.gatewayFailuresLeft -= 1;
    if (error.retryAfterSeconds !== undefined) {
      this.stopReason ??= `GitHub asked to wait ${String(error.retryAfterSeconds)} seconds`;
    } else if (this.gatewayFailuresLeft <= 0) {
      this.stopReason ??= "too many requests of the poll failed at GitHub's gateway";
    }
  }

  /** Returns why no more requests may be sent, or undefined while they may. */
  readStopReason(): string | undefined {
    return this.stopReason;
  }
}

/** What a batched read found for one thing asked for. */
export type BatchRead<A> =
  | { readonly status: "read"; readonly value: A }
  /**
   * Not read in this poll: its request failed at GitHub's gateway even alone
   * (`error` is set), or the poll's budget was spent before it was asked for.
   * Either way nothing is known about it, so it is never reported missing.
   */
  | { readonly status: "deferred"; readonly error?: GithubHttpError };

/** How `readInBatches` reads one kind of thing. */
interface BatchReader<T, A> {
  readonly batchSize: number;
  /** Reads several things in one request, and returns one value per thing, in order. */
  readonly readBatch: (
    batch: ReadonlyArray<T>,
  ) => Effect.Effect<ReadonlyArray<A>, GraphqlError, HttpClient.HttpClient>;
  /**
   * Reads one thing without the check result of its pull requests, or
   * returns undefined when there is no lighter read of it.
   */
  readonly readWithoutChecks: (
    item: T,
  ) => Effect.Effect<A, GraphqlError, HttpClient.HttpClient> | undefined;
  /** Names one thing in a log line, such as its ref. */
  readonly describe: (item: T) => string;
}

/** Returns how a log line names a gateway failure, such as `status 502 (request id 0400:1A2B)`. */
const describeGatewayFailure = (error: GithubHttpError): string =>
  `status ${String(error.status)}${describeRequestId(error.requestId)}`;

/**
 * Reads `items` with `reader`, at most `reader.batchSize` per request, one
 * request at a time, and returns one `BatchRead` per item, in order.
 *
 * A request that fails at GitHub's gateway (502, 503 or 504) is split in
 * two and each half read again. A single item that still fails is read once
 * more without its check result, when `reader` has such a read; a warning is
 * logged either way, because the item's check result is then unknown or the
 * item is not read at all. An item left unread is `deferred`.
 *
 * Every request is taken from `budget`; once it is spent, the items left are
 * `deferred`. Fails with any other error, which is never worth a retry in a
 * smaller batch: a refusal, a rate limit or a malformed answer would be the
 * same for half the batch.
 */
const readInBatches = <T, A>(
  items: ReadonlyArray<T>,
  reader: BatchReader<T, A>,
  budget: ReadBudget,
): Effect.Effect<ReadonlyArray<BatchRead<A>>, GraphqlError, HttpClient.HttpClient> => {
  const deferAll = (group: ReadonlyArray<T>): ReadonlyArray<BatchRead<A>> =>
    group.map(() => ({ status: "deferred" }));

  const readAlone = (item: T, error: GithubHttpError) =>
    Effect.gen(function* () {
      const lighter = reader.readWithoutChecks(item);
      if (lighter === undefined || !budget.trySpend()) {
        yield* Effect.logWarning(
          `GitHub's gateway failed to read ${reader.describe(item)} (${describeGatewayFailure(error)}), so it is left for a later poll.`,
        );
        return { status: "deferred", error } as const;
      }
      const retried = yield* Effect.result(lighter);
      if (Result.isSuccess(retried)) {
        yield* Effect.logWarning(
          `GitHub's gateway failed to read ${reader.describe(item)} (${describeGatewayFailure(error)}), so it was read without its check result.`,
        );
        return { status: "read", value: retried.success } as const;
      }
      if (!isGatewayFailure(retried.failure)) return yield* Effect.fail(retried.failure);
      budget.recordGatewayFailure(retried.failure);
      yield* Effect.logWarning(
        `GitHub's gateway failed to read ${reader.describe(item)} even without its check result (${describeGatewayFailure(retried.failure)}), so it is left for a later poll.`,
      );
      return { status: "deferred", error: retried.failure } as const;
    });

  const readGroup = (
    group: ReadonlyArray<T>,
  ): Effect.Effect<ReadonlyArray<BatchRead<A>>, GraphqlError, HttpClient.HttpClient> =>
    Effect.gen(function* () {
      if (!budget.trySpend()) return deferAll(group);
      const read = yield* Effect.result(reader.readBatch(group));
      if (Result.isSuccess(read)) {
        return read.success.map((value) => ({ status: "read", value }) as const);
      }
      if (!isGatewayFailure(read.failure)) return yield* Effect.fail(read.failure);
      const error = read.failure;
      budget.recordGatewayFailure(error);
      // The failure that spent the budget is what left these items unread.
      if (budget.readStopReason() !== undefined) {
        return group.map(() => ({ status: "deferred", error }) as const);
      }
      if (group.length === 1) return [yield* readAlone(group[0]!, error)];
      const middle = Math.ceil(group.length / 2);
      return [
        ...(yield* readGroup(group.slice(0, middle))),
        ...(yield* readGroup(group.slice(middle))),
      ];
    });

  return Effect.gen(function* () {
    const reads: Array<BatchRead<A>> = [];
    for (let start = 0; start < items.length; start += reader.batchSize) {
      reads.push(...(yield* readGroup(items.slice(start, start + reader.batchSize))));
    }
    return reads;
  });
};

// ---------------------------------------------------------------------------
// Named things
// ---------------------------------------------------------------------------

/**
 * One thing to read. An `item` is a pull request or an issue, whichever the
 * number names. `withoutChecks` reads a pull request without its check
 * result (`PullRequestFieldsWithoutChecks`).
 */
export type ReadTarget =
  | {
      readonly kind: "pr" | "issue" | "item";
      readonly repo: string;
      readonly number: number;
      readonly withoutChecks?: boolean;
    }
  | { readonly kind: "repo"; readonly repo: string };

/** A thing GitHub answered for: a repository, or a pull request or an issue. */
export type FoundTarget =
  | { readonly kind: "repo"; readonly repository: RepositoryNode }
  | { readonly kind: "item"; readonly item: ItemNode };

/** What one read of one target found, with the account the token belongs to. */
export interface TargetAnswer {
  /** The thing, or null when GitHub answered `null`: deleted, or not visible to the token. */
  readonly found: FoundTarget | null;
  readonly viewerLogin: string;
  /** True when a pull request was read without its check result. */
  readonly checksOmitted: boolean;
}

/** The GraphQL field of a repository that returns each kind of item. */
const ITEM_FIELDS = { pr: "pullRequest", issue: "issue", item: "issueOrPullRequest" } as const;

/** Returns the fragment spreads that read a target of this kind. */
const buildItemSpreads = (kind: "pr" | "issue" | "item", withoutChecks: boolean): string => {
  const pullRequest = withoutChecks ? "...PullRequestFieldsWithoutChecks" : "...PullRequestFields";
  if (kind === "pr") return pullRequest;
  if (kind === "issue") return "...IssueFields";
  return `${pullRequest} ...IssueFields`;
};

/** Checks whether a target is read with `PullRequestFieldsWithoutChecks`. */
const isReadWithoutChecks = (target: ReadTarget): boolean =>
  target.kind !== "repo" && target.kind !== "issue" && target.withoutChecks === true;

/**
 * Returns the GraphQL selection that reads `target` under the alias
 * `t<index>`. The owner, name and number are variables `$o<index>`,
 * `$n<index>` and `$i<index>`, never text pasted into the query.
 */
const buildSelection = (target: ReadTarget, index: number): string => {
  const repository = `t${String(index)}: repository(owner: $o${String(index)}, name: $n${String(index)})`;
  if (target.kind === "repo") return `${repository} { ...RepositoryFields }`;
  const spreads = buildItemSpreads(target.kind, target.withoutChecks === true);
  return `${repository} { ${ITEM_FIELDS[target.kind]}(number: $i${String(index)}) { ${spreads} } }`;
};

/**
 * Decodes the answer to one alias. Returns null when GitHub answered `null`
 * for the thing or its repository. Fails with a `PluginError` when the alias
 * is missing or lacks fields: a missing answer is never read as `null`.
 */
const decodeTargetAnswer = (
  target: ReadTarget,
  value: unknown,
): Effect.Effect<FoundTarget | null, GraphqlError> => {
  if (target.kind === "repo") {
    return Effect.map(
      decodeGithubValue(Schema.NullOr(RepositoryNode), value, "a repository"),
      (repository) => (repository === null ? null : { kind: "repo", repository }),
    );
  }
  const field = ITEM_FIELDS[target.kind];
  const item = isReadWithoutChecks(target) ? ItemNodeWithoutChecks : ItemNode;
  return Effect.flatMap(
    decodeGithubValue(
      Schema.NullOr(Schema.Record(Schema.String, Schema.NullOr(item))),
      value,
      "an item",
    ),
    (answer): Effect.Effect<FoundTarget | null, GraphqlError> => {
      if (answer === null) return Effect.succeed(null);
      const node = answer[field];
      if (node === undefined) {
        return Effect.fail(
          new PluginError({ message: `GitHub returned an item without the field ${field}.` }),
        );
      }
      return Effect.succeed(node === null ? null : { kind: "item", item: node });
    },
  );
};

/**
 * Reads `targets` in one GraphQL request with one alias per target, and
 * returns one answer per target, in order. Sends no request for no targets.
 * Fails as `fetchGraphql` fails.
 */
const readTargetBatch = (
  token: string,
  targets: ReadonlyArray<ReadTarget>,
): Effect.Effect<ReadonlyArray<TargetAnswer>, GraphqlError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    if (targets.length === 0) return [];

    const declarations: Array<string> = [];
    const variables: Record<string, string | number> = {};
    for (const [index, target] of targets.entries()) {
      const { owner, name } = splitRepoName(target.repo);
      declarations.push(`$o${String(index)}: String!`, `$n${String(index)}: String!`);
      variables[`o${String(index)}`] = owner;
      variables[`n${String(index)}`] = name;
      if (target.kind !== "repo") {
        declarations.push(`$i${String(index)}: Int!`);
        variables[`i${String(index)}`] = target.number;
      }
    }
    const readsPullRequest = (target: ReadTarget) => target.kind === "pr" || target.kind === "item";
    const fragments = buildFragments({
      pullRequest: targets.some(
        (target) => readsPullRequest(target) && !isReadWithoutChecks(target),
      ),
      pullRequestWithoutChecks: targets.some(isReadWithoutChecks),
      issue: targets.some(({ kind }) => kind === "issue" || kind === "item"),
    });
    const query = `query (${declarations.join(", ")}) {
  viewer { login }
  ${targets.map(buildSelection).join("\n  ")}
}
${fragments}`;

    const data = yield* fetchGraphql(token, query, variables, { tolerateMissing: true });
    const answer = yield* decodeGithubValue(
      Schema.Record(Schema.String, Schema.Unknown),
      data,
      "the things asked for",
    );
    const viewer = yield* decodeGithubValue(ViewerNode, answer["viewer"], "the viewer");
    const answers: Array<TargetAnswer> = [];
    for (const [index, target] of targets.entries()) {
      answers.push({
        found: yield* decodeTargetAnswer(target, answer[`t${String(index)}`]),
        viewerLogin: viewer.login,
        checksOmitted: isReadWithoutChecks(target),
      });
    }
    return answers;
  });

/** Builds the observation of a thing a read found, with these concerns. */
export const buildFoundObservation = (
  found: FoundTarget,
  viewerLogin: string,
  concerns: ReadonlyArray<EntityConcern>,
): EntityObservation =>
  found.kind === "repo"
    ? buildRepositoryObservation(found.repository)
    : buildItemObservation(found.item, viewerLogin, concerns);

/**
 * Reads `targets` in one GraphQL request with one alias per target, and
 * returns one entry per target, in order: its observation, or undefined when
 * GitHub answers `null` (deleted, or not visible to the token). GitHub says
 * the same for both, so the callers decide what undefined means. Sends no
 * request for no targets. Fails as `fetchGraphql` fails. Meant for the few
 * things a lookup names; the feed reads with `readTargetsInBatches`.
 */
export const readTargets = (
  token: string,
  targets: ReadonlyArray<ReadTarget>,
): Effect.Effect<
  ReadonlyArray<EntityObservation | undefined>,
  GraphqlError,
  HttpClient.HttpClient
> =>
  Effect.map(readTargetBatch(token, targets), (answers) =>
    answers.map(({ found, viewerLogin }) =>
      found === null ? undefined : buildFoundObservation(found, viewerLogin, []),
    ),
  );

/** The most targets one request of `readTargetsInBatches` reads. */
const MAX_TARGET_BATCH = 15;

/** Returns how a log line names a target, such as `acme/storefront-web#12`. */
const describeTarget = (target: ReadTarget): string =>
  target.kind === "repo" ? target.repo : `${target.repo}#${String(target.number)}`;

/**
 * Reads `targets` at most `MAX_TARGET_BATCH` per request, as `readInBatches`
 * describes, and returns one `BatchRead` per target, in order. A pull request
 * that fails alone is read again without its check result. Fails as
 * `fetchGraphql` fails, except for a failure at GitHub's gateway.
 */
export const readTargetsInBatches = (
  token: string,
  targets: ReadonlyArray<ReadTarget>,
  budget: ReadBudget,
): Effect.Effect<ReadonlyArray<BatchRead<TargetAnswer>>, GraphqlError, HttpClient.HttpClient> =>
  readInBatches(
    targets,
    {
      batchSize: MAX_TARGET_BATCH,
      readBatch: (batch) => readTargetBatch(token, batch),
      readWithoutChecks: (target) =>
        target.kind === "repo" || target.kind === "issue" || target.withoutChecks === true
          ? undefined
          : Effect.map(
              readTargetBatch(token, [{ ...target, withoutChecks: true }]),
              (answers) => answers[0]!,
            ),
      describe: describeTarget,
    },
    budget,
  );

/** Parses a ref this plugin built, or returns undefined for one it cannot read. */
export const parseRefTarget = (ref: string): ReadTarget | undefined => {
  const item = parseItemRef(ref);
  if (item !== undefined) return item;
  const repo = parseRepoRef(ref);
  return repo === undefined ? undefined : { kind: "repo", repo };
};

/**
 * Reads the pull requests, issues and repositories that `refs` name, in one
 * request (`readTargets`). A ref that names nothing this plugin can read, or
 * that GitHub answers with `null`, is `missing`. Fails as `fetchGraphql` fails.
 */
export const readEntitiesByRef = (
  token: string,
  refs: ReadonlyArray<string>,
): Effect.Effect<
  {
    readonly observations: ReadonlyArray<EntityObservation>;
    readonly missing: ReadonlyArray<string>;
  },
  GraphqlError,
  HttpClient.HttpClient
> =>
  Effect.gen(function* () {
    const readable = refs.flatMap((ref) => {
      const target = parseRefTarget(ref);
      return target === undefined ? [] : [{ ref, target }];
    });
    const answers = yield* readTargets(
      token,
      readable.map(({ target }) => target),
    );
    const observations = answers.flatMap((answer) => (answer === undefined ? [] : [answer]));
    const answered = new Set(
      readable.filter((_, index) => answers[index] !== undefined).map(({ ref }) => ref),
    );
    return { observations, missing: refs.filter((ref) => !answered.has(ref)) };
  });

// ---------------------------------------------------------------------------
// Branches
// ---------------------------------------------------------------------------

/** How many pull requests of one branch a read lists, newest first. A branch rarely has more. */
const PULL_REQUESTS_PER_BRANCH = 5;

/**
 * The most branches one request of `readPullRequestsByBranch` reads. Each
 * lists up to `PULL_REQUESTS_PER_BRANCH` pull requests, so a request reads
 * at most 15, as many as `MAX_TARGET_BATCH`.
 */
const MAX_BRANCH_BATCH = 3;

/**
 * Returns the owner and name of the repository a remote such as
 * `github.com/owner/repo` names, or undefined for an address that is not a
 * GitHub repository GitHub would allow.
 */
const parseGithubRemote = (remote: string): { owner: string; name: string } | undefined => {
  if (!remote.startsWith(GITHUB_REMOTE_PREFIX)) return undefined;
  const repo = parseRepoRef(`github:repo:${remote.slice(GITHUB_REMOTE_PREFIX.length)}`);
  return repo === undefined ? undefined : splitRepoName(repo);
};

/** A tracked branch on a GitHub repository, with the repository's owner and name. */
interface ReadableBranch extends TrackedBranch {
  readonly owner: string;
  readonly name: string;
}

/** The pull requests one branch read found, with the account the token belongs to. */
interface BranchAnswer {
  readonly pullRequests: ReadonlyArray<ItemNode>;
  readonly viewerLogin: string;
  readonly checksOmitted: boolean;
}

/**
 * Reads, in one request with one alias per branch, the pull requests whose
 * head is each of `branches`, and returns one answer per branch, in order. A
 * pull request is kept only when its head lives on the branch's own remote,
 * so a fork's pull request that happens to use the same branch name is left
 * out. Fails as `fetchGraphql` fails.
 */
const readBranchBatch = (
  token: string,
  branches: ReadonlyArray<ReadableBranch>,
  withoutChecks: boolean,
): Effect.Effect<ReadonlyArray<BranchAnswer>, GraphqlError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const declarations: Array<string> = [];
    const variables: Record<string, string> = {};
    const selections: Array<string> = [];
    const spread = withoutChecks ? "...PullRequestFieldsWithoutChecks" : "...PullRequestFields";
    for (const [index, { owner, name, branch }] of branches.entries()) {
      const i = String(index);
      declarations.push(`$o${i}: String!`, `$n${i}: String!`, `$b${i}: String!`);
      variables[`o${i}`] = owner;
      variables[`n${i}`] = name;
      variables[`b${i}`] = branch;
      selections.push(
        `b${i}: repository(owner: $o${i}, name: $n${i}) { pullRequests(headRefName: $b${i}, first: ${String(PULL_REQUESTS_PER_BRANCH)}, states: [OPEN, MERGED, CLOSED], orderBy: { field: CREATED_AT, direction: DESC }) { nodes { ${spread} } } }`,
      );
    }
    const query = `query (${declarations.join(", ")}) {
  viewer { login }
  ${selections.join("\n  ")}
}
${buildFragments({ pullRequest: !withoutChecks, pullRequestWithoutChecks: withoutChecks, issue: false })}`;

    const data = yield* fetchGraphql(token, query, variables, { tolerateMissing: true });
    const answer = yield* decodeGithubValue(
      Schema.Record(Schema.String, Schema.Unknown),
      data,
      "the branches asked for",
    );
    const viewer = yield* decodeGithubValue(ViewerNode, answer["viewer"], "the viewer");
    const node = withoutChecks ? PullRequestNodeWithoutChecks : PullRequestNode;
    const answers: Array<BranchAnswer> = [];
    for (const [index, { remote }] of branches.entries()) {
      const nodes = (yield* decodeGithubValue(
        Schema.NullOr(
          Schema.Struct({
            pullRequests: Schema.Struct({
              nodes: Schema.NullOr(Schema.Array(Schema.NullOr(node))),
            }),
          }),
        ),
        answer[`b${String(index)}`],
        "the pull requests of a branch",
      ))?.pullRequests.nodes;
      answers.push({
        pullRequests: (nodes ?? []).flatMap((pullRequest) =>
          pullRequest === null ||
          pullRequest.headRepository === null ||
          buildRemote(pullRequest.headRepository.nameWithOwner) !== remote
            ? []
            : [pullRequest],
        ),
        viewerLogin: viewer.login,
        checksOmitted: withoutChecks,
      });
    }
    return answers;
  });

/** What `readPullRequestsByBranch` found. */
export interface BranchPullRequests {
  /** The pull requests found, each once, with the account the token belongs to. */
  readonly found: ReadonlyArray<{
    readonly pullRequest: ItemNode;
    readonly viewerLogin: string;
    readonly checksOmitted: boolean;
  }>;
  /** How many branches were left unread, and the last gateway failure among them. */
  readonly deferred: number;
  readonly lastGatewayFailure?: GithubHttpError;
}

/**
 * Reads the pull requests whose head is each of `branches`, open, merged or
 * closed, at most `MAX_BRANCH_BATCH` branches per request, as
 * `readInBatches` describes. A branch on an address that is not a GitHub
 * repository is skipped. A pull request found through two branches is
 * returned once, as the newer read. Sends no request when no branch is
 * left. Fails as `fetchGraphql` fails, except for a failure at GitHub's
 * gateway.
 */
export const readPullRequestsByBranch = (
  token: string,
  branches: ReadonlyArray<TrackedBranch>,
  budget: ReadBudget,
): Effect.Effect<BranchPullRequests, GraphqlError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const readable = branches.flatMap((branch) => {
      const repository = parseGithubRemote(branch.remote);
      return repository === undefined ? [] : [{ ...branch, ...repository }];
    });
    const reads = yield* readInBatches(
      readable,
      {
        batchSize: MAX_BRANCH_BATCH,
        readBatch: (batch) => readBranchBatch(token, batch, false),
        readWithoutChecks: (branch) =>
          Effect.map(readBranchBatch(token, [branch], true), (answers) => answers[0]!),
        describe: ({ remote, branch }) => `the pull requests of ${remote} ${branch}`,
      },
      budget,
    );
    const found = new Map<string, BranchPullRequests["found"][number]>();
    let deferred = 0;
    let lastGatewayFailure: GithubHttpError | undefined;
    for (const read of reads) {
      if (read.status === "deferred") {
        deferred += 1;
        lastGatewayFailure = read.error ?? lastGatewayFailure;
        continue;
      }
      const { viewerLogin, checksOmitted } = read.value;
      for (const pullRequest of read.value.pullRequests) {
        const ref = buildItemRef({
          repo: pullRequest.repository.nameWithOwner,
          kind: "pr",
          number: pullRequest.number,
        });
        const earlier = found.get(ref);
        if (earlier === undefined || earlier.pullRequest.updatedAt < pullRequest.updatedAt) {
          found.set(ref, { pullRequest, viewerLogin, checksOmitted });
        }
      }
    }
    return {
      found: [...found.values()],
      deferred,
      ...(lastGatewayFailure === undefined ? {} : { lastGatewayFailure }),
    };
  });

// ---------------------------------------------------------------------------
// Searches
// ---------------------------------------------------------------------------

const SEARCH_QUERY = `
query ($query: String!, $first: Int!, $after: String) {
  viewer { login }
  search(query: $query, type: ISSUE, first: $first, after: $after) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes { ...PullRequestFields ...IssueFields }
  }
}
${ITEM_FRAGMENTS}`;

const SearchPage = Schema.Struct({
  viewer: ViewerNode,
  search: Schema.Struct({
    issueCount: Schema.Int,
    pageInfo: Schema.Struct({
      hasNextPage: Schema.Boolean,
      endCursor: Schema.NullOr(Schema.String),
    }),
    nodes: Schema.NullOr(Schema.Array(Schema.NullOr(ItemNode))),
  }),
});

export type SearchPage = Schema.Schema.Type<typeof SearchPage>;

/**
 * Reads one page of a search for pull requests and issues with every field:
 * the `first` results after the cursor `after`, or the best ones when `after`
 * is null. The nodes are not turned into observations, so the caller can add
 * concerns (`buildItemObservation`). Fails as `fetchGraphql` fails.
 */
export const readSearchPage = (
  token: string,
  search: { readonly query: string; readonly first: number; readonly after: string | null },
): Effect.Effect<SearchPage, GraphqlError, HttpClient.HttpClient> =>
  Effect.flatMap(fetchGraphql(token, SEARCH_QUERY, search), (data) =>
    decodeGithubValue(SearchPage, data, "a page of search results"),
  );

/**
 * The light search of the inventory: only what tells which items concern the
 * user and whether they changed. GitHub answers it quickly however heavy the
 * items are; their details are read apart, in small batches.
 */
const INVENTORY_SEARCH_QUERY = `
query ($query: String!, $first: Int!, $after: String) {
  viewer { login }
  search(query: $query, type: ISSUE, first: $first, after: $after) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes {
      ... on PullRequest { __typename number updatedAt repository { ...RepositoryFields } }
      ... on Issue { __typename number updatedAt repository { ...RepositoryFields } }
    }
  }
}
${REPOSITORY_FRAGMENT}`;

/** A pull request or an issue as the inventory search lists it. */
const IndexedItemNode = Schema.Struct({
  __typename: Schema.Literals(["PullRequest", "Issue"]),
  number: Schema.Int,
  updatedAt: Schema.String,
  repository: RepositoryNode,
});

export type IndexedItemNode = Schema.Schema.Type<typeof IndexedItemNode>;

const InventoryPage = Schema.Struct({
  viewer: ViewerNode,
  search: Schema.Struct({
    issueCount: Schema.Int,
    pageInfo: Schema.Struct({
      hasNextPage: Schema.Boolean,
      endCursor: Schema.NullOr(Schema.String),
    }),
    nodes: Schema.NullOr(Schema.Array(Schema.NullOr(IndexedItemNode))),
  }),
});

export type InventoryPage = Schema.Schema.Type<typeof InventoryPage>;

/**
 * Reads one page of the inventory search: the `first` results after the
 * cursor `after`, with only their kind, number, repository and last update.
 * Fails as `fetchGraphql` fails.
 */
export const readInventoryPage = (
  token: string,
  search: { readonly query: string; readonly first: number; readonly after: string | null },
): Effect.Effect<InventoryPage, GraphqlError, HttpClient.HttpClient> =>
  Effect.flatMap(fetchGraphql(token, INVENTORY_SEARCH_QUERY, search), (data) =>
    decodeGithubValue(InventoryPage, data, "a page of search results"),
  );
