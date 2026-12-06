import { describe, expect, it } from "vitest";
import type { Session } from "@hercule/contract";
import { applyPendingChanges, createPendingSessionChanges } from "./pending-session-changes";

const session = (id: string): Session => ({ id, title: id }) as Session;

describe("the pending session changes", () => {
  it("returns the sessions themselves while nothing is pending", () => {
    const sessions = [session("a")];
    expect(applyPendingChanges(sessions, createPendingSessionChanges().getSnapshot())).toBe(
      sessions,
    );
  });

  it("applies a patch to its session only and keeps the identity of the others", () => {
    const store = createPendingSessionChanges();
    const [a, b] = [session("a"), session("b")];
    store.add(["a"], { seenThroughAt: "2026-01-01T00:00:00.000Z" });
    const [patchedA, sameB] = applyPendingChanges([a, b], store.getSnapshot());
    expect(patchedA).toEqual({ ...a, seenThroughAt: "2026-01-01T00:00:00.000Z" });
    expect(sameB).toBe(b);
  });

  it("removes a change only by the token that owns it", () => {
    const store = createPendingSessionChanges();
    const first = store.add(["a"], { seenThroughAt: "1" });
    const second = store.add(["a"], { seenThroughAt: "2" });
    store.remove(first);
    expect(store.getSnapshot()).toHaveLength(1);
    expect(store.getSnapshot()[0]!.patch).toEqual({ seenThroughAt: "2" });
    store.remove(second);
    expect(store.getSnapshot()).toHaveLength(0);
  });

  it("gives one token to a change of several sessions, which removes them all", () => {
    const store = createPendingSessionChanges();
    const token = store.add(["a", "b"], { title: "x" });
    expect(store.getSnapshot().map((each) => each.sessionId)).toEqual(["a", "b"]);
    store.remove(token);
    expect(store.getSnapshot()).toHaveLength(0);
  });

  it("keeps changes of other fields of the same session apart", () => {
    const store = createPendingSessionChanges();
    store.add(["a"], { seenThroughAt: "1" });
    const snooze = store.add(["a"], { title: "x" });
    store.remove(snooze);
    expect(applyPendingChanges([session("a")], store.getSnapshot())[0]!.seenThroughAt).toBe("1");
  });

  it("leaves off a field the patch sets to undefined", () => {
    const store = createPendingSessionChanges();
    store.add(["a"], { snoozedAt: undefined });
    const snoozed = { ...session("a"), snoozedAt: "2026-01-01T00:00:00.000Z" } as Session;
    expect("snoozedAt" in applyPendingChanges([snoozed], store.getSnapshot())[0]!).toBe(false);
  });

  it("keeps one snapshot until a change", () => {
    const store = createPendingSessionChanges();
    expect(store.getSnapshot()).toBe(store.getSnapshot());
    store.remove(Symbol("none"));
    expect(store.getSnapshot()).toBe(store.getSnapshot());
  });
});
