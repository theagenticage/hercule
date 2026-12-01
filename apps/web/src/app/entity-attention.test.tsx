/**
 * Tests when a screen reports attention: at once and every 45 seconds while
 * the window can be seen, again when it is shown, and never while it is
 * hidden, without a target, or after the screen unmounts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import type { HerculeClient } from "@hercule/client-core";
import type { AttentionTarget } from "@hercule/contract";
import { useEntityAttention } from "./entity-attention";

/** Sets whether the window can be seen, and tells the page, as the browser does. */
const setVisibility = (state: DocumentVisibilityState): void => {
  Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
};

/** Builds a client that records every report, as the targets reported. */
const buildClient = () => {
  const reported: Array<AttentionTarget> = [];
  const client = {
    externalEntity: {
      reportAttention: ({
        payload,
      }: {
        readonly payload: { readonly target: AttentionTarget };
      }) => {
        reported.push(payload.target);
        return Promise.resolve({});
      },
    },
  } as unknown as HerculeClient;
  return { client, reported };
};

const THREAD: AttentionTarget = { kind: "thread", id: "0199e0e7-0002-7000-8000-000000000000" };

describe("useEntityAttention", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setVisibility("visible");
  });
  afterEach(() => {
    vi.useRealTimers();
    setVisibility("visible");
  });

  it("reports at once and every 45 seconds while the window can be seen, and stops on unmount", () => {
    const { client, reported } = buildClient();
    const { unmount } = renderHook(() => {
      useEntityAttention(client, THREAD);
    });

    const atOnce = reported.length;
    act(() => {
      vi.advanceTimersByTime(45_000);
    });
    const renewed = reported.length;
    unmount();
    act(() => {
      vi.advanceTimersByTime(10 * 60_000);
    });

    expect([atOnce, renewed, reported.length]).toEqual([1, 2, 2]);
    expect(reported[0]).toEqual(THREAD);
  });

  it("reports nothing while the window is hidden, and at once when it is shown again", () => {
    const { client, reported } = buildClient();
    renderHook(() => {
      useEntityAttention(client, THREAD);
    });

    act(() => {
      setVisibility("hidden");
    });
    act(() => {
      vi.advanceTimersByTime(5 * 60_000);
    });
    const whileHidden = reported.length;
    act(() => {
      setVisibility("visible");
    });

    expect([whileHidden, reported.length]).toEqual([1, 2]);
  });

  it("reports nothing without a target, and the new target when it changes", () => {
    const { client, reported } = buildClient();
    const { rerender } = renderHook(
      ({ target }: { readonly target: AttentionTarget | null }) => {
        useEntityAttention(client, target);
      },
      { initialProps: { target: null as AttentionTarget | null } },
    );

    const withoutTarget = reported.length;
    rerender({ target: { kind: "task", id: "0199e0e7-0003-7000-8000-000000000000" } });

    expect(withoutTarget).toBe(0);
    expect(reported).toEqual([{ kind: "task", id: "0199e0e7-0003-7000-8000-000000000000" }]);
  });
});
