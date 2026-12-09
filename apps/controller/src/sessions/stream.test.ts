/**
 * Unit tests for the fold: which rows a reported event writes, and how the
 * open Requests change.
 *
 * These tests cover the rules, not the stored rows, so they run without a
 * database. The stored rows are tested end to end in
 * `sessions.integration.test.ts`, over a real socket.
 */
import { describe, expect, it } from "vitest";
import type { HarnessEvent } from "@hercule/protocol";
import type { SessionRequest } from "@hercule/contract";
import {
  DELTA_FLUSH_BYTES,
  attributeEvent,
  computeOpenRequestsAfter,
  fold,
  startTracking,
  type Folded,
  type RequestEvent,
  type Tracked,
} from "./stream";

const SESSION = "0199e0e7-0000-7000-8000-000000000001";

const TURN = "turn-1";

const base = { eventId: "e", sessionId: SESSION, at: "2026-09-07T10:00:00.000Z" };

const turnCompleted: RequestEvent = {
  ...base,
  _tag: "turn.completed",
  turnId: TURN,
  state: "completed",
};

const exited: RequestEvent = { ...base, _tag: "session.exited", reason: "stopped" };

const buildDelta = (itemId: string, text: string): HarnessEvent => ({
  ...base,
  _tag: "content.delta",
  turnId: TURN,
  itemId,
  streamKind: "assistant_text",
  delta: text,
});

const buildCompletedItem = (itemId: string): HarnessEvent => ({
  ...base,
  _tag: "item.completed",
  turnId: TURN,
  itemId,
  kind: "assistant_message",
  status: "completed",
});

const request = {
  requestId: "r1",
  itemId: "i1",
  kind: "command_approval",
  decisions: ["allow", "deny", "cancel"],
  detail: { command: "ls -la" },
} as const;

const opened: RequestEvent = { ...base, _tag: "request.opened", request };

const resolved: RequestEvent = {
  ...base,
  _tag: "request.resolved",
  requestId: "r1",
  decision: "allow",
};

/** Returns the event tags of the rows a fold wrote, in order. */
const listTags = (folded: Folded): ReadonlyArray<string> =>
  folded.rows.map((row) => row.event._tag);

/** Returns the merged text of each delta row a fold wrote. */
const listTexts = (folded: Folded): ReadonlyArray<string> =>
  folded.rows.flatMap((row) => (row.event._tag === "content.delta" ? [row.event.delta] : []));

/** Folds a list of events in order, and fails the test if the fold skips one. */
const applyEvents = (
  events: ReadonlyArray<readonly [number, HarnessEvent]>,
  from: Tracked = startTracking({ lastSeq: 0, base: 0 }),
): { readonly state: Tracked; readonly folds: ReadonlyArray<Folded> } => {
  let state = from;
  const folds: Array<Folded> = [];
  for (const [seq, event] of events) {
    const folded = fold(state, seq, event, undefined);
    expect(folded, `seq ${String(seq)} was skipped`).toBeDefined();
    folds.push(folded!);
    state = folded!.next;
  }
  return { state, folds };
};

describe("merging deltas", () => {
  it("keeps stream kinds apart and flushes on item end, turn boundary, and session exit", () => {
    // Two stream kinds on one item stay separate.
    const kinds = applyEvents([
      [1, buildDelta("i1", "said")],
      [2, { ...buildDelta("i1", "thought"), streamKind: "reasoning_text" } as HarnessEvent],
      [3, buildCompletedItem("i1")],
    ]);
    expect(listTexts(kinds.folds[2]!).toSorted(), "distinct stream kinds").toEqual([
      "said",
      "thought",
    ]);

    // Flushes only the ended item, and everything at a turn boundary.
    const boundaries = applyEvents([
      [1, buildDelta("i1", "one")],
      [2, buildDelta("i2", "two")],
      [3, buildCompletedItem("i1")],
      [4, turnCompleted],
    ]);
    expect(listTexts(boundaries.folds[2]!), "ended item").toEqual(["one"]);
    expect(listTexts(boundaries.folds[3]!), "turn boundary").toEqual(["two"]);

    // Flushes held text on session exit.
    const onExit = applyEvents([
      [1, buildDelta("i1", "tail")],
      [2, exited],
    ]);
    expect(listTags(onExit.folds[1]!), "session exit").toEqual(["content.delta", "session.exited"]);

    // Non-delta events are written verbatim.
    const usage: HarnessEvent = {
      ...base,
      _tag: "session.usage.updated",
      usage: { inputTokens: 10, outputTokens: 20 },
    };
    const verbatim = applyEvents([[1, usage]]);
    expect(verbatim.folds[0]!.rows, "verbatim event").toEqual([
      { seq: 1, at: base.at, event: usage },
    ]);
  });

  it("flushes at DELTA_FLUSH_BYTES on word breaks and handles oversized deltas", () => {
    // Exact flush threshold.
    const long = "x".repeat(DELTA_FLUSH_BYTES - 1);
    const exact = applyEvents([
      [1, buildDelta("i1", long)],
      [2, buildDelta("i1", "yz")],
    ]);
    expect(listTags(exact.folds[0]!), "below threshold").toEqual([]);
    expect(listTexts(exact.folds[1]!), "at threshold").toEqual([`${long}yz`]);
    expect(exact.state.buffers.size).toBe(0);
    expect(listTags(fold(exact.state, 3, buildCompletedItem("i1"), undefined)!)).toEqual([
      "item.completed",
    ]);

    // Word break flush keeps trailing partial word buffered.
    const words = "word ".repeat(DELTA_FLUSH_BYTES / 5 - 2);
    const wordBreak = applyEvents([
      [1, buildDelta("i1", `${words}datab`)],
      [2, buildDelta("i1", "ase migrated")],
      [3, buildCompletedItem("i1")],
    ]);
    expect(wordBreak.folds[1]!.rows, "word break first row").toMatchObject([
      { seq: 1, event: { delta: words } },
    ]);
    expect(wordBreak.state.buffers.size).toBe(0);
    expect(wordBreak.folds[2]!.rows, "word break remainder").toMatchObject([
      { seq: 2, event: { delta: "database migrated" } },
      { seq: 3, event: { _tag: "item.completed" } },
    ]);

    // Single oversized delta flushes held words then itself.
    const huge = "y".repeat(DELTA_FLUSH_BYTES * 3);
    const oversized = applyEvents([
      [1, buildDelta("i1", "held words")],
      [2, buildDelta("i1", huge)],
    ]);
    expect(oversized.folds[1]!.rows, "oversized delta").toMatchObject([
      { seq: 1, event: { delta: "held " } },
      { seq: 2, event: { delta: `words${huge}` } },
    ]);
    expect(oversized.state.buffers.size).toBe(0);
  });
});

describe("turn standing and subagent attribution", () => {
  const completedT1: RequestEvent = { ...turnCompleted, turnId: "T1" };
  const fresh = startTracking({ lastSeq: 0, base: 0 });
  const ofSubagent = <E extends HarnessEvent>(event: E): E => ({ ...event, subagentId: "a1" });

  it("handles turn.completed by standing and isolates subagent attribution and buffers", () => {
    // Past turn: recordOnly, no status change, main and subagent alike.
    const past = fold(fresh, 1, completedT1, "past")!;
    expect(past.recordOnly, "past turn").toBe(true);
    expect(past.status).toBeUndefined();
    expect(past.rows).toEqual([{ seq: 1, at: base.at, event: completedT1 }]);
    expect(fold(fresh, 1, { ...completedT1, subagentId: "a1" }, "past")!.recordOnly).toBe(true);

    // Current or unknown turn ends the turn.
    for (const standing of ["current", "unknown"] as const) {
      const folded = fold(fresh, 1, completedT1, standing)!;
      expect(folded.recordOnly, standing).toBe(false);
      expect(folded.status, standing).toBe("idle");
    }

    // Subagent introduction is attributed to its parent.
    const introduced = { ...base, _tag: "subagent.started", subagentId: "a2" } as const;
    expect(attributeEvent(introduced)).toBeUndefined();
    expect(attributeEvent({ ...introduced, parentSubagentId: "a1" })).toBe("a1");

    // Subagent deltas stay separate from main deltas on the same itemId.
    const separate = applyEvents([
      [1, buildDelta("i1", "main ")],
      [2, ofSubagent(buildDelta("i1", "sub "))],
      [3, buildDelta("i1", "again")],
    ]);
    expect(separate.folds.every((folded) => folded.rows.length === 0)).toBe(true);
    expect(separate.state.buffers.size).toBe(2);

    // Subagent buffers flush only on their own boundaries or session exit.
    const subFlush = applyEvents([
      [1, buildDelta("i1", "main")],
      [2, ofSubagent(buildDelta("i1", "sub"))],
      [3, ofSubagent(buildCompletedItem("i1"))],
      [4, ofSubagent(buildDelta("i2", "more"))],
      [5, turnCompleted],
    ]);
    expect(listTexts(subFlush.folds[2]!)).toEqual(["sub"]);
    expect(listTexts(subFlush.folds[4]!)).toEqual(["main"]);
    expect(subFlush.state.buffers.size).toBe(1);
    expect(listTexts(fold(subFlush.state, 6, exited, undefined)!)).toEqual(["more"]);
  });
});

describe("the open Requests", () => {
  const second = { ...request, requestId: "r2" } as const;
  const main: SessionRequest = request;
  const fromSubagent: SessionRequest = { ...second, subagentId: "a1" };

  it("tracks deduplication, per-agent turn completion, async vs blocking questions, exit, and no-op identity", () => {
    const open = [main];
    expect(computeOpenRequestsAfter(opened, open), "duplicate open").toBe(open);

    const both = [main, fromSubagent];
    expect(computeOpenRequestsAfter(turnCompleted, both), "main turn end").toEqual([fromSubagent]);
    expect(
      computeOpenRequestsAfter({ ...turnCompleted, subagentId: "a1" }, both),
      "subagent turn end",
    ).toEqual([main]);
    expect(
      computeOpenRequestsAfter({ ...turnCompleted, subagentId: "a9" }, both),
      "unrelated subagent",
    ).toBe(both);

    const question = {
      requestId: "q1",
      itemId: "i2",
      kind: "question",
      detail: {
        questions: [{ question: "Ship it?", header: "Ship", options: [], multiSelect: false }],
      },
    } as const;
    const asyncQ: SessionRequest = { ...question, async: true };
    const blockingQ: SessionRequest = { ...question, requestId: "q2" };
    expect(computeOpenRequestsAfter(turnCompleted, [main, asyncQ, blockingQ])).toEqual([asyncQ]);
    expect(computeOpenRequestsAfter(exited, [asyncQ])).toEqual([]);
    expect(computeOpenRequestsAfter({ ...resolved, requestId: "q1" }, [asyncQ])).toEqual([]);

    expect(computeOpenRequestsAfter(exited, both), "all closed on exit").toEqual([]);

    // No-op returns same reference so nothing is written.
    const empty: ReadonlyArray<SessionRequest> = [];
    expect(computeOpenRequestsAfter(turnCompleted, empty)).toBe(empty);
    expect(computeOpenRequestsAfter(exited, empty)).toBe(empty);
    expect(computeOpenRequestsAfter(resolved, empty)).toBe(empty);
  });
});
