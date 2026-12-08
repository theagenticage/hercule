/**
 * Tests the code block card: the language in its header, the wrap toggle, and
 * the copy button with its result. The clipboard helper has its own tests, so
 * these stub `navigator.clipboard` and check only what the card does with the
 * result.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { CodeBlock } from "./code-block";

const stubClipboard = (writeText: (text: string) => Promise<void>) => {
  vi.stubGlobal("navigator", { clipboard: { writeText } });
};

/** Clicks the button and waits for the copy's promise to settle. */
const clickAndSettle = async (button: HTMLElement) => {
  await act(() => {
    fireEvent.click(button);
    return Promise.resolve();
  });
};

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the header", () => {
  it("shows the language as written", () => {
    render(<CodeBlock text="x" language="TypeScript" />);

    expect(screen.getByText("TypeScript")).toBeDefined();
  });
});

describe("wrap", () => {
  it("is on by default and turns off and on again for this block", () => {
    const { container } = render(<CodeBlock text={"x".repeat(400)} />);
    const toggle = screen.getByRole("button", { name: "Wrap lines" });
    const pre = container.querySelector("pre");

    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(pre?.className).toContain("whitespace-pre-wrap");
    // `wrap-anywhere` lets one huge token with no spaces break as well.
    expect(pre?.className).toContain("wrap-anywhere");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(pre?.className).toContain("overflow-x-auto");
    expect(pre?.className).not.toContain("whitespace-pre-wrap");
    expect(pre?.className).not.toContain("wrap-anywhere");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
  });
});

describe("copy", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it("copies the text exactly, with its spaces and newlines", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    stubClipboard(writeText);
    const text = "  indented\n\n\ttabbed  \n";
    render(<CodeBlock text={text} language="sh" />);

    await clickAndSettle(screen.getByRole("button", { name: "Copy code" }));

    expect(writeText).toHaveBeenCalledWith(text);
  });

  it("shows Copied, announces it, and returns to normal after 1500 ms", async () => {
    stubClipboard(() => Promise.resolve());
    render(<CodeBlock text="x" />);

    await clickAndSettle(screen.getByRole("button", { name: "Copy code" }));

    expect(screen.getByRole("button", { name: "Copied" })).toBeDefined();
    expect(screen.getByRole("status").textContent).toBe("Copied");

    await act(() => vi.advanceTimersByTimeAsync(1499));
    expect(screen.getByRole("button", { name: "Copied" })).toBeDefined();

    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(screen.getByRole("button", { name: "Copy code" })).toBeDefined();
    expect(screen.getByRole("status").textContent).toBe("");
  });

  it("shows Copy failed when the browser refuses", async () => {
    stubClipboard(() => Promise.reject(new Error("denied")));
    render(<CodeBlock text="x" />);

    await clickAndSettle(screen.getByRole("button", { name: "Copy code" }));

    expect(screen.getByRole("button", { name: "Copy failed" })).toBeDefined();
    expect(screen.getByRole("status").textContent).toBe("Copy failed");
  });
});

describe("syntax colours", () => {
  /**
   * Imports a fresh copy of the block and the highlighter's store, so the
   * highlighter has not loaded yet, and counts how often it loads.
   */
  const importFresh = async () => {
    vi.resetModules();
    const { CodeBlock: FreshCodeBlock } = await import("./code-block");
    const store = await import("@hercule/client-core/syntax");
    return { FreshCodeBlock, ...store };
  };

  /** The highlighter's module, which the store loads with `import()`. */
  const HIGHLIGHTER = "../../../../packages/client-core/src/syntax/highlighter";

  afterEach(() => {
    vi.doUnmock(HIGHLIGHTER);
    vi.restoreAllMocks();
  });

  it("draws the code plain until the highlighter loads, then the same text in spans that set only a --syn-* colour", async () => {
    const { FreshCodeBlock, preloadHighlighter } = await importFresh();
    const writeText = vi.fn(() => Promise.resolve());
    stubClipboard(writeText);
    const text = 'const greeting = "hi";\n// Says hello.\nconsole.log(greeting);\n';
    const { container } = render(<FreshCodeBlock text={text} language="ts" />);
    const code = container.querySelector("code")!;

    expect(code.querySelector("span")).toBeNull();
    expect(code.textContent).toBe(text);

    await act(() => preloadHighlighter());

    const spans = [...code.querySelectorAll("span")];
    expect(spans.length).toBeGreaterThan(0);
    expect(code.textContent).toBe(text);
    // Only the colour, so the glyphs, the line height and the wrapping stay as they were.
    for (const span of spans) {
      expect(span.getAttribute("style")).toMatch(/^color: var\(--syn-[a-z]+\);$/);
      expect(span.attributes).toHaveLength(1);
    }
    expect(spans.find((span) => span.textContent === "// Says hello.")?.style.color).toBe(
      "var(--syn-comment)",
    );
    await clickAndSettle(screen.getByRole("button", { name: "Copy code" }));
    expect(writeText).toHaveBeenCalledWith(text);
  });
});
