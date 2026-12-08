/** Tests how the view of the Work board keeps its folds: the block of rows On top, the opened rows, and Fold everything. */
import { afterEach, describe, expect, it } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import { buildLane, isBlockFolded, isFolded } from "@hercule/client-core/work";
import { useWorkView } from "./use-work-view";
import { readSavedWorkView, writeSavedWorkView, EMPTY_WORK_VIEW } from "./work-view-storage";

const KEY = "work-view:test";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const STOREFRONT = buildLane("storefront", "Storefront", "storefront", []);
const rowOf = (initiativeId: string) =>
  buildLane(`initiative-row:${initiativeId}`, initiativeId, null, [], {
    initiative: { initiativeId, hue: 245, isRow: true, doneRingCount: 0 },
  });

const renderView = (listed: readonly string[] | undefined) =>
  renderHook(({ ids }) => useWorkView(KEY, ids), { initialProps: { ids: listed } });

describe("useWorkView", () => {
  it("opens the Initiative block during Find and keeps filter-time block folds temporary without saving", () => {
    writeSavedWorkView(KEY, { ...EMPTY_WORK_VIEW, isInitiativeBlockFolded: true });
    const { result, unmount } = renderView(["a", "b"]);
    expect(isBlockFolded(result.current.folds)).toBe(true);

    act(() => {
      result.current.setFindText("refund");
    });
    expect(isBlockFolded(result.current.folds)).toBe(false);
    act(() => {
      result.current.setFindText("");
    });
    expect(isBlockFolded(result.current.folds)).toBe(true);
    expect(readSavedWorkView(KEY).isInitiativeBlockFolded).toBe(true);
    unmount();

    localStorage.clear();
    const filtered = renderView(["a", "b"]);
    act(() => {
      filtered.result.current.setFilter({ state: ["failed"] });
    });
    act(() => {
      filtered.result.current.toggleInitiativeBlock();
    });
    expect(isBlockFolded(filtered.result.current.folds)).toBe(true);
    expect(readSavedWorkView(KEY).isInitiativeBlockFolded).toBe(false);
    act(() => {
      filtered.result.current.setFilter({});
    });
    expect(isBlockFolded(filtered.result.current.folds)).toBe(false);
  });

  it("prunes unlisted opened Initiative rows once listed, preserves before load, drops stale ids on save, and ignores stale rows in foldEverything", () => {
    writeSavedWorkView(KEY, { ...EMPTY_WORK_VIEW, openedInitiativeIds: ["a", "gone"] });
    const loading = renderView(undefined);
    expect([...loading.result.current.folds.saved.openedInitiativeIds]).toEqual(["a", "gone"]);
    loading.unmount();

    const listed = renderView(["a", "b"]);
    expect([...listed.result.current.folds.saved.openedInitiativeIds]).toEqual(["a"]);
    act(() => {
      listed.result.current.toggleFold(rowOf("b"));
    });
    expect(readSavedWorkView(KEY).openedInitiativeIds).toEqual(["a", "b"]);
    listed.unmount();

    writeSavedWorkView(KEY, {
      ...EMPTY_WORK_VIEW,
      foldedLaneIds: ["storefront"],
      openedInitiativeIds: ["gone"],
    });
    const stale = renderView(["a"]);
    act(() => {
      stale.result.current.foldEverything([STOREFRONT, rowOf("a")]);
    });
    expect(readSavedWorkView(KEY).foldedLaneIds).toEqual([]);
  });

  it("toggleFold persists lane folds and row opens normally, but keeps folds temporary while filtering", () => {
    const { result, unmount } = renderView(["a"]);
    act(() => {
      result.current.toggleFold(STOREFRONT);
    });
    act(() => {
      result.current.toggleFold(rowOf("a"));
    });
    expect(isFolded(result.current.folds, STOREFRONT)).toBe(true);
    expect(isFolded(result.current.folds, rowOf("a"))).toBe(false);
    expect(readSavedWorkView(KEY)).toMatchObject({
      foldedLaneIds: ["storefront"],
      openedInitiativeIds: ["a"],
    });
    unmount();

    localStorage.clear();
    const filtered = renderView(["a"]);
    act(() => {
      filtered.result.current.setFilter({ state: ["failed"] });
    });
    act(() => {
      filtered.result.current.toggleFold(STOREFRONT);
    });
    expect(isFolded(filtered.result.current.folds, STOREFRONT)).toBe(true);
    expect(readSavedWorkView(KEY).foldedLaneIds).toEqual([]);
    act(() => {
      filtered.result.current.setFilter({});
    });
    expect(isFolded(filtered.result.current.folds, STOREFRONT)).toBe(false);
  });
});
