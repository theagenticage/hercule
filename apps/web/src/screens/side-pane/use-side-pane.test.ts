import { afterEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { createMemoryStorage } from "@hercule/ui/testing";
import {
  CLOSED_SIDE_PANE,
  SUBAGENTS_TAB,
  closeSidePaneTab,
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

  it("keeps no layout for a work whose pane is back to the start", () => {
    changeSidePaneLayout("task_1", (layout) => openSidePaneTab(layout, SUBAGENTS_TAB));
    changeSidePaneLayout("task_1", (layout) => closeSidePaneTab(layout, SUBAGENTS_TAB));

    expect(readStoredKeys()).toEqual([]);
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

  it("reads a stored value that is not a list of layouts as no layout, and drops bad entries", () => {
    sessionStorage.setItem(
      STORAGE_KEY,
      JSON.stringify([["task_1", OPEN_ON_SUBAGENTS], ["task_2", { open: "yes" }], 7]),
    );
    expect(renderHook(() => useSidePaneLayout("task_1")).result.current.layout).toEqual(
      OPEN_ON_SUBAGENTS,
    );
    expect(renderHook(() => useSidePaneLayout("task_2")).result.current.layout).toBe(
      CLOSED_SIDE_PANE,
    );

    sessionStorage.setItem(STORAGE_KEY, "not json");
    expect(renderHook(() => useSidePaneLayout("task_1")).result.current.layout).toBe(
      CLOSED_SIDE_PANE,
    );
  });

  it("reads from storage again once a write succeeds after one the storage refused", () => {
    const storage = createMemoryStorage({});
    const setItem = storage.setItem.bind(storage);
    let full = true;
    storage.setItem = (key, value) => {
      if (full) throw new Error("The quota has been exceeded.");
      setItem(key, value);
    };
    vi.stubGlobal("sessionStorage", storage);
    const { result } = renderHook(() => useSidePaneLayout("task_1"));

    act(() => {
      result.current.changeLayout(toggleSidePane);
    });
    expect(result.current.layout).toEqual({ ...CLOSED_SIDE_PANE, open: true });

    full = false;
    act(() => {
      result.current.changeLayout((layout) => openSidePaneTab(layout, SUBAGENTS_TAB));
    });

    expect(result.current.layout).toEqual(OPEN_ON_SUBAGENTS);
    expect(readStoredKeys()).toEqual(["task_1"]);
    // A change made elsewhere in the tab's storage is read, so the value no longer lives in memory.
    storage.setItem(STORAGE_KEY, "[]");
    act(() => {
      changeSidePaneLayout("task_2", toggleSidePane);
    });
    expect(result.current.layout).toBe(CLOSED_SIDE_PANE);
  });

  // Runs last of the layout tests: once a write is refused, the layouts stay
  // in memory for the rest of the file.
  it("keeps the layout in memory when the browser denies storage", () => {
    const denied = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
    };
    vi.stubGlobal("sessionStorage", denied);
    const { result } = renderHook(() => useSidePaneLayout("task_1"));

    act(() => {
      result.current.changeLayout((layout) => openSidePaneTab(layout, SUBAGENTS_TAB));
    });

    expect(result.current.layout).toEqual(OPEN_ON_SUBAGENTS);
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

  // Runs last of the width tests: once a write is refused, the stored width
  // stays in memory for the rest of the file.
  it("keeps a refused width in memory, over the older width storage still holds", () => {
    const full = createMemoryStorage({ "hercule.side-pane.width": "480" });
    full.setItem = () => {
      throw new Error("The quota has been exceeded.");
    };
    vi.stubGlobal("localStorage", full);
    const { result } = renderHook(() => useSidePaneWidth());
    expect(result.current[0]).toBe(480);

    act(() => {
      result.current[1](520);
    });

    expect(result.current[0]).toBe(520);
  });
});
