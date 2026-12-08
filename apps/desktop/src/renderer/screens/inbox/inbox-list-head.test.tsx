import { createRef } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { InboxListHead } from "./inbox-list-head";
import { TEST_PLUGINS } from "./inbox-row.testing";

const renderHead = (props: Partial<Parameters<typeof InboxListHead>[0]> = {}) => {
  const onShowNew = vi.fn();
  const onNarrow = vi.fn();
  const narrowRef = createRef<HTMLButtonElement>();
  const view = render(
    <InboxListHead
      title="Someone waits on me"
      plugins={TEST_PLUGINS}
      count={19}
      orderWords="Longest waiting first"
      newCount={0}
      empty={false}
      narrowOpen={false}
      narrowRef={narrowRef}
      onShowNew={onShowNew}
      onNarrow={onNarrow}
      {...props}
    />,
  );
  return { onShowNew, onNarrow, narrowRef, unmount: view.unmount };
};

describe("InboxListHead", () => {
  it("renders title/count/order, swaps order for N new pill, and wires Narrow button with aria-expanded and ref", async () => {
    const user = userEvent.setup();
    const base = renderHead({ count: 1204, account: "northwind" });
    expect(screen.getByRole("heading", { name: "Someone waits on me" })).toBeTruthy();
    expect(screen.getByText("1,204")).toBeTruthy();
    expect(screen.getByText("Longest waiting first")).toBeTruthy();
    expect(screen.getByText("northwind")).toBeTruthy();
    expect(base.narrowRef.current).toBe(screen.getByRole("button", { name: "Narrow" }));
    base.unmount();

    const { onShowNew, onNarrow } = renderHead({ newCount: 3, narrowOpen: true });
    expect(screen.queryByText("Longest waiting first")).toBeNull();
    await user.click(screen.getByRole("button", { name: /3 new/ }));
    expect(onShowNew).toHaveBeenCalledOnce();

    const narrow = screen.getByRole("button", { name: "Narrow" });
    expect(narrow.getAttribute("aria-expanded")).toBe("true");
    await user.click(narrow);
    expect(onNarrow).toHaveBeenCalledOnce();
  });

  it("hides order, new pill, and Narrow when empty", () => {
    renderHead({ empty: true, newCount: 3 });
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByText("Longest waiting first")).toBeNull();
    expect(screen.getByRole("heading", { name: "Someone waits on me" })).toBeTruthy();
  });
});
