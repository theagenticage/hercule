import { describe, expect, it } from "vitest";
import { countJsonBytes } from "@hercule/contract";
import {
  boundEntityChanges,
  boundReviewThreads,
  cutToUtf8Bytes,
  MAX_CHANGE_REVIEW_REPLY_BYTES,
  type ReviewThreadsDraft,
} from "./change-review";

const bytesOf = (text: string): number => new TextEncoder().encode(text).byteLength;

describe("cutToUtf8Bytes", () => {
  it("returns a text that fits unchanged", () => {
    expect(cutToUtf8Bytes("héllo", 6, "start")).toBe("héllo");
  });

  it("keeps the start, or the end, with a mark where it cut", () => {
    expect(cutToUtf8Bytes("abcdefghij", 8, "start")).toBe("abcde…");
    expect(cutToUtf8Bytes("abcdefghij", 8, "end")).toBe("…fghij");
  });

  it("never splits a character, and counts bytes of UTF-8", () => {
    // Each emoji takes 4 bytes and two UTF-16 units.
    const cut = cutToUtf8Bytes("😀😀😀😀", 12, "end");
    expect(cut).toBe("…😀😀");
    expect(bytesOf(cut)).toBe(11);
    expect(cutToUtf8Bytes("ééééé", 8, "start")).toBe("éé…");
  });
});

describe("boundReviewThreads", () => {
  const buildDraft = (count: number, bodyBytes: number): typeof ReviewThreadsDraft.Type => ({
    threads: Array.from({ length: count }, (_, index) => ({
      id: `t${String(index)}`,
      path: "a.ts",
      side: "new",
      startLine: null,
      line: 1,
      originalLine: 1,
      resolved: index >= count / 2,
      outdated: false,
      diffHunk: `@@ -1 +1 @@\n${"-".repeat(70 * 1024)}\n+the commented line`,
      comments: Array.from({ length: 20 }, () => ({
        author: { name: "octocat" },
        body: "x".repeat(bodyBytes),
        createdAt: "2026-03-01T00:00:00.000Z",
        url: "https://github.com/acme/shop/pull/1",
      })),
    })),
    truncated: false,
  });

  it("keeps the end of a long hunk, which holds the commented line", () => {
    const reply = boundReviewThreads(buildDraft(1, 10));
    const hunk = reply.threads[0]!.diffHunk;
    expect(hunk.startsWith("…")).toBe(true);
    expect(hunk.endsWith("+the commented line")).toBe(true);
    expect(bytesOf(hunk)).toBeLessThanOrEqual(64 * 1024);
  });

  it("drops threads from the end, resolved ones first, until the reply fits 4 MiB", () => {
    // 100 threads of 20 comments of 64 KiB each pass 4 MiB many times over.
    const reply = boundReviewThreads(buildDraft(100, 64 * 1024));
    expect(reply.truncated).toBe(true);
    expect(reply.threads.length).toBeGreaterThan(0);
    expect(reply.threads.length).toBeLessThan(100);
    expect(reply.threads.every((thread) => !thread.resolved)).toBe(true);
    const bytes = countJsonBytes(reply);
    expect(bytes).toBeLessThanOrEqual(MAX_CHANGE_REVIEW_REPLY_BYTES);
    // The next thread, about 1.3 MiB, would not have fitted.
    expect(bytes + 20 * 64 * 1024).toBeGreaterThan(MAX_CHANGE_REVIEW_REPLY_BYTES);
  });
});

describe("boundEntityChanges", () => {
  const buildFile = (path: string, patchBytes: number) => ({
    path,
    previousPath: null,
    change: "modified" as const,
    additions: 1,
    deletions: 0,
    binary: false,
    patch: "+".repeat(patchBytes),
  });
  const page = (files: ReadonlyArray<ReturnType<typeof buildFile>>) => ({
    base: "a".repeat(40),
    head: "b".repeat(40),
    additions: 0,
    deletions: 0,
    files,
    truncated: false,
  });

  it("leaves out the patches of the last files only, as many as the reply needs to fit 4 MiB", () => {
    // 100 patches of just under 1 MiB: about 100 MiB before the cap.
    const files = Array.from({ length: 100 }, (_, index) =>
      buildFile(`f${String(index)}.ts`, 1024 * 1024 - 64),
    );
    const reply = boundEntityChanges(page(files))!;

    const kept = reply.files.filter((file) => file.patch !== null).length;
    expect(kept).toBe(3);
    expect(reply.files.slice(kept).every((file) => file.patchOmitted === "tooLarge")).toBe(true);
    const bytes = countJsonBytes(reply);
    expect(bytes).toBeLessThanOrEqual(MAX_CHANGE_REVIEW_REPLY_BYTES);
    // One more patch would not have fitted, so no patch was left out that could stay.
    expect(bytes + 1024 * 1024 - 64).toBeGreaterThan(MAX_CHANGE_REVIEW_REPLY_BYTES);
  });

  it("returns a page that fits unchanged, its texts counted as UTF-8", () => {
    const files = [buildFile("é.ts", 10), buildFile("\u0001.ts", 20)];
    const reply = boundEntityChanges(page(files))!;
    expect(reply.files).toEqual(files);
  });

  it("fails when the reply passes 4 MiB with every patch left out", () => {
    // A control character takes one byte of UTF-8 but six in JSON (`\u0001`), so
    // 100 renames whose two paths are 4,096 of them pass 4 MiB with no patch.
    const longPath = "\u0001".repeat(4096);
    const reply = boundEntityChanges({
      base: "a".repeat(40),
      head: "b".repeat(40),
      additions: 0,
      deletions: 0,
      files: Array.from({ length: 100 }, () => ({
        path: longPath,
        previousPath: longPath,
        change: "renamed" as const,
        additions: 0,
        deletions: 0,
        binary: true,
        patch: null,
        patchOmitted: "binary" as const,
      })),
      truncated: false,
    });
    expect(reply).toBeUndefined();
  });
});
