/** Tests that a screen reports attention to its target, follows a new one, and stops on unmount. */
import { expect, it, vi } from "vitest";
import { renderHook } from "@testing-library/react";
import type { HerculeClient } from "@hercule/client-core";
import type { AttentionTarget } from "@hercule/contract";
import { useEntityAttention } from "./entity-attention";

it("reports nothing without a target, each new target, and nothing after unmount", () => {
  vi.useFakeTimers();
  const reported: Array<AttentionTarget> = [];
  const reportAttention = ({
    payload,
  }: {
    readonly payload: { readonly target: AttentionTarget };
  }) => {
    reported.push(payload.target);
    return Promise.resolve({});
  };
  const client = { externalEntity: { reportAttention } } as unknown as HerculeClient;
  const task: AttentionTarget = { kind: "task", id: "0199e0e7-0003-7000-8000-000000000000" };
  const { rerender, unmount } = renderHook(
    ({ target }: { readonly target: AttentionTarget | null }) => {
      useEntityAttention(client, target);
    },
    { initialProps: { target: null as AttentionTarget | null } },
  );

  rerender({ target: task });
  unmount();
  vi.advanceTimersByTime(10 * 60_000);
  vi.useRealTimers();

  expect(reported).toEqual([task]);
});
