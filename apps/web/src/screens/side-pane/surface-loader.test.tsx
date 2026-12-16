/**
 * Tests that a surface loaded through `createSurfaceLoader` never suspends:
 * React holds a suspended surface back for its fallback throttle (about
 * 300 ms) even when its code is already loaded, which is the wait the loader
 * exists to skip.
 */
import { Suspense } from "react";
import { act, render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { createSurfaceLoader } from "./surface-loader";

/** Renders the loaded surface's text, or "Loading" while it loads, and records what each render drew. */
function renderSurface(useSurface: () => string | undefined, drawn: string[]) {
  function Surface() {
    const text = useSurface() ?? "Loading";
    drawn.push(text);
    return <p>{text}</p>;
  }
  function Fallback() {
    drawn.push("Suspended");
    return null;
  }
  return render(
    <Suspense fallback={<Fallback />}>
      <Surface />
    </Suspense>,
  );
}

it("draws the surface once its code has loaded, without suspending", async () => {
  let finish!: (text: string) => void;
  const useSurface = createSurfaceLoader(
    () =>
      new Promise<string>((resolve) => {
        finish = resolve;
      }),
  );
  const drawn: string[] = [];
  renderSurface(useSurface, drawn);
  expect(screen.getByText("Loading")).toBeDefined();
  finish("Changes");
  await act(async () => {});
  expect(screen.getByText("Changes")).toBeDefined();
  expect(drawn).not.toContain("Suspended");
});

it("draws a surface already loaded in its first render", async () => {
  const useSurface = createSurfaceLoader(() => Promise.resolve("Changes"));
  const first = renderSurface(useSurface, []);
  await act(async () => {});
  first.unmount();
  const drawn: string[] = [];
  renderSurface(useSurface, drawn);
  expect(drawn[0]).toBe("Changes");
});
