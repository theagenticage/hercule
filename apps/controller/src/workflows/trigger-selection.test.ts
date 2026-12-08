/**
 * Tests which events a start trigger wants before its filter runs: the kind
 * must match, a named Connection must be the event's, and a `cron.tick` is
 * wanted only by the trigger it was written for, and only when the Scheduler
 * wrote it.
 */
import { describe, expect, it } from "vitest";
import { ANY_CONNECTION, DEFAULT_SPAWN_BOUND, type Event } from "@hercule/contract";
import type { RoutableStartTrigger } from "./repository";
import { admitsEvent } from "./trigger-selection";

const WORKFLOW_ID = "0199e0e7-0000-7000-8000-00000000a001";
const OTHER_WORKFLOW_ID = "0199e0e7-0000-7000-8000-00000000a002";
const CONNECTION_ID = "0199e0e7-0000-7000-8000-00000000c001";
const OTHER_CONNECTION_ID = "0199e0e7-0000-7000-8000-00000000c002";

/** Returns a start trigger on `github.issue.opened`, with `fields` replacing the defaults. */
const buildTrigger = (fields: Partial<RoutableStartTrigger> = {}): RoutableStartTrigger => ({
  workflowId: WORKFLOW_ID,
  triggerId: "on-issue",
  spawnBound: DEFAULT_SPAWN_BOUND,
  eventKind: "github.issue.opened",
  connectionId: undefined,
  filter: undefined,
  inputs: {},
  hasEvaluationError: false,
  ...fields,
});

/** Returns a `github.issue.opened` event through `CONNECTION_ID`, with `fields` replacing the defaults. */
const buildEvent = (fields: Partial<Event> = {}): Event => ({
  id: 1,
  source: "github",
  connectionId: CONNECTION_ID,
  system: "github",
  kind: "github.issue.opened",
  occurredAt: "2026-09-01T09:00:00.000Z",
  receivedAt: "2026-09-01T09:00:01.000Z",
  dedupKey: "delivery-1",
  refs: [],
  url: null,
  title: null,
  author: null,
  payload: {},
  raw: null,
  actor: null,
  ...fields,
});

/** Returns the `cron.tick` the Scheduler writes for trigger `nightly` of `WORKFLOW_ID`, with `fields` replacing the defaults. */
const buildCronTick = (fields: Partial<Event> = {}): Event =>
  buildEvent({
    source: "cron",
    connectionId: null,
    system: "cron",
    kind: "cron.tick",
    dedupKey: `${WORKFLOW_ID}/nightly/2026-09-01T09:00:00.000Z`,
    payload: {
      workflowId: WORKFLOW_ID,
      triggerId: "nightly",
      scheduledFor: "2026-09-01T09:00:00.000Z",
      previousFiredAt: null,
    },
    ...fields,
  });

const CRON_TRIGGER = buildTrigger({ triggerId: "nightly", eventKind: "cron.tick" });

describe("admitsEvent", () => {
  it("matches event kind and Connection constraints", () => {
    expect(
      admitsEvent(buildTrigger(), buildEvent({ kind: "github.issue.closed" })),
      "other kind",
    ).toBe(false);
    expect(
      admitsEvent(buildTrigger({ connectionId: CONNECTION_ID }), buildEvent()),
      "matching connection",
    ).toBe(true);
    expect(
      admitsEvent(
        buildTrigger({ connectionId: CONNECTION_ID }),
        buildEvent({ connectionId: OTHER_CONNECTION_ID }),
      ),
      "other connection",
    ).toBe(false);
    expect(
      admitsEvent(
        buildTrigger({ connectionId: CONNECTION_ID }),
        buildEvent({ connectionId: null }),
      ),
      "no connection when trigger names one",
    ).toBe(false);

    for (const connectionId of [undefined, ANY_CONNECTION]) {
      const trigger = buildTrigger({ connectionId });
      expect(admitsEvent(trigger, buildEvent()), `connection=${String(connectionId)}`).toBe(true);
      expect(
        admitsEvent(trigger, buildEvent({ connectionId: OTHER_CONNECTION_ID })),
        `other connection with ${String(connectionId)}`,
      ).toBe(true);
      expect(
        admitsEvent(trigger, buildEvent({ connectionId: null })),
        `null connection with ${String(connectionId)}`,
      ).toBe(true);
    }
  });

  it("admits only cron ticks written by the Scheduler for this exact workflow and trigger", () => {
    const tick = buildCronTick();
    expect(admitsEvent(CRON_TRIGGER, tick), "matching cron tick").toBe(true);
    expect(admitsEvent(CRON_TRIGGER, buildCronTick({ source: "manual" })), "non-cron source").toBe(
      false,
    );
    expect(
      admitsEvent(CRON_TRIGGER, { ...tick, payload: { ...tick.payload, triggerId: "hourly" } }),
      "other triggerId",
    ).toBe(false);
    expect(
      admitsEvent(CRON_TRIGGER, {
        ...tick,
        payload: { ...tick.payload, workflowId: OTHER_WORKFLOW_ID },
      }),
      "other workflowId",
    ).toBe(false);
    expect(admitsEvent(CRON_TRIGGER, buildCronTick({ payload: {} })), "empty payload").toBe(false);
  });
});
