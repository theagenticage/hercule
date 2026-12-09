import type { JSX } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useUndoLine } from "../../app/use-undo-line";
import { createUndoStack } from "../../app/undo-stack";
import { cutTitleAtWord, UndoLine } from "./undo-line";

function fitCharacters(width: number): void {
  const text = (element: HTMLElement): number => element.textContent.length;
  vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.classList.contains("undo-text") ? text(this) : 0;
  });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.classList.contains("undo-text") ? width : 0;
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("cutTitleAtWord", () => {
  it("cuts at word boundaries >= 8 chars, splits long first words, and strips trailing punctuation", () => {
    expect(cutTitleAtWord("Fix the delivery slot lookups", 20)).toBe("Fix the delivery");
    expect(cutTitleAtWord("Supercalifragilistic thing", 12)).toBe("Supercalifra");
    expect(cutTitleAtWord("Checkout revamp: phase two", 17)).toBe("Checkout revamp");
  });
});

describe("UndoLine", () => {
  const line = (title: string): JSX.Element => (
    <UndoLine
      text="Handed to Review PR"
      title={title}
      onUndo={() => undefined}
      action={null}
      undoKey="⌘Z"
      isShown
    />
  );

  it("fits full title, truncates at word boundary, drops title under 12 chars, then sets data-tight", () => {
    const full = render(line("Cache delivery slot lookups"));
    expect(screen.getByRole("status").textContent).toContain(
      "Handed to Review PR: “Cache delivery slot lookups”",
    );
    full.unmount();

    fitCharacters(44);
    const shortened = render(line("Cache delivery slot lookups for five minutes"));
    const words = screen.getByRole("status").querySelector(".undo-text")?.textContent ?? "";
    expect(words.startsWith("Handed to Review PR: “Cache delivery")).toBe(true);
    expect(words.endsWith("…”")).toBe(true);
    expect(words.length).toBeLessThanOrEqual(44);
    shortened.unmount();

    fitCharacters(25);
    const bare = render(line("Cache delivery slot lookups"));
    expect(screen.getByRole("status").querySelector(".undo-text")?.textContent).toBe(
      "Handed to Review PR",
    );
    expect(screen.getByRole("status").hasAttribute("data-tight")).toBe(false);
    bare.unmount();

    fitCharacters(10);
    render(line("Cache delivery slot lookups"));
    expect(screen.getByRole("status").hasAttribute("data-tight")).toBe(true);
  });
});

describe("UndoLine held by the pointer or the focus", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function Page({ stack }: { readonly stack: ReturnType<typeof createUndoStack<string>> }) {
    const { line, say, hold } = useUndoLine(stack, () => "page");
    return (
      <>
        <button type="button" onClick={() => say("Moved A")}>
          say
        </button>
        <UndoLine
          text={line.text}
          onUndo={null}
          action={null}
          undoKey="⌘Z"
          isShown={line.isShown}
          onHoldChange={hold}
        />
      </>
    );
  }
  const shownLine = (): Element => screen.getByRole("status", { hidden: true });

  it("holds open while pointer or focus is on it, and dismisses 3s after both leave", () => {
    render(<Page stack={createUndoStack<string>()} />);
    fireEvent.click(screen.getByText("say"));
    const line = shownLine();
    expect(line.className).toContain("is-on");

    // Held by pointer, then focus keeps it alive after pointer leaves.
    fireEvent.pointerEnter(line);
    fireEvent.focus(line);
    fireEvent.pointerLeave(line);
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(line.className).toContain("is-on");

    // Blur releases the hold: dismisses after 3s.
    fireEvent.blur(line);
    act(() => {
      vi.advanceTimersByTime(2_900);
    });
    expect(line.className).toContain("is-on");
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(line.className).not.toContain("is-on");
  });
});
