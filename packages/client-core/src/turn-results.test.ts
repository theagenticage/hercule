/**
 * Tests `listTurnResults`, which lists the Threads and their last turn ends
 * for the desktop app's turn result notifications.
 */
import { describe, expect, it } from "vitest";
import { buildSession } from "./threads/workspaces.testing";
import { listTurnResults } from "./turn-results";

const CREATED = "2026-12-12T09:00:00.000Z";
const ENDED = "2026-12-12T09:05:00.000Z";

/** A Thread whose last turn completed at `ENDED`, which the user has not seen. */
const FINISHED = buildSession({
  id: "s-1",
  title: "Fix the flaky upload test",
  createdAt: CREATED,
  seenThroughAt: CREATED,
  lastTurnEndedAt: ENDED,
  lastTurnState: "completed",
});

describe("listTurnResults", () => {
  it("lists each Thread by its title, with its last turn end, whether it was seen, and its snooze", () => {
    const seenFailed = buildSession({
      id: "s-2",
      title: "Upgrade Effect",
      createdAt: CREATED,
      seenThroughAt: ENDED,
      lastTurnEndedAt: ENDED,
      lastTurnState: "failed",
      snoozedAt: CREATED,
      snoozeId: "z-1",
    });
    const fields = { title: FINISHED.title, createdAt: CREATED, seenThroughAt: CREATED };
    const noTurnYet = buildSession({ id: "s-3", ...fields });
    // A turn that ended before the controller recorded how has no last turn.
    const unrecorded = buildSession({ id: "s-4", ...fields, lastTurnEndedAt: ENDED });
    expect(listTurnResults([FINISHED, seenFailed, noTurnYet, unrecorded])).toEqual([
      {
        sessionId: "s-1",
        title: "Fix the flaky upload test",
        lastTurn: { endedAt: ENDED, state: "completed" },
        seen: false,
        snooze: null,
      },
      {
        sessionId: "s-2",
        title: "Upgrade Effect",
        lastTurn: { endedAt: ENDED, state: "failed" },
        seen: true,
        snooze: { until: null },
      },
      {
        sessionId: "s-3",
        title: "Fix the flaky upload test",
        lastTurn: null,
        seen: true,
        snooze: null,
      },
      {
        sessionId: "s-4",
        title: "Fix the flaky upload test",
        lastTurn: null,
        seen: false,
        snooze: null,
      },
    ]);
  });

  it("leaves out Agent and run sessions and archived Threads", () => {
    const agentSession = { ...FINISHED, id: "s-agent", kind: "agent" as const, agentId: "a-1" };
    const runSession = { ...FINISHED, id: "s-run", kind: "run" as const, runId: "r-1" };
    const archived = { ...FINISHED, id: "s-archived", archived: { at: ENDED, by: "user" } };
    expect(
      listTurnResults([agentSession, runSession, archived, FINISHED]).map(
        (result) => result.sessionId,
      ),
    ).toEqual(["s-1"]);
  });
});
