import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { InboxPaneFooter } from "./inbox-pane-footer";

const renderFooter = (props: Partial<Parameters<typeof InboxPaneFooter>[0]> = {}) => {
  const calls = {
    onStartThread: vi.fn(),
    onTakeOn: vi.fn(),
    onHandOff: vi.fn(),
    onLink: vi.fn(),
    onDismiss: vi.fn(),
  };
  const view = render(
    <InboxPaneFooter
      isOnTask={false}
      handOff={{ kind: "one", name: "Review PR", faceSeed: "review-pr" }}
      isHandMenuOpen={false}
      {...calls}
      {...props}
    />,
  );
  return { ...calls, unmount: view.unmount };
};

describe("InboxPaneFooter", () => {
  it("wires all 5 actions with shortcut metadata and omits Thread/Take on when already on a Task", async () => {
    const calls = renderFooter();
    expect(
      screen
        .getByRole("button", { name: "Link to another thing" })
        .getAttribute("aria-keyshortcuts"),
    ).toBe("L");
    expect(screen.getByRole("button", { name: "Dismiss" }).getAttribute("aria-keyshortcuts")).toBe(
      "E",
    );

    await userEvent.click(screen.getByRole("button", { name: "Start a thread" }));
    await userEvent.click(screen.getByRole("button", { name: "Take on" }));
    await userEvent.click(screen.getByRole("button", { name: "Hand to Review PR" }));
    await userEvent.click(screen.getByRole("button", { name: "Link to another thing" }));
    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(calls.onStartThread).toHaveBeenCalledOnce();
    expect(calls.onTakeOn).toHaveBeenCalledOnce();
    expect(calls.onHandOff).toHaveBeenCalledOnce();
    expect(calls.onLink).toHaveBeenCalledOnce();
    expect(calls.onDismiss).toHaveBeenCalledOnce();
    calls.unmount();

    renderFooter({ isOnTask: true });
    expect(screen.queryByRole("button", { name: "Start a thread" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Take on" })).toBeNull();
    expect(screen.getByRole("button", { name: "Hand to Review PR" })).toBeTruthy();
  });

  it("renders single workflow button, multi-workflow menu button with aria-haspopup/expanded, or none", () => {
    const one = renderFooter();
    expect(
      screen.getByRole("button", { name: "Hand to Review PR" }).getAttribute("aria-haspopup"),
    ).toBeNull();
    one.unmount();

    const several = renderFooter({
      handOff: { kind: "several", faceSeeds: ["a", "b", "c", "d"] },
      isHandMenuOpen: true,
    });
    const hand = screen.getByRole("button", { name: "Hand to…" });
    expect(hand.getAttribute("aria-haspopup")).toBe("menu");
    expect(hand.getAttribute("aria-expanded")).toBe("true");
    several.unmount();

    renderFooter({ handOff: null });
    expect(screen.queryByRole("button", { name: /Hand to/ })).toBeNull();
  });
});
