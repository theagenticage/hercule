/**
 * Tests the access-mode menu: it lists the modes with their meaning, checks
 * the current one, hands a picked mode to `onPick`, and greys out a mode the
 * harness does not support so it cannot be picked.
 */
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AccessModeMenuItem } from "@hercule/client-core";
import type { AccessMode } from "@hercule/contract";
import { readMenuLines } from "../thread/testing";
import { AccessModeMenu } from "./access-mode-menu";

describe("the access-mode menu", () => {
  const ROWS: readonly AccessModeMenuItem[] = [
    {
      mode: "approval-required",
      label: "Approval required",
      meaning: "asks for every side-effecting action",
      unsupportedReason: null,
    },
    {
      mode: "auto",
      label: "Auto",
      meaning: "lets a harness-side reviewer judge routine actions",
      unsupportedReason: "not supported by Claude Code\u00a0· runs as Approval required",
    },
  ];

  it("lists the modes with their meaning, and greys out a mode the harness lacks while still checking it as current", async () => {
    const onPick = vi.fn<(mode: AccessMode) => void>();
    render(<AccessModeMenu value="auto" rows={ROWS} onPick={onPick} />);

    expect(readMenuLines()).toEqual([
      ["Approval required" + "asks for every side-effecting action", false],
      [
        "Auto" +
          "lets a harness-side reviewer judge routine actions" +
          "not supported by Claude Code\u00a0· runs as Approval required",
        true,
      ],
    ]);
    expect(screen.queryByRole("button", { name: /harness-side reviewer/ })).toBeNull();
    await userEvent.click(screen.getByText("Auto"));
    await userEvent.click(screen.getByRole("button", { name: /side-effecting/ }));

    expect(onPick.mock.calls).toEqual([["approval-required"]]);
  });

  it("draws the reason above the rows when there is one, and no line otherwise", () => {
    const view = render(
      <AccessModeMenu
        value="approval-required"
        rows={ROWS}
        reason="Your default."
        onPick={vi.fn()}
      />,
    );
    expect(screen.getByText("Your default.")).toBeTruthy();
    view.rerender(<AccessModeMenu value="approval-required" rows={ROWS} onPick={vi.fn()} />);
    expect(document.querySelector(".pop-reason")).toBeNull();
  });
});
