/**
 * Reads what a pull request changes, for a change review: its files with
 * their patches, one page at a time, and its review threads. Read when a
 * client asks, and never stored.
 *
 * - Files come from REST (`pulls/{number}/files`), 100 a page. Every page
 *   reads the pull request itself before and after its files, so it carries
 *   the base and head commits and totals its files belong to. GitHub lists
 *   at most 3,000 files of a pull request.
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
  type ChangeComment,
  type EntityReviewThreadsDraft,
  type FileDiffDraft,
  type PublishedComment,
  type ReviewThreadDraft,
} from "@hercule/plugin-host";
import {
  decodeGithubValue,
  fetchFeedResponse,
  fetchGraphql,
  type FeedError,
} from "./github-client";
import { readGithubExplanation } from "./api";
import { buildItemUrl, parseItemRef, splitRepoName } from "./subject";

/** The most files GitHub lists for one pull request, and so the most pages. */
const MAX_LISTED_FILES = 3000;

/** The last page GitHub can list, at 100 files a page. */
const LAST_PAGE = MAX_LISTED_FILES / MAX_CHANGED_FILES_PER_PAGE;

/** A cursor: the number of a page of files, from 2 to `LAST_PAGE`. The first page has none. */
const PAGE_CURSOR = /^[1-9][0-9]?$/;

/** How many times a page of files is read when the pull request moves while it is read. */
const MAX_PAGE_READS = 3;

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

/** The C escapes git writes in a quoted path, by the character they stand for. */
const C_ESCAPES: Readonly<Record<string, string>> = {
  "\x07": "\\a",
  "\b": "\\b",
  "\t": "\\t",
  "\n": "\\n",
  "\v": "\\v",
  "\f": "\\f",
  "\r": "\\r",
  '"': '\\"',
  "\\": "\\\\",
};

/** The characters that make git quote a path: control characters, `"` and `\`. */
// eslint-disable-next-line no-control-regex -- the control characters are what git quotes.
const NEEDS_QUOTING = /[\x00-\x1f\x7f"\\]/g;

/**
 * Returns `path` as git writes it in a patch header: as it is, or, when it
 * holds a control character, `"` or `\`, in double quotes with those
 * written as C escapes (`\n`, `\t`, `\"`, `\\`, or three octal digits).
 * A file name may hold a line feed, so a header that wrote it as it is
 * could start a line that looks like another header or another file.
 * Characters past ASCII are written as they are, as git does with
 * `core.quotePath` off.
 */
export const quoteGitPath = (path: string): string =>
  path.search(NEEDS_QUOTING) === -1
    ? path
    : `"${path.replace(
        NEEDS_QUOTING,
        (character) =>
          C_ESCAPES[character] ?? `\\${character.charCodeAt(0).toString(8).padStart(3, "0")}`,
      )}"`;

/**
 * Returns the header lines git writes before the hunks of a file: `diff
 * --git`, `rename` or `copy` lines when the file moved or was copied, then
 * `---` and `+++` when there are hunks. A file that was only renamed has no
 * hunks, and so no `---` and `+++`, as in git.
 */
const buildPatchHeader = (file: GithubChangedFile, hasHunks: boolean): ReadonlyArray<string> => {
  const oldPath = file.previous_filename ?? file.filename;
  const newPath = file.filename;
  return [
    `diff --git ${quoteGitPath(`a/${oldPath}`)} ${quoteGitPath(`b/${newPath}`)}`,
    ...(file.status === "renamed"
      ? [`rename from ${quoteGitPath(oldPath)}`, `rename to ${quoteGitPath(newPath)}`]
      : file.status === "copied"
        ? [`copy from ${quoteGitPath(oldPath)}`, `copy to ${quoteGitPath(newPath)}`]
        : []),
    ...(hasHunks
      ? [
          file.status === "added" ? "--- /dev/null" : `--- ${quoteGitPath(`a/${oldPath}`)}`,
          file.status === "removed" ? "+++ /dev/null" : `+++ ${quoteGitPath(`b/${newPath}`)}`,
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
 * named. The pull request itself is read before and after the page, so the
 * page carries the base and head commits and the totals the files belong
 * to; when either commit moved in between, the page is read again, up to
 * `MAX_PAGE_READS` times. On the last page,
 * `truncated` is true when GitHub stopped listing before the pull request's
 * end (it lists at most 3,000 files). Fails as `fetchFeedResponse` fails,
 * and with a `PluginError` when `ref` is no pull request's, `cursor` is no
 * cursor this plugin wrote, or the pull request kept moving.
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
    for (let read = 1; read <= MAX_PAGE_READS; read++) {
      const pullResponse = yield* fetchFeedResponse({ method: "GET", path, token });
      const pull = yield* decodeGithubValue(PullRequestTotals, pullResponse.body, "a pull request");
      const filesResponse = yield* fetchFeedResponse({
        method: "GET",
        path: `${path}/files`,
        token,
        query: { per_page: String(MAX_CHANGED_FILES_PER_PAGE), page: String(page) },
      });
      // A push or a new base between the two reads would put one revision's
      // commits on another's files, so the pull request is read again. Its
      // ETag makes an unchanged one a 304, which GitHub does not count.
      const pullAfter = yield* fetchFeedResponse({
        method: "GET",
        path,
        token,
        ...(pullResponse.etag === undefined ? {} : { etag: pullResponse.etag }),
      });
      if (pullAfter.status !== 304) {
        const after = yield* decodeGithubValue(PullRequestTotals, pullAfter.body, "a pull request");
        if (after.base.sha !== pull.base.sha || after.head.sha !== pull.head.sha) continue;
      }
      const files = yield* decodeGithubValue(
        Schema.Array(GithubChangedFile),
        filesResponse.body,
        "the files of a pull request",
      );
      return buildFilesPage(pull, files, page, filesResponse.nextPageUrl !== undefined);
    }
    return yield* new PluginError({
      message: `${ref} moved to new commits while its files were read, ${String(MAX_PAGE_READS)} times. Try again once it settles.`,
    });
  });

/**
 * Builds a page of files from the pull request `pull` and the files GitHub
 * listed on page `page`. `hasNextLink` says whether GitHub linked a next
 * page. On the last page, `truncated` is true when the pull request changes
 * more files than were listed: GitHub lists at most 3,000.
 */
const buildFilesPage = (
  pull: typeof PullRequestTotals.Type,
  files: ReadonlyArray<GithubChangedFile>,
  page: number,
  hasNextLink: boolean,
): EntityChangesDraft => {
  const hasNextPage = hasNextLink && page < LAST_PAGE;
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
};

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

/** The part of the comment GitHub created that the post reads. */
const CreatedReviewComment = Schema.Struct({ html_url: Schema.String });

/**
 * Turns a refusal of GitHub's comment endpoint into a message the user can
 * act on, with GitHub's own words after it.
 */
const explainCommentRefusal = (status: number, body: Schema.Json, ref: string): string => {
  const explanation = readGithubExplanation(body);
  const detail = explanation === "" ? "" : ` GitHub said: ${explanation}`;
  if (status === 422 && /pending review/i.test(explanation)) {
    return `GitHub refused the comment because this Connection's account has a pending review on ${ref}. Finish or discard your pending review on github.com first.${detail}`;
  }
  if (status === 422) {
    return `GitHub refused the comment: the lines are not part of the diff of ${ref}, or the commit is not in the pull request.${detail}`;
  }
  return `GitHub refused the comment: this Connection's account cannot comment on this repository, or ${ref} no longer exists.${detail}`;
};

/** Returns `text` with CRLF as LF and trailing whitespace removed, to compare two bodies. */
const normalizeCommentBody = (text: string): string => text.replaceAll("\r\n", "\n").trimEnd();

/** The fields of the first comment of a thread that the duplicate check reads. */
const PostedComment = Schema.Struct({
  author: Schema.NullOr(Schema.Struct({ login: Schema.String })),
  body: Schema.String,
  url: Schema.String,
});

/** The fields of a review thread that the duplicate check reads: no hunk, one comment. */
const PostedThread = Schema.Struct({
  path: Schema.String,
  diffSide: Schema.Literals(["LEFT", "RIGHT"]),
  originalLine: Schema.NullOr(Schema.Int),
  originalStartLine: Schema.NullOr(Schema.Int),
  comments: Schema.Struct({ nodes: Schema.NullOr(Schema.Array(Schema.NullOr(PostedComment))) }),
});

const PostedAnswer = Schema.Struct({
  viewer: Schema.Struct({ login: Schema.String }),
  repository: Schema.NullOr(
    Schema.Struct({
      pullRequest: Schema.NullOr(
        Schema.Struct({
          reviewThreads: Schema.Struct({
            nodes: Schema.NullOr(Schema.Array(Schema.NullOr(PostedThread))),
          }),
        }),
      ),
    }),
  ),
});

type PostedThread = typeof PostedThread.Type;

/**
 * Finds the address of a thread that already holds `comment` as its first
 * comment, written by the account `login`: on the same path and side, ending
 * and starting on the same lines, with the same body. A comment by another
 * account never matches. The lines are GitHub's `originalLine` and
 * `originalStartLine`, numbered against the commit the comment was made at,
 * as `comment` is; `line` moves with the pull request's newest commit.
 */
const findPostedComment = (
  threads: ReadonlyArray<PostedThread>,
  comment: ChangeComment,
  login: string,
): string | undefined => {
  const startLine = comment.startLine < comment.endLine ? comment.startLine : null;
  const side = comment.side === "old" ? "LEFT" : "RIGHT";
  return threads.find((thread) => {
    const first = thread.comments.nodes?.[0];
    return (
      first !== null &&
      first !== undefined &&
      first.author?.login === login &&
      thread.path === comment.path &&
      thread.diffSide === side &&
      thread.originalLine === comment.endLine &&
      thread.originalStartLine === startLine &&
      normalizeCommentBody(first.body) === normalizeCommentBody(comment.body)
    );
  })?.comments.nodes?.[0]?.url;
};

/**
 * Reads, in one GraphQL request, the login of the token's account and the
 * newest 100 review threads of the pull request `item`, each with only what
 * `findPostedComment` compares.
 */
const readPostedThreads = (
  token: string,
  item: { readonly repo: string; readonly number: number },
  ref: string,
): Effect.Effect<
  { readonly login: string; readonly threads: ReadonlyArray<PostedThread> },
  FeedError,
  HttpClient.HttpClient
> =>
  Effect.gen(function* () {
    const { owner, name } = splitRepoName(item.repo);
    const query = `query ($owner: String!, $name: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    reviewThreads(last: ${String(MAX_REVIEW_THREADS)}) { nodes {
      path diffSide originalLine originalStartLine
      comments(first: 1) { nodes { author { login } body url } }
    } }
  } }
}`;
    const data = yield* fetchGraphql(
      token,
      query,
      { owner, name, number: item.number },
      { tolerateMissing: true },
    );
    const answer = yield* decodeGithubValue(PostedAnswer, data, "the posted comments");
    const threads = answer.repository?.pullRequest?.reviewThreads;
    if (threads === undefined) {
      return yield* new PluginError({
        message: `GitHub could not find ${ref}. It may be deleted, or this Connection's token may not see it.`,
      });
    }
    return {
      login: answer.viewer.login,
      threads: (threads.nodes ?? []).flatMap((thread) => (thread === null ? [] : [thread])),
    };
  });

/**
 * Posts one comment on lines of the pull request `ref` names, as the
 * token's account and posted at once, not into a pending review, and
 * returns its address. The threads are read first, and a thread that already
 * starts with the same comment by the token's own account (see
 * `findPostedComment`) makes this return that comment's address without
 * posting. A lost response followed by a delayed read could still post
 * twice, which is rare. Fails as `fetchFeedResponse` fails, and
 * with a `PluginError` that GitHub's message explains for a refusal.
 */
export const publishPullRequestComment = (
  token: string,
  ref: string,
  comment: ChangeComment,
): Effect.Effect<PublishedComment, FeedError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const item = parseItemRef(ref);
    if (item?.kind !== "pr") {
      return yield* new PluginError({
        message: `GitHub comments on a pull request, and ${ref} is not one.`,
      });
    }
    const { login, threads } = yield* readPostedThreads(token, item, ref);
    // A comment on this pull request has an address under its own. The
    // repository's case in GitHub's address is its own, so case is ignored.
    const ownAddress = `${buildItemUrl({ ...item, kind: "pr" })}#discussion_r`;
    const isOwnAddress = (url: string) => url.toLowerCase().startsWith(ownAddress);
    const refuseAddress = (url: string) =>
      new PluginError({
        message: `GitHub answered an address that is not this pull request's: ${url}`,
      });
    const existing = findPostedComment(threads, comment, login);
    if (existing !== undefined) {
      if (!isOwnAddress(existing)) return yield* refuseAddress(existing);
      return { url: existing };
    }
    const sideName = (side: "old" | "new") => (side === "old" ? "LEFT" : "RIGHT");
    const response = yield* fetchFeedResponse(
      {
        method: "POST",
        path: `/repos/${item.repo}/pulls/${String(item.number)}/comments`,
        token,
        body: {
          body: comment.body,
          commit_id: comment.commit,
          path: comment.path,
          line: comment.endLine,
          side: sideName(comment.side),
          // GitHub refuses a one-line range given as start_line equal to line.
          ...(comment.startLine < comment.endLine
            ? { start_line: comment.startLine, start_side: sideName(comment.side) }
            : {}),
        },
      },
      [201, 403, 404, 422],
    );
    if (response.status !== 201) {
      return yield* new PluginError({
        message: explainCommentRefusal(response.status, response.body, ref),
      });
    }
    const created = yield* decodeGithubValue(
      CreatedReviewComment,
      response.body,
      "the posted comment",
    );
    if (!isOwnAddress(created.html_url)) return yield* refuseAddress(created.html_url);
    return { url: created.html_url };
  });
