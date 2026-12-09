import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { InboxBrowseValue } from "@hercule/contract";
import type { RailFacet, RailFacetValue, RailSource } from "@hercule/client-core/inbox";
import { InboxRail, type InboxRailProps } from "./inbox-rail";

const VALUES: ReadonlyArray<RailFacetValue> = Array.from({ length: 8 }, (_, index) => ({
  value: `team-${String(index + 1)}`,
  label: `Team ${String(index + 1)}`,
  title: `Team ${String(index + 1)}`,
  count: index === 7 ? 0 : index + 1,
}));

const TEAMS: RailFacet = { key: "team", plural: "Teams", values: VALUES, more: 0 };

const LINEAR: RailSource = {
  source: "linear",
  name: "Linear",
  count: 9,
  folded: false,
  accounts: [],
  facets: [TEAMS],
};

const valueAt = (index: number): RailFacetValue => VALUES[index] as RailFacetValue;

const renderRail = (overrides: Partial<InboxRailProps> = {}) => {
  const callbacks = {
    onPick: vi.fn<InboxRailProps["onPick"]>(),
    onToggleFold: vi.fn<InboxRailProps["onToggleFold"]>(),
    onTogglePin: vi.fn<InboxRailProps["onTogglePin"]>(),
    onSearchMore: vi.fn<InboxRailProps["onSearchMore"]>(),
  };
  const view = render(
    <InboxRail
      savedQueries={[
        { id: "waits", name: "Someone waits on me", count: 19, icon: "clock", shortcut: "1" },
        { id: "mine", name: "Mine", count: 0, icon: "user", shortcut: "2" },
      ]}
      pins={[]}
      sources={[LINEAR]}
      plugins={[]}
      current={{ kind: "saved-query", id: "mine" }}
      loading={false}
      {...callbacks}
      {...overrides}
    />,
  );
  return { ...callbacks, unmount: view.unmount };
};

const countTabStops = (): number =>
  screen.getAllByRole("button", { hidden: true }).filter((button) => button.tabIndex === 0).length;

describe("InboxRail", () => {
  it("keeps one roving tab stop, navigates with Arrow/Home/End, and picks via Enter or click", async () => {
    const first = renderRail();
    expect(countTabStops()).toBe(1);
    await userEvent.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /^Mine/ }));

    await userEvent.keyboard("{Enter}");
    expect(first.onPick).toHaveBeenLastCalledWith({ kind: "saved-query", id: "mine" });

    await userEvent.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: /^Someone waits on me/ }),
    );
    await userEvent.keyboard("{End}");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "2 more" }));
    await userEvent.keyboard("{Home}");
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: /^Someone waits on me/ }),
    );
    expect(countTabStops()).toBe(1);

    await userEvent.click(screen.getByRole("button", { name: /^Team 2/ }));
    expect(first.onPick).toHaveBeenLastCalledWith({
      kind: "value",
      value: { source: "linear", key: "team", value: "team-2" },
    });
    first.unmount();

    renderRail({ current: null });
    expect(document.querySelector("[aria-current]")).toBeNull();
    expect(countTabStops()).toBe(1);
  });

  it("folds/unfolds sources with Left/Right arrows, pins/unpins via star or P, and ignores unrelated keys", async () => {
    const unfolded = renderRail({
      pins: [
        {
          source: "linear",
          key: "team",
          value: "team-1",
          label: "Checkout",
          title: "Checkout",
          count: 4,
        },
      ],
    });
    screen.getByRole("button", { name: /^Linear/ }).focus();
    await userEvent.keyboard("{ArrowRight}");
    expect(unfolded.onToggleFold).not.toHaveBeenCalled();
    await userEvent.keyboard("{ArrowLeft}");
    expect(unfolded.onToggleFold).toHaveBeenCalledWith("linear");

    const team2: InboxBrowseValue = { source: "linear", key: "team", value: "team-2" };
    await userEvent.click(screen.getByRole("button", { name: "Pin Team 2" }));
    expect(unfolded.onTogglePin).toHaveBeenLastCalledWith(team2);
    await userEvent.click(screen.getByRole("button", { name: "Unpin Checkout" }));
    expect(unfolded.onTogglePin).toHaveBeenLastCalledWith(
      expect.objectContaining({ value: "team-1" }),
    );

    screen.getByRole("button", { name: /^Team 3/ }).focus();
    await userEvent.keyboard("p");
    expect(unfolded.onTogglePin).toHaveBeenLastCalledWith({ ...team2, value: "team-3" });
    unfolded.onTogglePin.mockClear();
    await userEvent.keyboard("1jx/e");
    expect(unfolded.onTogglePin).not.toHaveBeenCalled();
    unfolded.unmount();

    const folded = renderRail({ sources: [{ ...LINEAR, folded: true, facets: [] }] });
    const fold = screen.getByRole("button", { name: /^Linear/ });
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    fold.focus();
    await userEvent.keyboard("{ArrowRight}");
    expect(folded.onToggleFold).toHaveBeenCalledWith("linear");
  });

  it("caps facet list at 6 with N more / Show fewer and triggers onSearchMore when more > 0", async () => {
    const { onSearchMore } = renderRail({
      sources: [{ ...LINEAR, facets: [{ ...TEAMS, more: 340 }] }],
    });
    expect(screen.queryByRole("button", { name: /^Team 7/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Search the other/ })).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "2 more" }));
    expect(screen.getByRole("button", { name: /^Team 7/ })).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Search the other 340" }));
    expect(onSearchMore).toHaveBeenCalledWith({ source: "linear", key: "team" });

    await userEvent.click(screen.getByRole("button", { name: "Show fewer" }));
    expect(screen.queryByRole("button", { name: /^Team 7/ })).toBeNull();
  });

  it("groups multi-account facets, hides single-account header, and handles loading/failing/empty states", () => {
    const multi = renderRail({
      loading: true,
      sources: [
        {
          ...LINEAR,
          failingChangedAt: "08:40",
          accounts: [
            { connectionId: "c1", label: "northwind", count: 5 },
            { connectionId: "c2", label: "labs", count: 2 },
          ],
          facets: [
            { ...TEAMS, connectionId: "c1", values: [{ ...valueAt(0), health: "at-risk" }] },
            { ...TEAMS, connectionId: "c2", values: [valueAt(1)] },
          ],
        },
      ],
    });
    expect(screen.getByRole("button", { name: /^Someone waits on me/ }).textContent).not.toContain(
      "19",
    );
    expect(screen.getByRole("img", { name: "Can't be read; last changed 08:40" })).toBeTruthy();
    expect(screen.getByRole("img", { name: "At risk" })).toBeTruthy();
    const labs = screen.getByText("labs").closest("div") as HTMLElement;
    expect(within(labs).getByRole("button", { name: /^Team 2/ })).toBeTruthy();
    expect(within(labs).queryByRole("button", { name: /^Team 1/ })).toBeNull();
    multi.unmount();

    renderRail({
      sources: [
        {
          ...LINEAR,
          count: 0,
          facets: [],
          accounts: [{ connectionId: "c1", label: "northwind", count: 0 }],
        },
      ],
    });
    expect(screen.queryByText("northwind")).toBeNull();
    expect(screen.queryByText("Browse")).toBeNull();
  });
});
