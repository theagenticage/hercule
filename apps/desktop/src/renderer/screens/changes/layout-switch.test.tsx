/**
 * Tests the layout switch: two icon buttons that are named by their words,
 * the pressed one is `layout`, and a press picks the layout.
 */
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { LayoutSwitch } from "./layout-switch";

describe("LayoutSwitch", () => {
  it("names each segment and its tooltip, and presses the one in use", () => {
    render(<LayoutSwitch layout="split" onPick={vi.fn()} />);
    const group = screen.getByRole("group", { name: "Layout" });
    const stacked = screen.getByRole("button", { name: "Stacked" });
    const split = screen.getByRole("button", { name: "Split" });
    expect(group.contains(stacked) && group.contains(split)).toBe(true);
    expect(stacked.getAttribute("title")).toBe("Stacked");
    expect(split.getAttribute("title")).toBe("Split");
    expect(stacked.getAttribute("aria-pressed")).toBe("false");
    expect(split.getAttribute("aria-pressed")).toBe("true");
  });

  it("picks the layout of the segment pressed", async () => {
    const onPick = vi.fn();
    render(<LayoutSwitch layout="split" onPick={onPick} />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Stacked" }));
    expect(onPick).toHaveBeenCalledWith("stacked");
  });
});
