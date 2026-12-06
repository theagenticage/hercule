/**
 * Tests that a Review Comment is placed by the lines it quotes: at the one
 * place they match, at the match nearest its own line when there are
 * several, and in the outdated strip when there is none; and what a client
 * draws of comments: their lines in words, the composer's chips, what
 * taking one off a message does, and the order the keys step through.
 */
import { MAX_REVIEW_COMMENT_EXCERPT_LENGTH, type ReviewComment } from "@hercule/contract";
import { describe, expect, it, vi } from "vitest";
import type { HerculeClient } from "../client";
import { cutExcerpt } from "./patch-lines";
import {
  buildReviewContext,
  decideRemovalFromMessage,
  describeCommentPlace,
  describeCommentRange,
  includeKeptComments,
  planInclusionToggle,
  showsReviewRow,
  groupCommentsByPath,
  listCheckoutComments,
  listIncludedComments,
  countCommentsOverLimit,
  listCarriedCommentIds,
  listUnlistedComments,
  orderSteppedComments,
  planIncludeKept,
  putReviewComment,
  waitsOnUser,
} from "./review-comments";
import { placeFileComments, placeReviewComment } from "./review-placement";

const PATCH = [
  "diff --git a/src/cart.ts b/src/cart.ts",
  "--- a/src/cart.ts",
  "+++ b/src/cart.ts",
  "@@ -10,5 +10,6 @@ export const total = (items) => {",
  "   const sum = items.reduce(add, 0);",
  "-  return sum;",
  "+  const delivery = deliveryCost(items);",
  "+  return sum + delivery;",
  " }",
  " ",
  " return;",
  "@@ -40,4 +41,4 @@",
  "-old tail",
  "+new tail",
  " }",
  " ",
  " return;",
].join("\n");

describe("placeReviewComment", () => {
  it("places an excerpt that matches once at its lines", () => {
    expect(
      placeReviewComment(
        PATCH,
        "new",
        "  const delivery = deliveryCost(items);\n  return sum + delivery;",
      ),
    ).toEqual({ kind: "placed", startLine: 11, endLine: 12 });
  });

  it("reads the side the comment is on", () => {
    expect(placeReviewComment(PATCH, "old", "  return sum;")).toEqual({
      kind: "placed",
      startLine: 11,
      endLine: 11,
    });
    expect(placeReviewComment(PATCH, "new", "  return sum;")).toEqual({ kind: "outdated" });
  });

  it("picks the match nearest the hint when the lines repeat", () => {
    const excerpt = "}\n\nreturn;";
    expect(placeReviewComment(PATCH, "new", excerpt, { line: 13, span: 3 })).toEqual({
      kind: "placed",
      startLine: 13,
      endLine: 15,
    });
    expect(placeReviewComment(PATCH, "new", excerpt, { line: 40, span: 3 })).toEqual({
      kind: "placed",
      startLine: 42,
      endLine: 44,
    });
    // With no hint, the first match wins.
    expect(placeReviewComment(PATCH, "new", excerpt)).toMatchObject({ startLine: 13 });
  });

  it("matches whole lines only", () => {
    expect(placeReviewComment(PATCH, "new", "const sum")).toEqual({ kind: "outdated" });
    expect(placeReviewComment(PATCH, "new", "new tail\n}")).toEqual({
      kind: "placed",
      startLine: 41,
      endLine: 42,
    });
  });

  it("never matches across the lines a hunk separator hides", () => {
    // Line 15 ends the first hunk and line 41 starts the second.
    expect(placeReviewComment(PATCH, "new", "return;\nnew tail")).toEqual({ kind: "outdated" });
  });

  it("calls a comment whose lines are gone outdated", () => {
    expect(placeReviewComment(PATCH, "new", "  return total;")).toEqual({ kind: "outdated" });
  });

  it("places an excerpt that was cut in the middle at the lines it was cut from", () => {
    const long = Array.from(
      { length: 200 },
      (_, index) => `+line ${String(index)} ${"x".repeat(30)}`,
    );
    const patch = ["@@ -0,0 +1,200 @@", ...long].join("\n");
    const quoted = long
      .slice(10, 190)
      .map((line) => line.slice(1))
      .join("\n");
    expect(quoted.length).toBeGreaterThan(MAX_REVIEW_COMMENT_EXCERPT_LENGTH);
    expect(placeReviewComment(patch, "new", cutExcerpt(quoted), { line: 11, span: 180 })).toEqual({
      kind: "placed",
      startLine: 11,
      endLine: 190,
    });
    // With no hint, a cut excerpt cannot tell how many lines it was cut from.
    expect(placeReviewComment(patch, "new", cutExcerpt(quoted))).toEqual({ kind: "outdated" });
  });

  it("puts an unchanged cut excerpt of repeated lines back on all the lines it was cut from", () => {
    const repeated = Array.from({ length: 300 }, () => `+${"y".repeat(60)}`);
    const patch = ["@@ -0,0 +1,300 @@", ...repeated].join("\n");
    const quoted = repeated
      .slice(89, 169)
      .map((line) => line.slice(1))
      .join("\n");
    expect(quoted.length).toBeGreaterThan(MAX_REVIEW_COMMENT_EXCERPT_LENGTH);
    expect(placeReviewComment(patch, "new", cutExcerpt(quoted), { line: 90, span: 80 })).toEqual({
      kind: "placed",
      startLine: 90,
      endLine: 169,
    });
  });

  it("places an 1,800-line excerpt on a 300 KB patch of repeated short lines in milliseconds", () => {
    // 100,000 lines of "a", 300 KB with their markers and line feeds.
    const count = 100_000;
    const patch = [
      `@@ -0,0 +1,${String(count)} @@`,
      ...Array.from({ length: count }, () => "+a"),
    ].join("\n");
    const excerpt = Array.from({ length: 1800 }, () => "a").join("\n");
    expect(excerpt.length).toBe(3599);
    const long = Array.from({ length: 3000 }, () => "a").join("\n");
    // Placing reads the patch once, about 13 ms here, and the one pass over it
    // adds a few ms more; scanning every start took 274 ms. So the guard is
    // relative, not a wall-clock limit: each placement may take at most 12
    // times what a placement that finds nothing takes on the same patch. Each
    // of the three is timed in the same five rounds and its fastest round kept,
    // so a machine busy with other tests slows all three alike and the ratio
    // holds, while the slow way never gets under it.
    const place = {
      none: () => placeReviewComment(patch, "new", "b", { line: 1, span: 1 }),
      whole: () => placeReviewComment(patch, "new", excerpt, { line: 40_000, span: 1800 }),
      cut: () => placeReviewComment(patch, "new", cutExcerpt(long), { line: 20_000, span: 3000 }),
    };
    const fastest = { none: Infinity, whole: Infinity, cut: Infinity };
    const result = { whole: place.whole(), cut: place.cut() };
    for (let round = 0; round < 5; round++) {
      for (const name of ["none", "whole", "cut"] as const) {
        const started = performance.now();
        place[name]();
        fastest[name] = Math.min(fastest[name], performance.now() - started);
      }
    }
    expect(fastest.whole).toBeLessThan(12 * fastest.none);
    expect(fastest.cut).toBeLessThan(12 * fastest.none);
    expect(result.whole).toEqual({ kind: "placed", startLine: 40_000, endLine: 41_799 });
    expect(result.cut).toEqual({ kind: "placed", startLine: 20_000, endLine: 22_999 });
  });

  it("places comments on a large patch of repeated lines in milliseconds", () => {
    // About 138 KB: 3,000 equal lines of 45 characters.
    const repeated = Array.from({ length: 3000 }, () => `+${"z".repeat(45)}`);
    const patch = ["@@ -0,0 +1,3000 @@", ...repeated].join("\n");
    const lines = (from: number, to: number): string =>
      repeated
        .slice(from - 1, to)
        .map((line) => line.slice(1))
        .join("\n");
    const comments = [
      comment("cut", { excerpt: cutExcerpt(lines(90, 300)), startLine: 90, endLine: 300 }),
      comment("whole", { excerpt: lines(1500, 1510), startLine: 1500, endLine: 1510 }),
    ];
    const started = performance.now();
    const placed = placeFileComments(comments, patch);
    expect(performance.now() - started).toBeLessThan(250);
    expect(placed.placed.map(({ startLine, endLine }) => [startLine, endLine])).toEqual([
      [90, 300],
      [1500, 1510],
    ]);
  });
});

/** The origin of a quote of an outside review thread; the tests read only that it is there. */
const QUOTE_ORIGIN = { entityId: "e-1", externalThreadId: "t-1" } as NonNullable<
  ReviewComment["origin"]
>;

const comment = (
  id: string,
  fields: {
    readonly path?: string;
    readonly startLine?: number;
    readonly endLine?: number;
    readonly excerpt?: string;
    readonly state?: ReviewComment["state"];
    readonly createdBy?: string;
    readonly checkoutId?: string;
    readonly updatedAt?: string;
    readonly origin?: ReviewComment["origin"];
  } = {},
): ReviewComment => ({
  id,
  sessionId: "s-1",
  anchor: {
    kind: "workspaceDiff",
    checkoutId: fields.checkoutId ?? "c-1",
    path: fields.path ?? "src/cart.ts",
    side: "new",
    startLine: fields.startLine ?? 11,
    endLine: fields.endLine ?? fields.startLine ?? 11,
    excerpt: fields.excerpt ?? "  const delivery = deliveryCost(items);",
  },
  body: "Name it deliveryFee.",
  state: fields.state ?? "included",
  createdAt: "2026-12-03T10:00:00.000Z",
  createdBy: fields.createdBy ?? "user",
  updatedAt: fields.updatedAt ?? "2026-12-03T10:00:00.000Z",
  ...(fields.origin === undefined ? {} : { origin: fields.origin }),
});

describe("placeFileComments", () => {
  it("puts comments that match in the margin by last line, and the rest in the outdated strip", () => {
    const late = comment("late", { excerpt: "new tail", startLine: 41 });
    const early = comment("early");
    const gone = comment("gone", { excerpt: "  return total;" });
    expect(placeFileComments([late, gone, early], PATCH)).toEqual({
      placed: [
        { comment: early, startLine: 11, endLine: 11 },
        { comment: late, startLine: 41, endLine: 41 },
      ],
      outdated: [gone],
    });
  });
});

describe("listCheckoutComments", () => {
  it("keeps the checkout's comments that are not dismissed", () => {
    const kept = comment("kept");
    const sent = comment("sent", { state: "sent" });
    expect(
      listCheckoutComments(
        [
          kept,
          sent,
          comment("dismissed", { state: "dismissed" }),
          comment("other", { checkoutId: "c-2" }),
        ],
        "c-1",
      ),
    ).toEqual([kept, sent]);
  });
});

describe("the composer's chips", () => {
  it("lists the included comments in the order they were included", () => {
    const second = comment("second", { updatedAt: "2026-12-03T10:05:00.000Z" });
    const first = comment("first", { updatedAt: "2026-12-03T10:01:00.000Z" });
    expect(
      listIncludedComments([second, comment("open", { state: "open" }), first]).map(
        (each) => each.id,
      ),
    ).toEqual(["first", "second"]);
  });

  it("names a comment by its file and lines", () => {
    expect(describeCommentPlace({ path: "src/cart.ts", startLine: 11, endLine: 11 })).toBe(
      "cart.ts:11",
    );
    expect(describeCommentPlace({ path: "cart.ts", startLine: 11, endLine: 14 })).toBe(
      "cart.ts:11–14",
    );
  });

  it("counts only a session's open findings as waiting on the user", () => {
    expect(waitsOnUser({ state: "open", createdBy: "session:s-2" })).toBe(true);
    expect(waitsOnUser({ state: "included", createdBy: "session:s-2" })).toBe(false);
    expect(waitsOnUser({ state: "open", createdBy: "user" })).toBe(false);
  });

  it("names the lines of a comment form: one line, a range, and the old side", () => {
    const lines = (side: "new" | "old", startLine: number, endLine: number) => ({
      side,
      startLine,
      endLine,
    });
    expect(describeCommentRange(lines("new", 44, 44))).toBe("line 44");
    expect(describeCommentRange(lines("new", 43, 48))).toBe("lines 43 to 48");
    expect(describeCommentRange(lines("old", 44, 44))).toBe("line 44 (old side)");
    expect(describeCommentRange(lines("old", 43, 48))).toBe("lines 43 to 48 (old side)");
  });
});

describe("orderSteppedComments", () => {
  it("steps through the comments not sent, by file and then by line", () => {
    const comments = [
      comment("b-20", { path: "b.ts", startLine: 20 }),
      comment("a-sent", { path: "a.ts", startLine: 1, state: "sent" }),
      comment("b-5", { path: "b.ts", startLine: 5, state: "open" }),
      comment("a-9", { path: "a.ts", startLine: 9 }),
      comment("gone", { path: "gone.ts" }),
    ];
    expect(orderSteppedComments(comments, ["a.ts", "b.ts"]).map((each) => each.id)).toEqual([
      "a-9",
      "b-5",
      "b-20",
    ]);
  });
});

describe("putReviewComment", () => {
  it("replaces a comment in its place, adds a new one last, and drops a dismissed one", () => {
    const first = comment("first");
    const second = comment("second");
    const edited = { ...first, body: "Edited." };
    expect(putReviewComment([first, second], edited)).toEqual([edited, second]);
    const third = comment("third");
    expect(putReviewComment([first, second], third)).toEqual([first, second, third]);
    expect(putReviewComment([first, second], { ...first, state: "dismissed" })).toEqual([second]);
  });
});

describe("putReviewComment with a late answer", () => {
  it("keeps a comment the list saw sent, and one changed after the answer", () => {
    const sent = comment("a", { state: "sent", updatedAt: "2026-12-03T10:05:00.000Z" });
    const lateInclude = comment("a", { state: "included", updatedAt: "2026-12-03T10:04:00.000Z" });
    expect(putReviewComment([sent], lateInclude)).toEqual([sent]);
    const edited = { ...comment("b", { updatedAt: "2026-12-03T10:06:00.000Z" }), body: "New." };
    const older = comment("b", { updatedAt: "2026-12-03T10:01:00.000Z" });
    expect(putReviewComment([edited], older)).toEqual([edited]);
  });
});

describe("listCarriedCommentIds and countCommentsOverLimit", () => {
  it("lists the comments an input carries, and none for one that carries none", () => {
    expect(
      listCarriedCommentIds({ context: [{ kind: "reviewComment", commentId: "c1" }] }),
    ).toEqual(["c1"]);
    expect(listCarriedCommentIds({})).toEqual([]);
  });

  it("counts the comments past the most a message carries", () => {
    expect(countCommentsOverLimit(Array.from({ length: 50 }))).toBe(0);
    expect(countCommentsOverLimit(Array.from({ length: 53 }))).toBe(3);
  });
});

describe("buildReviewContext", () => {
  it("names each comment the message carries, and nothing for none", () => {
    expect(buildReviewContext([])).toEqual({});
    expect(buildReviewContext([comment("a"), comment("b")])).toEqual({
      context: [
        { kind: "reviewComment", commentId: "a" },
        { kind: "reviewComment", commentId: "b" },
      ],
    });
  });
});

describe("groupCommentsByPath and listUnlistedComments", () => {
  it("groups the comments by file, and finds those on a file the list does not hold", () => {
    const a1 = comment("a1", { path: "a.ts" });
    const b = comment("b", { path: "b.ts" });
    const a2 = comment("a2", { path: "a.ts" });
    expect(groupCommentsByPath([a1, b, a2])).toEqual(
      new Map([
        ["a.ts", [a1, a2]],
        ["b.ts", [b]],
      ]),
    );
    expect(listUnlistedComments([a1, b, a2], ["a.ts"])).toEqual([b]);
  });
});

describe("planIncludeKept", () => {
  const open = (id: string, fields: Parameters<typeof comment>[1] = {}) =>
    comment(id, { state: "open", ...fields });
  const manyIncluded = (count: number) =>
    Array.from({ length: count }, (_, index) => comment(`in-${String(index)}`));

  it("adds nothing when nothing is kept", () => {
    expect(planIncludeKept([])).toEqual({ kept: 0, add: [] });
  });

  it("adds nothing for one kept comment, which is left to its card", () => {
    expect(planIncludeKept([open("a")])).toEqual({ kept: 1, add: [] });
  });

  it("adds every kept comment, in the order given, when they all fit", () => {
    const [a, b, c] = [open("a"), open("b"), open("c")];
    expect(planIncludeKept([a, comment("in"), b, c])).toEqual({ kept: 3, add: [a, b, c] });
  });

  it("adds the oldest that fit beside the included ones", () => {
    const [a, b, c] = [open("a"), open("b"), open("c")];
    const plan = planIncludeKept([...manyIncluded(48), a, b, c]);
    expect(plan.kept).toBe(3);
    expect(plan.add).toEqual([a, b]);
  });

  it("adds nothing when the message is full", () => {
    const plan = planIncludeKept([...manyIncluded(50), open("a"), open("b")]);
    expect(plan).toEqual({ kept: 2, add: [] });
  });

  it("leaves a quote of an outside thread to its thread's card", () => {
    const own = open("a");
    const plan = planIncludeKept([own, open("quote", { origin: QUOTE_ORIGIN }), open("b")]);
    expect(plan.kept).toBe(2);
    expect(plan.add.map((each) => each.id)).toEqual(["a", "b"]);
  });

  it("leaves a session's finding and a sent comment out", () => {
    const own = open("a");
    const other = open("b");
    const plan = planIncludeKept([
      own,
      open("finding", { createdBy: "session:s-9" }),
      comment("sent", { state: "sent" }),
      other,
    ]);
    expect(plan).toEqual({ kept: 2, add: [own, other] });
  });
});

describe("showsReviewRow", () => {
  it("shows for a chip, or for two kept comments to add, and not for one", () => {
    expect(showsReviewRow([])).toBe(false);
    expect(showsReviewRow([comment("in")])).toBe(true);
    expect(showsReviewRow([comment("a", { state: "open" })])).toBe(false);
    expect(showsReviewRow([comment("a", { state: "open" }), comment("b", { state: "open" })])).toBe(
      true,
    );
  });
});

describe("decideRemovalFromMessage", () => {
  it("deletes a quote of an outside thread, and moves anything else back to open", () => {
    expect(decideRemovalFromMessage({ origin: QUOTE_ORIGIN })).toBe("delete");
    expect(decideRemovalFromMessage({})).toBe("open");
  });
});

describe("planInclusionToggle", () => {
  it("includes a kept comment, and takes an included one out as its removal is decided", () => {
    expect(planInclusionToggle({ state: "open" })).toEqual({ update: { state: "included" } });
    expect(planInclusionToggle({ state: "included" })).toEqual({ update: { state: "open" } });
    expect(planInclusionToggle({ state: "included", origin: QUOTE_ORIGIN })).toEqual({
      delete: true,
    });
  });
});

describe("includeKeptComments", () => {
  it("includes each comment, and counts the writes that failed without stopping", async () => {
    const update = vi.fn(({ params }: { params: { id: string } }) =>
      params.id === "b"
        ? Promise.reject(new Error("down"))
        : Promise.resolve({ id: params.id, state: "included" } as ReviewComment),
    );
    const client = { reviewComment: { update } } as unknown as HerculeClient;
    const result = await includeKeptComments(client, [comment("a"), comment("b"), comment("c")]);
    expect(result.included.map((each) => each.id)).toEqual(["a", "c"]);
    expect(result.failed).toBe(1);
    expect(update).toHaveBeenCalledTimes(3);
  });
});
