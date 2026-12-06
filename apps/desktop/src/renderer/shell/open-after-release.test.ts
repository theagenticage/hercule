import type { MouseEvent } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openAfterRelease } from "./open-after-release";

/** The `contextmenu` event of a press of `button`, with `buttons` down. */
const contextMenu = (buttons: number, button = 2) =>
  ({ buttons, button }) as MouseEvent<HTMLElement>;

/** The `pointerup` a mouse sends when its last button, `button`, is released. */
const release = (button = 2): void => {
  window.dispatchEvent(new PointerEvent("pointerup", { button, bubbles: true }));
};

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  // A request a test left waiting ends here, so none leaks into the next test.
  window.dispatchEvent(new Event("pointercancel"));
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("openAfterRelease", () => {
  it("opens once the button that raised the menu is released, after the release's own dispatch", () => {
    const open = vi.fn();
    openAfterRelease(contextMenu(2), open);
    expect(open).not.toHaveBeenCalled();

    release();
    expect(open).not.toHaveBeenCalled();
    vi.advanceTimersByTime(0);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("opens at once for a press already released, as the keyboard's menu key is", () => {
    const open = vi.fn();
    openAfterRelease(contextMenu(0), open);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("drops the request when the last button released is not the one that raised the menu, and opens nothing later", () => {
    const open = vi.fn();
    openAfterRelease(contextMenu(2), open);
    // Right down, left down, right up, left up: the mouse sends one pointerup, of the left button.
    release(0);
    vi.advanceTimersByTime(0);
    expect(open).not.toHaveBeenCalled();
    release(2);
    vi.advanceTimersByTime(0);
    expect(open).not.toHaveBeenCalled();
  });

  it.each([
    ["the window losing the focus", () => window.dispatchEvent(new Event("blur")), false],
    ["Escape", () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })), false],
    ["a second press, whose own release opens its menu", () => undefined, true],
  ])("opens nothing after %s between the release and the open", (_name, end, replaced) => {
    const open = vi.fn();
    const replacement = vi.fn();
    openAfterRelease(contextMenu(2), open);
    release();
    end();
    if (replaced) openAfterRelease(contextMenu(2), replacement);
    vi.advanceTimersByTime(0);
    expect(open).not.toHaveBeenCalled();
    expect(replacement).not.toHaveBeenCalled();

    if (replaced) {
      release();
      vi.advanceTimersByTime(0);
      expect(replacement).toHaveBeenCalledTimes(1);
      expect(open).not.toHaveBeenCalled();
    }
  });

  it.each([
    ["a cancelled pointer", () => window.dispatchEvent(new Event("pointercancel"))],
    ["the window losing the focus", () => window.dispatchEvent(new Event("blur"))],
    ["Escape", () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))],
  ])("opens nothing after %s while the button is held, not even at the release", (_name, end) => {
    const open = vi.fn();
    openAfterRelease(contextMenu(2), open);
    end();
    release();
    vi.advanceTimersByTime(0);
    expect(open).not.toHaveBeenCalled();
  });

  it("lets a second press replace the one still waiting", () => {
    const first = vi.fn();
    const second = vi.fn();
    openAfterRelease(contextMenu(2), first);
    openAfterRelease(contextMenu(2), second);
    release();
    vi.advanceTimersByTime(0);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the release", () => release()],
    ["a cancelled pointer", () => window.dispatchEvent(new Event("pointercancel"))],
    ["the window losing the focus", () => window.dispatchEvent(new Event("blur"))],
    ["Escape", () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))],
  ])("leaves no listener behind after %s", (_name, end) => {
    const added = vi.spyOn(window, "addEventListener");
    const removed = vi.spyOn(window, "removeEventListener");
    openAfterRelease(contextMenu(2), vi.fn());
    end();
    vi.advanceTimersByTime(0);
    expect(added.mock.calls.length).toBe(4);
    for (const [type, listener] of added.mock.calls) {
      expect(removed.mock.calls.some(([t, l]) => t === type && l === listener)).toBe(true);
    }
  });
});
