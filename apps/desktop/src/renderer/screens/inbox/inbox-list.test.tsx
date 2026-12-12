import { createRef } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stubElementSize } from "../../app/testing";
import { InboxList, type InboxListActions, type InboxListHandle } from "./inbox-list";
import type { InboxListEntry } from "./inbox-list-entry";
import { buildInboxRowActions, buildInboxRowView, TEST_PLUGINS } from "./inbox-row.testing";

/** The refs of the rows drawn, in order. The real row is memoized, so this counts what its props make it draw. */
const drawnRows = vi.hoisted((): string[] => []);
vi.mock("./inbox-row", async (importActual) => {
  const actual = await importActual<typeof import("./inbox-row")>();
  const { memo } = await import("react");
  return {
    ...actual,
    InboxRow: memo(function CountedRow(props: Parameters<typeof actual.InboxRow>[0]) {
      drawnRows.push(props.view.ref);
      return <actual.InboxRow {...props} />;
    }),
  };
});

const buildRows = (count: number): InboxListEntry[] =>
  Array.from({ length: count }, (_, index) => {
    const view = buildInboxRowView(`thing-${String(index)}`);
    return { kind: "thing", key: view.ref, view };
  });

const buildListActions = () => {
  const row = buildInboxRowActions();
  const actions: InboxListActions & { readonly calls: typeof row.calls } = {
    ...row,
    onPickGroup: (key) => {
      row.calls.push(["pick-group", key]);
    },
    onToggleGroupSelect: (key, whole) => {
      row.calls.push([whole ? "toggle-group-whole" : "toggle-group", key]);
    },
    onToggleGroupOpen: (key) => {
      row.calls.push(["open-group", key]);
    },
    onShowMore: (key) => {
      row.calls.push(["more", key]);
    },
    onLinkThings: (fromKey, toKey) => {
      row.calls.push(["link", `${fromKey} ${toKey}`]);
      return Promise.resolve(true);
    },
  };
  return actions;
};

const renderList = (
  count: number,
  props: {
    readonly currentKey?: string | null;
    readonly selection?: ReadonlySet<string>;
    readonly onViewportChange?: (first: number, last: number) => void;
    readonly handle?: React.RefObject<InboxListHandle | null>;
  } = {},
) => {
  const actions = buildListActions();
  const view = render(
    <InboxList
      listId="waits"
      label="Someone waits on me"
      entries={buildRows(count)}
      plugins={TEST_PLUGINS}
      currentKey={props.currentKey === undefined ? "thing-0" : props.currentKey}
      selection={props.selection ?? new Set()}
      actions={actions}
      onViewportChange={props.onViewportChange ?? (() => {})}
      handle={props.handle}
    />,
  );
  return { actions, ...view };
};

beforeEach(() => {
  stubElementSize(400, 600);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("InboxList", () => {
  it("exposes tree ARIA, roving tabIndex, selection, hidden puck when empty, and invokes latest actions after rerender", async () => {
    const { actions, rerender, container } = renderList(3, {
      currentKey: "thing-1",
      selection: new Set(["thing-2"]),
    });
    const tree = screen.getByRole("tree", { name: "Someone waits on me" });
    expect(tree.getAttribute("aria-multiselectable")).toBe("true");
    const rows = screen.getAllByRole("treeitem");
    expect(rows.map((row) => row.tabIndex)).toEqual([-1, 0, -1]);
    expect(rows.map((row) => row.getAttribute("aria-selected"))).toEqual([
      "false",
      "false",
      "true",
    ]);

    const later = buildListActions();
    rerender(
      <InboxList
        listId="waits"
        label="Someone waits on me"
        entries={buildRows(3)}
        plugins={TEST_PLUGINS}
        currentKey="thing-1"
        selection={new Set()}
        actions={later}
        onViewportChange={() => {}}
      />,
    );
    await userEvent.click(screen.getAllByRole("treeitem")[2]!);
    expect(actions.calls).toEqual([]);
    expect(later.calls).toEqual([["pick", "thing-2"]]);

    rerender(
      <InboxList
        listId="waits"
        label="Someone waits on me"
        entries={[]}
        plugins={TEST_PLUGINS}
        currentKey={null}
        selection={new Set()}
        actions={later}
        onViewportChange={() => {}}
      />,
    );
    expect(container.querySelector(".ib-puck")?.hasAttribute("hidden")).toBe(true);
    expect(screen.queryAllByRole("treeitem")).toHaveLength(0);
  });

  it("virtualizes long lists, reports viewport bounds, and keeps distant currentKey mounted", () => {
    const onViewportChange = vi.fn();
    renderList(2000, { currentKey: "thing-1500", onViewportChange });
    const rows = screen.getAllByRole("treeitem");
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(100);
    expect(rows[0]!.getAttribute("aria-setsize")).toBe("2000");
    expect(screen.getByRole("treeitem", { name: /thing-1500/ }).tabIndex).toBe(0);

    const [first, last] = onViewportChange.mock.lastCall as [number, number];
    expect(first).toBe(0);
    expect(last).toBeGreaterThan(0);
    expect(last).toBeLessThan(100);
  });

  it("focuses current row on focusRequest and preserves scrollTop when row values refresh", () => {
    const actions = buildListActions();
    const draw = (rows: ReturnType<typeof buildRows>, focusRequest: number) => (
      <InboxList
        listId="waits"
        label="Someone waits on me"
        entries={rows}
        plugins={TEST_PLUGINS}
        currentKey="thing-1"
        selection={new Set()}
        actions={actions}
        focusRequest={focusRequest}
        onViewportChange={() => {}}
      />
    );
    const { rerender, container } = render(draw(buildRows(60), 0));
    expect(document.activeElement).toBe(document.body);
    rerender(draw(buildRows(60), 1));
    expect(document.activeElement).toBe(
      screen.getByRole("treeitem", { name: /Title of thing-1\./ }),
    );

    const scroll = container.querySelector<HTMLElement>(".ib-scroll")!;
    Object.defineProperty(scroll, "clientHeight", { value: 600 });
    const scrollTo = vi.fn();
    scroll.scrollTo = scrollTo;
    scroll.scrollTop = 1200;
    rerender(draw(buildRows(60), 1));
    expect(scrollTo).not.toHaveBeenCalled();
    expect(scroll.scrollTop).toBe(1200);
  });

  it("draws only the row that arrived above and the row that stopped being current, and tells every row its new place", () => {
    const actions = buildListActions();
    const member = buildInboxRowView("member-0");
    const held: InboxListEntry[] = [
      ...buildRows(4),
      {
        kind: "member",
        key: member.ref,
        view: member,
        member: { isQuiet: false, isLast: true, position: 2, of: 3 },
      },
    ];
    const arrival = buildInboxRowView("arrival");
    const draw = (entries: ReadonlyArray<InboxListEntry>, currentKey: string) => (
      <InboxList
        listId="waits"
        label="Someone waits on me"
        entries={entries}
        plugins={TEST_PLUGINS}
        currentKey={currentKey}
        selection={new Set()}
        actions={actions}
        arriving={[arrival.ref]}
        onViewportChange={() => {}}
      />
    );
    const { rerender } = render(draw(held, "thing-2"));
    const places = () =>
      screen
        .getAllByRole("treeitem")
        .map(
          (row) =>
            `${row.dataset.ref!} ${row.getAttribute("aria-posinset")!}/${row.getAttribute("aria-setsize")!}`,
        );
    expect(places()).toEqual([
      "thing-0 1/5",
      "thing-1 2/5",
      "thing-2 3/5",
      "thing-3 4/5",
      "member-0 2/3",
    ]);

    drawnRows.length = 0;
    rerender(draw([{ kind: "thing", key: arrival.ref, view: arrival }, ...held], arrival.ref));
    expect(drawnRows).toEqual(["arrival", "thing-2"]);
    expect(places()).toEqual([
      "arrival 1/6",
      "thing-0 2/6",
      "thing-1 3/6",
      "thing-2 4/6",
      "thing-3 5/6",
      "member-0 2/3",
    ]);
  });

  it("resolves findHandAnchor (button else row else null) and revealLine (scrolls into view else null)", async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    const handle = createRef<InboxListHandle>();
    const rows: InboxListEntry[] = [
      buildInboxRowView("thing-0", {
        handOff: { kind: "one", name: "Review PR", faceSeed: "review" },
      }),
      buildInboxRowView("thing-1"),
    ].map((view) => ({ kind: "thing", key: view.ref, view }));
    render(
      <InboxList
        listId="waits"
        label="Someone waits on me"
        entries={rows}
        plugins={TEST_PLUGINS}
        currentKey="thing-0"
        selection={new Set()}
        actions={buildListActions()}
        onViewportChange={() => {}}
        handle={handle}
      />,
    );

    expect(handle.current!.findHandAnchor("thing-0")?.getAttribute("aria-label")).toBe(
      "Hand to Review PR",
    );
    expect(handle.current!.findHandAnchor("thing-1")).toBe(
      screen.getByRole("treeitem", { name: /thing-1/ }),
    );
    expect(handle.current!.findHandAnchor("gone")).toBeNull();

    const line = await handle.current!.revealLine("thing-1");
    expect(line).toBe(screen.getByRole("treeitem", { name: /thing-1/ }));
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
    expect(await handle.current!.revealLine("gone")).toBeNull();
  });
});
