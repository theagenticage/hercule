import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { InboxSelectionHead, InboxSelectionPane } from "./inbox-selection-pane";
import { TEST_PLUGINS } from "./inbox-row.testing";
import type { InboxRowView } from "@hercule/client-core/inbox";

const member = (ref: string, title: string): InboxRowView => ({
  ref,
  title,
  pluginId: "github",
  time: { kind: "none" },
  reason: { who: "Mei", rest: "asked for your review", more: 0, quiet: false },
  identifier: `#${ref}`,
  label: `${title}. Mei asked for your review`,
  handOff: null,
  isOnTask: false,
});

const renderPane = (count: number, platform: "mac" | "linux" = "mac") => {
  const callbacks = {
    onWalk: vi.fn(),
    onStartThread: vi.fn(),
    onTakeOn: vi.fn(),
    onLink: vi.fn(),
    onDismiss: vi.fn(),
  };
  const members = Array.from({ length: count }, (_, index) =>
    member(String(index + 1), `Thing ${String(index + 1)}`),
  );
  const view = render(
    <InboxSelectionPane
      members={members}
      plugins={TEST_PLUGINS}
      platform={platform}
      {...callbacks}
    />,
  );
  return { ...callbacks, unmount: view.unmount };
};

describe("InboxSelectionPane", () => {
  it("renders count heading, platform hint, head sources, and walks to a member on click", async () => {
    const single = renderPane(1);
    expect(screen.getByRole("heading", { name: "1 thing selected" })).toBeTruthy();
    single.unmount();

    const { onWalk } = renderPane(2, "linux");
    expect(screen.getByRole("heading", { name: "2 things selected" })).toBeTruthy();
    expect(screen.getByText(/^X or Ctrl-click adds and removes/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: /Thing 2/ }));
    expect(onWalk).toHaveBeenCalledWith("2");

    render(<InboxSelectionHead sourceNames={["GitHub", "Linear"]} />);
    expect(screen.getByText("Selected · GitHub, Linear")).toBeTruthy();
  });

  it("wires footer Thread, Take on, Link, and Dismiss actions without hand-off", async () => {
    const { onStartThread, onTakeOn, onLink, onDismiss } = renderPane(2);
    const footer = screen.getByRole("contentinfo");
    expect(within(footer).getAllByRole("button")).toHaveLength(4);

    await userEvent.click(within(footer).getByRole("button", { name: "Start a thread on all 2" }));
    await userEvent.click(within(footer).getByRole("button", { name: "Take on" }));
    await userEvent.click(within(footer).getByRole("button", { name: "Link all 2" }));
    await userEvent.click(within(footer).getByRole("button", { name: "Dismiss all 2" }));
    expect(onStartThread).toHaveBeenCalledOnce();
    expect(onTakeOn).toHaveBeenCalledOnce();
    expect(onLink).toHaveBeenCalledOnce();
    expect(onDismiss).toHaveBeenCalledOnce();
  });
});
