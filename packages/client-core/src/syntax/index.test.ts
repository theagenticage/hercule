import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Each test imports the store again after `vi.resetModules`, so it starts
 * with the highlighter not loaded. The highlighter is the real one, wrapped
 * only to count how often it is loaded and how often it tokenizes.
 */
let loads = 0;
const tokenize = vi.fn<typeof import("./highlighter").tokenizeCode>();

beforeEach(() => {
  vi.resetModules();
  loads = 0;
  tokenize.mockReset();
  vi.doMock("./highlighter", async (importOriginal) => {
    loads += 1;
    const actual = await importOriginal<typeof import("./highlighter")>();
    tokenize.mockImplementation(actual.tokenizeCode);
    return { ...actual, tokenizeCode: tokenize };
  });
});

const importStore = async () => await import("./index");

/** Imports the store and waits for the highlighter to load. */
const importLoadedStore = async () => {
  const store = await importStore();
  await store.preloadHighlighter();
  return store;
};

describe("the syntax store", () => {
  it("reads every block plain, and loads nothing, until a block subscribes", async () => {
    const { readSyntaxRuns, isHighlighterLoaded } = await importStore();

    expect(readSyntaxRuns("const a = 1;", "ts")).toBeNull();
    await Promise.resolve();

    expect(isHighlighterLoaded()).toBe(false);
    expect(loads).toBe(0);
  });

  it("loads the highlighter once for many blocks, and tells each block once", async () => {
    const { subscribeToHighlighter, preloadHighlighter, readSyntaxRuns } = await importStore();
    const first = vi.fn();
    const second = vi.fn();

    subscribeToHighlighter(first);
    subscribeToHighlighter(second);
    await preloadHighlighter();

    expect(loads).toBe(1);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(readSyntaxRuns("const a = 1;", "ts")).not.toBeNull();
  });

  it("does not tell a block that unsubscribed before the highlighter loaded", async () => {
    const { subscribeToHighlighter, preloadHighlighter } = await importStore();
    const listener = vi.fn();

    subscribeToHighlighter(listener)();
    await preloadHighlighter();

    expect(listener).not.toHaveBeenCalled();
  });

  it("does not tokenize a block read again, and tokenizes the same text in another language", async () => {
    const { readSyntaxRuns } = await importLoadedStore();

    const runs = readSyntaxRuns("const a = 1;", "ts");
    expect(readSyntaxRuns("const a = 1;", "ts")).toBe(runs);
    expect(tokenize).toHaveBeenCalledTimes(1);

    readSyntaxRuns("const a = 1;", "js");
    expect(tokenize).toHaveBeenCalledTimes(2);
  });

  it("does not tokenize again a block the highlighter left plain", async () => {
    const { readSyntaxRuns } = await importLoadedStore();

    expect(readSyntaxRuns("just words", "text")).toBeNull();
    expect(readSyntaxRuns("just words", "text")).toBeNull();

    expect(tokenize).toHaveBeenCalledTimes(1);
  });

  it("never tokenizes a block too long to colour", async () => {
    const { readSyntaxRuns } = await importLoadedStore();

    expect(readSyntaxRuns("x".repeat(205_000), "ts")).toBeNull();

    expect(tokenize).not.toHaveBeenCalled();
  });

  it("never tokenizes a block of more than 200 KiB in UTF-8, though shorter in characters", async () => {
    const { readSyntaxRuns } = await importLoadedStore();

    // 150,000 characters of two bytes each.
    expect(readSyntaxRuns(`const a = "${"é".repeat(150_000)}";`, "ts")).toBeNull();

    expect(tokenize).not.toHaveBeenCalled();
  });

  it("keeps at most 100,000 runs over all cached blocks, dropping the least recently used first", async () => {
    const { readSyntaxRuns } = await importLoadedStore();
    // Each block is 600 lines of 30 runs, 18,000 runs, so the sixth pushes out the first.
    const blocks = Array.from(
      { length: 6 },
      (_, index) => `${index}${`${"1,".repeat(15)}\n`.repeat(600)}`,
    );
    for (const block of blocks) readSyntaxRuns(block, "json");
    expect(tokenize).toHaveBeenCalledTimes(6);

    readSyntaxRuns(blocks[5]!, "json");
    expect(tokenize).toHaveBeenCalledTimes(6);
    readSyntaxRuns(blocks[0]!, "json");
    expect(tokenize).toHaveBeenCalledTimes(7);
  });

  it("keeps every block plain when the highlighter fails to load, and does not load it again", async () => {
    vi.doMock("./highlighter", () => {
      loads += 1;
      throw new Error("The chunk could not be loaded.");
    });
    const { subscribeToHighlighter, preloadHighlighter, readSyntaxRuns, isHighlighterLoaded } =
      await importStore();
    const listener = vi.fn();

    subscribeToHighlighter(listener);
    // Resolves rather than rejects, so the failure is never an unhandled rejection.
    await preloadHighlighter();
    subscribeToHighlighter(listener);
    await preloadHighlighter();

    expect(isHighlighterLoaded()).toBe(false);
    expect(readSyntaxRuns("const a = 1;", "ts")).toBeNull();
    expect(listener).not.toHaveBeenCalled();
    expect(loads).toBe(1);
  });

  it("colours a file's code by the extension of its name", async () => {
    const { readFileLanguage, readSyntaxRuns } = await importLoadedStore();

    expect(readFileLanguage("src/Users/User.cs")).toBe("cs");
    expect(readFileLanguage("src/v1.2/Makefile")).toBeUndefined();
    expect(readFileLanguage(".gitignore")).toBeUndefined();
    expect(readSyntaxRuns("public bool IsDeleted;", readFileLanguage("User.cs")!)).not.toBeNull();
  });
});
