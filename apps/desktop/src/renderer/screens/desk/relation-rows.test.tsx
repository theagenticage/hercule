import type { EntityPlace } from "@hercule/contract";
import { buildLinkedRows, buildPlaceRow } from "@hercule/client-core/desk";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { RelationRows } from "./relation-rows";

const PLUGINS = [{ id: "quayside", displayName: "Quayside" }];

const place = (overrides: Partial<EntityPlace> = {}): EntityPlace => ({
  ref: "quayside:site:rotterdam",
  kind: "quayside/site",
  noun: "Site",
  title: "Rotterdam depot",
  restricted: false,
  ...overrides,
});

describe("RelationRows", () => {
  it("renders place rows with progress, restricted lock, inaccessible note, and latest change", () => {
    const rows = [
      buildPlaceRow(
        place({
          status: { shape: "half", tone: "attention", label: "At risk" },
          targetDate: "2026-11-14T00:00:00.000Z",
          progress: { fraction: 0.4 },
          latestChange: {
            reason: "reassigned",
            sentence: { say: "Now with Tessa", tone: "plain" },
            at: "2026-11-05T09:00:00.000Z",
          },
        }),
      ),
      buildPlaceRow(
        place({
          ref: "quayside:shipment:locked",
          restricted: true,
          noun: "Shipment",
          kind: "quayside/shipment",
        }),
      ),
      buildPlaceRow(
        place({
          ref: "quayside:site:lost",
          title: "Antwerp depot",
          access: "inaccessible",
        }),
      ),
    ];
    render(<RelationRows rows={rows} plugins={PLUGINS} onWalk={vi.fn()} />);

    expect(screen.getByText("Rotterdam depot")).toBeTruthy();
    expect(screen.getByText("Site · At risk · 14 Nov")).toBeTruthy();
    expect(screen.getByRole("img", { name: "40 percent done" })).toBeTruthy();
    expect(screen.getByText("Now with Tessa")).toBeTruthy();
    expect(screen.getByText("A Quayside shipment you cannot open")).toBeTruthy();
    expect(screen.getByText("Antwerp depot")).toBeTruthy();
    expect(screen.getByText("Last known state - you can no longer open it")).toBeTruthy();
    // Restricted row is never a button.
    expect(screen.getAllByRole("button")).toHaveLength(2);
  });

  it("walks via onWalk when allowed, opens external URLs on linked rows, and stays plain otherwise", async () => {
    const onWalk = vi.fn();
    const linked = {
      ...buildPlaceRow(place({ url: "https://quayside.example/sites/rotterdam" })),
      link: { kind: "own", canUnlink: true },
    } as const;
    const { rerender } = render(<RelationRows rows={[linked]} plugins={PLUGINS} onWalk={onWalk} />);

    await userEvent.click(screen.getByRole("button", { name: /Rotterdam depot/ }));
    expect(onWalk).toHaveBeenCalledWith("quayside:site:rotterdam");
    expect(screen.queryByRole("link")).toBeNull();

    // Without onWalk (or when canWalk refuses), a linked row with a URL becomes an external link apart from Remove.
    rerender(<RelationRows rows={[linked]} plugins={PLUGINS} onUnlink={vi.fn()} />);
    const link = screen.getByRole("link", { name: /Rotterdam depot/ });
    expect(link.getAttribute("href")).toBe("https://quayside.example/sites/rotterdam");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.contains(screen.getByRole("button", { name: /^Remove/ }))).toBe(false);

    // Non-linked place row stays plain even with a URL when canWalk returns false.
    rerender(
      <RelationRows
        rows={[buildPlaceRow(place({ url: "https://quayside.example/sites/rotterdam" }))]}
        plugins={PLUGINS}
        onWalk={vi.fn()}
        canWalk={() => false}
      />,
    );
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("wires onUnlink only for user- or agent-claimed links and ignores double-click detail=2", () => {
    const ORDER = "quayside:order:po-1";
    const OTHER = "quayside:order:po-2";
    const other = place({
      ref: OTHER,
      kind: "quayside/order",
      noun: "Order",
      title: "Chilled crates",
      status: { shape: "fork", tone: "active", label: "Checks failed" },
    });
    const build = (claim: { type: "source" | "person" | "agent" }, extra: object = {}) =>
      buildLinkedRows({
        ref: ORDER,
        hints: [],
        links: [
          {
            fromRef: ORDER,
            toRef: OTHER,
            hasPersonClaim: claim.type === "person",
            claim: { ...claim, ...extra },
          },
        ],
        places: [other],
        peers: [],
        plugins: PLUGINS,
      });

    const source = build({ type: "source" }, { plugin: "quayside" }).confirmed;
    const { rerender } = render(
      <RelationRows rows={source} plugins={PLUGINS} isKindShown={false} onUnlink={vi.fn()} />,
    );
    expect(screen.getByText("Quayside reports this")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Remove/ })).toBeNull();

    const onUnlink = vi.fn();
    const person = build({ type: "person" }).confirmed;
    rerender(<RelationRows rows={person} plugins={PLUGINS} onUnlink={onUnlink} />);
    const remove = screen.getByRole("button", { name: "Remove the link to Chilled crates" });

    fireEvent.click(remove, { detail: 2 });
    expect(onUnlink).not.toHaveBeenCalled();

    fireEvent.click(remove, { detail: 1 });
    expect(onUnlink).toHaveBeenCalledExactlyOnceWith(person[0]);

    const agent = build({ type: "agent" }, { actor: "session:a", agentName: "Triage" }).confirmed;
    rerender(<RelationRows rows={agent} plugins={PLUGINS} onUnlink={onUnlink} />);
    fireEvent.click(screen.getByRole("button", { name: "Chilled crates is not related" }));
    expect(onUnlink).toHaveBeenLastCalledWith(agent[0]);
  });

  it("wires onLink for hints with evidence wording", async () => {
    const onLink = vi.fn();
    const ORDER = "quayside:order:po-1";
    const OTHER = "quayside:order:po-2";
    const { hints } = buildLinkedRows({
      ref: ORDER,
      links: [],
      hints: [{ fromRef: ORDER, toRef: OTHER, evidenceKey: "description" }],
      places: [place({ ref: OTHER, title: "Chilled crates" })],
      peers: [],
      plugins: PLUGINS,
    });
    render(<RelationRows rows={hints} plugins={PLUGINS} onLink={onLink} />);

    expect(screen.getByText("Found in the description")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Link" }));
    expect(onLink).toHaveBeenCalledExactlyOnceWith(hints[0]);
  });
});
