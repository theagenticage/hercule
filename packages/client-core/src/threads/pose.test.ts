/**
 * Tests `decideThreadPose` and `decideThreadRowEnd`, which map a thread's
 * session and its runner to the pose its face shows and to what the end of
 * its sidebar row shows. The rules are checked in order, so each test names
 * the rule it proves, and the tests that combine two rules prove which one
 * wins.
 */
import { describe, expect, it } from "vitest";
import type { OpenRequest, Runner, Session } from "@hercule/contract";
import {
  decideThreadPose,
  decideThreadRowEnd,
  decideThreadRowStatus,
  describePose,
  isAbsentPose,
  POSES,
  type Pose,
} from "./pose";
import { buildRunner, buildSession } from "./workspaces.testing";

const AT = "2026-09-10T09:00:00.000Z";

const REQUEST: OpenRequest = {
  requestId: "req-1",
  itemId: "tool-1",
  kind: "command_approval",
  decisions: ["allow", "deny"],
  detail: { command: "git push" },
};

const ONLINE = buildRunner("r-moss", "moss");
const OFFLINE: Runner = { ...ONLINE, connectivity: "offline" };
const UNREACHABLE: Runner = { ...ONLINE, connectivity: "unreachable" };

const buildThread = (over: Partial<Session>): Session =>
  buildSession({ id: "s-1", lastActivityAt: AT, ...over });

const decideRow = (thread: Session, runner: Runner | undefined) => ({
  pose: decideThreadPose(thread, runner),
  end: decideThreadRowEnd(thread, runner),
});

describe("pose", () => {
  it("maps session status, open requests, resumability, and runner connectivity to pose and row end", () => {
    // Waiting wins over offline and includes subagent requests
    expect(decideRow(buildThread({ status: "busy", openRequests: [REQUEST] }), ONLINE)).toEqual({
      pose: "waiting",
      end: { kind: "mark", mark: "waiting" },
    });
    expect(decideRow(buildThread({ status: "busy", openRequests: [REQUEST] }), OFFLINE)).toEqual({
      pose: "waiting",
      end: { kind: "mark", mark: "waiting" },
    });
    expect(
      decideRow(
        buildThread({ status: "busy", openRequests: [{ ...REQUEST, subagentId: "a-1" }] }),
        ONLINE,
      ),
    ).toEqual({ pose: "waiting", end: { kind: "mark", mark: "waiting" } });

    // Held, non-resumable exited, and disconnected resumable exited -> away + age
    expect(
      decideRow(buildThread({ status: "exited", resumable: true, resumeHeld: true }), ONLINE),
    ).toEqual({ pose: "away", end: { kind: "age", at: AT } });
    expect(decideRow(buildThread({ status: "exited", resumable: false }), ONLINE)).toEqual({
      pose: "away",
      end: { kind: "age", at: AT },
    });
    expect(decideRow(buildThread({ status: "exited", resumable: false }), OFFLINE)).toEqual({
      pose: "away",
      end: { kind: "age", at: AT },
    });
    for (const runner of [OFFLINE, UNREACHABLE]) {
      expect(
        decideRow(buildThread({ status: "exited", resumable: true }), runner),
        runner.connectivity,
      ).toEqual({ pose: "away", end: { kind: "age", at: AT } });
    }

    // Active statuses on disconnected runners -> away + offline
    for (const status of ["queued", "starting", "idle", "busy"] as const) {
      for (const runner of [OFFLINE, UNREACHABLE]) {
        expect(
          decideRow(buildThread({ status }), runner),
          `${status} ${runner.connectivity}`,
        ).toEqual({ pose: "away", end: { kind: "word", word: "offline" } });
      }
    }

    // Online & unknown runner states
    expect(decideRow(buildThread({ status: "exited", resumable: true }), ONLINE)).toEqual({
      pose: "asleep",
      end: { kind: "age", at: AT },
    });
    expect(decideRow(buildThread({ status: "queued" }), ONLINE)).toEqual({
      pose: "working",
      end: { kind: "word", word: "queued" },
    });
    for (const status of ["starting", "busy"] as const) {
      expect(decideRow(buildThread({ status }), ONLINE), status).toEqual({
        pose: "working",
        end: { kind: "mark", mark: "working" },
      });
    }
    expect(decideRow(buildThread({ status: "idle" }), ONLINE)).toEqual({
      pose: "idle",
      end: { kind: "age", at: AT },
    });
    expect(decideRow(buildThread({ status: "busy" }), undefined)).toEqual({
      pose: "working",
      end: { kind: "mark", mark: "working" },
    });
    expect(decideRow(buildThread({ status: "exited", resumable: true }), undefined)).toEqual({
      pose: "asleep",
      end: { kind: "age", at: AT },
    });
  });

  it("derives row status, assistive pose descriptions, and absent poses", () => {
    const QUESTION: OpenRequest = {
      ...REQUEST,
      requestId: "req-2",
      kind: "question",
      detail: {
        questions: [{ question: "Which one?", header: "Pick", options: [], multiSelect: false }],
      },
    };
    const status = (openRequests: OpenRequest[]) =>
      decideThreadRowStatus(buildThread({ status: "busy", openRequests }), ONLINE);
    expect(status([QUESTION, REQUEST])).toBe("question");
    expect(status([REQUEST, QUESTION])).toBe("approval");
    expect(decideThreadRowStatus(buildThread({ status: "busy" }), ONLINE)).toBe("working");
    expect(decideThreadRowStatus(buildThread({ status: "queued" }), ONLINE)).toBe("queued");
    expect(decideThreadRowStatus(buildThread({ status: "idle" }), OFFLINE)).toBe("offline");
    expect(decideThreadRowStatus(buildThread({ status: "idle" }), ONLINE)).toBe("age");

    const words: Record<Pose, string> = {
      working: "working",
      waiting: "waiting on you",
      idle: "idle",
      asleep: "asleep",
      failed: "failed",
      paused: "paused",
      done: "done",
      away: "can't be reached",
    };
    expect(Object.fromEntries(POSES.map((pose) => [pose, describePose(pose)]))).toEqual(words);
    expect(POSES.filter(isAbsentPose)).toEqual(["asleep", "away"]);
  });
});
