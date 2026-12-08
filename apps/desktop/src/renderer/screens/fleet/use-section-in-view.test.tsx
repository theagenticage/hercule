import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import { useRef, type JSX } from "react";
import { stubIntersectionObserver } from "../../app/testing";
import { useSectionInView } from "./use-section-in-view";

const SECTION_IDS = ["machines", "software"] as const;

function Page({ ids = SECTION_IDS }: { readonly ids?: ReadonlyArray<string> }): JSX.Element {
  const scrollRef = useRef<HTMLDivElement>(null);
  const { activeSectionId, scrollToSection } = useSectionInView(scrollRef, ids);
  return (
    <div>
      <p data-testid="active">{activeSectionId ?? "none"}</p>
      {ids.map((id) => (
        <button key={id} type="button" onClick={() => scrollToSection(id)}>
          Jump to {id}
        </button>
      ))}
      <div ref={scrollRef}>
        {ids.map((id) => (
          <section key={id} id={id} data-testid={id} />
        ))}
      </div>
    </div>
  );
}

const readActive = (): string => screen.getByTestId("active").textContent;

describe("useSectionInView", () => {
  let report: ReturnType<typeof stubIntersectionObserver>;
  beforeEach(() => {
    report = stubIntersectionObserver();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("tracks the topmost visible section, retains last when none visible, follows id changes, and disconnects on unmount", () => {
    const { rerender, unmount } = render(<Page />);
    expect(readActive()).toBe("machines");

    report(screen.getByTestId("machines"), false);
    expect(readActive()).toBe("software");

    report(screen.getByTestId("software"), false);
    expect(readActive()).toBe("software");

    report(screen.getByTestId("machines"), true);
    expect(readActive()).toBe("machines");

    rerender(<Page ids={["running"]} />);
    expect(readActive()).toBe("running");

    const section = screen.getByTestId("running");
    unmount();
    expect(() => report(section, false)).not.toThrow();
  });

  it("scrolls smoothly by default and jumps without animation under prefers-reduced-motion", () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;

    const first = render(<Page />);
    act(() => screen.getByRole("button", { name: "Jump to software" }).click());
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "start" });
    first.unmount();

    scrollIntoView.mockClear();
    vi.spyOn(window, "matchMedia").mockImplementation(
      (query) => ({ matches: true, media: query }) as MediaQueryList,
    );
    render(<Page />);
    act(() => screen.getByRole("button", { name: "Jump to software" }).click());
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "auto", block: "start" });
  });
});
