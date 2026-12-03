/** Tests `explainUnreadableChanges`, which says why a checkout's changes cannot be read. */
import { describe, expect, it } from "vitest";
import type { Checkout, Runner, WorkspaceChanges } from "@hercule/contract";
import { explainUnreadableChanges, isChangesReadBehind } from "./readable";

const ONLINE: Pick<Runner, "name" | "connectivity"> = { name: "studio", connectivity: "online" };

describe("explainUnreadableChanges", () => {
  it("reads a ready workspace on an online runner, or on a runner the read has not caught up with", () => {
    expect(explainUnreadableChanges({ status: "ready" }, ONLINE)).toBeUndefined();
    expect(explainUnreadableChanges({ status: "ready" }, undefined)).toBeUndefined();
  });

  it("says a workspace is gone when it is missing, deleted, being removed or lost", () => {
    for (const workspace of [
      undefined,
      { status: "deleted" as const },
      { status: "disposing" as const },
      { status: "lost" as const },
    ]) {
      expect(explainUnreadableChanges(workspace, ONLINE)).toBe(
        "This workspace was removed, so it has no changes to show.",
      );
    }
  });

  it("says why a workspace that is not ready has none", () => {
    expect(explainUnreadableChanges({ status: "provisioning" }, ONLINE)).toBe(
      "This workspace is still being made. Its changes show once it is ready.",
    );
    expect(explainUnreadableChanges({ status: "failed" }, ONLINE)).toBe(
      "This workspace could not be made, so it has no changes to show.",
    );
  });

  it("names the runner that is offline", () => {
    expect(
      explainUnreadableChanges({ status: "ready" }, { name: "studio", connectivity: "offline" }),
    ).toBe("studio is offline. Its changes show again once it reconnects.");
  });
});

describe("isChangesReadBehind", () => {
  const READ_AT = Date.parse("2026-12-03T10:00:00.000Z");
  const read: WorkspaceChanges = {
    checkoutId: "co-1",
    scope: { kind: "branch" },
    base: null,
    head: null,
    files: [
      {
        path: "a.ts",
        previousPath: null,
        change: "modified",
        additions: 3,
        deletions: 1,
        binary: false,
      },
    ],
    additions: 3,
    deletions: 1,
    truncated: false,
    commits: [],
  };
  const observed = (observedAt: string | null, totals: Checkout["changeTotals"]) => ({
    observedAt,
    checkouts: [{ checkoutId: "co-1", changeTotals: totals } as Checkout],
  });
  const SAME = { files: 1, additions: 3, deletions: 1, unpushed: null };
  const LATER = "2026-12-03T10:00:05.000Z";

  it("is current when no observation came after the read", () => {
    expect(isChangesReadBehind(read, READ_AT, observed(null, null), true)).toBe(false);
    expect(
      isChangesReadBehind(read, READ_AT, observed("2026-12-03T09:59:00.000Z", null), true),
    ).toBe(false);
  });

  it("is current when a later observation of the default scope has the read's totals", () => {
    expect(isChangesReadBehind(read, READ_AT, observed(LATER, SAME), true)).toBe(false);
  });

  it("is behind when a later observation's totals differ, or cannot be compared", () => {
    expect(
      isChangesReadBehind(read, READ_AT, observed(LATER, { ...SAME, additions: 4 }), true),
    ).toBe(true);
    expect(isChangesReadBehind(read, READ_AT, observed(LATER, null), true)).toBe(true);
    expect(isChangesReadBehind(read, READ_AT, observed(LATER, SAME), false)).toBe(true);
    expect(
      isChangesReadBehind({ ...read, truncated: true }, READ_AT, observed(LATER, SAME), true),
    ).toBe(true);
  });
});
