/**
 * Tests the notification service against a migrated test database: who
 * may create and withdraw a notification, what the service stamps on it, how
 * the list filters and pages, and the describe lines the user reads. Taking
 * an answer is tested here only for what HTTP cannot reach: two answers at
 * once, an operation that resolves the decision itself, and a caller that is
 * a run. The notifier is tested in `notifier.test.ts`.
 *
 * The mute key comes from the caller: a session's actor names the assistant it
 * speaks for, and a run's actor names the workflow it was started from.
 */
import { describe, expect, it } from "vitest";
import { Deferred, Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/sql/SqlClient";
import {
  createNotFoundError,
  type AnswerOperation,
  type BoundAction,
  type Grant,
  type Notification,
  type NotificationCreateInput,
  type SortDirection,
} from "@hercule/contract";
import { CurrentActor, type Actor } from "../actor";
import { withTransaction, type Change } from "../db";
import { buildAnnouncementRecorder, TestDatabase } from "../db/testing";
import { AuditLogLayer } from "../events";
import { readEventsOfKind } from "../events/testing";
import { BoundOperations, type BoundOperationError } from "../bound-actions";
import { NotificationService, NotificationServiceLayer } from "./index";
import { Notifier, NotifierLayer } from "./notifier";
import { notificationRepository } from "./repository";
import {
  insertOpenDecision,
  NoSignalBuildFailuresLayer,
  NotificationServiceTestLayer,
  readStoredNotification,
} from "./testing";

type Deps = NotificationService | SqlClient.SqlClient;

const layer = NotificationServiceTestLayer.pipe(
  Layer.provideMerge(AuditLogLayer),
  Layer.provideMerge(TestDatabase),
);

const ASSISTANT_ID = "0199e0e7-0000-7000-8000-00000000a001";
const WORKFLOW_ID = "0199e0e7-0000-7000-8000-00000000f001";
const PROFILE_ID = "0199e0e7-0000-7000-8000-00000000d001";

/** A session that speaks for the assistant `ASSISTANT_ID`. */
const ASSISTANT_SESSION_ID = "0199e0e7-0000-7000-8000-00000000a501";
/** A session that is part of no conversation. */
const PLAIN_SESSION_ID = "0199e0e7-0000-7000-8000-00000000b501";
/** A second session in no conversation, which produced nothing. */
const OTHER_SESSION_ID = "0199e0e7-0000-7000-8000-00000000b502";

/** A run started from the stored workflow `WORKFLOW_ID`. */
const WORKFLOW_RUN_ID = "0199e0e7-0000-7000-8000-00000000e001";
/** A run of a workflow sent with the request, so it has no stored workflow. */
const SENT_RUN_ID = "0199e0e7-0000-7000-8000-00000000e002";

const TASK_ID = "0199e0e7-0000-7000-8000-000000007a51";
const UNKNOWN_ID = "0199e0e7-9999-7000-8000-000000000000";

/** A minute, so two notifications never share a `createdAt` by accident. */
const A_MINUTE = 60_000;

const NOTIFICATION_GRANTS: ReadonlyArray<Grant> = ["notification.read", "notification.write"];

const USER: Actor = {
  _tag: "user",
  userId: "0199e0e7-0000-7000-8000-000000000000",
  credential: { kind: "login", id: "0199e0e7-0001-7000-8000-000000000000", tokenHash: "x" },
};

/**
 * Builds the actor of a session whose profile holds `grants`, speaking for no
 * assistant unless `assistantId` is given.
 */
const buildSessionActor = (
  sessionId: string,
  grants: ReadonlyArray<Grant> = NOTIFICATION_GRANTS,
  assistantId: string | null = null,
): Actor => ({
  _tag: "session",
  sessionId,
  profileId: PROFILE_ID,
  grants,
  profileGrants: grants,
  assistantId,
  agentId: null,
});

const ASSISTANT_SESSION = buildSessionActor(
  ASSISTANT_SESSION_ID,
  NOTIFICATION_GRANTS,
  ASSISTANT_ID,
);
const PLAIN_SESSION = buildSessionActor(PLAIN_SESSION_ID);
const OTHER_SESSION = buildSessionActor(OTHER_SESSION_ID);
const WORKFLOW_RUN: Actor = {
  _tag: "run",
  runId: WORKFLOW_RUN_ID,
  stepId: "notify",
  workflowId: WORKFLOW_ID,
};
const SENT_RUN: Actor = { _tag: "run", runId: SENT_RUN_ID, stepId: "notify", workflowId: null };

/** A decision: two answers, about one task. */
const DECISION: NotificationCreateInput = {
  kind: "triage.proposal",
  title: "Start a bugfix run for #42?",
  body: "The issue has a stack trace and a failing test.",
  subject: [{ kind: "task", id: TASK_ID }],
  actions: [
    {
      id: "start",
      label: "Start Bugfix",
      operation: { op: "run.start", input: { workflowId: WORKFLOW_ID } },
      primary: true,
    },
    { id: "dismiss", label: "Dismiss", operation: null },
  ],
};

/** An informational notification: no answers, no body, no subject. */
const INFORMATIONAL: NotificationCreateInput = {
  kind: "triage.fyi",
  title: "Closed three duplicate issues",
};

/**
 * Runs an effect on a fresh database, on a `TestClock`. The effect
 * runs with no actor; each call inside it picks its caller with `actAs`.
 */
const run = <A, E>(effect: Effect.Effect<A, E, Deps>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(layer), Effect.provide(TestClock.layer())));

/** Runs an effect like `run` does, and also returns every change announced after a commit. */
const runRecordingAnnouncements = async <A, E>(
  effect: Effect.Effect<A, E, Deps>,
): Promise<{ readonly value: A; readonly announced: ReadonlyArray<Change> }> => {
  const { listener, announced } = buildAnnouncementRecorder();
  const value = await run(effect.pipe(Effect.provide(listener)));
  return { value, announced };
};

/** Runs one call as `actor`. */
const actAs = <A, E, R>(actor: Actor, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.provideService(effect, CurrentActor, actor);

/** Creates a notification as `actor` and returns it as the user reads it. */
const createAndRead = (actor: Actor, input: NotificationCreateInput) =>
  Effect.gen(function* () {
    const notifications = yield* NotificationService;
    const { notificationId } = yield* actAs(actor, notifications.create(input));
    return yield* actAs(USER, notifications.read(notificationId));
  });

/**
 * Casts input that a caller can send over the wire but the types here rule
 * out. Rejecting such input is the service's job, so the test must be able to
 * pass it in.
 */
const castMalformedInput = <T>(input: unknown): T => input as T;

describe("notification.create", () => {
  it("stamps producer, muteKey, status, and ignores forged producer/muteKey across session, assistant, workflow run, and sent run", async () => {
    const result = await run(
      Effect.gen(function* () {
        return {
          assistantDecision: yield* createAndRead(ASSISTANT_SESSION, DECISION),
          informational: yield* createAndRead(PLAIN_SESSION, INFORMATIONAL),
          plainDecision: yield* createAndRead(PLAIN_SESSION, DECISION),
          workflowRun: yield* createAndRead(WORKFLOW_RUN, DECISION),
          sentRun: yield* createAndRead(SENT_RUN, INFORMATIONAL),
          forged: yield* createAndRead(
            PLAIN_SESSION,
            castMalformedInput({
              ...INFORMATIONAL,
              producer: { type: "core" },
              muteKey: `workflow:${WORKFLOW_ID}`,
            }),
          ),
        };
      }),
    );

    expect(result.assistantDecision).toEqual({
      id: result.assistantDecision.id,
      kind: DECISION.kind,
      title: DECISION.title,
      body: DECISION.body,
      producer: { type: "session", sessionId: ASSISTANT_SESSION_ID },
      muteKey: `assistant:${ASSISTANT_ID}`,
      subject: DECISION.subject,
      actions: [
        { ...DECISION.actions![0]!, describeLine: [{ kind: "text", text: "run.start" }] },
        { ...DECISION.actions![1]!, describeLine: [{ kind: "text", text: "Does nothing" }] },
      ],
      status: "open",
      createdAt: result.assistantDecision.createdAt,
    });
    expect(result.assistantDecision.createdAt).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
    );

    expect(result.informational.status).toBe("resolved");
    expect(result.informational.actions).toEqual([]);
    expect(result.informational.subject).toEqual([]);
    expect("resolution" in result.informational).toBe(false);
    expect("body" in result.informational).toBe(false);

    expect(result.plainDecision.producer).toEqual({ type: "session", sessionId: PLAIN_SESSION_ID });
    expect("muteKey" in result.plainDecision).toBe(false);

    expect(result.workflowRun.producer).toEqual({
      type: "run",
      runId: WORKFLOW_RUN_ID,
      stepId: "notify",
    });
    expect(result.workflowRun.muteKey).toBe(`workflow:${WORKFLOW_ID}`);

    expect(result.sentRun.producer).toEqual({ type: "run", runId: SENT_RUN_ID, stepId: "notify" });
    expect("muteKey" in result.sentRun).toBe(false);

    expect(result.forged.producer).toEqual({ type: "session", sessionId: PLAIN_SESSION_ID });
    expect("muteKey" in result.forged).toBe(false);
  });

  it("records one audit entry stamped with the producer, and announces the new notification", async () => {
    const { value, announced } = await runRecordingAnnouncements(
      Effect.gen(function* () {
        const notifications = yield* NotificationService;
        const fromSession = yield* actAs(PLAIN_SESSION, notifications.create(DECISION));
        const fromRun = yield* actAs(WORKFLOW_RUN, notifications.create(INFORMATIONAL));
        return { fromSession, fromRun, entries: yield* readEventsOfKind("notification.created") };
      }),
    );

    expect(value.entries.map((entry) => [entry.actor, entry.payload])).toEqual([
      [
        `session:${PLAIN_SESSION_ID}`,
        {
          notificationId: value.fromSession.notificationId,
          kind: DECISION.kind,
          producer: { type: "session", sessionId: PLAIN_SESSION_ID },
        },
      ],
      [
        `run:${WORKFLOW_RUN_ID}`,
        {
          notificationId: value.fromRun.notificationId,
          kind: INFORMATIONAL.kind,
          producer: { type: "run", runId: WORKFLOW_RUN_ID, stepId: "notify" },
        },
      ],
    ]);
    expect(announced).toEqual([
      { _tag: "event" },
      {
        _tag: "record",
        topic: "notification",
        id: value.fromSession.notificationId,
        kind: "created",
      },
      { _tag: "event" },
      { _tag: "record", topic: "notification", id: value.fromRun.notificationId, kind: "created" },
    ]);
  });

  it("refuses the user, core.* kinds, duplicate action ids, and multiple primary actions, writing nothing", async () => {
    const result = await run(
      Effect.gen(function* () {
        const notifications = yield* NotificationService;
        const userErr = yield* Effect.flip(actAs(USER, notifications.create(DECISION)));
        const coreSession = yield* Effect.flip(
          actAs(PLAIN_SESSION, notifications.create({ ...INFORMATIONAL, kind: "core.run-failed" })),
        );
        const coreRun = yield* Effect.flip(
          actAs(
            WORKFLOW_RUN,
            notifications.create({ ...INFORMATIONAL, kind: "core.plugin-error" }),
          ),
        );
        const dupAction = yield* Effect.flip(
          actAs(
            PLAIN_SESSION,
            notifications.create({
              ...DECISION,
              actions: [
                { id: "start", label: "Start", operation: null },
                { id: "start", label: "Start again", operation: null },
              ],
            }),
          ),
        );
        const multiPrimary = yield* Effect.flip(
          actAs(
            PLAIN_SESSION,
            notifications.create({
              ...DECISION,
              actions: [
                { id: "start", label: "Start", operation: null, primary: true },
                { id: "stop", label: "Stop", operation: null, primary: true },
              ],
            }),
          ),
        );
        return {
          userErr,
          coreSession,
          coreRun,
          dupAction,
          multiPrimary,
          listed: (yield* actAs(USER, notifications.query({}))).items,
        };
      }),
    );

    expect(result.userErr).toMatchObject({
      error: {
        code: "forbidden",
        message: expect.stringMatching(/message to you/) as unknown,
        details: { grant: "notification.write" },
      },
    });
    for (const err of [result.coreSession, result.coreRun]) {
      expect(err).toMatchObject({
        error: { code: "validation", details: { issues: [{ path: ["kind"] }] } },
      });
    }
    for (const err of [result.dupAction, result.multiPrimary]) {
      expect(err).toMatchObject({ error: { code: "validation" } });
    }
    expect(result.listed).toEqual([]);
  });
});

describe("notification.read", () => {
  it("returns NotFound for unknown id and shows sessions and runs every notification regardless of producer", async () => {
    const result = await run(
      Effect.gen(function* () {
        const notifications = yield* NotificationService;
        const missing = yield* Effect.flip(actAs(USER, notifications.read(UNKNOWN_ID)));
        const created = [
          (yield* actAs(PLAIN_SESSION, notifications.create(DECISION))).notificationId,
          (yield* actAs(OTHER_SESSION, notifications.create(INFORMATIONAL))).notificationId,
          (yield* actAs(SENT_RUN, notifications.create(INFORMATIONAL))).notificationId,
        ];
        return {
          missing,
          created,
          readBySession: yield* actAs(PLAIN_SESSION, notifications.read(created[1]!)),
          listedByRun: (yield* actAs(WORKFLOW_RUN, notifications.query({}))).items,
        };
      }),
    );

    expect(result.missing).toMatchObject({ error: { code: "not_found" } });
    expect(result.readBySession.id).toBe(result.created[1]);
    expect(result.listedByRun.map((notification) => notification.id).sort()).toEqual(
      [...result.created].sort(),
    );
  });
});

describe("notification.withdraw", () => {
  it("resolves the producer's open decision as withdrawn, audits, and announces update", async () => {
    const { value, announced } = await runRecordingAnnouncements(
      Effect.gen(function* () {
        const notifications = yield* NotificationService;
        const { notificationId } = yield* actAs(PLAIN_SESSION, notifications.create(DECISION));
        yield* TestClock.adjust(A_MINUTE);
        const returned = yield* actAs(
          PLAIN_SESSION,
          notifications.withdraw({ id: notificationId, reason: "answered in the session" }),
        );
        return {
          notificationId,
          returned,
          stored: yield* actAs(USER, notifications.read(notificationId)),
          entries: yield* readEventsOfKind("notification.withdrawn"),
        };
      }),
    );

    const stamp = `session:${PLAIN_SESSION_ID}`;
    expect(value.returned.status).toBe("resolved");
    expect(value.returned.resolution).toEqual({
      kind: "withdrawn",
      actor: stamp,
      origin: stamp,
      reason: "answered in the session",
      at: value.returned.resolution!.at,
    });
    expect(value.returned.resolution!.at > value.returned.createdAt).toBe(true);
    expect(value.returned).toEqual(value.stored);
    expect(value.entries.map((entry) => [entry.actor, entry.payload])).toEqual([
      [stamp, { notificationId: value.returned.id, reason: "answered in the session" }],
    ]);
    expect(announced.slice(2)).toEqual([
      { _tag: "event" },
      { _tag: "record", topic: "notification", id: value.notificationId, kind: "updated" },
    ]);
  });

  it("refuses unknown id, runs, non-producers, informational, already-resolved, and invalid reasons", async () => {
    const result = await run(
      Effect.gen(function* () {
        const notifications = yield* NotificationService;
        const missing = yield* Effect.flip(
          actAs(PLAIN_SESSION, notifications.withdraw({ id: UNKNOWN_ID, reason: "gone" })),
        );
        const runDecision = (yield* actAs(WORKFLOW_RUN, notifications.create(DECISION)))
          .notificationId;
        const runWithdraw = yield* Effect.flip(
          actAs(WORKFLOW_RUN, notifications.withdraw({ id: runDecision, reason: "done" })),
        );
        const runStored = yield* actAs(USER, notifications.read(runDecision));

        const decision = (yield* actAs(PLAIN_SESSION, notifications.create(DECISION)))
          .notificationId;
        const otherSession = yield* Effect.flip(
          actAs(OTHER_SESSION, notifications.withdraw({ id: decision, reason: "not mine" })),
        );
        const userWithdraw = yield* Effect.flip(
          actAs(USER, notifications.withdraw({ id: decision, reason: "not mine" })),
        );
        const emptyReason = yield* Effect.flip(
          actAs(PLAIN_SESSION, notifications.withdraw({ id: decision, reason: "" })),
        );
        const multiLineReason = yield* Effect.flip(
          actAs(
            PLAIN_SESSION,
            notifications.withdraw({ id: decision, reason: "first line\nsecond line" }),
          ),
        );
        yield* actAs(PLAIN_SESSION, notifications.withdraw({ id: decision, reason: "first" }));
        const twice = yield* Effect.flip(
          actAs(PLAIN_SESSION, notifications.withdraw({ id: decision, reason: "second" })),
        );
        const resolvedStored = yield* actAs(USER, notifications.read(decision));

        const info = (yield* actAs(PLAIN_SESSION, notifications.create(INFORMATIONAL)))
          .notificationId;
        const infoWithdraw = yield* Effect.flip(
          actAs(PLAIN_SESSION, notifications.withdraw({ id: info, reason: "done" })),
        );
        return {
          missing,
          runWithdraw,
          runStored,
          otherSession,
          userWithdraw,
          emptyReason,
          multiLineReason,
          twice,
          resolvedStored,
          infoWithdraw,
        };
      }),
    );

    expect(result.missing).toMatchObject({ error: { code: "not_found" } });
    expect(result.runWithdraw).toMatchObject({
      error: {
        code: "forbidden",
        message: expect.stringMatching(/run cannot withdraw/) as unknown,
        details: { grant: "notification.write" },
      },
    });
    expect(result.runStored.status).toBe("open");
    for (const err of [result.otherSession, result.userWithdraw]) {
      expect(err).toMatchObject({
        error: {
          code: "forbidden",
          message: expect.stringMatching(/only the producer/) as unknown,
        },
      });
    }
    for (const err of [result.emptyReason, result.multiLineReason]) {
      expect(err).toMatchObject({
        error: { code: "validation", details: { issues: [{ path: ["reason"] }] } },
      });
    }
    expect(result.twice).toMatchObject({
      error: {
        code: "invalid_state",
        message: expect.stringMatching(/already resolved/) as unknown,
      },
    });
    expect(result.resolvedStored.resolution?.reason).toBe("first");
    expect(result.infoWithdraw).toMatchObject({
      error: {
        code: "invalid_state",
        message: expect.stringMatching(/informational notification has no question/) as unknown,
      },
    });
  });
});

/**
 * Creates three notifications a minute apart: an open decision, an
 * informational one, then a second decision of the same kind. Returns them in
 * the order they were created.
 */
const withThreeNotifications = Effect.gen(function* () {
  const created: Array<Notification> = [];
  for (const input of [
    { ...DECISION, title: "first" },
    { ...INFORMATIONAL, title: "second" },
    { ...DECISION, title: "third" },
  ]) {
    created.push(yield* createAndRead(PLAIN_SESSION, input));
    yield* TestClock.adjust(A_MINUTE);
  }
  return created;
});

/** Returns the titles of the notifications, in the order given. */
const listTitles = (items: ReadonlyArray<Notification>) => items.map((item) => item.title);

describe("notification.query", () => {
  it("sorts, filters by kind/status/since, pages in both directions, and rejects malformed or mismatched cursors", async () => {
    const result = await run(
      Effect.gen(function* () {
        const notifications = yield* NotificationService;
        const [, second] = yield* withThreeNotifications;
        const query = (filter: Parameters<typeof notifications.query>[0]) =>
          Effect.map(actAs(USER, notifications.query(filter)), (page) => listTitles(page.items));
        const newest = yield* actAs(USER, notifications.query({}));
        const oldest = yield* actAs(
          USER,
          notifications.query({ sort: [{ field: "createdAt", direction: "asc" }] }),
        );
        const filters = {
          byKind: yield* query({ kind: DECISION.kind }),
          open: yield* query({ status: "open" }),
          resolved: yield* query({ status: "resolved" }),
          since: yield* query({ since: second!.createdAt }),
          openSince: yield* query({ status: "open", since: second!.createdAt }),
          none: yield* query({ kind: "triage.never-used" }),
        };
        const firstPage = yield* actAs(USER, notifications.query({ limit: 1 }));
        const cursorErrors = [
          yield* Effect.flip(actAs(USER, notifications.query({ cursor: "not-a-cursor" }))),
          yield* Effect.flip(
            actAs(
              USER,
              notifications.query({
                cursor: firstPage.nextCursor!,
                sort: [{ field: "createdAt", direction: "asc" }],
              }),
            ),
          ),
        ];
        yield* withThreeNotifications;
        const walk = (direction: SortDirection) =>
          Effect.gen(function* () {
            const titles: Array<string> = [];
            let cursor: string | undefined;
            for (let page = 0; page < 10; page++) {
              const res = yield* actAs(
                USER,
                notifications.query({
                  limit: 2,
                  sort: [{ field: "createdAt", direction }],
                  ...(cursor === undefined ? {} : { cursor }),
                }),
              );
              expect(res.items.length).toBeLessThanOrEqual(2);
              titles.push(...listTitles(res.items));
              cursor = res.nextCursor;
              if (cursor === undefined) return titles;
            }
            throw new Error("the listing never ended");
          });
        return {
          newest,
          oldest,
          filters,
          cursorErrors,
          desc: yield* walk("desc"),
          asc: yield* walk("asc"),
        };
      }),
    );

    expect(listTitles(result.newest.items)).toEqual(["third", "second", "first"]);
    expect(result.newest.nextCursor).toBeUndefined();
    expect(listTitles(result.oldest.items)).toEqual(["first", "second", "third"]);
    expect(result.filters).toEqual({
      byKind: ["third", "first"],
      open: ["third", "first"],
      resolved: ["second"],
      since: ["third", "second"],
      openSince: ["third"],
      none: [],
    });
    expect(result.asc).toEqual(["first", "second", "third", "first", "second", "third"]);
    expect(result.desc).toEqual([...result.asc].reverse());
    for (const error of result.cursorErrors) {
      expect(error).toMatchObject({
        error: { code: "validation", details: { issues: [{ path: ["cursor"] }] } },
      });
    }
  });
});

describe("notification.create with bound operations and producer-only answers", () => {
  const refuseAnswer = (actor: Actor, operation: { op: string; input: unknown }) =>
    Effect.flatMap(NotificationService, (notifications) =>
      Effect.flip(
        actAs(
          actor,
          notifications.create({
            ...DECISION,
            actions: [{ id: "answer", label: "Answer", operation }],
          }),
        ),
      ),
    );

  it("validates bound operations, expands 'me' for sessions (not runs), enforces core-only ops and session.input scoping", async () => {
    const result = await run(
      Effect.gen(function* () {
        const notifications = yield* NotificationService;
        const badOp = yield* Effect.flip(
          actAs(
            PLAIN_SESSION,
            notifications.create({
              ...DECISION,
              actions: [
                {
                  id: "delete",
                  label: "Delete the task",
                  operation: { op: "task.delete", input: { id: TASK_ID } },
                },
              ],
            }),
          ),
        );
        const badInput = yield* Effect.flip(
          actAs(
            PLAIN_SESSION,
            notifications.create({
              ...DECISION,
              actions: [
                { id: "dismiss", label: "Dismiss", operation: null },
                {
                  id: "start",
                  label: "Start",
                  operation: { op: "run.start", input: { workflowId: 42 } },
                },
              ],
            }),
          ),
        );
        const meSession = yield* createAndRead(PLAIN_SESSION, {
          ...DECISION,
          actions: [
            {
              id: "continue",
              label: "Continue",
              operation: { op: "session.input", input: { sessionId: "me", text: "continue" } },
            },
          ],
        });
        const meRun = yield* refuseAnswer(WORKFLOW_RUN, {
          op: "session.input",
          input: { sessionId: "me", text: "continue" },
        });
        const approvalOp = {
          op: "session.respondToApprovalRequest",
          input: { sessionId: PLAIN_SESSION_ID, requestId: "req-1", decision: "allow" },
        };
        const permOp = {
          op: "permission.decide",
          input: { requestId: PLAIN_SESSION_ID, outcome: "profile" },
        };
        const coreOnlyErrors = {
          approvalSession: yield* refuseAnswer(PLAIN_SESSION, approvalOp),
          approvalRun: yield* refuseAnswer(WORKFLOW_RUN, approvalOp),
          permSession: yield* refuseAnswer(PLAIN_SESSION, permOp),
          permRun: yield* refuseAnswer(WORKFLOW_RUN, permOp),
        };
        const otherSessionInput = yield* refuseAnswer(PLAIN_SESSION, {
          op: "session.input",
          input: { sessionId: OTHER_SESSION_ID, text: "continue" },
        });
        const assistantSessionInput = yield* refuseAnswer(ASSISTANT_SESSION, {
          op: "session.input",
          input: { sessionId: "me", text: "continue" },
        });
        const runAnySession = yield* createAndRead(WORKFLOW_RUN, {
          ...DECISION,
          actions: [
            {
              id: "continue",
              label: "Continue",
              operation: {
                op: "session.input",
                input: { sessionId: PLAIN_SESSION_ID, text: "continue" },
              },
            },
          ],
        });
        return {
          badOp,
          badInput,
          meSession,
          meRun,
          coreOnlyErrors,
          otherSessionInput,
          assistantSessionInput,
          runAnySession,
        };
      }),
    );

    expect(result.badOp).toMatchObject({
      error: {
        code: "validation",
        details: { issues: [{ path: ["actions", "0", "operation", "op"] }] },
      },
    });
    expect(result.badInput).toMatchObject({
      error: {
        code: "validation",
        details: { issues: [{ path: ["actions", "1", "operation", "input", "workflowId"] }] },
      },
    });
    expect(result.meSession.actions[0]!.operation).toEqual({
      op: "session.input",
      input: { sessionId: PLAIN_SESSION_ID, text: "continue" },
    });
    expect(result.meRun).toMatchObject({
      error: {
        code: "validation",
        details: { issues: [{ path: ["actions", "0", "operation", "input", "sessionId"] }] },
      },
    });
    for (const err of [result.coreOnlyErrors.approvalSession, result.coreOnlyErrors.approvalRun]) {
      expect(err).toMatchObject({
        error: {
          code: "validation",
          details: {
            issues: [
              {
                path: ["actions", "0", "operation", "op"],
                message: expect.stringMatching(
                  /core raises .* bind session.input instead/,
                ) as unknown,
              },
            ],
          },
        },
      });
    }
    for (const err of [result.coreOnlyErrors.permSession, result.coreOnlyErrors.permRun]) {
      expect(err).toMatchObject({
        error: {
          code: "validation",
          details: {
            issues: [
              {
                path: ["actions", "0", "operation", "op"],
                message: expect.stringMatching(
                  /core raises .* call permission.request instead/,
                ) as unknown,
              },
            ],
          },
        },
      });
    }
    expect(result.otherSessionInput).toMatchObject({
      error: {
        code: "validation",
        details: {
          issues: [
            {
              path: ["actions", "0", "operation", "input"],
              message: expect.stringMatching(/only to itself.*"me"/) as unknown,
            },
          ],
        },
      },
    });
    expect(result.assistantSessionInput).toMatchObject({
      error: {
        code: "validation",
        details: {
          issues: [
            {
              path: ["actions", "0", "operation", "input"],
              message: expect.stringMatching(
                /conversation\.send.*in the conversation instead/,
              ) as unknown,
            },
          ],
        },
      },
    });
    expect(result.runAnySession.actions[0]!.operation).toEqual({
      op: "session.input",
      input: { sessionId: PLAIN_SESSION_ID, text: "continue" },
    });
  });
});

describe("describe lines", () => {
  it("adds describe lines only on open decisions for the user, and explains invalid stored answers", async () => {
    const result = await run(
      Effect.gen(function* () {
        const notifications = yield* NotificationService;
        const sql = yield* SqlClient.SqlClient;
        const { notificationId } = yield* actAs(PLAIN_SESSION, notifications.create(DECISION));
        const open = yield* actAs(USER, notifications.read(notificationId));
        const listed = (yield* actAs(USER, notifications.query({}))).items[0]!;
        const sessionRead = yield* actAs(PLAIN_SESSION, notifications.read(notificationId));
        const sessionListed = (yield* actAs(PLAIN_SESSION, notifications.query({}))).items[0]!;
        yield* actAs(PLAIN_SESSION, notifications.withdraw({ id: notificationId, reason: "done" }));
        const withdrawn = yield* actAs(USER, notifications.read(notificationId));

        const invalidStored = yield* withTransaction(
          sql,
          (yield* notificationRepository).insert({
            kind: "triage.proposal",
            title: "Delete the duplicate?",
            producer: { type: "session", sessionId: PLAIN_SESSION_ID },
            subject: [],
            actions: [
              {
                id: "delete",
                label: "Delete",
                operation: { op: "task.delete", input: { id: TASK_ID } },
              },
            ],
            status: "open",
            createdAt: "2026-01-01T00:00:00.000Z",
          }),
        );
        const invalidRead = yield* actAs(USER, notifications.read(invalidStored.id));
        return { open, listed, sessionRead, sessionListed, withdrawn, invalidRead };
      }),
    );

    expect(result.open.actions.map((action) => action.describeLine)).toEqual([
      [{ kind: "text", text: "run.start" }],
      [{ kind: "text", text: "Does nothing" }],
    ]);
    expect(result.listed.actions).toEqual(result.open.actions);
    expect(result.withdrawn.actions).toEqual(DECISION.actions);
    expect(result.sessionRead.actions).toEqual(DECISION.actions);
    expect(result.sessionListed.actions).toEqual(DECISION.actions);
    expect(result.invalidRead.actions[0]!.describeLine).toEqual([
      {
        kind: "text",
        text: "Cannot be taken: An answer on a notification cannot run task.delete. An answer on a notification can run one of: permission.decide, task.update, run.start, trigger.resume, session.input, session.respondToApprovalRequest.",
      },
    ]);
  });
});

describe("notification.act", () => {
  const RENAME: BoundAction = {
    id: "rename",
    label: "Rename",
    operation: { op: "task.update", input: { taskId: TASK_ID, title: "Renamed" } },
  };

  /** Runs one operation for a test. It is handed the notifier, so it can resolve decisions. */
  type RunOperation = (
    operation: AnswerOperation,
    notifier: Notifier["Service"],
  ) => Effect.Effect<void, BoundOperationError>;

  /**
   * Builds the notification service over a real database and a fake port
   * whose `run` calls `run`.
   */
  const buildLayer = (run: RunOperation) =>
    NotificationServiceLayer.pipe(
      Layer.provide(
        Layer.effect(BoundOperations)(
          Effect.gen(function* () {
            const notifier = yield* Notifier;
            return BoundOperations.of({
              check: () => Effect.die("the notification service checks its own answers"),
              run: (operation) => Effect.as(run(operation, notifier), undefined),
              runPluginAction: () => Effect.die("a notification's answer runs no plugin action"),
              describe: () => Effect.succeed([]),
            });
          }),
        ),
      ),
      Layer.provide(NoSignalBuildFailuresLayer),
      Layer.provideMerge(NotifierLayer),
      Layer.provideMerge(AuditLogLayer),
      Layer.provideMerge(TestDatabase),
    );

  /** Inserts an open decision about the task, whose one answer renames it. */
  const insertRenameDecision = insertOpenDecision({ kind: "task", id: TASK_ID }, [RENAME]);

  /**
   * Returns a `run` whose first call signals `entered`, waits for `release`,
   * then ends with `firstOutcome`. Later calls succeed at once. `calls`
   * counts every call.
   */
  const buildHeldRun = (firstOutcome: Effect.Effect<void, BoundOperationError>) => {
    const entered = Effect.runSync(Deferred.make<void>());
    const release = Effect.runSync(Deferred.make<void>());
    const counter = { calls: 0 };
    const run: RunOperation = () => {
      counter.calls += 1;
      return counter.calls === 1
        ? Effect.andThen(
            Effect.andThen(Deferred.succeed(entered, undefined), Deferred.await(release)),
            firstOutcome,
          )
        : Effect.void;
    };
    return { entered, release, counter, run };
  };

  /**
   * Takes the rename answer twice: the second answer is taken while the first
   * holds the transaction. Returns both results, and the number of calls to
   * `run` seen while the first still held it.
   */
  const actTwiceAtOnce = (held: ReturnType<typeof buildHeldRun>) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const notifications = yield* NotificationService;
        const id = yield* insertRenameDecision;
        const first = yield* Effect.forkChild(
          Effect.result(notifications.act({ id, actionId: "rename" })),
        );
        yield* Deferred.await(held.entered);
        const second = yield* Effect.forkChild(
          Effect.result(notifications.act({ id, actionId: "rename" })),
        );
        // Gives the second answer time to run if nothing held it back.
        yield* Effect.sleep("50 millis");
        const callsWhileHeld = held.counter.calls;
        yield* Deferred.succeed(held.release, undefined);
        return {
          first: yield* Fiber.join(first),
          second: yield* Fiber.join(second),
          callsWhileHeld,
        };
      }).pipe(Effect.provide(buildLayer(held.run)), Effect.provideService(CurrentActor, USER)),
    );

  it("lets a second answer wait for the first, and run once the first has failed", async () => {
    const held = buildHeldRun(Effect.fail(createNotFoundError("no such task")));

    const { first, second, callsWhileHeld } = await actTwiceAtOnce(held);

    expect(callsWhileHeld).toBe(1);
    expect(first).toMatchObject({ _tag: "Failure", failure: { error: { code: "not_found" } } });
    expect(second).toMatchObject({
      _tag: "Success",
      success: { resolution: { kind: "decided", actionId: "rename" } },
    });
    expect(held.counter.calls).toBe(2);
  });

  it("lets a second answer wait for the first, and refuses it once the first has resolved the decision", async () => {
    const held = buildHeldRun(Effect.void);

    const { first, second, callsWhileHeld } = await actTwiceAtOnce(held);

    expect(callsWhileHeld).toBe(1);
    expect(first).toMatchObject({
      _tag: "Success",
      success: { resolution: { kind: "decided", actionId: "rename" } },
    });
    expect(second).toMatchObject({
      _tag: "Failure",
      failure: {
        error: {
          code: "invalid_state",
          message: expect.stringMatching(/already resolved/) as unknown,
        },
      },
    });
    expect(held.counter.calls).toBe(1);
  });

  it("accepts an operation that resolves the decision itself with the same answer", async () => {
    // `session.respondToApprovalRequest` does this: it resolves the approval decision about
    // the request it answers, with the answer the user took.
    const stored = await Effect.runPromise(
      Effect.gen(function* () {
        const notifications = yield* NotificationService;
        const id = yield* insertRenameDecision;
        yield* notifications.act({ id, actionId: "rename" });
        return yield* readStoredNotification(id);
      }).pipe(
        Effect.provide(
          buildLayer((_, notifier) =>
            Effect.asVoid(notifier.answerDecisionsAbout({ kind: "task", id: TASK_ID }, "rename")),
          ),
        ),
        Effect.provideService(CurrentActor, USER),
      ),
    );

    expect(stored.resolution).toMatchObject({ kind: "decided", actionId: "rename" });
  });

  it("refuses a run, which passes every grant check, and leaves the decision open", async () => {
    let calls = 0;
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const notifications = yield* NotificationService;
        const id = yield* insertRenameDecision;
        const refused = yield* Effect.flip(
          actAs(SENT_RUN, notifications.act({ id, actionId: "rename" })),
        );
        return { refused, stored: yield* readStoredNotification(id) };
      }).pipe(
        Effect.provide(
          buildLayer(() =>
            Effect.sync(() => {
              calls += 1;
            }),
          ),
        ),
      ),
    );

    expect(outcome.refused).toMatchObject({
      error: {
        code: "forbidden",
        message: expect.stringMatching(/^only the user may take an answer/) as unknown,
      },
    });
    expect(outcome.stored.status).toBe("open");
    expect(calls).toBe(0);
  });
});
