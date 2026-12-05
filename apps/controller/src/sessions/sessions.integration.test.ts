/**
 * End-to-end tests for a session: the user spawns one over HTTP, a runner on
 * the real runner socket receives the start frame, and what that runner
 * reports comes back as rows and as a status the user can read.
 *
 * The runner here is a hand-written fake that sends its own frames, because
 * ingest is about the wire: the tests check what a real runner could actually
 * send. It answers every probe, so the controller has a capability snapshot to
 * place against. Then it reports a realistic turn (started, a turn, deltas, an
 * item, usage, a completion, an exit), including one sequence number sent
 * twice.
 *
 * What the tests check:
 *
 * - Spawning writes the row before the runner receives it, with both access
 *   modes on it when the fallback changed the mode.
 * - The status follows the events.
 * - The stream holds one merged row per item rather than one per delta, and
 *   every other event as is.
 * - A sequence number the controller has already applied writes nothing, however
 *   many times it arrives.
 * - An input is stored before it is sent, and its result is what the runner
 *   reported. An input that cannot be sent yet waits in the session's queue
 *   until the session is idle again.
 */
import { describe, expect, it, vi } from "vitest";
import { Cause, Duration, Effect, Exit, Fiber, Option } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import type {
  ModelDescriptor,
  ProbeRequest,
  HarnessEvent,
  RunnerFacts,
  SessionInterrupt as SessionInterruptFrame,
  SessionStart,
  SessionStop as SessionStopFrame,
  SessionInput,
  ApprovalRequest,
  SessionRespondToApprovalRequest,
  SessionRespondToQuestion,
} from "@hercule/protocol";
import {
  AdapterFailed,
  HarnessNotInstalled,
  HarnessProtocolError,
  InputNotDelivered,
  ModelChangeRefused,
  SKILLS_CAPABILITY,
  SteerRefused,
} from "@hercule/protocol";
import type { Plugin, HarnessDefinition } from "@hercule/plugin-host";
import type { Profile, Runner, Session } from "@hercule/contract";
import {
  collectPushes,
  get,
  onSocket,
  post,
  readErrorBody,
  send,
  waitForLiveToSettle,
  fetchTicket,
  waitWithin,
  type Collected,
  type ServerHarness,
} from "../http/testing";
import { Live } from "../daemon";
import { UUID_PATTERN, withTransaction } from "../db";
import { buildHarnessDefinition, buildPluginWithProviderPerHarness } from "../plugins/testing";
import { importTestSkill } from "../skills/testing";
import { sessionRepository } from "./repository";
import {
  CURRENT_CAPABILITIES,
  listFrames,
  readApprovalNotifications,
  readProfileNamed,
  waitForFrames,
  waitForResolvedApprovalNotification,
  reportEvent,
  reportTurnCompleted,
  reportTurnStarted,
  findProviderAccountId,
  spawnSession,
  spawnSessionOrFail,
  spawnThreadWithGrants,
  createProfile,
  waitForRunnerGone,
  waitForStartFrames,
  waitUntil,
  WAIT_DEADLINE_MS,
  withAgentFleet,
  withFleet as sharedWithFleet,
  type Arranged,
  type Wire,
} from "./testing";
import {
  readDefaultConversation,
  sendMessage,
  waitForConversationSessions,
} from "../conversations/testing";

/** A harness that supports everything natively: the harness a plain spawn uses. */
const FULL = buildHarnessDefinition("full");

/** The harness for the access-mode fallback tests: it supports up to `auto-accept-edits`. */
const LIMITED: HarnessDefinition = {
  ...buildHarnessDefinition("limited"),
  declared: {
    ...buildHarnessDefinition("limited").declared,
    steering: "unsupported",
    accessModes: {
      "approval-required": "native",
      "auto-accept-edits": "native",
      auto: "unsupported",
      "full-access": "unsupported",
    },
  },
};

/**
 * A harness that supports no access mode at all: even `approval-required` is
 * unsupported, so the fallback has no lower mode to substitute.
 */
const BARE: HarnessDefinition = {
  ...buildHarnessDefinition("bare"),
  declared: {
    ...buildHarnessDefinition("bare").declared,
    accessModes: {
      "approval-required": "unsupported",
      "auto-accept-edits": "unsupported",
      auto: "unsupported",
      "full-access": "unsupported",
    },
  },
};

const buildPlugins = (): ReadonlyArray<Plugin> => [
  buildPluginWithProviderPerHarness("harnesses", [FULL, LIMITED, BARE]),
];

const FACTS: RunnerFacts = {
  os: "darwin",
  arch: "arm64",
  totalMemoryBytes: 68719476736,
  docker: false,
  toolchains: [],
  harnesses: [{ name: "harness", present: true, path: "/usr/local/bin/harness" }],
  adapters: ["harnesses/full", "harnesses/limited", "harnesses/bare"],
  identityPort: 4939,
};

/**
 * Two models with different options: `clever` has an effort with three values
 * and a boolean, `fast` has an effort with two values and nothing else. The
 * pair covers what a single model cannot: an option value that is valid on one
 * model and unknown on the other.
 */
const MODELS: ReadonlyArray<ModelDescriptor> = [
  {
    slug: "fast",
    name: "Fast",
    imageInput: { maxBytes: null },
    options: [
      {
        id: "effort",
        label: "Effort",
        kind: "select",
        choices: [
          { value: "low", label: "Low" },
          { value: "high", label: "High" },
        ],
        default: "high",
      },
    ],
  },
  {
    slug: "clever",
    name: "Clever",
    imageInput: { maxBytes: null },
    isDefault: true,
    options: [
      {
        id: "effort",
        label: "Effort",
        kind: "select",
        choices: [
          { value: "low", label: "Low" },
          { value: "medium", label: "Medium" },
          { value: "high", label: "High" },
        ],
        default: "medium",
      },
      { id: "fastMode", label: "Fast mode", kind: "boolean", default: false },
    ],
  },
];

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Sets a timeout long enough for any one wait to fail on its own. Each wait
 * gives up after `WAIT_DEADLINE_MS`, and a test here takes under a second
 * when nothing is stuck, even with a dozen waits. So a change that never
 * happens fails the wait for it, and the error names that change instead of
 * the test. The rest is margin for a busy machine.
 */
vi.setConfig({ testTimeout: WAIT_DEADLINE_MS * 4 + 10_000 });

/**
 * How long the controller waits for a runner to answer an input frame. The
 * default ten seconds is too long for a test. This is still long enough that
 * an answer the fake runner sends never misses it, even on a busy machine.
 * A test that keeps an input unanswered while it runs other steps answers
 * the input itself at the end, rather than waiting for this to pass.
 */
const INPUT_DEADLINE = Duration.seconds(2);

/**
 * The deadline for a test that waits for an unanswered input to time out.
 * Such a test answers nothing in time on purpose, so a short deadline cannot
 * make it miss an answer; it only makes the test finish sooner.
 */
const EXPIRING_INPUT_DEADLINE = Duration.millis(300);

/**
 * Longer than any test here runs, so the pipeline never ticks and a test sees
 * only the work of its own requests. A test that checks an input going back to
 * waiting needs this, because a tick sends a waiting input again as soon as
 * the session can take it.
 */
const NO_TICK = Duration.hours(1);

/** Runs `body` against a controller with one joined, connected, signed-in runner, using this suite's harnesses and models. */
const withFleet = (
  body: (arranged: Arranged) => Promise<void>,
  options: {
    readonly eventRoutingInterval?: Duration.Duration;
    readonly inputDeadline?: Duration.Duration;
    readonly firstRunnerIsLocal?: true;
    readonly capabilities?: ReadonlyArray<string>;
  } = {},
): Promise<void> =>
  sharedWithFleet(body, {
    plugins: buildPlugins(),
    facts: FACTS,
    models: MODELS,
    inputDeadline: INPUT_DEADLINE,
    ...options,
  });

const readSession = async (arranged: Arranged, id: string): Promise<Session> => {
  const response = await get(arranged.harness.base, `/api/v1/sessions/${id}`, arranged.token);
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as Session;
};

/** Parses an error response into its code and the paths of its issues. */
const parseRefusal = async (
  response: Response,
): Promise<{ readonly code: string; readonly paths: ReadonlyArray<ReadonlyArray<string>> }> => {
  const body = (await response.json()) as {
    readonly error: {
      readonly code: string;
      readonly details?: {
        readonly issues?: ReadonlyArray<{ readonly path: ReadonlyArray<string> }>;
      };
    };
  };
  return {
    code: body.error.code,
    paths: (body.error.details?.issues ?? []).map((one) => one.path),
  };
};

/** Returns the `details` of a refusal, or `undefined` when it has none. */
const readRefusalDetails = async (response: Response): Promise<unknown> =>
  ((await response.clone().json()) as { readonly error: { readonly details?: unknown } }).error
    .details;

/** Returns every session. After a rejected spawn there must be none. */
const listSessions = async (arranged: Arranged): Promise<ReadonlyArray<Session>> => {
  const listing = await get(arranged.harness.base, "/api/v1/sessions", arranged.token);
  expect(listing.status, await listing.clone().text()).toBe(200);
  return ((await listing.json()) as { items: ReadonlyArray<Session> }).items;
};

/** Waits until `ready` returns true for the session, and returns the session. */
const waitForSession = (
  arranged: Arranged,
  id: string,
  ready: (session: Session) => boolean,
): Promise<Session> =>
  waitUntil("moved the session", async () => {
    const session = await readSession(arranged, id);
    return ready(session) ? session : undefined;
  });

/**
 * Checks whether the controller has started the session: it left the queue,
 * and the runner was sent its start frame. The fake runner answers the input
 * the start carries at once, and an `opened` answer moves the session on to
 * `busy`, so a started session reads either status.
 */
const hasStarted = (session: Session): boolean =>
  session.status === "starting" || session.status === "busy";

/**
 * Marks the runner online in the database after its connection closed, like
 * a runner that disconnects between being chosen and receiving a start frame.
 * Dispatch then picks sessions for the runner but has no connection to send
 * their start frames on.
 */
const markDisconnectedRunnerOnline = (arranged: Arranged): Promise<unknown> =>
  Effect.runPromise(
    Effect.orDie(
      withTransaction(
        arranged.harness.sql,
        arranged.harness.sql`
        UPDATE runners SET connectivity = 'online'
        WHERE id = unhex(replace(${arranged.runnerId}, '-', ''))`,
      ),
    ),
  );

interface StreamRow {
  readonly position: number;
  readonly runner_seq: number;
  readonly tag: string;
  readonly event: string;
}

const readStreamRows = (harness: ServerHarness, id: string): Promise<ReadonlyArray<StreamRow>> =>
  Effect.runPromise(
    Effect.orDie(
      harness.sql<StreamRow>`
        SELECT position, runner_seq, json_extract(event, '$._tag') AS tag, event
        FROM session_stream WHERE session_id = unhex(replace(${id}, '-', ''))
        ORDER BY position`,
    ),
  );

/**
 * Checks whether the crash-loop guard is armed on a session. Read from the
 * table, because no operation returns it.
 */
const readCrashGuardArmed = async (arranged: Arranged, id: string): Promise<boolean> => {
  const rows = await Effect.runPromise(
    Effect.orDie(
      arranged.harness.sql<{ readonly crash_guard_armed: number }>`
        SELECT crash_guard_armed FROM sessions WHERE id = unhex(replace(${id}, '-', ''))`,
    ),
  );
  return rows[0]?.crash_guard_armed === 1;
};

const at = "2026-09-07T10:00:00.000Z";

/** Builds the events of one ordinary turn, each with its sequence number. */
const buildTranscript = (sessionId: string): ReadonlyArray<readonly [number, HarnessEvent]> => {
  const base = { eventId: crypto.randomUUID(), sessionId, at };
  const turnId = "t1";
  const itemId = "i1";
  return [
    [1, { ...base, _tag: "session.started", harnessRefs: { nativeSessionId: "native-1" } }],
    [2, { ...base, _tag: "turn.started", turnId }],
    [
      3,
      { ...base, _tag: "content.delta", turnId, itemId, streamKind: "assistant_text", delta: "He" },
    ],
    [
      4,
      {
        ...base,
        _tag: "content.delta",
        turnId,
        itemId,
        streamKind: "assistant_text",
        delta: "llo",
      },
    ],
    [
      5,
      {
        ...base,
        _tag: "item.completed",
        turnId,
        itemId,
        kind: "assistant_message",
        status: "completed",
      },
    ],
    [
      6,
      {
        ...base,
        _tag: "session.usage.updated",
        usage: { inputTokens: 12, outputTokens: 34 },
      },
    ],
    [7, { ...base, _tag: "turn.completed", turnId, state: "completed" }],
  ];
};

/**
 * Reports `buildTranscript` for a spawned session: `session.started`, then
 * the rest of the turn the prompt opened. The fake runner has already
 * answered the start frame that carried the prompt, so the session is `busy`
 * before `session.started` arrives. Waits until the session is `idle` again.
 */
const reportTranscript = async (arranged: Arranged, sessionId: string): Promise<void> => {
  const [started, ...turn] = buildTranscript(sessionId);
  reportEvent(arranged.wire, ...started!);
  await waitForSession(arranged, sessionId, (one) => one.status === "busy");
  for (const [seq, event] of turn) reportEvent(arranged.wire, seq, event);
  await waitForSession(arranged, sessionId, (one) => one.status === "idle");
};

/** One stored input, as the API returns it. */
interface StoredInput {
  readonly id: string;
  readonly sessionId: string;
  readonly source: string;
  readonly actor: string;
  readonly text: string;
  readonly status: "queued" | "sent" | "delivered" | "cancelled";
  readonly delivery: "opened" | "steered" | null;
  readonly createdAt: string;
  readonly deliveredAt: string | null;
  /** When the input was sent, while the runner has not answered; null otherwise. */
  readonly sentAt: string | null;
  /** Why a queued row is not delivered yet; null once it is sent again. */
  readonly reason: string | null;
}

const sendInput = (arranged: Arranged, id: string, body: unknown): Promise<Response> =>
  post(arranged.harness.base, `/api/v1/sessions/${id}/input`, body, arranged.token);

const steerInput = (arranged: Arranged, sessionId: string, inputId: string): Promise<Response> =>
  send("POST", arranged.harness.base, `/api/v1/sessions/${sessionId}/inputs/${inputId}/steer`, {
    token: arranged.token,
  });

const patchInput = (
  arranged: Arranged,
  sessionId: string,
  inputId: string,
  body: unknown,
): Promise<Response> =>
  send("PATCH", arranged.harness.base, `/api/v1/sessions/${sessionId}/inputs/${inputId}`, {
    body,
    token: arranged.token,
  });

const cancelInput = (arranged: Arranged, sessionId: string, inputId: string): Promise<Response> =>
  send("DELETE", arranged.harness.base, `/api/v1/sessions/${sessionId}/inputs/${inputId}`, {
    token: arranged.token,
  });

const listInputs = async (arranged: Arranged, id: string): Promise<ReadonlyArray<StoredInput>> => {
  const response = await get(
    arranged.harness.base,
    `/api/v1/sessions/${id}/inputs`,
    arranged.token,
  );
  expect(response.status, await response.clone().text()).toBe(200);
  return ((await response.json()) as { items: ReadonlyArray<StoredInput> }).items;
};

/**
 * Spawns a session, starts it, and waits until the session is `busy`.
 * Returns the session as spawned.
 *
 * The start frame carries the prompt. The fake runner answers it with
 * `opened`, and that answer alone makes the session `busy`: the prompt's turn
 * is running, even though the runner has reported no `turn.started` yet. The
 * prompt has no input frame of its own, so every count of input frames below
 * counts only the inputs sent after it. Use `startIdleSession` for a session
 * whose first turn has ended.
 *
 * The wait for the start frame looks for this session's own frame, not for a
 * count of frames. A test that starts a second session already has the first
 * session's frames on the wire, so a count of one would be met at once,
 * before this session's frames arrive.
 */
const startSession = async (arranged: Arranged, prompt: string): Promise<Session> => {
  const session = await spawnSessionOrFail(arranged, { prompt });
  await waitForStartFrames(arranged, session.id, 1);
  reportEvent(arranged.wire, 1, {
    eventId: crypto.randomUUID(),
    sessionId: session.id,
    at,
    _tag: "session.started",
  });
  // The fake runner answers the start before this `session.started` arrives,
  // so the session is `busy` already and stays so.
  await waitForSession(arranged, session.id, (one) => one.status === "busy");
  return session;
};

/**
 * Starts a session, reports its prompt's turn as started and completed at
 * sequence numbers 2 and 3, and waits until the session is `idle`. Returns
 * the session as spawned. A test that reports more events on it starts at
 * sequence number 4.
 */
const startIdleSession = async (arranged: Arranged, prompt: string): Promise<Session> => {
  const session = await startSession(arranged, prompt);
  reportTurnStarted(arranged, session.id, 2);
  reportTurnCompleted(arranged, session.id, 3);
  await waitForSession(arranged, session.id, (one) => one.status === "idle");
  return session;
};

const listInputFrames = (wire: Wire): ReadonlyArray<SessionInput> =>
  listFrames<SessionInput>(wire, "sessionInput");

const reportExited = (wire: Wire, sessionId: string, seq: number): void =>
  reportEvent(wire, seq, {
    eventId: crypto.randomUUID(),
    sessionId,
    at,
    _tag: "session.exited",
    reason: "stopped",
  });

/** Ends a session the way a runner does, after binding its native id on the row. */
const endSession = async (arranged: Arranged, session: Session, seq: number): Promise<Session> => {
  arranged.wire.send({
    _tag: "sessionsReport",
    sessions: [
      {
        sessionId: session.id,
        nativeSessionId: "native-1",
        providerAccountId: session.providerAccountId,
      },
    ],
  });
  await waitForSession(arranged, session.id, (one) => one.nativeSessionId !== null);
  reportExited(arranged.wire, session.id, seq);
  return await waitForSession(arranged, session.id, (one) => one.status === "exited");
};

/** Starts and ends a session, which leaves a parent a continue can use: exited, resumable, with its native id bound. */
const startAndEndSession = async (arranged: Arranged, prompt: string): Promise<Session> =>
  endSession(arranged, await startSession(arranged, prompt), 2);

/** Interrupts a session over HTTP. */
const interruptSession = (arranged: Arranged, id: string): Promise<Response> =>
  send("POST", arranged.harness.base, `/api/v1/sessions/${id}/interrupt`, {
    token: arranged.token,
    body: {},
  });

const stopSession = (arranged: Arranged, id: string): Promise<Response> =>
  send("POST", arranged.harness.base, `/api/v1/sessions/${id}/stop`, { token: arranged.token });

const continueSession = (arranged: Arranged, id: string, body: unknown): Promise<Response> =>
  post(arranged.harness.base, `/api/v1/sessions/${id}/continue`, body, arranged.token);

describe("session.spawn", () => {
  it("builds a thread from the default settings and sends the runner a start frame", async () => {
    await withFleet(async (arranged) => {
      const session = await spawnSessionOrFail(arranged, { prompt: "hello" });

      expect(session.status).toBe("starting");
      expect(session.runnerId).toBe(arranged.runnerId);
      expect(session.providerAccountId).toBe(findProviderAccountId(arranged, "harnesses/full"));
      expect(session.harnessId).toBe("harnesses/full");
      expect(session.requestedAccessMode).toBe("approval-required");
      expect(session.accessMode).toBe("approval-required");
      expect(session.nativeSessionId).toBeNull();
      expect(session.resumable).toBe(false);

      const start = (await waitForFrames<SessionStart>(arranged.wire, "sessionStart", 1))[0]!;
      expect(start.sessionId).toBe(session.id);
      expect(start.harnessId).toBe("harnesses/full");
      expect(start.spec).toEqual({
        providerAccountId: session.providerAccountId,
        workspaceId: null,
        // The account's default model, since neither the settings nor the
        // call named one.
        modelSelection: { model: "clever", options: {} },
        accessMode: "approval-required",
        // A new Thread leads its own Task, so it is told how to report the
        // Task's stage. The sessions domain cannot import the text from the
        // controller daemon, so the test checks its opening words.
        coordination: expect.stringMatching(
          /^This thread leads the Task \u201Chello\u201D on /,
        ) as unknown,
        // Neither settings key is set, so the spec has the default timeouts.
        timeouts: { inactivityMs: 1_800_000, absoluteMs: 28_800_000 },
      });
    });
  });

  it("stores the spec byte for byte as the start frame sends it", async () => {
    await withFleet(async (arranged) => {
      const session = await spawnSessionOrFail(arranged, { prompt: "hello", model: "fast" });
      const start = (await waitForFrames<SessionStart>(arranged.wire, "sessionStart", 1))[0]!;

      const [row] = await Effect.runPromise(
        Effect.orDie(
          arranged.harness.sql<{ readonly spec: string }>`
            SELECT spec FROM sessions WHERE id = unhex(replace(${session.id}, '-', ''))`,
        ),
      );

      // The coordination text is built at every start and never stored.
      const { coordination, ...started } = start.spec;
      expect(coordination).toContain("This thread leads the Task");
      expect(row?.spec).toBe(JSON.stringify(started));
    });
  });

  it("falls back to the nearest less permissive mode, and records both modes on the session", async () => {
    await withFleet(async (arranged) => {
      const session = await spawnSessionOrFail(arranged, {
        prompt: "hello",
        providerAccountId: findProviderAccountId(arranged, "harnesses/limited"),
        accessMode: "auto",
      });

      expect(session.requestedAccessMode).toBe("auto");
      expect(session.accessMode).toBe("auto-accept-edits");
      const start = (await waitForFrames<SessionStart>(arranged.wire, "sessionStart", 1))[0]!;
      // The runner receives the mode it will really run, never the requested one.
      expect(start.spec.accessMode).toBe("auto-accept-edits");
    });
  });

  it("rejects the spawn when the harness supports no mode at or below the requested one", async () => {
    await withFleet(async (arranged) => {
      const response = await spawnSession(arranged, {
        prompt: "hello",
        providerAccountId: findProviderAccountId(arranged, "harnesses/bare"),
        accessMode: "auto",
      });

      const said = await response.clone().text();
      expect(response.status, said).toBe(409);
      expect((await parseRefusal(response)).code).toBe("invalid_state");
      // The error names the requested mode and the harness that cannot run
      // it, so the user knows which of the two to change.
      expect(said).toContain("auto");
      expect(said).toContain("Harness bare");
      // Nothing was substituted and nothing was started.
      expect(await listSessions(arranged)).toEqual([]);
      await delay(250);
      expect(listFrames<SessionStart>(arranged.wire, "sessionStart")).toEqual([]);
    });
  });

  it("never falls back to a reserved runner", async () => {
    await withFleet(async (arranged) => {
      // `reserved` is set directly on the row, because `runner.update` does not
      // allow reserving the fleet's default runner, and the one runner here is
      // the default.
      await Effect.runPromise(
        Effect.orDie(
          withTransaction(
            arranged.harness.sql,
            arranged.harness.sql`
            UPDATE runners SET reserved = 1
            WHERE id = unhex(replace(${arranged.runnerId}, '-', ''))`,
          ),
        ),
      );

      const response = await spawnSession(arranged, { prompt: "hello" });

      expect(response.status).toBe(409);
      expect(await response.text()).toContain("no connected runner");
    });
  });

  it("sends the prompt on the start frame, as the input of the session's first turn", async () => {
    await withFleet(async (arranged) => {
      const session = await spawnSessionOrFail(arranged, { prompt: "what is the time" });
      const [start] = await waitForStartFrames(arranged, session.id, 1);
      const [prompt] = await listInputs(arranged, session.id);

      expect(start!.requestId).toBe(prompt!.id);
      // Every frame that carries an input carries the session's current
      // model, which starts as the spec's model.
      expect(start!.input).toEqual({
        text: "what is the time",
        modelSelection: session.modelSelection,
      });
      // The runner's answer to the start delivers the prompt and opens the
      // turn, so the prompt is never sent again on an input frame.
      await waitForSession(arranged, session.id, (one) => one.status === "busy");
      expect((await listInputs(arranged, session.id))[0]).toMatchObject({
        status: "delivered",
        delivery: "opened",
      });
      expect(listInputFrames(arranged.wire)).toEqual([]);
    });
  });
});

/**
 * The model options a spawn picks: validated against the capability snapshot
 * of the runner the session is placed on, stored on the row, and sent on the
 * start frame twice: in the spec, and with the prompt.
 */
describe("session.spawn: the model options a call picks", () => {
  it("stores the options and sends them on the start frame, in the spec and with the prompt", async () => {
    await withFleet(async (arranged) => {
      const session = await spawnSessionOrFail(arranged, {
        prompt: "hello",
        model: "clever",
        options: { effort: "high", fastMode: true },
      });
      const selection = { model: "clever", options: { effort: "high", fastMode: true } };

      expect(session.modelSelection).toEqual(selection);
      expect((await readSession(arranged, session.id)).modelSelection).toEqual(selection);

      const start = (await waitForFrames<SessionStart>(arranged.wire, "sessionStart", 1))[0]!;
      expect(start.spec.modelSelection).toEqual(selection);
      expect(start.input.modelSelection).toEqual(selection);
    });
  });

  // One invalid option is enough here. `options.test.ts` covers the rules;
  // this test covers the wiring: the call is validated against the catalog of
  // the runner the session is placed on, and a rejected call spawns nothing.
  it("rejects a value the placed runner's catalog does not offer, and spawns nothing", async () => {
    await withFleet(async (arranged) => {
      const response = await spawnSession(arranged, {
        prompt: "hello",
        model: "clever",
        options: { effort: "extreme" },
      });

      expect(response.status, await response.clone().text()).toBe(400);
      const refused = await parseRefusal(response);
      expect(refused.code).toBe("validation");
      expect(refused.paths).toContainEqual(["options", "effort"]);
      expect(listFrames<SessionStart>(arranged.wire, "sessionStart")).toEqual([]);
      expect(await listSessions(arranged)).toEqual([]);
    });
  });
});

/**
 * A runner or a profile named on one spawn call. The tests above cover a call
 * that names neither.
 */
describe("session.spawn with an explicit runner or profile", () => {
  it("uses an explicit runnerId even when that runner is reserved", async () => {
    await withFleet(async (arranged) => {
      // `reserved` is set directly on the row, because `runner.update` does not
      // allow reserving the fleet's default runner, and the one runner here is
      // the default.
      await Effect.runPromise(
        Effect.orDie(
          withTransaction(
            arranged.harness.sql,
            arranged.harness.sql`
            UPDATE runners SET reserved = 1
            WHERE id = unhex(replace(${arranged.runnerId}, '-', ''))`,
          ),
        ),
      );

      const session = await spawnSessionOrFail(arranged, {
        prompt: "hello",
        runnerId: arranged.runnerId,
      });

      expect(session.runnerId).toBe(arranged.runnerId);
    });
  });

  // Draining and retired have a message each. A retired runner never comes
  // back, so the user must not be told it is only draining, and the other way
  // round: each row checks that the other lifecycle's word is absent.
  it.each([
    ["draining", "retired"],
    ["retired", "draining"],
  ])("rejects a named runner that is %s, and says why", async (lifecycle, otherLifecycle) => {
    await withFleet(async (arranged) => {
      await Effect.runPromise(
        Effect.orDie(
          withTransaction(
            arranged.harness.sql,
            arranged.harness.sql`
              UPDATE runners SET lifecycle = ${lifecycle}
              WHERE id = unhex(replace(${arranged.runnerId}, '-', ''))`,
          ),
        ),
      );

      const response = await spawnSession(arranged, {
        prompt: "hello",
        runnerId: arranged.runnerId,
      });

      expect(response.status, await response.clone().text()).toBe(409);
      const text = await response.text();
      expect(text).toContain(lifecycle);
      expect(text).not.toContain(otherLifecycle);
      const listing = await get(arranged.harness.base, "/api/v1/sessions", arranged.token);
      const page = (await listing.json()) as { items: ReadonlyArray<Session> };
      expect(page.items).toEqual([]);
    });
  });

  it("rejects a named runner that is online but not signed in to the account, and says why", async () => {
    await withFleet(async (arranged) => {
      await Effect.runPromise(
        Effect.orDie(
          withTransaction(
            arranged.harness.sql,
            arranged.harness.sql`
            UPDATE capability_snapshots SET auth_status = 'unauthenticated'
            WHERE runner_id = unhex(replace(${arranged.runnerId}, '-', ''))`,
          ),
        ),
      );

      const response = await spawnSession(arranged, {
        prompt: "hello",
        providerAccountId: findProviderAccountId(arranged, "harnesses/full"),
        runnerId: arranged.runnerId,
      });

      expect(response.status, await response.clone().text()).toBe(409);
      expect(await response.text()).toContain("signed in");
      const listing = await get(arranged.harness.base, "/api/v1/sessions", arranged.token);
      const page = (await listing.json()) as { items: ReadonlyArray<Session> };
      expect(page.items).toEqual([]);
    });
  });

  it("returns a validation error, not a state conflict, for a runnerId that matches no runner", async () => {
    await withFleet(async (arranged) => {
      const response = await spawnSession(arranged, {
        prompt: "hello",
        runnerId: "0199e0e7-9999-7000-8000-000000000000",
      });

      expect(response.status, await response.clone().text()).toBe(400);
    });
  });

  it("puts the session on the profile an explicit permissionProfileId names", async () => {
    await withFleet(async (arranged) => {
      const listing = await get(arranged.harness.base, "/api/v1/profiles", arranged.token);
      const body = await listing.clone().text();
      const worker = ((await listing.json()) as { items: ReadonlyArray<Profile> }).items.find(
        (one) => one.name === "worker",
      );
      expect(worker, body).toBeDefined();

      const session = await spawnSessionOrFail(arranged, {
        prompt: "hello",
        permissionProfileId: worker!.id,
      });

      expect(session.permissionProfileId).toBe(worker!.id);
    });
  });

  it("fails validation on a permissionProfileId that matches no profile", async () => {
    await withFleet(async (arranged) => {
      const response = await spawnSession(arranged, {
        prompt: "hello",
        permissionProfileId: "0199e0e7-9999-7000-8000-000000000000",
      });

      expect(response.status, await response.clone().text()).toBe(400);
    });
  });
});

/**
 * The start frame's `userMaterial` flag, which lets the runner give a Thread
 * the user's own instructions, agents, commands and rules. The fleet's first
 * runner plays the controller's local runner.
 */
describe("the `userMaterial` flag on a start frame", () => {
  it("sets the flag for a Thread on the local runner, and not for a Thread on another runner", async () => {
    await withFleet(
      async (arranged) => {
        const other = await arranged.enlist();

        const local = await spawnSessionOrFail(arranged, {
          prompt: "hello",
          runnerId: arranged.runnerId,
        });
        const elsewhere = await spawnSessionOrFail(arranged, {
          prompt: "hello",
          runnerId: other.runnerId,
        });

        const [localStart] = await waitForStartFrames(arranged, local.id, 1);
        expect(localStart!.userMaterial).toBe(true);
        const [otherStart] = await waitForFrames<SessionStart>(other.wire, "sessionStart", 1);
        expect(otherStart!.sessionId).toBe(elsewhere.id);
        expect("userMaterial" in otherStart!).toBe(false);
      },
      { firstRunnerIsLocal: true },
    );
  });

  it("leaves the flag off a session spawned from an Agent, even on the local runner", async () => {
    await withFleet(
      async (arranged) => {
        const worker = await readProfileNamed(arranged, "worker");
        const created = await post(
          arranged.harness.base,
          "/api/v1/agents",
          {
            name: "assessor",
            systemPrompt: "You assess tasks.",
            providerAccountId: findProviderAccountId(arranged, "harnesses/full"),
            permissionProfileId: worker.id,
          },
          arranged.token,
        );
        expect(created.status, await created.clone().text()).toBe(200);
        const agent = (await created.json()) as { readonly id: string };

        const session = await spawnSessionOrFail(arranged, {
          agentId: agent.id,
          prompt: "assess this",
        });

        const [start] = await waitForStartFrames(arranged, session.id, 1);
        expect("userMaterial" in start!).toBe(false);
      },
      { firstRunnerIsLocal: true },
    );
  });

  it("sets the flag again on a fork and a resume of a Thread on the local runner", async () => {
    await withFleet(
      async (arranged) => {
        const parent = await startAndEndSession(arranged, "hello");

        const forked = await continueSession(arranged, parent.id, {
          mode: "fork",
          prompt: "carry on",
        });
        expect(forked.status, await forked.clone().text()).toBe(200);
        const child = (await forked.json()) as Session;
        const [childStart] = await waitForStartFrames(arranged, child.id, 1);
        expect(childStart!.spec.continue).toEqual({ nativeSessionId: "native-1", mode: "fork" });
        expect(childStart!.userMaterial).toBe(true);

        const resumed = await sendInput(arranged, parent.id, { text: "still there?" });
        expect(resumed.status, await resumed.clone().text()).toBe(200);
        const starts = await waitForStartFrames(arranged, parent.id, 2);
        expect(starts[1]!.spec.continue).toEqual({ nativeSessionId: "native-1", mode: "resume" });
        expect(starts[1]!.userMaterial).toBe(true);
      },
      { firstRunnerIsLocal: true },
    );
  });
});

/** Gives an account the home a migrated account kept: `providers/<account id>`. */
const giveLegacyHome = (arranged: Arranged, providerAccountId: string): Promise<unknown> =>
  Effect.runPromise(
    Effect.orDie(
      withTransaction(
        arranged.harness.sql,
        arranged.harness.sql`
          UPDATE provider_accounts
          SET legacy_home_folder = ${providerAccountId}, legacy_home_harness_id = 'harnesses/full'
          WHERE id = unhex(replace(${providerAccountId}, '-', ''))`,
      ),
    ),
  );

describe("the harness account on a session's start, resume and fork frames", () => {
  it.each([
    ["a migrated account keeps its legacy home", true, (id: string) => `providers/${id}`],
    [
      "a new account gets a home of its own",
      false,
      (id: string) => `providers/homes/${id}/harnesses/full`,
    ],
  ])("%s, on every frame", async (_name, legacy, home) => {
    await withFleet(async (arranged) => {
      const accountId = findProviderAccountId(arranged, "harnesses/full");
      if (legacy) await giveLegacyHome(arranged, accountId);

      const parent = await startAndEndSession(arranged, "hello");
      const forked = await continueSession(arranged, parent.id, { mode: "fork", prompt: "more" });
      expect(forked.status, await forked.clone().text()).toBe(200);
      const child = (await forked.json()) as Session;
      const resumed = await sendInput(arranged, parent.id, { text: "still there?" });
      expect(resumed.status, await resumed.clone().text()).toBe(200);

      const [start, resume] = await waitForStartFrames(arranged, parent.id, 2);
      const [fork] = await waitForStartFrames(arranged, child.id, 1);
      expect(start!.spec.continue).toBeUndefined();
      expect(resume!.spec.continue?.mode).toBe("resume");
      expect(fork!.spec.continue?.mode).toBe("fork");
      for (const frame of [start!, resume!, fork!]) {
        expect(frame.harnessId).toBe("harnesses/full");
        expect(frame.harnessAccount).toMatchObject({
          providerAccountId: accountId,
          harnessHome: home(accountId),
        });
      }
    });
  });

  it("keeps the stored harness on the resumed and forked session", async () => {
    await withFleet(async (arranged) => {
      const parent = await startAndEndSession(arranged, "hello");
      const forked = await continueSession(arranged, parent.id, { mode: "fork", prompt: "more" });
      expect(forked.status, await forked.clone().text()).toBe(200);
      const child = (await forked.json()) as Session;
      const resumed = await sendInput(arranged, parent.id, { text: "still there?" });
      expect(resumed.status, await resumed.clone().text()).toBe(200);

      for (const session of [await readSession(arranged, parent.id), child]) {
        expect(session.harnessId).toBe("harnesses/full");
        expect(session.providerAccountId).toBe(parent.providerAccountId);
      }
    });
  });
});

describe("continuing a session whose account was deleted", () => {
  it("refuses a resume and a fork as invalid_state, and sends nothing", async () => {
    await withFleet(async (arranged) => {
      // The default assistant runs on the first account, which cannot be
      // deleted while it does, so the session runs on another.
      const limited = findProviderAccountId(arranged, "harnesses/limited");
      const session = await spawnSessionOrFail(arranged, {
        prompt: "hello",
        providerAccountId: limited,
      });
      await waitForStartFrames(arranged, session.id, 1);
      const parent = await endSession(arranged, session, 1);
      const deleted = await send(
        "DELETE",
        arranged.harness.base,
        `/api/v1/provider-accounts/${limited}`,
        {
          token: arranged.token,
        },
      );
      expect(deleted.status, await deleted.clone().text()).toBe(200);
      // The ended session is history: it keeps the account's id.
      expect((await readSession(arranged, parent.id)).providerAccountId).toBe(limited);

      const input = await sendInput(arranged, parent.id, { text: "still there?" });
      const fork = await continueSession(arranged, parent.id, { mode: "fork", prompt: "more" });

      for (const response of [input, fork]) {
        expect(response.status, await response.clone().text()).toBe(409);
        const refusal = (await response.json()) as {
          readonly error: { readonly code: string; readonly message: string };
        };
        expect(refusal.error.code).toBe("invalid_state");
        expect(refusal.error.message).toBe("The account this thread ran on was deleted.");
      }
      expect(listFrames<SessionStart>(arranged.wire, "sessionStart")).toHaveLength(1);
      expect((await readSession(arranged, parent.id)).status).toBe("exited");
    });
  });
});

/** The capabilities of a runner on a build from before library skills. */
const CAPABILITIES_WITHOUT_SKILLS = CURRENT_CAPABILITIES.filter(
  (capability) => capability !== SKILLS_CAPABILITY,
);

/**
 * Returns the session's `runtime.warning` stream rows, such as the warning
 * that the session's runner is too old to load skills.
 */
const readRuntimeWarnings = async (
  harness: ServerHarness,
  id: string,
): Promise<ReadonlyArray<StreamRow>> =>
  (await readStreamRows(harness, id)).filter((row) => row.tag === "runtime.warning");

/**
 * Returns the library skills the session recorded when its start was last
 * claimed, or `undefined` when it never recorded any.
 */
const readLibrarySkills = (arranged: Arranged, id: string) =>
  Effect.runPromise(
    Effect.flatMap(sessionRepository, (sessions) => sessions.readLibrarySkills(id)).pipe(
      Effect.provideService(SqlClient.SqlClient, arranged.harness.sql),
      Effect.orDie,
      Effect.map(Option.getOrUndefined),
    ),
  );

/** Creates an Agent named `assessor` on the worker profile and spawns a session from it. */
const spawnAgentSession = async (arranged: Arranged): Promise<Session> => {
  const worker = await readProfileNamed(arranged, "worker");
  const created = await post(
    arranged.harness.base,
    "/api/v1/agents",
    {
      name: "assessor",
      systemPrompt: "You assess tasks.",
      providerAccountId: findProviderAccountId(arranged, "harnesses/full"),
      permissionProfileId: worker.id,
    },
    arranged.token,
  );
  expect(created.status, await created.clone().text()).toBe(200);
  const agent = (await created.json()) as { readonly id: string };
  return spawnSessionOrFail(arranged, { agentId: agent.id, prompt: "assess" });
};

/**
 * The start frame's `skills`: the Skill Library's current revisions, decided
 * again at every start, and only for a Thread. A runner that cannot load them
 * gets the start without them, and the session's transcript says why.
 */
describe("the library skills on a start frame", () => {
  it("names the current revision of every Skill on a Thread's start frame, sorted by name", async () => {
    await withFleet(async (arranged) => {
      const teach = await importTestSkill(arranged.harness.base, arranged.token, "teach");
      const implement = await importTestSkill(arranged.harness.base, arranged.token, "implement");

      const session = await spawnSessionOrFail(arranged, { prompt: "hello" });

      const [start] = await waitForStartFrames(arranged, session.id, 1);
      expect(start!.skills).toEqual([
        { name: "implement", revisionHash: implement.currentRevisionHash },
        { name: "teach", revisionHash: teach.currentRevisionHash },
      ]);
      expect(await readRuntimeWarnings(arranged.harness, session.id)).toEqual([]);
    });
  });

  it("leaves `skills` off a Thread's start frame when the library is empty", async () => {
    await withFleet(async (arranged) => {
      const session = await spawnSessionOrFail(arranged, { prompt: "hello" });

      const [start] = await waitForStartFrames(arranged, session.id, 1);
      expect("skills" in start!).toBe(false);
    });
  });

  it("leaves `skills` off a session spawned from an Agent", async () => {
    await withFleet(async (arranged) => {
      await importTestSkill(arranged.harness.base, arranged.token, "teach");

      const session = await spawnAgentSession(arranged);

      const [start] = await waitForStartFrames(arranged, session.id, 1);
      expect("skills" in start!).toBe(false);
    });
  });

  it("leaves `skills` off an assistant's session", async () => {
    await withAgentFleet(async (arranged) => {
      await importTestSkill(arranged.harness.base, arranged.token, "teach");
      const { conversation } = await readDefaultConversation(arranged);
      await sendMessage(arranged, conversation.id, "hi");
      const [session] = await waitForConversationSessions(arranged, conversation.id, 1);

      const [start] = await waitForStartFrames(arranged, session!.id, 1);
      expect("skills" in start!).toBe(false);
    });
  });

  it("gives a fork and a resume the library as it is when each starts", async () => {
    await withFleet(async (arranged) => {
      const { base } = arranged.harness;
      const first = await importTestSkill(base, arranged.token, "teach");
      const parent = await startAndEndSession(arranged, "hello");
      expect((await waitForStartFrames(arranged, parent.id, 1))[0]!.skills).toEqual([
        { name: "teach", revisionHash: first.currentRevisionHash },
      ]);
      expect(await readLibrarySkills(arranged, parent.id)).toEqual([
        { name: "teach", revisionHash: first.currentRevisionHash, description: "Teaches." },
      ]);

      const revised = await importTestSkill(base, arranged.token, "teach", {
        body: "Revised",
        replace: true,
      });
      const added = await importTestSkill(base, arranged.token, "implement");
      const forked = await continueSession(arranged, parent.id, { mode: "fork", prompt: "more" });
      expect(forked.status, await forked.clone().text()).toBe(200);
      const child = (await forked.json()) as Session;
      const [childStart] = await waitForStartFrames(arranged, child.id, 1);
      expect(childStart!.skills).toEqual([
        { name: "implement", revisionHash: added.currentRevisionHash },
        { name: "teach", revisionHash: revised.currentRevisionHash },
      ]);
      expect(await readLibrarySkills(arranged, child.id)).toEqual([
        { name: "implement", revisionHash: added.currentRevisionHash, description: "Teaches." },
        { name: "teach", revisionHash: revised.currentRevisionHash, description: "Teaches." },
      ]);
      // The parent keeps the list it started with: the skills added since are
      // not on its disk.
      expect(await readLibrarySkills(arranged, parent.id)).toEqual([
        { name: "teach", revisionHash: first.currentRevisionHash, description: "Teaches." },
      ]);

      const deleted = await send("DELETE", base, "/api/v1/skills/teach", {
        token: arranged.token,
      });
      expect(deleted.status, await deleted.clone().text()).toBe(200);
      const resumed = await sendInput(arranged, parent.id, { text: "still there?" });
      expect(resumed.status, await resumed.clone().text()).toBe(200);
      const starts = await waitForStartFrames(arranged, parent.id, 2);
      expect(starts[1]!.spec.continue).toEqual({ nativeSessionId: "native-1", mode: "resume" });
      expect(starts[1]!.skills).toEqual([
        { name: "implement", revisionHash: added.currentRevisionHash },
      ]);
      expect(await readLibrarySkills(arranged, parent.id)).toEqual([
        { name: "implement", revisionHash: added.currentRevisionHash, description: "Teaches." },
      ]);
    });
  });

  describe("on a runner too old to load skills", () => {
    it("sends the start without `skills`, and writes the warning once, before the runner's first event", async () => {
      await withFleet(
        async (arranged) => {
          await importTestSkill(arranged.harness.base, arranged.token, "teach");

          const session = await startSession(arranged, "hello");

          const [start] = await waitForStartFrames(arranged, session.id, 1);
          expect("skills" in start!).toBe(false);
          expect(await readLibrarySkills(arranged, session.id)).toEqual([]);
          // The runner's first event is stored after the start answers, so
          // the rows are read once it is there, not at once.
          const rows = await waitUntil("stored the session's first event", async () => {
            const read = await readStreamRows(arranged.harness, session.id);
            return read.some((row) => row.tag === "session.started") ? read : undefined;
          });
          expect(rows.map((row) => row.tag)).toEqual(["runtime.warning", "session.started"]);
          const runner = await get(
            arranged.harness.base,
            `/api/v1/runners/${arranged.runnerId}`,
            arranged.token,
          );
          const { name } = (await runner.json()) as Runner;
          expect(JSON.parse(rows[0]!.event)).toMatchObject({
            _tag: "runtime.warning",
            sessionId: session.id,
            message: `This runner (\`${name}\`) is too old to load skills. Update it to use them.`,
          });
        },
        { capabilities: CAPABILITIES_WITHOUT_SKILLS },
      );
    });

    it("writes the warning again on a resume, past every stored event, and keeps the resumed process's first event", async () => {
      await withFleet(
        async (arranged) => {
          await importTestSkill(arranged.harness.base, arranged.token, "teach");
          const session = await startAndEndSession(arranged, "hello");

          const resumed = await sendInput(arranged, session.id, { text: "still there?" });
          expect(resumed.status, await resumed.clone().text()).toBe(200);
          const starts = await waitForStartFrames(arranged, session.id, 2);
          expect("skills" in starts[1]!).toBe(false);
          // The resumed process numbers its events from 1 again.
          reportEvent(arranged.wire, 1, {
            eventId: crypto.randomUUID(),
            sessionId: session.id,
            at,
            _tag: "session.started",
          });
          await waitUntil("stored the resumed process's first event", async () => {
            const rows = await readStreamRows(arranged.harness, session.id);
            return rows.filter((row) => row.tag === "session.started").length === 2
              ? rows
              : undefined;
          });

          const rows = await readStreamRows(arranged.harness, session.id);
          expect(rows.map((row) => row.tag)).toEqual([
            "runtime.warning",
            "session.started",
            "session.exited",
            "runtime.warning",
            "session.started",
          ]);
        },
        { capabilities: CAPABILITIES_WITHOUT_SKILLS },
      );
    });

    it("writes no warning for a session spawned from an Agent, which gets no skills anyway", async () => {
      await withFleet(
        async (arranged) => {
          await importTestSkill(arranged.harness.base, arranged.token, "teach");

          const session = await spawnAgentSession(arranged);

          const [start] = await waitForStartFrames(arranged, session.id, 1);
          expect("skills" in start!).toBe(false);
          expect(await readRuntimeWarnings(arranged.harness, session.id)).toEqual([]);
        },
        { capabilities: CAPABILITIES_WITHOUT_SKILLS },
      );
    });

    it("writes no warning when the library is empty", async () => {
      await withFleet(
        async (arranged) => {
          const session = await startSession(arranged, "hello");
          // The runner's first event is stored after the start answers, so
          // the rows are read once it is there, not at once.
          const rows = await waitUntil("stored the session's first event", async () => {
            const read = await readStreamRows(arranged.harness, session.id);
            return read.some((row) => row.tag === "session.started") ? read : undefined;
          });

          expect(rows.map((row) => row.tag)).toEqual(["session.started"]);
        },
        { capabilities: CAPABILITIES_WITHOUT_SKILLS },
      );
    });
  });
});

/** The title a Thread shows in the sidebar, set once from the prompt that started it. */
describe("session.spawn: the title built from the prompt", () => {
  it("takes the prompt's first line, trimmed, as the title", async () => {
    await withFleet(async (arranged) => {
      const session = await spawnSessionOrFail(arranged, {
        prompt: "  Fix the login bug\n\nDetails...",
      });

      expect((session as unknown as { title: string }).title).toBe("Fix the login bug");
      const read = await readSession(arranged, session.id);
      expect((read as unknown as { title: string }).title).toBe("Fix the login bug");
    });
  });

  it("cuts a first line over 80 characters at the end of a word, with an ellipsis", async () => {
    await withFleet(async (arranged) => {
      const longLine =
        "the bug is somewhere in the login flow and nobody can pin down exactly where it is";
      expect(longLine.length).toBeGreaterThan(80);

      const session = await spawnSessionOrFail(arranged, {
        prompt: `${longLine}\nmore detail below`,
      });

      const title = (session as unknown as { title: string }).title;
      // The word "it" ends at character 79, so the ellipsis is the 80th.
      expect(title).toBe(
        "the bug is somewhere in the login flow and nobody can pin down exactly where it…",
      );
      expect(title).toHaveLength(80);
    });
  });

  it("skips leading blank lines and takes the first line with content", async () => {
    await withFleet(async (arranged) => {
      const session = await spawnSessionOrFail(arranged, {
        prompt: "\n   \n\nActually, start here\nand then this",
      });

      expect((session as unknown as { title: string }).title).toBe("Actually, start here");
    });
  });

  it("returns the title on the sessions list, not only on a single read", async () => {
    await withFleet(async (arranged) => {
      const session = await spawnSessionOrFail(arranged, {
        prompt: "Fix the login bug\n\nDetails...",
      });

      const listing = await get(arranged.harness.base, "/api/v1/sessions", arranged.token);
      const page = (await listing.json()) as {
        items: ReadonlyArray<Session & { title?: string }>;
      };
      const row = page.items.find((one) => one.id === session.id);

      expect(row?.title).toBe("Fix the login bug");
    });
  });
});

describe("what a runner reports", () => {
  it("changes the status, merges the deltas, and ignores a sequence number sent twice", async () => {
    await withFleet(async (arranged) => {
      const session = await spawnSessionOrFail(arranged, { prompt: "hello" });
      await waitForFrames<SessionStart>(arranged.wire, "sessionStart", 1);
      const events = buildTranscript(session.id);

      reportEvent(arranged.wire, ...events[0]!);
      // The runner's answer to the prompt can make the session `busy` before
      // `session.started` is applied, so the wait is for the start time that
      // only `session.started` writes.
      await waitForSession(arranged, session.id, (one) => one.startedAt !== null);

      reportEvent(arranged.wire, ...events[1]!);
      await waitForSession(arranged, session.id, (one) => one.status === "busy");

      for (const [seq, event] of events.slice(2, 4)) reportEvent(arranged.wire, seq, event);
      // The latest frame applied, sent again as a replay after a reconnect
      // would send it. It is a delta, so it is held in memory with no row
      // yet, and only the sequence number check keeps its text from being
      // merged twice. It is sent before the completion the test then waits
      // for. Frames from one socket are handled in order, so once the session
      // is idle the replay has already been handled. Sent after the
      // completion, the wait would prove nothing.
      reportEvent(arranged.wire, ...events[3]!);
      for (const [seq, event] of events.slice(4, 6)) reportEvent(arranged.wire, seq, event);
      reportEvent(arranged.wire, ...events[6]!);
      await waitForSession(arranged, session.id, (one) => one.status === "idle");

      const rows = await waitUntil("wrote the turn", async () => {
        const found = await readStreamRows(arranged.harness, session.id);
        return found.some((row) => row.tag === "turn.completed") ? found : undefined;
      });

      expect(rows.map((row) => row.tag)).toEqual([
        "session.started",
        "turn.started",
        // One row for both deltas, written at the item boundary.
        "content.delta",
        "item.completed",
        "session.usage.updated",
        "turn.completed",
      ]);
      expect(rows.map((row) => row.position)).toEqual([1, 2, 3, 4, 5, 6]);
      // Deduplicated on the runner's sequence number: the replayed frame is not here.
      expect(rows.map((row) => row.runner_seq)).toEqual([1, 2, 4, 5, 6, 7]);
      const coalesced = rows.find((row) => row.tag === "content.delta");
      expect((JSON.parse(coalesced!.event) as { delta: string }).delta).toBe("Hello");
    });
  });

  it("stores the native id the harness started with, together with the status change", async () => {
    await withFleet(async (arranged) => {
      // The runner does not answer the prompt, so only `session.started` can
      // move the session out of `starting`.
      arranged.wire.answering(() => undefined);
      const session = await spawnSessionOrFail(arranged, { prompt: "hello" });

      reportEvent(arranged.wire, ...buildTranscript(session.id)[0]!);

      const bound = await waitForSession(arranged, session.id, (one) => one.status !== "starting");
      // The id and the status are written together, so a started session
      // always has its native id already.
      expect(bound.nativeSessionId).toBe("native-1");
    });
  });

  it("stores the native id from a sessions report, for a session already running", async () => {
    await withFleet(async (arranged) => {
      const session = await spawnSessionOrFail(arranged, { prompt: "hello" });
      const providerAccountId = findProviderAccountId(arranged, "harnesses/full");

      arranged.wire.send({
        _tag: "sessionsReport",
        sessions: [{ sessionId: session.id, nativeSessionId: "reported-1", providerAccountId }],
      });

      const bound = await waitForSession(
        arranged,
        session.id,
        (one) => one.nativeSessionId !== null,
      );
      expect(bound.nativeSessionId).toBe("reported-1");
    });
  });

  it("ends the session, and an ended session whose runner still has it is resumable", async () => {
    await withFleet(async (arranged) => {
      const session = await spawnSessionOrFail(arranged, { prompt: "hello" });
      arranged.wire.send({
        _tag: "sessionsReport",
        sessions: [
          {
            sessionId: session.id,
            nativeSessionId: "native-1",
            providerAccountId: findProviderAccountId(arranged, "harnesses/full"),
          },
        ],
      });
      await waitForSession(arranged, session.id, (one) => one.nativeSessionId !== null);

      reportExited(arranged.wire, session.id, 1);

      const ended = await waitForSession(arranged, session.id, (one) => one.status === "exited");
      expect(ended.exitedAt).not.toBeNull();
      expect(ended.resumable).toBe(true);
    });
  });

  it("ignores a runner reporting on a session that is not placed on it", async () => {
    await withFleet(async (arranged) => {
      // The runner answers no start, so only `session.started` can move
      // either session out of `starting`.
      arranged.wire.answering(() => undefined);
      const session = await spawnSessionOrFail(arranged, { prompt: "hello" });
      const other = await arranged.harness.insertRunner({ name: "elsewhere" });
      await Effect.runPromise(
        Effect.orDie(
          withTransaction(
            arranged.harness.sql,
            arranged.harness.sql`
            UPDATE sessions SET runner_id = unhex(replace(${other.id}, '-', ''))
            WHERE id = unhex(replace(${session.id}, '-', ''))`,
          ),
        ),
      );

      reportEvent(arranged.wire, 1, {
        eventId: crypto.randomUUID(),
        sessionId: session.id,
        at,
        _tag: "session.started",
      });
      // A second session, on the runner that really has it, reported after the
      // first. Frames from one socket are handled in order, so once this one is
      // applied, the one before it has been handled too. Waiting for a fixed
      // time would only show the controller had not got to it yet.
      const mine = await spawnSessionOrFail(arranged, { prompt: "hello" });
      reportEvent(arranged.wire, 2, {
        eventId: crypto.randomUUID(),
        sessionId: mine.id,
        at,
        _tag: "session.started",
      });
      await waitForSession(arranged, mine.id, (one) => one.status === "idle");

      expect(await readStreamRows(arranged.harness, session.id)).toEqual([]);
      expect((await readSession(arranged, session.id)).status).toBe("starting");
    });
  });
});

describe("a runner that leaves", () => {
  it("has the session exit it reported just before its goodbye handled, though the close is read first", async () => {
    await withFleet(async (arranged) => {
      const session = await startSession(arranged, "hello");

      // A leaving runner reports its sessions' exits, says goodbye and closes.
      // The reports before the exit keep the controller busy, so the close is
      // read while the exit is still queued. An exit dropped there would
      // leave the session `busy` until the runner reconnects.
      //
      // 50 reports are enough: the controller reads all of them, the exit and
      // the close before it handles the first (measured: 51 frames still
      // queued when the close is read). More only slow the test, and on a
      // loaded machine the controller gives up on frames still queued five
      // seconds after the close, which 300 reports could exceed.
      for (let report = 0; report < 50; report++) {
        arranged.wire.send({ _tag: "factsReport", facts: FACTS });
      }
      reportExited(arranged.wire, session.id, 2);
      arranged.wire.send({ _tag: "goodbye" });
      arranged.wire.close();

      const ended = await waitForSession(arranged, session.id, (one) => one.status === "exited");
      expect(ended.status).toBe("exited");
    });
  });
});

describe("session.input", () => {
  it("leaves the input queued, with a reason, when an idle session's runner has disconnected", async () => {
    await withFleet(async (arranged) => {
      const session = await startIdleSession(arranged, "hello");
      arranged.wire.close();
      await waitForRunnerGone(arranged);

      const response = await sendInput(arranged, session.id, { text: "into the void" });

      expect(response.status).toBe(409);
      // A failed or unanswered delivery is not a cancel by the user. The input
      // stays visible, with the reason on it, and is tried again at the next
      // turn boundary.
      const row = (await listInputs(arranged, session.id)).at(-1);
      expect(row).toMatchObject({ text: "into the void", status: "queued", delivery: null });
      expect(row!.sentAt).toBeNull();
      expect(typeof row!.reason).toBe("string");
    });
  });
});

describe("session.input, queued by default", () => {
  it("queues a busy session's input without sending a frame", async () => {
    await withFleet(async (arranged) => {
      const session = await startSession(arranged, "hello");
      reportEvent(arranged.wire, ...buildTranscript(session.id)[1]!);
      await waitForSession(arranged, session.id, (one) => one.status === "busy");
      const before = listInputFrames(arranged.wire).length;

      const response = await sendInput(arranged, session.id, { text: "mid-turn" });

      expect(response.status, await response.clone().text()).toBe(200);
      expect(await response.json()).toMatchObject({ result: "queued" });
      expect(listInputFrames(arranged.wire)).toHaveLength(before);
      expect((await listInputs(arranged, session.id)).at(-1)).toMatchObject({
        text: "mid-turn",
        status: "queued",
        delivery: null,
        sentAt: null,
      });
    });
  });

  it("delivers to an idle session at once, and returns the result the runner reports, never one the controller chose", async () => {
    await withFleet(async (arranged) => {
      const session = await startIdleSession(arranged, "hello");
      arranged.wire.answering(() => "steered");

      const response = await sendInput(arranged, session.id, { text: "again" });

      expect(response.status, await response.clone().text()).toBe(200);
      const answer = (await response.json()) as { inputId: string; result: string };
      expect(answer.result).toBe("steered");
      const sent = listInputFrames(arranged.wire).at(-1)!;
      expect(sent.requestId).toBe(answer.inputId);
      expect(sent.input.text).toBe("again");
      expect((await listInputs(arranged, session.id)).at(-1)).toMatchObject({
        id: answer.inputId,
        status: "delivered",
        delivery: "steered",
      });
    });
  });
});

/**
 * The model options one input sends: validated against the session's own
 * account in its harness, merged over the options the row already has, and all dropped when
 * the input changes the model, because the options belong to the model.
 */
describe("session.input: the model options a submission carries", () => {
  /** Reads the session's current model selection. */
  const readModelSelection = async (arranged: Arranged, id: string): Promise<unknown> =>
    (await readSession(arranged, id)).modelSelection;

  it("stores the options and sends them on the frame for that input", async () => {
    await withFleet(async (arranged) => {
      const session = await startIdleSession(arranged, "hello");

      const response = await sendInput(arranged, session.id, {
        text: "again",
        options: { effort: "high" },
      });

      expect(response.status, await response.clone().text()).toBe(200);
      const { inputId } = (await response.json()) as { inputId: string };
      expect(await readModelSelection(arranged, session.id)).toEqual({
        model: "clever",
        options: { effort: "high" },
      });
      const frames = await waitForFrames<SessionInput>(arranged.wire, "sessionInput", 1);
      const sent = frames.find((frame) => frame.requestId === inputId)!;
      expect(sent.input.modelSelection).toEqual({
        model: "clever",
        options: { effort: "high" },
      });
    });
  });

  it("merges the options over the ones the row already has", async () => {
    await withFleet(async (arranged) => {
      const session = await startSession(arranged, "hello");
      const first = await sendInput(arranged, session.id, {
        text: "again",
        options: { effort: "high" },
      });
      expect(first.status, await first.clone().text()).toBe(200);

      const second = await sendInput(arranged, session.id, {
        text: "and again",
        options: { fastMode: true },
      });

      expect(second.status, await second.clone().text()).toBe(200);
      expect(await readModelSelection(arranged, session.id)).toEqual({
        model: "clever",
        options: { effort: "high", fastMode: true },
      });
    });
  });

  it("changes the model and keeps nothing when the new model is given none", async () => {
    await withFleet(async (arranged) => {
      const session = await startSession(arranged, "hello");
      const first = await sendInput(arranged, session.id, {
        text: "again",
        options: { effort: "high", fastMode: true },
      });
      expect(first.status, await first.clone().text()).toBe(200);

      const changed = await sendInput(arranged, session.id, {
        text: "on the other one",
        model: "fast",
      });

      expect(changed.status, await changed.clone().text()).toBe(200);
      expect(await readModelSelection(arranged, session.id)).toEqual({
        model: "fast",
        options: {},
      });
    });
  });

  it("keeps the options when the input names the model the session is already on", async () => {
    await withFleet(async (arranged) => {
      const session = await startSession(arranged, "hello");
      const first = await sendInput(arranged, session.id, {
        text: "again",
        options: { effort: "high", fastMode: true },
      });
      expect(first.status, await first.clone().text()).toBe(200);

      const restated = await sendInput(arranged, session.id, {
        text: "and again",
        model: "clever",
      });

      expect(restated.status, await restated.clone().text()).toBe(200);
      expect(await readModelSelection(arranged, session.id)).toEqual({
        model: "clever",
        options: { effort: "high", fastMode: true },
      });
    });
  });

  // `options.test.ts` covers the rules. This test covers the wiring: the
  // input is validated against the session's own runner, and a rejected input
  // stores neither the input nor the new selection.
  it("rejects a value the session's model does not offer, stores no input, and keeps the selection", async () => {
    await withFleet(async (arranged) => {
      const session = await startSession(arranged, "hello");
      const before = (await listInputs(arranged, session.id)).length;

      const response = await sendInput(arranged, session.id, {
        text: "again",
        options: { effort: "extreme" },
      });

      expect(response.status, await response.clone().text()).toBe(400);
      const refused = await parseRefusal(response);
      expect(refused.code).toBe("validation");
      expect(refused.paths).toContainEqual(["options", "effort"]);
      expect(await listInputs(arranged, session.id)).toHaveLength(before);
      expect(await readModelSelection(arranged, session.id)).toEqual({
        model: "clever",
        options: {},
      });
    });
  });
});

/**
 * `input.steer`: `POST /api/v1/sessions/:id/inputs/:inputId/steer` uses the
 * normal delivery path for an input already queued behind a running turn.
 */
describe("input.steer", () => {
  /** Starts a busy session with one input queued behind the running turn. */
  const makeBusyWithQueuedInput = async (
    arranged: Arranged,
    text = "steer me",
  ): Promise<{ readonly session: Session; readonly inputId: string }> => {
    const session = await startSession(arranged, "hello");
    reportEvent(arranged.wire, ...buildTranscript(session.id)[1]!);
    await waitForSession(arranged, session.id, (one) => one.status === "busy");
    const queued = await sendInput(arranged, session.id, { text });
    expect(queued.status, await queued.clone().text()).toBe(200);
    const { inputId } = (await queued.json()) as { inputId: string };
    return { session, inputId };
  };

  // The runner answers "opened" when the turn ended while the frame was in
  // flight. The controller returns whichever result the runner reports.
  it.each(["steered", "opened"] as const)(
    "delivers the input's text, and returns %s when the runner reports it",
    async (result) => {
      await withFleet(async (arranged) => {
        const { session, inputId } = await makeBusyWithQueuedInput(arranged, "steer me");
        arranged.wire.answering(() => result);

        const response = await steerInput(arranged, session.id, inputId);

        expect(response.status, await response.clone().text()).toBe(200);
        expect(await response.json()).toEqual({ inputId, result });
        const sent = listInputFrames(arranged.wire).at(-1)!;
        expect(sent.requestId).toBe(inputId);
        expect(sent.input.text).toBe("steer me");
        const row = (await listInputs(arranged, session.id)).find((one) => one.id === inputId);
        expect(row).toMatchObject({ status: "delivered", delivery: result });
      });
    },
  );

  it("rejects an input on a starting session, and sends no frame", async () => {
    await withFleet(async (arranged) => {
      // The runner has not answered the start, so the session stays starting.
      arranged.wire.answering(() => undefined);
      const session = await spawnSessionOrFail(arranged, { prompt: "hello" });
      await waitForStartFrames(arranged, session.id, 1);
      // The start already carries the prompt, so steering the prompt is refused
      // as already sent. A second input stays queued, so only the session's
      // status can refuse it.
      const queued = await sendInput(arranged, session.id, { text: "steer me" });
      expect(queued.status, await queued.clone().text()).toBe(200);
      const { inputId } = (await queued.json()) as { inputId: string };

      const response = await steerInput(arranged, session.id, inputId);

      expect(response.status, await response.clone().text()).toBe(409);
      expect(await response.text()).toContain("only a busy session can be steered");
      expect(listInputFrames(arranged.wire)).toEqual([]);
    });
  });

  it("rejects an input that is already delivered", async () => {
    await withFleet(async (arranged) => {
      const { session, inputId } = await makeBusyWithQueuedInput(arranged);
      arranged.wire.answering(() => "steered");
      const first = await steerInput(arranged, session.id, inputId);
      expect(first.status, await first.clone().text()).toBe(200);
      const before = listInputFrames(arranged.wire).length;

      const again = await steerInput(arranged, session.id, inputId);

      expect(again.status, await again.clone().text()).toBe(409);
      expect(listInputFrames(arranged.wire)).toHaveLength(before);
    });
  });

  it("rejects an input that has been cancelled", async () => {
    await withFleet(async (arranged) => {
      const { session, inputId } = await makeBusyWithQueuedInput(arranged);
      const cancelled = await cancelInput(arranged, session.id, inputId);
      expect(cancelled.status, await cancelled.clone().text()).toBe(200);
      const before = listInputFrames(arranged.wire).length;

      const response = await steerInput(arranged, session.id, inputId);

      expect(response.status, await response.clone().text()).toBe(409);
      expect(listInputFrames(arranged.wire)).toHaveLength(before);
    });
  });

  // Tested by what the caller and the runner see, not by the stored `sentAt`
  // field: a second steer while the first is still unanswered must be
  // rejected, and the runner must never get a second frame for the same input.
  it("rejects an input already sent, and sends no second frame for it", async () => {
    await withFleet(async (arranged) => {
      const { session, inputId } = await makeBusyWithQueuedInput(arranged);
      arranged.wire.answering(() => undefined);
      const before = listInputFrames(arranged.wire).length;

      const inFlight = steerInput(arranged, session.id, inputId);
      await waitForFrames<SessionInput>(arranged.wire, "sessionInput", before + 1);

      const concurrent = await steerInput(arranged, session.id, inputId);

      expect(concurrent.status, await concurrent.clone().text()).toBe(409);
      expect(listInputFrames(arranged.wire)).toHaveLength(before + 1);

      // Answer the held frame, so nothing is outstanding when the test harness
      // closes the socket.
      arranged.wire.release("steered");
      await inFlight;
    });
  });

  it("interrupts the running turn and sends the input as the next turn, on a harness that does not steer natively", async () => {
    await withFleet(async (arranged) => {
      const session = await spawnSessionOrFail(arranged, {
        prompt: "hello",
        providerAccountId: findProviderAccountId(arranged, "harnesses/limited"),
      });
      const events = buildTranscript(session.id);
      await waitForStartFrames(arranged, session.id, 1);
      reportEvent(arranged.wire, ...events[0]!);
      reportEvent(arranged.wire, ...events[1]!);
      await waitForSession(arranged, session.id, (one) => one.status === "busy");
      const queued = await sendInput(arranged, session.id, { text: "steer me" });
      expect(queued.status, await queued.clone().text()).toBe(200);
      const { inputId } = (await queued.json()) as { inputId: string };
      const before = listInputFrames(arranged.wire).length;

      const response = await steerInput(arranged, session.id, inputId);

      expect(response.status, await response.clone().text()).toBe(200);
      expect(await response.json()).toEqual({ inputId, result: "queued" });
      const [interrupt] = await waitForFrames<SessionInterruptFrame>(
        arranged.wire,
        "sessionInterrupt",
        1,
      );
      expect(interrupt!.sessionId).toBe(session.id);
      // Nothing is sent into the turn being interrupted.
      expect(listInputFrames(arranged.wire)).toHaveLength(before);

      // The interrupted turn ends, and the input goes in as the next turn.
      reportEvent(arranged.wire, 3, {
        eventId: crypto.randomUUID(),
        sessionId: session.id,
        at,
        _tag: "turn.completed",
        turnId: "t1",
        state: "interrupted",
      });
      const delivered = await waitUntil("sent the input as the next turn", async () => {
        const row = (await listInputs(arranged, session.id)).find((one) => one.id === inputId);
        return row?.status === "delivered" ? row : undefined;
      });
      expect(delivered.delivery).toBe("opened");
      expect(
        listInputFrames(arranged.wire).filter((one) => one.input.text === "steer me"),
      ).toHaveLength(1);
    });
  });

  it("returns not_found for an input id that belongs to another session", async () => {
    await withFleet(async (arranged) => {
      const { inputId } = await makeBusyWithQueuedInput(arranged);
      const elsewhere = await spawnSessionOrFail(arranged, { prompt: "elsewhere" });

      const response = await steerInput(arranged, elsewhere.id, inputId);

      expect(response.status).toBe(404);
    });
  });

  it("puts an input the runner rejected back to queued, with sentAt cleared and the runner's message as the reason", async () => {
    await withFleet(async (arranged) => {
      const { session, inputId } = await makeBusyWithQueuedInput(arranged);
      arranged.wire.answering(() => ({
        error: new AdapterFailed({ message: "no such model here" }),
      }));

      const response = await steerInput(arranged, session.id, inputId);

      expect(response.status, await response.clone().text()).toBe(409);
      expect(await response.text()).toContain("no such model here");
      const row = (await listInputs(arranged, session.id)).find((one) => one.id === inputId);
      expect(row).toMatchObject({
        status: "queued",
        sentAt: null,
        reason: "no such model here",
      });
    });
  });
});

describe("session.input with steer", () => {
  it("steers the input into a busy session's running turn, and sends it only once", async () => {
    await withFleet(async (arranged) => {
      const session = await startBusySession(arranged, "hello");
      arranged.wire.answering(() => "steered");

      const response = await sendInput(arranged, session.id, { text: "steer me", steer: true });

      expect(response.status, await response.clone().text()).toBe(200);
      const answer = (await response.json()) as { inputId: string; result: string };
      expect(answer.result).toBe("steered");
      expect(listInputFrames(arranged.wire).at(-1)!.requestId).toBe(answer.inputId);

      // The turn ends, and the flush finds nothing left to send.
      reportTurnCompleted(arranged, session.id, 3);
      await waitForSession(arranged, session.id, (one) => one.status === "idle");
      expect(
        listInputFrames(arranged.wire).filter((one) => one.input.text === "steer me"),
      ).toHaveLength(1);
      expect((await listInputs(arranged, session.id)).at(-1)).toMatchObject({
        id: answer.inputId,
        status: "delivered",
        delivery: "steered",
      });
    });
  });

  it("answers queued with the input's id when the runner refuses the steer, and keeps the input waiting", async () => {
    await withFleet(async (arranged) => {
      const session = await startBusySession(arranged, "hello");
      arranged.wire.answering(() => ({
        error: new AdapterFailed({ message: "the harness is not ready" }),
      }));

      const response = await sendInput(arranged, session.id, { text: "steer me", steer: true });

      expect(response.status, await response.clone().text()).toBe(200);
      const answer = (await response.json()) as { inputId: string; result: string };
      expect(answer.result).toBe("queued");
      expect(listInputFrames(arranged.wire).at(-1)!.requestId).toBe(answer.inputId);
      expect(
        (await listInputs(arranged, session.id)).find((one) => one.id === answer.inputId),
      ).toMatchObject({ status: "queued", sentAt: null, reason: "the harness is not ready" });
    });
  });

  it("fails with the steer's error when the session exited while the steer was out, and the input was cancelled", async () => {
    await withFleet(async (arranged) => {
      const session = await startBusySession(arranged, "hello");
      arranged.wire.answering(() => undefined);

      const pending = sendInput(arranged, session.id, { text: "steer me", steer: true });
      await waitForFrames(arranged.wire, "sessionInput", 1);
      reportExited(arranged.wire, session.id, 3);
      await waitForSession(arranged, session.id, (one) => one.status === "exited");
      arranged.wire.release({ error: new AdapterFailed({ message: "the harness exited" }) });
      const response = await pending;

      expect(response.status, await response.clone().text()).toBe(409);
      const [input] = (await listInputs(arranged, session.id)).filter(
        (one) => one.text === "steer me",
      );
      expect(input).toMatchObject({ status: "cancelled" });
    });
  });

  it("opens a turn on an idle session, as without the flag", async () => {
    await withFleet(async (arranged) => {
      const session = await startIdleSession(arranged, "hello");

      const response = await sendInput(arranged, session.id, { text: "again", steer: true });

      expect(response.status, await response.clone().text()).toBe(200);
      const answer = (await response.json()) as { inputId: string; result: string };
      expect(answer.result).toBe("opened");
      expect(listInputFrames(arranged.wire).at(-1)!.requestId).toBe(answer.inputId);
    });
  });

  it("refuses a caller without the steer grant exactly as input.steer refuses it, and stores nothing", async () => {
    await withFleet(async (arranged) => {
      const target = await startBusySession(arranged, "hello");
      const queued = await sendInput(arranged, target.id, { text: "waiting" });
      expect(queued.status, await queued.clone().text()).toBe(200);
      const { inputId } = (await queued.json()) as { inputId: string };
      const { token } = await spawnThreadWithGrants(arranged, "reader", ["session.read"]);
      const before = await listInputs(arranged, target.id);

      const refused = await post(
        arranged.harness.base,
        `/api/v1/sessions/${target.id}/input`,
        { text: "steer me", steer: true },
        token,
      );
      const steered = await send(
        "POST",
        arranged.harness.base,
        `/api/v1/sessions/${target.id}/inputs/${inputId}/steer`,
        { token },
      );

      expect(refused.status).toBe(403);
      expect(steered.status).toBe(403);
      const refusal = (await refused.json()) as { error: unknown };
      expect(refusal.error).toMatchObject({
        code: "forbidden",
        details: { grant: "session.steer" },
      });
      expect(refusal).toEqual(await steered.json());
      expect(await listInputs(arranged, target.id)).toEqual(before);
    });
  });
});

describe("session.input from a session", () => {
  const sendFrom = (
    arranged: Arranged,
    token: string,
    targetId: string,
    body: Record<string, unknown>,
  ): Promise<Response> =>
    post(arranged.harness.base, `/api/v1/sessions/${targetId}/input`, body, token);

  it("steers into a busy session's running turn when the caller leaves `steer` out", async () => {
    await withFleet(async (arranged) => {
      const sender = await spawnThreadWithGrants(arranged, "messenger", ["session.steer"]);
      const target = await startBusySession(arranged, "hello");
      arranged.wire.answering(() => "steered");

      const response = await sendFrom(arranged, sender.token, target.id, { text: "rebase now" });

      expect(response.status, await response.clone().text()).toBe(200);
      const answer = (await response.json()) as { inputId: string; result: string };
      expect(answer.result).toBe("steered");
      expect(listInputFrames(arranged.wire).at(-1)).toMatchObject({
        requestId: answer.inputId,
        sessionId: target.id,
      });
    });
  });

  it("queues the input when the caller sends `steer: false`", async () => {
    await withFleet(async (arranged) => {
      const sender = await spawnThreadWithGrants(arranged, "messenger", ["session.steer"]);
      const target = await startBusySession(arranged, "hello");
      const before = listInputFrames(arranged.wire).length;

      const response = await sendFrom(arranged, sender.token, target.id, {
        text: "when you are done",
        steer: false,
      });

      expect(response.status, await response.clone().text()).toBe(200);
      expect(await response.json()).toMatchObject({ result: "queued" });
      expect(listInputFrames(arranged.wire)).toHaveLength(before);
    });
  });

  it("queues the input when a session sends it to itself, because steering could interrupt its own command", async () => {
    await withFleet(async (arranged) => {
      const sender = await spawnThreadWithGrants(arranged, "messenger", ["session.steer"]);
      const before = listInputFrames(arranged.wire).length;

      const response = await sendFrom(arranged, sender.token, sender.session.id, {
        text: "note to self",
      });

      expect(response.status, await response.clone().text()).toBe(200);
      expect(await response.json()).toMatchObject({ result: "queued" });
      expect(listInputFrames(arranged.wire)).toHaveLength(before);
    });
  });

  it("interrupts the running turn of a harness that does not steer natively", async () => {
    await withFleet(async (arranged) => {
      const sender = await spawnThreadWithGrants(arranged, "messenger", ["session.steer"]);
      const target = await spawnSessionOrFail(arranged, {
        prompt: "hello",
        providerAccountId: findProviderAccountId(arranged, "harnesses/limited"),
      });
      const events = buildTranscript(target.id);
      await waitForStartFrames(arranged, target.id, 1);
      reportEvent(arranged.wire, ...events[0]!);
      reportEvent(arranged.wire, ...events[1]!);
      await waitForSession(arranged, target.id, (one) => one.status === "busy");

      const response = await sendFrom(arranged, sender.token, target.id, { text: "rebase now" });

      expect(response.status, await response.clone().text()).toBe(200);
      expect(await response.json()).toMatchObject({ result: "queued" });
      const [interrupt] = await waitForFrames<SessionInterruptFrame>(
        arranged.wire,
        "sessionInterrupt",
        1,
      );
      expect(interrupt!.sessionId).toBe(target.id);
    });
  });
});

describe("the sender an input frame names", () => {
  it("names the session whose agent sent a message to another session", async () => {
    await withFleet(async (arranged) => {
      const sender = await spawnThreadWithGrants(arranged, "messenger", ["session.steer"]);
      const receiver = await startIdleSession(arranged, "hello");

      const response = await post(
        arranged.harness.base,
        `/api/v1/sessions/${receiver.id}/input`,
        { text: "The 3DS fix is merged, rebase on main" },
        sender.token,
      );

      expect(response.status, await response.clone().text()).toBe(200);
      const frame = listInputFrames(arranged.wire).at(-1)!;
      expect(frame.sessionId).toBe(receiver.id);
      expect(frame.input.senderSessionId).toBe(sender.session.id);
    });
  });

  it("names the spawning session on the start frame of a session it spawned", async () => {
    await withFleet(async (arranged) => {
      const created = await post(
        arranged.harness.base,
        "/api/v1/agents",
        {
          name: "helper",
          systemPrompt: "You help.",
          providerAccountId: findProviderAccountId(arranged, "harnesses/full"),
          permissionProfileId: (await createProfile(arranged, "narrow", ["session.read"])).id,
        },
        arranged.token,
      );
      expect(created.status, await created.clone().text()).toBe(200);
      const agent = (await created.json()) as { readonly id: string };
      const spawner = await spawnThreadWithGrants(arranged, "spawner", [
        "session.spawn",
        "session.read",
      ]);

      const response = await post(
        arranged.harness.base,
        "/api/v1/sessions",
        { agentId: agent.id, prompt: "assess this" },
        spawner.token,
      );

      expect(response.status, await response.clone().text()).toBe(200);
      const child = (await response.json()) as Session;
      const [start] = await waitForStartFrames(arranged, child.id, 1);
      expect(start!.input.senderSessionId).toBe(spawner.session.id);
      // The start carries the first input itself, so no input frame sends it
      // a second time.
      const delivered = await waitUntil("delivered the first input", async () => {
        const [row] = await listInputs(arranged, child.id);
        return row?.status === "delivered" ? row : undefined;
      });
      expect([start!.requestId, start!.input.text]).toEqual([delivered.id, "assess this"]);
      expect(listInputFrames(arranged.wire)).toEqual([]);
    });
  });
});

describe("the sender of an input someone else changed", () => {
  /**
   * Has a session's agent queue a message on a busy session (`steer: false`,
   * because a session's message is steered otherwise), has the caller
   * holding `updaterToken` rewrite it, then ends the busy turn so the flush
   * sends it. Returns the changed input as `input.update` answered it, and the
   * frame that carried it.
   */
  const rewriteAndSend = async (
    arranged: Arranged,
    updaterToken: string,
  ): Promise<{ readonly changed: StoredInput; readonly frame: SessionInput }> => {
    const receiver = await startBusySession(arranged, "hello");
    const author = await spawnThreadWithGrants(arranged, "author", ["session.steer"]);
    const queued = await post(
      arranged.harness.base,
      `/api/v1/sessions/${receiver.id}/input`,
      { text: "the author's words", steer: false },
      author.token,
    );
    expect(queued.status, await queued.clone().text()).toBe(200);
    const { inputId } = (await queued.json()) as { inputId: string };

    const updated = await send(
      "PATCH",
      arranged.harness.base,
      `/api/v1/sessions/${receiver.id}/inputs/${inputId}`,
      { body: { text: "the updater's words" }, token: updaterToken },
    );
    expect(updated.status, await updated.clone().text()).toBe(200);
    const changed = (await updated.json()) as StoredInput;

    reportTurnCompleted(arranged, receiver.id, 3);
    await waitUntil("sent the changed input", async () => {
      const row = (await listInputs(arranged, receiver.id)).find((one) => one.id === inputId);
      return row?.status === "delivered" ? row : undefined;
    });
    const frame = listInputFrames(arranged.wire).find((one) => one.requestId === inputId)!;
    expect(frame.input.text).toBe("the updater's words");
    return { changed, frame };
  };

  it("names the session that changed another session's message", async () => {
    await withFleet(async (arranged) => {
      const updater = await spawnThreadWithGrants(arranged, "updater", ["session.steer"]);

      const { changed, frame } = await rewriteAndSend(arranged, updater.token);

      expect(changed.actor).toBe(`session:${updater.session.id}`);
      expect(frame.input.senderSessionId).toBe(updater.session.id);
    });
  });

  it("names no sender once the owner changed an agent's message", async () => {
    await withFleet(async (arranged) => {
      const { changed, frame } = await rewriteAndSend(arranged, arranged.token);

      expect(changed.actor).toBe("user");
      expect(frame.input).not.toHaveProperty("senderSessionId");
    });
  });
});

describe("a session's inputs", () => {
  /** Starts a session with one delivered input, one still queued, and one cancelled. */
  const withInputs = async (arranged: Arranged): Promise<Session> => {
    const session = await spawnSessionOrFail(arranged, {
      prompt: "hello",
      providerAccountId: findProviderAccountId(arranged, "harnesses/limited"),
    });
    const events = buildTranscript(session.id);
    await waitForStartFrames(arranged, session.id, 1);
    reportEvent(arranged.wire, ...events[0]!);
    reportEvent(arranged.wire, ...events[1]!);
    await waitForSession(arranged, session.id, (one) => one.status === "busy");
    // The harness does not support steering, so both inputs are queued.
    for (const text of ["second", "third"]) {
      const queued = await sendInput(arranged, session.id, { text });
      expect(queued.status, await queued.clone().text()).toBe(200);
    }
    const rows = await listInputs(arranged, session.id);
    const cancelled = await cancelInput(arranged, session.id, rows[2]!.id);
    expect(cancelled.status, await cancelled.clone().text()).toBe(200);
    return session;
  };

  it("lists them oldest first, whatever their status", async () => {
    await withFleet(async (arranged) => {
      const session = await withInputs(arranged);

      const rows = await listInputs(arranged, session.id);

      expect(rows.map((row) => [row.text, row.status, row.delivery])).toEqual([
        ["hello", "delivered", "opened"],
        ["second", "queued", null],
        ["third", "cancelled", null],
      ]);
      expect(rows[0]).toMatchObject({ sessionId: session.id, source: "user", actor: "user" });
      expect(typeof rows[0]!.createdAt).toBe("string");
      expect(typeof rows[0]!.deliveredAt).toBe("string");
      expect(rows[1]!.deliveredAt).toBeNull();
    });
  });

  it("edits a queued input, rejects a delivered or cancelled one, and announces the session change", async () => {
    await withFleet(async (arranged) => {
      const session = await withInputs(arranged);
      const rows = await listInputs(arranged, session.id);
      const ticket = await fetchTicket(arranged.harness.base, arranged.token);

      await onSocket(arranged.harness.base, (client) =>
        Effect.gen(function* () {
          yield* client.hello({ v: 1, ticket });
          const announced = yield* collectPushes(client, "session");
          yield* Effect.promise(() => waitForLiveToSettle());

          const edited = yield* Effect.promise(() =>
            patchInput(arranged, session.id, rows[1]!.id, { text: "second, rewritten" }),
          );
          expect(edited.status, yield* Effect.promise(() => edited.clone().text())).toBe(200);
          expect(yield* Effect.promise(() => edited.json())).toMatchObject({
            id: rows[1]!.id,
            text: "second, rewritten",
            status: "queued",
          });

          const heard = yield* Effect.promise(() =>
            waitWithin(2000, () =>
              announced.received.some((message) =>
                (message as { ids?: ReadonlyArray<string> }).ids?.includes(session.id),
              ),
            ),
          );
          expect(heard).toBe(true);
          yield* Fiber.interrupt(announced.fiber);
        }),
      );

      const delivered = await patchInput(arranged, session.id, rows[0]!.id, { text: "no" });
      expect(delivered.status).toBe(409);
      expect(await delivered.text()).toContain("delivered");

      const cancelled = await patchInput(arranged, session.id, rows[2]!.id, { text: "no" });
      expect(cancelled.status).toBe(409);
      expect(await cancelled.text()).toContain("cancelled");
    });
  });

  it("cancels a queued input, rejects a cancelled one, and never cancels another session's input", async () => {
    await withFleet(async (arranged) => {
      const session = await withInputs(arranged);
      const other = await spawnSessionOrFail(arranged, { prompt: "elsewhere" });
      const rows = await listInputs(arranged, session.id);

      const gone = await cancelInput(arranged, session.id, rows[1]!.id);
      expect(gone.status, await gone.clone().text()).toBe(200);
      expect(await gone.json()).toMatchObject({ id: rows[1]!.id, status: "cancelled" });

      const again = await cancelInput(arranged, session.id, rows[1]!.id);
      expect(again.status).toBe(409);
      expect(await again.text()).toContain("cancelled");

      const elsewhere = await cancelInput(arranged, other.id, rows[1]!.id);
      expect(elsewhere.status).toBe(404);
    });
  });
});

describe("the queue at the transition to idle", () => {
  it("puts the session back in the queue when its runner disconnects before the start frame is sent", async () => {
    await withFleet(async (arranged) => {
      arranged.wire.close();
      await waitForRunnerGone(arranged);
      await markDisconnectedRunnerOnline(arranged);

      const response = await spawnSession(arranged, { prompt: "never sent" });

      expect(response.status, await response.clone().text()).toBe(200);
      const session = (await response.json()) as Session;
      await waitForSession(arranged, session.id, (one) => one.status === "queued");
      // The frame never left the controller, so the input waits as if it had
      // never been claimed, with no reason to show.
      expect(await listInputs(arranged, session.id)).toMatchObject([
        { text: "never sent", status: "queued", sentAt: null, reason: null },
      ]);
    });
  });

  it("records an input the runner takes after the caller stopped waiting, and never sends it again", async () => {
    await withFleet(
      async (arranged) => {
        const session = await startIdleSession(arranged, "zero");
        arranged.wire.answering(() => undefined);
        // The caller is told the input is on its way, so it does not send it again.
        const unanswered = await sendInput(arranged, session.id, { text: "one" });
        expect(await unanswered.json()).toMatchObject({ result: "queued" });
        // The input stays on the wire, waiting for the runner's answer.
        const onTheWire = (await listInputs(arranged, session.id))[1];
        expect(onTheWire?.status).toBe("queued");
        expect(onTheWire?.sentAt).not.toBeNull();

        // The harness takes the input late, as Codex can after 30 seconds.
        arranged.wire.release("opened");
        await waitUntil("recorded the late answer", async () => {
          const row = (await listInputs(arranged, session.id))[1];
          return row?.status === "delivered" ? row : undefined;
        });
        reportTurnStarted(arranged, session.id, 4);
        reportTurnCompleted(arranged, session.id, 5);
        await waitForSession(arranged, session.id, (one) => one.status === "idle");

        // The turn the late answer opened has ended, and nothing was sent again.
        expect(listInputFrames(arranged.wire)).toHaveLength(1);
        expect((await listInputs(arranged, session.id))[1]).toMatchObject({
          status: "delivered",
          delivery: "opened",
          sentAt: null,
          reason: null,
        });
      },
      // The tick is stopped so that only the change to idle could send the
      // input again.
      { eventRoutingInterval: NO_TICK, inputDeadline: EXPIRING_INPUT_DEADLINE },
    );
  });

  it("settles an input the runner refuses after the caller stopped waiting, as the refusal's tag says", async () => {
    await withFleet(
      async (arranged) => {
        const session = await startIdleSession(arranged, "zero");
        arranged.wire.answering(() => undefined);
        expect((await sendInput(arranged, session.id, { text: "one" })).status).toBe(200);

        // A refusal that proves the harness did not take the input puts it
        // back to waiting, with the runner's reason.
        arranged.wire.release({ error: new InputNotDelivered({ message: "pi refused it" }) });
        const [, one] = await waitUntil("put the input back to waiting", async () => {
          const rows = await listInputs(arranged, session.id);
          return rows[1]?.sentAt === null ? rows : undefined;
        });
        expect(one).toMatchObject({ status: "queued", reason: "pi refused it" });

        // A failure that leaves it unknown whether the harness took the input
        // fails it, so it is never sent again.
        await arranged.harness.runWithLiveSessions(
          Effect.flatMap(Live, (live) => live.deliverQueuedInput(session.id)),
        );
        await waitForFrames<SessionInput>(arranged.wire, "sessionInput", 2);
        arranged.wire.release({
          error: new HarnessProtocolError({ message: "codex did not answer turn/start" }),
        });
        const failed = await waitUntil("failed the input", async () => {
          const row = (await listInputs(arranged, session.id))[1];
          return row?.status === "cancelled" ? row : undefined;
        });
        expect(failed).toMatchObject({ reason: "codex did not answer turn/start", sentAt: null });
      },
      { eventRoutingInterval: NO_TICK, inputDeadline: EXPIRING_INPUT_DEADLINE },
    );
  });

  it("stores an input for an idle session that has an input on the wire as waiting, and does not send it", async () => {
    await withFleet(async (arranged) => {
      const session = await startIdleSession(arranged, "zero");
      arranged.wire.answering(() => undefined);
      // Answered at the end, so the first input stays on the wire meanwhile.
      const held = sendInput(arranged, session.id, { text: "one" });
      await waitForFrames<SessionInput>(arranged.wire, "sessionInput", 1);

      // The session still reads idle, but the runner takes one input per
      // turn boundary, so the second input waits like one for a busy session.
      const second = await sendInput(arranged, session.id, { text: "two" });

      expect(await second.json()).toMatchObject({ result: "queued" });
      expect((await listInputs(arranged, session.id))[2]).toMatchObject({
        text: "two",
        status: "queued",
        sentAt: null,
      });
      expect(listInputFrames(arranged.wire).map((frame) => frame.input.text)).toEqual(["one"]);
      arranged.wire.release("opened");
      expect((await held).status).toBe(200);
    });
  });

  it("sends no second frame for an input a flush has already sent", async () => {
    await withFleet(async (arranged) => {
      const session = await startIdleSession(arranged, "zero");
      arranged.wire.answering((frame) => (frame.input.text === "one" ? undefined : "opened"));
      // Answered at the end, so the input stays on the wire for the whole turn.
      const held = sendInput(arranged, session.id, { text: "one" });
      await waitForFrames<SessionInput>(arranged.wire, "sessionInput", 1);
      const sentAt = (await listInputs(arranged, session.id))[1]!.sentAt;
      expect(sentAt).not.toBeNull();

      // A whole turn runs, and the change to idle at its end flushes the
      // queue while the first input is still unanswered.
      reportTurnStarted(arranged, session.id, 4);
      await waitForSession(arranged, session.id, (one) => one.status === "busy");
      reportTurnCompleted(arranged, session.id, 5);
      await waitForSession(arranged, session.id, (one) => one.status === "idle");

      // The flush claims what it sends in the same write that moves the
      // session to idle. A flush that claimed the first input again would
      // have set a new `sentAt` on it by now.
      expect(await listInputs(arranged, session.id)).toMatchObject([
        { text: "zero", status: "delivered" },
        { text: "one", status: "queued", sentAt },
      ]);
      expect(listInputFrames(arranged.wire).map((frame) => frame.input.text)).toEqual(["one"]);
      arranged.wire.release("opened");
      expect((await held).status).toBe(200);
    });
  });

  it("does not send an input cancelled while the input before it is unanswered", async () => {
    await withFleet(async (arranged) => {
      // The start carries the prompt, and the runner does not answer it yet.
      arranged.wire.answering(() => undefined);
      const session = await spawnSessionOrFail(arranged, { prompt: "one" });
      await waitForStartFrames(arranged, session.id, 1);
      const queued = await sendInput(arranged, session.id, { text: "two" });
      const { inputId } = (await queued.json()) as { inputId: string };

      reportEvent(arranged.wire, ...buildTranscript(session.id)[0]!);
      await waitForSession(arranged, session.id, (one) => one.status === "idle");

      // It is waiting behind the unanswered input, so the caller can still
      // cancel it: nothing has claimed it, and only a claimed input cannot be
      // cancelled.
      const gone = await cancelInput(arranged, session.id, inputId);
      expect(gone.status, await gone.clone().text()).toBe(200);

      // The first input is answered now, and opens the turn.
      arranged.wire.release("opened");
      const rows = await waitUntil("recorded the first delivery", async () => {
        const found = await listInputs(arranged, session.id);
        return found[0]!.status === "delivered" ? found : undefined;
      });
      expect(rows.map((row) => row.status)).toEqual(["delivered", "cancelled"]);

      // The turn ends, and the change to idle sends the oldest waiting input.
      // The cancelled input must not be the one it sends.
      reportTurnStarted(arranged, session.id, 2);
      await waitForSession(arranged, session.id, (one) => one.status === "busy");
      reportTurnCompleted(arranged, session.id, 3);
      await waitForSession(arranged, session.id, (one) => one.status === "idle");

      expect(listInputFrames(arranged.wire)).toEqual([]);
    });
  });

  it("sends the next input when the session is next idle, while the first is still unanswered", async () => {
    await withFleet(async (arranged) => {
      arranged.wire.answering((frame) => (frame.input.text === "one" ? undefined : "steered"));
      const session = await spawnSessionOrFail(arranged, { prompt: "one" });
      await waitForStartFrames(arranged, session.id, 1);
      const queued = await sendInput(arranged, session.id, { text: "two" });
      expect(await queued.json()).toMatchObject({ result: "queued" });

      const events = buildTranscript(session.id);
      reportEvent(arranged.wire, ...events[0]!);
      await waitForSession(arranged, session.id, (one) => one.status === "idle");
      // A whole turn runs while the runner has still not answered the input
      // its start carried. When the turn ends, the next input is claimed and
      // sent, even though the first one is still unanswered.
      reportEvent(arranged.wire, ...events[1]!);
      await waitForSession(arranged, session.id, (one) => one.status === "busy");
      reportEvent(arranged.wire, ...events[6]!);

      const sent = await waitForFrames<SessionInput>(arranged.wire, "sessionInput", 1);
      expect(sent.map((frame) => frame.input.text)).toEqual(["two"]);
      arranged.wire.release("opened");
    });
  });

  it("keeps applying another session's events while a flush waits for an answer", async () => {
    await withFleet(async (arranged) => {
      const waiting = await startSession(arranged, "one");
      arranged.wire.answering(() => undefined);
      const queued = await sendInput(arranged, waiting.id, { text: "two" });
      expect(await queued.json()).toMatchObject({ result: "queued" });
      // The prompt's turn ends, and the flush at the change to idle sends
      // "two" and waits for an answer that never comes.
      reportTurnCompleted(arranged, waiting.id, 2);
      await waitForFrames<SessionInput>(arranged.wire, "sessionInput", 1);

      const other = await spawnSessionOrFail(arranged, { prompt: "three" });
      await waitForStartFrames(arranged, other.id, 1);
      reportEvent(arranged.wire, ...buildTranscript(other.id)[0]!);

      await waitForSession(arranged, other.id, (one) => one.status === "idle");
      // The flush is still waiting for an answer, so ingest kept running
      // alongside it instead of waiting for it.
      expect(await listInputs(arranged, waiting.id)).toMatchObject([
        { text: "one", status: "delivered" },
        { text: "two", status: "queued" },
      ]);
      expect((await listInputs(arranged, waiting.id))[1]!.sentAt).not.toBeNull();
    });
  });
});

describe("session.query and session.read", () => {
  it("lists the sessions newest first and filters by status", async () => {
    await withFleet(async (arranged) => {
      const first = await spawnSessionOrFail(arranged, { prompt: "one" });
      const second = await spawnSessionOrFail(arranged, { prompt: "two" });
      reportExited(arranged.wire, first.id, 1);
      await waitForSession(arranged, first.id, (one) => one.status === "exited");

      const listing = await get(arranged.harness.base, "/api/v1/sessions", arranged.token);
      expect(listing.status, await listing.clone().text()).toBe(200);
      const page = (await listing.json()) as { items: ReadonlyArray<Session> };
      expect(page.items.map((one) => one.id)).toEqual([second.id, first.id]);

      const filtered = await get(
        arranged.harness.base,
        "/api/v1/sessions?status=exited",
        arranged.token,
      );
      const gone = (await filtered.json()) as { items: ReadonlyArray<Session> };
      expect(gone.items.map((one) => one.id)).toEqual([first.id]);
    });
  });

  it("filters by several statuses at once, with the query parameter repeated", async () => {
    // The runner page reads capacity exactly like this: `starting`, `idle` and
    // `busy` in one page, and never `exited`.
    await withFleet(async (arranged) => {
      // The runner never answers the first session's start, so it stays
      // `starting`.
      arranged.wire.answering((frame) => (frame.input.text === "one" ? undefined : "opened"));
      const waiting = await spawnSessionOrFail(arranged, { prompt: "one" });
      await waitForStartFrames(arranged, waiting.id, 1);
      const idle = await startIdleSession(arranged, "two");
      const gone = await spawnSessionOrFail(arranged, { prompt: "three" });
      reportExited(arranged.wire, gone.id, 1);
      await waitForSession(arranged, gone.id, (one) => one.status === "exited");

      const filtered = await get(
        arranged.harness.base,
        "/api/v1/sessions?status=starting&status=idle",
        arranged.token,
      );
      expect(filtered.status, await filtered.clone().text()).toBe(200);
      const page = (await filtered.json()) as { items: ReadonlyArray<Session> };
      expect(new Set(page.items.map((one) => one.id))).toEqual(new Set([waiting.id, idle.id]));
    });
  });

  it("returns not_found for an id that matches no session", async () => {
    await withFleet(async (arranged) => {
      const response = await get(
        arranged.harness.base,
        "/api/v1/sessions/0199e0e7-9999-7000-8000-000000000000",
        arranged.token,
      );

      expect(response.status).toBe(404);
    });
  });
});

/**
 * The `conversationId` filter: the sessions that answered one conversation,
 * made through `conversation.send`. The newest of them is the conversation's
 * current session, which the web app reads with `limit=1`.
 */
describe("session.query by conversation", () => {
  it("lists a conversation's sessions newest first, and no Thread", async () => {
    await withAgentFleet(async (arranged) => {
      const base = arranged.harness.base;
      const { conversation } = await readDefaultConversation(arranged);
      await sendMessage(arranged, conversation.id, "hi");
      const [older] = await waitForConversationSessions(arranged, conversation.id, 1);
      await waitForStartFrames(arranged, older!.id, 1);
      // An exit before the runner reported a native id leaves nothing to
      // resume, so the next line places a new session.
      reportEvent(arranged.wire, 1, {
        eventId: crypto.randomUUID(),
        sessionId: older!.id,
        at,
        _tag: "session.exited",
        reason: "crash",
      });
      await waitForSession(arranged, older!.id, (one) => one.status === "exited" && !one.resumable);
      await sendMessage(arranged, conversation.id, "again");
      const [newer] = await waitForConversationSessions(arranged, conversation.id, 2);
      const thread = await spawnSessionOrFail(arranged, { prompt: "a thread" });

      const listing = await get(
        base,
        `/api/v1/sessions?conversationId=${conversation.id}`,
        arranged.token,
      );
      expect(listing.status, await listing.clone().text()).toBe(200);
      const page = (await listing.json()) as { items: ReadonlyArray<Session> };
      expect(page.items.map((one) => one.id)).toEqual([newer!.id, older!.id]);

      const current = await get(
        base,
        `/api/v1/sessions?conversationId=${conversation.id}&sort=createdAt:desc&limit=1`,
        arranged.token,
      );
      expect(current.status, await current.clone().text()).toBe(200);
      expect(
        ((await current.json()) as { items: ReadonlyArray<Session> }).items.map((one) => one.id),
      ).toEqual([newer!.id]);

      const nobody = await get(
        base,
        "/api/v1/sessions?conversationId=0199e0e7-9999-7000-8000-000000000000",
        arranged.token,
      );
      expect(nobody.status, await nobody.clone().text()).toBe(200);
      expect(((await nobody.json()) as { items: ReadonlyArray<Session> }).items).toEqual([]);

      // A Thread answers no conversation.
      expect((await readSession(arranged, thread.id)).conversationId).toBeNull();
    });
  });
});

/**
 * The transcript over HTTP: the rows ingest wrote, encoded through the
 * contract, in position order and one page at a time.
 */
describe("transcript.read", () => {
  const readTranscript = async (
    arranged: Arranged,
    id: string,
    query = "",
  ): Promise<{
    items: ReadonlyArray<{ position: number; event: HarnessEvent }>;
    nextCursor?: string;
  }> => {
    const response = await get(
      arranged.harness.base,
      `/api/v1/sessions/${id}/transcript${query}`,
      arranged.token,
    );
    expect(response.status, await response.clone().text()).toBe(200);
    return (await response.json()) as never;
  };

  it("reads the whole normalized stream back, oldest first", async () => {
    await withFleet(async (arranged) => {
      const session = await spawnSessionOrFail(arranged, { prompt: "hello" });
      await reportTranscript(arranged, session.id);

      const page = await waitUntil("wrote the turn", async () => {
        const found = await readTranscript(arranged, session.id);
        return found.items.some((row) => row.event._tag === "turn.completed") ? found : undefined;
      });

      expect(page.items.map((row) => row.position)).toEqual([1, 2, 3, 4, 5, 6]);
      expect(page.items.map((row) => row.event._tag)).toEqual([
        "session.started",
        "turn.started",
        "content.delta",
        "item.completed",
        "session.usage.updated",
        "turn.completed",
      ]);
      // The whole event survives the round trip, including the merged text.
      const delta = page.items.find((row) => row.event._tag === "content.delta")!.event;
      expect(delta._tag === "content.delta" ? delta.delta : undefined).toBe("Hello");
      expect(page.nextCursor).toBeUndefined();
    });
  });

  it("stores an event with a tag this controller does not know as an unknown event, and keeps the runner connected", async () => {
    await withFleet(async (arranged) => {
      const session = await spawnSessionOrFail(arranged, { prompt: "hello" });
      await reportTranscript(arranged, session.id);
      const at = new Date().toISOString();
      // What a newer runner sends: a tag from a later protocol, with a body this build cannot read.
      const received = {
        _tag: "turn.paused",
        eventId: crypto.randomUUID(),
        sessionId: session.id,
        at,
        turnId: "turn-1",
        reason: { code: 7 },
      };
      reportEvent(arranged.wire, 8, received as never);
      // Sent after the unknown event. A controller that closed the socket on
      // the unknown event would never apply it.
      reportEvent(arranged.wire, 9, {
        eventId: crypto.randomUUID(),
        sessionId: session.id,
        at,
        _tag: "runtime.notice",
        message: "after the unknown event",
      });

      const page = await waitUntil("wrote the event after the unknown one", async () => {
        const found = await readTranscript(arranged, session.id);
        return found.items.some((row) => row.event._tag === "runtime.notice") ? found : undefined;
      });

      expect(page.items.slice(-2).map((row) => row.event)).toEqual([
        {
          _tag: "unknown",
          originalType: "turn.paused",
          payload: received,
          eventId: received.eventId,
          sessionId: session.id,
          at,
        },
        expect.objectContaining({ _tag: "runtime.notice" }),
      ]);
    });
  });

  it("leaves out each event's raw unless includeRaw is true, and keeps an unknown event's payload whole", async () => {
    await withFleet(async (arranged) => {
      const session = await spawnSessionOrFail(arranged, { prompt: "hello" });
      await reportTranscript(arranged, session.id);
      const at = new Date().toISOString();
      const raw = { source: "codex.app-server.notification", payload: { method: "x", n: 1 } };
      // An event of a tag this build does not know: its `raw` is part of
      // what it could not read, so it stays inside the unknown's payload.
      const received = {
        _tag: "turn.paused",
        eventId: crypto.randomUUID(),
        sessionId: session.id,
        at,
        raw,
      };
      reportEvent(arranged.wire, 8, received as never);
      reportEvent(arranged.wire, 9, {
        eventId: crypto.randomUUID(),
        sessionId: session.id,
        at,
        _tag: "runtime.notice",
        message: "with raw",
        raw,
      });
      await waitUntil("wrote the notice", async () => {
        const found = await readTranscript(arranged, session.id);
        return found.items.some((row) => row.event._tag === "runtime.notice") ? found : undefined;
      });

      const [paused, notice] = (await readTranscript(arranged, session.id)).items.slice(-2);
      expect(notice!.event).not.toHaveProperty("raw");
      expect(paused!.event).toMatchObject({ _tag: "unknown", payload: received });

      const [, noticeWithRaw] = (
        await readTranscript(arranged, session.id, "?includeRaw=true")
      ).items.slice(-2);
      expect(noticeWithRaw!.event).toMatchObject({ _tag: "runtime.notice", raw });
    });
  });

  it("reads a stored event of a type this build does not know as an unknown event", async () => {
    await withFleet(async (arranged) => {
      const session = await spawnSessionOrFail(arranged, { prompt: "hello" });
      await reportTranscript(arranged, session.id);
      await waitUntil("wrote the turn", async () => {
        const found = await readTranscript(arranged, session.id);
        return found.items.some((row) => row.event._tag === "turn.completed") ? found : undefined;
      });
      // What a later build leaves behind when it stores a native `turn.paused`
      // event and the operator rolls back to this build on the same database.
      const stored = {
        _tag: "turn.paused",
        eventId: crypto.randomUUID(),
        sessionId: session.id,
        at: new Date().toISOString(),
        turnId: "turn-1",
      };
      await Effect.runPromise(
        Effect.orDie(
          withTransaction(
            arranged.harness.sql,
            arranged.harness.sql`
              INSERT INTO session_stream (session_id, position, runner_seq, at, event)
              VALUES (unhex(replace(${session.id}, '-', '')), 7, 100, ${stored.at},
                      ${JSON.stringify(stored)})`,
          ),
        ),
      );

      const page = await readTranscript(arranged, session.id);

      expect(page.items.at(-1)).toEqual({
        position: 7,
        at: stored.at,
        event: {
          _tag: "unknown",
          originalType: "turn.paused",
          payload: stored,
          eventId: stored.eventId,
          sessionId: session.id,
          at: stored.at,
        },
      });
    });
  });

  it("pages with a cursor that continues exactly where the last page stopped", async () => {
    await withFleet(async (arranged) => {
      const session = await spawnSessionOrFail(arranged, { prompt: "hello" });
      await reportTranscript(arranged, session.id);
      await waitUntil("wrote the turn", async () => {
        const found = await readTranscript(arranged, session.id);
        return found.items.length === 6 ? found : undefined;
      });

      const first = await readTranscript(arranged, session.id, "?limit=4");
      expect(first.items.map((row) => row.position)).toEqual([1, 2, 3, 4]);
      expect(first.nextCursor).toBeDefined();

      const rest = await readTranscript(
        arranged,
        session.id,
        `?cursor=${encodeURIComponent(first.nextCursor!)}`,
      );
      expect(rest.items.map((row) => row.position)).toEqual([5, 6]);
      expect(rest.nextCursor).toBeUndefined();
    });
  });

  it("reads only the rows past `after`, and refuses a cursor from a listing with another `after`", async () => {
    await withFleet(async (arranged) => {
      const session = await spawnSessionOrFail(arranged, { prompt: "hello" });
      await reportTranscript(arranged, session.id);
      await waitUntil("wrote the turn", async () => {
        const found = await readTranscript(arranged, session.id);
        return found.items.length === 6 ? found : undefined;
      });

      const newer = await readTranscript(arranged, session.id, "?after=4");
      expect(newer.items.map((row) => row.position)).toEqual([5, 6]);
      expect((await readTranscript(arranged, session.id, "?after=6")).items).toEqual([]);

      const first = await readTranscript(arranged, session.id, "?after=1&limit=2");
      expect(first.items.map((row) => row.position)).toEqual([2, 3]);
      const rest = await readTranscript(
        arranged,
        session.id,
        `?after=1&cursor=${encodeURIComponent(first.nextCursor!)}`,
      );
      expect(rest.items.map((row) => row.position)).toEqual([4, 5, 6]);

      for (const query of [
        `?after=2&cursor=${encodeURIComponent(first.nextCursor!)}`,
        `?cursor=${encodeURIComponent(first.nextCursor!)}`,
        "?after=-1",
        "?after=1.5",
        "?after=soon",
      ]) {
        const refused = await get(
          arranged.harness.base,
          `/api/v1/sessions/${session.id}/transcript${query}`,
          arranged.token,
        );
        expect(refused.status, query).toBe(400);
      }
    });
  });

  it("returns an empty transcript for a session with no events, and not_found for a missing session", async () => {
    await withFleet(async (arranged) => {
      const session = await spawnSessionOrFail(arranged, { prompt: "hello" });

      expect((await readTranscript(arranged, session.id)).items).toEqual([]);

      const missing = await get(
        arranged.harness.base,
        "/api/v1/sessions/0199e0e7-9999-7000-8000-000000000000/transcript",
        arranged.token,
      );
      expect(missing.status).toBe(404);
    });
  });
});

/**
 * The transcript search over HTTP: what ingest wrote is searchable, `me` is
 * resolved from the session token, and the grant is enforced.
 */
describe("transcript.query", () => {
  const queryPassages = (arranged: Arranged, token: string, query: string): Promise<Response> =>
    get(arranged.harness.base, `/api/v1/transcripts?${query}`, token);

  it("finds a reply ingest wrote, once, though it arrived as several deltas", async () => {
    await withFleet(async (arranged) => {
      const session = await spawnSessionOrFail(arranged, { prompt: "hello" });
      await reportTranscript(arranged, session.id);

      const response = await queryPassages(arranged, arranged.token, "text=hello");

      expect(response.status, await response.clone().text()).toBe(200);
      expect(await response.json()).toEqual({
        items: [{ sessionId: session.id, turnId: "t1", at, excerpt: "Hello" }],
      });
    });
  });

  it("resolves `me` from a session token, and refuses it from the user", async () => {
    await withFleet(async (arranged) => {
      const session = await spawnSessionOrFail(arranged, { prompt: "hello" });
      await reportTranscript(arranged, session.id);
      const thread = await spawnThreadWithGrants(arranged, "reader", ["session.read"]);

      // The Thread created no session, so the search keeps nothing.
      const created = await queryPassages(arranged, thread.token, "text=hello&actor=me");
      expect(created.status, await created.clone().text()).toBe(200);
      expect(await created.json()).toEqual({ items: [] });

      // A Thread runs as no Agent, and the user is not a session. Each
      // refusal names the field that cannot take `me`.
      for (const [token, field] of [
        [thread.token, "agentId"],
        [arranged.token, "agentId"],
        [arranged.token, "actor"],
      ] as const) {
        const refused = await queryPassages(arranged, token, `text=hello&${field}=me`);
        expect(refused.status).toBe(400);
        expect(await readErrorBody(refused)).toMatchObject({
          code: "validation",
          issues: [[field]],
        });
      }
      const noAgent = await queryPassages(arranged, thread.token, "text=hello&agentId=me");
      expect(await noAgent.text()).toContain("runs as no Agent");
    });
  });

  it("refuses a session that does not hold session.read", async () => {
    await withFleet(async (arranged) => {
      const thread = await spawnThreadWithGrants(arranged, "blind", []);

      const response = await queryPassages(arranged, thread.token, "text=hello");

      expect(response.status).toBe(403);
      expect(await readErrorBody(response)).toMatchObject({ grant: "session.read" });
    });
  });
});

describe("session.interrupt", () => {
  it("sends the runner an interrupt for the running turn, and the turn ends as interrupted", async () => {
    await withFleet(async (arranged) => {
      const session = await startSession(arranged, "hello");
      const events = buildTranscript(session.id);
      reportEvent(arranged.wire, ...events[1]!);
      await waitForSession(arranged, session.id, (one) => one.status === "busy");

      const response = await interruptSession(arranged, session.id);

      expect(response.status, await response.clone().text()).toBe(200);
      expect(await response.json()).toMatchObject({ id: session.id, status: "busy" });
      const sent = await waitForFrames<SessionInterruptFrame>(arranged.wire, "sessionInterrupt", 1);
      expect(sent[0]!.sessionId).toBe(session.id);

      reportEvent(arranged.wire, 3, {
        eventId: crypto.randomUUID(),
        sessionId: session.id,
        at,
        _tag: "turn.completed",
        turnId: "t1",
        state: "interrupted",
      });

      await waitForSession(arranged, session.id, (one) => one.status === "idle");
      const completed = await waitUntil("wrote the ended turn", async () => {
        const found = await readStreamRows(arranged.harness, session.id);
        return found.find((row) => row.tag === "turn.completed");
      });
      expect((JSON.parse(completed.event) as { state: string }).state).toBe("interrupted");

      const entries = await arranged.harness.audit("session.interrupted");
      expect(entries).toHaveLength(1);
      expect(entries[0]?.actor).toBe("user");
    });
  });

  it("sends the interrupt whatever status the controller has for the session", async () => {
    await withFleet(async (arranged) => {
      // The prompt is never answered, so the session stays `idle` once it
      // has started, instead of moving to `busy` for the prompt's turn.
      arranged.wire.answering(() => undefined);
      const session = await spawnSessionOrFail(arranged, { prompt: "hello" });
      await waitForFrames<SessionStart>(arranged.wire, "sessionStart", 1);

      // The controller's status lags behind the runner's stream, and only the
      // adapter knows whether a turn is running. The adapter ignores an
      // interrupt when no turn is running.
      const starting = await interruptSession(arranged, session.id);
      expect(starting.status, await starting.clone().text()).toBe(200);

      reportEvent(arranged.wire, 1, {
        eventId: crypto.randomUUID(),
        sessionId: session.id,
        at,
        _tag: "session.started",
      });
      await waitForSession(arranged, session.id, (one) => one.status === "idle");
      const idle = await interruptSession(arranged, session.id);
      expect(idle.status, await idle.clone().text()).toBe(200);

      const sent = await waitForFrames<SessionInterruptFrame>(arranged.wire, "sessionInterrupt", 2);
      expect(sent.map((frame) => frame.sessionId)).toEqual([session.id, session.id]);
      expect(await arranged.harness.audit("session.interrupted")).toHaveLength(2);
    });
  });

  it("rejects a session that has exited, and sends the runner nothing", async () => {
    await withFleet(async (arranged) => {
      const session = await spawnSessionOrFail(arranged, { prompt: "hello" });
      reportExited(arranged.wire, session.id, 1);
      await waitForSession(arranged, session.id, (one) => one.status === "exited");

      const response = await interruptSession(arranged, session.id);

      expect(response.status, await response.clone().text()).toBe(409);
      expect(await response.text()).toContain("has exited");
      expect(listFrames<SessionInterruptFrame>(arranged.wire, "sessionInterrupt")).toEqual([]);
      expect(await arranged.harness.audit("session.interrupted")).toHaveLength(0);
    });
  });
});

describe("session.stop", () => {
  it("sends the runner a stop, and the exit the runner reports ends the session", async () => {
    await withFleet(async (arranged) => {
      const session = await startSession(arranged, "hello");

      const response = await stopSession(arranged, session.id);

      expect(response.status, await response.clone().text()).toBe(200);
      expect(await response.json()).toMatchObject({ id: session.id });
      const sent = await waitForFrames<SessionStopFrame>(arranged.wire, "sessionStop", 1);
      expect(sent[0]!.sessionId).toBe(session.id);

      reportExited(arranged.wire, session.id, 2);

      const ended = await waitForSession(arranged, session.id, (one) => one.status === "exited");
      expect(ended.exitedAt).not.toBeNull();
      const entries = await arranged.harness.audit("session.stopped");
      expect(entries).toHaveLength(1);
      expect(entries[0]?.actor).toBe("user");
    });
  });

  it("ends a starting session as stopped when the runner refuses the start's input and reports a stopped exit", async () => {
    await withFleet(async (arranged) => {
      arranged.wire.answering(() => undefined);
      const session = await spawnSessionOrFail(arranged, { prompt: "hello" });
      const start = (await waitForStartFrames(arranged, session.id, 1))[0]!;
      expect((await readSession(arranged, session.id)).status).toBe("starting");

      const response = await stopSession(arranged, session.id);
      expect(response.status, await response.clone().text()).toBe(200);
      await waitForFrames<SessionStopFrame>(arranged.wire, "sessionStop", 1);
      // A runner that receives the stop before it spawned the harness spawns
      // none: it refuses the start's input and reports the exit itself.
      arranged.wire.release({
        error: new AdapterFailed({
          message: "the session was stopped before its input was handed over",
        }),
      });
      reportExited(arranged.wire, session.id, 1);

      const ended = await waitForSession(arranged, session.id, (one) => one.status === "exited");
      expect(ended.exitedAt).not.toBeNull();
      const row = await waitUntil("cancelled the start input", async () => {
        const [found] = await listInputs(arranged, session.id);
        return found?.id === start.requestId && found.status === "cancelled" ? found : undefined;
      });
      expect(row.sentAt).toBeNull();
      expect(await arranged.harness.audit("session.stopped")).toHaveLength(1);
    });
  });

  it("ends a queued session once when several stops race, and returns the session as it is now", async () => {
    await withFleet(async (arranged) => {
      // The runner's only slot is taken, so the second session waits in the
      // queue with no runner holding it.
      const capped = await send(
        "PATCH",
        arranged.harness.base,
        `/api/v1/runners/${arranged.runnerId}`,
        {
          body: { maxConcurrentSessions: 1 },
          token: arranged.token,
        },
      );
      expect(capped.status, await capped.clone().text()).toBe(200);
      await startSession(arranged, "take the slot");
      const queued = await spawnSessionOrFail(arranged, { prompt: "wait" });
      expect(queued.status).toBe("queued");

      // Each stop can read the session as queued before another one ends it.
      // The stops that lose the race change nothing and record nothing.
      const responses = await Promise.all(
        Array.from({ length: 4 }, () => stopSession(arranged, queued.id)),
      );

      const answered = responses.filter((one) => one.status === 200);
      expect(answered.length).toBeGreaterThan(0);
      for (const response of answered) {
        expect(await response.json()).toMatchObject({ id: queued.id, status: "exited" });
      }
      for (const response of responses.filter((one) => one.status !== 200)) {
        expect(response.status, await response.clone().text()).toBe(409);
      }
      expect((await readSession(arranged, queued.id)).exitedAt).not.toBeNull();
      expect(await arranged.harness.audit("session.stopped")).toHaveLength(1);
      // No runner holds a queued session, so the stop sends no frame, and the
      // ended session must not be started later either.
      await waitToSettle();
      expect(
        listFrames<SessionStopFrame>(arranged.wire, "sessionStop").filter(
          (frame) => frame.sessionId === queued.id,
        ),
      ).toEqual([]);
      expect(listStartFrames(arranged.wire)).toHaveLength(1);
    });
  });

  it("rejects a session that has already exited, and sends the runner nothing", async () => {
    await withFleet(async (arranged) => {
      const session = await spawnSessionOrFail(arranged, { prompt: "hello" });
      reportExited(arranged.wire, session.id, 1);
      await waitForSession(arranged, session.id, (one) => one.status === "exited");

      const response = await stopSession(arranged, session.id);

      expect(response.status, await response.clone().text()).toBe(409);
      expect(listFrames<SessionStopFrame>(arranged.wire, "sessionStop")).toEqual([]);
      expect(await arranged.harness.audit("session.stopped")).toHaveLength(0);
    });
  });
});

describe("session.continue", () => {
  it("forks the parent's native session into a new session that copies the parent", async () => {
    await withFleet(async (arranged) => {
      const parent = await startAndEndSession(arranged, "hello");
      expect(parent.resumable).toBe(true);

      const response = await continueSession(arranged, parent.id, {
        mode: "fork",
        prompt: "carry on",
      });

      expect(response.status, await response.clone().text()).toBe(200);
      const child = (await response.json()) as Session;
      expect(child.id).not.toBe(parent.id);
      expect(child).toMatchObject({
        status: "starting",
        runnerId: parent.runnerId,
        providerAccountId: parent.providerAccountId,
        permissionProfileId: parent.permissionProfileId,
        accessMode: parent.accessMode,
        requestedAccessMode: parent.requestedAccessMode,
        workspaceId: parent.workspaceId,
        // A fork records its parent.
        parentSessionId: parent.id,
      });
      expect(child.modelSelection).toEqual({ model: "clever", options: {} });

      const starts = await waitForFrames<SessionStart>(arranged.wire, "sessionStart", 2);
      expect(starts[1]!.sessionId).toBe(child.id);
      expect(starts[1]!.spec.continue).toEqual({ nativeSessionId: "native-1", mode: "fork" });
      // The fork's prompt rides its start frame, and the runner's answer
      // delivers it.
      const [prompt] = await listInputs(arranged, child.id);
      expect(prompt).toMatchObject({ text: "carry on" });
      expect(starts[1]!.requestId).toBe(prompt!.id);
      expect(starts[1]!.input.text).toBe("carry on");
      await waitUntil("delivered the fork's prompt", async () => {
        const [row] = await listInputs(arranged, child.id);
        return row?.status === "delivered" ? row : undefined;
      });
      expect(listInputFrames(arranged.wire)).toEqual([]);

      const entries = await arranged.harness.audit("session.continued");
      expect(entries).toHaveLength(1);
      expect(entries[0]?.actor).toBe("user");
      expect(entries[0]?.payload).toMatchObject({
        sessionId: child.id,
        parentSessionId: parent.id,
        mode: "fork",
      });
    });
  });

  it("copies the parent's spec, including an agent's prompt, tools and schema, onto the fork", async () => {
    await withFleet(async (arranged) => {
      const listing = await get(arranged.harness.base, "/api/v1/profiles", arranged.token);
      const profiles = ((await listing.json()) as { items: ReadonlyArray<Profile> }).items;
      const worker = profiles.find((one) => one.name === "worker");
      expect(worker).toBeDefined();
      const created = await post(
        arranged.harness.base,
        "/api/v1/agents",
        {
          name: "assessor",
          systemPrompt: "You assess tasks.",
          providerAccountId: findProviderAccountId(arranged, "harnesses/full"),
          permissionProfileId: worker!.id,
          disallowedTools: ["edit", "shell"],
        },
        arranged.token,
      );
      expect(created.status, await created.clone().text()).toBe(200);
      const agent = (await created.json()) as { readonly id: string };
      const schema = {
        type: "object",
        additionalProperties: false,
        required: ["verdict"],
        properties: { verdict: { type: "string", enum: ["accept", "dismiss"] } },
      };

      const spawnedFromAgent = await spawnSessionOrFail(arranged, {
        agentId: agent.id,
        prompt: "assess this",
        outputSchema: schema,
      });
      await waitForFrames<SessionStart>(arranged.wire, "sessionStart", 1);
      reportEvent(arranged.wire, 1, {
        eventId: crypto.randomUUID(),
        sessionId: spawnedFromAgent.id,
        at,
        _tag: "session.started",
      });
      await waitForSession(arranged, spawnedFromAgent.id, (one) => one.status === "busy");
      const parent = await endSession(arranged, spawnedFromAgent, 2);
      expect(parent.resumable).toBe(true);

      const response = await continueSession(arranged, parent.id, {
        mode: "fork",
        prompt: "carry on",
      });
      expect(response.status, await response.clone().text()).toBe(200);

      const starts = await waitForFrames<SessionStart>(arranged.wire, "sessionStart", 2);
      expect(starts[1]!.spec.systemPrompt).toBe("You assess tasks.");
      expect(starts[1]!.spec.disallowedTools).toEqual(["edit", "shell"]);
      expect(starts[1]!.spec.outputSchema).toEqual(schema);
    });
  });

  it("rejects a parent that is live, one with no native session, an id that matches no session, and a mode other than fork", async () => {
    await withFleet(async (arranged) => {
      const running = await startSession(arranged, "hello");
      const stillLive = await continueSession(arranged, running.id, { mode: "fork", prompt: "no" });
      expect(stillLive.status, await stillLive.clone().text()).toBe(409);

      // Exited without ever reporting a binding, so there is no native session
      // to continue from.
      const unbound = await spawnSessionOrFail(arranged, { prompt: "hello" });
      reportExited(arranged.wire, unbound.id, 1);
      await waitForSession(arranged, unbound.id, (one) => one.status === "exited");
      const noNative = await continueSession(arranged, unbound.id, { mode: "fork", prompt: "no" });
      expect(noNative.status, await noNative.clone().text()).toBe(409);

      const missing = await continueSession(arranged, "0199e0e7-9999-7000-8000-000000000000", {
        mode: "fork",
        prompt: "no",
      });
      expect(missing.status).toBe(404);

      // An exited session is resumed in place by its next input, so there is
      // no second way to ask for it here. The payload fails validation before
      // the session is looked up.
      const resumed = await continueSession(arranged, unbound.id, {
        mode: "resume",
        prompt: "no",
      });
      expect(resumed.status, await resumed.clone().text()).toBe(400);
      expect((await parseRefusal(resumed)).code).toBe("validation");

      // One start frame for each of the two sessions above, and none for a continue.
      expect(listFrames<SessionStart>(arranged.wire, "sessionStart")).toHaveLength(2);
    });
  });

  it("rejects a parent whose runner can no longer resume it", async () => {
    await withFleet(async (arranged) => {
      const retired = await startAndEndSession(arranged, "hello");
      await Effect.runPromise(
        Effect.orDie(
          withTransaction(
            arranged.harness.sql,
            arranged.harness.sql`
            UPDATE runners SET lifecycle = 'retired'
            WHERE id = unhex(replace(${arranged.runnerId}, '-', ''))`,
          ),
        ),
      );

      const response = await continueSession(arranged, retired.id, { mode: "fork", prompt: "no" });

      expect(response.status, await response.clone().text()).toBe(409);
      expect((await readSession(arranged, retired.id)).resumable).toBe(false);
    });
  });

  it("rejects a parent whose runner is draining, and says why", async () => {
    await withFleet(async (arranged) => {
      const parent = await startAndEndSession(arranged, "hello");
      // The transcript is still there, so the session reads resumable. The
      // error message explains that the runner is draining, so the rejection
      // does not look like a contradiction.
      await Effect.runPromise(
        Effect.orDie(
          withTransaction(
            arranged.harness.sql,
            arranged.harness.sql`
            UPDATE runners SET lifecycle = 'draining'
            WHERE id = unhex(replace(${arranged.runnerId}, '-', ''))`,
          ),
        ),
      );
      expect((await readSession(arranged, parent.id)).resumable).toBe(true);

      const response = await continueSession(arranged, parent.id, { mode: "fork", prompt: "no" });

      expect(response.status, await response.clone().text()).toBe(409);
      expect(await response.text()).toContain("draining");
      expect(listFrames<SessionStart>(arranged.wire, "sessionStart")).toHaveLength(1);
    });
  });

  it("rejects a parent whose runner is not signed in to its provider account", async () => {
    await withFleet(async (arranged) => {
      const parent = await startAndEndSession(arranged, "hello");
      await Effect.runPromise(
        Effect.orDie(
          withTransaction(
            arranged.harness.sql,
            arranged.harness.sql`
            UPDATE capability_snapshots SET auth_status = 'unauthenticated'
            WHERE runner_id = unhex(replace(${arranged.runnerId}, '-', ''))`,
          ),
        ),
      );

      const response = await continueSession(arranged, parent.id, { mode: "fork", prompt: "no" });

      expect(response.status, await response.clone().text()).toBe(409);
      expect(await response.text()).toContain("signed in");
      expect(listFrames<SessionStart>(arranged.wire, "sessionStart")).toHaveLength(1);
    });
  });
});

/** `session.update`: the model is plain session state, changed by `PATCH /api/v1/sessions/:id { model }`. */
describe("session.update", () => {
  const patchSession = (arranged: Arranged, id: string, body: unknown): Promise<Response> =>
    send("PATCH", arranged.harness.base, `/api/v1/sessions/${id}`, {
      body,
      token: arranged.token,
    });

  /** Patches the session, checks that a later read returns the same model selection, and returns it. */
  const patchSessionOrFail = async (
    arranged: Arranged,
    id: string,
    body: unknown,
  ): Promise<unknown> => {
    const response = await patchSession(arranged, id, body);
    expect(response.status, await response.clone().text()).toBe(200);
    const answered = ((await response.json()) as Session).modelSelection;
    expect((await readSession(arranged, id)).modelSelection).toEqual(answered);
    return answered;
  };

  it("changes only modelSelection.options, and GET returns the same", async () => {
    await withFleet(async (arranged) => {
      const session = await startSession(arranged, "hello");
      expect(session.modelSelection).toEqual({ model: "clever", options: {} });

      expect(
        await patchSessionOrFail(arranged, session.id, { options: { effort: "high" } }),
      ).toEqual({
        model: "clever",
        options: { effort: "high" },
      });

      // A payload with neither field changes nothing.
      expect(await patchSessionOrFail(arranged, session.id, {})).toEqual({
        model: "clever",
        options: { effort: "high" },
      });
    });
  });

  it("changes the model and the options at once, validating the options against the new model", async () => {
    await withFleet(async (arranged) => {
      const session = await startSession(arranged, "hello");
      await patchSessionOrFail(arranged, session.id, {
        options: { effort: "high", fastMode: true },
      });

      const response = await patchSession(arranged, session.id, {
        model: "fast",
        options: { effort: "low" },
      });

      expect(response.status, await response.clone().text()).toBe(200);
      expect((await readSession(arranged, session.id)).modelSelection).toEqual({
        model: "fast",
        options: { effort: "low" },
      });
    });
  });

  it("refuses an effort the new model does not offer even when the old model offers it, and leaves the row unchanged", async () => {
    await withFleet(async (arranged) => {
      const session = await startSession(arranged, "hello");
      await patchSessionOrFail(arranged, session.id, {
        options: { effort: "high", fastMode: true },
      });

      // `clever` offers "medium" and `fast` does not, so only validating
      // against the model named in the same call refuses it.
      const response = await patchSession(arranged, session.id, {
        model: "fast",
        options: { effort: "medium" },
      });

      expect(response.status, await response.clone().text()).toBe(400);
      const refused = await parseRefusal(response);
      expect(refused.code).toBe("validation");
      expect(refused.paths).toContainEqual(["options", "effort"]);
      expect((await readSession(arranged, session.id)).modelSelection).toEqual({
        model: "clever",
        options: { effort: "high", fastMode: true },
      });
    });
  });

  it("rejects a value the model does not offer, and leaves the row unchanged", async () => {
    await withFleet(async (arranged) => {
      const session = await startSession(arranged, "hello");
      await patchSessionOrFail(arranged, session.id, { options: { effort: "high" } });

      const response = await patchSession(arranged, session.id, {
        options: { effort: "extreme" },
      });

      expect(response.status, await response.clone().text()).toBe(400);
      const refused = await parseRefusal(response);
      expect(refused.code).toBe("validation");
      expect(refused.paths).toContainEqual(["options", "effort"]);
      expect((await readSession(arranged, session.id)).modelSelection).toEqual({
        model: "clever",
        options: { effort: "high" },
      });
    });
  });

  it("leaves the stored spec byte for byte as the runner was started with", async () => {
    await withFleet(async (arranged) => {
      const session = await startSession(arranged, "hello");
      const start = (await waitForFrames<SessionStart>(arranged.wire, "sessionStart", 1))[0]!;

      const patched = await patchSession(arranged, session.id, { model: "fast" });
      expect(patched.status, await patched.clone().text()).toBe(200);

      const [row] = await Effect.runPromise(
        Effect.orDie(
          arranged.harness.sql<{ readonly spec: string }>`
            SELECT spec FROM sessions WHERE id = unhex(replace(${session.id}, '-', ''))`,
        ),
      );
      // The change is stored on the session row, never in the spec the runner
      // was started with. The coordination text is built at every start and
      // never stored.
      const { coordination, ...started } = start.spec;
      expect(coordination).toContain("This thread leads the Task");
      expect(row?.spec).toBe(JSON.stringify(started));
    });
  });

  it("announces the session record topic on the live socket", async () => {
    await withFleet(async (arranged) => {
      const session = await startSession(arranged, "hello");
      const ticket = await fetchTicket(arranged.harness.base, arranged.token);

      await onSocket(arranged.harness.base, (client) =>
        Effect.gen(function* () {
          yield* client.hello({ v: 1, ticket });
          const announced = yield* collectPushes(client, "session");
          yield* Effect.promise(() => waitForLiveToSettle());

          const patched = yield* Effect.promise(() =>
            patchSession(arranged, session.id, { model: "fast" }),
          );
          expect(patched.status, yield* Effect.promise(() => patched.clone().text())).toBe(200);

          const heard = yield* Effect.promise(() =>
            waitWithin(2000, () =>
              announced.received.some((message) =>
                (message as { ids?: ReadonlyArray<string> }).ids?.includes(session.id),
              ),
            ),
          );
          expect(heard).toBe(true);
          yield* Fiber.interrupt(announced.fiber);
        }),
      );
    });
  });

  it("sends the new model on the next input, when the model changed while an earlier input was unanswered", async () => {
    await withFleet(async (arranged) => {
      arranged.wire.answering(() => undefined);
      const session = await spawnSessionOrFail(arranged, { prompt: "one" });
      await waitForFrames<SessionStart>(arranged.wire, "sessionStart", 1);
      const queued = await sendInput(arranged, session.id, { text: "two" });
      expect(await queued.json()).toMatchObject({ result: "queued" });

      reportEvent(arranged.wire, ...buildTranscript(session.id)[0]!);
      await waitForSession(arranged, session.id, (one) => one.status === "idle");

      // The model changes while the prompt, which the start carried, is still
      // unanswered. The next input has not been claimed yet, so it must carry
      // the new model when it is sent once the session is idle again.
      const patched = await patchSession(arranged, session.id, { model: "fast" });
      expect(patched.status, await patched.clone().text()).toBe(200);

      arranged.wire.release("opened");
      await waitForSession(arranged, session.id, (one) => one.status === "busy");
      arranged.wire.answering(() => "opened");
      reportEvent(arranged.wire, ...buildTranscript(session.id)[6]!);

      const sent = await waitForFrames<SessionInput>(arranged.wire, "sessionInput", 1);
      expect(sent[0]!.input).toEqual({
        text: "two",
        modelSelection: { model: "fast", options: {} },
      });
    });
  });

  it("is used in a continue's spec after the session exits", async () => {
    await withFleet(async (arranged) => {
      const session = await startSession(arranged, "hello");

      const patched = await patchSession(arranged, session.id, { model: "fast" });
      expect(patched.status, await patched.clone().text()).toBe(200);

      const parent = await endSession(arranged, session, 2);
      const carried = await continueSession(arranged, parent.id, {
        mode: "fork",
        prompt: "and again",
      });
      expect(carried.status, await carried.clone().text()).toBe(200);
      const child = (await carried.json()) as Session;
      expect(child.modelSelection).toEqual({ model: "fast", options: {} });

      const starts = await waitForFrames<SessionStart>(arranged.wire, "sessionStart", 2);
      expect(starts[1]!.spec.modelSelection).toEqual({ model: "fast", options: {} });
    });
  });

  it("rejects a session that has exited", async () => {
    await withFleet(async (arranged) => {
      const session = await spawnSessionOrFail(arranged, { prompt: "hello" });
      reportExited(arranged.wire, session.id, 1);
      await waitForSession(arranged, session.id, (one) => one.status === "exited");

      const response = await patchSession(arranged, session.id, { model: "fast" });

      expect(response.status, await response.clone().text()).toBe(409);
      expect(await response.text()).toContain("has exited");
    });
  });

  it("fails validation on an empty model", async () => {
    await withFleet(async (arranged) => {
      const session = await startSession(arranged, "hello");

      const blank = await patchSession(arranged, session.id, { model: "" });
      expect(blank.status, await blank.clone().text()).toBe(400);
    });
  });
});

/**
 * "Sent and unanswered" as stored state (`sent_at`, `reason`), and a flush that
 * sends one waiting input each time the session becomes idle, rather than the
 * whole queue at once.
 */
describe("the queue when the session becomes idle, one input at a time", () => {
  it("sends only the oldest input each time, and marks it as sent until it is answered", async () => {
    await withFleet(async (arranged) => {
      arranged.wire.answering(() => undefined);
      const session = await spawnSessionOrFail(arranged, { prompt: "one" });
      await waitForFrames<SessionStart>(arranged.wire, "sessionStart", 1);
      for (const text of ["two", "three"]) {
        const queued = await sendInput(arranged, session.id, { text });
        expect(await queued.json()).toMatchObject({ result: "queued" });
      }

      // The start carried the prompt, claimed in the same transaction that
      // moved the session to `starting`, so it reads as sent already.
      reportEvent(arranged.wire, ...buildTranscript(session.id)[0]!);
      await waitForSession(arranged, session.id, (one) => one.status === "idle");
      const onWire = await listInputs(arranged, session.id);
      expect(listInputFrames(arranged.wire)).toEqual([]);
      expect(onWire.map((row) => [row.text, row.status, typeof row.sentAt === "string"])).toEqual([
        ["one", "queued", true],
        ["two", "queued", false],
        ["three", "queued", false],
      ]);

      // It was sent, so it can no longer be edited or cancelled.
      const patched = await patchInput(arranged, session.id, onWire[0]!.id, { text: "no" });
      expect(patched.status, await patched.clone().text()).toBe(409);
      const cancelled = await cancelInput(arranged, session.id, onWire[0]!.id);
      expect(cancelled.status, await cancelled.clone().text()).toBe(409);
      expect(await cancelled.text()).toContain("already been sent");

      arranged.wire.release("opened");
      const delivered = await waitUntil("delivered the first row", async () => {
        const found = await listInputs(arranged, session.id);
        return found[0]!.status === "delivered" ? found : undefined;
      });
      expect(delivered[0]).toMatchObject({ status: "delivered", delivery: "opened", sentAt: null });
      expect(typeof delivered[0]!.deliveredAt).toBe("string");
      expect(delivered[1]).toMatchObject({ status: "queued", sentAt: null });
      expect(delivered[2]).toMatchObject({ status: "queued", sentAt: null });

      // When the turn the prompt opened ends, only the next input is sent.
      arranged.wire.answering(() => "opened");
      await waitForSession(arranged, session.id, (one) => one.status === "busy");
      reportEvent(arranged.wire, ...buildTranscript(session.id)[1]!);
      reportEvent(arranged.wire, ...buildTranscript(session.id)[6]!);

      const secondSent = await waitForFrames<SessionInput>(arranged.wire, "sessionInput", 1);
      expect(secondSent.map((frame) => frame.input.text)).toEqual(["two"]);
      const afterSecond = await waitUntil("delivered the second row", async () => {
        const found = await listInputs(arranged, session.id);
        return found[1]!.status === "delivered" ? found : undefined;
      });
      expect(afterSecond[1]).toMatchObject({ status: "delivered", delivery: "opened" });
      expect(afterSecond[2]).toMatchObject({ status: "queued", sentAt: null });
    });
  });

  it("keeps an unanswered input on the wire past the deadline, and puts it back to waiting when the connection ends", async () => {
    await withFleet(
      async (arranged) => {
        const session = await startIdleSession(arranged, "zero");
        arranged.wire.answering(() => undefined);

        // The send returns once the caller's wait passes, but the input stays
        // on the wire for the runner's answer.
        const response = await sendInput(arranged, session.id, { text: "one" });
        expect(await response.json()).toMatchObject({ result: "queued" });
        const onTheWire = (await listInputs(arranged, session.id))[1];
        expect(onTheWire).toMatchObject({ text: "one", status: "queued", reason: null });
        expect(onTheWire?.sentAt).not.toBeNull();

        // The answer is lost with the connection, and the input waits to be
        // sent again.
        arranged.wire.close();
        await waitForRunnerGone(arranged);
        const row = await waitUntil("put the input back to waiting", async () => {
          const found = (await listInputs(arranged, session.id))[1];
          return found?.sentAt === null ? found : undefined;
        });
        expect(row).toMatchObject({ status: "queued", delivery: null });
        expect(row.reason).toContain("did not take the input");
        expect(listInputFrames(arranged.wire)).toHaveLength(1);
      },
      // A tick would send the waiting input again; it is stopped so the test
      // reads the input as the connection's end left it.
      { eventRoutingInterval: NO_TICK, inputDeadline: EXPIRING_INPUT_DEADLINE },
    );
  });

  it("cancels waiting inputs when the session exits, but leaves the sent one until it is answered", async () => {
    await withFleet(async (arranged) => {
      arranged.wire.answering((frame) => (frame.input.text === "one" ? undefined : "opened"));
      const session = await spawnSessionOrFail(arranged, { prompt: "one" });
      await waitForFrames<SessionStart>(arranged.wire, "sessionStart", 1);
      const queued = await sendInput(arranged, session.id, { text: "two" });
      expect(await queued.json()).toMatchObject({ result: "queued" });

      // The start carried "one", and the runner has not answered it.
      reportEvent(arranged.wire, ...buildTranscript(session.id)[0]!);
      await waitForSession(arranged, session.id, (one) => one.status === "idle");

      reportExited(arranged.wire, session.id, 2);
      await waitForSession(arranged, session.id, (one) => one.status === "exited");

      const rows = await listInputs(arranged, session.id);
      expect(rows.map((row) => [row.text, row.status])).toEqual([
        ["one", "queued"],
        ["two", "cancelled"],
      ]);
      expect(typeof rows[0]!.sentAt).toBe("string");

      // Answer the held frame, so nothing is outstanding when the test harness
      // closes the socket.
      arranged.wire.release("opened");
    });
  });
});

describe("a start that carries the session's first input", () => {
  it("sends a queued second input when the first input's turn completes, not when the session starts", async () => {
    await withFleet(async (arranged) => {
      const session = await spawnSessionOrFail(arranged, { prompt: "one" });
      await waitForStartFrames(arranged, session.id, 1);
      await waitForSession(arranged, session.id, (one) => one.status === "busy");
      const queued = await sendInput(arranged, session.id, { text: "two" });
      expect(await queued.json()).toMatchObject({ result: "queued" });

      const [started, turnStarted, ...rest] = buildTranscript(session.id);
      reportEvent(arranged.wire, ...started!);
      reportEvent(arranged.wire, ...turnStarted!);
      await waitUntil("stored the turn.started", async () => {
        const rows = await readStreamRows(arranged.harness, session.id);
        return rows.some((row) => row.tag === "turn.started") ? true : undefined;
      });
      expect(listInputFrames(arranged.wire)).toEqual([]);

      for (const [seq, event] of rest) reportEvent(arranged.wire, seq, event);
      const sent = await waitForFrames<SessionInput>(arranged.wire, "sessionInput", 1);
      expect(sent.map((frame) => frame.input.text)).toEqual(["two"]);
    });
  });

  it("puts a refused start input back to waiting with the runner's reason, and sends it once the session is idle", async () => {
    await withFleet(
      async (arranged) => {
        arranged.wire.answering(() => ({
          error: new AdapterFailed({ message: "the harness is not ready" }),
        }));
        const session = await spawnSessionOrFail(arranged, { prompt: "one" });
        const start = (await waitForStartFrames(arranged, session.id, 1))[0]!;
        const refused = await waitUntil("recorded the refusal", async () => {
          const [row] = await listInputs(arranged, session.id);
          return row?.reason === "the harness is not ready" ? row : undefined;
        });
        expect(refused).toMatchObject({ id: start.requestId, status: "queued", sentAt: null });

        arranged.wire.answering(() => "opened");
        reportEvent(arranged.wire, ...buildTranscript(session.id)[0]!);

        // The session is idle with a waiting input, so the next delivery tick
        // sends the input on its own.
        const sent = await waitForFrames<SessionInput>(arranged.wire, "sessionInput", 1);
        expect(sent.map((frame) => [frame.requestId, frame.input.text])).toEqual([
          [start.requestId, "one"],
        ]);
        await waitForSession(arranged, session.id, (one) => one.status === "busy");
        // Sending the input again clears the old reason, so the user does not
        // see a refusal on an input the runner has since taken.
        expect((await listInputs(arranged, session.id))[0]).toMatchObject({
          status: "delivered",
          delivery: "opened",
          sentAt: null,
          reason: null,
        });
      },
      { eventRoutingInterval: Duration.millis(10) },
    );
  });

  it("puts the start input back to waiting when the connection drops before the runner answers", async () => {
    await withFleet(async (arranged) => {
      arranged.wire.answering(() => undefined);
      const session = await spawnSessionOrFail(arranged, { prompt: "one" });
      const start = (await waitForStartFrames(arranged, session.id, 1))[0]!;

      arranged.wire.close();
      await waitForRunnerGone(arranged);

      const row = await waitUntil("put the input back to waiting", async () => {
        const [found] = await listInputs(arranged, session.id);
        return found?.sentAt === null ? found : undefined;
      });
      expect(row).toMatchObject({ id: start.requestId, status: "queued", delivery: null });
      expect(row.reason).toContain("did not take the input");
    });
  });

  it("refuses to cancel a queued session's start input, but edits it, and cancels a later input", async () => {
    await withFleet(async (arranged) => {
      // Dispatch picks the session up, finds no connection to send its start
      // on, and puts it back in the queue, so it stays `queued`.
      arranged.wire.close();
      await waitForRunnerGone(arranged);
      await markDisconnectedRunnerOnline(arranged);
      const spawned = await spawnSessionOrFail(arranged, { prompt: "one" });
      const session = await waitForSession(arranged, spawned.id, (one) => one.status === "queued");
      const later = await sendInput(arranged, session.id, { text: "two" });
      expect(await later.json()).toMatchObject({ result: "queued" });
      const [first, second] = await listInputs(arranged, session.id);

      const refused = await cancelInput(arranged, session.id, first!.id);
      expect(refused.status).toBe(409);
      expect(await refused.text()).toContain("what the session starts with");

      const edited = await patchInput(arranged, session.id, first!.id, { text: "one, rewritten" });
      expect(edited.status, await edited.clone().text()).toBe(200);

      const gone = await cancelInput(arranged, session.id, second!.id);
      expect(gone.status, await gone.clone().text()).toBe(200);
      expect((await listInputs(arranged, session.id)).map((row) => [row.text, row.status])).toEqual(
        [
          ["one, rewritten", "queued"],
          ["two", "cancelled"],
        ],
      );
    });
  });

  it("refuses to cancel or edit a starting session's start input while the runner has not answered", async () => {
    await withFleet(async (arranged) => {
      arranged.wire.answering(() => undefined);
      const session = await spawnSessionOrFail(arranged, { prompt: "one" });
      const start = (await waitForStartFrames(arranged, session.id, 1))[0]!;

      const refused = await cancelInput(arranged, session.id, start.requestId);
      expect(refused.status).toBe(409);
      expect(await refused.text()).toContain("what the session starts with");

      // The runner already has the text, so a new text could never reach it.
      const unedited = await patchInput(arranged, session.id, start.requestId, { text: "two" });
      expect(unedited.status).toBe(409);
      expect(await unedited.text()).toContain("already been sent");
      arranged.wire.release("opened");
    });
  });

  it("cancels a starting session's start input once the runner refused it", async () => {
    await withFleet(async (arranged) => {
      arranged.wire.answering(() => ({
        error: new AdapterFailed({ message: "the harness is not ready" }),
      }));
      const session = await spawnSessionOrFail(arranged, { prompt: "one" });
      const start = (await waitForStartFrames(arranged, session.id, 1))[0]!;
      await waitUntil("recorded the refusal", async () => {
        const [row] = await listInputs(arranged, session.id);
        return row?.sentAt === null && row.reason !== null ? row : undefined;
      });
      expect((await readSession(arranged, session.id)).status).toBe("starting");

      // The start already went out, so the input is an ordinary waiting one
      // now: the session does not need it to start.
      const cancelled = await cancelInput(arranged, session.id, start.requestId);

      expect(cancelled.status, await cancelled.clone().text()).toBe(200);
      expect((await listInputs(arranged, session.id))[0]).toMatchObject({ status: "cancelled" });
    });
  });

  for (const order of ["refusal first", "exit first"] as const) {
    it(`cancels a Thread's refused start input, with a reason, when it exits before starting (${order})`, async () => {
      await withFleet(async (arranged) => {
        arranged.wire.answering(() => undefined);
        const session = await spawnSessionOrFail(arranged, { prompt: "one" });
        await waitForStartFrames(arranged, session.id, 1);
        await reportFailedStart(arranged, session.id, order);

        const row = await waitUntil("cancelled the start input", async () => {
          const [found] = await listInputs(arranged, session.id);
          return found?.status === "cancelled" ? found : undefined;
        });
        expect(row.sentAt).toBeNull();
        // Either way the input keeps the runner's message, which says why the
        // session did not start. An exit after the refusal does not replace
        // it with the exit's more general reason.
        expect(row.reason).toBe("the harness crashed");
      });
    });

    it(`keeps a conversation's refused start input and resumes the session with it, when the session exits before starting (${order})`, async () => {
      await withAgentFleet(async (arranged) => {
        arranged.wire.answering(() => undefined);
        const { conversation } = await readDefaultConversation(arranged);
        await sendMessage(arranged, conversation.id, "hi");
        const [session] = await waitForConversationSessions(arranged, conversation.id, 1);
        const start = (await waitForStartFrames(arranged, session!.id, 1))[0]!;
        // The harness made a native session before it failed, so the session
        // can be resumed.
        arranged.wire.send({
          _tag: "sessionsReport",
          sessions: [
            {
              sessionId: session!.id,
              nativeSessionId: "native-1",
              providerAccountId: session!.providerAccountId,
            },
          ],
        });
        await waitForSession(arranged, session!.id, (one) => one.nativeSessionId !== null);
        await reportFailedStart(arranged, session!.id, order);

        // The owner's message is kept, and the resume carries it again.
        const resumed = (await waitForStartFrames(arranged, session!.id, 2))[1]!;
        expect(resumed.spec.continue).toEqual({ nativeSessionId: "native-1", mode: "resume" });
        expect([resumed.requestId, resumed.input.text]).toEqual([start.requestId, "hi"]);
      });
    });
  }
});

/**
 * Reports a failed start of a session whose start frame the runner has not
 * answered yet. The runner reports the two parts of a failed start in one of
 * two orders: the refusal of the input the start carried, then the exit, or
 * the other way round. The refusal's message is "the harness crashed". Waits
 * until the session has exited, and leaves the runner withholding its
 * answers, so a later start stays unanswered.
 */
const reportFailedStart = async (
  arranged: Arranged,
  sessionId: string,
  order: "refusal first" | "exit first",
): Promise<void> => {
  if (order === "refusal first") {
    arranged.wire.release({ error: new AdapterFailed({ message: "the harness crashed" }) });
    await waitUntil("recorded the refusal", async () => {
      const [row] = await listInputs(arranged, sessionId);
      return row?.reason === "the harness crashed" ? true : undefined;
    });
  }
  reportEvent(arranged.wire, 1, {
    eventId: crypto.randomUUID(),
    sessionId,
    at,
    _tag: "session.exited",
    reason: "crash",
  });
  // Waits for the exit time rather than the status: a session that keeps its
  // input can be resumed at once, and leave `exited` before this reads it.
  await waitForSession(arranged, sessionId, (one) => one.exitedAt !== null);
  if (order === "exit first") {
    // The withheld start is answered now, after the exit was applied.
    arranged.wire.release({ error: new AdapterFailed({ message: "the harness crashed" }) });
  }
};

/**
 * What happens to an input by the kind of failure the runner refused it with.
 * Most failures put the input back to waiting. A refused steer does that too,
 * but is no failure. A failure that sending the input again would not mend
 * cancels the input.
 */
describe("an input the runner refused with a typed failure", () => {
  const INSTALL_MESSAGE =
    "Claude Code is not installed on this runner. Install it with: `hercule runner install-harness r1 --harness claude-code/claude-code`";

  it("fails a Thread's start input with the install command when the harness is not installed, and the crash exit follows", async () => {
    await withFleet(async (arranged) => {
      arranged.wire.answering(() => ({
        error: new HarnessNotInstalled({ message: INSTALL_MESSAGE }),
      }));
      const session = await spawnSessionOrFail(arranged, { prompt: "one" });
      await waitForStartFrames(arranged, session.id, 1);

      // The refusal cancels the input at once, without waiting for the exit.
      const cancelled = await waitUntil("cancelled the start input", async () => {
        const [row] = await listInputs(arranged, session.id);
        return row?.status === "cancelled" ? row : undefined;
      });
      expect(cancelled).toMatchObject({ sentAt: null, reason: INSTALL_MESSAGE });

      reportEvent(arranged.wire, 1, {
        eventId: crypto.randomUUID(),
        sessionId: session.id,
        at,
        _tag: "session.exited",
        reason: "crash",
      });
      await waitForSession(arranged, session.id, (one) => one.status === "exited");
      expect((await listInputs(arranged, session.id))[0]).toMatchObject({
        status: "cancelled",
        reason: INSTALL_MESSAGE,
      });
    });
  });

  it("leaves a steered input waiting, with no failure, when the runner refuses the steer with SteerRefused", async () => {
    await withFleet(async (arranged) => {
      const session = await startSession(arranged, "hello");
      const queued = await sendInput(arranged, session.id, { text: "steer me" });
      const { inputId } = (await queued.json()) as { inputId: string };
      arranged.wire.answering(() => ({
        error: new SteerRefused({
          message: "The harness cannot take this mid-turn; it runs next.",
        }),
      }));

      const response = await steerInput(arranged, session.id, inputId);

      expect(response.status, await response.clone().text()).toBe(200);
      expect(await response.json()).toEqual({ inputId, result: "queued" });
      expect(
        (await listInputs(arranged, session.id)).find((one) => one.id === inputId),
      ).toMatchObject({
        status: "queued",
        sentAt: null,
        reason: "The harness cannot take this mid-turn; it runs next.",
      });

      // The turn ends, and the flush sends the waiting input as the next turn.
      arranged.wire.answering(() => "opened");
      reportTurnStarted(arranged, session.id, 2);
      reportTurnCompleted(arranged, session.id, 3);
      await waitUntil("delivered the waiting input", async () => {
        const row = (await listInputs(arranged, session.id)).find((one) => one.id === inputId);
        return row?.status === "delivered" ? row : undefined;
      });
    });
  });

  it("cancels an input with the runner's message when the harness refused its model change, and leaves the session idle", async () => {
    await withFleet(async (arranged) => {
      const session = await startIdleSession(arranged, "hello");
      arranged.wire.answering(() => ({
        error: new ModelChangeRefused({ message: "The harness refused to switch to model slow." }),
      }));

      const response = await sendInput(arranged, session.id, { text: "again" });

      expect(response.status, await response.clone().text()).toBe(409);
      expect(await response.text()).toContain("refused to switch to model slow");
      expect((await listInputs(arranged, session.id)).at(-1)).toMatchObject({
        text: "again",
        status: "cancelled",
        sentAt: null,
        reason: "The harness refused to switch to model slow.",
      });
      expect((await readSession(arranged, session.id)).status).toBe("idle");
    });
  });

  it("cancels an input whose delivery is unknown after a protocol error, so it is never sent twice", async () => {
    await withFleet(async (arranged) => {
      const session = await startIdleSession(arranged, "hello");
      arranged.wire.answering(() => ({
        error: new HarnessProtocolError({ message: "The harness did not answer in time." }),
      }));

      const response = await sendInput(arranged, session.id, { text: "again" });

      expect(response.status, await response.clone().text()).toBe(409);
      expect((await listInputs(arranged, session.id)).at(-1)).toMatchObject({
        status: "cancelled",
        reason: "The harness did not answer in time.",
      });
    });
  });

  it("puts an input the harness certainly did not take back to waiting, and fails the call with the message", async () => {
    await withFleet(async (arranged) => {
      const session = await startIdleSession(arranged, "hello");
      arranged.wire.answering(() => ({
        error: new InputNotDelivered({ message: "The session stopped before it took the input." }),
      }));

      const response = await sendInput(arranged, session.id, { text: "again" });

      expect(response.status, await response.clone().text()).toBe(409);
      expect(await response.text()).toContain("stopped before it took the input");
      expect((await listInputs(arranged, session.id)).at(-1)).toMatchObject({
        text: "again",
        status: "queued",
        sentAt: null,
        reason: "The session stopped before it took the input.",
      });
    });
  });
});

/**
 * A controller restart over a database that already has session inputs.
 * `reboot` runs the boot's idempotent steps again on the same database, as a
 * real restart would. That is how the test gets an input that was sent but
 * unanswered when the previous process stopped.
 */
describe("a restart", () => {
  it("cancels the input a start carried when the restart comes before the runner's answer", async () => {
    await withFleet(async (arranged) => {
      arranged.wire.answering(() => undefined);
      const session = await spawnSessionOrFail(arranged, { prompt: "one" });
      const start = (await waitForStartFrames(arranged, session.id, 1))[0]!;

      await arranged.harness.reboot();

      const [row] = await listInputs(arranged, session.id);
      expect(row).toMatchObject({ id: start.requestId, status: "cancelled", sentAt: null });
      expect(row!.reason).toContain("restarted");
    });
  });

  it("cancels an input that was sent and unanswered, with a reason, and leaves a waiting input untouched", async () => {
    await withFleet(async (arranged) => {
      const session = await startSession(arranged, "hello");
      // The `Id` schema requires a UUIDv7, like every id the controller
      // creates, so a plain `crypto.randomUUID()` (v4) would fail to decode
      // when read back over `GET /inputs`.
      const onWire = Bun.randomUUIDv7();
      const waiting = Bun.randomUUIDv7();
      await Effect.runPromise(
        Effect.orDie(
          withTransaction(
            arranged.harness.sql,
            arranged.harness.sql`
            INSERT INTO session_inputs (id, session_id, source, actor, text, status,
                                         sent_at, created_at)
            VALUES (unhex(replace(${onWire}, '-', '')), unhex(replace(${session.id}, '-', '')),
                    'user', 'user', 'on the wire', 'queued', ${at}, ${at})
          `,
          ),
        ),
      );
      await Effect.runPromise(
        Effect.orDie(
          withTransaction(
            arranged.harness.sql,
            arranged.harness.sql`
            INSERT INTO session_inputs (id, session_id, source, actor, text, status, created_at)
            VALUES (unhex(replace(${waiting}, '-', '')), unhex(replace(${session.id}, '-', '')),
                    'user', 'user', 'still waiting', 'queued', ${at})
          `,
          ),
        ),
      );

      await arranged.harness.reboot();

      const rows = await listInputs(arranged, session.id);
      const byId = new Map(rows.map((row) => [row.id, row]));
      const onWireRow = byId.get(onWire);
      const waitingRow = byId.get(waiting);
      expect(onWireRow).toMatchObject({ status: "cancelled" });
      expect(typeof onWireRow?.reason).toBe("string");
      expect(waitingRow).toMatchObject({ status: "queued", sentAt: null });
    });
  });
});

/** Writes controller settings through the settings API. */
const setControllerSettings = async (
  arranged: Arranged,
  controller: Record<string, unknown>,
): Promise<void> => {
  const response = await send("PATCH", arranged.harness.base, "/api/v1/settings", {
    body: { controller },
    token: arranged.token,
  });
  expect(response.status, await response.clone().text()).toBe(200);
};

describe("the timeouts a session starts with", () => {
  it("uses the values from the settings, converted from minutes to milliseconds", async () => {
    await withFleet(async (arranged) => {
      await setControllerSettings(arranged, {
        "session.inactivityTimeoutMinutes": 5,
        "session.absoluteTimeoutMinutes": 60,
      });

      await spawnSessionOrFail(arranged, { prompt: "hello" });

      const start = (await waitForFrames<SessionStart>(arranged.wire, "sessionStart", 1))[0]!;
      expect(start.spec.timeouts).toEqual({ inactivityMs: 300_000, absoluteMs: 3_600_000 });
    });
  });

  it("reads the settings again for a session continued from another", async () => {
    await withFleet(async (arranged) => {
      await setControllerSettings(arranged, {
        "session.inactivityTimeoutMinutes": 5,
        "session.absoluteTimeoutMinutes": 60,
      });
      const parent = await startAndEndSession(arranged, "hello");
      // Changed after the parent started, so a continue that copied the
      // parent's timeouts would start with the old values.
      await setControllerSettings(arranged, {
        "session.inactivityTimeoutMinutes": 10,
        "session.absoluteTimeoutMinutes": 120,
      });

      const response = await continueSession(arranged, parent.id, {
        mode: "fork",
        prompt: "carry on",
      });
      expect(response.status, await response.clone().text()).toBe(200);

      const starts = await waitForFrames<SessionStart>(arranged.wire, "sessionStart", 2);
      expect(starts[0]!.spec.timeouts).toEqual({ inactivityMs: 300_000, absoluteMs: 3_600_000 });
      expect(starts[1]!.spec.timeouts).toEqual({ inactivityMs: 600_000, absoluteMs: 7_200_000 });
    });
  });
});

/**
 * Tests for a placement onto a runner that cannot take the session yet. The
 * queue is the session rows themselves, so the tests check the status the
 * caller reads back and which frames the runner did or did not get. The runner
 * never receives anything about a queued session.
 */

/** Sets the runner's session cap, the way the runner page's edit form does. */
const setSessionCap = async (arranged: Arranged, cap: number): Promise<void> => {
  const response = await send(
    "PATCH",
    arranged.harness.base,
    `/api/v1/runners/${arranged.runnerId}`,
    {
      body: { maxConcurrentSessions: cap },
      token: arranged.token,
    },
  );
  expect(response.status, await response.clone().text()).toBe(200);
};

/** Sets the runner's disk watermark override, in bytes, through `runner.update`. */
const setDiskWatermark = async (arranged: Arranged, bytes: number): Promise<void> => {
  const response = await send(
    "PATCH",
    arranged.harness.base,
    `/api/v1/runners/${arranged.runnerId}`,
    {
      body: { diskWatermarkBytes: bytes },
      token: arranged.token,
    },
  );
  expect(response.status, await response.clone().text()).toBe(200);
};

const GIB = 1024 * 1024 * 1024;

/** Sends the Runner Metrics with the runner's free disk space, which admission reads. */
const reportDiskFree = (wire: Wire, diskFreeBytes: number): void =>
  wire.send({
    _tag: "metricsReport",
    metrics: { diskFreeBytes, availableMemoryBytes: 16 * GIB },
  });

/**
 * Waits long enough for a start frame the controller decided to send to have
 * crossed the socket. A test cannot wait for a frame not to arrive, so it waits
 * as long as an expected frame takes, and then checks that none arrived.
 */
const waitToSettle = (): Promise<void> => delay(250);

const listStartFrames = (wire: Wire): ReadonlyArray<SessionStart> =>
  listFrames<SessionStart>(wire, "sessionStart");

describe("session.spawn onto a runner that is full", () => {
  it("queues the spawn, sends the runner nothing, and starts it when a slot frees up", async () => {
    await withFleet(async (arranged) => {
      await setSessionCap(arranged, 1);
      const running = await startSession(arranged, "hello");

      const waiting = await spawnSessionOrFail(arranged, { prompt: "after you" });

      expect(waiting.status).toBe("queued");
      expect(waiting.runnerId).toBe(arranged.runnerId);
      await waitToSettle();
      expect(listStartFrames(arranged.wire).map((frame) => frame.sessionId)).toEqual([running.id]);

      reportExited(arranged.wire, running.id, 2);

      await waitForSession(arranged, waiting.id, hasStarted);
      const sent = await waitForFrames<SessionStart>(arranged.wire, "sessionStart", 2);
      expect(sent[1]!.sessionId).toBe(waiting.id);
    });
  });

  it("starts the oldest first, and never more of them than there are free slots", async () => {
    await withFleet(async (arranged) => {
      await setSessionCap(arranged, 1);
      const running = await startSession(arranged, "hello");
      const first = await spawnSessionOrFail(arranged, { prompt: "second in line" });
      const second = await spawnSessionOrFail(arranged, { prompt: "third in line" });
      expect([first.status, second.status]).toEqual(["queued", "queued"]);

      reportExited(arranged.wire, running.id, 2);

      // One slot freed up, so one of the two starts: the one that has been
      // waiting longest.
      await waitForSession(arranged, first.id, hasStarted);
      await waitToSettle();
      expect(listStartFrames(arranged.wire).map((frame) => frame.sessionId)).toEqual([
        running.id,
        first.id,
      ]);
      expect((await readSession(arranged, second.id)).status).toBe("queued");

      reportExited(arranged.wire, first.id, 3);

      await waitForSession(arranged, second.id, hasStarted);
      await waitToSettle();
      expect(listStartFrames(arranged.wire).map((frame) => frame.sessionId)).toEqual([
        running.id,
        first.id,
        second.id,
      ]);
    });
  });

  it("starts as many sessions as the raised cap has room for, at once", async () => {
    await withFleet(async (arranged) => {
      await setSessionCap(arranged, 1);
      await startSession(arranged, "hello");
      const first = await spawnSessionOrFail(arranged, { prompt: "second in line" });
      const second = await spawnSessionOrFail(arranged, { prompt: "third in line" });
      expect([first.status, second.status]).toEqual(["queued", "queued"]);

      await setSessionCap(arranged, 3);

      await waitForSession(arranged, first.id, hasStarted);
      await waitForSession(arranged, second.id, hasStarted);
      const sent = await waitForFrames<SessionStart>(arranged.wire, "sessionStart", 3);
      expect(sent.slice(1).map((frame) => frame.sessionId)).toEqual([first.id, second.id]);
    });
  });

  it("starts nothing on a runner that is draining, however much room it has", async () => {
    await withFleet(async (arranged) => {
      await setSessionCap(arranged, 1);
      const running = await startSession(arranged, "hello");
      const waiting = await spawnSessionOrFail(arranged, { prompt: "after you" });
      expect(waiting.status).toBe("queued");

      const drained = await send(
        "POST",
        arranged.harness.base,
        `/api/v1/runners/${arranged.runnerId}/drain`,
        {
          body: {},
          token: arranged.token,
        },
      );
      expect(drained.status, await drained.clone().text()).toBe(200);

      reportExited(arranged.wire, running.id, 2);
      await waitForSession(arranged, running.id, (one) => one.status === "exited");
      await waitToSettle();

      expect((await readSession(arranged, waiting.id)).status).toBe("queued");
      expect(listStartFrames(arranged.wire).map((frame) => frame.sessionId)).toEqual([running.id]);

      const undrained = await send(
        "POST",
        arranged.harness.base,
        `/api/v1/runners/${arranged.runnerId}/undrain`,
        { body: {}, token: arranged.token },
      );
      expect(undrained.status, await undrained.clone().text()).toBe(200);

      await waitForSession(arranged, waiting.id, hasStarted);
      const sent = await waitForFrames<SessionStart>(arranged.wire, "sessionStart", 2);
      expect(sent[1]!.sessionId).toBe(waiting.id);
    });
  });
});

describe("session.spawn and session.continue onto an unreachable runner", () => {
  it("queues a spawn onto a disconnected runner, and starts it when the runner reconnects", async () => {
    await withFleet(async (arranged) => {
      arranged.wire.close();
      await waitForRunnerGone(arranged);

      const response = await spawnSession(arranged, {
        prompt: "hello",
        runnerId: arranged.runnerId,
      });

      expect(response.status, await response.clone().text()).toBe(200);
      const waiting = (await response.json()) as Session;
      expect(waiting.status).toBe("queued");
      expect(waiting.runnerId).toBe(arranged.runnerId);

      const again = await arranged.reconnect();
      again.send({ _tag: "sessionsReport", sessions: [] });

      await waitForSession(arranged, waiting.id, hasStarted);
      const sent = await waitForFrames<SessionStart>(again, "sessionStart", 1);
      expect(sent[0]!.sessionId).toBe(waiting.id);
    });
  });

  it("queues a continue onto a disconnected runner, and starts it when the runner reconnects", async () => {
    await withFleet(async (arranged) => {
      const parent = await startAndEndSession(arranged, "hello");
      arranged.wire.close();
      await waitForRunnerGone(arranged);

      const response = await continueSession(arranged, parent.id, {
        mode: "fork",
        prompt: "carry on",
      });

      expect(response.status, await response.clone().text()).toBe(200);
      const child = (await response.json()) as Session;
      expect(child.status).toBe("queued");
      expect(child.runnerId).toBe(arranged.runnerId);

      const again = await arranged.reconnect();
      again.send({ _tag: "sessionsReport", sessions: [] });

      await waitForSession(arranged, child.id, hasStarted);
      const sent = await waitForFrames<SessionStart>(again, "sessionStart", 1);
      expect(sent[0]!.spec.continue).toEqual({ nativeSessionId: "native-1", mode: "fork" });
    });
  });
});

describe("session.spawn between a runner's hello and its first sessions report", () => {
  it("queues the session until the report arrives, then starts it", async () => {
    await withFleet(async (arranged) => {
      // A new connection for the same runner, as after a restart: the hello
      // was sent, but no sessions report yet. The test waits for the probe on
      // the new connection rather than sleeping. A probe is sent only once the
      // controller has processed this hello and made this the runner's
      // current connection. Otherwise an HTTP spawn could race the WebSocket
      // handshake.
      const again = await arranged.reconnect();
      await waitForFrames<ProbeRequest>(again, "probeRequest", 1);

      const response = await spawnSession(arranged, {
        prompt: "hello",
        runnerId: arranged.runnerId,
      });
      expect(response.status, await response.clone().text()).toBe(200);
      const session = (await response.json()) as Session;
      expect(session.status).toBe("queued");
      expect(session.runnerId).toBe(arranged.runnerId);

      again.send({ _tag: "sessionsReport", sessions: [] });

      await waitForSession(arranged, session.id, hasStarted);
      const sent = await waitForFrames<SessionStart>(again, "sessionStart", 1);
      expect(sent[0]!.sessionId).toBe(session.id);
    });
  });
});

describe("session.spawn onto a runner that is short of disk", () => {
  it("queues below the watermark and starts on a report at or above it", async () => {
    await withFleet(async (arranged) => {
      // No disk report yet: a runner that has not reported its disk is
      // assumed to have room, and gets work.
      const first = await spawnSessionOrFail(arranged, { prompt: "before any report" });
      expect(first.status).toBe("starting");
      reportExited(arranged.wire, first.id, 1);
      await waitForSession(arranged, first.id, (one) => one.status === "exited");

      reportDiskFree(arranged.wire, 4 * GIB);
      await waitUntil("stored the low reading", async () => {
        const response = await get(
          arranged.harness.base,
          `/api/v1/runners/${arranged.runnerId}`,
          arranged.token,
        );
        const runner = (await response.json()) as Runner;
        return runner.metrics?.diskFreeBytes === 4 * GIB ? runner : undefined;
      });

      const waiting = await spawnSessionOrFail(arranged, { prompt: "no room" });

      expect(waiting.status).toBe("queued");
      await waitToSettle();
      expect(listStartFrames(arranged.wire).map((frame) => frame.sessionId)).toEqual([first.id]);

      reportDiskFree(arranged.wire, 10 * GIB);

      await waitForSession(arranged, waiting.id, hasStarted);
      const sent = await waitForFrames<SessionStart>(arranged.wire, "sessionStart", 2);
      expect(sent[1]!.sessionId).toBe(waiting.id);
    });
  });

  it("starts a queued session when the owner lowers the watermark to the runner's free disk", async () => {
    await withFleet(async (arranged) => {
      reportDiskFree(arranged.wire, 4 * GIB);
      await waitUntil("stored the low reading", async () => {
        const response = await get(
          arranged.harness.base,
          `/api/v1/runners/${arranged.runnerId}`,
          arranged.token,
        );
        const runner = (await response.json()) as Runner;
        return runner.metrics?.diskFreeBytes === 4 * GIB ? runner : undefined;
      });
      const waiting = await spawnSessionOrFail(arranged, { prompt: "no room" });
      expect(waiting.status).toBe("queued");

      await setDiskWatermark(arranged, 4 * GIB);

      await waitForSession(arranged, waiting.id, hasStarted);
      const sent = await waitForFrames<SessionStart>(arranged.wire, "sessionStart", 1);
      expect(sent[0]!.sessionId).toBe(waiting.id);
    });
  });
});

/**
 * Tests for the sessions a runner's sessions report leaves out.
 *
 * A runner that restarted comes back with fewer sessions than the controller
 * thinks it has, and the report is the only place that difference shows. So
 * the tests check the difference:
 *
 * - the sessions the report leaves out are ended;
 * - the session it lists is untouched;
 * - a session on another runner is not affected by this runner's report.
 */

/**
 * Waits until no message has arrived for two coalescing windows, and returns
 * how many messages the subscription has received. A record change is
 * announced after a delay, so a test that counts from the moment it subscribes
 * would count messages caused by earlier steps as caused by later ones.
 */
const waitForQuiet = async (announced: Collected): Promise<number> => {
  let seen = -1;
  while (seen !== announced.received.length) {
    seen = announced.received.length;
    await waitForLiveToSettle();
  }
  return seen;
};

/** Sends a sessions report listing exactly these sessions, each with a native id. */
const reportHeldSessions = (
  wire: Wire,
  arranged: Arranged,
  sessionIds: ReadonlyArray<string>,
): void =>
  wire.send({
    _tag: "sessionsReport",
    sessions: sessionIds.map((sessionId) => ({
      sessionId,
      nativeSessionId: `native-${sessionId}`,
      providerAccountId: findProviderAccountId(arranged, "harnesses/full"),
    })),
  });

/** Starts a session and then a turn, so the controller reads the session as busy. */
const startBusySession = async (arranged: Arranged, prompt: string): Promise<Session> => {
  const session = await startSession(arranged, prompt);
  reportTurnStarted(arranged, session.id, 2);
  return await waitForSession(arranged, session.id, (one) => one.status === "busy");
};

/** Spawns a session on a second runner by id, and reports it as started and busy there. */
const startBusySessionOn = async (
  arranged: Arranged,
  machine: { readonly runnerId: string; readonly wire: Wire },
  prompt: string,
): Promise<Session> => {
  const session = await spawnSessionOrFail(arranged, { prompt, runnerId: machine.runnerId });
  const base = { sessionId: session.id, at };
  reportEvent(machine.wire, 1, {
    ...base,
    eventId: crypto.randomUUID(),
    _tag: "session.started",
    harnessRefs: { nativeSessionId: `native-${session.id}` },
  });
  reportEvent(machine.wire, 2, {
    ...base,
    eventId: crypto.randomUUID(),
    _tag: "turn.started",
    turnId: "t2",
  });
  return await waitForSession(arranged, session.id, (one) => one.status === "busy");
};

describe("sessions a runner's report leaves out", () => {
  it("ends the sessions the report leaves out, and leaves the listed one and another runner's alone", async () => {
    await withFleet(async (arranged) => {
      // This runner's three sessions first, while it is the only runner:
      // automatic placement picks a runner, and these three must be on the
      // runner whose report is tested.
      const running = await startBusySession(arranged, "mid-turn here");
      const waiting = await startIdleSession(arranged, "idle here");
      // The runner has not answered this session's start yet.
      arranged.wire.answering(() => undefined);
      const opening = await spawnSessionOrFail(arranged, { prompt: "still starting" });
      await waitForStartFrames(arranged, opening.id, 1);
      expect(opening.status).toBe("starting");
      expect(opening.runnerId).toBe(arranged.runnerId);
      const other = await arranged.enlist();
      const elsewhere = await startBusySessionOn(arranged, other, "on the other runner");
      // Each session has a native id before the report that ends two of them,
      // because whether an ended session is resumable depends on that id, not
      // on why it ended.
      reportHeldSessions(arranged.wire, arranged, [running.id, waiting.id, opening.id]);
      for (const id of [running.id, waiting.id, opening.id]) {
        await waitForSession(arranged, id, (one) => one.nativeSessionId !== null);
      }
      // That report listed every session, so it ended none of them.
      expect((await readSession(arranged, running.id)).status).toBe("busy");
      expect((await readSession(arranged, waiting.id)).status).toBe("idle");
      expect((await readSession(arranged, opening.id)).status).toBe("starting");

      reportHeldSessions(arranged.wire, arranged, [waiting.id]);

      for (const id of [running.id, opening.id]) {
        const gone = await waitForSession(arranged, id, (one) => one.status === "exited");
        expect(gone.resumable, id).toBe(true);
        expect(gone.nativeSessionId, id).toBe(`native-${id}`);
        expect(gone.exitedAt, id).not.toBeNull();
      }
      expect((await readSession(arranged, waiting.id)).status).toBe("idle");
      expect((await readSession(arranged, elsewhere.id)).status).toBe("busy");

      // One audit entry per session the report ended, with the reason, and
      // none for the session left running or the one on the other runner.
      const reconciled = await arranged.harness.audit("session.reconciled");
      expect(reconciled.map((row) => row.payload["sessionId"]).sort()).toEqual(
        [running.id, opening.id].sort(),
      );
      for (const row of reconciled) {
        expect(row.payload["runnerId"]).toBe(arranged.runnerId);
        expect(row.payload["reason"]).toBe("runner_restart");
      }
    });
  });

  it("tells the runner to stop a session it still has that the controller has ended", async () => {
    // A runner whose machine was suspended past a session's timeout comes back
    // with the process still running: the controller ended the session while
    // the runner was unreachable.
    await withFleet(async (arranged) => {
      const running = await startBusySession(arranged, "outlived its bound");
      const kept = await startIdleSession(arranged, "still running on both sides");
      reportHeldSessions(arranged.wire, arranged, [kept.id]);
      await waitForSession(arranged, running.id, (one) => one.status === "exited");
      expect(listFrames<SessionStopFrame>(arranged.wire, "sessionStop")).toEqual([]);

      reportHeldSessions(arranged.wire, arranged, [running.id, kept.id]);

      const sent = await waitForFrames<SessionStopFrame>(arranged.wire, "sessionStop", 1);
      expect(sent).toEqual([{ _tag: "sessionStop", sessionId: running.id }]);
      expect((await readSession(arranged, running.id)).status).toBe("exited");
      expect((await readSession(arranged, kept.id)).status).toBe("idle");
    });
  });

  it("announces the session topic for each session it ended", async () => {
    await withFleet(async (arranged) => {
      const running = await startBusySession(arranged, "mid-turn here");
      const opening = await spawnSessionOrFail(arranged, { prompt: "still starting" });
      reportHeldSessions(arranged.wire, arranged, [running.id, opening.id]);
      await waitForSession(arranged, opening.id, (one) => one.nativeSessionId !== null);
      const ticket = await fetchTicket(arranged.harness.base, arranged.token);

      await onSocket(arranged.harness.base, (client) =>
        Effect.gen(function* () {
          yield* client.hello({ v: 1, ticket });
          const announced = yield* collectPushes(client, "session");
          // Messages caused by the spawns and the binding are collected and
          // counted first, so the checks below count only what the report
          // caused.
          const before = yield* Effect.promise(() => waitForQuiet(announced));

          yield* Effect.sync(() => reportHeldSessions(arranged.wire, arranged, []));

          const isAnnounced = (id: string): boolean =>
            announced.received
              .slice(before)
              .some((message) => (message as { ids?: ReadonlyArray<string> }).ids?.includes(id));
          for (const id of [running.id, opening.id]) {
            const heard = yield* Effect.promise(() => waitWithin(3000, () => isAnnounced(id)));
            expect(heard, id).toBe(true);
          }
          yield* Fiber.interrupt(announced.fiber);
        }),
      );
    });
  });
});

/**
 * `queueInput`: the form of `session.input` that stores the input in its
 * caller's transaction and delivers it only after that transaction commits.
 * No route calls it, so these tests run it in a transaction of their own.
 */
describe("queueInput", () => {
  /** Runs `queueInput` in a transaction that ends with `after`, as the user. */
  const queueInputThen = (
    arranged: Arranged,
    sessionId: string,
    text: string,
    after: Effect.Effect<void, string>,
  ) =>
    arranged.harness.runWithLiveSessions(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const live = yield* Live;
        return yield* withTransaction(
          sql,
          Effect.gen(function* () {
            const row = yield* live.queueInput({ id: sessionId, text });
            yield* after;
            return row;
          }),
        );
      }),
    );

  it("stores the input and sends it to an idle session once the caller commits", async () => {
    await withFleet(async (arranged) => {
      const session = await startIdleSession(arranged, "hello");

      const exit = await queueInputThen(arranged, session.id, "after the commit", Effect.void);

      expect(Exit.isSuccess(exit), String(exit)).toBe(true);
      const row = Exit.isSuccess(exit) ? exit.value : undefined;
      expect(row).toMatchObject({ sessionId: session.id, text: "after the commit" });
      const frame = await waitUntil("sent the queued input", () =>
        listInputFrames(arranged.wire).find((one) => one.requestId === row?.id),
      );
      expect(frame.input.text).toBe("after the commit");
    });
  });

  it("stores and sends nothing when the caller's transaction rolls back", async () => {
    await withFleet(async (arranged) => {
      const session = await startIdleSession(arranged, "hello");
      const before = listInputFrames(arranged.wire).length;

      const exit = await queueInputThen(
        arranged,
        session.id,
        "never committed",
        Effect.fail("a later write in the caller's transaction failed"),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      await delay(250);
      expect(listInputFrames(arranged.wire)).toHaveLength(before);
      expect((await listInputs(arranged, session.id)).map((one) => one.text)).not.toContain(
        "never committed",
      );
    });
  });

  it("resumes an exited session once the caller commits, and sends the input on the start", async () => {
    await withFleet(async (arranged) => {
      const session = await startAndEndSession(arranged, "hello");

      const exit = await queueInputThen(arranged, session.id, "still there?", Effect.void);

      expect(Exit.isSuccess(exit), String(exit)).toBe(true);
      const row = Exit.isSuccess(exit) ? exit.value : undefined;
      expect(row?.status).toBe("queued");
      const sent = await waitForFrames<SessionStart>(arranged.wire, "sessionStart", 2);
      expect(sent[1]!.spec.continue).toEqual({ nativeSessionId: "native-1", mode: "resume" });
      expect(sent[1]!.requestId).toBe(row?.id);
      expect(sent[1]!.input.text).toBe("still there?");
      expect(listInputFrames(arranged.wire).find((one) => one.requestId === row?.id)).toBe(
        undefined,
      );
    });
  });
});

/**
 * Input into a session whose harness has exited: the input is stored, the same
 * session id is resumed on the runner that still has its transcript, and the
 * start frame that resumes it carries the input. The tests check
 * what the caller can see (the status, the frames the runner got, and the
 * input), because a resume goes through the same path as a spawn.
 */
describe("session.input into an exited session", () => {
  it("resumes the same session on its runner, with the input on the start frame", async () => {
    await withFleet(async (arranged) => {
      const session = await startAndEndSession(arranged, "hello");
      // The runner answers the resumed start only when the test says so.
      arranged.wire.answering(() => undefined);

      const response = await sendInput(arranged, session.id, { text: "still there?" });

      expect(response.status, await response.clone().text()).toBe(200);
      const answer = (await response.json()) as { inputId: string; result: string };
      expect(answer.result).toBe("queued");

      const sent = await waitForFrames<SessionStart>(arranged.wire, "sessionStart", 2);
      expect(sent[1]!.sessionId).toBe(session.id);
      expect(sent[1]!.spec.continue).toEqual({ nativeSessionId: "native-1", mode: "resume" });
      expect(sent[1]!.requestId).toBe(answer.inputId);
      expect(sent[1]!.input.text).toBe("still there?");
      const starting = await waitForSession(
        arranged,
        session.id,
        (one) => one.status === "starting",
      );
      // `exitedAt` keeps the last exit time until the session exits again.
      expect(starting.exitedAt).toBe(session.exitedAt);
      expect(await readCrashGuardArmed(arranged, session.id)).toBe(true);

      // The runner's answer to the start delivers the input and opens the
      // resumed session's first turn, before any `session.started`. No input
      // frame sends it again.
      arranged.wire.release("opened");
      await waitForSession(arranged, session.id, (one) => one.status === "busy");
      expect((await listInputs(arranged, session.id)).at(-1)).toMatchObject({
        id: answer.inputId,
        status: "delivered",
        delivery: "opened",
      });
      // The process did work, so an exit now is no longer a crash loop.
      expect(await readCrashGuardArmed(arranged, session.id)).toBe(false);

      // The `session.started` that arrives after the answer leaves the turn
      // running, and sends nothing.
      reportEvent(arranged.wire, 3, {
        eventId: crypto.randomUUID(),
        sessionId: session.id,
        at,
        _tag: "session.started",
      });
      await waitUntil("stored the session.started", async () => {
        const rows = await readStreamRows(arranged.harness, session.id);
        return rows.filter((row) => row.tag === "session.started").length === 2 ? true : undefined;
      });
      expect((await readSession(arranged, session.id)).status).toBe("busy");
      expect(listInputFrames(arranged.wire)).toEqual([]);
    });
  });

  it("binds the session to the native session the resumed process reports", async () => {
    await withFleet(async (arranged) => {
      const session = await startAndEndSession(arranged, "hello");
      // The runner does not answer the resumed start, so only
      // `session.started` can move the session out of `starting`.
      arranged.wire.answering(() => undefined);

      const response = await sendInput(arranged, session.id, { text: "still there?" });
      expect(response.status, await response.clone().text()).toBe(200);
      await waitForFrames<SessionStart>(arranged.wire, "sessionStart", 2);

      reportEvent(arranged.wire, 3, {
        eventId: crypto.randomUUID(),
        sessionId: session.id,
        at,
        _tag: "session.started",
        harnessRefs: { nativeSessionId: "native-2" },
      });

      const bound = await waitForSession(arranged, session.id, (one) => one.status !== "starting");
      expect(bound.nativeSessionId).toBe("native-2");
    });
  });

  it("rejects an exited session whose transcript is gone, and says why", async () => {
    await withFleet(async (arranged) => {
      const session = await spawnSessionOrFail(arranged, { prompt: "hello" });
      reportExited(arranged.wire, session.id, 1);
      await waitForSession(arranged, session.id, (one) => one.status === "exited");
      const before = (await listInputs(arranged, session.id)).length;

      const response = await sendInput(arranged, session.id, { text: "no transcript" });

      const said = await response.clone().text();
      expect(response.status, said).toBe(409);
      expect((await parseRefusal(response)).code).toBe("invalid_state");
      expect(said).toContain("transcript");
      expect(await listInputs(arranged, session.id)).toHaveLength(before);
      expect((await readSession(arranged, session.id)).status).toBe("exited");
    });
  });

  it.each([
    [
      "was retired",
      "retired",
      async (arranged: Arranged): Promise<void> => {
        await Effect.runPromise(
          Effect.orDie(
            withTransaction(
              arranged.harness.sql,
              arranged.harness.sql`
              UPDATE runners SET lifecycle = 'retired'
              WHERE id = unhex(replace(${arranged.runnerId}, '-', ''))`,
            ),
          ),
        );
      },
    ],
    [
      "is not signed in to its account",
      "signed in",
      async (arranged: Arranged): Promise<void> => {
        await Effect.runPromise(
          Effect.orDie(
            withTransaction(
              arranged.harness.sql,
              arranged.harness.sql`
              UPDATE capability_snapshots SET auth_status = 'unauthenticated'
              WHERE runner_id = unhex(replace(${arranged.runnerId}, '-', ''))`,
            ),
          ),
        );
      },
    ],
    [
      "is draining",
      "draining",
      async (arranged: Arranged): Promise<void> => {
        const drained = await send(
          "POST",
          arranged.harness.base,
          `/api/v1/runners/${arranged.runnerId}/drain`,
          { body: {}, token: arranged.token },
        );
        expect(drained.status, await drained.clone().text()).toBe(200);
      },
    ],
  ] as const)(
    "rejects an exited session whose runner %s, and says why",
    async (_state, reason, arrangeRunner) => {
      await withFleet(async (arranged) => {
        const session = await startAndEndSession(arranged, "hello");
        await arrangeRunner(arranged);
        const before = (await listInputs(arranged, session.id)).length;

        const response = await sendInput(arranged, session.id, { text: "still there?" });

        const said = await response.clone().text();
        expect(response.status, said).toBe(409);
        expect((await parseRefusal(response)).code).toBe("invalid_state");
        expect(said).toContain(reason);
        expect(await listInputs(arranged, session.id)).toHaveLength(before);
        expect((await readSession(arranged, session.id)).status).toBe("exited");
        // No resume is started later either.
        await waitToSettle();
        expect(listStartFrames(arranged.wire)).toHaveLength(1);
      });
    },
  );

  it("queues the resume while the runner is disconnected, and starts it when the runner reconnects", async () => {
    await withFleet(async (arranged) => {
      const session = await startAndEndSession(arranged, "hello");
      arranged.wire.close();
      await waitForRunnerGone(arranged);

      const response = await sendInput(arranged, session.id, { text: "when you are back" });

      expect(response.status, await response.clone().text()).toBe(200);
      expect(await response.json()).toMatchObject({ result: "queued" });
      expect((await readSession(arranged, session.id)).status).toBe("queued");

      const again = await arranged.reconnect();
      again.send({ _tag: "sessionsReport", sessions: [] });

      await waitForSession(arranged, session.id, hasStarted);
      const sent = await waitForFrames<SessionStart>(again, "sessionStart", 1);
      expect(sent[0]!.sessionId).toBe(session.id);
      expect(sent[0]!.spec.continue).toEqual({ nativeSessionId: "native-1", mode: "resume" });
    });
  });

  it("queues the resume while the runner is full, and starts it when a slot frees up", async () => {
    await withFleet(async (arranged) => {
      const session = await startAndEndSession(arranged, "hello");
      const running = await startSession(arranged, "busy here");
      await setSessionCap(arranged, 1);

      const response = await sendInput(arranged, session.id, { text: "after you" });

      expect(response.status, await response.clone().text()).toBe(200);
      expect(await response.json()).toMatchObject({ result: "queued" });
      expect((await readSession(arranged, session.id)).status).toBe("queued");
      await waitToSettle();
      expect(listStartFrames(arranged.wire).map((frame) => frame.sessionId)).toEqual([
        session.id,
        running.id,
      ]);

      reportExited(arranged.wire, running.id, 2);

      await waitForSession(arranged, session.id, hasStarted);
      const sent = await waitForFrames<SessionStart>(arranged.wire, "sessionStart", 3);
      expect(sent[2]!.sessionId).toBe(session.id);
    });
  });

  it("queues the resume below the disk watermark, and starts it once a report shows enough disk", async () => {
    await withFleet(async (arranged) => {
      const session = await startAndEndSession(arranged, "hello");
      reportDiskFree(arranged.wire, 4 * GIB);
      await waitUntil("stored the low reading", async () => {
        const response = await get(
          arranged.harness.base,
          `/api/v1/runners/${arranged.runnerId}`,
          arranged.token,
        );
        const runner = (await response.json()) as Runner;
        return runner.metrics?.diskFreeBytes === 4 * GIB ? runner : undefined;
      });

      const response = await sendInput(arranged, session.id, { text: "no room" });

      expect(response.status, await response.clone().text()).toBe(200);
      expect((await readSession(arranged, session.id)).status).toBe("queued");

      reportDiskFree(arranged.wire, 40 * GIB);

      await waitForSession(arranged, session.id, hasStarted);
      const sent = await waitForFrames<SessionStart>(arranged.wire, "sessionStart", 2);
      expect(sent[1]!.sessionId).toBe(session.id);
    });
  });

  it("cancels the waiting input when the resumed process exits before it starts, and resumes again on the next input", async () => {
    await withFleet(async (arranged) => {
      const session = await startAndEndSession(arranged, "hello");
      // A runner whose start fails refuses the input the start carries, and
      // then reports the exit.
      arranged.wire.answering(() => ({
        error: new AdapterFailed({ message: "the harness would not start" }),
      }));
      const first = await sendInput(arranged, session.id, { text: "are you there" });
      expect(first.status, await first.clone().text()).toBe(200);
      const { inputId } = (await first.json()) as { inputId: string };
      await waitForFrames<SessionStart>(arranged.wire, "sessionStart", 2);
      await waitUntil("recorded the refusal", async () => {
        const found = (await listInputs(arranged, session.id)).find((one) => one.id === inputId);
        return found?.reason === "the harness would not start" ? found : undefined;
      });
      arranged.wire.answering(() => "opened");

      reportExited(arranged.wire, session.id, 3);

      const gone = await waitForSession(arranged, session.id, (one) => one.status === "exited");
      expect(gone.resumable).toBe(true);
      // `exitedAt` is the last exit, not the one before the resume.
      expect(Date.parse(gone.exitedAt!)).toBeGreaterThan(Date.parse(session.exitedAt!));
      const row = await waitUntil("cancelled the input", async () => {
        const found = (await listInputs(arranged, session.id)).find((one) => one.id === inputId);
        return found?.status === "cancelled" ? found : undefined;
      });
      // The runner's refusal says why the resume failed, so the exit keeps it.
      expect(row.reason).toBe("the harness would not start");
      // Nothing retries on its own: nobody asked for a second start.
      await waitToSettle();
      expect(listStartFrames(arranged.wire)).toHaveLength(2);

      const again = await sendInput(arranged, session.id, { text: "and now" });

      expect(again.status, await again.clone().text()).toBe(200);
      const sent = await waitForFrames<SessionStart>(arranged.wire, "sessionStart", 3);
      expect(sent[2]!.sessionId).toBe(session.id);
    });
  });

  it("accepts the resumed process's sequence numbers from the start, however far the stored stream got", async () => {
    await withFleet(async (arranged) => {
      const session = await spawnSessionOrFail(arranged, { prompt: "hello" });
      await reportTranscript(arranged, session.id);
      await waitForSession(arranged, session.id, (one) => one.nativeSessionId !== null);
      await waitUntil("wrote the first turn", async () =>
        (await readStreamRows(arranged.harness, session.id)).some(
          (row) => row.tag === "turn.completed",
        )
          ? true
          : undefined,
      );
      reportExited(arranged.wire, session.id, 8);
      await waitForSession(arranged, session.id, (one) => one.status === "exited");
      // A runner that restarted numbers the session's events from one again.
      const again = await arranged.reconnect();
      await waitForFrames<ProbeRequest>(again, "probeRequest", 1);
      again.send({ _tag: "sessionsReport", sessions: [] });

      const response = await sendInput(arranged, session.id, { text: "after the restart" });
      expect(response.status, await response.clone().text()).toBe(200);
      await waitForFrames<SessionStart>(again, "sessionStart", 1);

      const base = { eventId: crypto.randomUUID(), sessionId: session.id, at };
      reportEvent(again, 1, { ...base, _tag: "session.started" });
      reportEvent(again, 2, { ...base, _tag: "turn.started", turnId: "t2" });
      await waitForSession(arranged, session.id, (one) => one.status === "busy");
      reportEvent(again, 3, {
        ...base,
        _tag: "content.delta",
        turnId: "t2",
        itemId: "i2",
        streamKind: "assistant_text",
        delta: "back",
      });
      reportEvent(again, 4, {
        ...base,
        _tag: "item.completed",
        turnId: "t2",
        itemId: "i2",
        kind: "assistant_message",
        status: "completed",
      });

      const page = await waitUntil("read the resumed turn back", async () => {
        const read = await get(
          arranged.harness.base,
          `/api/v1/sessions/${session.id}/transcript`,
          arranged.token,
        );
        expect(read.status, await read.clone().text()).toBe(200);
        const body = (await read.json()) as {
          items: ReadonlyArray<{ position: number; event: HarnessEvent }>;
        };
        return body.items.some(
          (row) => row.event._tag === "item.completed" && row.event.itemId === "i2",
        )
          ? body
          : undefined;
      });
      const delta = page.items.find(
        (row) => row.event._tag === "content.delta" && row.event.turnId === "t2",
      )!.event;
      expect(delta._tag === "content.delta" ? delta.delta : undefined).toBe("back");
    });
  });
});

/**
 * Approvals from the user's side: a runner reports a request the session is
 * waiting on, the request is stored on the session row the client already
 * refetches, and the user's decision is sent to the runner as one frame.
 * The refusals it shares with `session.respondToQuestion` are tested once for
 * both, under "answering a Request the session is not waiting on".
 */
const REQUEST_ID = "req-1";

const DECISIONS = ["allow", "allow_always", "deny", "cancel"] as const;

const respondToApprovalRequest = (
  arranged: Arranged,
  id: string,
  body: unknown,
): Promise<Response> =>
  post(
    arranged.harness.base,
    `/api/v1/sessions/${id}/respond-to-approval-request`,
    body,
    arranged.token,
  );

const respondToQuestion = (arranged: Arranged, id: string, body: unknown): Promise<Response> =>
  post(arranged.harness.base, `/api/v1/sessions/${id}/respond-to-question`, body, arranged.token);

/** Returns every frame sent to `wire` that decides an approval or answers a question. */
const listResponseFrames = (
  wire: Wire,
): ReadonlyArray<SessionRespondToApprovalRequest | SessionRespondToQuestion> => [
  ...listFrames<SessionRespondToApprovalRequest>(wire, "sessionRespondToApprovalRequest"),
  ...listFrames<SessionRespondToQuestion>(wire, "sessionRespondToQuestion"),
];

/**
 * Starts a session in a running turn, waiting on one open command approval.
 * The offered decisions are a parameter, because the test for a decision that
 * is not offered needs a request that offers fewer.
 */
const startParkedSession = async (
  arranged: Arranged,
  decisions: ApprovalRequest["decisions"] = DECISIONS,
): Promise<Session> => {
  const session = await startSession(arranged, "hello");
  reportEvent(arranged.wire, 2, {
    eventId: crypto.randomUUID(),
    sessionId: session.id,
    at,
    _tag: "turn.started",
    turnId: "t1",
  });
  reportEvent(arranged.wire, 3, {
    eventId: crypto.randomUUID(),
    sessionId: session.id,
    at,
    _tag: "request.opened",
    request: {
      requestId: REQUEST_ID,
      itemId: "i1",
      kind: "command_approval",
      decisions,
      detail: { command: "ls -la" },
    },
  });
  return await waitForSession(arranged, session.id, (one) =>
    one.openRequests.some((request) => request.requestId === REQUEST_ID),
  );
};

describe("session.respondToApprovalRequest", () => {
  it.each(DECISIONS)(
    "sends %s to the runner once, and leaves the request open until the runner resolves it",
    async (decision) => {
      await withFleet(async (arranged) => {
        const session = await startParkedSession(arranged);

        const response = await respondToApprovalRequest(arranged, session.id, {
          requestId: REQUEST_ID,
          decision,
        });

        expect(response.status, await response.clone().text()).toBe(200);
        const answered = (await response.json()) as Session;
        expect(answered.id).toBe(session.id);
        expect(answered.openRequests).toMatchObject([{ requestId: REQUEST_ID }]);

        const sent = await waitForFrames<SessionRespondToApprovalRequest>(
          arranged.wire,
          "sessionRespondToApprovalRequest",
          1,
        );
        expect(sent).toHaveLength(1);
        expect(sent[0]).toMatchObject({
          sessionId: session.id,
          requestId: REQUEST_ID,
          decision,
        });

        const entries = await arranged.harness.audit("session.responded");
        expect(entries).toHaveLength(1);
        expect(entries[0]?.actor).toBe("user");
      });
    },
  );

  // A request that cannot store a rule does not offer `allow_always`. An
  // `allow_always` answer must not be silently turned into a plain allow.
  it("refuses a decision the request does not offer, naming the field, and sends nothing", async () => {
    await withFleet(async (arranged) => {
      const session = await startParkedSession(arranged, ["allow", "deny", "cancel"]);

      const response = await respondToApprovalRequest(arranged, session.id, {
        requestId: REQUEST_ID,
        decision: "allow_always",
      });

      expect(response.status, await response.clone().text()).toBe(400);
      const refusal = await parseRefusal(response);
      expect(refusal.code).toBe("validation");
      expect(refusal.paths).toEqual([["decision"]]);
      await delay(250);
      expect(listResponseFrames(arranged.wire)).toEqual([]);
      expect(await arranged.harness.audit("session.responded")).toHaveLength(0);
      // The request stays open as it was, so the user can still decide it
      // with a decision it offers.
      expect((await readSession(arranged, session.id)).openRequests).toEqual(session.openRequests);
    });
  });

  it("rejects the answer when the session's runner is disconnected", async () => {
    await withFleet(async (arranged) => {
      const session = await startParkedSession(arranged);
      arranged.wire.close();
      await waitForRunnerGone(arranged);

      const response = await respondToApprovalRequest(arranged, session.id, {
        requestId: REQUEST_ID,
        decision: "allow",
      });

      expect(response.status, await response.clone().text()).toBe(409);
      expect((await parseRefusal(response)).code).toBe("invalid_state");
      expect(listResponseFrames(arranged.wire)).toEqual([]);
      expect(await arranged.harness.audit("session.responded")).toHaveLength(0);
      // The decision was never delivered, so the approval is still open.
      expect((await readApprovalNotifications(arranged, session.id))[0]?.status).toBe("open");
    });
  });
});

/**
 * Answering a `question` request: the user answers each question by its
 * header, with an offered option, several options when the question allows
 * it, or their own text. The answers reach the runner as they were given, and
 * every malformed answer is refused before anything is sent.
 */
const QUESTIONS = [
  {
    question: "Which storage should drafts use?",
    header: "Storage",
    options: [
      { label: "localStorage", description: "simple, and enough for a few drafts" },
      { label: "IndexedDB", description: "more work, and room for many drafts" },
    ],
    multiSelect: false,
  },
  {
    question: "Which features should drafts have?",
    header: "Features",
    options: [
      { label: "Sync", description: "drafts follow the user to another device" },
      { label: "Search", description: "drafts can be searched by their text" },
      { label: "Offline", description: "drafts can be written without a connection" },
    ],
    multiSelect: true,
  },
] as const;

/** A complete, valid answer to `QUESTIONS`. */
const ANSWERS = { Storage: "localStorage", Features: ["Sync", "Search"] } as const;

/**
 * Starts a session in a running turn, waiting on one open `question` request
 * that asks `QUESTIONS`, an async question when `asyncQuestion` is set.
 * Returns the session once it shows the request.
 */
const startQuestionSession = async (
  arranged: Arranged,
  asyncQuestion: boolean = false,
): Promise<Session> => {
  const session = await startSession(arranged, "hello");
  reportEvent(arranged.wire, 2, {
    eventId: crypto.randomUUID(),
    sessionId: session.id,
    at,
    _tag: "turn.started",
    turnId: "t1",
  });
  reportEvent(arranged.wire, 3, {
    eventId: crypto.randomUUID(),
    sessionId: session.id,
    at,
    _tag: "request.opened",
    request: {
      requestId: REQUEST_ID,
      itemId: "i1",
      kind: "question",
      detail: { questions: [...QUESTIONS] },
      ...(asyncQuestion ? { async: true as const } : {}),
    },
  });
  return await waitForSession(arranged, session.id, (one) =>
    one.openRequests.some((request) => request.requestId === REQUEST_ID),
  );
};

describe("session.respondToQuestion", () => {
  it("sends the answers to the runner as given, and records the request in the audit log", async () => {
    await withFleet(async (arranged) => {
      const session = await startQuestionSession(arranged);

      const response = await respondToQuestion(arranged, session.id, {
        requestId: REQUEST_ID,
        answers: ANSWERS,
      });

      expect(response.status, await response.clone().text()).toBe(200);
      const answered = (await response.json()) as Session;
      expect(answered.id).toBe(session.id);
      // The runner's `request.resolved` closes the question, not the reply.
      expect(answered.openRequests).toMatchObject([{ requestId: REQUEST_ID }]);

      const sent = await waitForFrames<SessionRespondToQuestion>(
        arranged.wire,
        "sessionRespondToQuestion",
        1,
      );
      // The answer id is new for every attempt, so it is checked apart.
      expect(sent[0]?.answerId).toMatch(UUID_PATTERN);
      expect(sent).toStrictEqual([
        {
          _tag: "sessionRespondToQuestion",
          sessionId: session.id,
          requestId: REQUEST_ID,
          answerId: sent[0]?.answerId,
          answers: ANSWERS,
          // The session's current model, which the harness applies if the answer starts a turn.
          modelSelection: { model: "clever", options: {} },
        },
      ]);

      // The audit entry names the request but not the answers: `event.read`
      // reaches the audit log without `session.read`, and an answer can be
      // one the agent asked to keep secret. The transcript holds the answers.
      const entries = await arranged.harness.audit("session.answered");
      expect(entries).toHaveLength(1);
      expect(entries[0]?.actor).toBe("user");
      expect(entries[0]?.payload).toStrictEqual({
        sessionId: session.id,
        runnerId: expect.any(String) as unknown,
        requestId: REQUEST_ID,
      });
      expect(await arranged.harness.audit("session.responded")).toEqual([]);
    });
  });

  it("accepts the user's own text in place of an offered option", async () => {
    await withFleet(async (arranged) => {
      const session = await startQuestionSession(arranged);
      const answers = { Storage: "a sqlite file", Features: ["Sync"] };

      const response = await respondToQuestion(arranged, session.id, {
        requestId: REQUEST_ID,
        answers,
      });

      expect(response.status, await response.clone().text()).toBe(200);
      const sent = await waitForFrames<SessionRespondToQuestion>(
        arranged.wire,
        "sessionRespondToQuestion",
        1,
      );
      expect(sent[0]).toMatchObject({ sessionId: session.id, requestId: REQUEST_ID, answers });
    });
  });

  it("accepts a single-select answer given as a list of one", async () => {
    await withFleet(async (arranged) => {
      const session = await startQuestionSession(arranged);

      const response = await respondToQuestion(arranged, session.id, {
        requestId: REQUEST_ID,
        answers: { Storage: ["localStorage"], Features: ["Sync"] },
      });

      expect(response.status, await response.clone().text()).toBe(200);
      const sent = await waitForFrames<SessionRespondToQuestion>(
        arranged.wire,
        "sessionRespondToQuestion",
        1,
      );
      expect(sent).toHaveLength(1);
      // Whether the runner gets the one answer as a string or as a list of
      // one, it is the answer the user chose.
      expect([sent[0]!.answers["Storage"]].flat()).toEqual(["localStorage"]);
    });
  });

  it("refuses with the runner's message when the harness does not accept the answer, and leaves the question open", async () => {
    await withFleet(async (arranged) => {
      const session = await startQuestionSession(arranged);
      arranged.wire.answeringQuestions(() => ({
        ok: false,
        message: "the agent is not waiting on that question any more",
      }));

      const response = await respondToQuestion(arranged, session.id, {
        requestId: REQUEST_ID,
        answers: ANSWERS,
      });

      expect(response.status, await response.clone().text()).toBe(409);
      expect(await response.clone().text()).toContain(
        "the agent is not waiting on that question any more",
      );
      // The Request is still open, so this refusal does not say it is closed.
      expect(await readRefusalDetails(response)).toBeUndefined();
      expect((await parseRefusal(response)).code).toBe("invalid_state");
      expect((await readSession(arranged, session.id)).openRequests).toEqual(session.openRequests);
    });
  });

  it("says it is not known whether the agent got the answer when the runner reports nothing in time", async () => {
    await withFleet(
      async (arranged) => {
        const session = await startQuestionSession(arranged);
        arranged.wire.answeringQuestions(() => undefined);

        const response = await respondToQuestion(arranged, session.id, {
          requestId: REQUEST_ID,
          answers: ANSWERS,
        });

        expect(response.status, await response.clone().text()).toBe(409);
        expect(await response.clone().text()).toContain("not known whether the agent got it");
        expect((await parseRefusal(response)).code).toBe("invalid_state");
        expect((await readSession(arranged, session.id)).openRequests).toEqual(
          session.openRequests,
        );
      },
      { inputDeadline: EXPIRING_INPUT_DEADLINE },
    );
  });

  it("refuses a second answer to a question while the first is on its way, and takes a new one once the first has settled", async () => {
    await withFleet(async (arranged) => {
      const session = await startQuestionSession(arranged);
      arranged.wire.answeringQuestions(() => undefined);
      const body = { requestId: REQUEST_ID, answers: ANSWERS };

      const first = respondToQuestion(arranged, session.id, body);
      const [firstFrame] = await waitForFrames<SessionRespondToQuestion>(
        arranged.wire,
        "sessionRespondToQuestion",
        1,
      );
      const second = await respondToQuestion(arranged, session.id, body);

      expect(second.status, await second.clone().text()).toBe(409);
      expect(await second.clone().text()).toContain("already on its way");
      expect((await parseRefusal(second)).code).toBe("invalid_state");
      expect(listFrames(arranged.wire, "sessionRespondToQuestion")).toHaveLength(1);
      expect(await arranged.harness.audit("session.answered")).toHaveLength(1);

      arranged.wire.send({
        _tag: "sessionRespondToQuestionResult",
        answerId: firstFrame!.answerId,
        ok: true,
      });
      expect((await first).status).toBe(200);

      arranged.wire.answeringQuestions(() => ({ ok: true }));
      const third = await respondToQuestion(arranged, session.id, body);
      expect(third.status, await third.clone().text()).toBe(200);
      const frames = listFrames<SessionRespondToQuestion>(
        arranged.wire,
        "sessionRespondToQuestion",
      );
      expect(frames).toHaveLength(2);
      expect(frames[1]?.answerId).not.toBe(firstFrame!.answerId);
    });
  });

  it("does not settle a new answer with the late result of an earlier attempt", async () => {
    await withFleet(
      async (arranged) => {
        const session = await startQuestionSession(arranged);
        arranged.wire.answeringQuestions(() => undefined);
        const body = { requestId: REQUEST_ID, answers: ANSWERS };

        // The first attempt gets no result, so it fails at the deadline.
        const expired = await respondToQuestion(arranged, session.id, body);
        expect(expired.status).toBe(409);
        const [earlier] = await waitForFrames<SessionRespondToQuestion>(
          arranged.wire,
          "sessionRespondToQuestion",
          1,
        );

        const retry = respondToQuestion(arranged, session.id, body);
        const [, later] = await waitForFrames<SessionRespondToQuestion>(
          arranged.wire,
          "sessionRespondToQuestion",
          2,
        );
        arranged.wire.send({
          _tag: "sessionRespondToQuestionResult",
          answerId: earlier!.answerId,
          ok: true,
        });
        const settled = await Promise.race([retry, delay(100).then(() => "pending" as const)]);
        expect(settled).toBe("pending");

        arranged.wire.send({
          _tag: "sessionRespondToQuestionResult",
          answerId: later!.answerId,
          ok: true,
        });
        expect((await retry).status).toBe(200);
      },
      { inputDeadline: Duration.millis(800) },
    );
  });

  it("keeps an async question open when its agent's turn ends, until a request.resolved closes it", async () => {
    await withFleet(async (arranged) => {
      const session = await startQuestionSession(arranged, true);

      reportEvent(arranged.wire, 4, {
        eventId: crypto.randomUUID(),
        sessionId: session.id,
        at,
        _tag: "turn.completed",
        turnId: "t1",
        state: "completed",
      });
      const idle = await waitForSession(arranged, session.id, (one) => one.status === "idle");
      expect(idle.openRequests).toMatchObject([{ requestId: REQUEST_ID, async: true }]);

      reportEvent(arranged.wire, 5, {
        eventId: crypto.randomUUID(),
        sessionId: session.id,
        at,
        _tag: "request.resolved",
        requestId: REQUEST_ID,
        answers: ANSWERS,
      });
      await waitForSession(arranged, session.id, (one) => one.openRequests.length === 0);
    });
  });

  it("closes a blocking question when its agent's turn ends", async () => {
    await withFleet(async (arranged) => {
      const session = await startQuestionSession(arranged);

      reportEvent(arranged.wire, 4, {
        eventId: crypto.randomUUID(),
        sessionId: session.id,
        at,
        _tag: "turn.completed",
        turnId: "t1",
        state: "interrupted",
      });
      await waitForSession(arranged, session.id, (one) => one.openRequests.length === 0);
    });
  });

  it("ignores a late completion of an earlier turn, and ends the newer turn only when it completes", async () => {
    await withFleet(async (arranged) => {
      const session = await startSession(arranged, "hello");
      const queued = await sendInput(arranged, session.id, { text: "two" });
      expect(await queued.json()).toMatchObject({ result: "queued" });
      const base = { sessionId: session.id, at };
      reportEvent(arranged.wire, 2, {
        ...base,
        eventId: crypto.randomUUID(),
        _tag: "turn.started",
        turnId: "t1",
      });
      reportEvent(arranged.wire, 3, {
        ...base,
        eventId: crypto.randomUUID(),
        _tag: "turn.started",
        turnId: "t2",
      });
      reportEvent(arranged.wire, 4, {
        ...base,
        eventId: crypto.randomUUID(),
        _tag: "request.opened",
        request: {
          requestId: REQUEST_ID,
          itemId: "i1",
          kind: "command_approval",
          decisions: DECISIONS,
          detail: { command: "ls -la" },
        },
      });
      await waitForSession(arranged, session.id, (one) => one.openRequests.length === 1);

      // Codex can report the end of t1 after t2 has started.
      reportEvent(arranged.wire, 5, {
        ...base,
        eventId: crypto.randomUUID(),
        _tag: "turn.completed",
        turnId: "t1",
        state: "completed",
      });
      await waitUntil("stored the late turn.completed", async () => {
        const rows = await readStreamRows(arranged.harness, session.id);
        return rows.some((row) => row.tag === "turn.completed") ? true : undefined;
      });
      const stillRunning = await readSession(arranged, session.id);
      expect(stillRunning.status).toBe("busy");
      expect(stillRunning.openRequests.map((request) => request.requestId)).toEqual([REQUEST_ID]);
      expect(listInputFrames(arranged.wire)).toEqual([]);

      reportEvent(arranged.wire, 6, {
        ...base,
        eventId: crypto.randomUUID(),
        _tag: "turn.completed",
        turnId: "t2",
        state: "completed",
      });
      // The turn's end closes the Request and sends the queued input.
      await waitForSession(arranged, session.id, (one) => one.openRequests.length === 0);
      const sent = await waitForFrames<SessionInput>(arranged.wire, "sessionInput", 1);
      expect(sent.map((frame) => frame.input.text)).toEqual(["two"]);
    });
  });

  it("ends the session's turn when the turn.started of its next turn was never reported", async () => {
    await withFleet(async (arranged) => {
      const session = await startIdleSession(arranged, "hello");

      // The runner answers the input with `opened`, which makes the session
      // busy. Its `turn.started` is lost, so only the turn's end arrives.
      const sent = await sendInput(arranged, session.id, { text: "two" });
      expect(sent.status, await sent.clone().text()).toBe(200);
      await waitForSession(arranged, session.id, (one) => one.status === "busy");
      reportTurnCompleted(arranged, session.id, 5);

      await waitForSession(arranged, session.id, (one) => one.status === "idle");
    });
  });

  /**
   * Each case has exactly one thing wrong with it, so the refusal names only
   * that one field.
   */
  it.each([
    {
      title: "a decision to a question",
      park: startQuestionSession,
      respond: respondToApprovalRequest,
      body: { requestId: REQUEST_ID, decision: "deny" },
      path: ["decision"],
      message:
        "that request is a question, which takes answers and no decision; answer it with " +
        "session.respondToQuestion, or stop the turn with session.interrupt",
    },
    {
      title: "answers to an approval",
      park: startParkedSession,
      respond: respondToQuestion,
      body: { requestId: REQUEST_ID, answers: ANSWERS },
      path: ["answers"],
      message:
        "that request is an approval, which takes a decision and no answers; decide it with " +
        "session.respondToApprovalRequest",
    },
    {
      title: "no answers",
      park: startQuestionSession,
      respond: respondToQuestion,
      body: { requestId: REQUEST_ID },
      path: ["answers"],
    },
    {
      title: "an answer to a header the request does not have",
      park: startQuestionSession,
      respond: respondToQuestion,
      body: { requestId: REQUEST_ID, answers: { ...ANSWERS, Colour: "red" } },
      path: ["answers", "Colour"],
    },
    {
      title: "a question left unanswered",
      park: startQuestionSession,
      respond: respondToQuestion,
      body: { requestId: REQUEST_ID, answers: { Storage: "localStorage" } },
      path: ["answers", "Features"],
    },
    {
      title: "two answers to a question that takes one",
      park: startQuestionSession,
      respond: respondToQuestion,
      body: {
        requestId: REQUEST_ID,
        answers: { Storage: ["localStorage", "IndexedDB"], Features: ["Sync"] },
      },
      path: ["answers", "Storage"],
    },
  ])("refuses $title, naming the field, and sends nothing", async (refused) => {
    await withFleet(async (arranged) => {
      const session = await refused.park(arranged);

      const response = await refused.respond(arranged, session.id, refused.body);

      const text = await response.clone().text();
      expect(response.status, text).toBe(400);
      const refusal = await parseRefusal(response);
      expect(refusal.code).toBe("validation");
      expect(refusal.paths).toEqual([refused.path]);
      // A request sent to the wrong operation is told which one to use.
      if ("message" in refused) expect(text).toContain(refused.message);
      await delay(250);
      expect(listResponseFrames(arranged.wire)).toEqual([]);
      expect(await arranged.harness.audit("session.responded")).toHaveLength(0);
      expect(await arranged.harness.audit("session.answered")).toHaveLength(0);
      // The request stays open as it was, so the user can still answer it
      // properly.
      expect((await readSession(arranged, session.id)).openRequests).toEqual(session.openRequests);
    });
  });

  it.each([
    { title: "an empty string", answers: { Storage: "", Features: ["Sync"] } },
    { title: "an empty list", answers: { Storage: "localStorage", Features: [] } },
  ])("refuses $title as an answer, under answers, and sends nothing", async ({ answers }) => {
    await withFleet(async (arranged) => {
      const session = await startQuestionSession(arranged);

      const response = await respondToQuestion(arranged, session.id, {
        requestId: REQUEST_ID,
        answers,
      });

      expect(response.status, await response.clone().text()).toBe(400);
      const refusal = await parseRefusal(response);
      expect(refusal.code).toBe("validation");
      expect(refusal.paths.length).toBeGreaterThan(0);
      for (const path of refusal.paths) expect(path[0]).toBe("answers");
      await delay(250);
      expect(listResponseFrames(arranged.wire)).toEqual([]);
    });
  });
});

/**
 * A decision or answers sent when the session is not waiting on that Request.
 * Both operations refuse it the same way: nothing reaches the runner and
 * nothing is audited. When the session is waiting on another Request, that
 * Request stays open as it was.
 */
describe("answering a Request the session is not waiting on", () => {
  const operations = [
    {
      title: "a decision",
      park: startParkedSession,
      respond: respondToApprovalRequest,
      body: { decision: "allow" },
      audit: "session.responded",
    },
    {
      title: "answers",
      park: startQuestionSession,
      respond: respondToQuestion,
      body: { answers: ANSWERS },
      audit: "session.answered",
    },
  ] as const;
  const situations = [
    {
      title: "a session with no open request",
      arrange: (arranged: Arranged) => startSession(arranged, "hello"),
    },
    {
      title: "a session that has exited",
      arrange: async (arranged: Arranged, park: (arranged: Arranged) => Promise<Session>) => {
        const session = await park(arranged);
        reportExited(arranged.wire, session.id, 4);
        return await waitForSession(arranged, session.id, (one) => one.status === "exited");
      },
    },
  ] as const;

  it.each(
    operations.flatMap((operation) =>
      situations.map(
        (situation) => [`${operation.title} for ${situation.title}`, operation, situation] as const,
      ),
    ),
  )("rejects %s, and sends the runner nothing", async (_title, operation, situation) => {
    await withFleet(async (arranged) => {
      const session = await situation.arrange(arranged, (one) => operation.park(one));

      const response = await operation.respond(arranged, session.id, {
        requestId: REQUEST_ID,
        ...operation.body,
      });

      expect(response.status, await response.clone().text()).toBe(409);
      expect(await readRefusalDetails(response)).toEqual({ reason: "request-closed" });
      expect((await parseRefusal(response)).code).toBe("invalid_state");
      await delay(250);
      expect(listResponseFrames(arranged.wire)).toEqual([]);
      expect(await arranged.harness.audit(operation.audit)).toHaveLength(0);
    });
  });

  it.each(operations)(
    "rejects $title for a request id that is not the open one, sends the runner nothing, and leaves the open request as it was",
    async (operation) => {
      await withFleet(async (arranged) => {
        const session = await operation.park(arranged);

        const response = await operation.respond(arranged, session.id, {
          requestId: "req-somebody-else",
          ...operation.body,
        });

        expect(response.status, await response.clone().text()).toBe(409);
        expect(await readRefusalDetails(response)).toEqual({ reason: "request-closed" });
        expect((await parseRefusal(response)).code).toBe("invalid_state");
        await delay(250);
        expect(listResponseFrames(arranged.wire)).toEqual([]);
        expect(await arranged.harness.audit(operation.audit)).toHaveLength(0);
        expect((await readSession(arranged, session.id)).openRequests).toMatchObject([
          { requestId: REQUEST_ID },
        ]);
      });
    },
  );
});

/**
 * The approval notification a request raises in the notification center. It
 * follows the request: raised when the session parks on it, resolved as
 * `decided` when the request is answered through the controller, and
 * withdrawn when the request stops waiting any other way.
 */
describe("session approval notifications", () => {
  it("raises one notification with the answers the request accepts when the session parks", async () => {
    await withFleet(async (arranged) => {
      const session = await startParkedSession(arranged);

      const notifications = await readApprovalNotifications(arranged, session.id);

      expect(notifications).toHaveLength(1);
      expect(notifications[0]).toMatchObject({
        title: "Run `ls -la`?",
        producer: { type: "core" },
        status: "open",
        subject: [
          { kind: "session", id: session.id },
          { kind: "request", sessionId: session.id, requestId: REQUEST_ID },
        ],
      });
      expect(
        notifications[0]?.actions.map((action) => [action.id, action.label, action.operation]),
      ).toEqual(
        [
          ["allow", "Allow", "allow"],
          ["allow-always", "Allow always", "allow_always"],
          ["deny", "Deny", "deny"],
          ["cancel", "Cancel", "cancel"],
        ].map(([id, label, decision]) => [
          id,
          label,
          {
            op: "session.respondToApprovalRequest",
            input: { sessionId: session.id, requestId: REQUEST_ID, decision },
          },
        ]),
      );
    });
  });

  it("resolves the notification as decided when the request is answered in the session view", async () => {
    await withFleet(async (arranged) => {
      const session = await startParkedSession(arranged);

      const response = await respondToApprovalRequest(arranged, session.id, {
        requestId: REQUEST_ID,
        decision: "allow_always",
      });
      expect(response.status, await response.clone().text()).toBe(200);

      // Resolved by the answer itself, before the runner reports anything.
      const [decided] = await readApprovalNotifications(arranged, session.id);
      expect(decided).toMatchObject({
        status: "resolved",
        resolution: { kind: "decided", actionId: "allow-always", actor: "user", origin: "web" },
      });

      // The runner's report that the request is resolved comes after the
      // answer, and leaves the notification as it was.
      reportEvent(arranged.wire, 4, {
        eventId: crypto.randomUUID(),
        sessionId: session.id,
        at,
        _tag: "request.resolved",
        requestId: REQUEST_ID,
        decision: "allow_always",
      });
      await waitForSession(arranged, session.id, (one) => one.openRequests.length === 0);
      expect(await readApprovalNotifications(arranged, session.id)).toEqual([decided]);
    });
  });

  it("refuses a second answer to a request, and sends the runner only the first", async () => {
    await withFleet(async (arranged) => {
      const session = await startParkedSession(arranged);
      const first = await respondToApprovalRequest(arranged, session.id, {
        requestId: REQUEST_ID,
        decision: "allow",
      });
      expect(first.status, await first.clone().text()).toBe(200);

      // The runner has not reported the request resolved yet, so the session
      // still shows it open.
      const second = await respondToApprovalRequest(arranged, session.id, {
        requestId: REQUEST_ID,
        decision: "deny",
      });

      expect(second.status, await second.clone().text()).toBe(409);
      expect(await readErrorBody(second)).toMatchObject({
        code: "invalid_state",
        message:
          "that request was already answered, so this answer was not sent; " +
          "read the session again to see whether it is waiting on a request now",
      });
      await delay(250);
      expect(listResponseFrames(arranged.wire)).toMatchObject([{ decision: "allow" }]);
      expect(await arranged.harness.audit("session.responded")).toHaveLength(1);
    });
  });

  it("refuses an answer after the user interrupted the turn, and sends the runner nothing", async () => {
    await withFleet(async (arranged) => {
      const session = await startParkedSession(arranged);
      const interrupted = await interruptSession(arranged, session.id);
      expect(interrupted.status, await interrupted.clone().text()).toBe(200);

      // The runner has not reported the turn's end yet, so the session still
      // shows the request open.
      const response = await respondToApprovalRequest(arranged, session.id, {
        requestId: REQUEST_ID,
        decision: "allow",
      });

      expect(response.status, await response.clone().text()).toBe(409);
      expect(await readErrorBody(response)).toMatchObject({
        code: "invalid_state",
        message:
          "that request no longer waits for an answer: the turn was interrupted, the session was stopped, " +
          "or the harness moved on, so this answer was not sent; " +
          "read the session again to see whether it is waiting on a request now",
      });
      await delay(250);
      expect(listResponseFrames(arranged.wire)).toEqual([]);
      expect(await arranged.harness.audit("session.responded")).toEqual([]);
    });
  });

  it("withdraws the notification when the harness settles the request without an answer", async () => {
    await withFleet(async (arranged) => {
      const session = await startParkedSession(arranged);

      reportEvent(arranged.wire, 4, {
        eventId: crypto.randomUUID(),
        sessionId: session.id,
        at,
        _tag: "request.resolved",
        requestId: REQUEST_ID,
        decision: "deny",
      });

      expect(
        (await waitForResolvedApprovalNotification(arranged, session.id)).resolution,
      ).toMatchObject({
        kind: "withdrawn",
        origin: "core",
        reason: "The harness settled the request without this answer.",
      });
    });
  });

  it("withdraws the notification when the turn ends", async () => {
    await withFleet(async (arranged) => {
      const session = await startParkedSession(arranged);

      reportEvent(arranged.wire, 4, {
        eventId: crypto.randomUUID(),
        sessionId: session.id,
        at,
        _tag: "turn.completed",
        turnId: "t1",
        state: "interrupted",
      });

      expect(
        (await waitForResolvedApprovalNotification(arranged, session.id)).resolution,
      ).toMatchObject({
        kind: "withdrawn",
        reason: "The turn ended before the request was answered.",
      });
    });
  });

  it("withdraws the notification when the session exits", async () => {
    await withFleet(async (arranged) => {
      const session = await startParkedSession(arranged);

      reportExited(arranged.wire, session.id, 4);

      expect(
        (await waitForResolvedApprovalNotification(arranged, session.id)).resolution,
      ).toMatchObject({
        kind: "withdrawn",
        reason: "The session ended before the request was answered.",
      });
    });
  });

  it("withdraws the notification when the runner no longer has the session", async () => {
    await withFleet(async (arranged) => {
      const session = await startParkedSession(arranged);
      arranged.wire.close();
      await waitForRunnerGone(arranged);
      const again = await arranged.reconnect();
      again.send({ _tag: "sessionsReport", sessions: [] });

      expect(
        (await waitForResolvedApprovalNotification(arranged, session.id)).resolution,
      ).toMatchObject({
        kind: "withdrawn",
        reason: "The session ended before the request was answered.",
      });
      // No harness is waiting on the request any more, so an answer to it
      // could never be delivered. The request is cleared when its session
      // ends.
      const gone = await waitForSession(arranged, session.id, (one) => one.status === "exited");
      expect(gone.openRequests).toEqual([]);
    });
  });

  it("raises no notification for a question", async () => {
    await withFleet(async (arranged) => {
      const session = await startSession(arranged, "hello");
      reportEvent(arranged.wire, 2, {
        eventId: crypto.randomUUID(),
        sessionId: session.id,
        at,
        _tag: "request.opened",
        request: {
          requestId: REQUEST_ID,
          itemId: "i1",
          kind: "question",
          detail: {
            questions: [
              { question: "Which one?", header: "Pick", options: [], multiSelect: false },
            ],
          },
        },
      });
      await waitForSession(arranged, session.id, (one) => one.openRequests.length > 0);

      expect(await readApprovalNotifications(arranged, session.id)).toEqual([]);
    });
  });
});

/**
 * Spawning into a workspace.
 *
 * A spawn names the project the thread belongs to and the workspace it wants:
 *
 * - the repo's main workspace;
 * - a new worktree of its own;
 * - an existing workspace.
 *
 * The session waits in `queued` while a runner creates the workspace. Git
 * terms such as branch belong to checkouts; a workspace is a kind and a list
 * of checkouts.
 */
type WorkspaceFrame = { readonly _tag: string } & Record<string, unknown>;

const listFramesTagged = (wire: Wire, tag: string): ReadonlyArray<WorkspaceFrame> =>
  (wire.frames as ReadonlyArray<WorkspaceFrame>).filter((frame) => frame._tag === tag);

const waitForFrameTagged = (wire: Wire, tag: string, index = 0): Promise<WorkspaceFrame> =>
  waitUntil(`sent ${String(index + 1)} ${tag} frames`, () => listFramesTagged(wire, tag)[index]);

interface CheckoutRow {
  readonly checkoutId?: string;
  readonly id?: string;
  readonly resourceId: string;
  readonly form: string;
  readonly subdirectory: string | null;
  readonly branch: string | null;
}

interface WorkspaceRow {
  readonly id: string;
  readonly runnerId: string;
  readonly kind: string;
  readonly status: string;
  readonly checkouts: ReadonlyArray<CheckoutRow>;
}

const makeProject = async (arranged: Arranged, name: string): Promise<string> => {
  const response = await post(arranged.harness.base, "/api/v1/projects", { name }, arranged.token);
  expect([200, 201], await response.clone().text()).toContain(response.status);
  return ((await response.json()) as { id: string }).id;
};

const makeRepo = async (
  arranged: Arranged,
  remote: string,
  projectIds?: ReadonlyArray<string>,
): Promise<string> => {
  const response = await post(
    arranged.harness.base,
    "/api/v1/resources",
    { kind: "repo", remote, ...(projectIds === undefined ? {} : { projectIds }) },
    arranged.token,
  );
  expect([200, 201], await response.clone().text()).toContain(response.status);
  return ((await response.json()) as { id: string }).id;
};

const readWorkspace = async (arranged: Arranged, id: string): Promise<WorkspaceRow> => {
  const response = await get(arranged.harness.base, `/api/v1/workspaces/${id}`, arranged.token);
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as WorkspaceRow;
};

/** Reads the session's project id, which is not in the contract's `Session` type yet. */
const readProjectId = (session: Session): string | null =>
  (session as unknown as { readonly projectId?: string | null }).projectId ?? null;

/** Reports the workspace as ready from the runner, so dispatch can start the session. */
const reportWorkspaceReady = (arranged: Arranged, workspace: WorkspaceRow): void =>
  arranged.wire.send({
    _tag: "workspaceReport",
    workspaceId: workspace.id,
    status: "ready",
    checkouts: workspace.checkouts.map((checkout) => ({
      checkoutId: checkout.checkoutId ?? checkout.id,
      branch: checkout.branch ?? "main",
      branches: ["main"],
      defaultBranch: "main",
    })),
  } as never);

/**
 * `session.respondToApprovalRequest`, `session.interrupt` and `session.stop` send their frame
 * once their transaction commits. `notification.act` runs them inside its own
 * transaction, so the frame has to wait for that commit, and must never be
 * sent when it rolls back.
 */
describe("a frame whose caller's transaction rolls back", () => {
  /** Runs `operation` as the user, in a transaction that then fails. */
  const runThenRollBack = (
    arranged: Arranged,
    operation: (live: Live["Service"]) => Effect.Effect<unknown, unknown>,
  ) =>
    arranged.harness.runWithLiveSessions(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const live = yield* Live;
        yield* withTransaction(
          sql,
          Effect.andThen(
            operation(live),
            Effect.fail("a later write in the caller's transaction failed"),
          ),
        );
      }),
    );

  it("sends no answer and records none, so the request can still be answered", async () => {
    await withFleet(async (arranged) => {
      const session = await startParkedSession(arranged);

      const exit = await runThenRollBack(arranged, (live) =>
        live.respondToApprovalRequest({ id: session.id, requestId: REQUEST_ID, decision: "allow" }),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      await delay(250);
      expect(listResponseFrames(arranged.wire)).toEqual([]);
      expect(await arranged.harness.audit("session.responded")).toEqual([]);
      const [notification] = await readApprovalNotifications(arranged, session.id);
      expect(notification?.status).toBe("open");

      const retried = await respondToApprovalRequest(arranged, session.id, {
        requestId: REQUEST_ID,
        decision: "allow",
      });
      expect(retried.status, await retried.clone().text()).toBe(200);
      await waitForFrames<SessionRespondToApprovalRequest>(
        arranged.wire,
        "sessionRespondToApprovalRequest",
        1,
      );
    });
  });

  it("sends no interrupt and records none", async () => {
    await withFleet(async (arranged) => {
      const session = await startSession(arranged, "hello");

      const exit = await runThenRollBack(arranged, (live) => live.interrupt({ id: session.id }));

      expect(Exit.isFailure(exit)).toBe(true);
      await delay(250);
      expect(listFrames<SessionInterruptFrame>(arranged.wire, "sessionInterrupt")).toEqual([]);
      expect(await arranged.harness.audit("session.interrupted")).toEqual([]);
    });
  });

  it("sends no stop and records none", async () => {
    await withFleet(async (arranged) => {
      const session = await startSession(arranged, "hello");

      const exit = await runThenRollBack(arranged, (live) => live.stop(session.id));

      expect(Exit.isFailure(exit)).toBe(true);
      await delay(250);
      expect(listFrames<SessionStopFrame>(arranged.wire, "sessionStop")).toEqual([]);
      expect(await arranged.harness.audit("session.stopped")).toEqual([]);
    });
  });
});

describe("session.spawn into a workspace", () => {
  it("gives a thread its own worktree of one repo, on a branch named after it", async () => {
    await withFleet(async (arranged) => {
      const hercule = await makeProject(arranged, "Hercule");
      const web = await makeRepo(arranged, "https://github.com/acme/web", [hercule]);

      const session = await spawnSessionOrFail(arranged, {
        prompt: "hello",
        projectId: hercule,
        workspace: { kind: "ephemeral", checkouts: [{ resourceId: web }] },
      });

      // The runner has not created it yet, so the session waits rather than starting.
      expect(session.status).toBe("queued");
      expect(session.workspaceId).not.toBeNull();
      expect(readProjectId(session)).toBe(hercule);
      expect(listFramesTagged(arranged.wire, "sessionStart")).toEqual([]);

      const workspace = await readWorkspace(arranged, String(session.workspaceId));
      expect(workspace.kind).toBe("ephemeral");
      expect(workspace.runnerId).toBe(arranged.runnerId);
      expect(workspace.checkouts).toHaveLength(1);
      expect(workspace.checkouts[0]).toMatchObject({
        resourceId: web,
        form: "worktree",
        subdirectory: null,
        branch: `hercule/thread-${session.id.slice(-8)}`,
      });

      const frame = await waitForFrameTagged(arranged.wire, "workspaceProvision");
      expect(frame["workspaceId"]).toBe(workspace.id);
      expect(frame["kind"]).toBe("ephemeral");

      // A workspace created by a spawn was created by the user, so the event
      // log records it, the same way `workspace.provision` does.
      const log = (await (
        await get(arranged.harness.base, "/api/v1/events", arranged.token)
      ).json()) as {
        items: ReadonlyArray<{
          kind: string;
          actor: string | null;
          payload: Record<string, unknown>;
        }>;
      };
      const made = log.items.filter((entry) => entry.kind === "workspace.created");
      expect(made).toHaveLength(1);
      expect(made[0]?.actor).toBe("user");
      expect(made[0]?.payload).toMatchObject({
        workspaceId: workspace.id,
        runnerId: arranged.runnerId,
        kind: "ephemeral",
        resourceIds: [web],
      });

      reportWorkspaceReady(arranged, workspace);
      const start = (await waitForFrames<SessionStart>(arranged.wire, "sessionStart", 1))[0]!;
      expect(start.sessionId).toBe(session.id);
      expect(start.spec.workspaceId).toBe(workspace.id);

      // Both are stored on the session the API returns afterwards.
      const read = await readSession(arranged, session.id);
      expect(read.workspaceId).toBe(workspace.id);
      expect(readProjectId(read)).toBe(hercule);
      const listed = (await listSessions(arranged)).find((one) => one.id === session.id);
      expect(listed?.workspaceId).toBe(workspace.id);
      expect(readProjectId(listed!)).toBe(hercule);
    });
  });

  it("puts each repo of a multi-repo workspace in a subdirectory of its own", async () => {
    await withFleet(async (arranged) => {
      const web = await makeRepo(arranged, "https://github.com/acme/web");
      const api = await makeRepo(arranged, "https://github.com/acme/api");

      const session = await spawnSessionOrFail(arranged, {
        prompt: "hello",
        workspace: {
          kind: "ephemeral",
          checkouts: [{ resourceId: web }, { resourceId: api, baseBranch: "develop" }],
        },
      });

      const workspace = await readWorkspace(arranged, String(session.workspaceId));
      const branch = `hercule/thread-${session.id.slice(-8)}`;
      expect(workspace.checkouts).toHaveLength(2);
      expect(workspace.checkouts.map((one) => one.subdirectory)).toEqual(["web", "api"]);
      expect(workspace.checkouts.map((one) => one.branch)).toEqual([branch, branch]);
    });
  });

  it("puts a repo whose name begins with a dot in its own subdirectory, like the others", async () => {
    await withFleet(async (arranged) => {
      // A real repository name, and a valid directory name: only `.`, `..` and
      // `.git` cannot be used as the directory.
      const meta = await makeRepo(arranged, "https://github.com/acme/.github");
      const web = await makeRepo(arranged, "https://github.com/acme/web");

      const session = await spawnSessionOrFail(arranged, {
        prompt: "hello",
        workspace: { kind: "ephemeral", checkouts: [{ resourceId: meta }, { resourceId: web }] },
      });

      const workspace = await readWorkspace(arranged, String(session.workspaceId));
      expect(workspace.checkouts.map((one) => one.subdirectory)).toEqual([".github", "web"]);
      // The runner receives the frame; it does not fail to encode.
      const frame = await waitForFrameTagged(arranged.wire, "workspaceProvision");
      expect(
        (frame["checkouts"] as ReadonlyArray<CheckoutRow>).map((one) => one.subdirectory),
      ).toEqual([".github", "web"]);
    });
  });

  it("creates a scratch workspace from an empty list of checkouts", async () => {
    await withFleet(async (arranged) => {
      const session = await spawnSessionOrFail(arranged, {
        prompt: "hello",
        workspace: { kind: "ephemeral", checkouts: [] },
      });

      const workspace = await readWorkspace(arranged, String(session.workspaceId));
      expect(workspace.kind).toBe("ephemeral");
      expect(workspace.checkouts).toEqual([]);
    });
  });

  it("refuses a Thread branch switch before creating a workspace or starting a session", async () => {
    await withFleet(async (arranged) => {
      const web = await makeRepo(arranged, "https://github.com/acme/web");
      const response = await post(
        arranged.harness.base,
        "/api/v1/sessions",
        { prompt: "hello", workspace: { kind: "primary", resourceId: web, branch: "feature/x" } },
        arranged.token,
      );
      expect(response.status).toBe(400);
      expect(await response.text()).toMatch(/branch.*unchanged/i);
      expect(listFramesTagged(arranged.wire, "workspaceProvision")).toHaveLength(0);
      expect(listFramesTagged(arranged.wire, "sessionStart")).toHaveLength(0);
    });
  });

  it("creates a primary workspace when the runner has none, and reuses the one it has", async () => {
    await withFleet(async (arranged) => {
      const web = await makeRepo(arranged, "https://github.com/acme/web");

      const first = await spawnSessionOrFail(arranged, {
        prompt: "hello",
        workspace: { kind: "primary", resourceId: web },
      });
      const workspace = await readWorkspace(arranged, String(first.workspaceId));
      expect(workspace.kind).toBe("primary");

      const frame = await waitForFrameTagged(arranged.wire, "workspaceProvision");
      expect(frame["kind"]).toBe("primary");
      const checkouts = frame["checkouts"] as ReadonlyArray<Record<string, unknown>>;
      // Cloned new: a spawn never adopts an existing folder in place.
      expect(checkouts[0]?.["path"] ?? null).toBeNull();

      reportWorkspaceReady(arranged, workspace);
      await waitForSession(arranged, first.id, (one) => one.status !== "queued");

      // The second thread in the same repo on the same runner shares it, and
      // sends the runner no new provision request.
      const second = await spawnSessionOrFail(arranged, {
        prompt: "again",
        workspace: { kind: "primary", resourceId: web },
      });
      expect(second.workspaceId).toBe(workspace.id);

      const start = (await waitForFrames<SessionStart>(arranged.wire, "sessionStart", 2))[1]!;
      expect(start.sessionId).toBe(second.id);
      // Counted after the second start frame arrived: any frame the second
      // spawn sent to the runner would have arrived before it.
      expect(listFramesTagged(arranged.wire, "workspaceProvision")).toHaveLength(1);
      expect(start.checkoutBranch).toBeUndefined();
    });
  });

  it("preserves a shared checkout's branch on both Thread start and resume", async () => {
    await withFleet(async (arranged) => {
      const web = await makeRepo(arranged, "https://github.com/acme/web");
      const session = await spawnSessionOrFail(arranged, {
        prompt: "hello",
        workspace: { kind: "primary", resourceId: web },
      });
      const workspace = await readWorkspace(arranged, String(session.workspaceId));
      reportWorkspaceReady(arranged, workspace);

      const first = (await waitForFrames<SessionStart>(arranged.wire, "sessionStart", 1))[0]!;
      expect(first.checkoutBranch).toBeUndefined();

      reportEvent(arranged.wire, 1, {
        eventId: crypto.randomUUID(),
        sessionId: session.id,
        at,
        _tag: "session.started",
      });
      await waitForSession(arranged, session.id, (one) => one.status === "busy");
      await endSession(arranged, session, 2);

      const response = await sendInput(arranged, session.id, { text: "still there?" });
      expect(response.status, await response.clone().text()).toBe(200);

      const again = (await waitForFrames<SessionStart>(arranged.wire, "sessionStart", 2))[1]!;
      expect(again.sessionId).toBe(session.id);
      expect(again.spec.continue).toEqual({ nativeSessionId: "native-1", mode: "resume" });
      expect(again.checkoutBranch).toBeUndefined();
    });
  });

  it("places a thread joining an existing workspace on that workspace's runner, and rejects another runner", async () => {
    await withFleet(async (arranged) => {
      const other = await arranged.enlist();
      const web = await makeRepo(arranged, "https://github.com/acme/web");
      const first = await spawnSessionOrFail(arranged, {
        prompt: "hello",
        workspace: { kind: "ephemeral", checkouts: [{ resourceId: web }] },
      });
      const workspace = await readWorkspace(arranged, String(first.workspaceId));

      // Still provisioning: a thread may not join a workspace that is not ready.
      const early = await spawnSession(arranged, {
        prompt: "join",
        workspace: { kind: "existing", workspaceId: workspace.id },
      });
      expect((await parseRefusal(early)).code).toBe("invalid_state");

      reportWorkspaceReady(arranged, workspace);
      await waitForSession(arranged, first.id, (one) => one.status !== "queued");

      const clash = await spawnSession(arranged, {
        prompt: "join",
        workspace: { kind: "existing", workspaceId: workspace.id },
        runnerId: other.runnerId,
      });
      expect((await parseRefusal(clash)).code).toBe("validation");

      const joined = await spawnSessionOrFail(arranged, {
        prompt: "join",
        workspace: { kind: "existing", workspaceId: workspace.id },
      });
      expect(joined.workspaceId).toBe(workspace.id);
      expect(joined.runnerId).toBe(workspace.runnerId);
    });
  });

  it("rejects a project the repo does not belong to", async () => {
    await withFleet(async (arranged) => {
      const hercule = await makeProject(arranged, "Hercule");
      const side = await makeProject(arranged, "Side");
      const web = await makeRepo(arranged, "https://github.com/acme/web", [hercule]);

      const response = await spawnSession(arranged, {
        prompt: "hello",
        projectId: side,
        workspace: { kind: "ephemeral", checkouts: [{ resourceId: web }] },
      });
      expect((await parseRefusal(response)).code).toBe("validation");
      expect(await listSessions(arranged)).toEqual([]);
    });
  });

  /**
   * Joining a workspace is not a way around the project's repo list. An
   * existing workspace is still a set of repos. A thread in one project must
   * not reach a repo of another project, even if somebody else already
   * created a workspace that holds that repo.
   */
  it("rejects joining an existing workspace whose repos are not in the project", async () => {
    await withFleet(async (arranged) => {
      const hercule = await makeProject(arranged, "Hercule");
      const side = await makeProject(arranged, "Side");
      const web = await makeRepo(arranged, "https://github.com/acme/web", [hercule]);
      const first = await spawnSessionOrFail(arranged, {
        prompt: "hello",
        projectId: hercule,
        workspace: { kind: "ephemeral", checkouts: [{ resourceId: web }] },
      });
      const workspace = await readWorkspace(arranged, String(first.workspaceId));
      reportWorkspaceReady(arranged, workspace);
      await waitForSession(arranged, first.id, (one) => one.status !== "queued");

      const response = await spawnSession(arranged, {
        prompt: "again",
        projectId: side,
        workspace: { kind: "existing", workspaceId: workspace.id },
      });
      expect((await parseRefusal(response)).code).toBe("validation");

      // The same workspace can still be joined from its own project.
      const joined = await spawnSessionOrFail(arranged, {
        prompt: "again",
        projectId: hercule,
        workspace: { kind: "existing", workspaceId: workspace.id },
      });
      expect(joined.workspaceId).toBe(workspace.id);
    });
  });

  /**
   * A fork inherits its parent's workspace and project, and `openFor` checks
   * that the repos in that workspace belong to that project, as for any other
   * spawn. So a repo that has left the project since then stops the fork, with
   * the same error a new spawn would get. That is intended: the project's repo
   * list decides which repos a thread may reach, and a fork is a new thread.
   */
  it("rejects a fork whose parent's repo has left the project", async () => {
    await withFleet(async (arranged) => {
      const hercule = await makeProject(arranged, "Hercule");
      const web = await makeRepo(arranged, "https://github.com/acme/web", [hercule]);
      const parent = await spawnSessionOrFail(arranged, {
        prompt: "hello",
        projectId: hercule,
        workspace: { kind: "ephemeral", checkouts: [{ resourceId: web }] },
      });
      const workspace = await readWorkspace(arranged, String(parent.workspaceId));
      reportWorkspaceReady(arranged, workspace);
      await waitForSession(arranged, parent.id, (one) => one.status !== "queued");
      reportEvent(arranged.wire, 1, {
        eventId: crypto.randomUUID(),
        sessionId: parent.id,
        at,
        _tag: "session.started",
      });
      await waitForSession(arranged, parent.id, (one) => one.status === "busy");
      await endSession(arranged, parent, 2);

      // The repo no longer belongs to any project.
      const moved = await send("PATCH", arranged.harness.base, `/api/v1/resources/${web}`, {
        body: { projectIds: [] },
        token: arranged.token,
      });
      expect(moved.status, await moved.clone().text()).toBe(200);

      const response = await continueSession(arranged, parent.id, {
        mode: "fork",
        prompt: "branch off",
      });
      expect((await parseRefusal(response)).code).toBe("validation");
    });
  });

  it("ends the session when the runner could not create its workspace", async () => {
    await withFleet(async (arranged) => {
      const web = await makeRepo(arranged, "https://github.com/acme/web");
      const session = await spawnSessionOrFail(arranged, {
        prompt: "hello",
        workspace: { kind: "ephemeral", checkouts: [{ resourceId: web }] },
      });
      const workspaceId = String(session.workspaceId);
      await waitForFrameTagged(arranged.wire, "workspaceProvision");

      arranged.wire.send({
        _tag: "workspaceReport",
        workspaceId,
        status: "failed",
        message: "fatal: could not read from remote repository",
      } as never);

      await waitForSession(arranged, session.id, (one) => one.status === "exited");
      const stream = await readStreamRows(arranged.harness, session.id);
      const exit = stream.find((row) => row.tag === "session.exited");
      expect(exit, "the session never reported an exit").toBeDefined();
      expect(exit!.event).toContain("workspace_failed");
      expect(exit!.event).toContain("could not read from remote repository");
      // The session never started, so the runner never got a start frame.
      expect(listFramesTagged(arranged.wire, "sessionStart")).toEqual([]);
    });
  });

  it("leaves a running session alone when its ready workspace is observed unavailable", async () => {
    await withFleet(async (arranged) => {
      const web = await makeRepo(arranged, "https://github.com/acme/web");
      const session = await spawnSessionOrFail(arranged, {
        prompt: "hello",
        workspace: { kind: "ephemeral", checkouts: [{ resourceId: web }] },
      });
      const workspaceId = String(session.workspaceId);
      reportWorkspaceReady(arranged, await readWorkspace(arranged, workspaceId));
      // The start frame has really reached the runner.
      await waitForFrames<SessionStart>(arranged.wire, "sessionStart", 1);
      reportEvent(arranged.wire, 1, {
        eventId: crypto.randomUUID(),
        sessionId: session.id,
        at,
        _tag: "session.started",
      });
      await waitForSession(arranged, session.id, (one) => one.status === "busy");

      // The runner's own observation finds the checkout gone. The harness is
      // still running on the runner, so only its exit report may end the session.
      arranged.wire.send({
        _tag: "workspaceReport",
        workspaceId,
        status: "failed",
        observedAt: new Date().toISOString(),
        message: "The selected checkout is missing.",
      } as never);
      await waitUntil("workspace reads failed", async () => {
        const workspace = await readWorkspace(arranged, workspaceId);
        return workspace.status === "failed" ? workspace : undefined;
      });

      expect((await readSession(arranged, session.id)).status).toBe("busy");
      const stream = await readStreamRows(arranged.harness, session.id);
      expect(stream.map((row) => row.tag)).not.toContain("session.exited");

      // The user can still stop it: the runner gets the stop and reports the exit.
      const response = await stopSession(arranged, session.id);
      expect(response.status, await response.clone().text()).toBe(200);
      const sent = await waitForFrames<SessionStopFrame>(arranged.wire, "sessionStop", 1);
      expect(sent[0]!.sessionId).toBe(session.id);
      reportExited(arranged.wire, session.id, 2);
      await waitForSession(arranged, session.id, (one) => one.status === "exited");
    });
  });

  it("creates a new primary workspace when the runner failed to create the last one, rather than joining it", async () => {
    await withFleet(async (arranged) => {
      const web = await makeRepo(arranged, "https://github.com/acme/web");
      const first = await spawnSessionOrFail(arranged, {
        prompt: "hello",
        workspace: { kind: "primary", resourceId: web },
      });
      const failed = String(first.workspaceId);
      await waitForFrameTagged(arranged.wire, "workspaceProvision");
      arranged.wire.send({
        _tag: "workspaceReport",
        workspaceId: failed,
        status: "failed",
        message: "fatal: could not read from remote repository",
      } as never);
      await waitForSession(arranged, first.id, (one) => one.status === "exited");

      // The next thread in that repo asks the runner again, rather than
      // joining a workspace that was never created and waiting forever.
      const second = await spawnSessionOrFail(arranged, {
        prompt: "again",
        workspace: { kind: "primary", resourceId: web },
      });
      expect(second.workspaceId).not.toBe(failed);
      // The frame is sent after the spawn's transaction commits, so the test
      // waits for the second frame before counting.
      const frame = await waitForFrameTagged(arranged.wire, "workspaceProvision", 1);
      expect(frame["workspaceId"]).toBe(second.workspaceId);
      expect(listFramesTagged(arranged.wire, "workspaceProvision")).toHaveLength(2);
    });
  });

  it("rejects one repo named twice, and two repos that would share a directory", async () => {
    await withFleet(async (arranged) => {
      const web = await makeRepo(arranged, "https://github.com/acme/web");
      const fork = await makeRepo(arranged, "https://github.com/other/web");

      const twice = await spawnSession(arranged, {
        prompt: "hello",
        workspace: { kind: "ephemeral", checkouts: [{ resourceId: web }, { resourceId: web }] },
      });
      expect((await parseRefusal(twice)).code).toBe("validation");

      const sameName = await spawnSession(arranged, {
        prompt: "hello",
        workspace: { kind: "ephemeral", checkouts: [{ resourceId: web }, { resourceId: fork }] },
      });
      expect((await parseRefusal(sameName)).code).toBe("validation");
      expect(await listSessions(arranged)).toEqual([]);
    });
  });

  it("rejects a project that does not exist, whatever else the spawn names", async () => {
    await withFleet(async (arranged) => {
      const response = await spawnSession(arranged, {
        prompt: "hello",
        projectId: "0199e0e7-9999-7000-8000-0000000000aa",
      });
      expect((await parseRefusal(response)).code).toBe("validation");
      expect(await listSessions(arranged)).toEqual([]);
    });
  });

  it("rejects resuming or forking a thread whose workspace has been disposed of", async () => {
    await withFleet(async (arranged) => {
      const web = await makeRepo(arranged, "https://github.com/acme/web");
      const session = await spawnSessionOrFail(arranged, {
        prompt: "hello",
        workspace: { kind: "ephemeral", checkouts: [{ resourceId: web }] },
      });
      const workspace = await readWorkspace(arranged, String(session.workspaceId));
      reportWorkspaceReady(arranged, workspace);
      await waitForFrames<SessionStart>(arranged.wire, "sessionStart", 1);
      reportEvent(arranged.wire, 1, {
        eventId: crypto.randomUUID(),
        sessionId: session.id,
        at,
        _tag: "session.started",
      });
      const running = await waitForSession(arranged, session.id, (one) => one.status === "busy");
      const ended = await endSession(arranged, running, 2);
      expect(ended.resumable).toBe(true);

      const disposed = await send(
        "DELETE",
        arranged.harness.base,
        `/api/v1/workspaces/${workspace.id}`,
        { token: arranged.token },
      );
      expect([200, 204], await disposed.clone().text()).toContain(disposed.status);

      // The transcript is still on the runner, but the files the thread worked
      // on are gone, so there is nowhere to continue it.
      const read = await readSession(arranged, session.id);
      expect(read.resumable).toBe(false);

      const resumed = await post(
        arranged.harness.base,
        `/api/v1/sessions/${session.id}/input`,
        { text: "carry on" },
        arranged.token,
      );
      const refusedResume = await resumed.clone().text();
      expect((await parseRefusal(resumed)).code).toBe("invalid_state");
      expect(refusedResume).toContain("workspace");

      const forked = await continueSession(arranged, session.id, {
        mode: "fork",
        prompt: "carry on",
      });
      const refusedFork = await forked.clone().text();
      expect((await parseRefusal(forked)).code).toBe("invalid_state");
      expect(refusedFork).toContain("workspace");
    });
  });

  it("keeps the workspace and the project when a thread is forked", async () => {
    await withFleet(async (arranged) => {
      const hercule = await makeProject(arranged, "Hercule");
      const web = await makeRepo(arranged, "https://github.com/acme/web", [hercule]);
      const parent = await spawnSessionOrFail(arranged, {
        prompt: "hello",
        projectId: hercule,
        workspace: { kind: "ephemeral", checkouts: [{ resourceId: web }] },
      });
      const workspace = await readWorkspace(arranged, String(parent.workspaceId));
      reportWorkspaceReady(arranged, workspace);
      await waitForFrames<SessionStart>(arranged.wire, "sessionStart", 1);
      reportEvent(arranged.wire, 1, {
        eventId: crypto.randomUUID(),
        sessionId: parent.id,
        at,
        _tag: "session.started",
      });
      const running = await waitForSession(arranged, parent.id, (one) => one.status === "busy");
      const ended = await endSession(arranged, running, 2);

      const response = await continueSession(arranged, ended.id, {
        mode: "fork",
        prompt: "carry on",
      });
      expect(response.status, await response.clone().text()).toBe(200);
      const fork = (await response.json()) as Session;
      expect(fork.id).not.toBe(ended.id);
      expect(fork.workspaceId).toBe(workspace.id);
      expect(readProjectId(fork)).toBe(hercule);
    });
  });
});

/** Marks sessions Done over HTTP, as the user unless a token is given. */
const markDone = (
  arranged: Arranged,
  ids: ReadonlyArray<string>,
  token = arranged.token,
): Promise<Response> =>
  send("POST", arranged.harness.base, "/api/v1/sessions/mark-done", {
    token,
    body: { sessionIds: ids },
  });

/** Reopens sessions over HTTP, as the user. */
const reopen = (arranged: Arranged, ids: ReadonlyArray<string>): Promise<Response> =>
  send("POST", arranged.harness.base, "/api/v1/sessions/reopen", {
    token: arranged.token,
    body: { sessionIds: ids },
  });

/** Returns the sessions in a 200 response, and fails the test on any other status. */
const readSessionsResponse = async (response: Response): Promise<ReadonlyArray<Session>> => {
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as ReadonlyArray<Session>;
};

/** Returns the one session in a 200 response to a list of one id. */
const readSessionResponse = async (response: Response): Promise<Session> => {
  const sessions = await readSessionsResponse(response);
  expect(sessions).toHaveLength(1);
  return sessions[0]!;
};

describe("session.markDone and session.reopen", () => {
  it("marks a Thread Done as the user and reopens it, with an audit entry for each", async () => {
    await withFleet(async (arranged) => {
      const thread = await startIdleSession(arranged, "hello");

      const marked = await readSessionResponse(await markDone(arranged, [thread.id]));
      expect(marked.done?.by).toBe("user");
      expect(typeof marked.done?.at).toBe("string");
      expect("reopenedAt" in marked).toBe(false);

      const reopened = await readSessionResponse(await reopen(arranged, [thread.id]));
      expect("done" in reopened).toBe(false);
      expect(typeof reopened.reopenedAt).toBe("string");
      expect(await readSession(arranged, thread.id)).toEqual(reopened);

      const markedEntries = await arranged.harness.audit("session.markedDone");
      const reopenedEntries = await arranged.harness.audit("session.reopened");
      expect(markedEntries.map((one) => [one.actor, one.payload])).toEqual([
        ["user", { sessionId: thread.id }],
      ]);
      expect(reopenedEntries.map((one) => [one.actor, one.payload])).toEqual([
        ["user", { sessionId: thread.id }],
      ]);
    });
  });

  it("changes nothing when a Thread is marked Done twice or reopened while not Done", async () => {
    await withFleet(async (arranged) => {
      const thread = await startIdleSession(arranged, "hello");

      const neverDone = await readSessionResponse(await reopen(arranged, [thread.id]));
      expect("reopenedAt" in neverDone).toBe(false);

      const first = await readSessionResponse(await markDone(arranged, [thread.id]));
      const second = await readSessionResponse(await markDone(arranged, [thread.id]));
      expect(second.done).toEqual(first.done);

      const reopened = await readSessionResponse(await reopen(arranged, [thread.id]));
      const again = await readSessionResponse(await reopen(arranged, [thread.id]));
      expect(again.reopenedAt).toBe(reopened.reopenedAt);

      expect(await arranged.harness.audit("session.markedDone")).toHaveLength(1);
      expect(await arranged.harness.audit("session.reopened")).toHaveLength(1);
    });
  });

  it("lists sessions by whether they are Done, and refuses a filter that can match nothing", async () => {
    await withFleet(async (arranged) => {
      const done = await startIdleSession(arranged, "finished");
      const open = await spawnSessionOrFail(arranged, { prompt: "still going" });
      await readSessionResponse(await markDone(arranged, [done.id]));

      const listIds = async (query: string): Promise<ReadonlyArray<string>> => {
        const response = await get(
          arranged.harness.base,
          `/api/v1/sessions?${query}`,
          arranged.token,
        );
        expect(response.status, await response.clone().text()).toBe(200);
        return ((await response.json()) as { items: ReadonlyArray<Session> }).items.map(
          (one) => one.id,
        );
      };
      expect(await listIds("done=true")).toEqual([done.id]);
      expect(await listIds("done=false")).toEqual([open.id]);

      // Each of these filters matches only sessions spawned from an Agent.
      const someId = "01890a5d-ac96-774b-bcce-b302099a8057";
      for (const filter of [
        "kind=agent",
        "kind=run&kind=assistant",
        `agentId=${someId}`,
        `runId=${someId}`,
        // Several runs, as repeated keys.
        `runId=${someId}&runId=01890a5d-ac96-774b-bcce-b302099a8058`,
        `conversationId=${someId}`,
      ]) {
        const contradictory = await get(
          arranged.harness.base,
          `/api/v1/sessions?done=true&${filter}`,
          arranged.token,
        );
        expect(contradictory.status, filter).toBe(400);
        expect(await parseRefusal(contradictory), filter).toEqual({
          code: "validation",
          paths: [["done"]],
        });
      }
    });
  });

  /** Spawns a session from a new Agent, which is never a Thread. */
  const spawnAgentSession = async (arranged: Arranged): Promise<Session> => {
    const worker = await readProfileNamed(arranged, "worker");
    const created = await post(
      arranged.harness.base,
      "/api/v1/agents",
      {
        name: "assessor",
        systemPrompt: "You assess tasks.",
        providerAccountId: findProviderAccountId(arranged, "harnesses/full"),
        permissionProfileId: worker.id,
      },
      arranged.token,
    );
    expect(created.status, await created.clone().text()).toBe(200);
    const agent = (await created.json()) as { readonly id: string };
    return spawnSessionOrFail(arranged, { agentId: agent.id, prompt: "assess" });
  };

  it("moves a list of Threads in one call, in the order given, with one audit entry for each", async () => {
    await withFleet(async (arranged) => {
      const first = await startIdleSession(arranged, "one");
      const second = await startIdleSession(arranged, "two");
      const ids = [second.id, first.id];

      const marked = await readSessionsResponse(await markDone(arranged, ids));
      expect(marked.map((one) => one.id)).toEqual(ids);
      // One call is one moment: every Thread has the same time.
      expect(new Set(marked.map((one) => one.done?.at)).size).toBe(1);
      expect(marked.every((one) => one.done?.by === "user")).toBe(true);

      const reopened = await readSessionsResponse(await reopen(arranged, ids));
      expect(reopened.map((one) => one.id)).toEqual(ids);
      expect(reopened.every((one) => !("done" in one))).toBe(true);
      expect(new Set(reopened.map((one) => one.reopenedAt)).size).toBe(1);

      for (const kind of ["session.markedDone", "session.reopened"] as const) {
        const entries = await arranged.harness.audit(kind);
        expect(entries.map((one) => [one.actor, one.payload])).toEqual(
          expect.arrayContaining(ids.map((id) => ["user", { sessionId: id }])),
        );
        expect(entries).toHaveLength(ids.length);
      }
    });
  });

  it("leaves a Thread that is already Done as it was, and moves the rest of the list", async () => {
    await withFleet(async (arranged) => {
      const early = await startIdleSession(arranged, "early");
      const late = await startIdleSession(arranged, "late");
      const [alreadyDone] = await readSessionsResponse(await markDone(arranged, [early.id]));

      const marked = await readSessionsResponse(await markDone(arranged, [early.id, late.id]));

      expect(marked[0]?.done).toEqual(alreadyDone?.done);
      expect(marked[1]?.done?.by).toBe("user");
      expect(await arranged.harness.audit("session.markedDone")).toHaveLength(2);
    });
  });

  it("marks and reopens nothing when one id is not a Thread, or not a session", async () => {
    await withFleet(async (arranged) => {
      const thread = await startIdleSession(arranged, "hello");
      const agentSession = await spawnAgentSession(arranged);
      const unknown = "01890a5d-ac96-774b-bcce-b302099a8057";

      const notAThread = await markDone(arranged, [thread.id, agentSession.id]);
      expect(notAThread.status).toBe(409);
      const notAThreadBody = await readErrorBody(notAThread);
      expect(notAThreadBody.code).toBe("invalid_state");
      expect(notAThreadBody.message).toContain(agentSession.id);
      expect(notAThreadBody.message).not.toContain(thread.id);
      const notFound = await markDone(arranged, [thread.id, unknown]);
      expect(notFound.status).toBe(404);
      const notFoundBody = await readErrorBody(notFound);
      expect(notFoundBody.code).toBe("not_found");
      expect(notFoundBody.message).toContain(unknown);
      expect("done" in (await readSession(arranged, thread.id))).toBe(false);
      expect(await arranged.harness.audit("session.markedDone")).toHaveLength(0);

      // The same holds for a reopen: the Done Thread stays Done.
      await readSessionResponse(await markDone(arranged, [thread.id]));
      expect((await reopen(arranged, [thread.id, agentSession.id])).status).toBe(409);
      expect((await reopen(arranged, [thread.id, unknown])).status).toBe(404);
      expect("done" in (await readSession(arranged, thread.id))).toBe(true);
      expect(await arranged.harness.audit("session.reopened")).toHaveLength(0);
    });
  });

  it("lists sessions by one kind or several, and by when they were marked Done", async () => {
    await withFleet(async (arranged) => {
      const done = await startIdleSession(arranged, "finished");
      const open = await startIdleSession(arranged, "still going");
      const agentSession = await spawnAgentSession(arranged);
      const [marked] = await readSessionsResponse(await markDone(arranged, [done.id]));
      expect([open.kind, agentSession.kind]).toEqual(["thread", "agent"]);

      const listIds = async (query: string): Promise<ReadonlyArray<string>> => {
        const response = await get(
          arranged.harness.base,
          `/api/v1/sessions?${query}&sort=createdAt:asc`,
          arranged.token,
        );
        expect(response.status, await response.clone().text()).toBe(200);
        return ((await response.json()) as { items: ReadonlyArray<Session> }).items.map(
          (one) => one.id,
        );
      };
      expect(await listIds("kind=thread")).toEqual([done.id, open.id]);
      expect(await listIds("kind=agent")).toEqual([agentSession.id]);
      expect(await listIds("kind=agent&kind=thread")).toEqual([done.id, open.id, agentSession.id]);

      // A Thread marked Done after the cutoff, or at it, is kept; a cutoff after it drops the
      // Thread but keeps the rest.
      const doneAt = Date.parse(marked!.done!.at);
      const before = encodeURIComponent(new Date(doneAt - 1).toISOString());
      expect(await listIds(`doneSince=${before}`)).toEqual([done.id, open.id, agentSession.id]);
      const cutoff = encodeURIComponent(marked!.done!.at);
      expect(await listIds(`doneSince=${cutoff}`)).toEqual([done.id, open.id, agentSession.id]);
      const later = encodeURIComponent(new Date(doneAt + 1).toISOString());
      expect(await listIds(`doneSince=${later}`)).toEqual([open.id, agentSession.id]);
    });
  });

  it("lists the sessions of one workspace or of several", async () => {
    await withFleet(async (arranged) => {
      const web = await makeRepo(arranged, "https://github.com/acme/web");
      const spawnInNewWorkspace = (prompt: string) =>
        spawnSessionOrFail(arranged, {
          prompt,
          workspace: { kind: "ephemeral", checkouts: [{ resourceId: web }] },
        });
      const first = await spawnInNewWorkspace("first");
      const second = await spawnInNewWorkspace("second");
      const third = await spawnInNewWorkspace("third");
      expect(new Set([first, second, third].map((one) => one.workspaceId)).size).toBe(3);

      const listIds = async (query: string): Promise<ReadonlyArray<string>> => {
        const response = await get(
          arranged.harness.base,
          `/api/v1/sessions?${query}&sort=createdAt:asc`,
          arranged.token,
        );
        expect(response.status, await response.clone().text()).toBe(200);
        return ((await response.json()) as { items: ReadonlyArray<Session> }).items.map(
          (one) => one.id,
        );
      };
      expect(await listIds(`workspaceId=${first.workspaceId}`)).toEqual([first.id]);
      expect(
        await listIds(`workspaceId=${first.workspaceId}&workspaceId=${third.workspaceId}`),
      ).toEqual([first.id, third.id]);
    });
  });

  it("refuses the removed thread filter and says to ask for kind=thread", async () => {
    await withFleet(async (arranged) => {
      await startIdleSession(arranged, "hello");

      const response = await get(
        arranged.harness.base,
        "/api/v1/sessions?thread=true",
        arranged.token,
      );
      expect(response.status).toBe(400);
      const body = await readErrorBody(response);
      expect(body.code).toBe("validation");
      expect(JSON.stringify(body)).toContain("kind=thread");
    });
  });

  it("refuses a session spawned from an Agent and writes no audit entry", async () => {
    await withFleet(async (arranged) => {
      const session = await spawnAgentSession(arranged);

      const markRefusal = await readErrorBody(await markDone(arranged, [session.id]));
      const reopenRefusal = await readErrorBody(await reopen(arranged, [session.id]));
      expect(markRefusal.code).toBe("invalid_state");
      expect(markRefusal.message).toContain(session.id);
      expect(markRefusal.message).toContain("session.stop");
      // A session that can never be Done has nothing to reopen, so stopping
      // it is no answer to a reopen.
      expect(reopenRefusal.code).toBe("invalid_state");
      expect(reopenRefusal.message).toContain(session.id);
      expect(reopenRefusal.message).toContain("nothing to reopen");
      expect(reopenRefusal.message).not.toContain("session.stop");
      expect("done" in (await readSession(arranged, session.id))).toBe(false);
      expect(await arranged.harness.audit("session.markedDone")).toHaveLength(0);
      expect(await arranged.harness.audit("session.reopened")).toHaveLength(0);
    });
  });

  it("reopens a Done Thread when it receives input, and names the input in the audit entry", async () => {
    await withFleet(async (arranged) => {
      const thread = await startIdleSession(arranged, "hello");
      await readSessionResponse(await markDone(arranged, [thread.id]));

      const sent = await sendInput(arranged, thread.id, { text: "one more thing" });
      expect(sent.status, await sent.clone().text()).toBe(200);
      const { inputId } = (await sent.json()) as { inputId: string };

      const after = await readSession(arranged, thread.id);
      expect("done" in after).toBe(false);
      expect(typeof after.reopenedAt).toBe("string");
      const entries = await arranged.harness.audit("session.reopened");
      expect(entries.map((one) => [one.actor, one.payload])).toEqual([
        ["user", { sessionId: thread.id, inputId }],
      ]);
    });
  });

  it("requires session.steer, and stamps the session that marks a Thread Done", async () => {
    await withFleet(async (arranged) => {
      const thread = await startIdleSession(arranged, "hello");
      const reader = await spawnThreadWithGrants(arranged, "reader", ["session.read"]);
      const steerer = await spawnThreadWithGrants(arranged, "steerer", ["session.steer"]);

      const refused = await markDone(arranged, [thread.id], reader.token);
      expect(refused.status).toBe(403);
      expect(await readErrorBody(refused)).toMatchObject({
        code: "forbidden",
        grant: "session.steer",
      });

      const marked = await readSessionResponse(
        await markDone(arranged, [thread.id], steerer.token),
      );
      expect(marked.done?.by).toBe(`session:${steerer.session.id}`);
      const entries = await arranged.harness.audit("session.markedDone");
      expect(entries.map((one) => one.actor)).toEqual([`session:${steerer.session.id}`]);
    });
  });

  it("announces the session record topic when a Thread is marked Done", async () => {
    await withFleet(async (arranged) => {
      const thread = await startIdleSession(arranged, "hello");
      const ticket = await fetchTicket(arranged.harness.base, arranged.token);

      await onSocket(arranged.harness.base, (client) =>
        Effect.gen(function* () {
          yield* client.hello({ v: 1, ticket });
          const announced = yield* collectPushes(client, "session");
          yield* Effect.promise(() => waitForLiveToSettle());

          yield* Effect.promise(async () =>
            readSessionResponse(await markDone(arranged, [thread.id])),
          );

          const heard = yield* Effect.promise(() =>
            waitWithin(2000, () =>
              announced.received.some((message) =>
                (message as { ids?: ReadonlyArray<string> }).ids?.includes(thread.id),
              ),
            ),
          );
          expect(heard).toBe(true);
          yield* Fiber.interrupt(announced.fiber);
        }),
      );
    });
  });
});

/** Marks a session seen through a point over HTTP, as the user unless a token is given. */
const markSeen = (
  arranged: Arranged,
  id: string,
  seenThroughAt: string,
  token = arranged.token,
): Promise<Response> =>
  send("POST", arranged.harness.base, `/api/v1/sessions/${id}/seen`, {
    token,
    body: { seenThroughAt },
  });

/** Marks a session unread over HTTP, as the user unless a token is given. */
const markUnread = (arranged: Arranged, id: string, token = arranged.token): Promise<Response> =>
  send("POST", arranged.harness.base, `/api/v1/sessions/${id}/unread`, { token, body: {} });

/** Starts a Thread and lets a second turn end, then reads it: its latest turn ended after its creation. */
const startThreadWithLaterTurn = async (arranged: Arranged): Promise<Session> => {
  const thread = await startIdleSession(arranged, "hello");
  const first = await readSession(arranged, thread.id);
  reportTurnStarted(arranged, thread.id, 4);
  reportTurnCompleted(arranged, thread.id, 5);
  return waitForSession(
    arranged,
    thread.id,
    (one) => one.lastTurnEndedAt !== first.lastTurnEndedAt,
  );
};

/** Forgets how far the user saw a session, as for a session an agent started. */
const clearSeenThrough = (arranged: Arranged, id: string): Promise<unknown> =>
  Effect.runPromise(
    Effect.orDie(
      withTransaction(
        arranged.harness.sql,
        arranged.harness.sql`UPDATE sessions SET seen_through_at = NULL
                             WHERE id = unhex(replace(${id}, '-', ''))`,
      ),
    ),
  );

describe("session.markUnread", () => {
  it("puts the mark one millisecond before the latest turn end, so the session reads unread, and markSeen clears it", async () => {
    await withFleet(async (arranged) => {
      const thread = await startThreadWithLaterTurn(arranged);
      await markSeen(arranged, thread.id, thread.lastTurnEndedAt!);
      const expected = new Date(Date.parse(thread.lastTurnEndedAt!) - 1).toISOString();

      const marked = await markUnread(arranged, thread.id);

      expect(marked.status, await marked.clone().text()).toBe(200);
      expect(await marked.json()).toEqual({ seenThroughAt: expected });
      const after = await readSession(arranged, thread.id);
      expect(after.seenThroughAt).toBe(expected);
      expect(after.lastTurnEndedAt! > after.seenThroughAt!).toBe(true);
      expect(
        (await arranged.harness.audit("session.markedUnread")).map((one) => [
          one.actor,
          one.payload,
        ]),
      ).toEqual([["user", { sessionId: thread.id, seenThroughAt: expected }]]);

      await markSeen(arranged, thread.id, thread.lastTurnEndedAt!);
      const cleared = await readSession(arranged, thread.id);
      expect(cleared.lastTurnEndedAt! > cleared.seenThroughAt!).toBe(false);
    });
  });

  it("changes nothing and writes no audit entry when the session is unread already", async () => {
    await withFleet(async (arranged) => {
      const thread = await startThreadWithLaterTurn(arranged);
      await markSeen(arranged, thread.id, thread.lastTurnEndedAt!);
      const first = await markUnread(arranged, thread.id);

      const second = await markUnread(arranged, thread.id);

      expect(second.status, await second.clone().text()).toBe(200);
      expect(await second.json()).toEqual(await first.json());
      expect(await arranged.harness.audit("session.markedUnread")).toHaveLength(1);
    });
  });

  it("gives a session the user never saw the rewound point, so it reads unread", async () => {
    await withFleet(async (arranged) => {
      const thread = await startThreadWithLaterTurn(arranged);
      await clearSeenThrough(arranged, thread.id);
      expect((await readSession(arranged, thread.id)).seenThroughAt).toBeUndefined();
      const expected = new Date(Date.parse(thread.lastTurnEndedAt!) - 1).toISOString();

      const marked = await markUnread(arranged, thread.id);

      expect(marked.status, await marked.clone().text()).toBe(200);
      expect(await marked.json()).toEqual({ seenThroughAt: expected });
      const after = await readSession(arranged, thread.id);
      expect(after.seenThroughAt).toBe(expected);
      expect(await arranged.harness.audit("session.markedUnread")).toHaveLength(1);
    });
  });

  it("refuses a session whose latest turn ended too close to its creation for the mark to show", async () => {
    await withFleet(async (arranged) => {
      const thread = await startThreadWithLaterTurn(arranged);
      // The turn ended at the moment of creation, so one millisecond before it is before it.
      await Effect.runPromise(
        Effect.orDie(
          withTransaction(
            arranged.harness.sql,
            arranged.harness.sql`UPDATE sessions SET created_at = ${thread.lastTurnEndedAt!}
                                 WHERE id = unhex(replace(${thread.id}, '-', ''))`,
          ),
        ),
      );

      const refused = await markUnread(arranged, thread.id);

      expect(refused.status).toBe(409);
      expect((await readErrorBody(refused)).code).toBe("invalid_state");
      expect(await arranged.harness.audit("session.markedUnread")).toHaveLength(0);
    });
  });

  it("refuses a session in which no turn has ended", async () => {
    await withFleet(async (arranged) => {
      const agentSession = await spawnAgentSession(arranged);
      expect(agentSession.lastTurnEndedAt).toBeUndefined();

      const refused = await markUnread(arranged, agentSession.id);

      expect(refused.status).toBe(409);
      expect((await readErrorBody(refused)).code).toBe("invalid_state");
      expect(await arranged.harness.audit("session.markedUnread")).toHaveLength(0);
    });
  });

  it("answers not found for a session that does not exist", async () => {
    await withFleet(async (arranged) => {
      const missing = await markUnread(arranged, "01890a5d-ac96-774b-bcce-b302099a8057");

      expect(missing.status).toBe(404);
    });
  });

  it("refuses a session's token even when its profile holds the grant", async () => {
    await withFleet(async (arranged) => {
      const thread = await startThreadWithLaterTurn(arranged);
      const steerer = await spawnThreadWithGrants(arranged, "steerer", [
        "session.steer",
        "session.read",
      ]);

      const refused = await markUnread(arranged, thread.id, steerer.token);

      expect(refused.status).toBe(403);
      expect((await readErrorBody(refused)).code).toBe("forbidden");
      expect(await arranged.harness.audit("session.markedUnread")).toHaveLength(0);
    });
  });
});

/** Snoozes sessions over HTTP, as the user unless a token is given. */
const snooze = (
  arranged: Arranged,
  sessionIds: ReadonlyArray<string>,
  until?: string,
  token = arranged.token,
): Promise<Response> =>
  send("POST", arranged.harness.base, "/api/v1/sessions/snooze", {
    token,
    body: until === undefined ? { sessionIds } : { sessionIds, until },
  });

/** Ends the snooze of sessions over HTTP, as the user unless a token is given. */
const unsnooze = (
  arranged: Arranged,
  sessionIds: ReadonlyArray<string>,
  token = arranged.token,
): Promise<Response> =>
  send("POST", arranged.harness.base, "/api/v1/sessions/unsnooze", {
    token,
    body: { sessionIds },
  });

const TOMORROW = () => new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

describe("session.snooze and session.unsnooze", () => {
  it("snoozes sessions until a time, with one audit entry each, and replaces the times when snoozed again", async () => {
    await withFleet(async (arranged) => {
      const first = await startThreadWithLaterTurn(arranged);
      const second = await startIdleSession(arranged, "again");
      const until = TOMORROW();

      const snoozed = await snooze(arranged, [first.id, second.id], until);

      expect(snoozed.status, await snoozed.clone().text()).toBe(200);
      const { snoozedAt } = (await snoozed.json()) as { snoozedAt: string };
      for (const id of [first.id, second.id]) {
        expect(await readSession(arranged, id)).toMatchObject({ snoozedAt, snoozedUntil: until });
      }
      expect(
        (await arranged.harness.audit("session.snoozed")).map((one) => [one.actor, one.payload]),
      ).toEqual([
        ["user", { sessionId: first.id, snoozedAt, until }],
        ["user", { sessionId: second.id, snoozedAt, until }],
      ]);

      await snooze(arranged, [first.id]);
      const again = await readSession(arranged, first.id);
      expect(again.snoozedAt).toBeDefined();
      expect(again).not.toHaveProperty("snoozedUntil");
    });
  });

  it("ends a snooze, and leaves a session that is not snoozed with no audit entry", async () => {
    await withFleet(async (arranged) => {
      const thread = await startThreadWithLaterTurn(arranged);
      const other = await startIdleSession(arranged, "other");
      await snooze(arranged, [thread.id]);

      const ended = await unsnooze(arranged, [thread.id, other.id]);

      expect(ended.status, await ended.clone().text()).toBe(200);
      const after = await readSession(arranged, thread.id);
      expect(after).not.toHaveProperty("snoozedAt");
      expect(after).not.toHaveProperty("snoozedUntil");
      expect((await arranged.harness.audit("session.unsnoozed")).map((one) => one.payload)).toEqual(
        [{ sessionId: thread.id }],
      );
    });
  });

  it("audits a session once when its id is repeated in the call", async () => {
    await withFleet(async (arranged) => {
      const thread = await startThreadWithLaterTurn(arranged);

      expect((await snooze(arranged, [thread.id, thread.id])).status).toBe(200);
      expect((await unsnooze(arranged, [thread.id, thread.id])).status).toBe(200);

      expect(await arranged.harness.audit("session.snoozed")).toHaveLength(1);
      expect(await arranged.harness.audit("session.unsnoozed")).toHaveLength(1);
    });
  });

  it("refuses more than 50 ids, as validation, and none or 50", async () => {
    await withFleet(async (arranged) => {
      const ids = (count: number) =>
        Array.from(
          { length: count },
          (_, index) => `01890a5d-ac96-774b-bcce-b302099a80${String(index).padStart(2, "0")}`,
        );

      for (const call of [snooze, unsnooze]) {
        expect((await call(arranged, ids(51))).status).toBe(400);
        expect((await call(arranged, [])).status).toBe(400);
        // Fifty unknown ids pass validation and are refused as not found.
        expect((await call(arranged, ids(50))).status).toBe(404);
      }
    });
  });

  it("refuses an until that is not in the future, and writes nothing", async () => {
    await withFleet(async (arranged) => {
      const thread = await startThreadWithLaterTurn(arranged);

      const refused = await snooze(arranged, [thread.id], "2020-01-01T00:00:00Z");

      expect(refused.status).toBe(400);
      expect((await readErrorBody(refused)).code).toBe("validation");
      expect(await readSession(arranged, thread.id)).not.toHaveProperty("snoozedAt");
      expect(await arranged.harness.audit("session.snoozed")).toHaveLength(0);
    });
  });

  it("refuses the whole call when one session has an open Request, and writes nothing", async () => {
    await withFleet(async (arranged) => {
      const quiet = await startThreadWithLaterTurn(arranged);
      const parked = await startParkedSession(arranged);

      const refused = await snooze(arranged, [quiet.id, parked.id]);

      expect(refused.status).toBe(409);
      expect((await readErrorBody(refused)).code).toBe("invalid_state");
      expect(await readSession(arranged, quiet.id)).not.toHaveProperty("snoozedAt");
      expect(await arranged.harness.audit("session.snoozed")).toHaveLength(0);
    });
  });

  it("answers not found for the whole call when one id is unknown, and writes nothing", async () => {
    await withFleet(async (arranged) => {
      const thread = await startThreadWithLaterTurn(arranged);

      const missing = await snooze(arranged, [thread.id, "01890a5d-ac96-774b-bcce-b302099a8057"]);

      expect(missing.status).toBe(404);
      expect(await readSession(arranged, thread.id)).not.toHaveProperty("snoozedAt");
      expect((await unsnooze(arranged, ["01890a5d-ac96-774b-bcce-b302099a8057"])).status).toBe(404);
    });
  });

  it("refuses a session's token even when its profile holds the grant", async () => {
    await withFleet(async (arranged) => {
      const thread = await startThreadWithLaterTurn(arranged);
      const steerer = await spawnThreadWithGrants(arranged, "steerer", [
        "session.steer",
        "session.read",
      ]);

      for (const refused of [
        await snooze(arranged, [thread.id], undefined, steerer.token),
        await unsnooze(arranged, [thread.id], steerer.token),
      ]) {
        expect(refused.status).toBe(403);
        expect((await readErrorBody(refused)).code).toBe("forbidden");
      }
      expect(await readSession(arranged, thread.id)).not.toHaveProperty("snoozedAt");
    });
  });

  it("wakes a snoozed session when its agent ends a turn, and not when a turn only starts", async () => {
    await withFleet(async (arranged) => {
      const thread = await startThreadWithLaterTurn(arranged);
      await snooze(arranged, [thread.id], TOMORROW());

      reportTurnStarted(arranged, thread.id, 6);
      await waitForSession(arranged, thread.id, (one) => one.status === "busy");
      expect(await readSession(arranged, thread.id)).toHaveProperty("snoozedAt");

      reportTurnCompleted(arranged, thread.id, 7);
      const woken = await waitForSession(arranged, thread.id, (one) => one.status === "idle");

      expect(woken).not.toHaveProperty("snoozedAt");
      expect(woken).not.toHaveProperty("snoozedUntil");
    });
  });

  it("wakes a snoozed session when a Request opens on it", async () => {
    await withFleet(async (arranged) => {
      const thread = await startThreadWithLaterTurn(arranged);
      await snooze(arranged, [thread.id]);
      reportTurnStarted(arranged, thread.id, 6);
      reportEvent(arranged.wire, 7, {
        eventId: crypto.randomUUID(),
        sessionId: thread.id,
        at,
        _tag: "request.opened",
        request: {
          requestId: REQUEST_ID,
          itemId: "i1",
          kind: "command_approval",
          decisions: DECISIONS,
          detail: { command: "ls -la" },
        },
      });

      const woken = await waitForSession(arranged, thread.id, (one) => one.openRequests.length > 0);

      expect(woken).not.toHaveProperty("snoozedAt");
      expect(woken).not.toHaveProperty("snoozedUntil");
    });
  });
});

describe("a snooze made for several sessions at once", () => {
  const isSnoozed = async (arranged: Arranged, id: string): Promise<boolean> =>
    "snoozedAt" in (await readSession(arranged, id));

  it("wakes every session snoozed with it when one opens a Request, though that one is then marked Done", async () => {
    await withFleet(async (arranged) => {
      const first = await startIdleSession(arranged, "first");
      const second = await startIdleSession(arranged, "second");
      await snooze(arranged, [first.id, second.id], TOMORROW());
      reportTurnStarted(arranged, second.id, 4);
      reportEvent(arranged.wire, 5, {
        eventId: crypto.randomUUID(),
        sessionId: second.id,
        at,
        _tag: "request.opened",
        request: {
          requestId: REQUEST_ID,
          itemId: "i1",
          kind: "command_approval",
          decisions: DECISIONS,
          detail: { command: "ls -la" },
        },
      });
      await waitForSession(arranged, second.id, (one) => one.openRequests.length > 0);
      expect((await markDone(arranged, [second.id])).status).toBe(200);

      expect(await isSnoozed(arranged, second.id)).toBe(false);
      expect(await isSnoozed(arranged, first.id)).toBe(false);
    });
  });

  it("wakes every session snoozed with it when one exits in the middle of a turn", async () => {
    await withFleet(async (arranged) => {
      const first = await startIdleSession(arranged, "first");
      const second = await startIdleSession(arranged, "second");
      await snooze(arranged, [first.id, second.id]);
      reportTurnStarted(arranged, second.id, 4);
      await waitForSession(arranged, second.id, (one) => one.status === "busy");

      reportExited(arranged.wire, second.id, 5);
      await waitForSession(arranged, second.id, (one) => one.status === "exited");

      expect(await isSnoozed(arranged, first.id)).toBe(false);
    });
  });

  it("wakes every session snoozed with it when one ends a turn", async () => {
    await withFleet(async (arranged) => {
      const first = await startIdleSession(arranged, "first");
      const second = await startIdleSession(arranged, "second");
      await snooze(arranged, [first.id, second.id]);

      reportTurnStarted(arranged, second.id, 4);
      reportTurnCompleted(arranged, second.id, 5);
      await waitForSession(arranged, second.id, (one) => !("snoozedAt" in one));

      expect(await isSnoozed(arranged, first.id)).toBe(false);
    });
  });

  it("does not wake a session snoozed in another call, or alone", async () => {
    await withFleet(async (arranged) => {
      const alone = await startIdleSession(arranged, "alone");
      const other = await startIdleSession(arranged, "other");
      const unrelated = await startIdleSession(arranged, "unrelated");
      await snooze(arranged, [alone.id]);
      await snooze(arranged, [other.id]);

      reportTurnStarted(arranged, unrelated.id, 4);
      reportTurnCompleted(arranged, unrelated.id, 5);
      reportTurnStarted(arranged, other.id, 4);
      reportTurnCompleted(arranged, other.id, 5);
      await waitForSession(arranged, other.id, (one) => !("snoozedAt" in one));

      expect(await isSnoozed(arranged, alone.id)).toBe(true);
    });
  });

  it("shows the same snoozeId on the sessions of one call, and another on a later call", async () => {
    await withFleet(async (arranged) => {
      const first = await startIdleSession(arranged, "first");
      const second = await startIdleSession(arranged, "second");
      const third = await startIdleSession(arranged, "third");
      await snooze(arranged, [first.id, second.id]);
      await snooze(arranged, [third.id]);

      const [a, b, c] = await Promise.all(
        [first, second, third].map((one) => readSession(arranged, one.id)),
      );

      expect(a!.snoozeId).toBeDefined();
      expect(b!.snoozeId).toBe(a!.snoozeId);
      expect(c!.snoozeId).not.toBe(a!.snoozeId);
      await unsnooze(arranged, [first.id]);
      expect(await readSession(arranged, first.id)).not.toHaveProperty("snoozeId");
    });
  });

  it("changes nothing when a session that is not snoozed ends a turn", async () => {
    await withFleet(async (arranged) => {
      const snoozedOne = await startIdleSession(arranged, "snoozed");
      const plain = await startIdleSession(arranged, "plain");
      await snooze(arranged, [snoozedOne.id]);
      const before = await readSession(arranged, snoozedOne.id);

      reportTurnStarted(arranged, plain.id, 4);
      reportTurnCompleted(arranged, plain.id, 5);
      await waitForSession(arranged, plain.id, (one) => one.status === "idle");

      expect(await readSession(arranged, snoozedOne.id)).toEqual(before);
      expect(await readSession(arranged, plain.id)).not.toHaveProperty("snoozeId");
    });
  });

  it("ends only the sessions the user unsnoozes, and snoozing again replaces the tie", async () => {
    await withFleet(async (arranged) => {
      const first = await startIdleSession(arranged, "first");
      const second = await startIdleSession(arranged, "second");
      const third = await startIdleSession(arranged, "third");
      await snooze(arranged, [first.id, second.id]);
      await unsnooze(arranged, [second.id]);
      await snooze(arranged, [second.id, third.id]);

      reportTurnStarted(arranged, third.id, 4);
      reportTurnCompleted(arranged, third.id, 5);
      await waitForSession(arranged, third.id, (one) => !("snoozedAt" in one));

      expect(await isSnoozed(arranged, second.id)).toBe(false);
      expect(await isSnoozed(arranged, first.id)).toBe(true);
    });
  });
});

describe("session.markSeen", () => {
  it("stores how far the user has seen a session, and records it once", async () => {
    await withFleet(async (arranged) => {
      const thread = await startIdleSession(arranged, "hello");
      const ended = await readSession(arranged, thread.id);
      expect(typeof ended.lastTurnEndedAt).toBe("string");
      expect(ended.seenThroughAt).toBe(ended.createdAt);

      const marked = await markSeen(arranged, thread.id, ended.lastTurnEndedAt!);
      expect(marked.status, await marked.clone().text()).toBe(200);
      expect(await marked.json()).toEqual({ seenThroughAt: ended.lastTurnEndedAt });
      expect((await readSession(arranged, thread.id)).seenThroughAt).toBe(ended.lastTurnEndedAt);

      const entries = await arranged.harness.audit("session.seen");
      expect(entries.map((one) => [one.actor, one.payload])).toEqual([
        ["user", { sessionId: thread.id, seenThroughAt: ended.lastTurnEndedAt }],
      ]);
    });
  });

  it("changes nothing and writes no audit entry when the session was already seen that far", async () => {
    await withFleet(async (arranged) => {
      const thread = await startIdleSession(arranged, "hello");
      const ended = await readSession(arranged, thread.id);
      // The creation can equal the turn end to the millisecond, so a point
      // that was not seen yet needs a later turn end.
      reportTurnStarted(arranged, thread.id, 4);
      reportTurnCompleted(arranged, thread.id, 5);
      const later = await waitForSession(
        arranged,
        thread.id,
        (one) => one.lastTurnEndedAt !== ended.lastTurnEndedAt,
      );

      await markSeen(arranged, thread.id, later.lastTurnEndedAt!);
      await markSeen(arranged, thread.id, later.lastTurnEndedAt!);

      expect(await arranged.harness.audit("session.seen")).toHaveLength(1);
    });
  });

  it("never moves the mark back when an older point arrives", async () => {
    await withFleet(async (arranged) => {
      const thread = await startIdleSession(arranged, "hello");
      const first = await readSession(arranged, thread.id);
      reportTurnStarted(arranged, thread.id, 4);
      reportTurnCompleted(arranged, thread.id, 5);
      const later = await waitForSession(
        arranged,
        thread.id,
        (one) => one.lastTurnEndedAt !== first.lastTurnEndedAt,
      );
      await markSeen(arranged, thread.id, later.lastTurnEndedAt!);

      const older = await markSeen(arranged, thread.id, thread.createdAt);

      expect(older.status, await older.clone().text()).toBe(200);
      expect(await older.json()).toEqual({ seenThroughAt: later.lastTurnEndedAt });
      expect(await arranged.harness.audit("session.seen")).toHaveLength(1);
    });
  });

  it("refuses a point later than the latest turn end of the session", async () => {
    await withFleet(async (arranged) => {
      const thread = await startIdleSession(arranged, "hello");

      const refused = await markSeen(arranged, thread.id, "2999-01-01T00:00:00.000Z");

      expect(refused.status).toBe(400);
      expect((await readErrorBody(refused)).code).toBe("validation");
      expect(await arranged.harness.audit("session.seen")).toHaveLength(0);
    });
  });

  it("refuses a point that is no real time", async () => {
    await withFleet(async (arranged) => {
      const thread = await startIdleSession(arranged, "hello");

      for (const seenThroughAt of ["2020-99-99T00:00:00.000Z", "2026-12-05T10:75:00.000Z"]) {
        const refused = await markSeen(arranged, thread.id, seenThroughAt);

        expect(refused.status, seenThroughAt).toBe(400);
        expect((await readErrorBody(refused)).code).toBe("validation");
      }
      expect(await arranged.harness.audit("session.seen")).toHaveLength(0);
      expect((await readSession(arranged, thread.id)).seenThroughAt).toBe(thread.createdAt);
    });
  });

  it("stores a point before the session was created as its creation", async () => {
    await withFleet(async (arranged) => {
      const thread = await startIdleSession(arranged, "hello");
      // Seen through an earlier point than the creation, as after a clock step:
      // the mark was unset, so it moves to the creation, once.
      await Effect.runPromise(
        Effect.orDie(
          withTransaction(
            arranged.harness.sql,
            arranged.harness.sql`UPDATE sessions SET seen_through_at = NULL
                                 WHERE id = unhex(replace(${thread.id}, '-', ''))`,
          ),
        ),
      );

      const marked = await markSeen(arranged, thread.id, "2020-01-01T00:00:00.000Z");

      expect(marked.status, await marked.clone().text()).toBe(200);
      expect(((await marked.json()) as Session).seenThroughAt).toBe(thread.createdAt);
    });
  });

  it("answers not found for a session that does not exist", async () => {
    await withFleet(async (arranged) => {
      const missing = await markSeen(
        arranged,
        "01890a5d-ac96-774b-bcce-b302099a8057",
        "2026-12-05T10:00:00.000Z",
      );

      expect(missing.status).toBe(404);
    });
  });

  it("marks an Agent's session the user spawned, which starts unseen, and an exited Thread seen too", async () => {
    await withFleet(async (arranged) => {
      const agentSession = await spawnAgentSession(arranged);
      expect("seenThroughAt" in (await readSession(arranged, agentSession.id))).toBe(false);

      const fromAbsent = await markSeen(arranged, agentSession.id, agentSession.createdAt);

      expect(fromAbsent.status, await fromAbsent.clone().text()).toBe(200);
      expect(((await fromAbsent.json()) as Session).seenThroughAt).toBe(agentSession.createdAt);
      expect((await readSession(arranged, agentSession.id)).seenThroughAt).toBe(
        agentSession.createdAt,
      );

      const thread = await startIdleSession(arranged, "hello");
      // The creation can equal the first turn end to the millisecond, so the
      // advance needs a later turn end.
      reportTurnStarted(arranged, thread.id, 4);
      reportTurnCompleted(arranged, thread.id, 5);
      const ended = await waitForSession(
        arranged,
        thread.id,
        (one) => (one.lastTurnEndedAt ?? "") > one.createdAt,
      );
      const exited = await endSession(arranged, ended, 6);
      expect(exited.seenThroughAt).toBe(exited.createdAt);

      const advanced = await markSeen(arranged, exited.id, exited.lastTurnEndedAt!);

      expect(advanced.status, await advanced.clone().text()).toBe(200);
      expect((await readSession(arranged, exited.id)).seenThroughAt).toBe(exited.lastTurnEndedAt);
      expect(exited.lastTurnEndedAt! > exited.createdAt).toBe(true);
    });
  });

  it("refuses a session's token even when its profile holds the grant", async () => {
    await withFleet(async (arranged) => {
      const thread = await startIdleSession(arranged, "hello");
      const steerer = await spawnThreadWithGrants(arranged, "steerer", [
        "session.steer",
        "session.read",
      ]);

      const refused = await markSeen(arranged, thread.id, thread.createdAt, steerer.token);

      expect(refused.status).toBe(403);
      expect((await readErrorBody(refused)).code).toBe("forbidden");
      expect(await arranged.harness.audit("session.seen")).toHaveLength(0);
    });
  });

  it("announces the session record topic when the mark moves", async () => {
    await withFleet(async (arranged) => {
      const thread = await startIdleSession(arranged, "hello");
      const first = await readSession(arranged, thread.id);
      reportTurnStarted(arranged, thread.id, 4);
      reportTurnCompleted(arranged, thread.id, 5);
      const later = await waitForSession(
        arranged,
        thread.id,
        (one) => one.lastTurnEndedAt !== first.lastTurnEndedAt,
      );
      // The pushes the setup left in flight must arrive before the
      // subscription opens, or they would pass for the one under test.
      await waitForLiveToSettle();
      const ticket = await fetchTicket(arranged.harness.base, arranged.token);

      await onSocket(arranged.harness.base, (client) =>
        Effect.gen(function* () {
          yield* client.hello({ v: 1, ticket });
          const announced = yield* collectPushes(client, "session");
          yield* Effect.promise(() => waitForLiveToSettle());

          yield* Effect.promise(() => markSeen(arranged, thread.id, later.lastTurnEndedAt!));

          const heard = yield* Effect.promise(() =>
            waitWithin(2000, () =>
              announced.received.some((message) =>
                (message as { ids?: ReadonlyArray<string> }).ids?.includes(thread.id),
              ),
            ),
          );
          expect(heard).toBe(true);
          yield* Fiber.interrupt(announced.fiber);
        }),
      );
    });
  });
});

describe("the seen mark at creation and the last turn end", () => {
  it("sets seenThroughAt to createdAt for a Thread the user starts, and leaves it off every other session, even one the user spawns", async () => {
    await withFleet(async (arranged) => {
      const thread = await spawnSessionOrFail(arranged, { prompt: "hello" });
      expect(thread.seenThroughAt).toBe(thread.createdAt);
      expect("lastTurnEndedAt" in thread).toBe(false);

      const created = await post(
        arranged.harness.base,
        "/api/v1/agents",
        {
          name: "helper",
          systemPrompt: "You help.",
          providerAccountId: findProviderAccountId(arranged, "harnesses/full"),
          permissionProfileId: (await createProfile(arranged, "narrow", ["session.read"])).id,
        },
        arranged.token,
      );
      const agent = (await created.json()) as { readonly id: string };
      const spawner = await spawnThreadWithGrants(arranged, "spawner", [
        "session.spawn",
        "session.read",
      ]);
      const response = await post(
        arranged.harness.base,
        "/api/v1/sessions",
        { agentId: agent.id, prompt: "assess this" },
        spawner.token,
      );
      expect(response.status, await response.clone().text()).toBe(200);
      const child = (await response.json()) as Session;
      expect("seenThroughAt" in child).toBe(false);
      expect("seenThroughAt" in (await readSession(arranged, child.id))).toBe(false);

      // An Agent's session the user spawns is not a Thread the user starts.
      const spawned = await spawnSessionOrFail(arranged, { agentId: agent.id, prompt: "assess" });
      expect("seenThroughAt" in spawned).toBe(false);
      expect("seenThroughAt" in (await readSession(arranged, spawned.id))).toBe(false);
    });
  });

  it("puts lastTurnEndedAt on the session when a turn ends", async () => {
    await withFleet(async (arranged) => {
      const thread = await startIdleSession(arranged, "hello");

      const read = await readSession(arranged, thread.id);

      expect(typeof read.lastTurnEndedAt).toBe("string");
    });
  });

  it("counts a session that exits in the middle of a turn as ending that turn, so a seen session turns unread", async () => {
    await withFleet(async (arranged) => {
      const thread = await startIdleSession(arranged, "hello");
      const ended = await readSession(arranged, thread.id);
      await markSeen(arranged, thread.id, ended.lastTurnEndedAt!);
      // The process dies while the turn runs, so no `turn.completed` comes.
      reportTurnStarted(arranged, thread.id, 4);
      await waitForSession(arranged, thread.id, (one) => one.status === "busy");

      const exited = await endSession(arranged, ended, 5);

      expect(exited.lastTurnEndedAt! > ended.lastTurnEndedAt!).toBe(true);
      expect(exited.lastTurnEndedAt! > exited.seenThroughAt!).toBe(true);
    });
  });

  it("counts a session as ending its turn when its runner is retired in the middle of it", async () => {
    await withFleet(async (arranged) => {
      const thread = await startIdleSession(arranged, "hello");
      const ended = await readSession(arranged, thread.id);
      reportTurnStarted(arranged, thread.id, 4);
      await waitForSession(arranged, thread.id, (one) => one.status === "busy");

      const retired = await send(
        "POST",
        arranged.harness.base,
        `/api/v1/runners/${arranged.runnerId}/retire`,
        { body: { force: true }, token: arranged.token },
      );
      expect(retired.status, await retired.clone().text()).toBe(200);
      const exited = await waitForSession(arranged, thread.id, (one) => one.status === "exited");

      expect(exited.lastTurnEndedAt! > ended.lastTurnEndedAt!).toBe(true);
      expect(exited.lastTurnEndedAt).toBe(exited.exitedAt);
    });
  });

  it("leaves lastTurnEndedAt alone when a session exits between turns", async () => {
    await withFleet(async (arranged) => {
      const thread = await startIdleSession(arranged, "hello");
      const ended = await readSession(arranged, thread.id);

      const exited = await endSession(arranged, ended, 5);

      expect(exited.lastTurnEndedAt).toBe(ended.lastTurnEndedAt);
    });
  });

  it("announces the session when a turn ends and the status stays idle", async () => {
    await withFleet(async (arranged) => {
      const thread = await startIdleSession(arranged, "hello");
      // The pushes the setup left in flight must arrive before the
      // subscription opens, or they would pass for the one under test.
      await waitForLiveToSettle();
      const ticket = await fetchTicket(arranged.harness.base, arranged.token);

      await onSocket(arranged.harness.base, (client) =>
        Effect.gen(function* () {
          yield* client.hello({ v: 1, ticket });
          const announced = yield* collectPushes(client, "session");
          yield* Effect.promise(() => waitForLiveToSettle());

          // An end of a turn nobody reported the start of changes no status:
          // the session is already idle.
          yield* Effect.sync(() => reportTurnCompleted(arranged, thread.id, 8));

          const heard = yield* Effect.promise(() =>
            waitWithin(2000, () =>
              announced.received.some((message) =>
                (message as { ids?: ReadonlyArray<string> }).ids?.includes(thread.id),
              ),
            ),
          );
          expect(heard).toBe(true);
          yield* Fiber.interrupt(announced.fiber);
        }),
      );
    });
  });
});

/**
 * An archived session takes no input and is never resumed or forked. The
 * tests set the archive mark straight in the row: they are about what every
 * other operation does with an archived session, not about `session.archive`.
 */
describe("an archived session", () => {
  const ARCHIVED_REFUSAL =
    "This thread is archived, so it cannot take input or be reopened. Start a new thread to carry on.";

  /** Marks the session archived by the user, as `session.archive` does, and nothing else. */
  const archive = (arranged: Arranged, id: string): Promise<unknown> =>
    Effect.runPromise(
      Effect.orDie(
        withTransaction(
          arranged.harness.sql,
          arranged.harness.sql`UPDATE sessions SET archived_at = ${at}, archived_by = 'user'
                               WHERE id = unhex(replace(${id}, '-', ''))`,
        ),
      ),
    );

  /** Checks that the response refuses with `invalid_state` and the archive message. */
  const expectArchivedRefusal = async (response: Response): Promise<void> => {
    expect(response.status, await response.clone().text()).toBe(409);
    expect(await readErrorBody(response)).toMatchObject({
      code: "invalid_state",
      message: ARCHIVED_REFUSAL,
    });
  };

  /** Gives the session a ready workspace that it holds a lease on, as a placed session has. */
  const holdWorkspace = (arranged: Arranged, id: string): Promise<unknown> => {
    const workspace = Bun.randomUUIDv7().replaceAll("-", "");
    const session = id.replaceAll("-", "");
    return Effect.runPromise(
      Effect.orDie(
        withTransaction(
          arranged.harness.sql,
          Effect.all([
            arranged.harness.sql`INSERT INTO workspaces (id, runner_id, kind, status, created_at)
              VALUES (unhex(${workspace}), unhex(${arranged.runnerId.replaceAll("-", "")}),
                      'ephemeral', 'ready', ${at})`,
            arranged.harness.sql`UPDATE sessions SET workspace_id = unhex(${workspace})
              WHERE id = unhex(${session})`,
            arranged.harness
              .sql`INSERT INTO workspace_leases (workspace_id, holder_kind, holder_id, acquired_at)
              VALUES (unhex(${workspace}), 'session', unhex(${session}), ${at})`,
          ]),
        ),
      ),
    );
  };

  /** Reads the lease of the session's workspace. */
  const readLeases = (arranged: Arranged, id: string) =>
    Effect.runPromise(
      Effect.orDie(
        arranged.harness.sql<{
          readonly released_at: string | null;
          readonly retention: string | null;
          readonly kept_until: string | null;
        }>`SELECT released_at, retention, kept_until FROM workspace_leases
           WHERE holder_id = unhex(replace(${id}, '-', ''))`,
      ),
    );

  it("refuses session.input, idle or exited, and stores nothing", async () => {
    await withFleet(async (arranged) => {
      // The exit's report lists only the exited session, so it is made first.
      const exited = await startAndEndSession(arranged, "exited one");
      const idle = await startIdleSession(arranged, "idle one");
      await archive(arranged, idle.id);
      await archive(arranged, exited.id);
      const sentBefore = listInputFrames(arranged.wire).length;
      const startsBefore = listFrames<SessionStart>(arranged.wire, "sessionStart").length;
      const idleInputs = (await listInputs(arranged, idle.id)).length;
      const exitedInputs = (await listInputs(arranged, exited.id)).length;

      await expectArchivedRefusal(await sendInput(arranged, idle.id, { text: "more" }));
      await expectArchivedRefusal(await sendInput(arranged, exited.id, { text: "more" }));

      expect(await listInputs(arranged, idle.id)).toHaveLength(idleInputs);
      expect(await listInputs(arranged, exited.id)).toHaveLength(exitedInputs);
      expect(listInputFrames(arranged.wire)).toHaveLength(sentBefore);
      expect(listFrames<SessionStart>(arranged.wire, "sessionStart")).toHaveLength(startsBefore);
      expect((await readSession(arranged, exited.id)).status).toBe("exited");
    });
  });

  it("refuses queueInput and stores nothing", async () => {
    await withFleet(async (arranged) => {
      const idle = await startIdleSession(arranged, "hello");
      await archive(arranged, idle.id);
      const inputs = (await listInputs(arranged, idle.id)).length;

      const exit = await arranged.harness.runWithLiveSessions(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const live = yield* Live;
          return yield* withTransaction(sql, live.queueInput({ id: idle.id, text: "more" }));
        }),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      expect(Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined).toMatchObject({
        error: { code: "invalid_state", message: ARCHIVED_REFUSAL },
      });
      expect(await listInputs(arranged, idle.id)).toHaveLength(inputs);
      expect(listInputFrames(arranged.wire)).toEqual([]);
    });
  });

  it("refuses session.update and leaves the model selection as it was", async () => {
    await withFleet(async (arranged) => {
      const session = await startIdleSession(arranged, "hello");
      await archive(arranged, session.id);

      const response = await send(
        "PATCH",
        arranged.harness.base,
        `/api/v1/sessions/${session.id}`,
        {
          body: { options: { effort: "high" } },
          token: arranged.token,
        },
      );

      await expectArchivedRefusal(response);
      expect((await readSession(arranged, session.id)).modelSelection).toEqual(
        session.modelSelection,
      );
    });
  });

  it("refuses input.steer and input.update on a queued input, and still lets it be cancelled", async () => {
    await withFleet(async (arranged) => {
      const session = await startSession(arranged, "hello");
      reportEvent(arranged.wire, ...buildTranscript(session.id)[1]!);
      await waitForSession(arranged, session.id, (one) => one.status === "busy");
      const queued = await sendInput(arranged, session.id, { text: "waiting" });
      expect(queued.status, await queued.clone().text()).toBe(200);
      const { inputId } = (await queued.json()) as { inputId: string };
      await archive(arranged, session.id);
      const sentBefore = listInputFrames(arranged.wire).length;

      await expectArchivedRefusal(await steerInput(arranged, session.id, inputId));
      await expectArchivedRefusal(
        await patchInput(arranged, session.id, inputId, { text: "changed" }),
      );

      const row = (await listInputs(arranged, session.id)).find((one) => one.id === inputId);
      expect(row).toMatchObject({ status: "queued", text: "waiting" });
      expect(listInputFrames(arranged.wire)).toHaveLength(sentBefore);

      const cancelled = await cancelInput(arranged, session.id, inputId);
      expect(cancelled.status, await cancelled.clone().text()).toBe(200);
    });
  });

  it("refuses session.reopen and keeps the Done mark", async () => {
    await withFleet(async (arranged) => {
      const thread = await startIdleSession(arranged, "hello");
      const marked = await readSessionResponse(await markDone(arranged, [thread.id]));
      await archive(arranged, thread.id);

      await expectArchivedRefusal(await reopen(arranged, [thread.id]));

      expect((await readSession(arranged, thread.id)).done).toEqual(marked.done);
    });
  });

  it("refuses session.continue, idle or exited, and places nothing", async () => {
    await withFleet(async (arranged) => {
      const exited = await startAndEndSession(arranged, "exited one");
      const idle = await startIdleSession(arranged, "idle one");
      await archive(arranged, idle.id);
      await archive(arranged, exited.id);
      const sessionsBefore = (await listSessions(arranged)).length;

      for (const parent of [idle, exited]) {
        await expectArchivedRefusal(
          await continueSession(arranged, parent.id, { mode: "fork", prompt: "carry on" }),
        );
      }

      expect(await listSessions(arranged)).toHaveLength(sessionsBefore);
    });
  });

  it("still answers session.read and transcript.read, and reads as not resumable", async () => {
    await withFleet(async (arranged) => {
      const exited = await startAndEndSession(arranged, "hello");
      expect(exited.resumable).toBe(true);
      await archive(arranged, exited.id);

      const read = await readSession(arranged, exited.id);
      expect(read).toMatchObject({ id: exited.id, status: "exited", resumable: false });
      const transcript = await get(
        arranged.harness.base,
        `/api/v1/sessions/${exited.id}/transcript`,
        arranged.token,
      );
      expect(transcript.status, await transcript.clone().text()).toBe(200);
    });
  });

  it("cancels an input that was on the wire when it was archived, instead of sending it again", async () => {
    await withFleet(
      async (arranged) => {
        const session = await startIdleSession(arranged, "hello");
        arranged.wire.answering(() => undefined);
        const unanswered = sendInput(arranged, session.id, { text: "on the wire" });
        const [sent] = await waitForFrames<SessionInput>(arranged.wire, "sessionInput", 1);
        // Archiving cancels only the inputs still waiting; this one was sent.
        await archive(arranged, session.id);

        // The runner refuses the input after the caller stopped waiting,
        // while the session is still idle.
        expect((await unanswered).status).toBe(200);
        arranged.wire.release({ error: new InputNotDelivered({ message: "pi refused it" }) });
        await waitUntil("settled the input", async () => {
          const found = (await listInputs(arranged, session.id)).find(
            (one) => one.id === sent!.requestId,
          );
          return found?.status === "cancelled" ? found : undefined;
        });
        await arranged.harness.runWithLiveSessions(
          Effect.flatMap(Live, (live) => live.deliverQueuedInput(session.id)),
        );

        const [row] = (await listInputs(arranged, session.id)).filter(
          (one) => one.id === sent!.requestId,
        );
        expect(row).toMatchObject({ status: "cancelled" });
        expect(listInputFrames(arranged.wire)).toHaveLength(1);
      },
      { eventRoutingInterval: NO_TICK, inputDeadline: EXPIRING_INPUT_DEADLINE },
    );
  });

  it("refuses a repeat of a keyed session.input once the session is archived", async () => {
    await withFleet(async (arranged) => {
      const session = await startIdleSession(arranged, "hello");
      const first = await sendInput(arranged, session.id, { text: "once", dedupKey: "key-1" });
      expect(first.status, await first.clone().text()).toBe(200);
      await archive(arranged, session.id);
      const sentBefore = listInputFrames(arranged.wire).length;

      await expectArchivedRefusal(
        await sendInput(arranged, session.id, { text: "once", dedupKey: "key-1" }),
      );

      expect(listInputFrames(arranged.wire)).toHaveLength(sentBefore);
    });
  });

  it("refuses answers to its open Requests and sends nothing to the runner", async () => {
    await withFleet(async (arranged) => {
      const parked = await startParkedSession(arranged);
      await archive(arranged, parked.id);

      await expectArchivedRefusal(
        await respondToApprovalRequest(arranged, parked.id, {
          requestId: REQUEST_ID,
          decision: "allow",
        }),
      );
      expect(
        listFrames<SessionRespondToApprovalRequest>(
          arranged.wire,
          "sessionRespondToApprovalRequest",
        ),
      ).toEqual([]);
    });
    await withFleet(async (arranged) => {
      const asking = await startQuestionSession(arranged);
      await archive(arranged, asking.id);

      await expectArchivedRefusal(
        await respondToQuestion(arranged, asking.id, { requestId: REQUEST_ID, answers: ANSWERS }),
      );
      expect(
        listFrames<SessionRespondToQuestion>(arranged.wire, "sessionRespondToQuestion"),
      ).toEqual([]);
    });
  });

  it("opens no Request and raises no notification for a Request it reports after it was archived", async () => {
    await withFleet(async (arranged) => {
      const session = await startSession(arranged, "hello");
      await archive(arranged, session.id);

      reportEvent(arranged.wire, 2, {
        eventId: crypto.randomUUID(),
        sessionId: session.id,
        at,
        _tag: "request.opened",
        request: {
          requestId: REQUEST_ID,
          itemId: "i1",
          kind: "command_approval",
          decisions: DECISIONS,
          detail: { command: "ls -la" },
        },
      });

      // The event is recorded in the stream, and opens nothing.
      await waitUntil("recorded the late request", async () =>
        (await readStreamRows(arranged.harness, session.id)).find(
          (row) => row.tag === "request.opened",
        ),
      );
      expect((await readSession(arranged, session.id)).openRequests).toEqual([]);
      expect(await readApprovalNotifications(arranged, session.id)).toEqual([]);
    });
  });

  it("closes an async question it held when it was archived once it exits", async () => {
    await withFleet(async (arranged) => {
      const session = await startQuestionSession(arranged, true);
      reportEvent(arranged.wire, 4, {
        eventId: crypto.randomUUID(),
        sessionId: session.id,
        at,
        _tag: "turn.completed",
        turnId: "t1",
        state: "completed",
      });
      const idle = await waitForSession(arranged, session.id, (one) => one.status === "idle");
      expect(idle.openRequests).toMatchObject([{ requestId: REQUEST_ID, async: true }]);
      await archive(arranged, session.id);

      reportExited(arranged.wire, session.id, 5);

      const exited = await waitForSession(arranged, session.id, (one) => one.status === "exited");
      expect(exited.openRequests).toEqual([]);
    });
  });

  it("releases its workspace lease as archived when it exits, for the archived window", async () => {
    await withFleet(async (arranged) => {
      const session = await startIdleSession(arranged, "hello");
      await holdWorkspace(arranged, session.id);
      await archive(arranged, session.id);
      expect(await readLeases(arranged, session.id)).toMatchObject([{ released_at: null }]);

      arranged.wire.send({
        _tag: "sessionsReport",
        sessions: [
          {
            sessionId: session.id,
            nativeSessionId: "native-1",
            providerAccountId: session.providerAccountId,
          },
        ],
      });
      await waitForSession(arranged, session.id, (one) => one.nativeSessionId !== null);
      reportExited(arranged.wire, session.id, 4);
      await waitForSession(arranged, session.id, (one) => one.status === "exited");

      const [lease] = await readLeases(arranged, session.id);
      expect(lease).toMatchObject({ retention: "archived" });
      expect(lease!.released_at).not.toBeNull();
      expect(Date.parse(lease!.kept_until!) - Date.parse(lease!.released_at!)).toBe(
        7 * 24 * 3_600_000,
      );
    });
  });

  it("is told to stop again when a runner's report lists it live, once, and stays as it is", async () => {
    await withFleet(async (arranged) => {
      const gone = await startAndEndSession(arranged, "already exited");
      const live = await startIdleSession(arranged, "still running");
      await holdWorkspace(arranged, live.id);
      await archive(arranged, live.id);
      await archive(arranged, gone.id);

      reportHeldSessions(arranged.wire, arranged, [live.id, gone.id]);
      const first = await waitForFrames<SessionStopFrame>(arranged.wire, "sessionStop", 2);
      expect(first.map((frame) => frame.sessionId).sort()).toEqual([live.id, gone.id].sort());

      // After a reconnect the runner reports the same process again.
      reportHeldSessions(arranged.wire, arranged, [live.id]);
      const second = await waitForFrames<SessionStopFrame>(arranged.wire, "sessionStop", 3);
      expect(second[2]).toEqual({ _tag: "sessionStop", sessionId: live.id });
      expect((await readSession(arranged, live.id)).status).toBe("idle");
      expect(await readLeases(arranged, live.id)).toMatchObject([{ released_at: null }]);
    });
  });
});
