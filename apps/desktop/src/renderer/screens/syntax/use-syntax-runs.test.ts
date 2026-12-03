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
});
