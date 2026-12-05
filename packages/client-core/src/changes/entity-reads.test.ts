/**
 * Tests what the Entity surface says when it cannot read a linked thing:
 * from its stored access, and from a failed read's error.
 */
import { describe, expect, it } from "vitest";
import { ApiError } from "../errors";
import {
  decideNextChangesCursor,
  explainEntityReadFailure,
  isSourceRateLimited,
  explainUnreadableEntity,
  isRepeatedCursor,
  mergeChangesPages,
  splitReviewBlocks,
  summarizeDetails,
} from "./entity-reads";

describe("explainUnreadableEntity", () => {
  it("reads nothing of a thing deleted at its source or that no Connection can read", () => {
    expect(explainUnreadableEntity({ access: "ok" })).toBeUndefined();
    expect(explainUnreadableEntity({ access: "deleted" })?.detail).toMatch(/deleted/);
    expect(explainUnreadableEntity({ access: "inaccessible" })?.detail).toMatch(/No Connection/);
  });
});

describe("explainEntityReadFailure", () => {
  it("says the source asked to wait, with the controller's words on how long", () => {
    const error = new ApiError(
      "invalid_state",
      "GitHub asked to wait 42 seconds before it is read again.",
      { reason: "rate-limited" },
    );
    expect(explainEntityReadFailure(error)).toEqual({
      title: "The source asked Hercule to wait",
      detail: "GitHub asked to wait 42 seconds before it is read again.",
    });
  });

  it("says a source that could not be read cannot be read now, and any other failure as it is", () => {
    const unreadable = new ApiError("invalid_state", "The source could not be read.", {
      reason: "source-unreadable",
    });
    expect(explainEntityReadFailure(unreadable).title).toBe("It cannot be read now");
    expect(explainEntityReadFailure(new ApiError("not_found", "No such thing."))).toEqual({
      title: "Could not read it",
      detail: "No such thing.",
    });
  });
});

describe("isSourceRateLimited", () => {
  it("is true for the source's rate limit only", () => {
    const limited = new ApiError("invalid_state", "Wait.", { reason: "rate-limited" });
    const unreadable = new ApiError("invalid_state", "No.", { reason: "source-unreadable" });
    expect(isSourceRateLimited(limited)).toBe(true);
    expect(isSourceRateLimited(unreadable)).toBe(false);
    expect(isSourceRateLimited(null)).toBe(false);
  });
});

describe("splitReviewBlocks", () => {
  it("takes the change and the checks out for the head, and keeps every other block in order", () => {
    const change = {
      type: "change",
      from: "fix-checkout",
      to: "main",
      files: 4,
      additions: 79,
      deletions: 5,
    } as const;
    const checks = { type: "checks", rows: [], passed: 3, omitted: 0 } as const;
    const description = { type: "text", title: "Description", markdown: "Fixes it." } as const;
    const unknown = { type: "poll" } as const;
    expect(splitReviewBlocks([change, description, checks, unknown])).toEqual({
      change,
      checks,
      rest: [description, unknown],
    });
    expect(splitReviewBlocks([])).toEqual({ change: undefined, checks: undefined, rest: [] });
  });
});

describe("summarizeDetails", () => {
  it("names the fold after the first text block's title and its first line that holds anything", () => {
    expect(
      summarizeDetails([
        { type: "text", title: "Description", markdown: "\n  Fixes the declined cards.\nMore." },
      ]),
    ).toEqual({ title: "Description", line: "Fixes the declined cards." });
    expect(summarizeDetails([{ type: "fields", rows: [] }])).toEqual({
      title: "Details",
      line: "",
    });
  });
});

describe("decideNextChangesCursor", () => {
  it("reads the page the source names next, and stops at one it already gave", () => {
    expect(decideNextChangesCursor("2", [undefined])).toBe("2");
    expect(decideNextChangesCursor(undefined, [undefined, "2"])).toBeUndefined();
    expect(decideNextChangesCursor("2", [undefined, "2", "3"])).toBeUndefined();
    expect(isRepeatedCursor("2", [undefined, "2", "3"])).toBe(true);
    expect(isRepeatedCursor(undefined, [undefined])).toBe(false);
  });
});

describe("mergeChangesPages", () => {
  it("lists each file once, where it was first listed, across pages, an empty one among them", () => {
    const a = { path: "a.ts", revision: 1 };
    const b = { path: "b.ts", revision: 1 };
    const pages = [
      { head: "1".repeat(40), files: [a] },
      { head: "2".repeat(40), files: [] },
      { head: "3".repeat(40), files: [{ ...a, revision: 2 }, b] },
    ];
    expect(mergeChangesPages(pages)).toEqual([
      { ...a, head: "1".repeat(40) },
      { ...b, head: "3".repeat(40) },
    ]);
  });
});
