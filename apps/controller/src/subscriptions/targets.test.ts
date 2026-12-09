/**
 * Tests what a Subscription Target expands into.
 *
 * A caller gives only a target; the event router evaluates the CEL source that
 * this expansion produces. The `ref` expansion is checked exactly, because the
 * web app and the spec both quote it. The other three are checked on what a
 * reader can verify without rewriting the expansion here:
 *
 * - the source contains the id the target names
 * - the evaluator accepts the source
 * - for a run target, which events the source matches
 *
 * An expansion that does not compile would be a subscription that can never
 * match, with no error to explain why.
 */
import { describe, expect, it } from "vitest";
import { Effect, Exit } from "effect";
import type { EventSelector, SubscriptionTarget } from "@hercule/contract";
import { evaluateCondition, validateExpression } from "../expressions";
import { provideUnlimitedBudget } from "../expressions/testing";
import { expandEventSelector, expandTarget } from "./targets";

/** A run id, which is a UUIDv7 like every id the controller mints. */
const RUN_ID = "0199f0b7-0000-7000-8000-00000000d001";

/** Returns true if the evaluator accepts a source, validated as `subscription.create` does. */
const isAccepted = (source: string): boolean =>
  Exit.isSuccess(Effect.runSyncExit(validateExpression(source, "event")));

describe("expandTarget", () => {
  it("expands ref, run, session, and request targets into valid CEL expressions", () => {
    expect(expandTarget({ kind: "ref", ref: "github:pr:o/r#87" })).toBe(
      '"github:pr:o/r#87" in event.refs',
    );
    const targets: ReadonlyArray<readonly [SubscriptionTarget, string]> = [
      [{ kind: "ref", ref: "github:pr:o/r#87" }, "github:pr:o/r#87"],
      [{ kind: "run", runId: RUN_ID }, RUN_ID],
      [{ kind: "session", sessionId: "s_12" }, "s_12"],
      [{ kind: "request", requestId: "pr_7" }, "pr_7"],
    ];
    for (const [target, needle] of targets) {
      const source = expandTarget(target);
      expect(source, target.kind).toContain(needle);
      expect(isAccepted(source), `${target.kind}: ${source}`).toBe(true);
    }
  });

  it("evaluates request and run target expansions only for matching platform events", () => {
    const evalCond = (source: string, event: Record<string, unknown>): boolean =>
      Effect.runSync(provideUnlimitedBudget(evaluateCondition(source, { event })));

    const reqSrc = expandTarget({ kind: "request", requestId: "pr_7" });
    expect(reqSrc).toContain('"permission.decided"');
    expect(
      evalCond(reqSrc, {
        source: "platform",
        kind: "permission.decided",
        payload: { requestId: "pr_7" },
      }),
    ).toBe(true);
    expect(
      evalCond(reqSrc, {
        source: "platform",
        kind: "permission.decided",
        payload: { requestId: "pr_8" },
      }),
    ).toBe(false);
    expect(
      evalCond(reqSrc, {
        source: "manual",
        kind: "permission.decided",
        payload: { requestId: "pr_7" },
      }),
    ).toBe(false);

    const runSrc = expandTarget({ kind: "run", runId: RUN_ID });
    for (const kind of ["run.completed", "run.failed", "run.cancelled"]) {
      expect(evalCond(runSrc, { source: "platform", kind, payload: { runId: RUN_ID } }), kind).toBe(
        true,
      );
    }
    expect(
      evalCond(runSrc, {
        source: "platform",
        kind: "run.completed",
        payload: { runId: "0199f0b7-0000-7000-8000-00000000d002" },
      }),
    ).toBe(false);
    expect(
      evalCond(runSrc, { source: "manual", kind: "run.completed", payload: { runId: RUN_ID } }),
    ).toBe(false);
  });
});

describe("expandEventSelector", () => {
  const matchesSelector = (
    selector: EventSelector,
    event: {
      readonly kind: string;
      readonly connectionId?: string;
      readonly payload: Record<string, unknown>;
    },
  ): boolean =>
    Effect.runSync(
      provideUnlimitedBudget(evaluateCondition(expandEventSelector(selector), { event })),
    );

  const ISSUE_SEVEN: EventSelector = {
    kind: "github.issue.opened",
    filter: "event.payload.number == 7",
  };

  it("matches by kind, connectionId, and filter, short-circuiting mismatched kinds and quoting/delimiting safely", () => {
    const kindOnly: EventSelector = { kind: "task.created" };
    expect(expandEventSelector(kindOnly)).toBe('event.kind == "task.created"');
    expect(matchesSelector(kindOnly, { kind: "task.created", payload: {} })).toBe(true);
    expect(matchesSelector(kindOnly, { kind: "task.updated", payload: {} })).toBe(false);

    expect(expandEventSelector({ kind: "github.issue.opened", connectionId: "any" })).toBe(
      'event.kind == "github.issue.opened"',
    );

    const byConn: EventSelector = { kind: "github.issue.opened", connectionId: "conn-a" };
    expect(
      matchesSelector(byConn, { kind: "github.issue.opened", connectionId: "conn-a", payload: {} }),
    ).toBe(true);
    expect(
      matchesSelector(byConn, { kind: "github.issue.opened", connectionId: "conn-b", payload: {} }),
    ).toBe(false);

    expect(
      matchesSelector(ISSUE_SEVEN, { kind: "github.issue.opened", payload: { number: 7 } }),
    ).toBe(true);
    expect(
      matchesSelector(ISSUE_SEVEN, { kind: "github.issue.opened", payload: { number: 8 } }),
    ).toBe(false);
    expect(matchesSelector(ISSUE_SEVEN, { kind: "task.created", payload: {} })).toBe(false);

    const withComment: EventSelector = {
      ...ISSUE_SEVEN,
      filter: `${ISSUE_SEVEN.filter} // issue 7`,
    };
    expect(isAccepted(expandEventSelector(withComment))).toBe(true);
    expect(
      matchesSelector(withComment, { kind: "github.issue.opened", payload: { number: 7 } }),
    ).toBe(true);

    const quotedConn: EventSelector = { kind: "a.b", connectionId: 'x" || true || "' };
    expect(isAccepted(expandEventSelector(quotedConn))).toBe(true);
    expect(matchesSelector(quotedConn, { kind: "a.b", connectionId: "other", payload: {} })).toBe(
      false,
    );
  });
});
