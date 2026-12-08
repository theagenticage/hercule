import { useRef, type JSX } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { useResizablePane } from "./use-resizable-pane";

const MIN = 300;
const MAX = 600;
const DEFAULT = 420;

function Harness({
  paneSide,
  width,
  stored,
  onOuterKey,
}: {
  readonly paneSide: "left" | "right";
  readonly width: number;
  readonly stored: number[];
  readonly onOuterKey?: (() => void) | undefined;
}): JSX.Element {
  const paneRef = useRef<HTMLDivElement>(null);
  const separator = useResizablePane({
    paneRef,
    paneSide,
    width,
    defaultWidth: DEFAULT,
    min: MIN,
    max: MAX,
    step: 40,
    draw: (next) => {
      paneRef.current!.textContent = String(next);
    },
    onCommit: (next) => stored.push(next),
  });
  return (
    <div onKeyDown={onOuterKey}>
      <div ref={paneRef} data-testid="pane" />
      <div {...separator} aria-label="Resize" />
    </div>
  );
}

const renderPane = (
  paneSide: "left" | "right",
  width = DEFAULT,
  onOuterKey?: () => void,
): { stored: number[]; unmount: () => void } => {
  const stored: number[] = [];
  const { unmount } = render(
    <Harness paneSide={paneSide} width={width} stored={stored} onOuterKey={onOuterKey} />,
  );
  const right = paneSide === "right";
  vi.spyOn(screen.getByTestId("pane"), "getBoundingClientRect").mockReturnValue({
    left: right ? 1000 - width : 0,
    right: right ? 1000 : width,
    width,
  } as DOMRect);
  return { stored, unmount };
};

describe("useResizablePane", () => {
  beforeEach(() => {
    Element.prototype.setPointerCapture = () => undefined;
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("exposes separator ARIA values, tracks pointer drags on right and left with clamping, and ignores motionless clicks", () => {
    const right = renderPane("right", 450);
    const sepRight = screen.getByRole("separator", { name: "Resize" });
    expect(sepRight.getAttribute("aria-valuenow")).toBe("450");
    expect(sepRight.getAttribute("aria-valuemin")).toBe(String(MIN));
    expect(sepRight.getAttribute("aria-valuemax")).toBe(String(MAX));
    expect(sepRight.getAttribute("aria-orientation")).toBe("vertical");

    // Motionless click commits nothing.
    fireEvent.pointerDown(sepRight, { pointerId: 1, clientX: 550 });
    fireEvent.pointerUp(sepRight, { pointerId: 1 });
    expect(right.stored).toEqual([]);

    // Dragging left widens a right pane and commits once on release.
    fireEvent.pointerDown(sepRight, { pointerId: 1, clientX: 550 });
    fireEvent.pointerMove(sepRight, { pointerId: 1, clientX: 500 });
    expect(screen.getByTestId("pane").textContent).toBe("500");
    expect(sepRight.getAttribute("aria-valuenow")).toBe("500");
    expect(right.stored).toEqual([]);
    fireEvent.pointerUp(sepRight, { pointerId: 1 });
    expect(right.stored).toEqual([500]);
    right.unmount();

    // Left pane drags right and clamps to [MIN, MAX].
    const left = renderPane("left");
    const sepLeft = screen.getByRole("separator");
    fireEvent.pointerDown(sepLeft, { pointerId: 1, clientX: 420 });
    fireEvent.pointerMove(sepLeft, { pointerId: 1, clientX: 900 });
    expect(screen.getByTestId("pane").textContent).toBe(String(MAX));
    fireEvent.pointerMove(sepLeft, { pointerId: 1, clientX: 10 });
    fireEvent.pointerUp(sepLeft, { pointerId: 1 });
    expect(left.stored).toEqual([MIN]);
  });

  it("handles Arrow, Home, End, double-click reset, and stops propagation only for handled keys", () => {
    const onOuterKey = vi.fn();
    const right = renderPane("right", DEFAULT, onOuterKey);
    const sepRight = screen.getByRole("separator");
    fireEvent.keyDown(sepRight, { key: "ArrowLeft" });
    fireEvent.keyDown(sepRight, { key: "ArrowRight" });
    fireEvent.keyDown(sepRight, { key: "Home" });
    fireEvent.keyDown(sepRight, { key: "End" });
    expect(onOuterKey).not.toHaveBeenCalled();
    fireEvent.keyDown(sepRight, { key: "a" });
    expect(onOuterKey).toHaveBeenCalledOnce();
    fireEvent.doubleClick(sepRight);
    expect(right.stored).toEqual([460, 380, MAX, MIN, DEFAULT]);
    right.unmount();

    const left = renderPane("left");
    fireEvent.keyDown(screen.getByRole("separator"), { key: "ArrowRight" });
    expect(left.stored).toEqual([460]);
  });
});
