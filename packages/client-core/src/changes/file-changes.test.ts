/** Tests `findFileChangeAfter`, which finds the file edits that call for a new read of the changes. */
import { describe, expect, it } from "vitest";
import type { TranscriptRow } from "@hercule/contract";
import { findFileChangeAfter } from "./file-changes";

type ItemKind = Extract<TranscriptRow["event"], { _tag: "item.started" }>["kind"];

const AT = "2026-12-03T10:00:00.000Z";

const buildItemRow = (
  position: number,
  tag: "item.started" | "item.completed",
  kind: ItemKind,
): TranscriptRow => ({
  position,
  at: AT,
  event:
    tag === "item.started"
      ? {
          _tag: tag,
          eventId: `e${String(position)}`,
          sessionId: "s1",
          at: AT,
          turnId: "t1",
          itemId: `i${String(position)}`,
          kind,
          detail: {},
        }
      : {
          _tag: tag,
          eventId: `e${String(position)}`,
          sessionId: "s1",
          at: AT,
          turnId: "t1",
          itemId: `i${String(position)}`,
          kind,
          status: "completed",
          detail: {},
        },
});

describe("findFileChangeAfter", () => {
  const rows = [
    buildItemRow(1, "item.completed", "file_change"),
    buildItemRow(2, "item.started", "file_change"),
    buildItemRow(3, "item.completed", "command_execution"),
    buildItemRow(4, "item.completed", "file_change"),
    buildItemRow(5, "item.completed", "file_read"),
  ];

  it("returns the last completed file change after the position", () => {
    expect(findFileChangeAfter(rows, 0)).toBe(4);
    expect(findFileChangeAfter(rows, 3)).toBe(4);
  });

  it("returns undefined when no file change completed after the position", () => {
    expect(findFileChangeAfter(rows, 4)).toBeUndefined();
    expect(findFileChangeAfter(rows.slice(0, 3), 1)).toBeUndefined();
    expect(findFileChangeAfter([], -1)).toBeUndefined();
  });
});
