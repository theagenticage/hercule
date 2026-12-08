import { act, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stubElementSize } from "../../app/testing";
import { InboxList, type InboxListActions } from "./inbox-list";
import type { InboxListEntry } from "./inbox-list-entry";
import { buildInboxRowActions, buildInboxRowView, TEST_PLUGINS } from "./inbox-row.testing";

const HEAD: InboxListEntry = {
  kind: "head",
  key: "group:1",
  view: {
    key: "group:1",
    title: "Retry a failed card payment",
    time: { kind: "none" },
    reason: { who: "Tomás", rest: "mentioned you", more: 0, quiet: false },
    sources: ["github"],
    count: "2 things",
    label: "Linked group, 2 things: Retry a failed card payment",
  },
  isOpen: true,
  tick: "none",
  unloadedCount: 0,
};

const thing = (ref: string): InboxListEntry => ({
  kind: "thing",
  key: ref,
  view: buildInboxRowView(ref),
});

const ENTRIES: ReadonlyArray<InboxListEntry> = [
  thing("alpha"),
  thing("beta"),
  HEAD,
  {
    ...thing("gamma"),
    kind: "member",
    member: { isQuiet: false, isLast: false, position: 1, of: 2 },
  } as InboxListEntry,
  {
    ...thing("delta"),
    kind: "member",
    member: { isQuiet: false, isLast: true, position: 2, of: 2 },
  } as InboxListEntry,
  { kind: "more", key: "group:1:more", groupKey: "group:1", hiddenCount: 3, unloadedCount: 0 },
];

const renderList = (pointerAt: { current: string | null }) => {
  const links: Array<readonly [string, string]> = [];
  let answer: (isLinked: boolean) => void = () => {};
  const actions: InboxListActions = {
    ...buildInboxRowActions(),
    onPickGroup: () => {},
    onToggleGroupSelect: () => {},
    onToggleGroupOpen: () => {},
    onShowMore: () => {},
    onLinkThings: (from, to) => {
      links.push([from, to]);
      return new Promise<boolean>((resolve) => {
        answer = resolve;
      });
    },
  };
  const { container, unmount } = render(
    <InboxList
      listId="waits"
      label="Someone waits on me"
      entries={ENTRIES}
      plugins={TEST_PLUGINS}
      currentKey="alpha"
      selection={new Set()}
      actions={actions}
      onViewportChange={() => {}}
    />,
  );
  const row = (ref: string): HTMLElement =>
    container.querySelector<HTMLElement>(`.ib-rows [data-ref="${ref}"]`)!;
  document.elementFromPoint = () => (pointerAt.current === null ? null : row(pointerAt.current));
  return {
    links,
    unmount,
    answerLink: async (isLinked: boolean) => {
      await act(async () => {
        answer(isLinked);
        await Promise.resolve();
      });
    },
    row,
  };
};

const pointer = { pointerId: 1, isPrimary: true };

beforeEach(() => {
  stubElementSize(400, 600);
  const held = new Set<number>();
  Element.prototype.setPointerCapture = (id: number) => void held.add(id);
  Element.prototype.releasePointerCapture = (id: number) => void held.delete(id);
  Element.prototype.hasPointerCapture = (id: number) => held.has(id);
});

afterEach(() => {
  document.documentElement.removeAttribute("data-ib-carrying");
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const press = (element: Element, x = 100, y = 100): void => {
  fireEvent.pointerDown(element, { ...pointer, clientX: x, clientY: y });
};
const moveTo = (x: number, y: number): void => {
  fireEvent.pointerMove(window, { ...pointer, clientX: x, clientY: y });
};
const letGo = (x: number, y: number): void => {
  fireEvent.pointerUp(window, { ...pointer, clientX: x, clientY: y });
};
const carried = (): Element | null => document.querySelector(".ib-carry .ib-copy");

describe("carrying a row", () => {
  it("enforces 6px drag threshold, ignores non-draggable controls, strips copy identity, and highlights valid drop targets only", () => {
    const where: { current: string | null } = { current: null };
    const { row } = renderList(where);

    // Below 6px stays a click.
    press(row("alpha"));
    moveTo(103, 104);
    expect(carried()).toBeNull();
    letGo(103, 104);

    // Tick, group head, and Show more cannot be dragged.
    for (const target of [
      row("alpha").querySelector(".ib-row-tick")!,
      row("group:1"),
      row("group:1:more"),
    ]) {
      press(target);
      moveTo(100, 120);
      letGo(100, 120);
    }
    expect(carried()).toBeNull();

    // Past 6px lifts an inert copy and highlights valid targets (row, group head), never self or Show more.
    press(row("alpha"));
    moveTo(100, 107);
    const copy = carried();
    expect(copy?.querySelector("[data-ref]")).toBeNull();
    expect(copy?.querySelector("[role]")).toBeNull();
    expect(row("alpha").hasAttribute("data-lifted")).toBe(true);
    expect(document.documentElement.hasAttribute("data-ib-carrying")).toBe(true);

    where.current = "beta";
    moveTo(100, 150);
    expect(row("beta").hasAttribute("data-drop")).toBe(true);

    where.current = "group:1";
    moveTo(100, 200);
    expect(row("beta").hasAttribute("data-drop")).toBe(false);
    expect(row("group:1").hasAttribute("data-drop")).toBe(true);

    where.current = "alpha";
    moveTo(100, 100);
    expect(row("group:1").hasAttribute("data-drop")).toBe(false);

    where.current = "group:1:more";
    moveTo(100, 300);
    expect(row("group:1:more").hasAttribute("data-drop")).toBe(false);
  });

  it("links on drop onto row or group head, locks pickup while pending, fades on timeout, and returns home when rejected", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const where: { current: string | null } = { current: null };
    const { row, links, answerLink } = renderList(where);

    // Drop on beta -> pending lock prevents second pickup -> resolves true -> fades after timeout.
    press(row("alpha"));
    moveTo(100, 110);
    where.current = "beta";
    moveTo(100, 150);
    letGo(100, 150);
    expect(links).toEqual([["alpha", "beta"]]);
    expect(carried()).not.toBeNull();

    press(row("beta"));
    moveTo(100, 200);
    expect(document.querySelectorAll(".ib-copy")).toHaveLength(1);

    await answerLink(true);
    await act(() => vi.advanceTimersByTimeAsync(3100));
    expect(carried()).toBeNull();
    expect(row("alpha").hasAttribute("data-lifted")).toBe(false);

    // Drop on group head -> rejected -> immediately sent home.
    press(row("gamma"));
    moveTo(100, 110);
    where.current = "group:1";
    moveTo(100, 150);
    letGo(100, 150);
    expect(links).toEqual([
      ["alpha", "beta"],
      ["gamma", "group:1"],
    ]);
    await answerLink(false);
    expect(carried()).toBeNull();
    expect(row("gamma").hasAttribute("data-lifted")).toBe(false);
  });

  it("cancels on Esc (stopping propagation) or empty drop, and cleans up on unmount", () => {
    const where: { current: string | null } = { current: null };
    const { row, links, unmount } = renderList(where);

    // Drop on nothing.
    press(row("alpha"));
    moveTo(100, 110);
    letGo(100, 110);
    expect(links).toEqual([]);
    expect(carried()).toBeNull();

    // Cancel via Esc.
    press(row("alpha"));
    moveTo(100, 110);
    where.current = "beta";
    moveTo(100, 150);
    const reachedPage = vi.fn();
    window.addEventListener("keydown", reachedPage);
    fireEvent.keyDown(document.body, { key: "Escape" });
    window.removeEventListener("keydown", reachedPage);
    letGo(100, 150);

    expect(links).toEqual([]);
    expect(carried()).toBeNull();
    expect(row("beta").hasAttribute("data-drop")).toBe(false);
    expect(reachedPage).not.toHaveBeenCalled();

    // Unmount mid-drag cleans up carried copy.
    press(row("alpha"));
    moveTo(100, 110);
    expect(carried()).not.toBeNull();
    unmount();
    expect(carried()).toBeNull();
  });
});
