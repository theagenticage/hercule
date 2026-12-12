import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { InboxLinkTo, type InboxLinkToFailure, type InboxLinkToResult } from "./inbox-link-to";

const RESULTS: readonly InboxLinkToResult[] = [
  { ref: "linear:issue:1", identifier: "SHOP-150", title: "Slot cache", source: "linear" },
  { ref: "github:pr:2", identifier: "#6251", title: "Order schema", source: "github" },
  { ref: "slack:thread:3", identifier: "T-3", title: "Who owns the alert", source: "slack" },
];

const renderLinkTo = (
  options: {
    results?: readonly InboxLinkToResult[];
    highlighted?: number;
    searching?: boolean;
    failure?: InboxLinkToFailure;
  } = {},
) => {
  const calls = {
    onQueryChange: vi.fn<(query: string) => void>(),
    onHighlightChange: vi.fn<(index: number) => void>(),
    onPick: vi.fn<(ref: string) => void>(),
    onRetry: vi.fn<() => void>(),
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
      searching={options.searching ?? false}
      failure={options.failure ?? null}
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
        searching={false}
        failure={null}
        onQueryChange={vi.fn()}
        onHighlightChange={vi.fn()}
        onPick={vi.fn()}
        onRetry={vi.fn()}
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

  it("while the search has not answered, lists nothing and neither shows nor speaks Nothing matches", () => {
    const { row } = renderLinkTo({ results: [], searching: true });
    expect(screen.queryByText("Nothing matches.")).toBeNull();
    expect(screen.getByRole("status", { hidden: true }).textContent).toBe("");
    row.remove();
  });

  it("says why a failed search failed, offers Try again from the field and the button, and shows no empty state", async () => {
    const failure = { reason: "Unknown mode find.", retrying: false };
    const { onRetry, onPick, onClose, row, view } = renderLinkTo({ results: [], failure });
    const field = screen.getByRole("combobox", { hidden: true });
    expect(screen.getByRole("alert", { hidden: true }).textContent).toContain(
      "Could not search the Inbox: Unknown mode find.",
    );
    expect(screen.queryByText("Nothing matches.")).toBeNull();
    expect(screen.queryAllByRole("option", { hidden: true })).toHaveLength(0);
    expect(screen.getByRole("status", { hidden: true }).textContent).toBe("");

    await userEvent.keyboard("{Enter}");
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onPick).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(field);

    const tryAgain = screen.getByRole("button", { name: "Try again", hidden: true });
    // jsdom draws the popover hidden, so Tab skips its button: focus it as Tab would.
    tryAgain.focus();
    await userEvent.keyboard(" ");
    expect(onRetry).toHaveBeenCalledTimes(2);
    expect(document.activeElement).toBe(field);
    tryAgain.focus();
    await userEvent.keyboard("{Enter}");
    expect(onRetry).toHaveBeenCalledTimes(3);
    expect(document.activeElement).toBe(field);
    await userEvent.click(tryAgain);
    expect(onRetry).toHaveBeenCalledTimes(4);
    expect(document.activeElement).toBe(field);

    const rerender = (next: InboxLinkToFailure | null): void => {
      view.rerender(
        <InboxLinkTo
          anchor={row}
          fromLabel="#6213"
          query=""
          results={[]}
          highlighted={0}
          plugins={[]}
          searching={false}
          failure={next}
          onQueryChange={vi.fn()}
          onHighlightChange={vi.fn()}
          onPick={onPick}
          onRetry={onRetry}
          onClose={onClose}
        />,
      );
    };
    rerender({ ...failure, retrying: true });
    const retrying = screen.getByRole("button", { name: "Trying again…", hidden: true });
    expect(retrying.getAttribute("aria-disabled")).toBe("true");
    await userEvent.keyboard("{Enter}");
    await userEvent.click(retrying);
    expect(onRetry).toHaveBeenCalledTimes(4);
    expect(document.activeElement).toBe(field);

    // The read that was tried again answered: the button goes, the focus stays in the field.
    rerender(null);
    expect(screen.queryByRole("button", { hidden: true })).toBeNull();
    expect(document.activeElement).toBe(field);

    await userEvent.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledOnce();
    row.remove();
  });
});
