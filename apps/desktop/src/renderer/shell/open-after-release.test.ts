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
  it("opens after the matching button is released (or immediately if already released), drops mismatched releases, and replaces pending requests", () => {
    // Deferred until release + tick.
    const open = vi.fn();
    openAfterRelease(contextMenu(2), open);
    expect(open).not.toHaveBeenCalled();
    release();
    expect(open).not.toHaveBeenCalled();
    vi.advanceTimersByTime(0);
    expect(open).toHaveBeenCalledTimes(1);

    // Already released (e.g. keyboard menu key) opens immediately.
    const immediate = vi.fn();
    openAfterRelease(contextMenu(0), immediate);
    expect(immediate).toHaveBeenCalledTimes(1);

    // Mismatched button release drops request permanently.
    const mismatched = vi.fn();
    openAfterRelease(contextMenu(2), mismatched);
    release(0);
    vi.advanceTimersByTime(0);
    release(2);
    vi.advanceTimersByTime(0);
    expect(mismatched).not.toHaveBeenCalled();

    // Second press replaces a pending one.
    const first = vi.fn();
    const second = vi.fn();
    openAfterRelease(contextMenu(2), first);
    openAfterRelease(contextMenu(2), second);
    release();
    vi.advanceTimersByTime(0);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it("cancels without opening on blur, Escape, pointercancel, or replacement while held or pending", () => {
    const cancelers: ReadonlyArray<[string, () => void]> = [
      ["pointercancel", () => window.dispatchEvent(new Event("pointercancel"))],
      ["blur", () => window.dispatchEvent(new Event("blur"))],
      ["Escape", () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))],
    ];
    for (const [label, cancel] of cancelers) {
      // Cancelled while held.
      const held = vi.fn();
      openAfterRelease(contextMenu(2), held);
      cancel();
      release();
      vi.advanceTimersByTime(0);
      expect(held, `held:${label}`).not.toHaveBeenCalled();

      // Cancelled between release and timer (blur/Escape).
      if (label !== "pointercancel") {
        const released = vi.fn();
        openAfterRelease(contextMenu(2), released);
        release();
        cancel();
        vi.advanceTimersByTime(0);
        expect(released, `released:${label}`).not.toHaveBeenCalled();
      }
    }

    // Second press between release and timer supersedes the first.
    const first = vi.fn();
    const replacement = vi.fn();
    openAfterRelease(contextMenu(2), first);
    release();
    openAfterRelease(contextMenu(2), replacement);
    vi.advanceTimersByTime(0);
    expect(first).not.toHaveBeenCalled();
    expect(replacement).not.toHaveBeenCalled();
    release();
    vi.advanceTimersByTime(0);
    expect(replacement).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();
  });

  it("leaves no window listener behind after release, pointercancel, blur, or Escape", () => {
    const ends: ReadonlyArray<[string, () => void]> = [
      ["release", () => release()],
      ["pointercancel", () => window.dispatchEvent(new Event("pointercancel"))],
      ["blur", () => window.dispatchEvent(new Event("blur"))],
      ["Escape", () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))],
    ];
    for (const [label, end] of ends) {
      const added = vi.spyOn(window, "addEventListener");
      const removed = vi.spyOn(window, "removeEventListener");
      openAfterRelease(contextMenu(2), vi.fn());
      end();
      vi.advanceTimersByTime(0);
      expect(added.mock.calls.length, label).toBe(4);
      for (const [type, listener] of added.mock.calls) {
        expect(
          removed.mock.calls.some(([t, l]) => t === type && l === listener),
          `${label}:${type}`,
        ).toBe(true);
      }
      added.mockRestore();
      removed.mockRestore();
    }
  });
});
