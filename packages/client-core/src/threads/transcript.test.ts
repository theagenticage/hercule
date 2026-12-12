import { describe, expect, it } from "vitest";
import type { TranscriptRow } from "@hercule/contract";
import {
  classifyTranscriptPage,
  collectLatestTurns,
  findTranscriptAfterPosition,
  findNewRows,
  mergeTranscript,
} from "./transcript";

const buildRow = (position: number, eventId = `e${position}`): TranscriptRow => ({
  position,
  at: "2026-09-08T10:00:00.000Z",
  event: {
    _tag: "turn.started",
    eventId,
    sessionId: "01a06d02-b100-7000-8000-000000000001",
    at: "2026-09-08T10:00:00.000Z",
    turnId: `t${position}`,
  },
});

const listPositions = (rows: readonly TranscriptRow[]): number[] =>
  rows.map((each) => each.position);

describe("transcript", () => {
  it("merges, deduplicates, and finds new rows while preserving cached references when unchanged", () => {
    expect(
      listPositions(mergeTranscript([buildRow(1), buildRow(2)], [buildRow(3), buildRow(4)])),
    ).toEqual([1, 2, 3, 4]);
    expect(
      listPositions(
        mergeTranscript([buildRow(4), buildRow(5)], [buildRow(1), buildRow(2), buildRow(3)]),
      ),
    ).toEqual([1, 2, 3, 4, 5]);

    const held = [buildRow(1), buildRow(2)];
    const merged = mergeTranscript(held, [buildRow(2), buildRow(3)]);
    expect(listPositions(merged)).toEqual([1, 2, 3]);
    expect(merged[1]).toBe(held[1]);
    expect(mergeTranscript(held, [buildRow(1), buildRow(2)])).toBe(held);

    expect(
      listPositions(
        findNewRows([buildRow(1), buildRow(2)], [buildRow(4), buildRow(2), buildRow(3)]),
      ),
    ).toEqual([4, 3]);
  });

  it("computes after-position cursors and classifies incoming transcript pages", () => {
    expect(findTranscriptAfterPosition([buildRow(2), buildRow(5), buildRow(9)])).toBe(5);
    expect(findTranscriptAfterPosition([buildRow(7)])).toBe(0);
    expect(findTranscriptAfterPosition([])).toBeUndefined();

    const held = [buildRow(1), buildRow(2), buildRow(3)];
    expect(classifyTranscriptPage(held, [buildRow(3), buildRow(4)])).toBe("continuesHeldRows");
    expect(classifyTranscriptPage(held, [buildRow(3)])).toBe("continuesHeldRows");
    expect(classifyTranscriptPage([], [buildRow(1), buildRow(2)])).toBe("continuesHeldRows");
    expect(classifyTranscriptPage([], [])).toBe("continuesHeldRows");
    expect(classifyTranscriptPage([buildRow(1)], [buildRow(1), buildRow(2)])).toBe(
      "continuesHeldRows",
    );

    expect(classifyTranscriptPage(held, [buildRow(1), buildRow(2), buildRow(3), buildRow(4)])).toBe(
      "wholeTranscript",
    );
    expect(classifyTranscriptPage(held, [buildRow(1, "other"), buildRow(2, "other")])).toBe(
      "wholeTranscript",
    );

    expect(classifyTranscriptPage(held, [buildRow(3, "other"), buildRow(4)])).toBe("replacedLog");
    expect(classifyTranscriptPage(held, [buildRow(4), buildRow(5)])).toBe("replacedLog");
    expect(classifyTranscriptPage(held, [])).toBe("replacedLog");
  });

  it("splits rows read newest first at the oldest turn start among them", () => {
    const buildItemRow = (position: number): TranscriptRow => ({
      position,
      at: "2026-09-08T10:00:00.000Z",
      event: {
        _tag: "turn.completed",
        eventId: `e${position}`,
        sessionId: "01a06d02-b100-7000-8000-000000000001",
        at: "2026-09-08T10:00:00.000Z",
        turnId: "t",
        state: "completed",
      },
    });
    // Newest first: 9 and 8 belong to the turn started at 7, 6 to the turn started at 5.
    const newestFirst = [
      buildItemRow(9),
      buildItemRow(8),
      buildRow(7),
      buildItemRow(6),
      buildRow(5),
      buildItemRow(4),
      buildItemRow(3),
    ];
    const latest = collectLatestTurns(newestFirst);
    expect(listPositions(latest.rows)).toEqual([5, 6, 7, 8, 9]);
    expect(listPositions(latest.olderRowsNewestFirst)).toEqual([4, 3]);

    // No turn start read yet: nothing can be shown whole.
    const none = collectLatestTurns([buildItemRow(9), buildItemRow(8)]);
    expect(none.rows).toEqual([]);
    expect(listPositions(none.olderRowsNewestFirst)).toEqual([9, 8]);
  });
});
