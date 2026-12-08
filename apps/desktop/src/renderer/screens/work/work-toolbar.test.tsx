/**
 * Tests the Work toolbar as the user meets it: Group by, the Filter menu with
 * the Work board's facets, the Display menu and what a choice reports to the
 * board, and the Find matches.
 * jsdom has no popover API, so a menu's rows are always in the page and the
 * tests find them with `hidden: true`.
 */
import { useState, type JSX } from "react";
import { describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { EMPTY_FILTER, type Filter } from "@hercule/client-core/desk";
import {
  buildLanes,
  buildWorkFacets,
  INITIATIVE_FACET_ID,
  listBoardGroupings,
  PROJECT_FACET_ID,
  type WorkInitiative,
} from "@hercule/client-core/work";
import {
  buildBoard,
  buildCard as buildBoardCard,
  buildPlace,
} from "@hercule/client-core/work/testing";
import type { EntityPlace, WorkBoard, WorkCard } from "@hercule/contract";
import type { WorkDisplay } from "./use-work-view";
import { WorkToolbar } from "./work-toolbar";

const buildCard = (id: string, title: string, overrides: Partial<WorkCard> = {}): WorkCard =>
  buildBoardCard(id, { title, ...overrides });

const STOREFRONT = { id: "storefront", name: "Storefront" };
const DEPOT_OPS = { id: "depot-ops", name: "Depot ops" };

const CARDS: readonly WorkCard[] = [
  buildCard("refund-emails", "Refund emails show the wrong currency", {
    projectId: STOREFRONT.id,
    openQuestion: { sessionId: "s1", requestId: "r1", text: "Which currency should win?" },
  }),
  buildCard("delivery-slots", "Cache delivery slot lookups", {
    projectId: STOREFRONT.id,
    stage: "in-review",
    failure: { runId: "run-1", workflowName: "Review PR", cause: "the branch changed" },
  }),
  buildCard("gateway-certificate", "Renew the payment gateway certificate", {
    projectId: DEPOT_OPS.id,
    workingSessionId: "s2",
  }),
  buildCard("order-history", "Order history hides cancelled items", { projectId: STOREFRONT.id }),
];

const PLUGINS = [{ id: "acme", displayName: "Acme Tracker", mark: { paths: ["M2 2h12v12H2z"] } }];
const RETURNS = buildPlace("acme:project:returns", "Returns at the depots");
const PRICING = buildPlace("acme:project:pricing", "Pricing rules");

const CHECKOUT_REWORK: WorkInitiative = {
  id: "checkout-rework",
  name: "Checkout rework",
  hue: 245,
  projectId: STOREFRONT.id,
};

const DISPLAY: WorkDisplay = {
  laneLabels: "side-labels",
  initiativePlace: "top",
  isStill: false,
  hasSingleKeys: true,
};

interface Spies {
  readonly onFoldEverything: () => void;
  readonly onShowKeys: () => void;
  readonly onDisplayChange: (display: WorkDisplay) => void;
  readonly onGroupByChange: (groupBy: string) => void;
}

function Harness({
  cards = CARDS,
  projects = [STOREFRONT, DEPOT_OPS],
  initialFilter = EMPTY_FILTER,
  spies,
  findValue = "",
  findMatches = [],
  places = [],
  initiatives = [],
  groupBy = PROJECT_FACET_ID,
}: {
  readonly cards?: readonly WorkCard[];
  readonly projects?: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  readonly initialFilter?: Filter;
  readonly spies?: Partial<Spies>;
  readonly findValue?: string;
  readonly findMatches?: readonly WorkCard[];
  readonly places?: readonly EntityPlace[];
  readonly initiatives?: readonly WorkInitiative[];
  readonly groupBy?: string;
}): JSX.Element {
  const [filter, setFilter] = useState(initialFilter);
  const [display, setDisplay] = useState(DISPLAY);
  const board: WorkBoard = {
    ...buildBoard(...cards),
    places,
    groupings: places.length === 0 ? [] : [{ kind: "acme/project", caption: "Acme project" }],
  };
  const facets = buildWorkFacets(buildLanes({ cards }, projects), board, initiatives, PLUGINS);
  return (
    <WorkToolbar
      pill={<span>Overview</span>}
      hasInitiatives={initiatives.length > 0}
      groupings={listBoardGroupings(board)}
      groupBy={groupBy}
      onGroupByChange={spies?.onGroupByChange ?? vi.fn()}
      plugins={PLUGINS}
      facets={facets}
      filter={filter}
      onFilterChange={setFilter}
      cards={cards}
      find={{
        value: findValue,
        onChange: vi.fn(),
        inputRef: null,
        onKeyDown: vi.fn(),
        matches: findMatches,
        totalCount: findMatches.length,
        activeId: null,
        onOpen: vi.fn(),
      }}
      display={display}
      onDisplayChange={(next) => {
        setDisplay(next);
        spies?.onDisplayChange?.(next);
      }}
      onFoldEverything={spies?.onFoldEverything ?? vi.fn()}
      onShowKeys={spies?.onShowKeys ?? vi.fn()}
      onAdd={vi.fn()}
      line={null}
    />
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

const getMenu = (name: RegExp | string): HTMLElement =>
  document.getElementById(
    screen.getByRole("button", { name }).getAttribute("popovertarget") ?? "",
  )!;

const withCount = (name: string, count: number): RegExp => new RegExp(`^${name}\\s*${count}$`);

describe("WorkToolbar", () => {
  it("defaults to Group by Project and omits outside-source and Initiative options when absent", () => {
    render(<Harness />);

    expect(screen.getByRole("button", { name: /^Group by\s*Project$/ })).toBeTruthy();
    expect(
      screen
        .getByRole("menuitemradio", { name: "Project", hidden: true })
        .getAttribute("aria-checked"),
    ).toBe("true");
    expect(screen.getAllByRole("menuitemradio", { hidden: true })).toHaveLength(1);
    expect(screen.queryAllByText("From your sources")).toHaveLength(0);
    expect(screen.queryAllByRole("menuitem", { name: /^Initiative/, hidden: true })).toHaveLength(
      0,
    );
  });

  it("wires outside-place groupings and filters with removable chips", async () => {
    const user = userEvent.setup();
    const onGroupByChange = vi.fn();
    const cards = [
      buildCard("returns-card", "Show depot staff why an item came back", {
        entityMarks: [{ plugin: "acme", kind: "acme/project" }],
        contextRefs: [RETURNS.ref],
      }),
      buildCard("pricing-card", "Round prices to the cent", {
        entityMarks: [{ plugin: "acme", kind: "acme/project" }],
        contextRefs: [PRICING.ref],
      }),
      buildCard("plain-card", "Tidy the depot labels"),
    ];
    const { rerender } = render(
      <Harness cards={cards} places={[RETURNS, PRICING]} spies={{ onGroupByChange }} />,
    );

    expect(within(getMenu(/^Group by/)).getByText("From your sources")).toBeTruthy();
    const groupRow = screen.getByRole("menuitemradio", { name: "Acme project", hidden: true });
    await user.click(groupRow);
    expect(onGroupByChange).toHaveBeenCalledWith("acme/project");

    rerender(
      <Harness
        cards={cards}
        places={[RETURNS, PRICING]}
        groupBy="acme/project"
        spies={{ onGroupByChange }}
      />,
    );
    expect(screen.getByRole("button", { name: /^Group by\s*Acme project$/ })).toBeTruthy();
    expect(
      screen
        .getByRole("menuitemradio", { name: "Acme project", hidden: true })
        .getAttribute("aria-checked"),
    ).toBe("true");

    expect(within(getMenu("Filter")).getByText("From your sources")).toBeTruthy();
    expect(getRow("Source")).toBeTruthy();
    await user.click(getRow("Acme project"));
    await user.click(getRow(withCount("Returns at the depots", 1)));
    expect(
      screen.getByRole("button", { name: "Remove filter Acme project Returns at the depots" }),
    ).toBeTruthy();
    expect(getRow(withCount("Pricing rules", 1))).toBeTruthy();
  });

  it("wires Initiative grouping and filtering when initiatives are open", async () => {
    const user = userEvent.setup();
    const onGroupByChange = vi.fn();
    const cards = [
      buildCard("express-pay", "Add express pay", { initiativeId: CHECKOUT_REWORK.id }),
      buildCard("plain-card", "Tidy the depot labels"),
    ];
    const { rerender } = render(
      <Harness cards={cards} initiatives={[CHECKOUT_REWORK]} spies={{ onGroupByChange }} />,
    );

    const initiativeRadio = screen.getByRole("menuitemradio", { name: "Initiative", hidden: true });
    await user.click(initiativeRadio);
    expect(onGroupByChange).toHaveBeenCalledWith(INITIATIVE_FACET_ID);

    rerender(
      <Harness
        cards={cards}
        initiatives={[CHECKOUT_REWORK]}
        groupBy={INITIATIVE_FACET_ID}
        spies={{ onGroupByChange }}
      />,
    );
    expect(screen.getByRole("button", { name: /^Group by\s*Initiative$/ })).toBeTruthy();

    await user.click(getRow("Initiative"));
    await user.click(getRow(withCount("Checkout rework", 1)));
    expect(
      screen.getByRole("button", { name: "Remove filter Initiative Checkout rework" }),
    ).toBeTruthy();
  });

  it("shows state facet counts (including Blocked) and filters by Project with a chip", async () => {
    const user = userEvent.setup();
    const blocked = buildCard("hub-labels", "Print hub labels", {
      blockedBy: [{ id: "label-printer", title: "Buy a label printer", stage: "planned" }],
      blockedByCount: 1,
    });
    render(<Harness cards={[...CARDS, blocked]} />);

    expect(getRow(withCount("Has a question", 1))).toBeTruthy();
    expect(getRow(withCount("Failed", 1))).toBeTruthy();
    expect(getRow(withCount("With an agent", 1))).toBeTruthy();
    expect(getRow(withCount("Blocked", 1))).toBeTruthy();

    await user.click(getRow("Project"));
    await user.click(getRow(withCount("Storefront", 3)));
    expect(screen.getByRole("button", { name: "Remove filter Project Storefront" })).toBeTruthy();
  });

  it("wires Display menu toggles and actions (initiativePlace, isStill, laneLabels, fold, keys)", async () => {
    const user = userEvent.setup();
    const onDisplayChange = vi.fn();
    const onFoldEverything = vi.fn();
    const onShowKeys = vi.fn();
    render(<Harness spies={{ onDisplayChange, onFoldEverything, onShowKeys }} />);

    await user.click(screen.getByRole("button", { name: "In lanes", hidden: true }));
    expect(onDisplayChange).toHaveBeenLastCalledWith({ ...DISPLAY, initiativePlace: "lanes" });

    await user.click(getRow(/^Still colleagues/));
    expect(onDisplayChange).toHaveBeenLastCalledWith({
      ...DISPLAY,
      initiativePlace: "lanes",
      isStill: true,
    });

    await user.click(screen.getByRole("button", { name: "Bands", hidden: true }));
    expect(onDisplayChange).toHaveBeenLastCalledWith({
      ...DISPLAY,
      initiativePlace: "lanes",
      isStill: true,
      laneLabels: "bands",
    });

    await user.click(getRow(/Fold everything/));
    expect(onFoldEverything).toHaveBeenCalledOnce();

    await user.click(getRow(/Keys/));
    expect(onShowKeys).toHaveBeenCalledOnce();
  });

  it("lists each Find match with its Project and stage", () => {
    const [, deliverySlots] = CARDS;
    render(
      <Harness
        findValue="cache"
        findMatches={deliverySlots === undefined ? [] : [deliverySlots]}
      />,
    );

    const match = screen.getByRole("option", { name: /Cache delivery slot lookups/ });
    expect(within(match).getByText("Storefront, In review")).toBeTruthy();
  });
});
