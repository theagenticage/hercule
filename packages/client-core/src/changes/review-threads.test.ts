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

/** The hunk GitHub gives a comment on line 12 of the new side: from its header to that line. */
const HUNK = [
  "@@ -10,5 +10,6 @@ export const total = (items) => {",
  "   const sum = items.reduce(add, 0);",
  "-  return sum;",
  "+  const delivery = deliveryCost(items);",
  "+  return sum + delivery;",
].join("\n");

/** Builds a thread of `src/cart.ts` on the new side, about line 12, as GitHub reads it. */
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

/** A checkout's patch of the same file, two lines further down: the working tree moved on. */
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

describe("readThreadExcerpt", () => {
  it("quotes the last line of its side its hunk ends with, without the diff marker", () => {
    expect(readThreadExcerpt(thread("t"))).toBe("  return sum + delivery;");
  });

  it("quotes as many lines as a thread about several lines spans, on its own side", () => {
    expect(readThreadExcerpt(thread("t", { startLine: 11, line: 12 }))).toBe(
      "  const delivery = deliveryCost(items);\n  return sum + delivery;",
    );
    expect(readThreadExcerpt(thread("t", { side: "old", line: 11, originalLine: 11 }))).toBe(
      "  return sum;",
    );
  });

  it("quotes an outdated thread by its original line, and nothing for one about the whole file", () => {
    expect(readThreadExcerpt(thread("t", { line: null, outdated: true }))).toBe(
      "  return sum + delivery;",
    );
    expect(readThreadExcerpt(thread("t", { line: null, originalLine: null }))).toBeUndefined();
    // A hunk with fewer lines than the thread is about quotes nothing.
    expect(readThreadExcerpt(thread("t", { startLine: 2, line: 12 }))).toBeUndefined();
  });
});

describe("placeReviewThreads", () => {
  it("places a thread by its lines' text where the diff moved them, never by its line number", () => {
    const moved = thread("t1");
    const gone = thread("t2", { diffHunk: "@@ -1 +1 @@\n+const removed = true;", line: 1 });
    const whole = thread("t3", { line: null, originalLine: null });
    expect(placeReviewThreads([moved, gone, whole], MOVED_PATCH)).toEqual({
      placed: [{ item: moved, startLine: 14, endLine: 14 }],
      outdated: [gone, whole],
    });
  });
});

describe("groupThreadsByPath", () => {
  it("groups items by their thread's file, in the order given", () => {
    const [a, b, c] = [thread("a"), thread("b", { path: "README.md" }), thread("c")];
    expect([...groupThreadsByPath([{ thread: a }, { thread: b }, { thread: c }])]).toEqual([
      ["src/cart.ts", [{ thread: a }, { thread: c }]],
      ["README.md", [{ thread: b }]],
    ]);
  });
});

describe("countOpenThreadsByPath", () => {
  it("counts each file's open threads from the list alone, leaving the resolved out", () => {
    const counts = countOpenThreadsByPath([
      thread("a"),
      thread("b"),
      thread("c", { resolved: true }),
      thread("d", { path: "README.md" }),
      thread("e", { path: "docs/a.md", resolved: true }),
    ]);
    expect([...counts]).toEqual([
      ["src/cart.ts", 2],
      ["README.md", 1],
    ]);
  });
});

/** Builds a comment of the session that quotes the thread `threadId` of `entityId`, in `state`. */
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

describe("standsForThread", () => {
  const posted = (state: ReviewComment["state"]): ReviewComment => ({
    ...quoting("p1", "pr-87", undefined, state),
    publication: {
      url: "https://github.com/acme/shop/pull/87#discussion_r1",
      publishedAt: "2026-12-04T10:00:00.000Z",
    },
  });

  it("matches a quote by its thread's id and a posted comment by its thread's first comment, on the entity's diff", () => {
    expect(standsForThread(quoting("c1", "pr-87", "t1", "dismissed"), "pr-87", thread("t1"))).toBe(
      true,
    );
    expect(standsForThread(posted("open"), "pr-87", thread("t1"))).toBe(true);
    expect(standsForThread(quoting("c1", "pr-87", "t2", "open"), "pr-87", thread("t1"))).toBe(
      false,
    );
    expect(standsForThread(quoting("c1", "pr-87", undefined, "open"), "pr-87", thread("t1"))).toBe(
      false,
    );
    expect(standsForThread(posted("open"), "pr-88", thread("t1"))).toBe(false);
  });

  it("matches a sent, posted comment whose thread has replies, which the thread's card does not offer", () => {
    expect(standsForThread(posted("sent"), "pr-87", thread("t1"))).toBe(true);
    expect(findThreadComment([posted("sent")], "pr-87", thread("t1"))).toBeUndefined();
  });
});

describe("findThreadComment", () => {
  it("matches by entity and thread, the active comment before a sent one", () => {
    const sent = quoting("c1", "pr-87", "t1", "sent");
    const included = quoting("c2", "pr-87", "t1", "included");
    const otherEntity = quoting("c3", "pr-88", "t1", "included");
    expect(findThreadComment([sent, included, otherEntity], "pr-87", thread("t1"))).toBe(included);
    expect(findThreadComment([sent, otherEntity], "pr-87", thread("t1"))).toBe(sent);
    expect(findThreadComment([otherEntity], "pr-87", thread("t1"))).toBeUndefined();
  });

  describe("a comment posted as the thread", () => {
    const posted = (state: ReviewComment["state"]): ReviewComment => ({
      ...quoting("p1", "pr-87", undefined, state),
      publication: {
        url: "https://github.com/acme/shop/pull/87#discussion_r1",
        publishedAt: "2026-12-04T10:00:00.000Z",
      },
    });
    const alone = thread("t1", { comments: [thread("t1").comments[0]!] });

    it("stands for the thread, its replies or not, until it is sent", () => {
      expect(findThreadComment([posted("included")], "pr-87", alone)).toEqual(posted("included"));
      expect(findThreadComment([posted("open")], "pr-87", thread("t1"))).toEqual(posted("open"));
      expect(findThreadComment([posted("sent")], "pr-87", alone)).toEqual(posted("sent"));
    });

    it("stands for nothing once sent and the thread has replies, so the whole conversation can be quoted", () => {
      expect(findThreadComment([posted("sent")], "pr-87", thread("t1"))).toBeUndefined();
    });

    it("gives way to a comment that quotes the thread", () => {
      const quote = quoting("c2", "pr-87", "t1", "open");
      expect(findThreadComment([posted("included"), quote], "pr-87", thread("t1"))).toBe(quote);
    });

    it("is not matched on another entity or when dismissed", () => {
      expect(findThreadComment([posted("included")], "pr-88", alone)).toBeUndefined();
      expect(findThreadComment([posted("dismissed")], "pr-87", alone)).toBeUndefined();
    });
  });
});

describe("extractPlainFirstLine", () => {
  it("turns the first line's Markdown into plain words", () => {
    expect(
      extractPlainFirstLine("**its own error**: see `fee` in [the docs](https://x.test/a)"),
    ).toBe("its own error: see fee in the docs");
    expect(extractPlainFirstLine("## _Round_ it\nsecond line")).toBe("Round it");
  });

  it("skips HTML comments and blank lines, and leaves snake_case alone", () => {
    expect(extractPlainFirstLine("<!-- bot\nnote -->\n\nuse total_cost_net")).toBe(
      "use total_cost_net",
    );
    expect(extractPlainFirstLine("<!-- only -->")).toBe("");
  });

  it("drops a list's or quote's marker, HTML tags, and emphasis left open on the first line", () => {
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
  });

  it("keeps inline code's own characters and a lone asterisk", () => {
    expect(extractPlainFirstLine("use `a**b` and `_x_`, not 2 * 3")).toBe(
      "use a**b and _x_, not 2 * 3",
    );
  });
});

describe("listEntityComments", () => {
  it("lists the entity's comments, leaving out those a shown thread's card stands for", () => {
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
  });

  it("leaves out every comment quoting a shown thread, a sent one beside a later open one", () => {
    const sent = quoting("c1", "pr-87", "t1", "sent");
    const open = quoting("c2", "pr-87", "t1", "open");
    expect(listEntityComments([sent, open], "pr-87", [thread("t1")])).toEqual([]);
    expect(listEntityComments([sent, open], "pr-87", [])).toEqual([sent, open]);
  });

  it("leaves out a comment posted on GitHub once its thread is shown, and keeps it until then", () => {
    const posted = {
      ...quoting("c1", "pr-87", undefined, "included"),
      publication: {
        url: "https://github.com/acme/shop/pull/87#discussion_r1",
        publishedAt: "2026-12-04T10:00:00.000Z",
      },
    } as ReviewComment;
    expect(listEntityComments([posted], "pr-87", [thread("t1")])).toEqual([]);
    expect(listEntityComments([posted], "pr-87", [])).toEqual([posted]);
  });

  it("leaves out a sent comment posted as a thread that has replies, which the card does not stand on", () => {
    const posted = {
      ...quoting("c1", "pr-87", undefined, "sent"),
      publication: {
        url: "https://github.com/acme/shop/pull/87#discussion_r1",
        publishedAt: "2026-12-04T10:00:00.000Z",
      },
    } as ReviewComment;
    const replied = thread("t1");
    expect(replied.comments.length).toBeGreaterThan(1);
    expect(findThreadComment([posted], "pr-87", replied)).toBeUndefined();
    expect(listEntityComments([posted], "pr-87", [replied])).toEqual([]);
  });
});

describe("isPublishable", () => {
  const withCommit = (over: Partial<ReviewComment>): ReviewComment =>
    ({
      ...quoting("c1", "pr-87", undefined, "open"),
      anchor: { ...quoting("c1", "pr-87", undefined, "open").anchor, commit: "a".repeat(40) },
      createdBy: "user",
      ...over,
    }) as ReviewComment;

  it("allows the user's own open or included comment on an entity's diff with its commit", () => {
    expect(isPublishable(withCommit({}))).toBe(true);
    expect(isPublishable(withCommit({ state: "included" }))).toBe(true);
  });

  it.each([
    ["an agent's comment", { createdBy: "session:s-1" }],
    ["a quote of an outside thread", { origin: quoting("c1", "pr-87", "t1", "open").origin }],
    [
      "a posted comment",
      { publication: { url: "https://x.test/1", publishedAt: "2026-12-04T10:00:00.000Z" } },
    ],
    ["a sent comment", { state: "sent" }],
    ["a dismissed comment", { state: "dismissed" }],
    ["a comment with no commit", { anchor: quoting("c1", "pr-87", undefined, "open").anchor }],
    [
      "a comment on a checkout's diff",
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
  ] as const)("refuses %s", (_name, over) => {
    expect(isPublishable(withCommit(over as Partial<ReviewComment>))).toBe(false);
  });
});

describe("buildThreadCommentInput", () => {
  const entity = { id: "pr-87", ref: "github:pr:acme/shop#87" };

  it("quotes the thread's lines on the entity's diff, with its comments and where it came from", () => {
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
  });

  it("builds nothing for a thread that quotes no lines, or only an empty one", () => {
    expect(
      buildThreadCommentInput(entity, thread("t1", { line: null, originalLine: null })),
    ).toBeUndefined();
    expect(
      buildThreadCommentInput(entity, thread("t1", { diffHunk: "@@ -1 +1 @@\n+", line: 1 })),
    ).toBeUndefined();
  });

  it("keeps a long thread id whole, and refuses to quote one past the bound rather than drop it", () => {
    const long = "x".repeat(220);
    expect(buildThreadCommentInput(entity, thread(long))?.origin?.externalThreadId).toBe(long);
    const past = thread("x".repeat(MAX_EXTERNAL_THREAD_ID_LENGTH + 1));
    expect(buildThreadCommentInput(entity, past)).toBeUndefined();
    expect(explainUnquotable(past)).toBe("Its id is too long to quote");
  });
});

describe("explainUnquotable", () => {
  it("says why a thread offers no Add to message, and nothing for one that can be quoted", () => {
    expect(explainUnquotable(thread("t"))).toBeUndefined();
    expect(explainUnquotable(thread("t", { line: null, originalLine: null }))).toBe(
      "About the whole file",
    );
    expect(explainUnquotable(thread("t", { diffHunk: "@@ -1 +1 @@\n+", line: 1 }))).toBe(
      "Its lines are not in its diff",
    );
  });
});

describe("describeThreadPlace", () => {
  it("names a thread's file and lines, or the file alone for one about the whole file", () => {
    expect(describeThreadPlace(thread("t"))).toBe("cart.ts:12");
    expect(describeThreadPlace(thread("t", { startLine: 11 }))).toBe("cart.ts:11–12");
    expect(describeThreadPlace(thread("t", { line: null, originalLine: null }))).toBe("cart.ts");
  });
});

describe("planQuoteAll", () => {
  const entity = { id: "pr-87", ref: "github:pr:acme/shop#87" };

  it("writes for each open thread not in the message: a create, or the include of its open comment by id", () => {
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
  });

  it("stops at the most one message carries, and counts the threads left out", () => {
    const included = Array.from({ length: MAX_REVIEW_COMMENTS_PER_INPUT - 1 }, (_, index) =>
      quoting(`c${String(index)}`, "pr-87", `old${String(index)}`, "included"),
    );
    const plan = planQuoteAll(entity, [thread("a"), thread("b"), thread("c")], included);
    expect(plan.steps).toHaveLength(1);
    expect(plan.over).toBe(2);
  });
});

describe("formatReviewThreadBody", () => {
  const comment = (name: string, body: string) => ({
    author: { name },
    body,
    createdAt: "2026-11-01T10:00:00Z",
    url: "https://github.com/acme/shop/pull/87#discussion_r1",
  });

  it("writes each comment as its author's name and its text, in order", () => {
    expect(
      formatReviewThreadBody({
        comments: [comment("marta-vos", "Round the total."), comment("octocat", "Done.")],
      }),
    ).toBe("marta-vos: Round the total.\n\noctocat: Done.");
  });

  it("cuts a long thread in the middle, keeping its first and last words", () => {
    const body = formatReviewThreadBody({
      comments: [comment("marta-vos", "x".repeat(5000)), comment("octocat", "The last word.")],
    });
    expect(body.length).toBe(MAX_REVIEW_COMMENT_BODY_LENGTH);
    expect(body.startsWith("marta-vos: x")).toBe(true);
    expect(body).toContain("\n…\n");
    expect(body.endsWith("octocat: The last word.")).toBe(true);
  });
});

describe("decideReviewThreadsRefetch", () => {
  it("reads every minute while reads succeed", () => {
    expect(decideReviewThreadsRefetch(undefined)).toBe(REVIEW_THREADS_REFETCH_MS);
    expect(decideReviewThreadsRefetch(null)).toBe(REVIEW_THREADS_REFETCH_MS);
  });

  it("stops after the rate limit and slows after any other failure", () => {
    const limited = new ApiError("invalid_state", "Wait.", { reason: "rate-limited" });
    expect(decideReviewThreadsRefetch(limited)).toBe(false);
    expect(decideReviewThreadsRefetch(new Error("gone"))).toBe(REVIEW_THREADS_RETRY_MS);
    expect(REVIEW_THREADS_RETRY_MS).toBeGreaterThan(REVIEW_THREADS_REFETCH_MS);
  });
});

describe("canRetryPost", () => {
  const refused = (reason?: string): ApiError =>
    new ApiError("invalid_state", "No.", reason === undefined ? undefined : { reason });

  it("offers a retry when the controller did not answer, or GitHub could not or did not yet", () => {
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
  });

  it("offers none when posting again would fail the same way", () => {
    expect(canRetryPost(refused())).toBe(false);
    expect(canRetryPost(refused("no-change-review"))).toBe(false);
    expect(canRetryPost(new ApiError("validation", "Not postable."))).toBe(false);
    expect(canRetryPost(new RequestError([], undefined))).toBe(false);
    expect(canRetryPost(new Error("boom"))).toBe(false);
  });
});
