import { useState, type JSX } from "react";
import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  buildFilterChips,
  EMPTY_FILTER,
  type Filter,
  type FilterFacet,
} from "@hercule/client-core/desk";
import { FilterChips, FilterControl } from "./filter-control";

interface Shipment {
  readonly id: string;
  readonly state: "late" | "on-time";
  readonly depot: string;
}

const SHIPMENTS: readonly Shipment[] = [
  { id: "s1", state: "late", depot: "depot-1" },
  { id: "s2", state: "on-time", depot: "depot-1" },
  { id: "s3", state: "on-time", depot: "depot-2" },
];

const STATE_FACET: FilterFacet<Shipment> = {
  id: "state",
  caption: "",
  values: [
    { id: "late", name: "Late" },
    { id: "on-time", name: "On time" },
  ],
  hasValue: (shipment, valueId) => shipment.state === valueId,
};

const buildDepotFacet = (count: number): FilterFacet<Shipment> => ({
  id: "depot",
  caption: "Depot",
  values: Array.from({ length: count }, (_, index) => ({
    id: `depot-${index + 1}`,
    name: `Depot ${index + 1}`,
  })),
  hasValue: (shipment, valueId) => shipment.depot === valueId,
});

function Harness({
  depotCount = 2,
  items = SHIPMENTS,
  initialFilter = EMPTY_FILTER,
}: {
  readonly depotCount?: number;
  readonly items?: readonly Shipment[];
  readonly initialFilter?: Filter;
}): JSX.Element {
  const [filter, setFilter] = useState(initialFilter);
  const facets = [STATE_FACET, buildDepotFacet(depotCount)];
  return (
    <>
      <FilterControl
        facets={facets}
        filter={filter}
        items={items}
        marks={{ depot: <i data-testid="depot-mark" /> }}
        onFilterChange={setFilter}
      />
      <FilterChips
        chips={buildFilterChips(filter, facets)}
        filter={filter}
        onFilterChange={setFilter}
      />
    </>
  );
}

const getRow = (name: RegExp | string): HTMLElement => {
  const rows = (["menuitem", "menuitemcheckbox"] as const).flatMap((role) =>
    screen.queryAllByRole(role, { name, hidden: true }),
  );
  const [row] = rows;
  if (row === undefined || rows.length > 1) {
    throw new Error(`Expected one menu row named ${String(name)}, found ${rows.length}.`);
  }
  return row;
};

const withCount = (name: string, count: number): RegExp => new RegExp(`^${name}\\s*${count}$`);

describe("FilterControl", () => {
  it("lists caption-less facet values with counts, toggles chips, and narrows other facet counts", async () => {
    const user = userEvent.setup();
    render(<Harness />);

    expect(getRow(withCount("Late", 1))).toBeTruthy();
    expect(getRow(withCount("On time", 2))).toBeTruthy();
    expect(screen.queryByRole("menuitemcheckbox", { name: /Depot 1/, hidden: true })).toBeNull();

    await user.click(getRow(withCount("Late", 1)));
    expect(screen.getByRole("button", { name: "Remove filter Late" })).toBeTruthy();
    expect(getRow(withCount("Late", 1)).getAttribute("aria-checked")).toBe("true");

    await user.click(getRow("Depot"));
    expect(getRow(withCount("Depot 1", 1))).toBeTruthy();
    expect(getRow(withCount("Depot 2", 0))).toBeTruthy();
  });

  it("drills into a captioned facet and restores focus to its row on Back", async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await user.click(getRow("Depot"));
    await user.click(getRow(withCount("Depot 1", 2)));
    expect(screen.getByRole("button", { name: "Remove filter Depot Depot 1" })).toBeTruthy();
    expect(screen.queryByRole("menuitemcheckbox", { name: /Late/, hidden: true })).toBeNull();

    await user.click(getRow("Depot"));
    expect(getRow(/Late/)).toBeTruthy();
    expect(document.activeElement).toBe(getRow(withCount("Depot", 1)));
  });

  it("shows a Find box only above 7 values and narrows choices by query", async () => {
    const user = userEvent.setup();
    const { unmount } = render(<Harness depotCount={7} />);
    await user.click(getRow("Depot"));
    expect(screen.queryByRole("textbox", { name: "Find in Depot", hidden: true })).toBeNull();
    unmount();

    render(<Harness depotCount={8} />);
    await user.click(getRow("Depot"));
    await user.type(
      screen.getByRole("textbox", { name: "Find in Depot", hidden: true }),
      "depot 3",
    );
    expect(getRow(/^Depot 3/)).toBeTruthy();
    expect(screen.queryByRole("menuitemcheckbox", { name: /Depot 4/, hidden: true })).toBeNull();
  });

  it("offers Clear from two chips and clears every filter", async () => {
    const user = userEvent.setup();
    render(<Harness initialFilter={{ state: ["late", "on-time"] }} />);

    expect(screen.getByRole("button", { name: "Clear" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Remove filter Late" }));
    expect(screen.queryByRole("button", { name: "Clear" })).toBeNull();

    await user.click(getRow(withCount("Late", 1)));
    await user.click(screen.getByRole("button", { name: "Clear" }));
    expect(screen.queryByRole("button", { name: /Remove filter/ })).toBeNull();
  });
});
