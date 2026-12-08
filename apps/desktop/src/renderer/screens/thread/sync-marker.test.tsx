/**
 * Tests the "Syncing…" marker of a header: it shows only after syncing has
 * lasted 400 ms, and goes at once when syncing ends.
 */
import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SyncMarker } from "./sync-marker";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const advance = (ms: number): void => {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
};

describe("the syncing marker", () => {
  it("stays empty for short syncs, shows after 400 ms, and clears immediately when syncing ends", () => {
    const { rerender } = render(<SyncMarker syncing={false} />);
    expect(screen.getByRole("status").textContent).toBe("");

    // A sync shorter than 400 ms never shows, and does not carry time into a later sync.
    rerender(<SyncMarker syncing />);
    advance(300);
    rerender(<SyncMarker syncing={false} />);
    advance(1000);
    expect(screen.getByRole("status").textContent).toBe("");

    // A later sync times 400 ms from its own start and clears at once when it ends.
    rerender(<SyncMarker syncing />);
    advance(399);
    expect(screen.getByRole("status").textContent).toBe("");
    advance(1);
    expect(screen.getByRole("status").textContent).toBe("Syncing…");

    rerender(<SyncMarker syncing={false} />);
    expect(screen.getByRole("status").textContent).toBe("");
  });
});
