import { describe, expect, it } from "vitest";
import {
  CHOOSE_A_POSTING_ACCOUNT,
  DEFAULT_POSTING_ACCOUNT_UNUSABLE,
  checkPublishable,
  choosePostingConnection,
  type ReviewComment,
} from "./review-comment";

const lines = { path: "a.ts", side: "new", startLine: 1, endLine: 2, excerpt: "x" } as const;

const postable: ReviewComment = {
  id: "c1",
  sessionId: "s1",
  anchor: {
    kind: "entityDiff",
    entityId: "e1",
    commit: "0123456789abcdef0123456789abcdef01234567",
    ...lines,
  },
  body: "Why?",
  state: "open",
  createdAt: "2026-01-01T00:00:00.000Z",
  createdBy: "user",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

describe("checkPublishable", () => {
  it("returns the anchor of an own, open or included comment on an entity diff with a commit", () => {
    expect(checkPublishable(postable)).toEqual({ anchor: postable.anchor });
    expect(checkPublishable({ ...postable, state: "included" })).toEqual({
      anchor: postable.anchor,
    });
  });

  it.each<[string, ReviewComment, RegExp]>([
    ["a session's", { ...postable, createdBy: "session:s1" }, /you wrote yourself/],
    [
      "a quote",
      {
        ...postable,
        origin: {
          entityId: "e1",
          entityRef: "github:pr:o/r#1",
          externalThreadId: "t1",
          author: { name: "x" },
          url: "https://x/y",
        },
      },
      /quotes a thread/,
    ],
    [
      "a posted",
      { ...postable, publication: { url: "https://x/y", publishedAt: postable.createdAt } },
      /already on GitHub/,
    ],
    ["a dismissed", { ...postable, state: "dismissed" }, /is dismissed/],
    [
      "a checkout's",
      { ...postable, anchor: { kind: "workspaceDiff", checkoutId: "k1", ...lines } },
      /pull request's diff/,
    ],
    [
      "a commitless",
      { ...postable, anchor: { kind: "entityDiff", entityId: "e1", ...lines } },
      /without the commit/,
    ],
  ])("refuses %s comment, saying why", (_name, comment, message) => {
    const check = checkPublishable(comment);
    expect("refusal" in check ? check.refusal : "posted").toMatch(message);
  });
});

describe("choosePostingConnection", () => {
  const work = { id: "c-work" };
  const personal = { id: "c-personal" };

  it("chooses the default when it can post", () => {
    expect(choosePostingConnection([work, personal], "c-personal")).toEqual({
      connection: personal,
    });
  });

  it("refuses a default that cannot post, even when another account could", () => {
    expect(choosePostingConnection([work], "c-gone")).toEqual({
      refusal: DEFAULT_POSTING_ACCOUNT_UNUSABLE,
    });
  });

  it("chooses the only account when no default is set", () => {
    expect(choosePostingConnection([work], undefined)).toEqual({ connection: work });
  });

  it.each([
    ["no account", []],
    ["several accounts", [work, personal]],
  ])("refuses with %s and no default", (_name, eligible) => {
    expect(choosePostingConnection(eligible, undefined)).toEqual({
      refusal: CHOOSE_A_POSTING_ACCOUNT,
    });
  });
});
