/**
 * Tests Add to Work as the user types into it: Return creates the Task, Esc
 * steps back one thing at a time, and the sheet says where the Task lands.
 */
import { useEffect, useRef, type JSX, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AddTaskSheet, type AddTaskLane } from "./add-task-sheet";

const STOREFRONT: AddTaskLane = { id: "storefront", name: "Storefront", projectId: "storefront" };
const NO_PROJECT: AddTaskLane = { id: "no-project", name: "No project", projectId: null };

const renderSheet = (
  lane: AddTaskLane,
  {
    onCreate = vi.fn().mockResolvedValue(undefined),
    result = null as string | null,
    fromSource = null as ReactNode,
    onNewInitiative = vi.fn(),
  } = {},
) => {
  const onClose = vi.fn();
  const view = render(
    <AddTaskSheet
      lane={lane}
      onCreate={onCreate}
      onClose={onClose}
      onNewInitiative={onNewInitiative}
      result={result}
      fromSource={fromSource}
    />,
  );
  return {
    field: screen.getByRole<HTMLInputElement>("textbox", { name: "New Task" }),
    onCreate,
    onClose,
    onNewInitiative,
    unmount: view.unmount,
  };
};

describe("AddTaskSheet", () => {
  it("focuses title on open, describes Project/No-project/Initiative landing, renders status result, and opens New initiative", async () => {
    const user = userEvent.setup();
    const { field, onNewInitiative, unmount } = renderSheet(STOREFRONT, {
      result: "Added to Planned.",
    });

    expect(document.activeElement).toBe(field);
    expect(screen.getByText("Starts in Exploring, in Storefront.")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("Added to Planned.");
    await user.click(screen.getByRole("button", { name: "New initiative" }));
    expect(onNewInitiative).toHaveBeenCalledOnce();
    unmount();

    const noProj = renderSheet(NO_PROJECT);
    expect(screen.getByText("Starts in Exploring, with no project.")).toBeTruthy();
    noProj.unmount();

    renderSheet({
      id: "initiative:checkout",
      name: "Checkout rework",
      projectId: null,
      initiativeId: "i1",
    });
    expect(screen.getByText("Starts in Exploring, in Checkout rework.")).toBeTruthy();
  });

  it("ignores blank title, trims and clears on success, and keeps title on failure for retry", async () => {
    const user = userEvent.setup();
    const onCreate = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(undefined);
    const { field } = renderSheet(STOREFRONT, { onCreate });

    await user.type(field, "   {Enter}");
    expect(onCreate).not.toHaveBeenCalled();

    await user.clear(field);
    await user.type(field, "  Add a returns page  {Enter}");
    expect(onCreate).toHaveBeenCalledExactlyOnceWith("Add a returns page");
    expect(field.value).toBe("  Add a returns page  ");

    await user.keyboard("{Enter}");
    expect(onCreate).toHaveBeenCalledTimes(2);
    expect(field.value).toBe("");
  });

  it("clears the typed title on first Esc and closes the sheet on second Esc", async () => {
    const user = userEvent.setup();
    const { field, onClose } = renderSheet(STOREFRONT);

    await user.type(field, "Add a returns page");
    await user.keyboard("{Escape}");
    expect(field.value).toBe("");
    expect(onClose).not.toHaveBeenCalled();

    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("leaves focus to fromSource child and closes on Esc inside fromSource without clearing title", async () => {
    function Source(): JSX.Element {
      const searchRef = useRef<HTMLInputElement>(null);
      useEffect(() => {
        searchRef.current?.focus();
      }, []);
      return <input ref={searchRef} aria-label="Search" />;
    }
    const user = userEvent.setup();
    const { field, onClose } = renderSheet(STOREFRONT, { fromSource: <Source /> });

    const search = screen.getByRole("textbox", { name: "Search" });
    expect(document.activeElement).toBe(search);

    await user.type(field, "Add a returns page");
    await user.click(search);
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledOnce();
    expect(field.value).toBe("Add a returns page");
  });
});
