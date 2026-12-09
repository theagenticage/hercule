import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { InboxClause } from "@hercule/contract";
import { InboxNarrowMenu, type NarrowFacet } from "./inbox-narrow-menu";

const FACETS: NarrowFacet[] = [
  {
    source: "linear",
    sourceName: "Linear",
    connectionId: "conn-linear",
    key: "project",
    label: "Project",
    values: [
      { value: "proj-1", label: "Checkout revamp", count: 4 },
      { value: "proj-2", label: "Mobile 3.0", count: 1 },
    ],
  },
  {
    source: "linear",
    sourceName: "Linear",
    connectionId: "conn-linear",
    key: "team",
    label: "Team",
    values: [{ value: "Payments", label: "Payments", count: 6 }],
  },
  {
    source: "sentry",
    sourceName: "Sentry",
    key: "level",
    label: "Level",
    values: [{ value: "error", label: "error", count: 1200 }],
  },
];

const renderMenu = () => {
  const onPick = vi.fn<(clause: InboxClause) => void>();
  const onClose = vi.fn<() => void>();
  const anchor = document.createElement("button");
  document.body.append(anchor);
  const { unmount } = render(
    <InboxNarrowMenu
      facets={FACETS}
      plugins={[]}
      anchor={anchor}
      onPick={onPick}
      onClose={onClose}
    />,
  );
  return { onPick, onClose, anchor, unmount };
};

describe("InboxNarrowMenu", () => {
  it("groups facets by source, drills into values and back, and picks clauses with or without connectionId", async () => {
    const user = userEvent.setup();
    const { onPick, unmount, anchor } = renderMenu();
    const linear = screen.getByRole("group", { name: "Linear", hidden: true });
    expect(
      within(linear)
        .getAllByRole("menuitem", { hidden: true })
        .map((i) => i.textContent),
    ).toEqual(["Project", "Team"]);

    await user.click(screen.getByRole("menuitem", { name: "Linear project", hidden: true }));
    expect(screen.getAllByRole("menuitem", { hidden: true }).map((i) => i.textContent)).toEqual([
      "Linear project",
      "Checkout revamp4",
      "Mobile 3.01",
    ]);
    await user.click(screen.getByRole("menuitem", { name: /Checkout revamp/, hidden: true }));
    expect(onPick).toHaveBeenLastCalledWith({
      key: "project",
      op: "is",
      value: "proj-1",
      source: "linear",
      connectionId: "conn-linear",
    });

    // Back to root and pick a source without connectionId.
    await user.click(screen.getByRole("menuitem", { name: "Linear project", hidden: true }));
    await user.click(screen.getByRole("menuitem", { name: "Sentry level", hidden: true }));
    await user.click(screen.getByRole("menuitem", { name: /error/, hidden: true }));
    expect(onPick).toHaveBeenLastCalledWith({
      key: "level",
      op: "is",
      value: "error",
      source: "sentry",
    });
    unmount();
    anchor.remove();
  });

  it("handles keyboard focus, arrow wrapping, Enter drill-in, and closes on Esc/Tab/outside click restoring focus", async () => {
    const user = userEvent.setup();
    const keysSeenByPage = vi.fn();
    document.addEventListener("keydown", keysSeenByPage);
    const { onClose, anchor, unmount } = renderMenu();

    expect(document.activeElement).toBe(
      screen.getByRole("menuitem", { name: "Linear project", hidden: true }),
    );
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(
      screen.getByRole("menuitem", { name: "Linear team", hidden: true }),
    );
    await user.keyboard("{ArrowUp}{ArrowUp}{Enter}");
    expect(document.activeElement).toBe(
      screen.getByRole("menuitem", { name: "Sentry level", hidden: true }),
    );

    await user.keyboard("{Escape}");
    await user.keyboard("{Tab}");
    await user.click(document.body);
    expect(onClose).toHaveBeenCalledTimes(3);
    expect(keysSeenByPage).not.toHaveBeenCalled();

    unmount();
    expect(document.activeElement).toBe(anchor);
    document.removeEventListener("keydown", keysSeenByPage);
    anchor.remove();
  });
});
