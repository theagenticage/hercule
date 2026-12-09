import type { InboxGroupRowView } from "@hercule/client-core/inbox";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { InboxGroupMore } from "./inbox-group-more";
import { InboxGroupRow } from "./inbox-group-row";
import { InboxRow } from "./inbox-row";
import { buildInboxRowActions, buildInboxRowView, TEST_PLUGINS } from "./inbox-row.testing";

const VIEW: InboxGroupRowView = {
  key: "group:1",
  title: "Retry a failed card payment",
  time: { kind: "wait", text: "4d", tone: "over", words: "Waiting 4 days, overdue" },
  reason: { who: "Tomás", rest: "mentioned you", more: 1, quiet: false },
  sources: ["github", "linear"],
  count: "14 things",
  label: "Linked group, 14 things: Retry a failed card payment",
};

const renderHead = (
  state: {
    isOpen?: boolean;
    tick?: "none" | "some" | "all";
    isCurrent?: boolean;
    unloadedCount?: number;
  } = {},
) => {
  const callbacks = {
    onPick: vi.fn(),
    onToggleSelect: vi.fn(),
    onToggleOpen: vi.fn(),
    onStartThread: vi.fn(),
    onTakeOn: vi.fn(),
    onDismiss: vi.fn(),
  };
  const view = render(
    <InboxGroupRow
      view={VIEW}
      plugins={TEST_PLUGINS}
      isCurrent={state.isCurrent ?? false}
      isOpen={state.isOpen ?? false}
      tick={state.tick ?? "none"}
      unloadedCount={state.unloadedCount ?? 0}
      {...callbacks}
    />,
  );
  return { head: screen.getByRole("treeitem"), unmount: view.unmount, ...callbacks };
};

describe("InboxGroupRow", () => {
  it("exposes treeitem ARIA attributes for open, selection, current tabIndex, and unloaded count", () => {
    const closed = renderHead({ tick: "some" });
    expect(closed.head.getAttribute("aria-level")).toBe("1");
    expect(closed.head.getAttribute("aria-expanded")).toBe("false");
    expect(closed.head.getAttribute("aria-selected")).toBe("false");
    expect(closed.head.getAttribute("aria-label")).toBe(VIEW.label);
    expect(closed.head.tabIndex).toBe(-1);
    closed.unmount();

    const open = renderHead({ isOpen: true, tick: "all", isCurrent: true, unloadedCount: 3 });
    expect(open.head.getAttribute("aria-expanded")).toBe("true");
    expect(open.head.getAttribute("aria-selected")).toBe("true");
    expect(open.head.getAttribute("aria-label")).toBe(`${VIEW.label}. 3 not loaded yet`);
    expect(open.head.tabIndex).toBe(0);
    expect(within(open.head).getByRole("button", { name: "Fold the group" })).toBeTruthy();
  });

  it("wires select (with Shift), fold, row pick (with modifiers), and hover actions without bubbling", async () => {
    const user = userEvent.setup();
    const { head, onPick, onToggleSelect, onToggleOpen, onStartThread, onTakeOn, onDismiss } =
      renderHead();

    await user.click(within(head).getByRole("button", { name: "Select the group" }));
    await user.keyboard("{Shift>}");
    await user.click(within(head).getByRole("button", { name: "Select the group" }));
    await user.keyboard("{/Shift}");
    expect(onToggleSelect.mock.calls).toEqual([
      ["group:1", false],
      ["group:1", true],
    ]);

    await user.click(within(head).getByRole("button", { name: "Unfold the group" }));
    expect(onToggleOpen).toHaveBeenCalledExactlyOnceWith("group:1");

    await user.click(within(head).getByRole("button", { name: "Start a thread" }));
    await user.click(within(head).getByRole("button", { name: "Take on" }));
    await user.click(within(head).getByRole("button", { name: "Dismiss all 14 things" }));
    expect(onStartThread).toHaveBeenCalledExactlyOnceWith("group:1");
    expect(onTakeOn).toHaveBeenCalledExactlyOnceWith("group:1");
    expect(onDismiss).toHaveBeenCalledExactlyOnceWith("group:1");
    expect(onPick).not.toHaveBeenCalled();

    await user.click(within(head).getByText("Retry a failed card payment"));
    await user.keyboard("{Meta>}");
    await user.click(within(head).getByText("Retry a failed card payment"));
    expect(onPick.mock.calls).toEqual([
      ["group:1", { shiftKey: false, metaKey: false, ctrlKey: false }],
      ["group:1", { shiftKey: false, metaKey: true, ctrlKey: false }],
    ]);
  });

  it("sets level-2 group ARIA position on member InboxRow and wires InboxGroupMore", async () => {
    const memberView = render(
      <InboxRow
        view={buildInboxRowView("m")}
        plugins={TEST_PLUGINS}
        position={9}
        size={40}
        current={false}
        selected={false}
        actions={buildInboxRowActions()}
        member={{ position: 3, of: 5, isQuiet: false, isLast: false }}
      />,
    );
    const memberRow = screen.getByRole("treeitem");
    expect(memberRow.getAttribute("aria-level")).toBe("2");
    expect(memberRow.getAttribute("aria-posinset")).toBe("3");
    expect(memberRow.getAttribute("aria-setsize")).toBe("5");
    memberView.unmount();

    const onShowMore = vi.fn();
    render(
      <InboxGroupMore
        lineKey="group:1:more"
        hiddenCount={9}
        unloadedCount={4}
        isCurrent={false}
        onShowMore={onShowMore}
      />,
    );
    const line = screen.getByRole("treeitem", { name: "Show 9 more in this group" });
    expect(line.getAttribute("aria-level")).toBe("2");
    expect(screen.getByText("· 4 not loaded yet")).toBeTruthy();
    await userEvent.click(line);
    expect(onShowMore).toHaveBeenCalledExactlyOnceWith("group:1:more");
  });
});
