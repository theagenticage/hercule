/**
 * Tests what a client draws of a change's outside review threads: the lines
 * a thread quotes from its hunk, where it sits on a diff whose lines moved,
 * the counts per file, the Review Comment that already quotes it, and the
 * comment "Add to message" creates.
 */
import {
  MAX_EXTERNAL_THREAD_ID_LENGTH,
  MAX_REVIEW_COMMENT_BODY_LENGTH,
  MAX_REVIEW_COMMENTS_PER_INPUT,
  type ReviewComment,
  type ReviewThread,
} from "@hercule/contract";
import { describe, expect, it } from "vitest";
import { ApiError, ConnectionError, RequestError } from "../errors";
import {
  buildThreadCommentInput,
  canRetryPost,
  decideReviewThreadsRefetch,
  REVIEW_THREADS_REFETCH_MS,
  REVIEW_THREADS_RETRY_MS,
  countOpenThreadsByPath,
  describeThreadPlace,
  explainUnquotable,
  findThreadComment,
  formatReviewThreadBody,
  groupThreadsByPath,
  isPublishable,
  listEntityComments,
  extractPlainFirstLine,
  placeReviewThreads,
  planQuoteAll,
  readThreadExcerpt,
  standsForThread,
} from "./review-threads";

const HUNK = [
  "@@ -10,5 +10,6 @@ export const total = (items) => {",
  "   const sum = items.reduce(add, 0);",
  "-  return sum;",
  "+  const delivery = deliveryCost(items);",
  "+  return sum + delivery;",
].join("\n");

const thread = (id: string, over: Partial<ReviewThread> = {}): ReviewThread => ({
  id,
  path: "src/cart.ts",
  side: "new",
  startLine: null,
  line: 12,
  originalLine: 12,
  resolved: false,
  outdated: false,
  diffHunk: HUNK,
  comments: [
    {
      author: { name: "marta-vos" },
      body: "Round the delivery cost.",
      createdAt: "2026-11-01T10:00:00Z",
      url: "https://github.com/acme/shop/pull/87#discussion_r1",
    },
    {
      author: { name: "octocat" },
      body: "Done.",
      createdAt: "2026-11-01T11:00:00Z",
      url: "https://github.com/acme/shop/pull/87#discussion_r2",
    },
  ],
  ...over,
});

const MOVED_PATCH = [
  "diff --git a/src/cart.ts b/src/cart.ts",
  "--- a/src/cart.ts",
  "+++ b/src/cart.ts",
  "@@ -10,5 +10,8 @@ export const total = (items) => {",
  "   const sum = items.reduce(add, 0);",
  "+  // Delivery is per order, not per item.",
  "+  // See SHOP-142.",
  "-  return sum;",
  "+  const delivery = deliveryCost(items);",
  "+  return sum + delivery;",
  " }",
].join("\n");

const quoting = (
  id: string,
  entityId: string,
  threadId: string | undefined,
  state: ReviewComment["state"],
): ReviewComment => ({
  id,
  sessionId: "s-1",
  anchor: {
    kind: "entityDiff",
    entityId,
    path: "src/cart.ts",
    side: "new",
    startLine: 12,
    endLine: 12,
    excerpt: "  return sum + delivery;",
  },
  body: "marta-vos: Round the delivery cost.",
  ...(threadId === undefined
    ? {}
    : {
        origin: {
          entityId,
          entityRef: "github:pr:acme/shop#87",
          externalThreadId: threadId,
          author: { name: "marta-vos" },
          url: "https://github.com/acme/shop/pull/87#discussion_r1",
        },
      }),
  state,
  createdAt: "2026-12-03T10:00:00.000Z",
  createdBy: "user",
  updatedAt: "2026-12-03T10:00:00.000Z",
});

const posted = (state: ReviewComment["state"]): ReviewComment => ({
  ...quoting("p1", "pr-87", undefined, state),
  publication: {
    url: "https://github.com/acme/shop/pull/87#discussion_r1",
    publishedAt: "2026-12-04T10:00:00.000Z",
  },
});

describe("review threads", () => {
  it("extracts excerpts, places threads on moved patches, and groups/counts by path", () => {
    expect(readThreadExcerpt(thread("t"))).toBe("  return sum + delivery;");
    expect(readThreadExcerpt(thread("t", { startLine: 11, line: 12 }))).toBe(
      "  const delivery = deliveryCost(items);\n  return sum + delivery;",
    );
    expect(readThreadExcerpt(thread("t", { side: "old", line: 11, originalLine: 11 }))).toBe(
      "  return sum;",
    );
    expect(readThreadExcerpt(thread("t", { line: null, outdated: true }))).toBe(
      "  return sum + delivery;",
    );
    expect(readThreadExcerpt(thread("t", { line: null, originalLine: null }))).toBeUndefined();
    expect(readThreadExcerpt(thread("t", { startLine: 2, line: 12 }))).toBeUndefined();

    const moved = thread("t1");
    const gone = thread("t2", { diffHunk: "@@ -1 +1 @@\n+const removed = true;", line: 1 });
    const whole = thread("t3", { line: null, originalLine: null });
    expect(placeReviewThreads([moved, gone, whole], MOVED_PATCH)).toEqual({
      placed: [{ item: moved, startLine: 14, endLine: 14 }],
      outdated: [gone, whole],
    });

    const [a, b, c] = [thread("a"), thread("b", { path: "README.md" }), thread("c")];
    expect([...groupThreadsByPath([{ thread: a }, { thread: b }, { thread: c }])]).toEqual([
      ["src/cart.ts", [{ thread: a }, { thread: c }]],
      ["README.md", [{ thread: b }]],
    ]);

    expect([
      ...countOpenThreadsByPath([
        thread("a"),
        thread("b"),
        thread("c", { resolved: true }),
        thread("d", { path: "README.md" }),
        thread("e", { path: "docs/a.md", resolved: true }),
      ]),
    ]).toEqual([
      ["src/cart.ts", 2],
      ["README.md", 1],
    ]);
  });

  it("matches threads to quoting and posted Review Comments in standsForThread and findThreadComment", () => {
    expect(standsForThread(quoting("c1", "pr-87", "t1", "dismissed"), "pr-87", thread("t1"))).toBe(
      true,
    );
    expect(standsForThread(posted("open"), "pr-87", thread("t1"))).toBe(true);
    expect(standsForThread(posted("sent"), "pr-87", thread("t1"))).toBe(true);
    expect(standsForThread(quoting("c1", "pr-87", "t2", "open"), "pr-87", thread("t1"))).toBe(
      false,
    );
    expect(standsForThread(quoting("c1", "pr-87", undefined, "open"), "pr-87", thread("t1"))).toBe(
      false,
    );
    expect(standsForThread(posted("open"), "pr-88", thread("t1"))).toBe(false);

    const sent = quoting("c1", "pr-87", "t1", "sent");
    const included = quoting("c2", "pr-87", "t1", "included");
    const otherEntity = quoting("c3", "pr-88", "t1", "included");
    expect(findThreadComment([sent, included, otherEntity], "pr-87", thread("t1"))).toBe(included);
    expect(findThreadComment([sent, otherEntity], "pr-87", thread("t1"))).toBe(sent);
    expect(findThreadComment([otherEntity], "pr-87", thread("t1"))).toBeUndefined();

    const alone = thread("t1", { comments: [thread("t1").comments[0]!] });
    expect(findThreadComment([posted("included")], "pr-87", alone)).toEqual(posted("included"));
    expect(findThreadComment([posted("open")], "pr-87", thread("t1"))).toEqual(posted("open"));
    expect(findThreadComment([posted("sent")], "pr-87", alone)).toEqual(posted("sent"));
    expect(findThreadComment([posted("sent")], "pr-87", thread("t1"))).toBeUndefined();
    const quote = quoting("c2", "pr-87", "t1", "open");
    expect(findThreadComment([posted("included"), quote], "pr-87", thread("t1"))).toBe(quote);
    expect(findThreadComment([posted("included")], "pr-88", alone)).toBeUndefined();
    expect(findThreadComment([posted("dismissed")], "pr-87", alone)).toBeUndefined();
  });

  it("extracts plain first lines from Markdown, skipping HTML comments, tags, and markers", () => {
    expect(
      extractPlainFirstLine("**its own error**: see `fee` in [the docs](https://x.test/a)"),
    ).toBe("its own error: see fee in the docs");
    expect(extractPlainFirstLine("## _Round_ it\nsecond line")).toBe("Round it");
    expect(extractPlainFirstLine("<!-- bot\nnote -->\n\nuse total_cost_net")).toBe(
      "use total_cost_net",
    );
    expect(extractPlainFirstLine("<!-- only -->")).toBe("");
    expect(extractPlainFirstLine("- **its own error\nkeeps going**")).toBe("its own error");
    expect(extractPlainFirstLine("> ~~old~~ *new* name")).toBe("old new name");
    expect(
      extractPlainFirstLine(
        "**<sub><sub>![P1 Badge](https://img.shields.io/badge/P1-orange)</sub></sub>  Keep it**",
      ),
    ).toBe("P1 Badge Keep it");
    expect(extractPlainFirstLine("See [![logo](a.png)](https://x.test) or <https://y.test>")).toBe(
      "See logo or https://y.test",
    );
    expect(extractPlainFirstLine("use `a**b` and `_x_`, not 2 * 3")).toBe(
      "use a**b and _x_, not 2 * 3",
    );
  });

  it("filters entity comments against shown threads, including quotes and posted comments", () => {
    const own = quoting("c1", "pr-87", undefined, "included");
    const ofShownThread = quoting("c2", "pr-87", "t1", "included");
    const ofThreadNotShown = quoting("c3", "pr-87", "t9", "sent");
    const otherEntity = quoting("c4", "pr-88", undefined, "included");
    const dismissed = quoting("c5", "pr-87", undefined, "dismissed");
    expect(
      listEntityComments([own, ofShownThread, ofThreadNotShown, otherEntity, dismissed], "pr-87", [
        thread("t1"),
      ]),
    ).toEqual([own, ofThreadNotShown]);

    const sent = quoting("c1", "pr-87", "t1", "sent");
    const open = quoting("c2", "pr-87", "t1", "open");
    expect(listEntityComments([sent, open], "pr-87", [thread("t1")])).toEqual([]);
    expect(listEntityComments([sent, open], "pr-87", [])).toEqual([sent, open]);

    const postedIncluded = posted("included");
    expect(listEntityComments([postedIncluded], "pr-87", [thread("t1")])).toEqual([]);
    expect(listEntityComments([postedIncluded], "pr-87", [])).toEqual([postedIncluded]);

    const postedSent = posted("sent");
    const replied = thread("t1");
    expect(replied.comments.length).toBeGreaterThan(1);
    expect(findThreadComment([postedSent], "pr-87", replied)).toBeUndefined();
    expect(listEntityComments([postedSent], "pr-87", [replied])).toEqual([]);
  });

  it("checks publishability across allowed states and all refusal conditions", () => {
    const withCommit = (over: Partial<ReviewComment>): ReviewComment =>
      ({
        ...quoting("c1", "pr-87", undefined, "open"),
        anchor: { ...quoting("c1", "pr-87", undefined, "open").anchor, commit: "a".repeat(40) },
        createdBy: "user",
        ...over,
      }) as ReviewComment;

    expect(isPublishable(withCommit({}))).toBe(true);
    expect(isPublishable(withCommit({ state: "included" }))).toBe(true);

    const refused: ReadonlyArray<readonly [string, Partial<ReviewComment>]> = [
      ["agent comment", { createdBy: "session:s-1" }],
      ["quote of outside thread", { origin: quoting("c1", "pr-87", "t1", "open").origin! }],
      [
        "posted comment",
        { publication: { url: "https://x.test/1", publishedAt: "2026-12-04T10:00:00.000Z" } },
      ],
      ["sent comment", { state: "sent" }],
      ["dismissed comment", { state: "dismissed" }],
      ["no commit", { anchor: quoting("c1", "pr-87", undefined, "open").anchor }],
      [
        "workspace diff comment",
        {
          anchor: {
            kind: "workspaceDiff",
            checkoutId: "k-1",
            path: "a.ts",
            side: "new",
            startLine: 1,
            endLine: 1,
            excerpt: "x",
          },
        },
      ],
    ];
    for (const [label, over] of refused) {
      expect(isPublishable(withCommit(over)), label).toBe(false);
    }
  });

  it("builds quote inputs, explains unquotable threads, describes places, formats bodies, and plans quote-all", () => {
    const entity = { id: "pr-87", ref: "github:pr:acme/shop#87" };

    expect(buildThreadCommentInput(entity, thread("t1", { startLine: 11 }))).toEqual({
      anchor: {
        kind: "entityDiff",
        entityId: "pr-87",
        path: "src/cart.ts",
        side: "new",
        startLine: 11,
        endLine: 12,
        excerpt: "  const delivery = deliveryCost(items);\n  return sum + delivery;",
      },
      body: "marta-vos: Round the delivery cost.\n\noctocat: Done.",
      origin: {
        entityId: "pr-87",
        entityRef: "github:pr:acme/shop#87",
        externalThreadId: "t1",
        author: { name: "marta-vos" },
        url: "https://github.com/acme/shop/pull/87#discussion_r1",
      },
    });
    expect(
      buildThreadCommentInput(entity, thread("t1", { line: null, originalLine: null })),
    ).toBeUndefined();
    expect(
      buildThreadCommentInput(entity, thread("t1", { diffHunk: "@@ -1 +1 @@\n+", line: 1 })),
    ).toBeUndefined();

    const longId = "x".repeat(220);
    expect(buildThreadCommentInput(entity, thread(longId))?.origin?.externalThreadId).toBe(longId);
    const tooLong = thread("x".repeat(MAX_EXTERNAL_THREAD_ID_LENGTH + 1));
    expect(buildThreadCommentInput(entity, tooLong)).toBeUndefined();
    expect(explainUnquotable(tooLong)).toBe("Its id is too long to quote");
    expect(explainUnquotable(thread("t"))).toBeUndefined();
    expect(explainUnquotable(thread("t", { line: null, originalLine: null }))).toBe(
      "About the whole file",
    );
    expect(explainUnquotable(thread("t", { diffHunk: "@@ -1 +1 @@\n+", line: 1 }))).toBe(
      "Its lines are not in its diff",
    );

    expect(describeThreadPlace(thread("t"))).toBe("cart.ts:12");
    expect(describeThreadPlace(thread("t", { startLine: 11 }))).toBe("cart.ts:11–12");
    expect(describeThreadPlace(thread("t", { line: null, originalLine: null }))).toBe("cart.ts");

    const comment = (name: string, body: string) => ({
      author: { name },
      body,
      createdAt: "2026-11-01T10:00:00Z",
      url: "https://github.com/acme/shop/pull/87#discussion_r1",
    });
    expect(
      formatReviewThreadBody({
        comments: [comment("marta-vos", "Round the total."), comment("octocat", "Done.")],
      }),
    ).toBe("marta-vos: Round the total.\n\noctocat: Done.");
    const truncated = formatReviewThreadBody({
      comments: [comment("marta-vos", "x".repeat(5000)), comment("octocat", "The last word.")],
    });
    expect(truncated.length).toBe(MAX_REVIEW_COMMENT_BODY_LENGTH);
    expect(truncated.startsWith("marta-vos: x")).toBe(true);
    expect(truncated).toContain("\n…\n");
    expect(truncated.endsWith("octocat: The last word.")).toBe(true);

    const plan = planQuoteAll(
      entity,
      [
        thread("new"),
        thread("kept", { line: null, originalLine: null }),
        thread("in"),
        thread("gone", { resolved: true }),
        thread("whole", { line: null, originalLine: null }),
      ],
      [quoting("c1", "pr-87", "kept", "open"), quoting("c2", "pr-87", "in", "included")],
    );
    expect(
      plan.steps.map((step) =>
        "include" in step ? step.include : step.create.origin?.externalThreadId,
      ),
    ).toEqual(["new", "c1"]);
    expect(plan.steps.map((step) => Object.keys(step)[0])).toEqual(["create", "include"]);
    expect(plan.over).toBe(0);

    const included = Array.from({ length: MAX_REVIEW_COMMENTS_PER_INPUT - 1 }, (_, index) =>
      quoting(`c${String(index)}`, "pr-87", `old${String(index)}`, "included"),
    );
    const capped = planQuoteAll(entity, [thread("a"), thread("b"), thread("c")], included);
    expect(capped.steps).toHaveLength(1);
    expect(capped.over).toBe(2);
  });

  it("decides refetch intervals and post-retry eligibility by error type", () => {
    expect(decideReviewThreadsRefetch(undefined)).toBe(REVIEW_THREADS_REFETCH_MS);
    expect(decideReviewThreadsRefetch(null)).toBe(REVIEW_THREADS_REFETCH_MS);
    expect(
      decideReviewThreadsRefetch(
        new ApiError("invalid_state", "Wait.", { reason: "rate-limited" }),
      ),
    ).toBe(false);
    expect(decideReviewThreadsRefetch(new Error("gone"))).toBe(REVIEW_THREADS_RETRY_MS);
    expect(REVIEW_THREADS_RETRY_MS).toBeGreaterThan(REVIEW_THREADS_REFETCH_MS);

    const refused = (reason?: string): ApiError =>
      new ApiError("invalid_state", "No.", reason === undefined ? undefined : { reason });
    const lost = new ConnectionError({
      operation: "reviewComment.publish",
      url: "http://127.0.0.1:4937",
      reason: "the controller did not answer within 5 s",
      cause: undefined,
    });
    expect(canRetryPost(lost)).toBe(true);
    expect(canRetryPost(refused("source-unreadable"))).toBe(true);
    expect(canRetryPost(refused("rate-limited"))).toBe(true);
    expect(canRetryPost(refused("publish-timed-out"))).toBe(true);

    expect(canRetryPost(refused())).toBe(false);
    expect(canRetryPost(refused("no-change-review"))).toBe(false);
    expect(canRetryPost(new ApiError("validation", "Not postable."))).toBe(false);
    expect(canRetryPost(new RequestError([], undefined))).toBe(false);
    expect(canRetryPost(new Error("boom"))).toBe(false);
  });
});
