import { createRef } from "react";
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { InboxEmpty, InboxFailingSource, InboxOfflinePill, InboxReadFailed } from "./inbox-states";
import { InboxSelectionBar } from "./inbox-selection-bar";

describe("InboxEmpty", () => {
  it("wires action buttons for nobody-waits, nothing-matches (with conditional Search Everything), and new-waiting", async () => {
    const onOpenUpdates = vi.fn();
    const { rerender } = render(
      <InboxEmpty
        isRising={false}
        state={{ kind: "nobody-waits", updatesCount: 26, onOpenUpdates }}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Updates" }));
    expect(onOpenUpdates).toHaveBeenCalledOnce();

    const onClearSearch = vi.fn();
    const onSearchEverything = vi.fn();
    rerender(
      <InboxEmpty
        isRising={false}
        state={{
          kind: "nothing-matches",
          scopeTitle: "Mine",
          tokens: ["team:payments"],
          text: "checkout",
          widerCount: 0,
          onSearchEverything,
          onClearSearch,
        }}
      />,
    );
    expect(screen.queryByRole("button", { name: /Search Everything/ })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: /Clear the search/ }));
    expect(onClearSearch).toHaveBeenCalledOnce();

    rerender(
      <InboxEmpty
        isRising={false}
        state={{
          kind: "nothing-matches",
          scopeTitle: "Mine",
          tokens: [],
          text: "kestrel",
          widerCount: 3,
          onSearchEverything,
          onClearSearch,
        }}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: /Search Everything · 3/ }));
    expect(onSearchEverything).toHaveBeenCalledOnce();

    const onShowNew = vi.fn();
    rerender(<InboxEmpty isRising={false} state={{ kind: "new-waiting", count: 2, onShowNew }} />);
    await userEvent.click(screen.getByRole("button", { name: /Show what is new/ }));
    expect(onShowNew).toHaveBeenCalledOnce();
  });

  it("retains focus on the heading ref across state updates", () => {
    const headingRef = createRef<HTMLHeadingElement>();
    const { rerender } = render(
      <InboxEmpty
        isRising={false}
        state={{ kind: "nothing-in-list", title: "Mine" }}
        headingRef={headingRef}
      />,
    );
    headingRef.current?.focus();
    expect(document.activeElement).toBe(headingRef.current);

    rerender(
      <InboxEmpty
        isRising={false}
        state={{ kind: "nothing-in-list", title: "Updates" }}
        headingRef={headingRef}
      />,
    );
    expect(document.activeElement).toBe(headingRef.current);
    expect(headingRef.current?.textContent).toBe("Nothing in Updates");
  });
});

describe("Inbox status & selection bars", () => {
  it("counts and clears selection, and becomes inert while retaining last count at zero", async () => {
    const onClear = vi.fn();
    const { rerender } = render(<InboxSelectionBar count={3} onClear={onClear} />);
    expect(screen.getByRole("group", { name: "Selection" }).textContent).toBe("3 selected");
    await userEvent.click(screen.getByRole("button", { name: "Clear the selection" }));
    expect(onClear).toHaveBeenCalledOnce();

    rerender(<InboxSelectionBar count={0} onClear={onClear} />);
    const bar = document.querySelector(".ib-selbar");
    expect(bar?.hasAttribute("inert")).toBe(true);
    expect(bar?.textContent).toBe("3 selected");
  });

  it("renders offline pill, failing source with Connections callback, and read failure with Try again", async () => {
    const onOpenConnections = vi.fn();
    const onTryAgain = vi.fn();
    render(
      <>
        <InboxOfflinePill sinceLabel="09:12" />
        <InboxFailingSource
          sourceName="GitHub"
          changedLabel="08:40"
          onOpenConnections={onOpenConnections}
        />
        <InboxReadFailed reason="The controller did not answer." onTryAgain={onTryAgain} />
      </>,
    );

    expect(screen.getByText("Offline · 09:12")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Connections" }));
    expect(onOpenConnections).toHaveBeenCalledOnce();

    expect(screen.getByRole("alert").textContent).toContain("The controller did not answer.");
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onTryAgain).toHaveBeenCalledOnce();
  });
});
