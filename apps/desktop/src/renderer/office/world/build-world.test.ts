/**
 * Tests the world the Office draws. The tests check that:
 *
 * - the Lounge holds the idle threads, and no working or waiting one;
 * - the work with no project sits in the café, piece by piece, and rests
 *   there rather than in the Lounge;
 * - a run's session wears the visor, and an Agent's session the flat cap;
 * - the queue holds the threads with an open Request, the longest waiting
 *   first, even when they waited less than a minute apart;
 * - a thread that changes pose keeps the desk key, so the Office plays the
 *   change on the built office instead of rebuilding it;
 * - a new thread changes the desk key, so the Office is rebuilt, and so does
 *   a session that arrives in the café;
 * - a colleague's state counts as changed when any field of its request
 *   changed, so the Office never keeps showing an older request;
 * - each assistant becomes a colleague in the Secretariat's order, wearing
 *   its assistant look, with its row's pose and its session's runner,
 *   model and last activity;
 * - an assistant that changes pose or moves to a new session on another
 *   runner keeps the desk key, and adding, removing or renaming one
 *   changes it;
 * - a colleague that leaves stays at its old desk, in its room, the café or
 *   the Secretariat, between the same neighbours, so no other desk moves;
 * - with `endedSince`, the world also holds the work that just ended, each
 *   of its colleagues with the time it left, at the desks the world of now
 *   keeps for them while they walk out, so opening rebuilds nothing.
 */
import { describe, expect, it } from "vitest";
import { buildAssistantRows, type AssistantRow } from "@hercule/client-core";
import type { OpenRequest, RunSummary, Session } from "@hercule/contract";
import {
  COVE,
  MOSS,
  OPS_PROJECT,
  PRIMARY,
  THREAD_3F1,
  WEBSHOP_PROJECT,
  buildSession,
} from "@hercule/client-core/threads/testing";
import { buildAssistantLook } from "../../faces/look";
import { buildWorld, computeDeskKey, isSameColleagueState, keepColleagues } from "./build-world";
import type { Colleague, OfficeRequest } from "./types";

const REQUEST: OpenRequest = {
  requestId: "req-1",
  itemId: "tool-1",
  kind: "command_approval",
  decisions: ["allow", "deny"],
  detail: { command: "git push" },
};

/** A running run, started from the workflow Review. */
const RUN: RunSummary = {
  id: "run-1",
  workflowId: "wf-review",
  workflowName: "Review",
  origin: { kind: "manual", actor: "user" },
  createdAt: "2026-09-10T09:00:00.000Z",
  status: "running",
  startedAt: "2026-09-10T09:00:00.000Z",
  activeStepIds: ["review"],
  awaitedSignalIds: [],
};

/** Returns the world for `sessions` and `assistants` in the fixture fleet, with `RUN` live. */
const build = (sessions: readonly Session[], assistants: readonly AssistantRow[] = []) =>
  buildWorld({
    runs: [RUN],
    endedSince: null,
    resources: [],
    sessions,
    projects: [WEBSHOP_PROJECT, OPS_PROJECT],
    workspaces: [PRIMARY, THREAD_3F1],
    runners: [MOSS, COVE],
    assistants,
    localRunnerId: MOSS.id,
  });

const ADA = { id: "a-ada", name: "Ada" };
const BEA = { id: "a-bea", name: "Bea" };

/** Returns the current session of Ada's main conversation. */
const buildAdaSession = (over: Partial<Session> = {}): Session =>
  buildSession({
    id: "s-ada",
    agentId: ADA.id,
    conversationId: "c-ada",
    status: "busy",
    runnerId: MOSS.id,
    lastActivityAt: "2026-10-04T09:00:00.000Z",
    ...over,
  });

/** Returns the rows of Ada, with `adaSession` as her current session, and of Bea, with none. */
const buildRows = (
  adaSession: Session = buildAdaSession(),
  assistants: ReadonlyArray<{ id: string; name: string }> = [ADA, BEA],
): AssistantRow[] => buildAssistantRows(assistants, new Map([[ADA.id, adaSession]]), [MOSS, COVE]);

/** Returns a thread of the project webshop on moss. */
const buildThread = (over: Partial<Session> & { id: string }): Session =>
  buildSession({ runnerId: MOSS.id, projectId: WEBSHOP_PROJECT.id, ...over });

const working = buildThread({ id: "s-working", status: "busy" });
const idle = buildThread({ id: "s-idle", status: "idle" });

describe("buildWorld", () => {
  it("seats project idle threads in the Lounge, projectless work in the café, and queues waiting threads oldest-first", () => {
    const waitingLater = buildThread({
      id: "s-later",
      status: "busy",
      openRequests: [REQUEST],
      lastActivityAt: "2026-09-10T09:59:40.000Z",
    });
    const waitingEarlier = buildThread({
      id: "s-earlier",
      status: "busy",
      openRequests: [REQUEST],
      lastActivityAt: "2026-09-10T09:59:10.000Z",
    });
    const loose = buildSession({ id: "s-loose", status: "idle", runnerId: MOSS.id });
    const looseStep = buildSession({
      id: "s-loose-step",
      status: "exited",
      agentId: "a-reviewer",
      runId: RUN.id,
      stepId: "review",
      runnerId: MOSS.id,
    });

    const world = build([working, idle, waitingLater, waitingEarlier, loose, looseStep]);
    expect(world.lounge).toEqual(["s-idle"]);
    expect(world.queue).toEqual(["s-earlier", "s-later"]);
    expect(world.cafe.map((piece) => [piece.kind, piece.id])).toEqual([
      ["run", RUN.id],
      ["thread", "s-loose"],
    ]);
    expect(world.rooms.map((room) => room.projectId)).toEqual([WEBSHOP_PROJECT.id]);
  });

  it("dresses each kind of session (thread, run visor, agent flat-cap) and builds assistant colleagues", () => {
    const step = buildThread({
      id: "s-step",
      status: "busy",
      agentId: "a-reviewer",
      runId: RUN.id,
      stepId: "review",
    });
    const agent = buildThread({ id: "s-agent", status: "busy", agentId: "a-triage" });

    const world = build([working, step, agent], buildRows());
    const colleagues = new Map(world.colleagues.map((colleague) => [colleague.id, colleague]));

    expect(world.secretariat).toEqual(["a-ada", "a-bea"]);
    expect(colleagues.get("s-working")?.kind).toBe("thread");
    expect(colleagues.get("s-step")).toMatchObject({ kind: "run", look: { headwear: "visor" } });
    expect(colleagues.get("s-agent")).toMatchObject({
      kind: "agent",
      look: { headwear: "flat-cap" },
    });
    expect(colleagues.get("a-ada")).toEqual({
      kind: "assistant",
      id: "a-ada",
      sessionId: buildAdaSession().id,
      name: "Ada",
      look: buildAssistantLook("a-ada"),
      pose: "working",
      stateLabel: "working",
      runnerId: MOSS.id,
      model: "claude-sonnet-5",
      request: null,
      oldestRequest: null,
      lastActivityAt: "2026-10-04T09:00:00.000Z",
      arrivedAt: null,
      leftAt: null,
    });
    expect(colleagues.get("a-bea")).toMatchObject({
      kind: "assistant",
      pose: "idle",
      stateLabel: "idle",
      sessionId: null,
      runnerId: null,
      model: null,
      request: null,
      lastActivityAt: null,
    });
  });
});

describe("computeDeskKey and isSameColleagueState", () => {
  it("keeps desk key across pose/runner changes and changes it on desk/café/assistant additions, removals, or renames", () => {
    const before = build([working, idle], buildRows());
    const key = computeDeskKey(before);

    const poseChanged = build(
      [
        { ...working, openRequests: [REQUEST] },
        { ...idle, status: "busy" },
      ],
      buildRows(buildAdaSession({ id: "s-ada-2", runnerId: COVE.id, openRequests: [REQUEST] })),
    );
    expect(computeDeskKey(poseChanged)).toBe(key);

    const another = buildThread({ id: "s-another", status: "busy" });
    const loose = buildSession({ id: "s-loose", status: "busy", runnerId: MOSS.id });
    expect(computeDeskKey(build([working, idle, another], buildRows()))).not.toBe(key);
    expect(computeDeskKey(build([working, idle, loose], buildRows()))).not.toBe(key);
    expect(computeDeskKey(build([working, idle], buildRows(undefined, [ADA])))).not.toBe(key);
    expect(
      computeDeskKey(
        build([working, idle], buildRows(undefined, [ADA, { ...BEA, name: "Beatrix" }])),
      ),
    ).not.toBe(key);
  });

  it("detects identical state, newer request timestamps, and changes to any OfficeRequest field", () => {
    const asking = buildThread({
      id: "s-asking",
      status: "busy",
      openRequests: [REQUEST],
      lastActivityAt: "2026-10-04T09:00:00.000Z",
    });
    const buildColleagueFor = (session: Session): Colleague => build([session]).colleagues[0]!;
    const colleague = buildColleagueFor(asking);

    expect(isSameColleagueState(colleague, buildColleagueFor(asking))).toBe(true);
    expect(
      isSameColleagueState(
        colleague,
        buildColleagueFor({ ...asking, lastActivityAt: "2026-10-04T09:05:00.000Z" }),
      ),
    ).toBe(false);

    const request = colleague.request!;
    const changes: { [Field in keyof OfficeRequest]-?: OfficeRequest[Field] } = {
      kind: "question",
      short: "Run git pull?",
      prompt: "git pull",
      answers: ["Deny", "Allow"],
      waitingSince: "2026-10-04T09:05:00.000Z",
    };
    for (const field of Object.keys(request) as Array<keyof OfficeRequest>) {
      expect(
        isSameColleagueState(colleague, {
          ...colleague,
          request: { ...request, [field]: changes[field] },
        }),
        field,
      ).toBe(false);
    }
  });
});

describe("keepColleagues", () => {
  const opsThread = buildSession({
    id: "s-ops",
    status: "busy",
    runnerId: MOSS.id,
    projectId: OPS_PROJECT.id,
  });
  const loose = buildSession({ id: "s-loose", status: "busy", runnerId: MOSS.id });
  const [first, second, third] = ["s-a", "s-b", "s-c"].map((id) =>
    buildThread({ id, status: "busy" }),
  ) as [Session, Session, Session];
  const listIds = (world: ReturnType<typeof build>) => world.colleagues.map(({ id }) => id);
  const listRoomIds = (world: ReturnType<typeof build>, projectId: string) =>
    world.rooms
      .find((room) => room.projectId === projectId)
      ?.work.flatMap((piece) => piece.workers.map(({ session }) => session.id));

  it("returns next world unchanged when nothing leaves or colleague is still present/moved", () => {
    const built = build([first, second], buildRows());
    const next = build([first]);
    expect(keepColleagues(next, built, new Set())).toEqual(next);
    expect(keepColleagues(next, built, new Set(["s-unknown"]))).toEqual(next);
    expect(keepColleagues(built, built, new Set(["s-a", "a-ada"]))).toEqual(built);

    const movedToCafe = {
      ...build([second]),
      cafe: built.rooms[0]!.work.filter((piece) => piece.id === "s-a"),
      colleagues: built.colleagues,
    };
    expect(keepColleagues(movedToCafe, built, new Set(["s-a"]))).toEqual(movedToCafe);
  });

  it("keeps leaving threads, café workers, and assistants at their exact seats without changing deskKey", () => {
    const builtRoom = build([first, second, third]);
    const keptRoom = keepColleagues(build([first, third]), builtRoom, new Set(["s-b"]));
    expect(listIds(keptRoom)).toEqual(["s-a", "s-b", "s-c"]);
    expect(listRoomIds(keptRoom, WEBSHOP_PROJECT.id)).toEqual(["s-a", "s-b", "s-c"]);
    expect(computeDeskKey(keptRoom)).toBe(computeDeskKey(builtRoom));

    const another = buildSession({ id: "s-loose-2", status: "busy", runnerId: MOSS.id });
    const builtCafe = build([first, loose, another]);
    const keptCafe = keepColleagues(build([first, another]), builtCafe, new Set(["s-loose"]));
    expect(keptCafe.cafe.map((piece) => piece.id)).toEqual(["s-loose", "s-loose-2"]);
    expect(computeDeskKey(keptCafe)).toBe(computeDeskKey(builtCafe));

    const builtSec = build([], buildRows());
    const keptSec = keepColleagues(
      build([], buildRows(undefined, [BEA])),
      builtSec,
      new Set([ADA.id]),
    );
    expect(keptSec.secretariat).toEqual(["a-ada", "a-bea"]);
    expect(computeDeskKey(keptSec)).toBe(computeDeskKey(builtSec));
  });

  it("restores emptied rooms in their original order and preserves queue/lounge/runners of next world", () => {
    const built = build([first, opsThread]);
    const [roomBefore, roomAfter] = built.rooms.map((room) => room.projectId);
    const leaver = roomBefore === WEBSHOP_PROJECT.id ? first : opsThread;
    const stays = roomBefore === WEBSHOP_PROJECT.id ? opsThread : first;

    const kept = keepColleagues(build([stays]), built, new Set([leaver.id]));
    expect(kept.rooms.map((room) => room.projectId)).toEqual([roomBefore, roomAfter]);
    expect(computeDeskKey(kept)).toBe(computeDeskKey(built));

    const asking = buildThread({ id: "s-asking", status: "busy", openRequests: [REQUEST] });
    const next = build([first, idle]);
    const keptNext = keepColleagues(next, build([first, asking]), new Set(["s-asking"]));
    expect(keptNext.queue).toEqual([]);
    expect(keptNext.lounge).toEqual(["s-idle"]);
    expect(keptNext.runners).toBe(next.runners);
  });

  it("restores leaving colleagues when rooms or pieces reordered between worlds", () => {
    const builtRooms = build([first, opsThread]);
    const [front, back] = builtRooms.rooms;
    const swapped = { ...builtRooms, rooms: [back!, front!] };
    const leaver = front!.work[0]!.workers[0]!.session.id;
    const nextRooms = {
      ...swapped,
      rooms: [back!, { ...front!, work: [] }],
      colleagues: swapped.colleagues.filter(({ id }) => id !== leaver),
    };
    const keptRooms = keepColleagues(nextRooms, builtRooms, new Set([leaver]));
    expect(keptRooms.rooms.map((room) => room.id)).toEqual([back!.id, front!.id]);
    expect(
      keptRooms.rooms[1]!.work.flatMap((piece) => piece.workers.map(({ session }) => session.id)),
    ).toEqual([leaver]);

    const builtPieces = build([first, second, third]);
    const room = builtPieces.rooms[0]!;
    const [pieceA, , pieceC] = room.work;
    const keptPieces = keepColleagues(
      {
        ...builtPieces,
        rooms: [{ ...room, work: [pieceC!, pieceA!] }],
        colleagues: builtPieces.colleagues.filter(({ id }) => id !== "s-b"),
      },
      builtPieces,
      new Set(["s-b"]),
    );
    expect(keptPieces.rooms[0]!.work.map((piece) => piece.id)).toEqual(["s-c", "s-a", "s-b"]);
  });
});

describe("buildWorld with endedSince", () => {
  const doneAt = "2026-09-10T09:30:00.000Z";
  const records = (endedSince: string | null) => ({
    runs: [RUN],
    endedSince,
    resources: [],
    sessions: [
      buildSession({ id: "s-1", status: "busy", createdAt: "2026-09-10T09:01:00.000Z" }),
      buildSession({ id: "s-2", status: "idle", done: { at: doneAt, by: "user" } }),
      buildSession({
        id: "s-3",
        status: "busy",
        createdAt: "2026-09-10T09:03:00.000Z",
        reopenedAt: "2026-09-10T09:20:00.000Z",
      }),
    ],
    projects: [WEBSHOP_PROJECT, OPS_PROJECT],
    workspaces: [PRIMARY, THREAD_3F1],
    runners: [MOSS, COVE],
    assistants: [],
    localRunnerId: MOSS.id,
  });

  it("includes just-ended colleagues with leftAt and matches deskKey when kept in current world", () => {
    const opening = buildWorld(records(doneAt));
    expect(opening.colleagues.map(({ id, arrivedAt, leftAt }) => [id, arrivedAt, leftAt])).toEqual([
      ["s-2", "2026-09-10T09:00:00.000Z", doneAt],
      ["s-1", "2026-09-10T09:01:00.000Z", null],
      ["s-3", "2026-09-10T09:20:00.000Z", null],
    ]);

    const now = buildWorld(records(null));
    expect(now.colleagues.map(({ id }) => id)).toEqual(["s-1", "s-3"]);
    expect(computeDeskKey(keepColleagues(now, opening, new Set(["s-2"])))).toBe(
      computeDeskKey(opening),
    );
  });
});
