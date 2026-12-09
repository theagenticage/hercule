import { describe, expect, it, vi } from "vitest";
import type { ShelfItem } from "@hercule/client-core";
import {
  buildAssistantDraftKey,
  buildDraftKey,
  createPendingSubmissions,
} from "./pending-submissions";

const THREAD = "0199a3c2-7b41-7e2a-9c3d-5f1e2a8b4c60";
const OTHER = "0199a3c2-7b41-7e2a-9c3d-5f1e2a8b4c61";

const buildImage = (key: string): ShelfItem => ({
  key,
  name: `${key}.png`,
  sizeBytes: 3,
  file: new File(["png"], `${key}.png`, { type: "image/png" }),
  status: "uploading",
});

describe("createPendingSubmissions", () => {
  it("isolates per-thread text/picks, keeps stable references, and drops empty entries", () => {
    const store = createPendingSubmissions();
    expect(store.read(THREAD)).toEqual({ message: { text: "", attachments: [] }, picks: {} });
    expect(store.read(THREAD)).toBe(store.read(OTHER));

    store.writeText(THREAD, "Also the tests");
    store.writePicks(THREAD, { model: "opus" });
    const pending = store.read(THREAD);
    expect(pending).toEqual({
      message: { text: "Also the tests", attachments: [] },
      picks: { model: "opus" },
    });
    expect(store.read(THREAD)).toBe(pending);
    expect(store.read(OTHER)).toEqual({ message: { text: "", attachments: [] }, picks: {} });

    store.writeText(THREAD, "");
    expect(store.read(THREAD).picks).toEqual({ model: "opus" });
    store.writePicks(THREAD, {});
    expect(store.read(THREAD)).toBe(store.read(OTHER));
  });

  it("tracks failure across edits, clears on clearFailure (no-op when absent), and notifies subscribers", () => {
    const store = createPendingSubmissions();
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);

    store.writeText(THREAD, "Fix the flaky test");
    const beforeClear = store.read(THREAD);
    const callsBefore = listener.mock.calls.length;
    store.clearFailure(THREAD);
    expect(store.read(THREAD)).toBe(beforeClear);
    expect(listener).toHaveBeenCalledTimes(callsBefore);

    store.recordFailure(THREAD, "The runner is offline");
    store.writeText(THREAD, "");
    store.writePicks(THREAD, { model: "opus" });
    expect(store.read(THREAD).failure).toBe("The runner is offline");

    store.clearFailure(THREAD);
    expect(store.read(THREAD)).toEqual({
      message: { text: "", attachments: [] },
      picks: { model: "opus" },
    });

    const callsAtUnsub = listener.mock.calls.length;
    unsubscribe();
    store.writeText(THREAD, "C");
    expect(listener).toHaveBeenCalledTimes(callsAtUnsub);
  });

  it("clears sent text/picks/task/failure while preserving edits or attachments made in flight", () => {
    const store = createPendingSubmissions();
    store.writeText(THREAD, "Fix the flaky test");
    store.writeTask(THREAD, "t1");
    store.writePicks(THREAD, { model: "opus" });
    store.recordFailure(THREAD, "The runner is offline");
    const sent = { ...store.read(THREAD).message, picks: store.read(THREAD).picks };
    store.clearSent(THREAD, sent);
    expect(store.read(THREAD)).toBe(store.read(OTHER));

    store.writeText(THREAD, "Fix the flaky test");
    store.writePicks(THREAD, { model: "opus" });
    store.updateAttachments(THREAD, () => [buildImage("one")]);
    const sent2 = { ...store.read(THREAD).message, picks: store.read(THREAD).picks };
    store.writeText(THREAD, "Fix the flaky test, and the docs");
    store.writePicks(THREAD, { model: "sonnet" });
    store.updateAttachments(THREAD, (shelf) => [...shelf, buildImage("two")]);
    store.clearSent(THREAD, sent2);
    expect(store.read(THREAD).message.text).toBe("Fix the flaky test, and the docs");
    expect(store.read(THREAD).picks).toEqual({ model: "sonnet" });
    expect(store.read(THREAD).message.attachments.map((item) => item.key)).toEqual(["two"]);

    store.writeText(OTHER, "Start task");
    store.writeTask(OTHER, "t1");
    store.writeText(OTHER, "");
    expect(store.read(OTHER).message.taskId).toBeUndefined();
  });

  it("tracks readUnsentKeys with stable set identity until membership changes", () => {
    const store = createPendingSubmissions();
    store.writeText(THREAD, "A");
    const unsent = store.readUnsentKeys();
    store.writeText(THREAD, "Al");
    store.writePicks("picks", { model: "opus" });
    store.recordFailure("failure", "The runner is offline");
    expect(store.readUnsentKeys()).toBe(unsent);

    store.updateAttachments(OTHER, () => [buildImage("one")]);
    expect(store.readUnsentKeys()).not.toBe(unsent);
    expect([...store.readUnsentKeys()].sort()).toEqual([OTHER, THREAD].sort());

    store.writeText(THREAD, "");
    store.updateAttachments(OTHER, () => []);
    expect(store.readUnsentKeys().size).toBe(0);
  });

  it("builds distinct draft and assistant draft keys disjoint from session ids", () => {
    const keys = [
      buildDraftKey(null, null),
      buildDraftKey(THREAD, null),
      buildDraftKey(THREAD, OTHER),
      buildDraftKey(OTHER, null),
      buildAssistantDraftKey(THREAD),
      buildAssistantDraftKey(OTHER),
    ];
    expect(new Set(keys).size).toBe(6);
    expect(keys).not.toContain(THREAD);
  });
});
