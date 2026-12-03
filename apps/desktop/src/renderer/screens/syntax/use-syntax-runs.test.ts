import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Each test imports the hook again after `vi.resetModules`, so it starts with
 * the highlighter not loaded. The highlighter is the real one, wrapped only to
 * count how often it is loaded and how often it tokenizes.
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

const importHook = async () => await import("./use-syntax-runs");

describe("useSyntaxRuns", () => {
  it("never loads the highlighter for a block without a language", async () => {
    const { useSyntaxRuns } = await importHook();

    const { result } = renderHook(() => useSyntaxRuns("plain words", undefined));
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));

    expect(result.current).toBeNull();
    expect(loads).toBe(0);
  });

  it("loads the highlighter once for many blocks, and redraws each coloured", async () => {
    const { useSyntaxRuns, preloadHighlighter } = await importHook();

    const first = renderHook(() => useSyntaxRuns("const a = 1;", "ts"));
    const second = renderHook(() => useSyntaxRuns("let b = 2;", "ts"));
    expect(first.result.current).toBeNull();
    await act(() => preloadHighlighter());

    expect(loads).toBe(1);
    expect(first.result.current).not.toBeNull();
    expect(second.result.current).not.toBeNull();
  });

  it("colours a block in its first render once loaded, and does not tokenize a block drawn again", async () => {
    const { useSyntaxRuns, preloadHighlighter } = await importHook();
    await preloadHighlighter();
    const firstRenders: unknown[] = [];

    for (let mount = 0; mount < 2; mount += 1) {
      const { unmount } = renderHook(() => {
        const runs = useSyntaxRuns("const a = 1;", "ts");
        firstRenders.push(runs);
        return runs;
      });
      unmount();
    }

    expect(firstRenders[0]).not.toBeNull();
    expect(tokenize).toHaveBeenCalledTimes(1);
    renderHook(() => useSyntaxRuns("const a = 1;", "js"));
    expect(tokenize).toHaveBeenCalledTimes(2);
  });

  it("does not tokenize again a block the highlighter left plain", async () => {
    const { useSyntaxRuns, preloadHighlighter } = await importHook();
    await preloadHighlighter();

    for (let mount = 0; mount < 2; mount += 1) {
      const { result, unmount } = renderHook(() => useSyntaxRuns("just words", "text"));
      expect(result.current).toBeNull();
      unmount();
    }

    expect(tokenize).toHaveBeenCalledTimes(1);
  });

  it("never tokenizes a block too long to colour", async () => {
    const { useSyntaxRuns, preloadHighlighter } = await importHook();
    await preloadHighlighter();

    const { result } = renderHook(() => useSyntaxRuns("x".repeat(205_000), "ts"));

    expect(result.current).toBeNull();
    expect(tokenize).not.toHaveBeenCalled();
  });

  it("never tokenizes a block of more than 200 KiB in UTF-8, though shorter in characters", async () => {
    const { useSyntaxRuns, preloadHighlighter } = await importHook();
    await preloadHighlighter();

    // 150,000 characters of two bytes each.
    const text = `const a = "${"é".repeat(150_000)}";`;
    const { result } = renderHook(() => useSyntaxRuns(text, "ts"));

    expect(result.current).toBeNull();
    expect(tokenize).not.toHaveBeenCalled();
  });

  it("keeps at most 100,000 runs over all cached blocks, dropping the least recently used first", async () => {
    const { useSyntaxRuns, preloadHighlighter } = await importHook();
    await preloadHighlighter();
    // Each block is 600 lines of 30 runs, 18,000 runs, so the sixth pushes out the first.
    const blocks = Array.from(
      { length: 6 },
      (_, index) => `${index}${`${"1,".repeat(15)}\n`.repeat(600)}`,
    );
    for (const block of blocks) renderHook(() => useSyntaxRuns(block, "json")).unmount();
    expect(tokenize).toHaveBeenCalledTimes(6);

    renderHook(() => useSyntaxRuns(blocks[5]!, "json")).unmount();
    expect(tokenize).toHaveBeenCalledTimes(6);
    renderHook(() => useSyntaxRuns(blocks[0]!, "json")).unmount();
    expect(tokenize).toHaveBeenCalledTimes(7);
  });

  it("keeps every block plain when the highlighter fails to load, and does not load it again", async () => {
    vi.doMock("./highlighter", () => {
      loads += 1;
      throw new Error("The chunk could not be loaded.");
    });
    const { useSyntaxRuns, preloadHighlighter } = await importHook();

    const first = renderHook(() => useSyntaxRuns("const a = 1;", "ts"));
    // Resolves rather than rejects, so the failure is never an unhandled rejection.
    await act(() => preloadHighlighter());
    const second = renderHook(() => useSyntaxRuns("let b = 2;", "ts"));
    await act(() => preloadHighlighter());

    expect(first.result.current).toBeNull();
    expect(second.result.current).toBeNull();
    expect(loads).toBe(1);
  });
});
