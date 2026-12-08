/**
 * Tests where the work in progress and the assistants sit in the Office.
 */
import { describe, expect, it } from "vitest";
import type { RunSummary, Session } from "@hercule/contract";
import { buildAssistantRows, type AssistantRow } from "../assistants/rows";
import { decideOfficeSeating, type OfficeRoom } from "./seating";
import type { Worker } from "./work";
import {
  MOSS,
  OPS_PROJECT,
  PRIMARY,
  THREAD_3F1,
  WEBSHOP_PROJECT,
  buildRunner,
  buildSession,
} from "../threads/workspaces.testing";
import {
  OFFICE_WORKSPACES,
  REQUEST,
  buildAssistantSession,
  buildRun,
  buildStepSession,
  buildTimestamp,
  listFixtureWork,
} from "./work.testing";

const seat = (
  sessions: readonly Session[],
  runners = [MOSS],
  assistants: readonly AssistantRow[] = [],
  liveRuns: readonly RunSummary[] = [],
) =>
  decideOfficeSeating({
    work: listFixtureWork(sessions, liveRuns, runners),
    projects: [WEBSHOP_PROJECT, OPS_PROJECT],
    workspaces: OFFICE_WORKSPACES,
    assistants,
  });

const listDesks = (room: OfficeRoom | undefined): readonly Worker[] =>
  room?.work.flatMap((piece) => piece.workers) ?? [];

const listRooms = (sessions: readonly Session[]) =>
  seat(sessions).rooms.map((room) => ({
    projectId: room.projectId,
    name: room.name,
    desks: listDesks(room).map((desk) => desk.session.id),
  }));

describe("decideOfficeSeating", () => {
  it("seats threads into project rooms, groups by workspace, queues waiting requests (including subagent requests), and sends resting threads to the Lounge", () => {
    expect(
      listRooms([
        buildSession({ id: "s-loose" }),
        buildSession({
          id: "s-keys",
          projectId: OPS_PROJECT.id,
          lastActivityAt: buildTimestamp(9),
        }),
        buildSession({ id: "s-bun", projectId: WEBSHOP_PROJECT.id }),
      ]),
    ).toEqual([
      { projectId: WEBSHOP_PROJECT.id, name: "webshop", desks: ["s-bun"] },
      { projectId: OPS_PROJECT.id, name: "ops", desks: ["s-keys"] },
      { projectId: null, name: "No project", desks: ["s-loose"] },
    ]);

    expect(listRooms([buildSession({ id: "s-orphan", projectId: "p-gone" })])).toEqual([
      { projectId: null, name: "No project", desks: ["s-orphan"] },
    ]);

    const inWebshop = (id: string, workspaceId: string | null, minute: number) =>
      buildSession({
        id,
        projectId: WEBSHOP_PROJECT.id,
        workspaceId,
        createdAt: buildTimestamp(minute),
      });
    expect(
      listRooms([
        inWebshop("s-no-workspace", null, 0),
        inWebshop("s-primary-new", PRIMARY.id, 4),
        inWebshop("s-primary-old", PRIMARY.id, 1),
        inWebshop("s-worktree-new", THREAD_3F1.id, 3),
        inWebshop("s-worktree-old", THREAD_3F1.id, 2),
      ])[0]?.desks,
    ).toEqual([
      "s-worktree-old",
      "s-worktree-new",
      "s-primary-old",
      "s-primary-new",
      "s-no-workspace",
    ]);

    const subagentQueued = seat([
      buildSession({ id: "s-recent", openRequests: [REQUEST], lastActivityAt: buildTimestamp(5) }),
      buildSession({ id: "s-calm", lastActivityAt: buildTimestamp(0) }),
      buildSession({
        id: "s-subagent",
        status: "busy",
        openRequests: [{ ...REQUEST, requestId: "req-2", subagentId: "agent-1" }],
        lastActivityAt: buildTimestamp(3),
      }),
      buildSession({ id: "s-long", openRequests: [REQUEST], lastActivityAt: buildTimestamp(1) }),
    ]);
    expect(subagentQueued.queue).toEqual(["s-long", "s-subagent", "s-recent"]);
    expect(
      subagentQueued.rooms.flatMap(listDesks).find((desk) => desk.session.id === "s-subagent")
        ?.pose,
    ).toBe("waiting");

    const resting = seat([
      buildSession({ id: "s-idle", status: "idle", createdAt: buildTimestamp(1) }),
      buildSession({ id: "s-busy", status: "busy", createdAt: buildTimestamp(2) }),
      buildSession({
        id: "s-asleep",
        status: "exited",
        resumable: true,
        createdAt: buildTimestamp(3),
      }),
      buildSession({ id: "s-away", status: "exited", createdAt: buildTimestamp(4) }),
    ]);
    expect(resting.lounge).toEqual(["s-idle", "s-asleep", "s-away"]);
    expect(listDesks(resting.rooms[0]).map((desk) => desk.session.id)).toEqual([
      "s-idle",
      "s-busy",
      "s-asleep",
      "s-away",
    ]);
  });

  it("seats assistants only in the Secretariat in sidebar order and queues waiting assistants alongside threads", () => {
    const cove = { ...buildRunner("r-cove", "cove"), connectivity: "offline" as const };
    const ASSISTANTS = [
      { id: "a-working", name: "Wren" },
      { id: "a-waiting", name: "Ada" },
      { id: "a-idle", name: "Otto" },
      { id: "a-asleep", name: "Mila" },
      { id: "a-away", name: "Bea" },
      { id: "a-new", name: "Cleo" },
    ];
    const sessions = [
      buildAssistantSession("a-working", { status: "busy" }),
      buildAssistantSession("a-waiting", { status: "busy", openRequests: [REQUEST] }),
      buildAssistantSession("a-idle", { status: "idle" }),
      buildAssistantSession("a-asleep", { status: "exited", resumable: true }),
      buildAssistantSession("a-away", { status: "idle", runnerId: cove.id }),
    ];
    const rows = buildAssistantRows(
      ASSISTANTS,
      new Map(sessions.map((session) => [session.agentId!, session])),
      [MOSS, cove],
    );

    const { secretariat, rooms, lounge } = seat(sessions, [MOSS, cove], [...rows].reverse());
    expect(secretariat.map((row) => [row.id, row.pose])).toEqual([
      ["a-waiting", "waiting"],
      ["a-away", "away"],
      ["a-new", "idle"],
      ["a-asleep", "asleep"],
      ["a-idle", "idle"],
      ["a-working", "working"],
    ]);
    expect(rooms).toEqual([]);
    expect(lounge).toEqual([]);

    const noSession = seat([], [MOSS], buildAssistantRows(ASSISTANTS.slice(-1), new Map(), [MOSS]));
    expect(noSession.secretariat).toEqual([
      { id: "a-new", name: "Cleo", pose: "idle", session: null },
    ]);
    expect(noSession.queue).toEqual([]);

    const waitingRows = buildAssistantRows(
      [
        { id: "a-ada", name: "Ada" },
        { id: "a-bea", name: "Bea" },
      ],
      new Map([
        [
          "a-ada",
          buildAssistantSession("a-ada", {
            openRequests: [REQUEST],
            lastActivityAt: buildTimestamp(2),
          }),
        ],
        [
          "a-bea",
          buildAssistantSession("a-bea", {
            openRequests: [REQUEST],
            lastActivityAt: buildTimestamp(1),
          }),
        ],
      ]),
      [MOSS],
    );
    const queued = seat(
      [
        buildSession({
          id: "s-recent",
          openRequests: [REQUEST],
          lastActivityAt: buildTimestamp(3),
        }),
        buildSession({ id: "s-long", openRequests: [REQUEST], lastActivityAt: buildTimestamp(0) }),
        buildSession({ id: "s-tie", openRequests: [REQUEST], lastActivityAt: buildTimestamp(1) }),
      ],
      [MOSS],
      waitingRows,
    );
    expect(queued.queue).toEqual(["s-long", "a-bea", "s-tie", "a-ada", "s-recent"]);
  });

  it("seats a run's sessions together alongside threads and routes them to queue and lounge", () => {
    const { rooms, queue, lounge } = seat(
      [
        buildSession({ id: "s-thread", projectId: WEBSHOP_PROJECT.id, workspaceId: PRIMARY.id }),
        buildStepSession("s-review", "run-1", {
          status: "busy",
          openRequests: [REQUEST],
          createdAt: buildTimestamp(2),
        }),
        buildStepSession("s-plan", "run-1", { status: "exited", createdAt: buildTimestamp(1) }),
      ],
      [MOSS],
      [],
      [buildRun("run-1")],
    );

    expect(rooms.map((room) => room.work.map((piece) => piece.id))).toEqual([
      ["run-1", "s-thread"],
    ]);
    expect(listDesks(rooms[0]).map((desk) => desk.session.id)).toEqual([
      "s-plan",
      "s-review",
      "s-thread",
    ]);
    expect(queue).toEqual(["s-review"]);
    expect(lounge).toEqual(["s-plan", "s-thread"]);
  });
});
