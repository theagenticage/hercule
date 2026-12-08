import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { InboxRowView } from "@hercule/client-core/inbox";
import { InboxRow } from "./inbox-row";
import { buildInboxRowActions, buildInboxRowView, TEST_PLUGINS } from "./inbox-row.testing";

const renderRow = (
  overrides: Partial<InboxRowView> = {},
  state: { readonly current?: boolean; readonly selected?: boolean } = {},
) => {
  const actions = buildInboxRowActions();
  const view = render(
    <InboxRow
      view={buildInboxRowView("a", overrides)}
      plugins={TEST_PLUGINS}
      position={2}
      size={5}
      current={state.current ?? false}
      selected={state.selected ?? false}
      actions={actions}
    />,
  );
  return { actions, row: screen.getByRole("treeitem"), unmount: view.unmount };
};

describe("InboxRow", () => {
  it("exposes treeitem ARIA and roving tabIndex, passes Shift modifier on click, and toggles selection via tick", async () => {
    const user = userEvent.setup();
    const active = renderRow({}, { current: true, selected: true });
    expect(active.row.getAttribute("aria-level")).toBe("1");
    expect(active.row.getAttribute("aria-posinset")).toBe("2");
    expect(active.row.getAttribute("aria-setsize")).toBe("5");
    expect(active.row.getAttribute("aria-selected")).toBe("true");
    expect(active.row.getAttribute("aria-label")).toBe("Title of a. Mei asked for your review");
    expect(active.row.tabIndex).toBe(0);
    expect(screen.getByRole("button", { name: "Unselect" })).toBeTruthy();
    active.unmount();

    const idle = renderRow();
    expect(idle.row.tabIndex).toBe(-1);
    expect(idle.row.getAttribute("aria-selected")).toBe("false");
    await user.click(screen.getByRole("button", { name: "Select" }));
    await user.click(idle.row);
    await user.keyboard("{Shift>}");
    await user.click(idle.row);
    expect(idle.actions.calls).toEqual([
      ["toggle", "a"],
      ["pick", "a"],
      ["pick-shift", "a"],
    ]);
  });

  it("wires hover actions, swaps to View task when on a Task, and renders no buttons when actions is null", async () => {
    const user = userEvent.setup();
    const open = renderRow({
      handOff: { kind: "one", name: "Agent review", faceSeed: "agent-review" },
    });
    await user.click(screen.getByRole("button", { name: "Start a thread" }));
    await user.click(screen.getByRole("button", { name: "Take on" }));
    await user.click(screen.getByRole("button", { name: "Hand to Agent review" }));
    await user.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(open.actions.calls).toEqual([
      ["start", "a"],
      ["take", "a"],
      ["hand", "a"],
      ["dismiss", "a"],
    ]);
    open.unmount();

    const onTask = renderRow({
      isOnTask: true,
      handOff: { kind: "one", name: "Agent review", faceSeed: "agent-review" },
    });
    expect(screen.queryByRole("button", { name: "Start a thread" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Take on" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Hand to/ })).toBeNull();
    await user.click(screen.getByRole("button", { name: "View task" }));
    expect(onTask.actions.calls).toEqual([["goto", "a"]]);
    onTask.unmount();

    render(
      <InboxRow
        view={buildInboxRowView("a")}
        plugins={TEST_PLUGINS}
        position={1}
        size={1}
        current={false}
        selected={false}
        actions={null}
      />,
    );
    expect(screen.queryAllByRole("button")).toHaveLength(0);
  });

  it("renders multi-workflow Hand to… capped at 3 faces, omits hand-off when null, and shows task time mark", () => {
    const multi = renderRow({
      time: { kind: "task", faceSeed: "review", words: "Review PR running" },
      handOff: { kind: "several", faceSeeds: ["a", "b", "c", "d"] },
    });
    const button = screen.getByRole("button", { name: "Hand to…" });
    expect(button.querySelectorAll("svg")).toHaveLength(3);
    expect(multi.row.querySelector('[title="Review PR running"] svg')).not.toBeNull();
    multi.unmount();

    renderRow({ handOff: null });
    expect(screen.queryByRole("button", { name: /Hand to/ })).toBeNull();
  });
});
