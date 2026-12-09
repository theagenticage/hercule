import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HarnessChoiceList, type HarnessChoice } from "./harness-choice-list";

const CHOICES: ReadonlyArray<HarnessChoice> = [
  {
    harnessId: "claude-code/claude-code",
    name: "Claude Code",
    mark: null,
    unavailableReason: null,
  },
  { harnessId: "pi/pi", name: "pi", mark: null, unavailableReason: null },
  {
    harnessId: "codex/codex",
    name: "Codex",
    mark: null,
    unavailableReason: "Anthropic allows a Claude subscription only in Claude Code and pi",
  },
];

describe("HarnessChoiceList", () => {
  it("picks an available harness, disables an unavailable one with aria-describedby, and swaps hint for error", async () => {
    const onPick = vi.fn();
    const { rerender } = render(
      <HarnessChoiceList
        choices={CHOICES}
        selectedId="claude-code/claude-code"
        onPick={onPick}
        error={null}
      />,
    );

    expect(screen.getByRole<HTMLInputElement>("radio", { name: "Claude Code" }).checked).toBe(true);
    expect(screen.getByText(/Every profile runs this account/)).toBeTruthy();

    const codex = screen.getByRole<HTMLInputElement>("radio", { name: "Codex" });
    const reason = screen.getByText(
      "Anthropic allows a Claude subscription only in Claude Code and pi",
    );
    expect(codex.disabled).toBe(true);
    expect(codex.getAttribute("aria-describedby")).toBe(reason.id);
    await userEvent.click(codex);
    expect(onPick).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("radio", { name: "pi" }));
    expect(onPick).toHaveBeenCalledExactlyOnceWith("pi/pi");

    rerender(
      <HarnessChoiceList
        choices={CHOICES}
        selectedId="pi/pi"
        onPick={onPick}
        error="Could not save: pi is on no machine"
      />,
    );
    expect(screen.getByRole("alert").textContent).toBe("Could not save: pi is on no machine");
    expect(screen.queryByText(/Every profile runs this account/)).toBeNull();
  });
});
