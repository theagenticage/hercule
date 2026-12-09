import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { JSX } from "react";
import { usePopoverMenu } from "../use-popover-menu";
import { MenuPick, ToolMenu } from "./tool-menu";

function TestMenu({ onPick }: { readonly onPick: (name: string) => void }): JSX.Element {
  const { menuProps, buildItemProps } = usePopoverMenu();
  return (
    <ToolMenu menuProps={menuProps} label="Filter" edge="start">
      <MenuPick
        itemProps={buildItemProps("project", { checked: true })}
        kind="choice"
        name="Project"
        isOn
        onPick={() => {
          onPick("Project");
        }}
      />
      <MenuPick
        itemProps={buildItemProps("failed", { checked: false })}
        kind="toggle"
        name="Failed"
        isOn={false}
        count={3}
        onPick={() => {
          onPick("Failed");
        }}
      />
    </ToolMenu>
  );
}

describe("MenuPick", () => {
  it("exposes radio and checkbox roles with aria-checked and invokes onPick", async () => {
    const onPick = vi.fn();
    render(<TestMenu onPick={onPick} />);

    const choice = screen.getByRole("menuitemradio", { name: "Project", hidden: true });
    expect(choice.getAttribute("aria-checked")).toBe("true");
    const value = screen.getByRole("menuitemcheckbox", { name: /Failed/, hidden: true });
    expect(value.getAttribute("aria-checked")).toBe("false");

    await userEvent.click(value);
    expect(onPick).toHaveBeenCalledExactlyOnceWith("Failed");
  });
});
