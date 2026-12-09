import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { stubCopyCommand } from "../../app/testing";
import { CodeBlock } from "./code-block";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("CodeBlock", () => {
  it("renders language and controls outside <pre>, and toggles wrapping per block", () => {
    const { container, unmount } = render(<CodeBlock text="const a = 1;" language="TypeScript" />);
    const pre = container.querySelector("pre")!;
    const language = screen.getByText("TypeScript");
    expect(pre.contains(language)).toBe(false);
    expect(pre.textContent).toBe("const a = 1;");
    for (const name of ["Wrap lines", "Copy code"]) {
      expect(pre.contains(screen.getByRole("button", { name }))).toBe(false);
    }

    const toggle = screen.getByRole("button", { name: "Wrap lines" });
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    unmount();

    // Without a language, only the code text is shown; wrapping is scoped per block.
    render(
      <>
        <CodeBlock text="first" language={undefined} />
        <CodeBlock text="second" language={undefined} />
      </>,
    );
    expect(document.body.textContent).toBe("firstsecond");
    const [first, second] = screen.getAllByRole("button", { name: "Wrap lines" });
    fireEvent.click(first!);
    expect(first!.getAttribute("aria-pressed")).toBe("false");
    expect(second!.getAttribute("aria-pressed")).toBe("true");
  });

  it("copies exact code, announces Copied temporarily, and reports failure", () => {
    vi.useFakeTimers();
    const clipboard = stubCopyCommand(true);
    const text = "  indented\n\n\ttabbed <b>&amp;</b>  \n";
    const { unmount } = render(<CodeBlock text={text} language="html" />);
    expect(screen.getByRole("status").textContent).toBe("");

    fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
    expect(clipboard.get("text/plain")).toBe(text);
    expect(screen.getByRole("button", { name: "Copied" })).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("Copied");

    act(() => {
      vi.advanceTimersByTime(1499);
    });
    expect(screen.getByRole("button", { name: "Copied" })).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.getByRole("button", { name: "Copy code" })).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("");
    unmount();

    stubCopyCommand(false);
    render(<CodeBlock text="echo hi" language="sh" />);
    fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
    expect(screen.getByRole("button", { name: "Copy failed" })).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("Copy failed");
  });

  it("draws code plain until the highlighter loads, then colours spans without altering text or copy", async () => {
    vi.resetModules();
    const { CodeBlock: FreshCodeBlock } = await import("./code-block");
    const { preloadHighlighter } = await import("@hercule/client-core/syntax");
    const clipboard = stubCopyCommand(true);
    const text = 'const greeting = "hi";\n// Says hello.\nconsole.log(greeting);\n';
    const { container } = render(<FreshCodeBlock text={text} language="ts" />);
    const code = container.querySelector("code")!;

    expect(code.querySelector("span")).toBeNull();
    expect(code.textContent).toBe(text);

    await act(() => preloadHighlighter());

    const spans = [...code.querySelectorAll("span")];
    expect(spans.length).toBeGreaterThan(0);
    expect(code.textContent).toBe(text);
    for (const span of spans) {
      expect(span.getAttribute("style")).toMatch(/^color: var\(--syn-[a-z]+\);$/);
      expect(span.attributes).toHaveLength(1);
    }
    fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
    expect(clipboard.get("text/plain")).toBe(text);
  });
});
