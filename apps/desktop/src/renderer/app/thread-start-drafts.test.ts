/** Tests how the unsent start-thread drafts change, and which are kept when their dialog closes. */
import { describe, expect, it, vi } from "vitest";
import { buildInboxThing } from "@hercule/client-core/inbox/testing";
import { createThreadStartDrafts, type SentThread } from "./thread-start-drafts";

const things = [buildInboxThing("1", { title: "Checkout fails" })];
const sent = { draftKey: "1" } as SentThread;
const closed = { isStarting: false, hasStarted: false };

const openStore = () => {
  const drafts = createThreadStartDrafts();
  drafts.open("1", things, things[0]!.title);
  return drafts;
};

describe("createThreadStartDrafts", () => {
  it("opens a default draft idempotently without overwriting or notifying on re-open", () => {
    const drafts = openStore();
    const draft = drafts.read("1");
    expect(draft).toMatchObject({
      title: "Checkout fails",
      starter: "investigate",
      chosenProject: undefined,
      picks: {},
      attempt: undefined,
      isEdited: false,
      failure: null,
    });
    expect(draft?.text).toMatch(/^Look into this/);

    drafts.edit("1", { text: "mine" });
    const listener = vi.fn();
    drafts.subscribe(listener);
    drafts.open("1", things, things[0]!.title);
    expect(drafts.read("1")?.text).toBe("mine");
    expect(listener).not.toHaveBeenCalled();
  });

  it("applies edits (voiding attempt and clearing failure only when answered) and ignores missing keys", () => {
    const empty = createThreadStartDrafts();
    empty.edit("1", { text: "a" });
    empty.recordFailure("1", "refused");
    empty.recordAttempt("1", sent);
    expect(empty.read("1")).toBeUndefined();

    const drafts = openStore();
    drafts.recordAttempt("1", sent);
    expect(drafts.read("1")).toMatchObject({ attempt: sent, isEdited: false });
    drafts.recordFailure("1", "refused");
    expect(drafts.read("1")).toMatchObject({ failure: "refused", attempt: sent });

    drafts.edit("1", { title: "Other" });
    expect(drafts.read("1")).toMatchObject({
      title: "Other",
      isEdited: true,
      attempt: undefined,
      failure: "refused",
    });

    drafts.edit("1", { text: "b" }, { answersFailure: true });
    expect(drafts.read("1")?.failure).toBeNull();

    const emptyPatch = openStore();
    emptyPatch.edit("1", {});
    expect(emptyPatch.read("1")?.isEdited).toBe(true);
  });

  it("settles on close: drops unedited/started, keeps edited/attempted/failed/in-flight", () => {
    expect(createThreadStartDrafts().settle("1", closed)).toBe(false);

    const untouched = openStore();
    expect(untouched.settle("1", closed)).toBe(false);
    expect(untouched.read("1")).toBeUndefined();

    const edited = openStore();
    edited.edit("1", { text: "a" });
    const attempted = openStore();
    attempted.recordAttempt("1", sent);
    const failed = openStore();
    failed.recordFailure("1", "refused");
    for (const drafts of [edited, attempted, failed]) {
      expect(drafts.settle("1", closed)).toBe(true);
      expect(drafts.read("1")).toBeDefined();
    }

    const started = openStore();
    started.edit("1", { text: "a" });
    expect(started.settle("1", { isStarting: false, hasStarted: true })).toBe(false);
    expect(started.read("1")).toBeUndefined();

    const inFlight = openStore();
    expect(inFlight.settle("1", { isStarting: true, hasStarted: false })).toBe(false);
    expect(inFlight.read("1")).toBeDefined();
  });

  it("removes one or all drafts and notifies subscribers once per change", () => {
    const drafts = openStore();
    drafts.open("2", things, things[0]!.title);
    const listener = vi.fn();
    const stop = drafts.subscribe(listener);
    drafts.finish("1");
    drafts.finish("1");
    expect(listener).toHaveBeenCalledTimes(1);
    drafts.clear();
    expect(drafts.read("2")).toBeUndefined();
    stop();
    drafts.open("3", things, things[0]!.title);
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
