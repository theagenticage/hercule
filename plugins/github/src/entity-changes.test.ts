/**
 * Tests how a pull request's change review is read: its pages of files with
 * complete patches, against a stub of GitHub's REST API, and its review
 * threads, against a stub of its GraphQL API. Also tests that a rate limit
 * reaches the host as `SourceRateLimited`.
 */
import { describe, expect, it } from "vitest";
import { Effect, Result, Schema } from "effect";
import { EntityChanges } from "@hercule/contract";
import { extractPatchLines, readFirstSection, readPatchSide } from "@hercule/client-core/changes";
import {
  PluginError,
  SourceRateLimited,
  type ChangeComment,
  type EntityLookupContext,
  type IngestConnection,
} from "@hercule/plugin-host";
import { readJsonBody, TEST_TOKEN } from "./actions/testing";
import {
  convertChangedFile,
  publishPullRequestComment,
  quoteGitPath,
  readPullRequestFiles,
  readPullRequestReviewThreads,
} from "./entity-changes";
import { buildGithubEntityLookup } from "./entity-lookup";
import {
  readStubRequestTarget,
  runAgainstStub,
  stubGithub,
  TEST_IDENTITY,
  type StubResponse,
} from "./testing";

const REF = "github:pr:acme/shop#87";
const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);

/** The pull request as GitHub's REST API returns it, with the fields the read uses. */
const pullRequest = (changedFiles: number): StubResponse => ({
  status: 200,
  body: {
    base: { sha: BASE },
    head: { sha: HEAD },
    additions: 12,
    deletions: 4,
    changed_files: changedFiles,
  },
});

const modifiedFile = (filename: string) => ({
  filename,
  status: "modified",
  additions: 1,
  deletions: 1,
  changes: 2,
  patch: "@@ -1,2 +1,2 @@\n line one\n-line two\n+line 2",
});

/** A stub that answers the pull request and one page of its files, with a next page when `hasNext`. */
const stubPage = (
  files: ReadonlyArray<unknown>,
  options: { readonly hasNext?: boolean; readonly changedFiles?: number } = {},
) =>
  stubGithub((request) => {
    const { path, query } = readStubRequestTarget(request);
    if (path === "/repos/acme/shop/pulls/87") return pullRequest(options.changedFiles ?? 1);
    if (path === "/repos/acme/shop/pulls/87/files") {
      const next = Number(query.page) + 1;
      return {
        status: 200,
        body: files,
        headers:
          options.hasNext === true
            ? {
                link: `<https://api.github.com/repositories/1/pulls/87/files?per_page=100&page=${String(next)}>; rel="next"`,
              }
            : {},
      };
    }
    return { status: 404, body: { message: "Not Found" } };
  });

describe("reading the files of a pull request", () => {
  it("reads the pull request beside the page, so the page carries the base, head and totals", async () => {
    const stub = stubPage([modifiedFile("src/cart.ts")], { hasNext: true, changedFiles: 150 });

    const result = await runAgainstStub(readPullRequestFiles(TEST_TOKEN, REF, null), stub);

    const page = Result.getOrThrow(result);
    expect(page).toMatchObject({
      base: BASE,
      head: HEAD,
      additions: 12,
      deletions: 4,
      nextCursor: "2",
      truncated: false,
    });
    // The core checks the page against the contract's schema.
    expect(Schema.is(EntityChanges)(page)).toBe(true);
    // The pull request is read before and after the page of its files.
    expect(stub.requests.map(readStubRequestTarget)).toEqual([
      { path: "/repos/acme/shop/pulls/87", query: {} },
      { path: "/repos/acme/shop/pulls/87/files", query: { per_page: "100", page: "1" } },
      { path: "/repos/acme/shop/pulls/87", query: {} },
    ]);
  });

  /**
   * A stub whose pull request has the head commits `heads`, one per read of
   * the pull request, then the last one; each answer carries an ETag. A read
   * that sends the ETag of an unchanged head gets a 304.
   */
  const stubMovingHead = (heads: ReadonlyArray<string>) => {
    let reads = 0;
    return stubGithub((request) => {
      const { path } = readStubRequestTarget(request);
      if (path === "/repos/acme/shop/pulls/87/files")
        return { status: 200, body: [modifiedFile("src/cart.ts")] };
      const head = heads[Math.min(reads++, heads.length - 1)]!;
      if (request.headers["if-none-match"] === `"${head}"`) return { status: 304 };
      return {
        status: 200,
        body: { ...(pullRequest(1).body as object), head: { sha: head } },
        headers: { etag: `"${head}"` },
      };
    });
  };

  it("asks again with the ETag, and takes a 304 as unchanged", async () => {
    const stub = stubMovingHead([HEAD]);

    const page = Result.getOrThrow(
      await runAgainstStub(readPullRequestFiles(TEST_TOKEN, REF, null), stub),
    );

    expect(page.head).toBe(HEAD);
    expect(stub.requests).toHaveLength(3);
    expect(stub.requests[2]!.headers["if-none-match"]).toBe(`"${HEAD}"`);
  });

  it("reads the page again when a push lands while it is read, so files and commits match", async () => {
    const pushed = "c".repeat(40);
    // Before the files: HEAD; after them: pushed. Then pushed, pushed.
    const stub = stubMovingHead([HEAD, pushed, pushed]);

    const page = Result.getOrThrow(
      await runAgainstStub(readPullRequestFiles(TEST_TOKEN, REF, null), stub),
    );

    expect(page.head).toBe(pushed);
    expect(stub.requests).toHaveLength(6);
  });

  it("reads the page again when the base moves, as a new target branch does", async () => {
    let reads = 0;
    const stub = stubGithub((request) => {
      const { path } = readStubRequestTarget(request);
      if (path.endsWith("/files")) return { status: 200, body: [modifiedFile("src/cart.ts")] };
      const base = reads++ === 0 ? BASE : "d".repeat(40);
      return { status: 200, body: { ...(pullRequest(1).body as object), base: { sha: base } } };
    });

    const page = Result.getOrThrow(
      await runAgainstStub(readPullRequestFiles(TEST_TOKEN, REF, null), stub),
    );

    expect(page.base).toBe("d".repeat(40));
    expect(stub.requests).toHaveLength(6);
  });

  it("fails when the pull request keeps moving, after three reads", async () => {
    const stub = stubMovingHead(["1", "2", "3", "4", "5", "6"].map((digit) => digit.repeat(40)));

    const result = await runAgainstStub(readPullRequestFiles(TEST_TOKEN, REF, null), stub);

    expect(Result.isFailure(result) && result.failure.message).toBe(
      `${REF} moved to new commits while its files were read, 3 times. Try again once it settles.`,
    );
    expect(stub.requests).toHaveLength(9);
  });

  it("reads the page a cursor names, and the last page has no cursor", async () => {
    const stub = stubPage([modifiedFile("src/cart.ts")], { changedFiles: 101 });

    const page = Result.getOrThrow(
      await runAgainstStub(readPullRequestFiles(TEST_TOKEN, REF, "2"), stub),
    );

    expect(readStubRequestTarget(stub.requests[1]!).query.page).toBe("2");
    expect(page).not.toHaveProperty("nextCursor");
    expect(page.truncated).toBe(false);
  });

  it("says the list is cut on the last page GitHub lists when the pull request changes more files", async () => {
    // GitHub lists at most 3,000 files: page 30 of 100 is the last, with no next link.
    const stub = stubPage([modifiedFile("src/cart.ts")], { changedFiles: 3500 });

    const page = Result.getOrThrow(
      await runAgainstStub(readPullRequestFiles(TEST_TOKEN, REF, "30"), stub),
    );

    expect(page.truncated).toBe(true);
    expect(page).not.toHaveProperty("nextCursor");
  });

  it("refuses a cursor it never wrote, sending nothing, so no cursor can send the token elsewhere", async () => {
    for (const cursor of [
      "1",
      "0",
      "31",
      "2x",
      "02",
      "https://evil.example/files?page=2",
      "/repos/other/repo/pulls/1/files?page=2",
    ]) {
      const stub = stubPage([]);
      const result = await runAgainstStub(readPullRequestFiles(TEST_TOKEN, REF, cursor), stub);
      expect(Result.isFailure(result) && result.failure).toBeInstanceOf(PluginError);
      expect(stub.requests).toHaveLength(0);
    }
  });

  it("refuses a ref that is no pull request's", async () => {
    const stub = stubPage([]);
    const result = await runAgainstStub(
      readPullRequestFiles(TEST_TOKEN, "github:issue:acme/shop#87", null),
      stub,
    );
    expect(Result.isFailure(result) && result.failure.message).toContain("is not one");
    expect(stub.requests).toHaveLength(0);
  });
});

describe("converting a file GitHub lists", () => {
  const file = (status: string, extra: Record<string, unknown> = {}) => ({
    filename: "src/new.ts",
    status,
    additions: 1,
    deletions: 1,
    patch: "@@ -1 +1 @@\n-a\n+b",
    ...extra,
  });

  it("maps each of GitHub's seven statuses, and leaves out an unchanged file", () => {
    const changes = Object.fromEntries(
      ["added", "removed", "modified", "renamed", "copied", "changed", "unchanged"].map(
        (status) => [
          status,
          convertChangedFile(
            file(status, { previous_filename: "src/old.ts" }) as Parameters<
              typeof convertChangedFile
            >[0],
          )?.change ?? null,
        ],
      ),
    );
    expect(changes).toEqual({
      added: "added",
      removed: "removed",
      modified: "modified",
      renamed: "renamed",
      copied: "added",
      changed: "modified",
      unchanged: null,
    });
  });

  it("writes the git header lines before GitHub's hunks, so the patch is complete", () => {
    const convert = (status: string, extra: Record<string, unknown> = {}) =>
      convertChangedFile(file(status, extra) as Parameters<typeof convertChangedFile>[0])!;

    expect(convert("modified").patch).toBe(
      "diff --git a/src/new.ts b/src/new.ts\n--- a/src/new.ts\n+++ b/src/new.ts\n@@ -1 +1 @@\n-a\n+b",
    );
    expect(convert("added").patch).toBe(
      "diff --git a/src/new.ts b/src/new.ts\n--- /dev/null\n+++ b/src/new.ts\n@@ -1 +1 @@\n-a\n+b",
    );
    expect(convert("removed").patch).toBe(
      "diff --git a/src/new.ts b/src/new.ts\n--- a/src/new.ts\n+++ /dev/null\n@@ -1 +1 @@\n-a\n+b",
    );
    const renamed = convert("renamed", { previous_filename: "src/old.ts" });
    expect(renamed).toMatchObject({ path: "src/new.ts", previousPath: "src/old.ts" });
    expect(renamed.patch).toBe(
      "diff --git a/src/old.ts b/src/new.ts\nrename from src/old.ts\nrename to src/new.ts\n--- a/src/old.ts\n+++ b/src/new.ts\n@@ -1 +1 @@\n-a\n+b",
    );
    const copied = convert("copied", { previous_filename: "src/old.ts" });
    expect(copied).toMatchObject({ change: "added", previousPath: null });
    expect(copied.patch).toBe(
      "diff --git a/src/old.ts b/src/new.ts\ncopy from src/old.ts\ncopy to src/new.ts\n--- a/src/old.ts\n+++ b/src/new.ts\n@@ -1 +1 @@\n-a\n+b",
    );
  });

  it("quotes a path git would quote, writing its control characters, quotes and backslashes as C escapes", () => {
    expect(quoteGitPath("a/src/my file.ts")).toBe("a/src/my file.ts");
    expect(quoteGitPath("a/caf\u00e9.ts")).toBe("a/caf\u00e9.ts");
    expect(quoteGitPath('a/x\ny\t"q"\\z\u0001.ts')).toBe('"a/x\\ny\\t\\"q\\"\\\\z\\001.ts"');
  });

  it("keeps a file name that holds a line feed, a tab, quotes or spaces from forging a header line", () => {
    // A name that, written as it is, would end the header and start another file's.
    const forged = 'src/a\ndiff --git a/evil b/evil\n+++ b/evil\t"x" y.ts';
    const renamed = convertChangedFile({
      filename: forged,
      previous_filename: "src/old name.ts",
      status: "renamed",
      additions: 1,
      deletions: 1,
      patch: "@@ -1,2 +1,2 @@\n keep\n-old\n+new",
    })!;
    const patch = renamed.patch!;
    const headerLines = patch.split("\n").slice(0, 5);

    expect(headerLines).toEqual([
      'diff --git a/src/old name.ts "b/src/a\\ndiff --git a/evil b/evil\\n+++ b/evil\\t\\"x\\" y.ts"',
      "rename from src/old name.ts",
      'rename to "src/a\\ndiff --git a/evil b/evil\\n+++ b/evil\\t\\"x\\" y.ts"',
      "--- a/src/old name.ts",
      '+++ "b/src/a\\ndiff --git a/evil b/evil\\n+++ b/evil\\t\\"x\\" y.ts"',
    ]);
    // The patch parses as one file, and its lines as GitHub sent them.
    expect(readFirstSection(patch)).toBe(patch);
    expect(extractPatchLines(patch, "new", 1, 2)).toBe("keep\nnew");
    expect(extractPatchLines(patch, "old", 2, 2)).toBe("old");
    expect([...readPatchSide(patch, "new").keys()]).toEqual([1, 2]);
  });

  it("tells a binary file from a patch too large to send, and a rename alone from both", () => {
    const withoutPatch = (status: string, additions: number, deletions: number) =>
      convertChangedFile({
        filename: "logo.png",
        previous_filename: "old-logo.png",
        status: status as "modified",
        additions,
        deletions,
      });

    expect(withoutPatch("modified", 0, 0)).toMatchObject({
      binary: true,
      patch: null,
      patchOmitted: "binary",
    });
    expect(withoutPatch("modified", 5000, 2)).toMatchObject({
      binary: false,
      patch: null,
      patchOmitted: "tooLarge",
    });
    expect(withoutPatch("renamed", 0, 0)).toEqual({
      path: "logo.png",
      previousPath: "old-logo.png",
      change: "renamed",
      additions: 0,
      deletions: 0,
      binary: false,
      patch: "diff --git a/old-logo.png b/logo.png\nrename from old-logo.png\nrename to logo.png",
    });
  });
});

/** A review thread as GitHub's GraphQL API returns it. */
const thread = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  path: "src/cart.ts",
  diffSide: "RIGHT",
  line: 12,
  startLine: 10,
  originalLine: 12,
  originalStartLine: 10,
  isResolved: false,
  isOutdated: false,
  comments: {
    nodes: [
      {
        author: { login: "marta-vos" },
        body: `First comment of ${id}.`,
        createdAt: "2026-11-01T10:00:00Z",
        url: `https://github.com/acme/shop/pull/87#discussion_${id}`,
        diffHunk: `@@ -8,5 +8,5 @@ hunk of ${id}`,
      },
      {
        author: { login: "octocat" },
        body: "A reply.",
        createdAt: "2026-11-01T11:00:00Z",
        url: `https://github.com/acme/shop/pull/87#discussion_${id}_2`,
        diffHunk: "@@ -1 +1 @@ another hunk",
      },
    ],
  },
  ...overrides,
});

const threadsAnswer = (nodes: ReadonlyArray<unknown>, totalCount = nodes.length): StubResponse => ({
  status: 200,
  body: {
    data: { repository: { pullRequest: { reviewThreads: { totalCount, nodes } } } },
  },
});

describe("reading the review threads of a pull request", () => {
  it("asks for the newest 100 threads with 20 comments each, in one request", async () => {
    const stub = stubGithub(() => threadsAnswer([]));

    await runAgainstStub(readPullRequestReviewThreads(TEST_TOKEN, REF), stub);

    expect(stub.requests).toHaveLength(1);
    const body = readJsonBody(stub.requests[0]) as {
      readonly query: string;
      readonly variables: unknown;
    };
    expect(body.query).toContain("reviewThreads(last: 100)");
    expect(body.query).toContain("comments(first: 20)");
    expect(body.variables).toEqual({ owner: "acme", name: "shop", number: 87 });
  });

  it("lists the open threads first, then the resolved ones, newest first in each", async () => {
    // GitHub lists threads oldest first.
    const stub = stubGithub(() =>
      threadsAnswer([
        thread("old-open"),
        thread("old-resolved", { isResolved: true }),
        thread("new-open"),
        thread("new-resolved", { isResolved: true }),
      ]),
    );

    const reply = Result.getOrThrow(
      await runAgainstStub(readPullRequestReviewThreads(TEST_TOKEN, REF), stub),
    );

    expect(reply.threads.map(({ id }) => id)).toEqual([
      "new-open",
      "old-open",
      "new-resolved",
      "old-resolved",
    ]);
    expect(reply.truncated).toBe(false);
  });

  it("says the list is cut when the pull request holds more threads than were read", async () => {
    const stub = stubGithub(() => threadsAnswer([thread("t1")], 140));

    const reply = Result.getOrThrow(
      await runAgainstStub(readPullRequestReviewThreads(TEST_TOKEN, REF), stub),
    );

    expect(reply.truncated).toBe(true);
  });

  it("converts a thread: its side, its lines, the first comment's hunk and every comment", async () => {
    const stub = stubGithub(() => threadsAnswer([thread("t1", { diffSide: "LEFT" })]));

    const reply = Result.getOrThrow(
      await runAgainstStub(readPullRequestReviewThreads(TEST_TOKEN, REF), stub),
    );

    expect(reply.threads[0]).toEqual({
      id: "t1",
      path: "src/cart.ts",
      side: "old",
      startLine: 10,
      line: 12,
      originalLine: 12,
      resolved: false,
      outdated: false,
      diffHunk: "@@ -8,5 +8,5 @@ hunk of t1",
      comments: [
        {
          author: { name: "marta-vos" },
          body: "First comment of t1.",
          createdAt: "2026-11-01T10:00:00Z",
          url: "https://github.com/acme/shop/pull/87#discussion_t1",
        },
        {
          author: { name: "octocat" },
          body: "A reply.",
          createdAt: "2026-11-01T11:00:00Z",
          url: "https://github.com/acme/shop/pull/87#discussion_t1_2",
        },
      ],
    });
  });

  it("numbers an outdated thread's lines as it was written, and names a deleted account ghost", async () => {
    const stub = stubGithub(() =>
      threadsAnswer([
        thread("t1", {
          isOutdated: true,
          line: null,
          startLine: null,
          originalLine: 40,
          originalStartLine: 38,
          comments: {
            nodes: [
              {
                author: null,
                body: "Written by someone who left.",
                createdAt: "2026-11-01T10:00:00Z",
                url: "https://github.com/acme/shop/pull/87#discussion_t1",
                diffHunk: "@@ -30,10 +30,10 @@",
              },
            ],
          },
        }),
        // A thread whose comments were all deleted has nothing to show.
        thread("t2", { comments: { nodes: [] } }),
      ]),
    );

    const reply = Result.getOrThrow(
      await runAgainstStub(readPullRequestReviewThreads(TEST_TOKEN, REF), stub),
    );

    expect(reply.threads).toHaveLength(1);
    expect(reply.threads[0]).toMatchObject({
      line: null,
      startLine: 38,
      originalLine: 40,
      outdated: true,
      comments: [{ author: { name: "ghost" } }],
    });
  });

  it("fails with a PluginError when GitHub cannot find the pull request", async () => {
    const stub = stubGithub(() => ({
      status: 200,
      body: {
        data: { repository: { pullRequest: null } },
        errors: [{ type: "NOT_FOUND", message: "Could not resolve" }],
      },
    }));

    const result = await runAgainstStub(readPullRequestReviewThreads(TEST_TOKEN, REF), stub);

    expect(Result.isFailure(result) && result.failure.message).toContain("could not find");
  });
});

const POSTED_URL = "https://github.com/acme/shop/pull/87#discussion_r500";

/** A comment on one line of the new side, which a test changes by override. */
const comment = (overrides: Partial<ChangeComment> = {}): ChangeComment => ({
  commit: HEAD,
  path: "src/cart.ts",
  side: "new",
  startLine: 12,
  endLine: 12,
  body: "Why not a Map?",
  ...overrides,
});

/** A stub of GitHub that answers the comment post with `post`, and the one GraphQL read that names the token's account `marta-vos` and lists `threads`. */
const stubCommenting = (post: StubResponse, threads: ReadonlyArray<unknown> = []) =>
  stubGithub((request) => {
    if (request.method === "POST" && request.url.endsWith("/pulls/87/comments")) return post;
    return {
      status: 200,
      body: {
        data: {
          viewer: { login: "marta-vos" },
          repository: {
            pullRequest: { reviewThreads: { totalCount: threads.length, nodes: threads } },
          },
        },
      },
    };
  });

const seenPosts = (stub: ReturnType<typeof stubCommenting>) =>
  stub.requests.filter((request) => request.url.endsWith("/pulls/87/comments"));

describe("publishing a comment on a pull request", () => {
  it("posts single-line and multi-line comments with range fields only when spanning lines", async () => {
    const cases: ReadonlyArray<
      readonly [string, ReturnType<typeof comment>, Record<string, unknown>]
    > = [
      ["one line on the new side", comment(), { line: 12, side: "RIGHT" }],
      [
        "several lines on the old side",
        comment({ side: "old", startLine: 8, endLine: 12 }),
        { line: 12, side: "LEFT", start_line: 8, start_side: "LEFT" },
      ],
    ];
    for (const [label, input, expected] of cases) {
      const stub = stubCommenting({ status: 201, body: { html_url: POSTED_URL } });
      const published = Result.getOrThrow(
        await runAgainstStub(publishPullRequestComment(TEST_TOKEN, REF, input), stub),
      );
      expect(readJsonBody(seenPosts(stub)[0]), label).toEqual({
        body: "Why not a Map?",
        commit_id: HEAD,
        path: "src/cart.ts",
        ...expected,
      });
      expect(published, label).toEqual({ url: POSTED_URL });
    }
  });

  it("returns the existing comment's address and posts nothing when the same comment is already there", async () => {
    const existing = thread("t1", {
      originalStartLine: null,
      comments: {
        nodes: [{ ...thread("t1").comments.nodes[0], body: "Why not a Map?\r\n", url: POSTED_URL }],
      },
    });
    const stub = stubCommenting({ status: 201, body: { html_url: "unused" } }, [existing]);

    const published = Result.getOrThrow(
      await runAgainstStub(publishPullRequestComment(TEST_TOKEN, REF, comment()), stub),
    );

    expect(published).toEqual({ url: POSTED_URL });
    expect(seenPosts(stub)).toHaveLength(0);
  });

  it("matches a thread by the lines it was written at, not by where GitHub moved it", async () => {
    // A later commit moved the thread from line 12 to line 45; it is not outdated.
    const moved = thread("t1", {
      line: 45,
      startLine: null,
      originalLine: 12,
      originalStartLine: null,
      comments: {
        nodes: [{ ...thread("t1").comments.nodes[0], body: "Why not a Map?", url: POSTED_URL }],
      },
    });
    const stub = stubCommenting({ status: 201, body: { html_url: "unused" } }, [moved]);

    const published = Result.getOrThrow(
      await runAgainstStub(publishPullRequestComment(TEST_TOKEN, REF, comment()), stub),
    );

    expect(published).toEqual({ url: POSTED_URL });
    expect(seenPosts(stub)).toHaveLength(0);
  });

  it("refuses an address that is not under this pull request's, found or created", async () => {
    const elsewhere = "https://github.com/acme/other/pull/87#discussion_r1";
    const existing = thread("t1", {
      originalStartLine: null,
      comments: {
        nodes: [{ ...thread("t1").comments.nodes[0], body: "Why not a Map?", url: elsewhere }],
      },
    });
    const found = await runAgainstStub(
      publishPullRequestComment(TEST_TOKEN, REF, comment()),
      stubCommenting({ status: 201, body: { html_url: "unused" } }, [existing]),
    );
    const created = await runAgainstStub(
      publishPullRequestComment(TEST_TOKEN, REF, comment()),
      stubCommenting({ status: 201, body: { html_url: elsewhere } }),
    );

    for (const result of [found, created]) {
      expect(Result.isFailure(result) && result.failure.message).toContain(
        "not this pull request's",
      );
    }
  });

  it("accepts an address whose repository is written in another case", async () => {
    const url = "https://github.com/Acme/Shop/pull/87#discussion_r500";
    const published = Result.getOrThrow(
      await runAgainstStub(
        publishPullRequestComment(TEST_TOKEN, REF, comment()),
        stubCommenting({ status: 201, body: { html_url: url } }),
      ),
    );
    expect(published).toEqual({ url });
  });

  it("posts when the same comment was written by another account", async () => {
    const byAnother = thread("t1", {
      originalStartLine: null,
      comments: {
        nodes: [
          {
            ...thread("t1").comments.nodes[0],
            author: { login: "octocat" },
            body: "Why not a Map?",
          },
        ],
      },
    });
    const stub = stubCommenting({ status: 201, body: { html_url: POSTED_URL } }, [byAnother]);

    await runAgainstStub(publishPullRequestComment(TEST_TOKEN, REF, comment()), stub);

    expect(seenPosts(stub)).toHaveLength(1);
  });

  it("posts when the existing thread differs in its lines", async () => {
    const stub = stubCommenting({ status: 201, body: { html_url: POSTED_URL } }, [
      thread("t1", {
        comments: { nodes: [{ ...thread("t1").comments.nodes[0], body: "Why not a Map?" }] },
      }),
    ]);

    await runAgainstStub(publishPullRequestComment(TEST_TOKEN, REF, comment()), stub);

    // The existing thread starts at line 10, the new comment is one line.
    expect(seenPosts(stub)).toHaveLength(1);
  });

  it("passes GitHub's reason on when it refuses the lines", async () => {
    const stub = stubCommenting({
      status: 422,
      body: { message: "Unprocessable Entity", errors: ["line must be part of the diff"] },
    });

    const result = await runAgainstStub(
      publishPullRequestComment(TEST_TOKEN, REF, comment()),
      stub,
    );

    const message = Result.isFailure(result) ? result.failure.message : "";
    expect(message).toContain("not part of the diff");
    expect(message).toContain("Unprocessable Entity");
  });

  it("tells the user to finish their pending review when GitHub says there is one", async () => {
    const stub = stubCommenting({
      status: 422,
      body: { message: "User can only have one pending review per pull request" },
    });

    const result = await runAgainstStub(
      publishPullRequestComment(TEST_TOKEN, REF, comment()),
      stub,
    );

    expect(Result.isFailure(result) && result.failure.message).toContain("github.com first");
  });
});

describe("the change review of the lookup", () => {
  const connection: IngestConnection = {
    id: "change-review-rate-limit",
    config: {},
    accountId: TEST_IDENTITY.accountId,
    displayName: TEST_IDENTITY.login,
  };
  const context: EntityLookupContext = { credentials: () => Effect.succeed({ pat: TEST_TOKEN }) };

  it("fails with SourceRateLimited, and how long to wait, when GitHub asks to wait", async () => {
    const stub = stubGithub(() => ({
      status: 429,
      body: { message: "You have exceeded a secondary rate limit." },
      headers: { "retry-after": "45" },
    }));
    const lookup = buildGithubEntityLookup(stub.layer);

    const result = await Effect.runPromise(
      Effect.result(lookup.changeReview!.readFiles(connection, context, REF, null)),
    );

    const failure = Result.isFailure(result) ? result.failure : undefined;
    expect(failure).toBeInstanceOf(SourceRateLimited);
    expect(failure).toMatchObject({ retryAfterSeconds: 45 });
  });
});
