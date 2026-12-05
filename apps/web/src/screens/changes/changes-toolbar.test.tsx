/**
 * Tests the layout control of the Changes toolbar: two icon segments named by
 * their words, the one in use selected, a press picks the layout.
 */
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { LookControls } from "./changes-toolbar";

describe("LookControls", () => {
  it("names each layout segment and its tooltip, and selects the one in use", () => {
    render(
      <LookControls layout="stacked" wrap={false} onPickLayout={vi.fn()} onToggleWrap={vi.fn()} />,
    );
    const stacked = screen.getByRole("radio", { name: "Stacked" });
    const split = screen.getByRole("radio", { name: "Split" });
    expect(stacked.getAttribute("title")).toBe("Stacked");
    expect(split.getAttribute("title")).toBe("Split");
    expect(stacked.getAttribute("aria-checked")).toBe("true");
    expect(split.getAttribute("aria-checked")).toBe("false");
  });

  it("picks the layout of the segment pressed", async () => {
    const onPickLayout = vi.fn();
    render(
      <LookControls
        layout="stacked"
        wrap={false}
        onPickLayout={onPickLayout}
        onToggleWrap={vi.fn()}
      />,
    );
    await userEvent.setup().click(screen.getByRole("radio", { name: "Split" }));
    expect(onPickLayout).toHaveBeenCalledWith("split");
  });
});
