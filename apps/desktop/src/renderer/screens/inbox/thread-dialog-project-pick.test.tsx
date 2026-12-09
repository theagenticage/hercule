import { createRef } from "react";
import { describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  ProjectPick,
  type ProjectPickOption,
  type ProjectPickValue,
} from "./thread-dialog-project-pick";

const PROJECTS: readonly ProjectPickOption[] = [
  { id: "p1", name: "webshop", tint: "webshop", repositories: "storefront-web, platform-core" },
  { id: "p2", name: "payments-api", tint: "payments", repositories: "payments-api" },
];

const renderPick = (pick: ProjectPickValue, onPick = vi.fn()) => {
  const view = render(
    <ProjectPick
      pick={pick}
      reason="Chosen because #6244 is in storefront-web."
      projects={PROJECTS}
      onPick={onPick}
    />,
  );
  return { onPick, unmount: view.unmount };
};

const getMenu = (): HTMLElement => screen.getByRole("menu", { hidden: true });

describe("ProjectPick", () => {
  it("renders picked/none/unpicked states, marks active radio option, and calls onPick with id or null", async () => {
    const picked = renderPick({ kind: "project", projectId: "p1" });
    expect(screen.getByRole("button", { name: "Project webshop" })).toBeTruthy();
    const items = within(getMenu()).getAllByRole("menuitemradio", { hidden: true });
    expect(items.map((item) => item.getAttribute("aria-checked"))).toEqual([
      "true",
      "false",
      "false",
    ]);

    await userEvent.click(
      within(getMenu()).getByRole("menuitemradio", { name: /payments-api/, hidden: true }),
    );
    expect(picked.onPick).toHaveBeenLastCalledWith("p2");

    await userEvent.click(
      within(getMenu()).getByRole("menuitemradio", { name: /No project/, hidden: true }),
    );
    expect(picked.onPick).toHaveBeenLastCalledWith(null);
    picked.unmount();

    const none = renderPick({ kind: "none" });
    expect(screen.getByRole("button", { name: "No project" })).toBeTruthy();
    none.unmount();
  });

  it("opens its menu via openMenuRef", () => {
    const openMenuRef = createRef<() => void>();
    const showPopover = vi.fn();
    render(
      <ProjectPick
        pick={{ kind: "unpicked" }}
        reason="Nothing here points at a repository."
        projects={PROJECTS}
        openMenuRef={openMenuRef}
        onPick={vi.fn()}
      />,
    );
    screen.getByRole("button", { name: "Choose a project" }).addEventListener("click", showPopover);
    openMenuRef.current?.();
    expect(showPopover).toHaveBeenCalledOnce();
  });
});
