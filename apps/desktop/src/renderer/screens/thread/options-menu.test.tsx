/**
 * Tests the model options menu's content: the header, one row of choices per
 * option with the one in use pressed, and the value each choice picks.
 */
import { describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ModelOption } from "@hercule/contract";
import { EFFORT_OPTION } from "../../app/testing";
import { OptionsMenu } from "./options-menu";

/** An off/on option, whose pick the harness expects as a boolean. */
const FAST_MODE: ModelOption = {
  id: "fastMode",
  label: "Fast mode",
  kind: "boolean",
  default: false,
};

/** Returns each choice of the option labelled `label`, and whether it is pressed. */
const readChoices = (label: string): readonly (readonly [string, string | null])[] =>
  within(screen.getByRole("group", { name: label }))
    .getAllByRole("button")
    .map((button) => [button.textContent, button.getAttribute("aria-pressed")]);

describe("the model options menu", () => {
  it("shows the model name when given, presses active or default values, and emits string and boolean picks", async () => {
    const user = userEvent.setup();
    const onPick = vi.fn<(id: string, value: string | boolean) => void>();
    const { rerender } = render(
      <OptionsMenu
        descriptors={[EFFORT_OPTION, FAST_MODE]}
        selected={{ effort: "high" }}
        modelName="Claude Sonnet 5"
        onPick={onPick}
      />,
    );

    expect(screen.getByText("Claude Sonnet 5")).toBeTruthy();
    expect(readChoices("Reasoning effort")).toEqual([
      ["Low", "false"],
      ["Medium", "false"],
      ["High", "true"],
    ]);
    expect(readChoices("Fast mode")).toEqual([
      ["off", "true"],
      ["on", "false"],
    ]);

    await user.click(screen.getByRole("button", { name: "Low" }));
    await user.click(screen.getByRole("button", { name: "on" }));
    await user.click(screen.getByRole("button", { name: "off" }));

    expect(onPick.mock.calls).toEqual([
      ["effort", "low"],
      ["fastMode", true],
      ["fastMode", false],
    ]);

    rerender(
      <OptionsMenu
        descriptors={[EFFORT_OPTION, FAST_MODE]}
        selected={{ effort: "high" }}
        modelName={null}
        onPick={onPick}
      />,
    );
    expect(screen.queryByText("Claude Sonnet 5")).toBeNull();
  });
});
