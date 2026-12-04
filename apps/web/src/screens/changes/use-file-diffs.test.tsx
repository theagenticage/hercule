/**
 * Tests `useNearViewport`: a file's diff is read once the file comes near
 * the screen under the read shown, and under another read, such as another
 * Diff Scope, only once it comes near again. jsdom has no
 * IntersectionObserver, so a stand-in records what is watched and lets the
 * test say what came near.
 */
import { useRef, type JSX } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { CHANGES_SCROLLER_ATTRIBUTE, useNearViewport } from "./use-file-diffs";

/** The elements the stand-in observer watches now, and the callback that reports on them. */
const watched = new Set<Element>();
let report: IntersectionObserverCallback = () => undefined;

beforeEach(() => {
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: IntersectionObserverCallback) {
        report = callback;
      }
      observe(element: Element): void {
        watched.add(element);
      }
      unobserve(element: Element): void {
        watched.delete(element);
      }
    },
  );
});

afterEach(() => {
  cleanup();
  watched.clear();
  vi.unstubAllGlobals();
});

/** Reports `element` as come near the screen, as the browser would. */
const bringNear = (element: Element): void => {
  act(() => {
    report(
      [{ target: element, isIntersecting: true } as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
  });
};

function File({ readKey }: { readonly readKey: string }): JSX.Element {
  const ref = useRef<HTMLElement>(null);
  const near = useNearViewport(ref, readKey);
  return <section ref={ref}>{near ? "near" : "far"}</section>;
}

/** Renders one file in a Changes list under the read `readKey`. */
const renderFile = (readKey: string) => {
  const list = (key: string): JSX.Element => (
    <div {...{ [CHANGES_SCROLLER_ATTRIBUTE]: "" }}>
      <File readKey={key} />
    </div>
  );
  const rendered = render(list(readKey));
  return { rerender: (key: string) => rendered.rerender(list(key)) };
};

describe("useNearViewport", () => {
  it("is far until the file comes near, then stays near and stops watching it", () => {
    renderFile("branch");
    const file = screen.getByText("far");
    expect(watched.has(file)).toBe(true);

    bringNear(file);
    expect(file.textContent).toBe("near");
    expect(watched.has(file)).toBe(false);
  });

  it("is far again under another read, until the file comes near there too", () => {
    const { rerender } = renderFile("branch");
    const file = screen.getByText("far");
    bringNear(file);

    rerender("uncommitted");
    expect(file.textContent).toBe("far");
    expect(watched.has(file)).toBe(true);
    bringNear(file);
    expect(file.textContent).toBe("near");

    // Back under the first read, a file scrolled past under the second is not near there.
    rerender("branch");
    expect(file.textContent).toBe("far");
  });

  it("starts over on a return to a read it was near under, until the file comes near again", () => {
    const { rerender } = renderFile("branch");
    const file = screen.getByText("far");
    bringNear(file);

    // Never near under the second read, then back to the first while still far.
    rerender("uncommitted");
    rerender("branch");
    expect(file.textContent).toBe("far");
    expect(watched.has(file)).toBe(true);
    bringNear(file);
    expect(file.textContent).toBe("near");
  });
});
