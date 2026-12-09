/**
 * Tests the signal service against a migrated test database, with the
 * fake `BoundOperations` port: who may raise, act on, withdraw and mark done
 * a signal, the actions the core lays out beside the
 * raiser's, how each view filters and pages, and what each write records in
 * the audit log, and the Ignore Rule the core offers after a streak of Done.
 *
 * What an operation really does when the user takes an action, a plugin
 * action with a typed reply, and the real describe lines are tested over
 * HTTP in `signals.integration.test.ts`.
 */
import { describe, expect, it } from "vitest";
import { Effect, Fiber, Layer, Option } from "effect";
import { TestClock } from "effect/testing";
import { SqlClient } from "effect/sql";
import {
  decodeAnswerOperation,
  DONE_ACTION_ID,
  isQualifiedId,
  MAX_BOUND_INPUT_BYTES,
  MAX_SIGNAL_MATCH_VALUE_LENGTH,
  type BoundAction,
  type Grant,
  type Signal,
  type SignalEntity,
  type SignalMatch,
  type SignalRaiseInput,
  type SignalResolution,
  type WorkflowDefinition,
} from "@hercule/contract";
import { CurrentActor, type Actor } from "../actor";
import { BoundOperations } from "../bound-actions";
import { FakeBoundOperationsLayer } from "../bound-actions/testing";
import { mintUuid, uuidFromString, uuidToString, withTransaction } from "../db";
import { buildAnnouncementRecorder, inTransaction, TestDatabase } from "../db/testing";
import { AuditLogLayer } from "../events";
import { readEventsOfKind } from "../events/testing";
import { PluginHost, type RegisteredSignalKind } from "../plugins";
import { workflowRepository } from "../workflows";
import { ignoreRuleRepository } from "./ignore-rule-repository";
import {
  IgnoreRuleService,
  IgnoreRuleServiceLayer,
  signalRepository,
  SignalClaimsLayer,
  type SignalEntities,
  SignalService,
  SignalServiceLayer,
} from "./index";
import { buildSignalEntitiesDouble } from "./signal-entities.testing";

type Deps = SignalService | IgnoreRuleService | SqlClient.SqlClient;

/** The signal kind of the one plugin the stub host knows. */
const PLUGIN_KIND = "acme/asked";

/**
 * A plugin host that knows one signal kind, of the plugin Acme, with two
 * match fields. The signal service reads the host to name the plugin in a
 * Done's describe line and to word its Ignore Rule offer; the Ignore Rule
 * service reads it to check a new rule.
 */
const PluginHostStub = Layer.mock(PluginHost)({
  findSignalKind: (kind) =>
    Effect.succeed(
      kind === PLUGIN_KIND
        ? Option.some({
            kind,
            pluginId: "acme",
            pluginDisplayName: "Acme",
            label: "Question asked",
            matchFields: [
              { name: "repo", label: "Repository", path: "event.payload.repo" },
              { name: "author", label: "Author", path: "event.payload.author" },
            ],
          } as unknown as RegisteredSignalKind)
        : Option.none(),
    ),
});

/**
 * The fake `BoundOperations` port, except that `ignoreRule.create` really
 * creates the rule, so taking Ignore on the core's offer can be tested here.
 */
const IgnoreRuleCreatingOperationsLayer = Layer.effect(BoundOperations)(
  Effect.gen(function* () {
    const fake = yield* BoundOperations;
    const ignoreRules = yield* IgnoreRuleService;
    return BoundOperations.of({
      ...fake,
      run: (operation) =>
        operation.op === "ignoreRule.create"
          ? Effect.as(ignoreRules.create(operation.input), undefined)
          : fake.run(operation),
    });
  }),
).pipe(Layer.provide(FakeBoundOperationsLayer));

/**
 * The signal service and the Ignore Rule service, sharing one set of signal
 * claims as they do in the controller, so a rule created while an action
 * runs sees the action's claim.
 */
const buildSignalServices = (
  operations: Layer.Layer<BoundOperations, never, IgnoreRuleService>,
  entities: Layer.Layer<SignalEntities> = buildSignalEntitiesDouble().layer,
) =>
  SignalServiceLayer.pipe(
    Layer.provide(operations),
    Layer.provide(entities),
    Layer.provideMerge(IgnoreRuleServiceLayer),
    Layer.provide(SignalClaimsLayer),
    Layer.provide(PluginHostStub),
    Layer.provideMerge(AuditLogLayer),
    Layer.provideMerge(TestDatabase),
  );

const layer = buildSignalServices(IgnoreRuleCreatingOperationsLayer);

const USER: Actor = {
  _tag: "user",
  userId: "0199e0e7-0000-7000-8000-000000000000",
  credential: { kind: "login", id: "0199e0e7-0001-7000-8000-000000000000", tokenHash: "x" },
};

const SIGNAL_GRANTS: ReadonlyArray<Grant> = ["signal.read", "signal.write"];

/**
 * Builds the actor of a session, in no run, whose profile holds `grants`.
 * `assistantId` names the assistant whose conversation the session answers.
 */
const buildSessionActor = (
  sessionId: string,
  grants = SIGNAL_GRANTS,
  assistantId: string | null = null,
): Actor => ({
  _tag: "session",
  sessionId,
  profileId: "0199e0e7-0000-7000-8000-00000000d001",
  grants,
  profileGrants: grants,
  assistantId,
  agentId: null,
});

const TRIAGE_SESSION_ID = "0199e0e7-0000-7000-8000-00000000b501";
const TRIAGE = buildSessionActor(TRIAGE_SESSION_ID);
const OTHER_SESSION = buildSessionActor("0199e0e7-0000-7000-8000-00000000b502");
const UNKNOWN_ID = "0199e0e7-9999-7000-8000-000000000000";
const WORKFLOW_ID = "0199e0e7-0000-7000-8000-00000000f001";
const AT = "2026-10-10T10:00:00.000Z";

const as =
  (actor: Actor) =>
  <A, E>(effect: Effect.Effect<A, E, Deps>): Effect.Effect<A, E, Deps> =>
    Effect.provideService(effect, CurrentActor, actor);

const run = <A, E>(effect: Effect.Effect<A, E, Deps>): Promise<A> =>
  Effect.runPromise(Effect.provide(effect, layer));

/**
 * Builds a `BoundOperations` port whose operations wait until the test lets
 * them finish, so a test can act on a signal while an action on it runs:
 *
 * - `check` lets a plugin action through, and checks a contract operation as
 *   the fake port does;
 * - `run` and `runPluginAction` wait for `release`; `started` succeeds once
 *   the first of them is waiting;
 * - `pluginRuns` counts the calls of `runPluginAction`.
 */
const buildHeldOperations = () => {
  let markStarted!: () => void;
  let markReleased!: () => void;
  const started = new Promise<void>((resolve) => (markStarted = resolve));
  const released = new Promise<void>((resolve) => (markReleased = resolve));
  const counts = { pluginRuns: 0 };
  const hold = Effect.promise(() => {
    markStarted();
    return released;
  });
  const port = BoundOperations.of({
    check: (place, operation, _field, path) =>
      isQualifiedId(operation.op)
        ? Effect.succeed(operation)
        : decodeAnswerOperation(place, operation, [...path, "operation"]),
    run: () => Effect.as(hold, undefined),
    runPluginAction: () =>
      Effect.andThen(
        Effect.sync(() => counts.pluginRuns++),
        Effect.as(hold, undefined),
      ),
    describe: (operations) =>
      Effect.succeed(operations.map((operation) => [{ kind: "text", text: operation.op }])),
  });
  return {
    run: <A, E>(effect: Effect.Effect<A, E, Deps>): Promise<A> =>
      Effect.runPromise(
        Effect.provide(effect, buildSignalServices(Layer.succeed(BoundOperations, port))),
      ),
    started: Effect.promise(() => started),
    release: Effect.sync(() => markReleased()),
    counts,
  };
};

/** A plugin action an offer carries, which the held port lets through. */
const PLUGIN_ACTION: BoundAction = {
  id: "approve",
  label: "Approve",
  operation: { op: "forge/review", input: {} },
};

const PROPOSAL: SignalRaiseInput = {
  kind: "proposal",
  title: "Fix the flaky login test",
  reason: "Three failures this week on main.",
  eventIds: [],
  task: { title: "Fix the flaky login test", description: "It fails one run in ten." },
};

const OFFER: SignalRaiseInput = {
  kind: "offer",
  title: "Merge the dev bumps",
  reason: "Four green dependency pull requests.",
  eventIds: [],
};

const service = Effect.service(SignalService);

/** Raises `input` as `actor` and returns the stored signal. */
const raiseAndRead = (input: SignalRaiseInput, actor: Actor = TRIAGE) =>
  Effect.gen(function* () {
    const signals = yield* service;
    const { signalId } = yield* as(actor)(signals.raise(input));
    return yield* as(USER)(signals.read(signalId));
  });

const listActionIds = (signal: Signal) => signal.actions.map((action) => action.id);

/** Stores an enabled workflow with this definition. */
const insertEnabledWorkflow = (definition: WorkflowDefinition) =>
  inTransaction(
    Effect.gen(function* () {
      const workflows = yield* workflowRepository;
      const stored = yield* workflows.insert({ source: "steps: []\n", definition }, AT);
      yield* workflows.update(stored.id, { enabled: true }, AT);
      return stored.id;
    }),
  );

/**
 * Builds a workflow whose `signal` input accepts `kinds`. Its other required
 * input has a default, unless `topicDefault` is null.
 */
const buildSignalInputWorkflow = (
  name: string,
  kinds: ReadonlyArray<string>,
  topicDefault: string | null = "inbox",
) =>
  ({
    name,
    inputs: [
      {
        name: "topic",
        schema: { type: "string" },
        required: true,
        ...(topicDefault === null ? {} : { default: topicDefault }),
      },
      { name: "signal", signal: { kinds: [...kinds] }, required: true },
    ],
    steps: [],
  }) as unknown as WorkflowDefinition;

describe("signal.raise", () => {
  it("lays out actions per kind, stamps raiser and assistant, orders raiser > Hand to > core, and handles max-length workflow names", async () => {
    const assistantId = "0199e0e7-0000-7000-8000-00000000a001";
    const own: BoundAction = {
      id: "start",
      label: "Start now",
      operation: { op: "run.start", input: { workflowId: WORKFLOW_ID } },
    };
    const longName = "w".repeat(128);
    const result = await run(
      Effect.gen(function* () {
        const proposal = yield* raiseAndRead(PROPOSAL);
        const byAssistant = yield* raiseAndRead(
          PROPOSAL,
          buildSessionActor("0199e0e7-0000-7000-8000-00000000b503", SIGNAL_GRANTS, assistantId),
        );
        const entries = yield* readEventsOfKind("signal.raised");

        const workflowId = yield* insertEnabledWorkflow(
          buildSignalInputWorkflow("Merge bot", ["offer"]),
        );
        yield* insertEnabledWorkflow(buildSignalInputWorkflow("Mail bot", ["gmail/mail"]));
        yield* insertEnabledWorkflow(buildSignalInputWorkflow("Topic bot", ["offer"], null));
        const invalidId = yield* insertEnabledWorkflow(
          buildSignalInputWorkflow("Invalid bot", ["offer"]),
        );
        const sql = yield* SqlClient.SqlClient;
        yield* withTransaction(
          sql,
          sql`UPDATE workflows SET invalid_since = ${AT} WHERE id = ${uuidFromString(invalidId)}`,
        );
        const offer = yield* raiseAndRead({ ...OFFER, actions: [own] });
        const fyi = yield* raiseAndRead({ ...OFFER, kind: "fyi" });
        const unsure = yield* raiseAndRead({ ...OFFER, kind: "unsure" });

        yield* insertEnabledWorkflow(buildSignalInputWorkflow(longName, ["offer"]));
        const withLong = yield* raiseAndRead(OFFER);
        return { proposal, byAssistant, entries, workflowId, offer, fyi, unsure, withLong };
      }),
    );

    expect(result.proposal).toMatchObject({
      kind: "proposal",
      status: "open",
      priority: "normal",
      task: PROPOSAL.task,
      origin: { type: "api", actor: `session:${TRIAGE_SESSION_ID}` },
    });
    expect(result.proposal.origin).not.toHaveProperty("assistantId");
    expect(result.byAssistant.origin).toMatchObject({ type: "api", assistantId });
    expect(
      result.proposal.actions.map(({ id, label, operation, primary }) => ({
        id,
        label,
        operation,
        primary,
      })),
    ).toEqual([
      {
        id: "accept",
        label: "Accept",
        operation: { op: "task.create", input: PROPOSAL.task },
        primary: true,
      },
      { id: "dismiss", label: "Dismiss", operation: null, primary: undefined },
    ]);
    expect(result.entries[0]!.payload).toEqual({
      signalId: result.proposal.id,
      kind: "proposal",
    });
    expect(listActionIds(result.offer)).toEqual([
      "start",
      `hand-to-${result.workflowId}`,
      "dismiss",
    ]);
    expect(result.offer.actions[1]).toMatchObject({
      label: "Hand to Merge bot",
      operation: {
        op: "signal.handOff",
        input: { signalId: result.offer.id, workflowId: result.workflowId },
      },
    });
    expect(listActionIds(result.fyi)).toEqual(["done"]);
    expect(listActionIds(result.unsure)).toEqual([]);
    expect(result.withLong.actions.map((a) => a.label)).toContain(`Hand to ${longName}`);
  });

  it("refuses invalid actions, disallowed/core-only operations, and oversized proposal tasks", async () => {
    const result = await run(
      Effect.gen(function* () {
        const signals = yield* service;
        const existing = yield* raiseAndRead(OFFER);
        const dupAndField = yield* Effect.flip(
          as(TRIAGE)(
            signals.raise({
              ...OFFER,
              actions: [
                { id: "skip", label: "Dismiss", operation: null },
                {
                  id: "note",
                  label: "Note",
                  operation: null,
                  field: { name: "body", placeholder: "Write a note" },
                },
              ],
            }),
          ),
        );
        const disallowed = yield* Effect.flip(
          as(TRIAGE)(
            signals.raise({
              ...OFFER,
              actions: [
                { id: "wipe", label: "Delete it", operation: { op: "task.delete", input: {} } },
              ],
            }),
          ),
        );
        const handOffOp = yield* Effect.flip(
          as(TRIAGE)(
            signals.raise({
              ...OFFER,
              actions: [
                {
                  id: "custom",
                  label: "Hand the other one off",
                  operation: {
                    op: "signal.handOff",
                    input: { signalId: existing.id, workflowId: UNKNOWN_ID },
                  },
                },
              ],
            }),
          ),
        );
        const ignoreRuleOp = yield* Effect.flip(
          as(TRIAGE)(
            signals.raise({
              ...OFFER,
              actions: [
                {
                  id: "hide",
                  label: "Hide these",
                  operation: {
                    op: "ignoreRule.create",
                    input: { kind: PLUGIN_KIND, match: BOT_MATCH },
                  },
                },
              ],
            }),
          ),
        );
        const oversizedTask = yield* Effect.flip(
          as(TRIAGE)(
            signals.raise({
              ...PROPOSAL,
              task: { title: "Too long", description: "x".repeat(MAX_BOUND_INPUT_BYTES) },
            }),
          ),
        );
        return {
          dupAndField,
          disallowed,
          handOffOp,
          ignoreRuleOp,
          oversizedTask,
          stored: yield* as(USER)(signals.query({})),
        };
      }),
    );

    const issuesOf = (err: unknown) =>
      (err as { error: { details: { issues: ReadonlyArray<{ path: unknown; message: string }> } } })
        .error.details.issues;
    expect(issuesOf(result.dupAndField).map((i) => i.path)).toEqual([
      ["actions", "0"],
      ["actions", "1", "field"],
    ]);
    expect(issuesOf(result.disallowed)[0]?.path).toEqual(["actions", "0", "operation", "op"]);
    expect(issuesOf(result.handOffOp)[0]?.path).toEqual(["actions", "0", "operation", "op"]);
    expect(issuesOf(result.ignoreRuleOp)[0]?.path).toEqual(["actions", "0", "operation", "op"]);
    expect(issuesOf(result.ignoreRuleOp)[0]?.message).toContain("only the core binds it");
    expect(issuesOf(result.oversizedTask)[0]?.path).toEqual(["actions", "0", "operation", "input"]);
    expect(result.stored.items).toHaveLength(1);
  });
});

describe("signal.query and signal.read", () => {
  it("lists open signals oldest first, filters by kind/source, adds describe lines for user (including plugin Done), and returns NotFound", async () => {
    const pluginSignal: Signal = {
      id: "0199e0e7-0000-7000-8000-00000000c001",
      kind: PLUGIN_KIND,
      origin: {
        type: "event",
        eventId: 1,
        connectionId: "0199e0e7-0000-7000-8000-00000000c002",
        threadRef: "acme/web#1",
      },
      title: "Review acme/web#1",
      priority: "normal",
      blocks: [],
      actions: [{ id: DONE_ACTION_ID, label: "Done", operation: null }],
      match: {},
      status: "open",
      createdAt: AT,
    };
    const result = await run(
      Effect.gen(function* () {
        const signals = yield* service;
        const repository = yield* signalRepository;
        const offer = yield* as(TRIAGE)(signals.raise(OFFER));
        const fyi = yield* as(TRIAGE)(signals.raise({ ...OFFER, kind: "fyi" }));
        yield* inTransaction(repository.insert(pluginSignal, [1]));
        return {
          ids: [offer.signalId, fyi.signalId],
          all: (yield* as(USER)(signals.query({}))).items,
          offers: (yield* as(USER)(signals.query({ kind: "offer" }))).items,
          bySource: (yield* as(USER)(signals.query({ source: "github" }))).items,
          forSession: yield* as(TRIAGE)(signals.read(fyi.signalId)),
          pluginRead: yield* as(USER)(signals.read(pluginSignal.id)),
          missing: yield* Effect.flip(as(USER)(signals.read(UNKNOWN_ID))),
        };
      }),
    );

    expect(result.offers.map((signal) => signal.id)).toEqual([result.ids[0]]);
    expect(result.bySource).toEqual([]);
    const offerItem = result.all.find((s) => s.id === result.ids[0])!;
    const fyiItem = result.all.find((s) => s.id === result.ids[1])!;
    expect(offerItem.actions[0]!.describeLine).toEqual([{ kind: "text", text: "Does nothing" }]);
    expect(fyiItem.actions[0]!.describeLine).toEqual([
      { kind: "text", text: "Takes it off your list" },
    ]);
    expect(result.forSession.actions[0]!.describeLine).toBeUndefined();
    expect(result.pluginRead.actions[0]!.describeLine).toEqual([
      { kind: "text", text: "Takes it off your list. Acme is not told" },
    ]);
    expect(result.missing).toMatchObject({ error: { code: "not_found" } });
  });
});

describe("a signal's entity", () => {
  const ON_PULL_REQUEST = "github:pr:acme/web#87";
  const PULL_REQUEST: SignalEntity = {
    id: "0199e0e7-0000-7000-8000-00000000e001",
    kind: "github/pull-request",
    identifier: "#87",
    title: "Add the retry",
  };
  const ON_PLACE = "linear:project:acme/launch";

  /** Builds an open signal raised from an event on the thread `threadRef`. */
  const buildEventSignal = (n: number, threadRef: string): Signal => ({
    id: `0199e0e7-0000-7000-8000-00000000c10${String(n)}`,
    kind: PLUGIN_KIND,
    origin: {
      type: "event",
      eventId: n,
      connectionId: "0199e0e7-0000-7000-8000-00000000c002",
      threadRef,
    },
    title: `Question ${String(n)}`,
    priority: "normal",
    blocks: [],
    actions: [{ id: DONE_ACTION_ID, label: "Done", operation: null }],
    match: {},
    status: "open",
    createdAt: `2026-10-10T10:00:0${String(n)}.000Z`,
  });

  /** Runs `effect` with a port that knows the pull request only, and returns what the port was asked. */
  const runWithEntities = async <A>(effect: Effect.Effect<A, unknown, Deps>) => {
    const { layer: entities, calls } = buildSignalEntitiesDouble(
      new Map([[ON_PULL_REQUEST, PULL_REQUEST]]),
    );
    const result = await Effect.runPromise(
      Effect.provide(effect, buildSignalServices(IgnoreRuleCreatingOperationsLayer, entities)),
    );
    return { result, calls };
  };

  it("joins entities in one batch on query and on read, and skips the call when no signal came from an event", async () => {
    const noEvent = await runWithEntities(
      Effect.gen(function* () {
        const signals = yield* service;
        yield* as(TRIAGE)(signals.raise(OFFER));
        return yield* as(USER)(signals.query({}));
      }),
    );
    expect(noEvent.calls.reads).toEqual([]);

    const { result, calls } = await runWithEntities(
      Effect.gen(function* () {
        const repository = yield* signalRepository;
        const signals = yield* service;
        const first = buildEventSignal(1, ON_PULL_REQUEST);
        yield* inTransaction(
          Effect.gen(function* () {
            yield* repository.insert(first, [1]);
            yield* repository.insert(buildEventSignal(2, ON_PULL_REQUEST), [2]);
            yield* repository.insert(buildEventSignal(3, ON_PLACE), [3]);
          }),
        );
        yield* as(TRIAGE)(signals.raise(OFFER));
        return {
          items: (yield* as(USER)(signals.query({}))).items,
          single: yield* as(USER)(signals.read(first.id)),
        };
      }),
    );

    expect(result.items.map((signal) => [signal.title, signal.entity?.identifier])).toEqual([
      ["Question 1", "#87"],
      ["Question 2", "#87"],
      ["Question 3", undefined],
      [OFFER.title, undefined],
    ]);
    expect(calls.reads[0]).toEqual([ON_PULL_REQUEST, ON_PLACE]);
    expect(result.single.entity).toEqual(PULL_REQUEST);
  });
});

describe("signal.act", () => {
  it("resolves with audit entry, and refuses session callers, unknown actions, unexpected text, and repeat acts", async () => {
    const result = await run(
      Effect.gen(function* () {
        const signals = yield* service;
        const { signalId } = yield* as(TRIAGE)(signals.raise(OFFER));
        const sessionErr = yield* Effect.flip(
          as(TRIAGE)(signals.act({ id: signalId, actionId: "dismiss" })),
        );
        const missingErr = yield* Effect.flip(
          as(USER)(signals.act({ id: signalId, actionId: "merge" })),
        );
        const textErr = yield* Effect.flip(
          as(USER)(signals.act({ id: signalId, actionId: "dismiss", text: "No thanks" })),
        );
        const stillOpen = yield* as(USER)(signals.read(signalId));
        const acted = yield* as(USER)(signals.act({ id: signalId, actionId: "dismiss" }));
        const twiceErr = yield* Effect.flip(
          as(USER)(signals.act({ id: signalId, actionId: "dismiss" })),
        );
        return {
          sessionErr,
          missingErr,
          textErr,
          stillOpen,
          acted,
          twiceErr,
          entries: yield* readEventsOfKind("signal.decided"),
        };
      }),
    );

    expect(result.sessionErr).toMatchObject({ error: { code: "forbidden" } });
    expect(result.missingErr).toMatchObject({ error: { code: "not_found" } });
    expect(result.textErr).toMatchObject({
      error: { code: "validation", details: { issues: [{ path: ["text"] }] } },
    });
    expect(result.stillOpen.status).toBe("open");
    expect(result.acted.status).toBe("resolved");
    expect(result.acted.resolution).toMatchObject({
      kind: "decided",
      actionId: "dismiss",
      outcome: "Dismissed",
      actor: "user",
    });
    expect(result.entries.map((entry) => [entry.actor, entry.payload])).toEqual([
      ["user", { signalId: result.acted.id, actionId: "dismiss", op: null }],
    ]);
    expect(result.twiceErr).toMatchObject({ error: { code: "invalid_state" } });
  });

  it("refuses a plugin action while a core action on the same signal runs", async () => {
    const held = buildHeldOperations();
    const { refused, acted } = await held.run(
      Effect.gen(function* () {
        const signals = yield* service;
        const own: BoundAction = {
          id: "file",
          label: "File it",
          operation: { op: "task.create", input: { title: "File it", description: "" } },
        };
        const { signalId } = yield* as(TRIAGE)(
          signals.raise({ ...OFFER, actions: [own, PLUGIN_ACTION] }),
        );
        const first = yield* Effect.forkChild(
          as(USER)(signals.act({ id: signalId, actionId: "file" })),
        );
        yield* held.started;
        const refused = yield* Effect.flip(
          as(USER)(signals.act({ id: signalId, actionId: "approve" })),
        );
        yield* held.release;
        return { refused, acted: yield* Fiber.join(first) };
      }),
    );

    expect(refused).toMatchObject({ error: { code: "invalid_state" } });
    expect(held.counts.pluginRuns).toBe(0);
    expect(acted.resolution).toMatchObject({ kind: "decided", actionId: "file" });
  });

  it("runs the same plugin action once when it is taken twice at once", async () => {
    const held = buildHeldOperations();
    const { refused, acted } = await held.run(
      Effect.gen(function* () {
        const signals = yield* service;
        const { signalId } = yield* as(TRIAGE)(
          signals.raise({ ...OFFER, actions: [PLUGIN_ACTION] }),
        );
        const take = as(USER)(signals.act({ id: signalId, actionId: "approve" }));
        const first = yield* Effect.forkChild(take);
        yield* held.started;
        const refused = yield* Effect.flip(take);
        yield* held.release;
        return { refused, acted: yield* Fiber.join(first) };
      }),
    );

    expect(refused).toMatchObject({ error: { code: "invalid_state" } });
    expect(held.counts.pluginRuns).toBe(1);
    expect(acted.resolution).toMatchObject({ kind: "decided", actionId: "approve" });
  });
});

describe("signal.handOff", () => {
  const raiseOfferedToMergeBot = Effect.gen(function* () {
    const workflowId = yield* insertEnabledWorkflow(
      buildSignalInputWorkflow("Merge bot", ["offer"]),
    );
    return { workflowId, signal: yield* raiseAndRead(OFFER) };
  });

  it("hands off as user with audit entry, and refuses sessions, unoffered workflows, and resolved signals", async () => {
    const result = await run(
      Effect.gen(function* () {
        const signals = yield* service;
        const { workflowId, signal } = yield* raiseOfferedToMergeBot;
        const other = yield* insertEnabledWorkflow(buildSignalInputWorkflow("Mail bot", ["fyi"]));
        const unsure = yield* raiseAndRead({ ...OFFER, kind: "unsure" });

        const sessionErr = yield* Effect.flip(
          as(TRIAGE)(signals.handOff({ id: signal.id, workflowId })),
        );
        const notOffered = yield* Effect.flip(
          as(USER)(signals.handOff({ id: signal.id, workflowId: other })),
        );
        const offersNone = yield* Effect.flip(
          as(USER)(signals.handOff({ id: unsure.id, workflowId })),
        );
        const handed = yield* as(USER)(signals.handOff({ id: signal.id, workflowId }));
        const alreadyResolved = yield* Effect.flip(
          as(USER)(signals.handOff({ id: signal.id, workflowId })),
        );
        return {
          workflowId,
          other,
          sessionErr,
          notOffered,
          offersNone,
          handed,
          alreadyResolved,
          entries: yield* readEventsOfKind("signal.decided"),
        };
      }),
    );

    expect(result.sessionErr).toMatchObject({ error: { code: "forbidden" } });
    expect(result.notOffered).toMatchObject({
      error: {
        code: "not_found",
        message: expect.stringContaining(`not offered to the workflow ${result.other}`) as unknown,
      },
    });
    expect(result.notOffered).toMatchObject({
      error: { message: expect.stringContaining(result.workflowId) as unknown },
    });
    expect(result.offersNone).toMatchObject({
      error: {
        code: "not_found",
        message: expect.stringContaining("cannot be handed to any workflow") as unknown,
      },
    });
    const actionId = `hand-to-${result.workflowId}`;
    expect(result.handed.resolution).toMatchObject({
      kind: "decided",
      actionId,
      outcome: "Handed to Merge bot",
      actor: "user",
    });
    expect(result.entries.map((entry) => [entry.actor, entry.payload])).toEqual([
      ["user", { signalId: result.handed.id, actionId, op: "signal.handOff" }],
    ]);
    expect(result.alreadyResolved).toMatchObject({ error: { code: "invalid_state" } });
  });
});

describe("signal.withdraw", () => {
  it("lets only the raiser withdraw once, audits it, and refuses other sessions, user, and repeat withdrawals", async () => {
    const result = await run(
      Effect.gen(function* () {
        const signals = yield* service;
        const { signalId } = yield* as(TRIAGE)(signals.raise(OFFER));
        const input = { id: signalId, reason: "The pull requests were merged." };
        const other = yield* Effect.flip(as(OTHER_SESSION)(signals.withdraw(input)));
        const user = yield* Effect.flip(as(USER)(signals.withdraw(input)));
        const withdrawn = yield* as(TRIAGE)(signals.withdraw(input));
        const twice = yield* Effect.flip(as(TRIAGE)(signals.withdraw(input)));
        return {
          other,
          user,
          withdrawn,
          twice,
          entries: yield* readEventsOfKind("signal.withdrawn"),
        };
      }),
    );

    expect(result.other).toMatchObject({ error: { code: "forbidden" } });
    expect(result.user).toMatchObject({ error: { code: "forbidden" } });
    expect(result.withdrawn.status).toBe("resolved");
    expect(result.withdrawn.resolution).toMatchObject({
      kind: "withdrawn",
      outcome: "The pull requests were merged.",
    });
    expect(result.entries.map((entry) => entry.payload)).toEqual([
      { signalId: result.withdrawn.id, reason: "The pull requests were merged." },
    ]);
    expect(result.twice).toMatchObject({ error: { code: "invalid_state" } });
  });

  it("refuses a withdrawal while an action on the signal runs, and the action still resolves it", async () => {
    const held = buildHeldOperations();
    const { refused, acted } = await held.run(
      Effect.gen(function* () {
        const signals = yield* service;
        const { signalId } = yield* as(TRIAGE)(
          signals.raise({ ...OFFER, actions: [PLUGIN_ACTION] }),
        );
        const first = yield* Effect.forkChild(
          as(USER)(signals.act({ id: signalId, actionId: "approve" })),
        );
        yield* held.started;
        const refused = yield* Effect.flip(
          as(TRIAGE)(signals.withdraw({ id: signalId, reason: "Not needed." })),
        );
        yield* held.release;
        return { refused, acted: yield* Fiber.join(first) };
      }),
    );

    expect(refused).toMatchObject({
      error: {
        code: "invalid_state",
        message: "an action on this signal is running; withdraw it once it finishes",
      },
    });
    expect(acted.resolution).toMatchObject({ kind: "decided", actionId: "approve" });
  });
});

/**
 * Runs `effect` as `run` does, on a `TestClock` that starts at the epoch, so
 * a test can resolve signals at known, distinct times.
 */
const runOnTestClock = <A, E>(effect: Effect.Effect<A, E, Deps>): Promise<A> =>
  run(effect.pipe(Effect.provide(TestClock.layer())));

const FYI: SignalRaiseInput = { ...OFFER, kind: "fyi", title: "Release 4.2 shipped" };

/** Raises `input` as the triage session and returns the new signal's id. */
const raiseId = (input: SignalRaiseInput) =>
  Effect.flatMap(service, (signals) =>
    Effect.map(as(TRIAGE)(signals.raise(input)), (raised) => raised.signalId),
  );

/** Returns the ids of one view of the signals, as the user reads it. */
const listIds = (view: "to-do" | "done") =>
  Effect.flatMap(service, (signals) =>
    Effect.map(as(USER)(signals.query({ view })), (page) => page.items.map((item) => item.id)),
  );

describe("signal.markDone", () => {
  it("resolves deduplicated signals, skips resolved ones, announces once, and fails atomically on unknown/no-Done/session callers", async () => {
    const { listener, announced } = buildAnnouncementRecorder();
    const result = await run(
      Effect.gen(function* () {
        const signals = yield* service;
        const first = yield* raiseId(FYI);
        const second = yield* raiseId(FYI);
        const resolved = yield* raiseId(FYI);
        const offer = yield* raiseId(OFFER);
        yield* as(TRIAGE)(signals.withdraw({ id: resolved, reason: "Not needed." }));

        const sessionErr = yield* Effect.flip(as(TRIAGE)(signals.markDone({ signalIds: [first] })));
        const unknownErr = yield* Effect.flip(
          as(USER)(signals.markDone({ signalIds: [first, UNKNOWN_ID] })),
        );
        const noDoneErr = yield* Effect.flip(
          as(USER)(signals.markDone({ signalIds: [first, offer] })),
        );
        const raisesAnnounced = announced.length;
        const marked = yield* as(USER)(
          signals.markDone({ signalIds: [first, second, first, resolved] }),
        );
        const again = yield* as(USER)(signals.markDone({ signalIds: [first] }));
        return {
          ids: { first, second, resolved, offer },
          sessionErr,
          unknownErr,
          noDoneErr,
          raisesAnnounced,
          marked,
          again,
          read: yield* as(USER)(signals.read(second)),
          toDo: yield* listIds("to-do"),
          done: yield* listIds("done"),
          entries: yield* readEventsOfKind("signal.markedDone"),
        };
      }).pipe(Effect.provide(listener)),
    );

    const { first, second, resolved, offer } = result.ids;
    expect(result.sessionErr).toMatchObject({ error: { code: "forbidden" } });
    expect(result.unknownErr).toMatchObject({ error: { code: "not_found" } });
    expect(result.noDoneErr).toMatchObject({
      error: { code: "validation", details: { issues: [{ path: ["signalIds", "1"] }] } },
    });
    expect(result.marked).toEqual({
      done: [first, second],
      skipped: [{ signalId: resolved, reason: "resolved" }],
    });
    expect(result.again.done).toEqual([]);
    expect(result.read.resolution).toMatchObject({
      kind: "decided",
      actionId: "done",
      outcome: "Done, nothing sent",
      actor: "user",
    });
    expect(result.toDo).toEqual([offer]);
    expect(result.done).toEqual(expect.arrayContaining([first, second, resolved]));
    expect(result.entries.map((entry) => entry.payload)).toEqual([{ signalIds: [first, second] }]);
    expect(announced.slice(result.raisesAnnounced)).toEqual([
      { _tag: "event" },
      ...[first, second].map((id) => ({ _tag: "record", topic: "signal", id, kind: "updated" })),
    ]);
  });

  it("refuses Done while an action on one of the signals runs", async () => {
    const held = buildHeldOperations();
    const { refused, acted } = await held.run(
      Effect.gen(function* () {
        const signals = yield* service;
        const { signalId } = yield* as(TRIAGE)(signals.raise({ ...FYI, actions: [PLUGIN_ACTION] }));
        const first = yield* Effect.forkChild(
          as(USER)(signals.act({ id: signalId, actionId: "approve" })),
        );
        yield* held.started;
        const refused = yield* Effect.flip(as(USER)(signals.markDone({ signalIds: [signalId] })));
        yield* held.release;
        return { refused, acted: yield* Fiber.join(first) };
      }),
    );

    expect(refused).toMatchObject({ error: { code: "invalid_state" } });
    expect(acted.resolution).toMatchObject({ kind: "decided", actionId: "approve" });
  });
});

describe("signal.query", () => {
  it("lists To do oldest first, pages Done newest first including same-timestamp tie-breaks, and rejects bad cursors", async () => {
    const sameTime = await run(
      Effect.gen(function* () {
        const signals = yield* service;
        const ids = [yield* raiseId(FYI), yield* raiseId(FYI), yield* raiseId(FYI)];
        yield* as(USER)(signals.markDone({ signalIds: ids }));
        const pages = [yield* as(USER)(signals.query({ view: "done", limit: 1 }))];
        while (pages.at(-1)!.nextCursor !== undefined && pages.length < 5) {
          pages.push(
            yield* as(USER)(
              signals.query({ view: "done", limit: 1, cursor: pages.at(-1)!.nextCursor! }),
            ),
          );
        }
        return { ids, pages };
      }),
    );
    expect(sameTime.pages.map((page) => page.items.map((item) => item.id))).toEqual(
      [...sameTime.ids]
        .sort()
        .reverse()
        .map((id) => [id]),
    );
    expect(sameTime.pages.at(-1)).not.toHaveProperty("nextCursor");

    const distinct = await runOnTestClock(
      Effect.gen(function* () {
        const signals = yield* service;
        const ids = [yield* raiseId(FYI), yield* raiseId(FYI), yield* raiseId(FYI)];
        const toDo = yield* listIds("to-do");
        for (const id of ids) {
          yield* TestClock.adjust(1000);
          yield* as(USER)(signals.markDone({ signalIds: [id] }));
        }
        const done1 = yield* as(USER)(signals.query({ view: "done", limit: 2 }));
        const done2 = yield* as(USER)(
          signals.query({ view: "done", limit: 2, cursor: done1.nextCursor! }),
        );
        const foreign = yield* Effect.flip(
          as(USER)(signals.query({ view: "done", limit: 2, cursor: "not-a-cursor" })),
        );
        return { ids, toDo, done1, done2, foreign };
      }),
    );

    const [a, b, c] = distinct.ids;
    const readIds = (page: { readonly items: ReadonlyArray<Signal> }) =>
      page.items.map((item) => item.id);
    expect(distinct.toDo).toEqual([a, b, c]);
    expect(readIds(distinct.done1)).toEqual([c, b]);
    expect(readIds(distinct.done2)).toEqual([a]);
    expect(distinct.done2).not.toHaveProperty("nextCursor");
    expect(distinct.foreign).toMatchObject({ error: { code: "validation" } });
  });
});

/** The values of one group of the plugin's signals: one repository, one author. */
const BOT_MATCH: SignalMatch = { repo: "acme/web", author: "dependabot[bot]" };
const OTHER_MATCH: SignalMatch = { repo: "acme/web", author: "renovate[bot]" };

/**
 * Writes `count` open signals of the plugin's kind with the values `match`,
 * as an event would raise them, and returns their ids oldest first. Each is
 * created `firstSecond` seconds after `AT` or later, one second apart, because
 * the streak is counted from the newest signal back. Each carries `actions`,
 * the core's Done unless given.
 */
const insertAskedSignals = (
  match: SignalMatch,
  count: number,
  firstSecond = 0,
  actions: ReadonlyArray<BoundAction> = [{ id: DONE_ACTION_ID, label: "Done", operation: null }],
) =>
  inTransaction(
    Effect.gen(function* () {
      const repository = yield* signalRepository;
      const ids: Array<string> = [];
      for (let index = 0; index < count; index++) {
        const id = uuidToString(mintUuid());
        yield* repository.insert(
          {
            id,
            kind: PLUGIN_KIND,
            origin: {
              type: "event",
              eventId: 1,
              connectionId: "0199e0e7-0000-7000-8000-00000000c002",
              threadRef: `acme/web#${id}`,
            },
            title: "Review acme/web#1",
            priority: "normal",
            blocks: [],
            actions,
            match,
            status: "open",
            createdAt: new Date(Date.parse(AT) + (firstSecond + index) * 1000).toISOString(),
          },
          [],
        );
        ids.push(id);
      }
      return ids;
    }),
  );

/** Marks the signals done as the user. */
const markDone = (ids: ReadonlyArray<string>) =>
  Effect.flatMap(service, (signals) => as(USER)(signals.markDone({ signalIds: ids })));

/** Returns the core's Ignore Rule offers, open or resolved, oldest first. */
const listIgnoreRuleOffers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const signals = yield* service;
  const rows = yield* sql<{ readonly id: Uint8Array }>`
    SELECT id FROM signals WHERE ignore_rule IS NOT NULL ORDER BY created_at, id
  `;
  return yield* Effect.forEach(rows, (row) => as(USER)(signals.read(uuidToString(row.id))));
});

/** Resolves a signal directly, as an end on the source would. */
const resolveDirectly = (id: string, resolution: Partial<SignalResolution>) =>
  inTransaction(
    Effect.flatMap(signalRepository, (repository) =>
      repository.resolve(id, {
        kind: "decided",
        outcome: "Answered on the source",
        actor: "user",
        origin: "core",
        at: AT,
        ...resolution,
      }),
    ),
  );

describe("the core's Ignore Rule offer", () => {
  it("offers a rule at streak >=5 with exact count, formats empty values, and handles multiple groups without core kinds", async () => {
    const { offers, entries } = await run(
      Effect.gen(function* () {
        yield* markDone(yield* insertAskedSignals(BOT_MATCH, 5));
        return {
          offers: yield* listIgnoreRuleOffers,
          entries: yield* readEventsOfKind("signal.raised"),
        };
      }),
    );
    expect(offers).toHaveLength(1);
    const offer = offers[0]!;
    expect(offer).toMatchObject({
      kind: "offer",
      status: "open",
      priority: "normal",
      title:
        "Ignore Question asked where Repository is acme/web and Author is dependabot[bot]? You marked the last 5 done without answering.",
      origin: {
        type: "api",
        actor: "system",
        eventIds: [],
        reason: "You marked the last 5 done without answering.",
      },
      ignoreRule: { kind: PLUGIN_KIND, match: BOT_MATCH },
      match: {},
    });
    expect(
      offer.actions.map(({ id, label, primary, operation }) => ({ id, label, primary, operation })),
    ).toEqual([
      {
        id: "ignore",
        label: "Ignore",
        primary: true,
        operation: { op: "ignoreRule.create", input: { kind: PLUGIN_KIND, match: BOT_MATCH } },
      },
      { id: "dismiss", label: "Dismiss", primary: undefined, operation: null },
    ]);
    expect(entries.map((entry) => [entry.actor, entry.payload])).toEqual([
      ["system", { signalId: offer.id, kind: "offer" }],
    ]);

    const multi = await run(
      Effect.gen(function* () {
        const seven = yield* insertAskedSignals(BOT_MATCH, 7, 0);
        const emptyVal = yield* insertAskedSignals({ repo: "acme/web", author: "" }, 5, 10);
        const other = yield* insertAskedSignals(OTHER_MATCH, 5, 20);
        const fyis = [];
        for (let index = 0; index < 5; index++) fyis.push(yield* raiseId(FYI));
        yield* markDone([...seven, ...emptyVal, ...other, ...fyis]);
        return yield* listIgnoreRuleOffers;
      }),
    );
    expect(multi).toHaveLength(3);
    expect(multi.map((o) => o.title)).toContain(
      "Ignore Question asked where Repository is acme/web and Author is dependabot[bot]? You marked the last 7 done without answering.",
    );
    expect(multi.map((o) => o.title)).toContain(
      "Ignore Question asked where Repository is acme/web and Author is (empty)? You marked the last 5 done without answering.",
    );
  });

  it("offers nothing for <5, newer open, non-Done/source answer, invalid rules, or an existing rule", async () => {
    const offers = await run(
      Effect.gen(function* () {
        const rules = yield* ignoreRuleRepository;
        yield* markDone(yield* insertAskedSignals(BOT_MATCH, 4));
        const withNewer = yield* insertAskedSignals(OTHER_MATCH, 6, 10);
        yield* markDone(withNewer.slice(0, 5));

        const answered = yield* insertAskedSignals({ repo: "acme/a", author: "b" }, 6, 20);
        yield* resolveDirectly(answered[3]!, { actionId: "approve" });
        yield* markDone(answered.filter((_, i) => i !== 3));

        const sourceAnswered = yield* insertAskedSignals({ repo: "acme/b", author: "b" }, 6, 30);
        yield* resolveDirectly(sourceAnswered[3]!, {});
        yield* markDone(sourceAnswered.filter((_, i) => i !== 3));

        yield* markDone(yield* insertAskedSignals({ ...BOT_MATCH, team: "core" }, 5, 40));
        const long = { ...OTHER_MATCH, author: "x".repeat(MAX_SIGNAL_MATCH_VALUE_LENGTH + 1) };
        yield* markDone(yield* insertAskedSignals(long, 5, 50));

        const existingMatch: SignalMatch = { repo: "acme/c", author: "bot" };
        yield* inTransaction(
          rules.insert({
            id: uuidToString(mintUuid()),
            kind: PLUGIN_KIND,
            match: existingMatch,
            text: "Question asked · Repository acme/c · Author bot",
            createdAt: AT,
            actor: "user",
          }),
        );
        yield* markDone(yield* insertAskedSignals(existingMatch, 5, 60));
        return yield* listIgnoreRuleOffers;
      }),
    );
    expect(offers).toEqual([]);
  });

  it("handles withdrawn/replaced signals, reordered match keys, and same-timestamp id ordering", async () => {
    const skippedAndReordered = await run(
      Effect.gen(function* () {
        const bot = yield* insertAskedSignals(BOT_MATCH, 6, 0);
        yield* resolveDirectly(bot[2]!, { kind: "withdrawn", outcome: "Request removed" });
        yield* markDone(bot.filter((_, index) => index !== 2));

        const replaced = yield* insertAskedSignals({ repo: "acme/r", author: "b" }, 6, 10);
        yield* resolveDirectly(replaced[5]!, {
          kind: "withdrawn",
          outcome: "Replaced by a newer one",
          actor: "system",
        });
        yield* markDone(replaced.slice(0, 5));

        const reorderedOld = yield* insertAskedSignals({ repo: "acme/k", author: "b" }, 3, 20);
        yield* markDone([
          ...reorderedOld,
          ...(yield* insertAskedSignals({ author: "b", repo: "acme/k" }, 2, 23)),
        ]);

        const broken = yield* insertAskedSignals(OTHER_MATCH, 5, 30);
        yield* insertAskedSignals({ author: "renovate[bot]", repo: "acme/web" }, 1, 40);
        yield* markDone(broken);
        return yield* listIgnoreRuleOffers;
      }),
    );
    expect(skippedAndReordered.map((o) => o.ignoreRule?.match)).toEqual([
      BOT_MATCH,
      { repo: "acme/r", author: "b" },
      { repo: "acme/k", author: "b" },
    ]);

    const sameTimestamp = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const bot = [...(yield* insertAskedSignals(BOT_MATCH, 6, 0))].sort();
        const other = [...(yield* insertAskedSignals(OTHER_MATCH, 6, 10))].sort();
        yield* withTransaction(sql, sql`UPDATE signals SET created_at = ${AT}`);
        yield* markDone(bot.slice(1));
        const afterOldestOpen = (yield* listIgnoreRuleOffers).length;
        yield* markDone(other.slice(0, 5));
        return { afterOldestOpen, offers: yield* listIgnoreRuleOffers };
      }),
    );
    expect(sameTimestamp.afterOldestOpen).toBe(1);
    expect(sameTimestamp.offers.map((offer) => offer.ignoreRule?.match)).toEqual([BOT_MATCH]);
  });

  it("creates rule and resolves matching signals on Ignore, and never re-offers after open, dismiss, or rule deletion", async () => {
    const ignoredAndDeleted = await run(
      Effect.gen(function* () {
        const signals = yield* service;
        const rules = yield* ignoreRuleRepository;
        yield* markDone(yield* insertAskedSignals(BOT_MATCH, 5, 0));
        const [matched] = yield* insertAskedSignals(BOT_MATCH, 1, 10);
        const [unmatched] = yield* insertAskedSignals(OTHER_MATCH, 1, 11);
        const [offer] = yield* listIgnoreRuleOffers;
        const acted = yield* as(USER)(signals.act({ id: offer!.id, actionId: "ignore" }));
        const storedRules = yield* rules.list(PLUGIN_KIND);
        yield* inTransaction(rules.delete(storedRules[0]!.id));
        yield* markDone(yield* insertAskedSignals(BOT_MATCH, 5, 20));
        return {
          acted,
          matched: yield* as(USER)(signals.read(matched!)),
          unmatched: yield* as(USER)(signals.read(unmatched!)),
          rules: storedRules,
          offers: yield* listIgnoreRuleOffers,
        };
      }),
    );

    const text = "Question asked · Repository acme/web · Author dependabot[bot]";
    expect(
      ignoredAndDeleted.rules.map(({ match, text, actor }) => ({ match, text, actor })),
    ).toEqual([{ match: BOT_MATCH, text, actor: "user" }]);
    expect(ignoredAndDeleted.acted.resolution).toMatchObject({
      kind: "decided",
      actionId: "ignore",
      outcome: `Ignored · rule ${text}`,
      actor: "user",
    });
    expect(ignoredAndDeleted.matched.resolution).toMatchObject({
      kind: "decided",
      actionId: "ignore",
    });
    expect(ignoredAndDeleted.unmatched.status).toBe("open");
    expect(ignoredAndDeleted.offers.map((o) => [o.status, o.resolution?.actionId])).toEqual([
      ["resolved", "ignore"],
    ]);

    const dismissed = await run(
      Effect.gen(function* () {
        const signals = yield* service;
        yield* markDone(yield* insertAskedSignals(BOT_MATCH, 5, 0));
        yield* markDone(yield* insertAskedSignals(BOT_MATCH, 5, 10));
        const [offer] = yield* listIgnoreRuleOffers;
        yield* as(USER)(signals.act({ id: offer!.id, actionId: "dismiss" }));
        yield* markDone(yield* insertAskedSignals(BOT_MATCH, 5, 20));
        return yield* listIgnoreRuleOffers;
      }),
    );
    expect(dismissed.map((offer) => offer.status)).toEqual(["resolved"]);
  });

  it("leaves a signal open when the user creates a rule that matches it while an action on it runs, and the action resolves it", async () => {
    const held = buildHeldOperations();
    const { acted, entries } = await held.run(
      Effect.gen(function* () {
        const signals = yield* service;
        const rules = yield* Effect.service(IgnoreRuleService);
        const [id] = yield* insertAskedSignals(BOT_MATCH, 1, 0, [PLUGIN_ACTION]);
        const acting = yield* Effect.forkChild(
          as(USER)(signals.act({ id: id!, actionId: PLUGIN_ACTION.id })),
        );
        yield* held.started;
        yield* as(USER)(rules.create({ kind: PLUGIN_KIND, match: BOT_MATCH }));
        const whileActing = yield* as(USER)(signals.read(id!));
        yield* held.release;
        return {
          acted: { whileActing, after: yield* Fiber.join(acting) },
          entries: yield* readEventsOfKind("ignoreRule.created"),
        };
      }),
    );

    expect(acted.whileActing.status).toBe("open");
    expect(acted.after.resolution).toMatchObject({ kind: "decided", actionId: "approve" });
    expect(entries.map((entry) => entry.payload["signalIds"])).toEqual([[]]);
  });
});
