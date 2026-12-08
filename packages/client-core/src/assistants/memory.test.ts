import { describe, expect, it } from "vitest";
import type { MemoryDocument } from "@hercule/contract";
import { ApiError } from "../errors";
import {
  buildMemoryWrite,
  chooseMemoryBaseVersion,
  computeMemoryFill,
  describeShrinkLoss,
  describeTopicCount,
  describeTopicNameConflict,
  describeTopicVisibility,
  dropSavedMemoryEdit,
  formatMemorySize,
  formatMemoryUsage,
  hasUnsavedMemoryEdits,
  listMemoryTopics,
  mergeMemoryEdit,
  NO_MEMORY_EDITS,
  rebaseMemoryEdit,
  removeMemoryEntry,
  replaceDocumentEdit,
  updateMemoryEntry,
} from "./memory";

const AT = "2026-10-11T09:00:00.000Z";

const DECISIONS: MemoryDocument = {
  name: "decisions",
  gist: "what we decided and why",
  size: 12,
  body: "Use SQLite.",
  version: 3,
  updatedAt: AT,
};

const CORE: MemoryDocument = {
  name: "core",
  gist: "",
  size: 8,
  body: "Rogier.",
  version: 1,
  updatedAt: AT,
};

describe("memory formatting and topic helpers", () => {
  it("formats usage, fill ratio, sizes, topic counts, visibility, and filters core out of topics", () => {
    expect(formatMemoryUsage(1284, 4000)).toBe("1,284 of 4,000");
    expect(formatMemoryUsage(0, 12_000)).toBe("0 of 12,000");
    expect(computeMemoryFill(1284, 4000)).toBeCloseTo(0.321);
    expect(computeMemoryFill(4100, 4000)).toBe(1);

    expect(formatMemorySize(1234)).toBe("1.2k");
    expect(formatMemorySize(600)).toBe("600");
    expect(formatMemorySize(999)).toBe("999");
    expect(formatMemorySize(1000)).toBe("1.0k");
    expect(formatMemorySize(12_000)).toBe("12.0k");

    expect(describeTopicCount(7)).toBe("7 of 24 topics · up to 12,000 characters each");
    expect(describeTopicVisibility("Ada")).toBe(
      "Ada sees each topic’s name, size and gist at the start of every session, and reads its text when it needs it.",
    );

    const entries = [
      { name: "core", gist: "", size: 8 },
      { name: "people", gist: "who is who", size: 30 },
      { name: "decisions", gist: "", size: 12 },
    ];
    expect(listMemoryTopics(entries).map((entry) => entry.name)).toEqual(["people", "decisions"]);
  });

  it("updates/removes index entries, checks topic name conflicts, and formats shrink loss errors", () => {
    const entries = [
      { name: "core", gist: "", size: 8 },
      { name: "decisions", gist: "", size: 12 },
    ];
    expect(updateMemoryEntry(entries, { ...DECISIONS, gist: "why", size: 40 })).toEqual([
      { name: "core", gist: "", size: 8 },
      { name: "decisions", gist: "why", size: 40 },
    ]);
    expect(removeMemoryEntry(entries, "decisions")).toEqual([{ name: "core", gist: "", size: 8 }]);

    expect(describeTopicNameConflict(entries, "decisions")).toBe(
      'A topic named "decisions" already exists; open it to edit it.',
    );
    expect(describeTopicNameConflict(entries, "core")).toBe(
      '"core" is the core note; choose another name.',
    );
    expect(describeTopicNameConflict(entries, "people")).toBeUndefined();

    expect(
      describeShrinkLoss(
        new ApiError("shrink_rejected", "refused", { previousSize: 1284, size: 312 }),
      ),
    ).toBe(
      "This cuts the document from 1,284 to 312 characters. What it cuts cannot be brought back.",
    );
    expect(
      describeShrinkLoss(new ApiError("cap_exceeded", "too long", { size: 1, cap: 0 })),
    ).toBeUndefined();
    expect(describeShrinkLoss(new ApiError("shrink_rejected", "refused"))).toBeUndefined();
    expect(describeShrinkLoss(new Error("refused"))).toBeUndefined();
  });
});

describe("memory edit tracking and conflict handling", () => {
  it("tracks unsaved edits, merges field changes, preserves baseVersion, and replaces document edits", () => {
    expect(hasUnsavedMemoryEdits(NO_MEMORY_EDITS)).toBe(false);
    expect(
      hasUnsavedMemoryEdits({ documents: {}, newTopic: { name: "", gist: "", body: "" } }),
    ).toBe(false);
    expect(hasUnsavedMemoryEdits({ documents: { core: { body: "x" } }, newTopic: null })).toBe(
      true,
    );
    expect(
      hasUnsavedMemoryEdits({ documents: {}, newTopic: { name: "", gist: "", body: "x" } }),
    ).toBe(true);

    expect(mergeMemoryEdit(DECISIONS, {}, { gist: "decisions" }, false)).toEqual({
      gist: "decisions",
      baseVersion: 3,
    });
    expect(
      mergeMemoryEdit(DECISIONS, { gist: "decisions" }, { body: "Use Postgres." }, false),
    ).toEqual({ gist: "decisions", body: "Use Postgres.", baseVersion: 3 });
    expect(
      mergeMemoryEdit(
        { ...DECISIONS, version: 4 },
        { body: "Use", baseVersion: 3 },
        { body: "Use Postgres." },
        false,
      ),
    ).toEqual({ body: "Use Postgres.", baseVersion: 3 });
    expect(
      mergeMemoryEdit(DECISIONS, { body: "Use", baseVersion: 3 }, { body: "Use SQLite." }, false),
    ).toEqual({});
    expect(
      mergeMemoryEdit(
        DECISIONS,
        { body: "Use Postgres.", baseVersion: 3 },
        { body: "Use SQLite." },
        true,
      ),
    ).toEqual({ body: "Use SQLite.", baseVersion: 3 });

    const start = { field: "body", shown: "Use SQLite.", version: 3 } as const;
    expect(chooseMemoryBaseVersion({ ...DECISIONS, gist: "choices", version: 5 }, start)).toBe(5);
    expect(
      chooseMemoryBaseVersion({ ...DECISIONS, body: "Use Postgres.", version: 5 }, start),
    ).toBe(3);

    const edits = { documents: { core: { body: "x", baseVersion: 1 } }, newTopic: null };
    expect(replaceDocumentEdit(edits, "decisions", { gist: "decisions", baseVersion: 3 })).toEqual({
      documents: {
        core: { body: "x", baseVersion: 1 },
        decisions: { gist: "decisions", baseVersion: 3 },
      },
      newTopic: null,
    });
    expect(replaceDocumentEdit(edits, "core", {})).toEqual(NO_MEMORY_EDITS);
  });

  it("builds memory writes, drops saved edits while keeping in-flight typing, and rebases after conflict", () => {
    expect(buildMemoryWrite(DECISIONS, { gist: "decisions", baseVersion: 3 })).toEqual({
      body: "Use SQLite.",
      gist: "decisions",
      expectedVersion: 3,
    });
    expect(buildMemoryWrite(DECISIONS, { body: "Use Postgres.", baseVersion: 3 })).toEqual({
      body: "Use Postgres.",
      expectedVersion: 3,
    });
    expect(buildMemoryWrite(CORE, { gist: "x", body: "Rogier, in Amsterdam." })).toEqual({
      body: "Rogier, in Amsterdam.",
      expectedVersion: 1,
    });
    expect(
      buildMemoryWrite({ ...DECISIONS, version: 5 }, { body: "Use Postgres.", baseVersion: 3 }),
    ).toMatchObject({ expectedVersion: 3 });

    const saved: MemoryDocument = { ...DECISIONS, body: "Use Postgres.", version: 4 };
    expect(
      dropSavedMemoryEdit(
        { gist: "decisions", body: "Use Postgres. And", baseVersion: 3 },
        { gist: "decisions", body: "Use Postgres.", expectedVersion: 3 },
        { ...saved, gist: "decisions" },
      ),
    ).toEqual({ body: "Use Postgres. And", baseVersion: 4 });

    const sent = buildMemoryWrite(DECISIONS, { body: "Use Postgres.", baseVersion: 3 });
    const reverted = mergeMemoryEdit(
      DECISIONS,
      { body: "Use Postgres.", baseVersion: 3 },
      { body: "Use SQLite." },
      true,
    );
    expect(dropSavedMemoryEdit(reverted, sent, saved)).toEqual({
      body: "Use SQLite.",
      baseVersion: 4,
    });
    expect(
      dropSavedMemoryEdit(
        { body: "Use Postgres.", baseVersion: 3 },
        { body: "Use Postgres.", expectedVersion: 3 },
        saved,
      ),
    ).toEqual({});

    expect(
      rebaseMemoryEdit({ body: "Use Postgres.", baseVersion: 3 }, { ...DECISIONS, version: 6 }),
    ).toEqual({ body: "Use Postgres.", baseVersion: 6 });
  });
});
