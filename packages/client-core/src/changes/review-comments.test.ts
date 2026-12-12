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
import { ApiError } from "../errors";
import { cutExcerpt } from "./patch-lines";
import {
  buildReviewContext,
  decideRemovalFromMessage,
  describeCommentFolder,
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

describe("placeReviewComment and placeFileComments", () => {
  it("places exact, side-specific, nearest-hint, whole-line, and cut excerpts, marking non-matches outdated", () => {
    expect(
      placeReviewComment(
        PATCH,
        "new",
        "  const delivery = deliveryCost(items);\n  return sum + delivery;",
      ),
    ).toEqual({ kind: "placed", startLine: 11, endLine: 12 });

    expect(placeReviewComment(PATCH, "old", "  return sum;")).toEqual({
      kind: "placed",
      startLine: 11,
      endLine: 11,
    });
    expect(placeReviewComment(PATCH, "new", "  return sum;")).toEqual({ kind: "outdated" });

    const repeated = "}\n\nreturn;";
    expect(placeReviewComment(PATCH, "new", repeated, { line: 13, span: 3 })).toEqual({
      kind: "placed",
      startLine: 13,
      endLine: 15,
    });
    expect(placeReviewComment(PATCH, "new", repeated, { line: 40, span: 3 })).toEqual({
      kind: "placed",
      startLine: 42,
      endLine: 44,
    });
    expect(placeReviewComment(PATCH, "new", repeated)).toMatchObject({ startLine: 13 });

    expect(placeReviewComment(PATCH, "new", "const sum")).toEqual({ kind: "outdated" });
    expect(placeReviewComment(PATCH, "new", "new tail\n}")).toEqual({
      kind: "placed",
      startLine: 41,
      endLine: 42,
    });
    expect(placeReviewComment(PATCH, "new", "return;\nnew tail")).toEqual({ kind: "outdated" });
    expect(placeReviewComment(PATCH, "new", "  return total;")).toEqual({ kind: "outdated" });

    // Cut excerpts: distinct lines and repeated lines.
    const long = Array.from(
      { length: 200 },
      (_, index) => `+line ${String(index)} ${"x".repeat(30)}`,
    );
    const longPatch = ["@@ -0,0 +1,200 @@", ...long].join("\n");
    const quoted = long
      .slice(10, 190)
      .map((line) => line.slice(1))
      .join("\n");
    expect(quoted.length).toBeGreaterThan(MAX_REVIEW_COMMENT_EXCERPT_LENGTH);
    expect(
      placeReviewComment(longPatch, "new", cutExcerpt(quoted), { line: 11, span: 180 }),
    ).toEqual({ kind: "placed", startLine: 11, endLine: 190 });
    expect(placeReviewComment(longPatch, "new", cutExcerpt(quoted))).toEqual({ kind: "outdated" });

    const sameLines = Array.from({ length: 300 }, () => `+${"y".repeat(60)}`);
    const samePatch = ["@@ -0,0 +1,300 @@", ...sameLines].join("\n");
    const quotedSame = sameLines
      .slice(89, 169)
      .map((line) => line.slice(1))
      .join("\n");
    expect(quotedSame.length).toBeGreaterThan(MAX_REVIEW_COMMENT_EXCERPT_LENGTH);
    expect(
      placeReviewComment(samePatch, "new", cutExcerpt(quotedSame), { line: 90, span: 80 }),
    ).toEqual({ kind: "placed", startLine: 90, endLine: 169 });

    // placeFileComments orders placed by line and separates outdated.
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

  it("places an 1,800-line excerpt on a 300 KB patch of repeated short lines in linear time", () => {
    const count = 100_000;
    const patch = [
      `@@ -0,0 +1,${String(count)} @@`,
      ...Array.from({ length: count }, () => "+a"),
    ].join("\n");
    const excerpt = Array.from({ length: 1800 }, () => "a").join("\n");
    expect(excerpt.length).toBe(3599);
    const long = Array.from({ length: 3000 }, () => "a").join("\n");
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

    const repeated = Array.from({ length: 3000 }, () => `+${"z".repeat(45)}`);
    const repPatch = ["@@ -0,0 +1,3000 @@", ...repeated].join("\n");
    const lines = (from: number, to: number): string =>
      repeated
        .slice(from - 1, to)
        .map((line) => line.slice(1))
        .join("\n");
    const placed = placeFileComments(
      [
        comment("cut", { excerpt: cutExcerpt(lines(90, 300)), startLine: 90, endLine: 300 }),
        comment("whole", { excerpt: lines(1500, 1510), startLine: 1500, endLine: 1510 }),
      ],
      repPatch,
    );
    expect(placed.placed.map(({ startLine, endLine }) => [startLine, endLine])).toEqual([
      [90, 300],
      [1500, 1510],
    ]);
  });
});

describe("review comment list, formatting, and mutation helpers", () => {
  it("lists checkout, included, stepped, grouped, and unlisted comments and formats ranges", () => {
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

    const second = comment("second", { updatedAt: "2026-12-03T10:05:00.000Z" });
    const first = comment("first", { updatedAt: "2026-12-03T10:01:00.000Z" });
    expect(
      listIncludedComments([second, comment("open", { state: "open" }), first]).map(
        (each) => each.id,
      ),
    ).toEqual(["first", "second"]);

    expect(describeCommentFolder("src/app/cart.ts")).toBe("src/app");
    expect(describeCommentFolder("cart.ts")).toBe("");
    expect(describeCommentPlace({ path: "src/cart.ts", startLine: 11, endLine: 11 })).toBe(
      "cart.ts:11",
    );
    expect(describeCommentPlace({ path: "cart.ts", startLine: 11, endLine: 14 })).toBe(
      "cart.ts:11–14",
    );

    expect(waitsOnUser({ state: "open", createdBy: "session:s-2" })).toBe(true);
    expect(waitsOnUser({ state: "included", createdBy: "session:s-2" })).toBe(false);
    expect(waitsOnUser({ state: "open", createdBy: "user" })).toBe(false);

    expect(describeCommentRange({ side: "new", startLine: 44, endLine: 44 })).toBe("line 44");
    expect(describeCommentRange({ side: "new", startLine: 43, endLine: 48 })).toBe(
      "lines 43 to 48",
    );
    expect(describeCommentRange({ side: "old", startLine: 44, endLine: 44 })).toBe(
      "line 44 (old side)",
    );
    expect(describeCommentRange({ side: "old", startLine: 43, endLine: 48 })).toBe(
      "lines 43 to 48 (old side)",
    );

    expect(
      orderSteppedComments(
        [
          comment("b-20", { path: "b.ts", startLine: 20 }),
          comment("a-sent", { path: "a.ts", startLine: 1, state: "sent" }),
          comment("b-5", { path: "b.ts", startLine: 5, state: "open" }),
          comment("a-9", { path: "a.ts", startLine: 9 }),
          comment("gone", { path: "gone.ts" }),
        ],
        ["a.ts", "b.ts"],
      ).map((each) => each.id),
    ).toEqual(["a-9", "b-5", "b-20"]);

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

  it("merges updates in putReviewComment, guarding against stale or post-sent answers", () => {
    const first = comment("first");
    const second = comment("second");
    const edited = { ...first, body: "Edited." };
    expect(putReviewComment([first, second], edited)).toEqual([edited, second]);
    const third = comment("third");
    expect(putReviewComment([first, second], third)).toEqual([first, second, third]);
    expect(putReviewComment([first, second], { ...first, state: "dismissed" })).toEqual([second]);

    const sent = comment("a", { state: "sent", updatedAt: "2026-12-03T10:05:00.000Z" });
    const lateInclude = comment("a", { state: "included", updatedAt: "2026-12-03T10:04:00.000Z" });
    expect(putReviewComment([sent], lateInclude)).toEqual([sent]);
    const newer = { ...comment("b", { updatedAt: "2026-12-03T10:06:00.000Z" }), body: "New." };
    const older = comment("b", { updatedAt: "2026-12-03T10:01:00.000Z" });
    expect(putReviewComment([newer], older)).toEqual([newer]);
  });

  it("builds message context, checks limits, decides removal/toggle, and plans kept-comment inclusion", () => {
    expect(
      listCarriedCommentIds({ context: [{ kind: "reviewComment", commentId: "c1" }] }),
    ).toEqual(["c1"]);
    expect(listCarriedCommentIds({})).toEqual([]);
    expect(countCommentsOverLimit(Array.from({ length: 50 }))).toBe(0);
    expect(countCommentsOverLimit(Array.from({ length: 53 }))).toBe(3);

    expect(buildReviewContext([])).toEqual({});
    expect(buildReviewContext([comment("a"), comment("b")])).toEqual({
      context: [
        { kind: "reviewComment", commentId: "a" },
        { kind: "reviewComment", commentId: "b" },
      ],
    });

    expect(showsReviewRow([])).toBe(false);
    expect(showsReviewRow([comment("in")])).toBe(true);
    expect(showsReviewRow([comment("a", { state: "open" })])).toBe(false);
    expect(showsReviewRow([comment("a", { state: "open" }), comment("b", { state: "open" })])).toBe(
      true,
    );

    expect(decideRemovalFromMessage({ origin: QUOTE_ORIGIN })).toBe("delete");
    expect(decideRemovalFromMessage({})).toBe("open");

    expect(planInclusionToggle({ state: "open" })).toEqual({ update: { state: "included" } });
    expect(planInclusionToggle({ state: "included" })).toEqual({ update: { state: "open" } });
    expect(planInclusionToggle({ state: "included", origin: QUOTE_ORIGIN })).toEqual({
      delete: true,
    });

    const open = (id: string, fields: Parameters<typeof comment>[1] = {}) =>
      comment(id, { state: "open", ...fields });
    const manyIncluded = (count: number) =>
      Array.from({ length: count }, (_, index) => comment(`in-${String(index)}`));
    const [a, b, c] = [open("a"), open("b"), open("c")];

    expect(planIncludeKept([])).toEqual({ kept: 0, add: [] });
    expect(planIncludeKept([a])).toEqual({ kept: 1, add: [] });
    expect(planIncludeKept([a, comment("in"), b, c])).toEqual({ kept: 3, add: [a, b, c] });
    expect(planIncludeKept([...manyIncluded(48), a, b, c])).toEqual({ kept: 3, add: [a, b] });
    expect(planIncludeKept([...manyIncluded(50), a, b])).toEqual({ kept: 2, add: [] });
    const withQuote = planIncludeKept([a, open("quote", { origin: QUOTE_ORIGIN }), b]);
    expect(withQuote.kept).toBe(2);
    expect(withQuote.add.map((each) => each.id)).toEqual(["a", "b"]);
    expect(
      planIncludeKept([
        a,
        open("finding", { createdBy: "session:s-9" }),
        comment("sent", { state: "sent" }),
        b,
      ]),
    ).toEqual({ kept: 2, add: [a, b] });
  });

  it("includeKeptComments includes them in one call and says which were refused and why", async () => {
    const include = vi.fn(() =>
      Promise.resolve({
        results: [
          { _tag: "included", comment: { id: "a", state: "included" } },
          { _tag: "refused", commentId: "b", message: "It was sent." },
          { _tag: "refused", commentId: "c", message: "It was sent." },
          { _tag: "included", comment: { id: "d", state: "included" } },
        ],
      }),
    );
    const update = vi.fn();
    const client = { reviewComment: { include, update } } as unknown as HerculeClient;
    const result = await includeKeptComments(client, "s", [
      comment("a"),
      comment("b"),
      comment("c"),
      comment("d"),
    ]);
    expect(include).toHaveBeenCalledWith({
      params: { id: "s" },
      payload: { commentIds: ["a", "b", "c", "d"] },
    });
    expect(update).not.toHaveBeenCalled();
    expect(result.included.map((each) => each.id)).toEqual(["a", "d"]);
    expect(result.failure).toBe("2 of 4 comments could not be added: It was sent.");
  });

  it("includeKeptComments writes one comment after another on a controller without include", async () => {
    const include = vi.fn(() => Promise.reject(new ApiError("not_found", "no such route")));
    const update = vi.fn(({ params }: { params: { id: string } }) =>
      params.id === "b"
        ? Promise.reject(new Error("down"))
        : Promise.resolve({ id: params.id, state: "included" } as ReviewComment),
    );
    const client = { reviewComment: { include, update } } as unknown as HerculeClient;
    const result = await includeKeptComments(client, "s", [
      comment("a"),
      comment("b"),
      comment("c"),
    ]);
    expect(result.included.map((each) => each.id)).toEqual(["a", "c"]);
    expect(result.failure).toBe("1 of 3 comments could not be added: down");
    expect(update).toHaveBeenCalledTimes(3);
  });

  it("includeKeptComments rejects with any other failure of the call, and sends nothing for no comments", async () => {
    const down = new ApiError("internal", "The disk is full.");
    const include = vi.fn(() => Promise.reject(down));
    const update = vi.fn();
    const client = { reviewComment: { include, update } } as unknown as HerculeClient;
    await expect(includeKeptComments(client, "s", [comment("a"), comment("b")])).rejects.toBe(down);
    expect(update).not.toHaveBeenCalled();
    expect(await includeKeptComments(client, "s", [])).toEqual({
      included: [],
      failure: undefined,
    });
    expect(include).toHaveBeenCalledTimes(1);
  });
});
