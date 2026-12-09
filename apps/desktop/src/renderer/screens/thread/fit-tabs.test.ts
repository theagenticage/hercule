/**
 * Tests how the header's pill chooses the tabs it hides behind "+n", and the
 * widths it gives the open tab and the crumbs' names. These are pure
 * decisions over measured widths, because jsdom has no layout.
 */
import { describe, expect, it } from "vitest";
import { fitPill, pickHiddenTabs } from "./fit-tabs";

/**
 * Picks for a pill with 100 px of fixed content and a "+n" button of 40 px.
 * `waiting` lists the indexes of the waiting tabs.
 */
const pick = (layout: {
  tabs: number[];
  room: number;
  open?: number;
  waiting?: number[];
  name?: number;
  crumbs?: number;
}): number[] =>
  [
    ...pickHiddenTabs({
      tabWidths: layout.tabs,
      openIndex: layout.open ?? null,
      waiting: layout.tabs.map((_, index) => (layout.waiting ?? []).includes(index)),
      fixedWidth: 100,
      nameWidth: layout.name ?? 0,
      crumbTextWidth: layout.crumbs ?? 0,
      overflowWidth: 40,
      room: layout.room,
    }),
  ].sort();

/** Fits a pill with a 40 px button and a gap of 8 px in `room`; the fixed content is 100 px unless `fixed` says otherwise. */
const fit = (layout: {
  tabs: number[];
  room: number;
  open?: number;
  waiting?: number[];
  name?: number;
  crumbs?: number[];
  fixed?: number;
  openMin?: number;
}): ReturnType<typeof fitPill> =>
  fitPill({
    tabWidths: layout.tabs,
    openIndex: layout.open ?? null,
    waiting: layout.tabs.map((_, index) => (layout.waiting ?? []).includes(index)),
    fixedWidth: layout.fixed ?? 100,
    nameWidth: layout.name ?? 0,
    crumbTextWidths: layout.crumbs ?? [],
    overflowWidth: 40,
    room: layout.room,
    gap: 8,
    openTabMinWidth: layout.openMin ?? 0,
  });

describe("picking the tabs to hide", () => {
  it("hides nothing when everything fits or there are no tabs, and reserves the overflow button once anything hides", () => {
    // Exact fit (100 + 60 + 60 = 220) needs no overflow button; empty tabs hide nothing.
    expect(pick({ tabs: [60, 60], room: 220 })).toEqual([]);
    expect(pick({ tabs: [], room: 50 })).toEqual([]);
    // Overflows (100 + 140 > 230), so button reserves 40 px leaving budget 90: 50 + 40 fit, middle 50 hides.
    expect(pick({ tabs: [50, 50, 40], room: 230 })).toEqual([1]);
  });

  it("fills the room in start order and keeps a later, narrower tab that fits after a wider one did not", () => {
    // Budget 160 (300 - 100 - 40): two 60 px tabs fit.
    expect(pick({ tabs: [60, 60, 60, 60], room: 300 })).toEqual([2, 3]);
    // Budget 160: 100 fits, 80 does not, 50 fits (150), 20 does not.
    expect(pick({ tabs: [100, 80, 50, 20], room: 300 })).toEqual([1, 3]);
  });

  it("pins the open tab and waiting tabs ahead of unpinned tabs, and counts the work name while filling", () => {
    // Open tab (100) + first tab (60) fit in budget 160.
    expect(pick({ tabs: [60, 60, 100, 60], open: 2, room: 300 })).toEqual([1, 3]);
    // Waiting tab (index 2) stays ahead of earlier unpinned tabs.
    expect(pick({ tabs: [60, 60, 60], waiting: [2], room: 220 })).toEqual([0, 1]);
    // Work name (100) leaves budget 60, so only the open tab stays.
    expect(pick({ tabs: [60, 60, 60], open: 0, name: 100, room: 300 })).toEqual([1, 2]);
  });

  it("lets work and crumb names shrink to keep pinned tabs, hides waiting tabs only when even without names they overflow, and never hides the open tab", () => {
    // Unpinned tabs hide before crumb names shrink (340 - 100 - 80 - 40 = 120 -> 2 tabs).
    expect(pick({ tabs: [60, 60, 60], open: 0, crumbs: 80, room: 340 })).toEqual([2]);
    // Work name and crumb names shrink so open + waiting tabs stay.
    expect(pick({ tabs: [60, 60, 60], open: 0, waiting: [1], name: 100, room: 300 })).toEqual([2]);
    expect(
      pick({ tabs: [60, 60, 60], open: 0, waiting: [1], name: 100, crumbs: 150, room: 300 }),
    ).toEqual([2]);
    // Only pinned tabs remain and fit once the work name shrinks: no overflow button needed.
    expect(pick({ tabs: [60, 60], open: 0, waiting: [1], name: 100, room: 250 })).toEqual([]);
    // Even without names, waiting tabs overflow: keep in start order or later narrower waiting tab, hide unpinned too.
    expect(
      pick({ tabs: [60, 60, 60, 60], open: 0, waiting: [1, 2, 3], name: 100, room: 300 }),
    ).toEqual([2, 3]);
    expect(
      pick({
        tabs: [60, 60, 60, 60],
        open: 0,
        waiting: [1, 2, 3],
        name: 100,
        crumbs: 150,
        room: 280,
      }),
    ).toEqual([2, 3]);
    expect(pick({ tabs: [60, 120, 40], open: 0, waiting: [1, 2], name: 100, room: 300 })).toEqual([
      1,
    ]);
    expect(pick({ tabs: [60, 120, 40], open: 0, waiting: [1], name: 100, room: 300 })).toEqual([
      1, 2,
    ]);
    // Never hides the open tab even when wider than the room.
    expect(pick({ tabs: [400, 50], open: 0, waiting: [1], room: 300 })).toEqual([1]);
    expect(pick({ tabs: [50, 400], open: 1, waiting: [0], room: 300 })).toEqual([0]);
  });
});

describe("fitting the pill", () => {
  it("applies no limits when everything fits, when no tab is open, or after room grows back", () => {
    const whole = fit({ tabs: [60, 60], open: 0, name: 50, crumbs: [30, 40], room: 340 });
    expect(whole.hiddenIndexes.size).toBe(0);
    expect(whole.openTabMaxWidth).toBeNull();
    expect(whole.crumbTextMaxWidths).toEqual([null, null]);

    expect(fit({ tabs: [400], room: 300 }).openTabMaxWidth).toBeNull();
    expect(fit({ tabs: [106], open: 0, fixed: 74, room: 180 }).openTabMaxWidth).toBeNull();

    const narrow = fit({ tabs: [186], open: 0, fixed: 74, room: 180 });
    const wide = fit({ tabs: [186], open: 0, fixed: 74, room: 400 });
    expect(narrow.openTabMaxWidth).toBe(98);
    expect(wide.openTabMaxWidth).toBeNull();
  });

  it("limits the open tab idempotently once crumbs are zeroed, respecting its minimum width", () => {
    // 180 - 74 fixed = 106 left for tab + 8 px gap -> 98 px tab max.
    const withCrumb = fit({ tabs: [186], open: 0, fixed: 74, room: 180, crumbs: [40] });
    expect(withCrumb.openTabMaxWidth).toBe(98);
    expect(withCrumb.crumbTextMaxWidths).toEqual([0]);

    // Idempotent with no work name and no hidden tab (prevents endless resize).
    const input = { tabs: [186], open: 0, fixed: 74, room: 180 };
    expect(fit(input)).toEqual(fit(input));

    // Never limits below openTabMinWidth, and omits limit when min equals natural width.
    expect(fit({ tabs: [186], open: 0, fixed: 74, room: 180, openMin: 120 }).openTabMaxWidth).toBe(
      120,
    );
    expect(
      fit({ tabs: [186], open: 0, fixed: 74, room: 180, openMin: 178 }).openTabMaxWidth,
    ).toBeNull();
  });

  it("shortens crumbs widest-first before hiding waiting tabs, and shortens the open tab last", () => {
    // Work name alone gives way: crumb fits whole.
    expect(
      fit({ tabs: [60, 60, 60], open: 0, waiting: [1], name: 100, crumbs: [40], room: 300 })
        .crumbTextMaxWidths,
    ).toEqual([null]);

    // Widest crumbs share remaining budget evenly; short crumb stays whole.
    const shared = fit({
      tabs: [60, 60, 60],
      open: 0,
      waiting: [1],
      name: 100,
      crumbs: [70, 90],
      room: 300,
    });
    expect([...shared.hiddenIndexes]).toEqual([2]);
    expect(shared.crumbTextMaxWidths).toEqual([20, 20]);
    expect(shared.openTabMaxWidth).toBeNull();

    expect(fit({ tabs: [], crumbs: [200, 20, 120], room: 200 }).crumbTextMaxWidths).toEqual([
      40,
      null,
      40,
    ]);

    // Waiting tabs hide only after crumbs reach zero.
    const hideWaiting = fit({
      tabs: [60, 60, 60, 60],
      open: 0,
      waiting: [1, 2, 3],
      name: 100,
      crumbs: [70],
      room: 260,
    });
    expect([...hideWaiting.hiddenIndexes]).toEqual([2, 3]);
    expect(hideWaiting.crumbTextMaxWidths).toEqual([0]);

    // Open tab shortens last when it alone exceeds remaining room.
    const shortenOpen = fit({
      tabs: [400, 50],
      open: 0,
      waiting: [1],
      name: 100,
      crumbs: [70],
      room: 300,
    });
    expect([...shortenOpen.hiddenIndexes]).toEqual([1]);
    expect(shortenOpen.openTabMaxWidth).toBe(152);
    expect(shortenOpen.crumbTextMaxWidths).toEqual([0]);
  });

  it("never lets the parts that cannot shrink take more than the room across widths", () => {
    const tabs = [90, 90, 90];
    const crumbs = [70, 90];
    for (let room = 150; room <= 600; room += 5) {
      const result = fit({ tabs, open: 1, waiting: [2], name: 120, crumbs, room });
      const visibleTabs = tabs
        .map((width, index) => {
          if (result.hiddenIndexes.has(index)) return 0;
          return index === 1 && result.openTabMaxWidth !== null
            ? result.openTabMaxWidth + 8
            : width;
        })
        .reduce((sum, width) => sum + width, 0);
      const crumbWidth = crumbs.reduce(
        (sum, width, index) => sum + (result.crumbTextMaxWidths[index] ?? width),
        0,
      );
      const button = result.hiddenIndexes.size > 0 ? 40 : 0;
      expect(100 + button + visibleTabs + crumbWidth).toBeLessThanOrEqual(room);
    }
  });
});
