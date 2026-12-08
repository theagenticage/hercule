import { describe, expect, it } from "vitest";
import { createEvent, fireEvent, render, screen } from "@testing-library/react";
import { useDragReorder } from "./use-drag-reorder";

function Item(): React.JSX.Element {
  const { getSourceProps } = useDragReorder(["a"], () => undefined);
  return (
    <div data-testid="source" {...getSourceProps("a")}>
      <span>name</span>
      <button type="button">pill</button>
      <div role="menu">
        <span>option</span>
      </div>
    </div>
  );
}

const startDrag = (source: HTMLElement): boolean => {
  const dataTransfer = { setData: () => undefined, effectAllowed: "" };
  const event = createEvent.dragStart(source, { dataTransfer });
  fireEvent(source, event);
  return event.defaultPrevented;
};

describe("useDragReorder's source props", () => {
  it("allows drag from the item or plain text, cancels after press on a button or menu, and re-allows on next item press", () => {
    render(<Item />);
    const source = screen.getByTestId("source");

    fireEvent.pointerDown(screen.getByText("name"));
    expect(startDrag(source)).toBe(false);

    fireEvent.pointerDown(screen.getByRole("button", { name: "pill" }));
    expect(startDrag(source)).toBe(true);

    fireEvent.pointerDown(screen.getByText("option"));
    expect(startDrag(source)).toBe(true);

    fireEvent.pointerDown(source);
    expect(startDrag(source)).toBe(false);
  });
});
