import { describe, expect, it } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useSnoozeView } from "./snooze-menu";

describe("useSnoozeView", () => {
  it("goes back to the items when the target stops being eligible, and stays there", () => {
    const menu = { current: null };
    const { result, rerender } = renderHook(({ eligible }) => useSnoozeView(menu, eligible), {
      initialProps: { eligible: true },
    });
    act(() => {
      result.current.showChoices();
    });
    expect(result.current.snoozing).toBe(true);

    rerender({ eligible: false });
    expect(result.current.snoozing).toBe(false);

    rerender({ eligible: true });
    expect(result.current.snoozing).toBe(false);
  });
});
