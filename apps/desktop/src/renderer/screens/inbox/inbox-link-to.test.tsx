import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { InboxLinkTo, type InboxLinkToResult } from "./inbox-link-to";

const RESULTS: readonly InboxLinkToResult[] = [
  { ref: "linear:issue:1", identifier: "SHOP-150", title: "Slot cache", source: "linear" },
  { ref: "github:pr:2", identifier: "#6251", title: "Order schema", source: "github" },
  { ref: "slack:thread:3", identifier: "T-3", title: "Who owns the alert", source: "slack" },
];

const renderLinkTo = (
  options: { results?: readonly InboxLinkToResult[]; highlighted?: number } = {},
) => {
  const calls = {
    onQueryChange: vi.fn<(query: string) => void>(),
    onHighlightChange: vi.fn<(index: number) => void>(),
    onPick: vi.fn<(ref: string) => void>(),
    onClose: vi.fn<() => void>(),
  };
  const row = document.createElement("div");
  row.tabIndex = 0;
  document.body.append(row);
  row.focus();
  const view = render(
    <InboxLinkTo
      anchor={row}
      fromLabel="#6213"
      query=""
      results={options.results ?? RESULTS}
      highlighted={options.highlighted ?? 0}
      plugins={[]}
      {...calls}
    />,
  );
  return { ...calls, row, view };
};

describe("InboxLinkTo", () => {
  it("exposes combobox/listbox ARIA with live status count, updates query on type, and clears activedescendant when empty", async () => {
    const { onQueryChange, view, row } = renderLinkTo({ highlighted: 1 });
    const field = screen.getByRole("combobox", {
      name: "Search for a thing to link #6213 to",
      hidden: true,
    });
    expect(field.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(field);
    const options = screen.getAllByRole("option", { hidden: true });
    expect(options.map((o) => o.getAttribute("aria-selected"))).toEqual(["false", "true", "false"]);
    expect(field.getAttribute("aria-activedescendant")).toBe(options[1]?.id);
    expect(screen.getByRole("status", { hidden: true }).textContent).toBe("3 things to link to.");

    await userEvent.keyboard("s");
    expect(onQueryChange).toHaveBeenCalledWith("s");

    view.rerender(
      <InboxLinkTo
        anchor={row}
        fromLabel="#6213"
        query="zzz"
        results={[]}
        highlighted={0}
        plugins={[]}
        onQueryChange={vi.fn()}
        onHighlightChange={vi.fn()}
        onPick={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByRole("status", { hidden: true }).textContent).toBe("Nothing matches.");
    expect(field.hasAttribute("aria-activedescendant")).toBe(false);
    row.remove();
  });

  it("wraps arrow navigation, picks via Enter/click (noop when empty), and closes on Esc restoring focus without leaking keys", async () => {
    const { onHighlightChange, onPick, onClose, row, view } = renderLinkTo({ highlighted: 2 });
    const reached = vi.fn();
    document.body.addEventListener("keydown", reached);

    await userEvent.keyboard("{ArrowDown}");
    expect(onHighlightChange).toHaveBeenLastCalledWith(0);
    await userEvent.keyboard("{ArrowUp}");
    expect(onHighlightChange).toHaveBeenLastCalledWith(1);

    await userEvent.keyboard("{Enter}");
    expect(onPick).toHaveBeenLastCalledWith("slack:thread:3");

    await userEvent.keyboard("{Escape}");
    document.body.removeEventListener("keydown", reached);
    expect(onClose).toHaveBeenCalledOnce();
    expect(reached).not.toHaveBeenCalled();

    await userEvent.click(screen.getAllByRole("option", { hidden: true })[1] as HTMLElement);
    expect(onPick).toHaveBeenLastCalledWith("github:pr:2");

    view.unmount();
    expect(document.activeElement).toBe(row);
    row.remove();

    const empty = renderLinkTo({ results: [] });
    await userEvent.keyboard("{Enter}");
    expect(empty.onPick).not.toHaveBeenCalled();
    empty.row.remove();
  });
});
