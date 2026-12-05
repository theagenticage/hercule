/**
 * Tests `useSidePaneLayout` and `useSidePaneWidth`: the layout is kept per
 * work key and shared by every reader, and the width is kept in
 * `localStorage`.
 */
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CLOSED_SIDE_PANE, toggleSidePane } from "@hercule/client-core";
import { forgetSidePaneLayouts, useSidePaneLayout, useSidePaneWidth } from "./use-side-pane";

afterEach(() => {
  forgetSidePaneLayouts();
  localStorage.clear();
});

describe("useSidePaneLayout", () => {
  it("starts closed", () => {
    expect(renderHook(() => useSidePaneLayout("task_1")).result.current.layout).toBe(
      CLOSED_SIDE_PANE,
    );
  });

  it("shows a change to every reader of the same work, and to no other work", () => {
    const first = renderHook(() => useSidePaneLayout("task_1"));
    const second = renderHook(() => useSidePaneLayout("task_1"));
    const other = renderHook(() => useSidePaneLayout("task_2"));
    act(() => {
      first.result.current.changeLayout(toggleSidePane);
    });
    expect(second.result.current.layout.open).toBe(true);
    expect(other.result.current.layout.open).toBe(false);
  });
});

describe("useSidePaneWidth", () => {
  it("reads no width until one is stored, then the stored one", () => {
    const { result } = renderHook(() => useSidePaneWidth());
    expect(result.current[0]).toBeUndefined();
    act(() => {
      result.current[1](480);
    });
    expect(result.current[0]).toBe(480);
    expect(localStorage.getItem("hercule.side-pane.width")).toBe("480");
  });

  it("does not read the storage again when only the layout changes", () => {
    renderHook(() => useSidePaneWidth());
    const layout = renderHook(() => useSidePaneLayout("task_1"));
    const getItem = vi.spyOn(Storage.prototype, "getItem");
    act(() => {
      layout.result.current.changeLayout(toggleSidePane);
    });
    expect(getItem).not.toHaveBeenCalled();
    getItem.mockRestore();
  });
});
