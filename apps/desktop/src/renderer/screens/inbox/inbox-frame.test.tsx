import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps, JSX } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INBOX_PANE_DEFAULT_WIDTH, InboxFrame } from "./inbox-frame";
import paneFooterCss from "./inbox-pane-footer.css?raw";

let reportWidth: (width: number) => void = () => undefined;

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: ResizeObserverCallback) {
        reportWidth = (width) => {
          act(() => {
            callback([{ contentRect: { width } } as ResizeObserverEntry], this);
          });
        };
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    },
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.documentElement.style.removeProperty("--dur-2");
});

function renderFrame(props: Partial<ComponentProps<typeof InboxFrame>> = {}) {
  const buildElement = (given: Partial<ComponentProps<typeof InboxFrame>>): JSX.Element => (
    <InboxFrame
      rail={
        <>
          <button type="button" tabIndex={-1}>
            Mine
          </button>
          <button type="button" tabIndex={-1} aria-current="true">
            Someone waits on me
          </button>
        </>
      }
      scopeName="Someone waits on me"
      search={<input aria-label="Search the Inbox" />}
      list={<p>The rows</p>}
      paneHead={<span>From GitHub</span>}
      pane={<p>The open thing</p>}
      offlinePill={null}
      isPaneShown
      isPaneOpen={false}
      paneWidth={420}
      onPaneWidthChange={vi.fn()}
      onClosePane={vi.fn()}
      onOpenKeys={vi.fn()}
      isKeysOpen={false}
      {...given}
    />
  );
  const { container, rerender, unmount } = render(buildElement(props));
  return {
    frame: container.firstElementChild as HTMLElement,
    unmount,
    rerender: (more: Partial<ComponentProps<typeof InboxFrame>>) => {
      rerender(buildElement({ ...props, ...more }));
    },
  };
}

describe("InboxFrame", () => {
  it("folds rail into scope menu under 1058px with current entry focused on open, and wires keys button", async () => {
    const onOpenKeys = vi.fn();
    renderFrame({ onOpenKeys, isKeysOpen: true });

    reportWidth(1400);
    expect(document.getElementById("inbox-rail")?.textContent).toContain("Mine");
    expect(document.getElementById("inbox-scope-button")).toBeNull();

    reportWidth(1057);
    expect(document.getElementById("inbox-rail")).toBeNull();
    expect(document.getElementById("inbox-scope-button")?.textContent).toBe("Someone waits on me");
    const menu = document.getElementById("inbox-scope-menu")!;
    fireEvent(menu, Object.assign(new Event("toggle"), { newState: "open" }));
    expect(document.activeElement?.textContent).toBe("Someone waits on me");

    const keys = screen.getByRole("button", { name: "Show the keys" });
    expect(keys.getAttribute("aria-expanded")).toBe("true");
    await userEvent.click(keys);
    expect(onOpenKeys).toHaveBeenCalledOnce();
  });

  it("clamps pane width to [360, 640] while reserving 400px for the list, and updates separator aria-valuemax", () => {
    const { frame } = renderFrame({ paneWidth: 900 });
    reportWidth(2000);
    expect(frame.style.getPropertyValue("--pane-w")).toBe("640px");

    // Rail 240 + list 400 leaves 560 at 1200px; folded rail leaves 600 at 1000px; floor 360 at 760px.
    reportWidth(1200);
    expect(frame.style.getPropertyValue("--pane-w")).toBe("560px");
    expect(
      screen.getByRole("separator", { name: "Resize the pane" }).getAttribute("aria-valuemax"),
    ).toBe("560");

    reportWidth(1000);
    expect(frame.style.getPropertyValue("--pane-w")).toBe("600px");

    reportWidth(760);
    expect(frame.style.getPropertyValue("--pane-w")).toBe("360px");

    reportWidth(2000);
    expect(frame.style.getPropertyValue("--pane-w")).toBe("640px");
  });

  it("supports separator double-click/Home/End and keeps default width above footer icon-collapse breakpoint", () => {
    const iconsBelow =
      /@container pane-foot \(max-width: (\d+)px\)[^{]*\{[^@]*\.has-icon \.ib-pane-move-icon/.exec(
        paneFooterCss,
      );
    expect(iconsBelow).not.toBeNull();
    expect(INBOX_PANE_DEFAULT_WIDTH - 1).toBeGreaterThan(Number(iconsBelow![1]));

    const onPaneWidthChange = vi.fn();
    renderFrame({ paneWidth: 500, onPaneWidthChange });
    reportWidth(1400);
    const edge = screen.getByRole("separator", { name: "Resize the pane" });
    fireEvent.doubleClick(edge);
    fireEvent.keyDown(edge, { key: "Home" });
    fireEvent.keyDown(edge, { key: "End" });
    expect(onPaneWidthChange.mock.calls).toEqual([[461], [640], [360]]);
  });

  it("handles pane width menu presets (disabling unreachable Wide) and conditional Open at its source", async () => {
    const onPaneWidthChange = vi.fn();
    const onOpenAtSource = vi.fn();
    const first = renderFrame({ paneWidth: 461, onPaneWidthChange, onOpenAtSource });
    reportWidth(1600);

    expect(
      screen
        .getByRole("menuitemradio", { name: /Default/, hidden: true })
        .getAttribute("aria-checked"),
    ).toBe("true");
    await userEvent.click(screen.getByRole("menuitemradio", { name: /Wide/, hidden: true }));
    expect(onPaneWidthChange).toHaveBeenCalledExactlyOnceWith(560);

    await userEvent.click(
      screen.getByRole("menuitem", { name: /Open at its source/, hidden: true }),
    );
    expect(onOpenAtSource).toHaveBeenCalledOnce();

    // Narrow window disables Wide.
    onPaneWidthChange.mockClear();
    reportWidth(1100);
    const wide = screen.getByRole("menuitemradio", { name: /Wide/, hidden: true });
    expect(wide.getAttribute("aria-disabled")).toBe("true");
    await userEvent.click(wide);
    expect(onPaneWidthChange).not.toHaveBeenCalled();
    first.unmount();

    renderFrame();
    expect(screen.queryByRole("menuitem", { name: /Open at its source/, hidden: true })).toBeNull();
  });

  it("stacks pane under 760px, toggles inert on list/pane, and closes on Esc or List button unless inside a menu", async () => {
    document.documentElement.style.setProperty("--dur-2", "200ms");
    const onClosePane = vi.fn();
    const { frame, rerender } = renderFrame({
      isPaneOpen: true,
      onClosePane,
      onOpenAtSource: vi.fn(),
    });
    reportWidth(759);

    expect(screen.queryByRole("separator")).toBeNull();
    expect(frame.querySelector("#inbox-list")?.hasAttribute("inert")).toBe(true);
    expect(frame.querySelector("#inbox-pane")?.hasAttribute("inert")).toBe(false);

    // Esc inside menu does not close pane; Esc in pane and List button do.
    fireEvent.keyDown(screen.getByRole("menuitem", { name: /Open at its source/, hidden: true }), {
      key: "Escape",
    });
    expect(onClosePane).not.toHaveBeenCalled();

    fireEvent.keyDown(screen.getByText("The open thing"), { key: "Escape" });
    await userEvent.click(screen.getByRole("button", { name: "List" }));
    expect(onClosePane).toHaveBeenCalledTimes(2);

    // Closing makes pane inert and marks is-away after transform transitionEnd.
    const pane = frame.querySelector("#inbox-pane")!;
    rerender({ isPaneOpen: false });
    expect(pane.hasAttribute("inert")).toBe(true);
    fireEvent.transitionEnd(pane, { propertyName: "box-shadow" });
    expect(pane.classList.contains("is-away")).toBe(false);
    fireEvent.transitionEnd(pane, { propertyName: "transform" });
    expect(pane.classList.contains("is-away")).toBe(true);

    // Wide layout never calls onClosePane on Esc and un-inerts list.
    onClosePane.mockClear();
    reportWidth(1500);
    expect(frame.querySelector("#inbox-list")?.hasAttribute("inert")).toBe(false);
    fireEvent.keyDown(screen.getByText("The open thing"), { key: "Escape" });
    expect(onClosePane).not.toHaveBeenCalled();
  });

  it("keeps exiting pane inert until fade finishes, and collapses immediately under reduced motion", async () => {
    const reduced = renderFrame({ isPaneShown: false });
    reportWidth(1500);
    expect(reduced.frame.classList.contains("is-paneless")).toBe(true);
    reduced.unmount();

    document.documentElement.style.setProperty("--dur-2", "200ms");
    let finish: () => void = () => undefined;
    HTMLElement.prototype.animate = vi.fn(
      () =>
        ({
          finished: new Promise<void>((resolve) => {
            finish = resolve;
          }),
          cancel: vi.fn(),
        }) as unknown as Animation,
    );
    const { frame, rerender } = renderFrame({ isPaneShown: true });
    rerender({ isPaneShown: false, pane: null });
    expect(frame.classList.contains("is-paneless")).toBe(false);
    expect(frame.querySelector("#inbox-pane")?.hasAttribute("inert")).toBe(true);
    expect(screen.getByText("The open thing")).toBeTruthy();

    await act(async () => {
      finish();
      await Promise.resolve();
    });
    expect(frame.classList.contains("is-paneless")).toBe(true);
    // @ts-expect-error remove test stub
    delete HTMLElement.prototype.animate;
  });
});
