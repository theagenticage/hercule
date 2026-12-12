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

  it("finds the latest whole turns among rows read newest first, only when they stand alone", () => {
    /** A row at `position` that ends the turn `turnId`, which `buildRow(n)` starts as `tn`. */
    const buildEndRow = (position: number, turnId: string): TranscriptRow => ({
      position,
      at: "2026-09-08T10:00:00.000Z",
      event: {
        _tag: "turn.completed",
        eventId: `e${position}`,
        sessionId: "01a06d02-b100-7000-8000-000000000001",
        at: "2026-09-08T10:00:00.000Z",
        turnId,
        state: "completed",
      },
    });
    // Newest first: the turn started at 7 ends at 8, the one started at 5 at
    // 6, and 4 ends a turn started before the rows read.
    const read = [buildEndRow(8, "t7"), buildRow(7), buildEndRow(6, "t5"), buildRow(5)];
    expect(listPositions(collectLatestTurns([...read, buildEndRow(4, "t1")]))).toEqual([
      5, 6, 7, 8,
    ]);

    // No turn start read yet: nothing can be shown whole.
    expect(collectLatestTurns([buildEndRow(9, "t1")])).toEqual([]);

    // A row naming a turn whose start the rows do not hold: an earlier
    // turn's late end, or a turn whose start was lost. Only the earlier
    // rows can tell, so nothing is shown until they are read.
    expect(collectLatestTurns([buildEndRow(9, "t1"), ...read])).toEqual([]);
    expect(collectLatestTurns([buildEndRow(9, "t1"), ...read, buildRow(1)])).toHaveLength(6);
  });
});
