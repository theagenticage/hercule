import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SettingTextRow } from "./setting-text-row";

const renderRow = (error: string | null = null) => {
  const onCommit = vi.fn<(text: string) => void>();
  const onEditStart = vi.fn<() => void>();
  const view = render(
    <SettingTextRow
      label="Persona"
      hint="Instructions added to every session."
      value="Be brief."
      error={error}
      onCommit={onCommit}
      onEditStart={onEditStart}
      platform="mac"
    />,
  );
  return {
    onCommit,
    onEditStart,
    unmount: view.unmount,
    area: screen.getByRole("textbox", { name: "Persona" }),
  };
};

describe("SettingTextRow", () => {
  it("commits on blur only when changed, supports Enter newline vs Cmd+Enter commit, and reverts on Esc", async () => {
    const first = renderRow();
    await userEvent.click(first.area);
    await userEvent.tab();
    expect(first.onCommit).not.toHaveBeenCalled();

    await userEvent.type(first.area, " Be kind.{Escape}");
    expect(first.area).toHaveProperty("value", "Be brief.");
    await userEvent.tab();
    expect(first.onCommit).not.toHaveBeenCalled();

    await userEvent.type(first.area, "{Enter}Be kind.");
    expect(first.onCommit).not.toHaveBeenCalled();
    await userEvent.keyboard("{Meta>}{Enter}{/Meta}");
    expect(first.onCommit).toHaveBeenCalledExactlyOnceWith("Be brief.\nBe kind.");
    expect(document.activeElement).not.toBe(first.area);
  });

  it("fires onEditStart once per edit and renders error alert", async () => {
    const { onEditStart, area } = renderRow("Could not save: The database is locked.");
    expect(screen.getByRole("alert").textContent).toBe("Could not save: The database is locked.");

    await userEvent.click(area);
    expect(onEditStart).not.toHaveBeenCalled();
    await userEvent.type(area, " Be kind.");
    expect(onEditStart).toHaveBeenCalledOnce();
    await userEvent.type(area, "{Escape} Be calm.");
    expect(onEditStart).toHaveBeenCalledTimes(2);
  });
});
