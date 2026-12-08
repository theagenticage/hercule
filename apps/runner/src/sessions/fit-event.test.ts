import { describe, expect, it } from "vitest";
import { Schema } from "effect";
import { MAX_FRAME_BYTES, RunnerToController, type HarnessEvent } from "@hercule/protocol";
import { fitEventToFrame } from "./fit-event";

const SESSION = "0199e0e7-0000-7000-8000-0000000000ff";
const at = "2026-10-08T10:00:00.000Z";

const encodeFrame = Schema.encodeUnknownSync(RunnerToController);

/**
 * Measures an event the way the socket sends it: the frame encoded with the
 * protocol schema, then written as JSON. Encoding also fails on an event the
 * protocol would refuse, such as a warning whose message is too long.
 */
const measureSentBytes = (event: HarnessEvent): number =>
  Buffer.byteLength(
    JSON.stringify(encodeFrame({ _tag: "sessionEvent", seq: Number.MAX_SAFE_INTEGER, event })),
  );

/** Fits `event` and checks the guarantee: every returned event fits in one frame. */
const fitAndCheck = (event: HarnessEvent): ReadonlyArray<HarnessEvent> => {
  const fitted = fitEventToFrame(event);
  for (const one of fitted) expect(measureSentBytes(one)).toBeLessThanOrEqual(MAX_FRAME_BYTES);
  return fitted;
};

/** A string that takes `bytes` bytes of JSON. */
const buildText = (bytes: number): string => "x".repeat(bytes);

const RAW = { source: "claude.sdk.message", payload: { blob: buildText(MAX_FRAME_BYTES) } };

const buildDelta = (delta: string, extra: Partial<HarnessEvent> = {}): HarnessEvent =>
  ({
    _tag: "content.delta",
    eventId: "e-delta",
    sessionId: SESSION,
    at,
    subagentId: "agent-1",
    turnId: "t-1",
    itemId: "i-1",
    streamKind: "assistant_text",
    delta,
    ...extra,
  }) as HarnessEvent;

const buildItemCompleted = (extra: Partial<HarnessEvent>): HarnessEvent =>
  ({
    _tag: "item.completed",
    eventId: "e-item",
    sessionId: SESSION,
    at,
    turnId: "t-1",
    itemId: "toolu_01",
    kind: "tool_call",
    status: "completed",
    ...extra,
  }) as HarnessEvent;

type Warning = Extract<HarnessEvent, { readonly _tag: "runtime.warning" }>;
type Delta = Extract<HarnessEvent, { readonly _tag: "content.delta" }>;
type TurnCompleted = Extract<HarnessEvent, { readonly _tag: "turn.completed" }>;

/** Native ids too many to fit in one frame: their number has no bound. */
const MANY_REFS = Object.fromEntries(
  Array.from({ length: 5000 }, (_, index) => [`ref-${String(index)}`, buildText(500)]),
);

const expectWarning = (event: HarnessEvent | undefined): Warning => {
  expect(event?._tag).toBe("runtime.warning");
  return event as Warning;
};

describe("fitting an event into one frame", () => {
  it("returns fitting events unchanged, and strips raw/detail in order for oversized items", () => {
    const small = buildDelta("hello", { raw: { source: "x", payload: { small: true } } });
    expect(fitAndCheck(small), "small event unchanged").toEqual([small]);

    // 1. Raw-only drop preserves detail and attributes warning to subagent + turn.
    {
      const event = buildItemCompleted({
        subagentId: "agent-1",
        detail: { content: "ok" },
        raw: RAW,
      });
      const [item, warning, ...rest] = fitAndCheck(event);
      expect(rest).toEqual([]);
      expect(item).not.toHaveProperty("raw");
      expect(item).toEqual({ ...event, raw: undefined });
      expect(expectWarning(warning)).toMatchObject({
        sessionId: SESSION,
        subagentId: "agent-1",
        turnId: "t-1",
        at,
      });
      expect(warning?.eventId).not.toBe(event.eventId);
      expect((warning as Warning).message).toBe(
        "A tool call result was 2.01 MiB, too large to send (the limit is 2 MiB), so its raw data was left out. Item toolu_01.",
      );
    }

    // 2. Both detail and raw dropped.
    {
      const event = buildItemCompleted({
        detail: { content: buildText(MAX_FRAME_BYTES) },
        raw: RAW,
      });
      const [item, warning, ...rest] = fitAndCheck(event);
      expect(rest).toEqual([]);
      expect(item).not.toHaveProperty("detail");
      expect(item).not.toHaveProperty("raw");
      expect(item).toMatchObject({
        _tag: "item.completed",
        itemId: "toolu_01",
        status: "completed",
      });
      expect(expectWarning(warning).message).toMatch(
        /^A tool call result was 4\.\d\d MiB, too large to send \(the limit is 2 MiB\), so its output and raw data were left out\. Item toolu_01\.$/,
      );
    }

    // 3. Detail-only, item.started, item.updated, vowel article ("An"), and subagent parent routing.
    {
      const [, detailOnly] = fitAndCheck(
        buildItemCompleted({ detail: { content: buildText(MAX_FRAME_BYTES) } }),
      );
      expect(expectWarning(detailOnly).message).toMatch(
        /, so its output was left out\. Item toolu_01\.$/,
      );

      const [started, startedWarn] = fitAndCheck(
        buildItemCompleted({
          _tag: "item.started",
          detail: { input: buildText(MAX_FRAME_BYTES) },
          raw: RAW,
        }),
      );
      expect(started).not.toHaveProperty("detail");
      expect(expectWarning(startedWarn).message).toMatch(
        /^A tool call input was 4\.\d\d MiB, .*, so its details and raw data were left out\. Item toolu_01\.$/,
      );

      const [updated, updatedWarn, ...rest] = fitAndCheck(
        buildItemCompleted({
          _tag: "item.updated",
          kind: "todo_list",
          detail: { steps: [{ text: buildText(MAX_FRAME_BYTES), status: "pending" }] },
        }),
      );
      expect(rest).toEqual([]);
      expect(updated).toMatchObject({
        _tag: "item.updated",
        kind: "todo_list",
        itemId: "toolu_01",
      });
      expect(updated).not.toHaveProperty("detail");
      expect(expectWarning(updatedWarn).message).toMatch(
        /^A todo list update was 2\.\d\d MiB, .*, so its details were left out\. Item toolu_01\.$/,
      );

      const [, vowelWarn] = fitAndCheck(
        buildItemCompleted({ kind: "assistant_message", raw: RAW }),
      );
      expect(expectWarning(vowelWarn).message).toMatch(/^An assistant message result was /);

      const [, subWarn] = fitAndCheck({
        _tag: "subagent.started",
        eventId: "e-sub",
        sessionId: SESSION,
        at,
        subagentId: "child",
        parentSubagentId: "parent",
        raw: RAW,
      });
      expect(expectWarning(subWarn).subagentId).toBe("parent");
    }
  });

  it("splits oversized deltas without breaking surrogate pairs and warns after pieces if raw was dropped", () => {
    const text = "\u0001".repeat(MAX_FRAME_BYTES / 2);
    const event = buildDelta(text);
    const pieces = fitAndCheck(event) as ReadonlyArray<Delta>;
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.every((piece) => piece._tag === "content.delta")).toBe(true);
    expect(pieces.map((piece) => piece.delta).join("")).toBe(text);
    expect(pieces[0]?.eventId).toBe(event.eventId);
    expect(new Set(pieces.map((piece) => piece.eventId)).size).toBe(pieces.length);
    for (const piece of pieces) {
      expect(piece).toMatchObject({ subagentId: "agent-1", turnId: "t-1", itemId: "i-1" });
    }

    for (const surrogateText of [
      "😀".repeat(MAX_FRAME_BYTES),
      `a${"😀".repeat(MAX_FRAME_BYTES)}`,
    ]) {
      const split = fitAndCheck(buildDelta(surrogateText)) as ReadonlyArray<Delta>;
      expect(split.length).toBeGreaterThan(1);
      expect(split.map((piece) => piece.delta).join("")).toBe(surrogateText);
      for (const piece of split) {
        expect(piece.delta, "a piece ends in half a character").not.toMatch(/[\ud800-\udbff]$/);
        expect(piece.delta, "a piece starts with half a character").not.toMatch(/^[\udc00-\udfff]/);
      }
    }

    const withRaw = fitAndCheck(buildDelta(buildText(MAX_FRAME_BYTES), { raw: RAW }));
    const warning = expectWarning(withRaw.at(-1));
    expect(withRaw.slice(0, -1).every((e) => e._tag === "content.delta")).toBe(true);
    expect(warning.message).toMatch(
      /^A piece of streamed text was 4\.\d\d MiB, .*, so its raw data was left out\. Item i-1\.$/,
    );
  });

  it("replaces oversized structured results with schema-failure and drops native ids last", () => {
    const event: HarnessEvent = {
      _tag: "turn.completed",
      eventId: "e-turn",
      sessionId: SESSION,
      at,
      subagentId: "agent-1",
      turnId: "t-1",
      state: "completed",
      usage: { inputTokens: 1, outputTokens: 2 },
      structuredResult: { outcome: "ok", value: { text: buildText(MAX_FRAME_BYTES) } },
      raw: RAW,
    };
    const [turn, warning, ...rest] = fitAndCheck(event);
    expect(rest).toEqual([]);
    const { structuredResult, ...turnWithoutResult } = turn as TurnCompleted;
    expect(turnWithoutResult).toEqual({ ...event, raw: undefined, structuredResult: undefined });
    expect(structuredResult?.outcome).toBe("schema-failure");
    expect(structuredResult?.outcome === "schema-failure" && structuredResult.reason).toBe(
      "The turn's structured result was 2.01 MiB, too large to send (the limit is 2 MiB).",
    );
    expect(expectWarning(warning)).toMatchObject({ subagentId: "agent-1", turnId: "t-1" });
    expect((warning as Warning).message).toMatch(
      /^The end of a turn was 4\.\d\d MiB, too large to send \(the limit is 2 MiB\), so its structured result was replaced by a failure, and its raw data was left out\.$/,
    );

    const [turnRefs, turnRefsWarn] = fitAndCheck({
      _tag: "turn.completed",
      eventId: "e-turn",
      sessionId: SESSION,
      at,
      turnId: "t-1",
      state: "completed",
      structuredResult: { outcome: "ok", value: { text: buildText(MAX_FRAME_BYTES) } },
      harnessRefs: MANY_REFS,
    });
    expect(turnRefs).toMatchObject({ _tag: "turn.completed", turnId: "t-1" });
    expect(turnRefs).not.toHaveProperty("harnessRefs");
    expect(expectWarning(turnRefsWarn).message).toMatch(
      /, so its structured result was replaced by a failure, and its native ids were left out\.$/,
    );

    const [exit, exitWarning] = fitAndCheck({
      _tag: "session.exited",
      eventId: "e-exit",
      sessionId: SESSION,
      at,
      reason: "crash",
      harnessRefs: MANY_REFS,
    });
    expect(exit).toMatchObject({ _tag: "session.exited", reason: "crash" });
    expect(expectWarning(exitWarning).message).toMatch(
      /^The session's end was 2\.\d\d MiB, .*, so its native ids were left out\.$/,
    );
  });

  it("replaces an event that cannot be shrunk enough with the warning alone", () => {
    const event: HarnessEvent = {
      _tag: "request.opened",
      eventId: "e-request",
      sessionId: SESSION,
      at,
      request: {
        requestId: "r-1",
        itemId: "i-1",
        kind: "file_change_approval",
        detail: { paths: Array.from({ length: 5000 }, () => buildText(500)) },
        decisions: ["allow", "deny"],
      },
    };
    const [warning, ...rest] = fitAndCheck(event);

    expect(rest).toEqual([]);
    expect(expectWarning(warning)).toMatchObject({ sessionId: SESSION });
    expect(warning).not.toHaveProperty("subagentId");
    expect((warning as Warning).message).toMatch(
      /^A request was 2\.\d+ MiB, too large to send \(the limit is 2 MiB\), so it was left out\.$/,
    );
  });
});

describe("the files an edit changed", () => {
  it("keeps editedFiles when an item.completed loses its raw data, details and native ids", () => {
    // The largest set the protocol allows: 256 paths of 1024 characters, each
    // character taking three bytes of UTF-8.
    const editedFiles = Array.from({ length: 256 }, (_, index) => ({
      resourceId: "0199e0e7-0000-7000-8000-0000000000aa",
      path: `${String(index).padStart(3, "0")}${"€".repeat(1021)}`,
    }));
    const event = buildItemCompleted({
      kind: "file_change",
      editedFiles,
      detail: { path: "big.ts", content: buildText(MAX_FRAME_BYTES) },
      raw: RAW,
      harnessRefs: MANY_REFS,
    });

    const [fitted, warning] = fitAndCheck(event);

    expect(fitted).toMatchObject({ _tag: "item.completed", editedFiles });
    expect(fitted).not.toHaveProperty("detail");
    expectWarning(warning);
  });
});
