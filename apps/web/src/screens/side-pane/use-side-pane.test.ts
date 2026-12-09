import { afterEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { createMemoryStorage } from "@hercule/ui/testing";
import {
  CLOSED_SIDE_PANE,
  SUBAGENTS_TAB,
  openSidePaneTab,
  toggleSidePane,
  type SidePaneLayout,
} from "@hercule/client-core";
import {
  MAX_KEPT_LAYOUTS,
  changeSidePaneLayout,
  useSidePaneLayout,
  useSidePaneWidth,
} from "./use-side-pane";

const OPEN_ON_SUBAGENTS: SidePaneLayout = {
  open: true,
  tabs: [SUBAGENTS_TAB],
  shown: SUBAGENTS_TAB,
  maximized: false,
};

const STORAGE_KEY = "hercule.side-pane.works";

/** Returns the work keys `sessionStorage` holds a layout for, oldest first. */
const readStoredKeys = (): readonly string[] =>
  (JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? "[]") as [string, unknown][]).map(
    ([key]) => key,
  );

afterEach(() => {
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

describe("useSidePaneLayout", () => {
  it("shares one layout between every reader of a work, and keeps each work's apart", () => {
    const first = renderHook(() => useSidePaneLayout("task_1"));
    const sibling = renderHook(() => useSidePaneLayout("task_1"));
    const other = renderHook(() => useSidePaneLayout("task_2"));
    expect(first.result.current.layout).toEqual(CLOSED_SIDE_PANE);

    act(() => {
      first.result.current.changeLayout((layout) => openSidePaneTab(layout, SUBAGENTS_TAB));
    });

    expect(sibling.result.current.layout).toEqual(OPEN_ON_SUBAGENTS);
    expect(other.result.current.layout).toBe(CLOSED_SIDE_PANE);
    expect(readStoredKeys()).toEqual(["task_1"]);
  });

  it('keeps an open pane with no tab, which shows "Open a surface", across a reload', () => {
    const { result } = renderHook(() => useSidePaneLayout("task_1"));

    act(() => {
      result.current.changeLayout(toggleSidePane);
    });
    expect(result.current.layout).toEqual({ ...CLOSED_SIDE_PANE, open: true });

    // A reload: the stored text is all that is left, and it parses to the same layout.
    const stored = sessionStorage.getItem(STORAGE_KEY);
    sessionStorage.setItem(STORAGE_KEY, `${stored ?? ""} `);
    const reloaded = renderHook(() => useSidePaneLayout("task_1"));
    expect(reloaded.result.current.layout).toEqual({ ...CLOSED_SIDE_PANE, open: true });
  });

  it(`keeps at most ${String(MAX_KEPT_LAYOUTS)} works, dropping the one changed longest ago`, () => {
    for (let index = 0; index <= MAX_KEPT_LAYOUTS; index += 1) {
      changeSidePaneLayout(`task_${String(index)}`, toggleSidePane);
    }
    // Changing the oldest makes it the latest, so the second oldest goes next.
    changeSidePaneLayout("task_1", (layout) => openSidePaneTab(layout, SUBAGENTS_TAB));
    changeSidePaneLayout("task_new", toggleSidePane);

    const keys = readStoredKeys();
    expect(keys).toHaveLength(MAX_KEPT_LAYOUTS);
    expect(keys).not.toContain("task_0");
    expect(keys).not.toContain("task_2");
    expect(keys.slice(-2)).toEqual(["task_1", "task_new"]);
    const { result } = renderHook(() => useSidePaneLayout("task_0"));
    expect(result.current.layout).toBe(CLOSED_SIDE_PANE);
  });
});

describe("useSidePaneWidth", () => {
  it("keeps the width in localStorage, and has none until one is stored", () => {
    vi.stubGlobal("localStorage", createMemoryStorage({}));
    const { result } = renderHook(() => useSidePaneWidth());
    expect(result.current[0]).toBeUndefined();

    act(() => {
      result.current[1](480);
    });

    expect(result.current[0]).toBe(480);
    expect(localStorage.getItem("hercule.side-pane.width")).toBe("480");
  });
});
