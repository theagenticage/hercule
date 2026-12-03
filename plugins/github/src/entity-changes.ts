/**
 * Reads what a pull request changes, for a change review: its files with
 * their patches, one page at a time, and its review threads. Read when a
 * client asks, and never stored.
 *
 * - Files come from REST (`pulls/{number}/files`), 100 a page, and every page
 *   also reads the pull request itself, so each carries the current base and
 *   head commits and totals. GitHub lists at most 3,000 files of a pull
 *   request.
 * - Review threads come from one GraphQL request: the newest 100, with the
 *   first 20 comments of each.
 */
import { Effect, Schema } from "effect";
import type * as HttpClient from "effect/http/HttpClient";
import {
  MAX_CHANGED_FILES_PER_PAGE,
  MAX_REVIEW_THREAD_COMMENTS,
  MAX_REVIEW_THREADS,
  PluginError,
  type EntityChangesDraft,
  type EntityReviewThreadsDraft,
  type FileDiffDraft,
  type ReviewThreadDraft,
} from "@hercule/plugin-host";
import {
  decodeGithubValue,
  fetchFeedResponse,
  fetchGraphql,
  type FeedError,
} from "./github-client";
import { parseItemRef, splitRepoName } from "./subject";

/** The most files GitHub lists for one pull request, and so the most pages. */
const MAX_LISTED_FILES = 3000;

/** The last page GitHub can list, at 100 files a page. */
const LAST_PAGE = MAX_LISTED_FILES / MAX_CHANGED_FILES_PER_PAGE;

/** A cursor: the number of a page of files, from 2 to `LAST_PAGE`. The first page has none. */
const PAGE_CURSOR = /^[1-9][0-9]?$/;

/** The fields of a pull request each page of files carries. */
const PullRequestTotals = Schema.Struct({
  base: Schema.Struct({ sha: Schema.String }),
  head: Schema.Struct({ sha: Schema.String }),
  additions: Schema.Int,
  deletions: Schema.Int,
  changed_files: Schema.Int,
});

/**
 * Every `status` GitHub gives a file of a pull request, and the change it is
 * here. A copy is a new file, and `changed` (its mode changed, and maybe its
 * content) is a modification. An `unchanged` file is no change, and is left
 * out.
 */
const CHANGE_OF_STATUS = {
  added: "added",
  removed: "removed",
  modified: "modified",
  renamed: "renamed",
  copied: "added",
  changed: "modified",
  unchanged: null,
} as const satisfies Record<string, FileDiffDraft["change"] | null>;

type GithubFileStatus = keyof typeof CHANGE_OF_STATUS;

/** The fields of one changed file GitHub lists. `patch` holds the hunks alone, and is absent when GitHub sends none. */
const GithubChangedFile = Schema.Struct({
  filename: Schema.String,
  previous_filename: Schema.optionalKey(Schema.String),
  status: Schema.Literals(Object.keys(CHANGE_OF_STATUS) as Array<GithubFileStatus>),
  additions: Schema.Int,
  deletions: Schema.Int,
  patch: Schema.optionalKey(Schema.String),
});

type GithubChangedFile = typeof GithubChangedFile.Type;

/**
 * Returns the header lines git writes before the hunks of a file: `diff
 * --git`, `rename` or `copy` lines when the file moved or was copied, then
 * `---` and `+++` when there are hunks. A file that was only renamed has no
 * hunks, and so no `---` and `+++`, as in git.
 */
const buildPatchHeader = (file: GithubChangedFile, hasHunks: boolean): ReadonlyArray<string> => {
  const oldPath = file.previous_filename ?? file.filename;
  return [
    `diff --git a/${oldPath} b/${file.filename}`,
    ...(file.status === "renamed"
      ? [`rename from ${oldPath}`, `rename to ${file.filename}`]
      : file.status === "copied"
        ? [`copy from ${oldPath}`, `copy to ${file.filename}`]
        : []),
    ...(hasHunks
      ? [
          file.status === "added" ? "--- /dev/null" : `--- a/${oldPath}`,
          file.status === "removed" ? "+++ /dev/null" : `+++ b/${file.filename}`,
        ]
      : []),
  ];
};

/**
 * Converts a file GitHub lists into a `FileDiffDraft`, or returns undefined
 * for an `unchanged` file. GitHub sends the hunks alone, so the git header
 * lines are written before them, which makes `patch` a complete unified
 * patch. When GitHub sends no patch:
 *
 * - a rename with no lines added or removed is a rename alone: its patch is
 *   the header with no hunk;
 * - any other file with no lines added or removed is binary (GitHub counts
 *   no lines of a binary file);
 * - a file with lines added or removed has a patch too large for GitHub to
 *   send.
 */
export const convertChangedFile = (file: GithubChangedFile): FileDiffDraft | undefined => {
  const change = CHANGE_OF_STATUS[file.status];
  if (change === null) return undefined;
  const counted = file.additions > 0 || file.deletions > 0;
  const base = {
    path: file.filename,
    previousPath: change === "renamed" ? (file.previous_filename ?? null) : null,
    change,
    additions: file.additions,
    deletions: file.deletions,
  };
  if (file.patch !== undefined && file.patch !== "") {
    const header = buildPatchHeader(file, true);
    return { ...base, binary: false, patch: [...header, file.patch].join("\n") };
  }
  if (change === "renamed" && !counted) {
    return { ...base, binary: false, patch: buildPatchHeader(file, false).join("\n") };
  }
  return counted
    ? { ...base, binary: false, patch: null, patchOmitted: "tooLarge" }
    : { ...base, binary: true, patch: null, patchOmitted: "binary" };
};

/**
 * Returns the number of the page `cursor` names, 1 for none, or undefined
 * for a cursor this plugin never wrote. A cursor is only ever a page number,
 * and the request it leads to is built here, so no cursor can send the
 * token anywhere but to this pull request's files.
 */
const parsePageCursor = (cursor: string | null): number | undefined => {
  if (cursor === null) return 1;
  if (!PAGE_CURSOR.test(cursor)) return undefined;
  const page = Number(cursor);
  return page >= 2 && page <= LAST_PAGE ? page : undefined;
};

/**
 * Reads one page of the files of the pull request `ref` names: the first
 * for a null `cursor`, else the page the `nextCursor` of the page before it
 * named. The pull request itself is read beside it, so the page carries the
 * base and head commits and the totals as they are now. On the last page,
 * `truncated` is true when GitHub stopped listing before the pull request's
 * end (it lists at most 3,000 files). Fails as `fetchFeedResponse` fails,
 * and with a `PluginError` when `ref` is no pull request's or `cursor` is no
 * cursor this plugin wrote.
 */
export const readPullRequestFiles = (
  token: string,
  ref: string,
  cursor: string | null,
): Effect.Effect<EntityChangesDraft, FeedError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const item = parseItemRef(ref);
    if (item?.kind !== "pr") {
      return yield* new PluginError({
        message: `GitHub reads the files of a pull request, and ${ref} is not one.`,
      });
    }
    const page = parsePageCursor(cursor);
    if (page === undefined) {
      return yield* new PluginError({
        message: `The cursor ${String(cursor)} names no page of files of ${ref}. Read the first page again.`,
      });
    }
    const path = `/repos/${item.repo}/pulls/${String(item.number)}`;
    const [pullResponse, filesResponse] = yield* Effect.all(
      [
        fetchFeedResponse({ method: "GET", path, token }),
        fetchFeedResponse({
          method: "GET",
          path: `${path}/files`,
          token,
          query: { per_page: String(MAX_CHANGED_FILES_PER_PAGE), page: String(page) },
        }),
      ],
      { concurrency: 2 },
    );
    const pull = yield* decodeGithubValue(PullRequestTotals, pullResponse.body, "a pull request");
    const files = yield* decodeGithubValue(
      Schema.Array(GithubChangedFile),
      filesResponse.body,
      "the files of a pull request",
    );
    const hasNextPage = filesResponse.nextPageUrl !== undefined && page < LAST_PAGE;
    const listed = (page - 1) * MAX_CHANGED_FILES_PER_PAGE + files.length;
    return {
      base: pull.base.sha,
      head: pull.head.sha,
      additions: pull.additions,
      deletions: pull.deletions,
      files: files.flatMap((file) => convertChangedFile(file) ?? []),
      ...(hasNextPage ? { nextCursor: String(page + 1) } : {}),
      truncated: !hasNextPage && pull.changed_files > listed,
    };
  });

/** The fields of one review comment the read asks for. `author` is null for a deleted account. */
const GithubReviewComment = Schema.Struct({
  author: Schema.NullOr(Schema.Struct({ login: Schema.String })),
  body: Schema.String,
  createdAt: Schema.String,
  url: Schema.String,
  diffHunk: Schema.String,
});

/** The fields of one review thread the read asks for. */
const GithubReviewThread = Schema.Struct({
  id: Schema.String,
  path: Schema.String,
  diffSide: Schema.Literals(["LEFT", "RIGHT"]),
  line: Schema.NullOr(Schema.Int),
  startLine: Schema.NullOr(Schema.Int),
  originalLine: Schema.NullOr(Schema.Int),
  originalStartLine: Schema.NullOr(Schema.Int),
  isResolved: Schema.Boolean,
  isOutdated: Schema.Boolean,
  comments: Schema.Struct({
    nodes: Schema.NullOr(Schema.Array(Schema.NullOr(GithubReviewComment))),
  }),
});

type GithubReviewThread = typeof GithubReviewThread.Type;

const ReviewThreadsAnswer = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({
      pullRequest: Schema.NullOr(
        Schema.Struct({
          reviewThreads: Schema.Struct({
            totalCount: Schema.Int,
            nodes: Schema.NullOr(Schema.Array(Schema.NullOr(GithubReviewThread))),
          }),
        }),
      ),
    }),
  ),
});

/** The login GitHub shows for an account that was deleted. */
const DELETED_ACCOUNT = "ghost";

/**
 * Converts a review thread GitHub returned into a `ReviewThreadDraft`, or
 * returns undefined for a thread with no comment left. An outdated thread
 * has no `line`, and its range is numbered as `originalLine` is, so its
 * `startLine` is GitHub's `originalStartLine`. The hunk is the first
 * comment's: GitHub keeps it on each comment, not on the thread.
 */
export const convertReviewThread = (thread: GithubReviewThread): ReviewThreadDraft | undefined => {
  const comments = (thread.comments.nodes ?? []).flatMap((comment) =>
    comment === null ? [] : [comment],
  );
  const first = comments[0];
  if (first === undefined) return undefined;
  return {
    id: thread.id,
    path: thread.path,
    side: thread.diffSide === "LEFT" ? "old" : "new",
    startLine: thread.isOutdated ? thread.originalStartLine : thread.startLine,
    line: thread.isOutdated ? null : thread.line,
    originalLine: thread.originalLine,
    resolved: thread.isResolved,
    outdated: thread.isOutdated,
    diffHunk: first.diffHunk,
    comments: comments.map((comment) => ({
      author: { name: comment.author?.login ?? DELETED_ACCOUNT },
      body: comment.body,
      createdAt: comment.createdAt,
      url: comment.url,
    })),
  };
};

/**
 * Reads the review threads of the pull request `ref` names, in one GraphQL
 * request: the newest 100, the open ones first, then the resolved ones,
 * newest first in each, each with its first 20 comments. `truncated` is true
 * when the pull request has more threads. Fails as `fetchGraphql` fails, and
 * with a `PluginError` when `ref` is no pull request's or GitHub answers
 * `null`: GitHub says the same for a pull request that does not exist and
 * for one the token may not see.
 */
export const readPullRequestReviewThreads = (
  token: string,
  ref: string,
): Effect.Effect<EntityReviewThreadsDraft, FeedError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const item = parseItemRef(ref);
    if (item?.kind !== "pr") {
      return yield* new PluginError({
        message: `GitHub reads the review threads of a pull request, and ${ref} is not one.`,
      });
    }
    const { owner, name } = splitRepoName(item.repo);
    const query = `query ($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    reviewThreads(last: ${String(MAX_REVIEW_THREADS)}) { totalCount nodes {
      id path diffSide line startLine originalLine originalStartLine isResolved isOutdated
      comments(first: ${String(MAX_REVIEW_THREAD_COMMENTS)}) { nodes { author { login } body createdAt url diffHunk } }
    } }
  } }
}`;
    const data = yield* fetchGraphql(
      token,
      query,
      { owner, name, number: item.number },
      { tolerateMissing: true },
    );
    const answer = yield* decodeGithubValue(ReviewThreadsAnswer, data, "review threads");
    const threads = answer.repository?.pullRequest?.reviewThreads;
    if (threads === undefined) {
      return yield* new PluginError({
        message: `GitHub could not find ${ref}. It may be deleted, or this Connection's token may not see it.`,
      });
    }
    const nodes = (threads.nodes ?? []).flatMap((thread) => (thread === null ? [] : [thread]));
    // GitHub lists threads oldest first, so the reversed list is newest first.
    const newestFirst = nodes.toReversed().flatMap((thread) => convertReviewThread(thread) ?? []);
    return {
      threads: [
        ...newestFirst.filter((thread) => !thread.resolved),
        ...newestFirst.filter((thread) => thread.resolved),
      ],
      truncated: threads.totalCount > nodes.length,
    };
  });
