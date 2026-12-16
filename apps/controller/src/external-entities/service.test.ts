/**
 * Tests the External Entity operations on real rows: a real database, a real
 * plugin host with an invented tracker plugin, and the real Task service. Only
 * the lookups that reach a source over the network are scripted.
 *
 * - taking an entity on: one Task however many callers, the stage and Project
 *   rules, a Task that finished, and the read before a Task for a record that
 *   is partial or lost access
 * - adding a thing Hercule has never seen
 * - undoing a take-on, dismissing and restoring
 * - searching and listing suggestions
 */
import { describe, expect, it } from "vitest";
import { Deferred, Effect, Fiber, Layer, Schema } from "effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import {
  appendPromptContext,
  EntityChanges,
  EntityReviewThreads,
  MAX_ACTING_CONNECTIONS,
  MAX_LIVE_WORKFLOWS,
  type ExternalRef,
  type PostingChoice,
  type PromptContextInput,
} from "@hercule/contract";
import {
  HOST_API,
  registerConnectionType,
  registerEventSource,
  type EntityKindDeclaration,
  type EntityObservation,
  type EntityRecognition,
  type ChangeComment,
  type Plugin,
} from "@hercule/plugin-host";
import { CurrentActor, type Actor } from "../actor";
import { connectionRepository } from "../connections";
import {
  AfterCommit,
  mintUuid,
  uuidFromString,
  uuidToString,
  withTransaction,
  type Change,
} from "../db";
import { AuditLogLayer, PlatformEventsLayer } from "../events";
import { NotifierLayer } from "../notifications";
import {
  EntityLookups,
  PluginHost,
  type BlocksOutcome,
  type DecidedResolution,
  type PublishOutcome,
  type ReadOutcome,
  type SearchOutcome,
} from "../plugins";
import { buildPluginStack, IDLE_FEEDS, IDLE_INGEST_OPEN, USER } from "../plugins/testing";
import { projectRepository } from "../projects";
import { resourceRepository } from "../resources";
import { signalRepository } from "../signals/repository";
import { TaskService, TaskServiceLayer, taskRepository } from "../tasks";
import { TaskServicePortsLayer } from "../daemon/tasks";
import { externalEntityRepository, type ObservedEntity } from "./repository";
import { replaceFieldRows } from "./entity-fields";
import { SettingsLayer } from "../settings";
import { narrowInboxReply } from "./inbox.testing";
import { chooseStageForEntity, ExternalEntityService, ExternalEntityServiceLayer } from "./service";
import { renderEntitySlots, type FullEntityObservation } from "./slots";

const TICKET_KIND: EntityKindDeclaration = {
  word: "ticket",
  noun: "Ticket",
  refPrefix: "acme:ticket:",
  pace: "fast",
  card: "compact",
  patience: 24,
  identifier: "{key}",
  person: null,
  owner: null,
  status: {
    todo: { shape: "ring", tone: "quiet", word: "Todo", stage: "planned" },
    doing: { shape: "half", tone: "active", word: "In progress", stage: "building" },
    backlog: { shape: "dashed", tone: "quiet", word: "Backlog" },
  },
  fields: [
    { key: "team", label: "Team", type: "text" },
    { key: "size", label: "Size", type: "number" },
  ],
  face: { place: "team", fact: "size" },
  facts: [],
  reasons: {},
  // Read by `listForTask`, which reports both for a kind whose plugin is active.
  lasting: 1,
  changeReview: true,
};

const PROJECT_KIND: EntityKindDeclaration = {
  word: "project",
  noun: "Project",
  refPrefix: "acme:project:",
  pace: "context",
  patience: 0,
  identifier: "{key}",
  person: null,
  owner: null,
  groupable: { caption: "Acme project" },
  status: null,
  facts: [],
  reasons: {},
};

/** An invented tracker plugin: one Connection type, and tickets that can be grouped under projects. */
const trackerPlugin: Plugin = {
  manifest: {
    id: "acme",
    displayName: "Acme",
    hostApi: HOST_API,
    capabilities: ["connections", "event-sources", "events", "entities"],
    configSchema: Schema.Struct({}),
  },
  register: (host) =>
    Effect.andThen(
      registerConnectionType(host, {
        type: "acme",
        displayName: "Acme",
        setup: [],
        validate: () => Effect.succeed({ displayName: "Acme", accountId: "acme-1" }),
      }),
      registerEventSource(host, {
        id: "acme",
        connectionType: "acme/acme",
        feeds: IDLE_FEEDS,
        entityKinds: [TICKET_KIND, PROJECT_KIND],
        // The ticket kind declares `changeReview`, which the host refuses
        // without this facet. The scripted `EntityLookups` stands in for it.
        entityLookup: {
          recognize: () => [],
          search: () => Effect.die("scripted by EntityLookups"),
          resolve: () => Effect.die("scripted by EntityLookups"),
          changeReview: {
            readFiles: () => Effect.die("scripted by EntityLookups"),
            readReviewThreads: () => Effect.die("scripted by EntityLookups"),
            publishComment: () => Effect.die("scripted by EntityLookups"),
          },
        },
        kinds: {
          "acme.thing.done": {
            description: "Something was done.",
            schema: Schema.Struct({ title: Schema.String }),
            availableToTriage: true,
          },
        },
        open: IDLE_INGEST_OPEN,
      }),
    ),
  activate: () => Effect.succeed(Effect.void),
};

const KIND = "acme/ticket";
const UNKNOWN_ENTITY_ID = "0199e0e7-9999-7000-8000-000000000000";
const ticketRef = (key: string): ExternalRef => `acme:ticket:${key}`;
const projectRef = (key: string): ExternalRef => `acme:project:${key}`;

/** What the scripted lookups do. A test replaces the parts it cares about. */
interface Script {
  resolve: (target: EntityRecognition) => DecidedResolution;
  search: () => SearchOutcome;
  recognize: (text: string) => ReadonlyArray<EntityRecognition>;
  readBlocks: () => BlocksOutcome;
  readFiles: (cursor: string | null) => ReadOutcome<unknown>;
  readReviewThreads: () => ReadOutcome<unknown>;
  publishComment: () => PublishOutcome;
  /** The Connections named to post and the comment of each `publishComment` call. */
  readonly published: Array<{ choice: PostingChoice; comment: ChangeComment }>;
  readonly resolved: Array<EntityRecognition>;
}

const buildScript = (): Script => ({
  resolve: () => ({ missing: "unknown" }),
  search: () => ({ observations: [], incomplete: false, outcome: "results" }),
  recognize: () => [],
  readBlocks: () => ({ blocks: [] }),
  readFiles: () => ({ unreadable: true }),
  readReviewThreads: () => ({ unreadable: true }),
  publishComment: () => ({ refused: "not scripted" }),
  published: [],
  resolved: [],
});

const buildLookups = (script: Script): EntityLookups["Service"] => ({
  recognize: (text) =>
    Effect.succeed(
      script.recognize(text).map((recognition) => ({ pluginId: "acme", recognition })),
    ),
  listLinkSources: () => Effect.succeed(["acme"]),
  readBlocks: () => Effect.sync(() => script.readBlocks()),
  readFiles: (_pluginId, _ref, cursor) =>
    Effect.sync(() => script.readFiles(cursor) as ReadOutcome<never>),
  readReviewThreads: () => Effect.sync(() => script.readReviewThreads() as ReadOutcome<never>),
  publishComment: (_pluginId, choice, _ref, comment) =>
    Effect.sync(() => {
      script.published.push({ choice, comment });
      return script.publishComment();
    }),
  search: () => Effect.sync(() => script.search()),
  resolve: (_pluginId, target) =>
    Effect.sync(() => {
      script.resolved.push(target);
      return script.resolve(target);
    }),
});

const A_SESSION = {
  _tag: "session",
  sessionId: "0199e0e7-0002-7000-8000-000000000000",
  grants: ["task.read", "task.update", "task.create", "connection.read"],
} as unknown as Actor;

/** The observation of a ticket the tracker reports, as a Connection would report it. */
const buildObservation = (
  key: string,
  overrides: Partial<FullEntityObservation> = {},
): FullEntityObservation => ({
  kind: "ticket",
  ref: ticketRef(key),
  title: `Ticket ${key}`,
  url: `https://tracker.example/${key}`,
  lifecycle: "open",
  fields: { key: key.toUpperCase() },
  status: "todo",
  concerns: ["assigned"],
  sourceUpdatedAt: "2026-03-01T00:00:00.000Z",
  ...overrides,
});

interface Arranged {
  readonly script: Script;
  /** The Connection of the plugin. */
  readonly connectionId: string;
  readonly service: ExternalEntityService["Service"];
  readonly tasks: TaskService["Service"];
  readonly sql: SqlClient.SqlClient;
  /** Stores what a Connection reports, as a poll would. */
  readonly report: (
    connectionId: string,
    observations: ReadonlyArray<EntityObservation>,
  ) => Effect.Effect<void, unknown>;
  /** Stores a ticket's partial record, as a read of something that mentions it would. */
  readonly reportPartial: (key: string) => Effect.Effect<void, unknown>;
  /** Returns the id of the entity of a ref. */
  readonly entityId: (ref: string) => Effect.Effect<string, unknown>;
  /** Inserts another Connection of the plugin, which is another account. */
  readonly insertAccount: (accountId: string) => Effect.Effect<string, unknown>;
  readonly countTasks: Effect.Effect<number, unknown>;
  /** Every change a committed transaction announced so far. */
  readonly published: Array<Change>;
}

/** The list that holds every thing on the Inbox. */
const EVERYTHING = { mode: "first", list: { savedQuery: "everything" } } as const;

/** Reads the first page of the list that holds every thing. */
const readEverything = (service: ExternalEntityService["Service"]) =>
  Effect.map(service.queryInbox(EVERYTHING), (reply) => narrowInboxReply("first", reply));

const buildLayer = (script: Script) =>
  ExternalEntityServiceLayer.pipe(
    Layer.provideMerge(SettingsLayer),
    Layer.provideMerge(Layer.succeed(EntityLookups)(buildLookups(script))),
    Layer.provideMerge(
      TaskServiceLayer.pipe(
        Layer.provideMerge(NotifierLayer),
        Layer.provideMerge(TaskServicePortsLayer),
        Layer.provideMerge(Layer.mergeAll(AuditLogLayer, PlatformEventsLayer)),
      ),
    ),
    Layer.provideMerge(buildPluginStack()),
  );

/** Runs `body` as the user on a fresh database, with the tracker plugin running and one Connection. */
const run = <A>(
  body: (arranged: Arranged) => Effect.Effect<A, unknown, SqlClient.SqlClient>,
): Promise<A> => {
  const script = buildScript();
  const published: Array<Change> = [];
  return Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const host = yield* PluginHost;
      yield* host.boot([trackerPlugin]);
      const connections = yield* connectionRepository;
      const entities = yield* externalEntityRepository;
      const kinds = yield* host.listEntityKinds("acme");
      const at = new Date().toISOString();

      const insertAccount = (accountId: string) =>
        Effect.map(
          withTransaction(
            sql,
            connections.insert({
              pluginId: "acme",
              type: "acme/acme",
              label: accountId,
              displayName: accountId,
              accountId,
              labels: [],
              config: {},
              at,
            }),
          ),
          (inserted) => inserted.id,
        );

      const render = (observation: EntityObservation) =>
        Effect.gen(function* () {
          const declaration = kinds.find(
            (candidate) => candidate.word === `acme/${observation.kind}`,
          )!;
          if (observation.partial === true) {
            const entity: ObservedEntity = {
              kind: declaration.word,
              observation,
              slots: { noun: declaration.noun, pace: "context" },
            };
            return entity;
          }
          const slots = yield* renderEntitySlots(declaration, observation);
          const entity: ObservedEntity = {
            kind: declaration.word,
            observation,
            slots,
            fieldRows: [],
          };
          return entity;
        });

      const report = (connectionId: string, observations: ReadonlyArray<EntityObservation>) =>
        Effect.gen(function* () {
          const observed = yield* Effect.forEach(observations, render);
          const byKind = new Map<string, Array<ObservedEntity>>();
          for (const entity of observed) {
            byKind.set(entity.kind, [...(byKind.get(entity.kind) ?? []), entity]);
          }
          for (const [kind, group] of byKind) {
            yield* withTransaction(
              sql,
              entities.reconcile({
                connectionId,
                kind,
                complete: false,
                observed: group,
                actor: "plugin:acme",
                environment: { now: at, activePluginIds: ["acme"] },
              }),
            );
          }
        });

      const connectionId = yield* insertAccount("acme-1");
      return yield* body({
        script,
        published,
        connectionId,
        service: yield* ExternalEntityService,
        tasks: yield* TaskService,
        sql,
        report,
        reportPartial: (key) =>
          report(connectionId, [
            { kind: "ticket", ref: ticketRef(key), title: `Ticket ${key}`, partial: true },
          ]),
        entityId: (ref) =>
          Effect.map(entities.readTaskableEntity({ ref }), (found) => Option.getOrThrow(found).id),
        insertAccount,
        countTasks: Effect.map(
          sql<{ readonly n: number }>`SELECT count(*) AS n FROM tasks`,
          (rows) => rows[0]!.n,
        ),
      });
    }).pipe(
      Effect.provideService(CurrentActor, USER),
      Effect.provide(buildLayer(script)),
      Effect.provide(
        Layer.succeed(AfterCommit)({
          publish: (changes) =>
            Effect.sync(() => {
              published.push(...changes);
            }),
        }),
      ),
    ) as Effect.Effect<A>,
  );
};

describe("takeOn", () => {
  it("makes one Task when two callers take the same entity on at once", async () => {
    const { results, taskCount } = await run(
      ({ service, report, connectionId, entityId, countTasks }) =>
        Effect.gen(function* () {
          yield* report(connectionId, [buildObservation("1")]);
          const id = yield* entityId(ticketRef("1"));
          const results = yield* Effect.all([service.takeOn(id), service.takeOn(id)], {
            concurrency: 2,
          });
          return { results, taskCount: yield* countTasks };
        }),
    );
    expect(taskCount).toBe(1);
    expect(results[0].taskId).toBe(results[1].taskId);
    expect(results.filter((result) => result.created)).toHaveLength(1);
  });

  it("returns the existing Task for a second account or another author, makes a new Task after completion, and enforces validation and user-only access", async () => {
    // Second account gets the first account's Task
    const secondAccountResults = await run(
      ({ service, report, connectionId, insertAccount, entityId }) =>
        Effect.gen(function* () {
          const second = yield* insertAccount("acme-2");
          yield* report(connectionId, [buildObservation("1")]);
          yield* report(second, [buildObservation("1")]);
          const id = yield* entityId(ticketRef("1"));
          return [yield* service.takeOn(id), yield* service.takeOn(id)];
        }),
    );
    expect(secondAccountResults[1]).toEqual({
      taskId: secondAccountResults[0]!.taskId,
      created: false,
    });

    // Takes on a Task that something else made, once, keeping the original author
    const existingTask = await run(({ service, sql, report, connectionId, entityId, countTasks }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [buildObservation("1")]);
        const id = yield* entityId(ticketRef("1"));
        const tasks = yield* taskRepository;
        const other = yield* withTransaction(
          sql,
          tasks.insert({
            title: "Made by a session",
            description: "",
            status: "open",
            stage: "planned",
            priority: "normal",
            labels: [],
            projectId: undefined,
            provenance: [{ ref: ticketRef("1") }],
            at: "2026-03-01T00:00:00.000Z",
            actor: "session:0190c000-0000-7000-8000-0000000000e1",
          }),
        );
        const first = yield* service.takeOn(id);
        const second = yield* service.takeOn(id);
        const links = yield* sql<{
          readonly task_id: Uint8Array;
          readonly taken_at: string | null;
          readonly taken_by: string | null;
          readonly linked_by: string;
        }>`SELECT task_id, taken_at, taken_by, linked_by FROM task_entity_links`;
        expect(yield* countTasks).toBe(1);
        expect(first.taskId).toBe(other.id);
        return { first, second, links };
      }),
    );
    expect(existingTask.first.created).toBe(false);
    expect(existingTask.second.created).toBe(false);
    expect(existingTask.links).toHaveLength(1);
    expect(existingTask.links[0]!.taken_at).not.toBeNull();
    expect(uuidToString(existingTask.links[0]!.task_id)).toBe(existingTask.first.taskId);
    expect(existingTask.links[0]!.taken_by).toBe("user");
    expect(existingTask.links[0]!.linked_by).toBe("session:0190c000-0000-7000-8000-0000000000e1");

    // Finished Task -> new Task; unknown id -> not_found; place -> invalid_state; session -> forbidden
    const lifecycleAndErrors = await run(({ service, tasks, report, connectionId, entityId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [
          buildObservation("1"),
          {
            kind: "project",
            ref: projectRef("harbour"),
            title: "Harbour",
            fields: { key: "HARBOUR" },
            concerns: [],
            sourceUpdatedAt: "2026-03-01T00:00:00.000Z",
          },
        ]);
        const id = yield* entityId(ticketRef("1"));
        const placeId = yield* entityId(projectRef("harbour"));
        const first = yield* service.takeOn(id);
        yield* tasks.update({ taskId: first.taskId, stage: "done" });
        const second = yield* service.takeOn(id);
        return {
          first,
          second,
          unknown: yield* Effect.flip(service.takeOn(UNKNOWN_ENTITY_ID)),
          session: yield* Effect.flip(
            Effect.provideService(service.takeOn(id), CurrentActor, A_SESSION),
          ),
          place: yield* Effect.flip(service.takeOn(placeId)),
        };
      }),
    );
    expect(lifecycleAndErrors.second.created).toBe(true);
    expect(lifecycleAndErrors.second.taskId).not.toBe(lifecycleAndErrors.first.taskId);
    expect(lifecycleAndErrors.unknown).toMatchObject({ error: { code: "not_found" } });
    expect(lifecycleAndErrors.session).toMatchObject({ error: { code: "forbidden" } });
    expect(lifecycleAndErrors.place).toMatchObject({ error: { code: "invalid_state" } });
    expect(JSON.stringify(lifecycleAndErrors.place)).toContain("place");
  });

  it("enforces nuanced multi-grant rules for Inbox, detail (no run.read), and inbox group", async () => {
    const ALL = ["task.read", "signal.read", "workflow.read", "connection.read", "run.read"];
    const { refused, group } = await run(({ service, report, connectionId, entityId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [buildObservation("1")]);
        const id = yield* entityId(ticketRef("1"));
        const refused = yield* Effect.forEach(ALL, (missing) => {
          const actor = {
            ...A_SESSION,
            grants: ALL.filter((grant) => grant !== missing),
          } as unknown as Actor;
          return Effect.all([
            Effect.flip(Effect.provideService(readEverything(service), CurrentActor, actor)),
            Effect.exit(Effect.provideService(service.read(id), CurrentActor, actor)),
          ]).pipe(Effect.map(([inbox, detail]) => ({ missing, inbox, detail })));
        });
        const asGroup = (grants: ReadonlyArray<string>) =>
          Effect.provideService(service.readInboxGroup(ticketRef("1")), CurrentActor, {
            ...A_SESSION,
            grants,
          } as unknown as Actor);
        return {
          refused,
          group: {
            noSignals: yield* Effect.flip(asGroup(["task.read"])),
            noTasks: yield* Effect.flip(asGroup(["signal.read"])),
            allowed: yield* asGroup(["task.read", "signal.read"]),
          },
        };
      }),
    );
    for (const { missing, inbox, detail } of refused) {
      expect(inbox).toMatchObject({ error: { code: "forbidden", details: { grant: missing } } });
      if (missing === "run.read") {
        expect(detail._tag).toBe("Success");
      } else {
        expect(detail).toMatchObject({
          cause: {
            reasons: [{ error: { error: { code: "forbidden", details: { grant: missing } } } }],
          },
        });
      }
    }
    expect(group.noSignals).toMatchObject({
      error: { code: "forbidden", details: { grant: "signal.read" } },
    });
    expect(group.noTasks).toMatchObject({
      error: { code: "forbidden", details: { grant: "task.read" } },
    });
    expect(group.allowed.labelRef).toBe(ticketRef("1"));
  });

  it("picks the stage declared by status (else planned), and selects a unique live Project for the repository", async () => {
    expect(chooseStageForEntity({ stage: undefined })).toBe("planned");

    const { stages, doingStatus } = await run(
      ({ service, tasks, report, connectionId, entityId }) =>
        Effect.gen(function* () {
          yield* report(connectionId, [
            buildObservation("todo", { status: "todo" }),
            buildObservation("doing", { status: "doing" }),
            buildObservation("backlog", { status: "backlog" }),
            {
              kind: "ticket",
              ref: ticketRef("bare"),
              title: "Ticket bare",
              url: "https://tracker.example/bare",
              lifecycle: "open",
              fields: { key: "BARE" },
              concerns: ["assigned"],
              sourceUpdatedAt: "2026-03-01T00:00:00.000Z",
            },
          ]);
          const stages: Record<string, string> = {};
          for (const key of ["todo", "doing", "backlog", "bare"]) {
            const made = yield* service.takeOn(yield* entityId(ticketRef(key)));
            stages[key] = (yield* tasks.read(made.taskId)).stage;
          }
          const doing = yield* service.read(yield* entityId(ticketRef("doing")));
          return { stages, doingStatus: doing.status };
        }),
    );
    expect(stages).toEqual({
      todo: "planned",
      doing: "building",
      backlog: "planned",
      bare: "planned",
    });
    expect(doingStatus).toEqual({ shape: "half", tone: "active", label: "In progress" });

    const REMOTE = "github.com/acme/web";
    const arrange =
      (
        projectNames: ReadonlyArray<string>,
        withResource: boolean,
        deletedNames: ReadonlyArray<string> = [],
      ) =>
      (arranged: Arranged) =>
        Effect.gen(function* () {
          const { sql, report, connectionId, entityId, service, tasks } = arranged;
          const at = new Date().toISOString();
          const resources = yield* resourceRepository;
          const projects = yield* projectRepository;
          const projectIds: Array<string> = [];
          yield* withTransaction(
            sql,
            Effect.gen(function* () {
              for (const name of projectNames) {
                projectIds.push(
                  (yield* projects.insert({ name, description: undefined, mcpServerIds: [], at }))
                    .id,
                );
              }
              const deletedIds: Array<string> = [];
              for (const name of deletedNames) {
                const deleted = yield* projects.insert({
                  name,
                  description: undefined,
                  mcpServerIds: [],
                  at,
                });
                yield* projects.softDelete(deleted.id, at);
                deletedIds.push(deleted.id);
              }
              if (!withResource) return;
              const resource = yield* resources.insert({
                kind: "repo",
                remote: `https://${REMOTE}.git`,
                canonicalRemote: REMOTE,
                label: null,
                connectionId: null,
                setupCommand: null,
                workspaceInclude: true,
                at,
              });
              yield* resources.setProjects(resource.id, [...projectIds, ...deletedIds]);
            }),
          );
          yield* report(connectionId, [
            buildObservation("1", { repository: { target: { remote: REMOTE } } }),
          ]);
          const made = yield* service.takeOn(yield* entityId(ticketRef("1")));
          return { projectId: (yield* tasks.read(made.taskId)).projectId, projectIds };
        });

    const unique = await run(arrange(["Web"], true));
    expect(unique.projectId, "unique project").toBe(unique.projectIds[0]);
    expect((await run(arrange(["Web", "Shop"], true))).projectId, "two projects").toBeUndefined();
    expect((await run(arrange(["Web"], false))).projectId, "no resource").toBeUndefined();
    expect(
      (await run(arrange([], true, ["Old"]))).projectId,
      "only deleted project",
    ).toBeUndefined();
    const withDeleted = await run(arrange(["Web"], true, ["Old"]));
    expect(withDeleted.projectId, "live project beside deleted").toBe(withDeleted.projectIds[0]);
  });

  describe("the read before a Task", () => {
    it("reads partial or inaccessible records before creating a Task, and refuses failed, partial, or mismatched answers", async () => {
      const ok = await run((arranged) =>
        Effect.gen(function* () {
          const { script, service, reportPartial, entityId, connectionId } = arranged;
          yield* reportPartial("1");
          script.resolve = () => ({
            found: { connectionId, observation: buildObservation("1") },
          });
          const made = yield* service.takeOn(yield* entityId(ticketRef("1")));
          return { made, resolved: script.resolved };
        }),
      );
      expect(ok.made.created).toBe(true);
      expect(ok.resolved).toEqual([
        { recognized: "ref", form: "identifier", ref: ticketRef("1"), kind: KIND },
      ]);

      const lostAccess = await run((arranged) =>
        Effect.gen(function* () {
          const { script, service, report, connectionId, sql, entityId, countTasks } = arranged;
          yield* report(connectionId, [buildObservation("1")]);
          const entities = yield* externalEntityRepository;
          yield* withTransaction(
            sql,
            entities.reportMissing({
              connectionId,
              ref: ticketRef("1"),
              reason: "inaccessible",
              environment: { now: new Date().toISOString(), activePluginIds: ["acme"] },
            }),
          );
          script.resolve = () => ({ missing: "inaccessible" });
          const error = yield* Effect.flip(service.takeOn(yield* entityId(ticketRef("1"))));
          return { error, taskCount: yield* countTasks };
        }),
      );
      expect(lostAccess.error, "lost access").toMatchObject({ error: { code: "invalid_state" } });
      expect(lostAccess.taskCount).toBe(0);

      const badAnswers = await run((arranged) =>
        Effect.gen(function* () {
          const { script, service, reportPartial, connectionId, entityId, countTasks } = arranged;
          yield* reportPartial("1");
          const id = yield* entityId(ticketRef("1"));
          script.resolve = () => ({
            found: {
              connectionId,
              observation: {
                kind: "ticket",
                ref: ticketRef("1"),
                title: "Only a title",
                partial: true,
              },
            },
          });
          const partialErr = yield* Effect.flip(service.takeOn(id));
          script.resolve = () => ({
            found: { connectionId, observation: buildObservation("2") },
          });
          const wrongRefErr = yield* Effect.flip(service.takeOn(id));
          return { partialErr, wrongRefErr, taskCount: yield* countTasks };
        }),
      );
      expect(badAnswers.partialErr, "partial answer").toMatchObject({
        error: { code: "invalid_state" },
      });
      expect(badAnswers.wrongRefErr, "wrong ref").toMatchObject({
        error: { code: "invalid_state" },
      });
      expect(badAnswers.taskCount).toBe(0);
    });

    it("makes no Task for a record that loses access between the check and the write", async () => {
      const { error, taskCount, resolvedCount } = await run((arranged) =>
        Effect.gen(function* () {
          const { script, service, report, connectionId, sql, entityId, countTasks } = arranged;
          yield* report(connectionId, [buildObservation("1")]);
          const id = yield* entityId(ticketRef("1"));
          const entities = yield* externalEntityRepository;
          // Holds the writer while access is taken away, so the take-on has
          // checked the rows (they look fine) and waits to write.
          const holding = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const holder = yield* Effect.forkChild(
            withTransaction(
              sql,
              Effect.andThen(
                entities.reportMissing({
                  connectionId,
                  ref: ticketRef("1"),
                  reason: "inaccessible",
                  environment: {
                    now: new Date().toISOString(),
                    activePluginIds: ["acme"],
                  },
                }),
                Effect.andThen(Deferred.succeed(holding, undefined), Deferred.await(release)),
              ),
            ),
          );
          yield* Deferred.await(holding);
          const taking = yield* Effect.forkChild(Effect.flip(service.takeOn(id)));
          // The database driver is synchronous, so the take-on runs its check and
          // stops at the writer within a few turns of the scheduler. No clock is
          // involved. If it had not got there yet, it would read the lost access
          // itself and call the lookups, which the assertion below catches.
          yield* Effect.repeat(Effect.yieldNow, { times: 100 });
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(holder);
          const error = yield* Fiber.join(taking);
          return {
            error,
            taskCount: yield* countTasks,
            resolvedCount: script.resolved.length,
          };
        }),
      );
      // The read never happened, so the failure came from the check in the transaction.
      expect(resolvedCount).toBe(0);
      expect(error).toMatchObject({ error: { code: "conflict" } });
      expect(taskCount).toBe(0);
    });
  });
});

describe("taking several things on as one Task", () => {
  /** Prepares the things, then makes the Task in a transaction, as placement does around its own. */
  const takeTogether = (
    { service, sql }: Arranged,
    ids: ReadonlyArray<string>,
    title = "Both things",
  ) =>
    Effect.gen(function* () {
      const prepared = yield* service.prepareThingsForTask(ids);
      return yield* withTransaction(
        sql,
        service.takeOnAsOneTask(prepared, {
          title,
          projectId: undefined,
          leadSessionId: "01a22093-0000-7000-8000-000000000001",
        }),
      );
    });

  const countLinks = (sql: SqlClient.SqlClient) =>
    Effect.map(
      sql<{ readonly n: number }>`SELECT count(*) AS n FROM task_entity_links`,
      (rows) => rows[0]!.n,
    );

  it("reads a thing it holds only in part, and links one Task to both things", async () => {
    const { taskId, title, links, resolved } = await run((arranged) =>
      Effect.gen(function* () {
        const { script, report, reportPartial, connectionId, entityId, sql } = arranged;
        yield* report(connectionId, [buildObservation("1")]);
        yield* reportPartial("2");
        script.resolve = () => ({
          found: { connectionId, observation: buildObservation("2") },
        });
        const ids = [yield* entityId(ticketRef("1")), yield* entityId(ticketRef("2"))];
        const { taskId } = yield* takeTogether(arranged, ids);
        const task = yield* arranged.tasks.read(taskId);
        return {
          taskId,
          title: task.title,
          links: yield* countLinks(sql),
          resolved: script.resolved.map((target) => (target as { ref: string }).ref),
        };
      }),
    );
    expect(taskId).toBeDefined();
    expect(title).toBe("Both things");
    expect(links).toBe(2);
    expect(resolved).toEqual([ticketRef("2")]);
  });

  it("refuses when a read fails, a thing is already on an active Task, or access is lost before write", async () => {
    const readFail = await run((arranged) =>
      Effect.gen(function* () {
        const { script, report, reportPartial, connectionId, entityId, countTasks, sql } = arranged;
        yield* report(connectionId, [buildObservation("1")]);
        yield* reportPartial("2");
        script.resolve = () => ({ missing: "not-found" });
        const ids = [yield* entityId(ticketRef("1")), yield* entityId(ticketRef("2"))];
        const error = yield* Effect.flip(takeTogether(arranged, ids));
        return { error, taskCount: yield* countTasks, links: yield* countLinks(sql) };
      }),
    );
    expect(readFail.error).toMatchObject({ error: { code: "invalid_state" } });
    expect((readFail.error as { error: { message: string } }).error.message).toContain(
      ticketRef("2"),
    );
    expect(readFail.taskCount).toBe(0);
    expect(readFail.links).toBe(0);

    const activeTask = await run((arranged) =>
      Effect.gen(function* () {
        const { script, service, report, reportPartial, connectionId, entityId } = arranged;
        yield* report(connectionId, [buildObservation("1")]);
        yield* reportPartial("2");
        script.resolve = () => ({
          found: { connectionId, observation: buildObservation("2") },
        });
        const taken = yield* entityId(ticketRef("1"));
        yield* service.takeOn(taken);
        const partial = yield* entityId(ticketRef("2"));
        const error = yield* Effect.flip(service.prepareThingsForTask([partial, taken]));
        return { error, resolved: script.resolved.length };
      }),
    );
    expect(activeTask.error).toMatchObject({ error: { code: "conflict" } });
    expect((activeTask.error as { error: { message: string } }).error.message).toContain(
      "is already on the Task",
    );
    expect(activeTask.resolved).toBe(0);

    const lostAccess = await run((arranged) =>
      Effect.gen(function* () {
        const { service, report, connectionId, entityId, sql, countTasks } = arranged;
        yield* report(connectionId, [buildObservation("1")]);
        const ids = [yield* entityId(ticketRef("1"))];
        const prepared = yield* service.prepareThingsForTask(ids);
        const entities = yield* externalEntityRepository;
        yield* withTransaction(
          sql,
          entities.reportMissing({
            connectionId,
            ref: ticketRef("1"),
            reason: "inaccessible",
            environment: { now: new Date().toISOString(), activePluginIds: ["acme"] },
          }),
        );
        const error = yield* Effect.flip(
          withTransaction(
            sql,
            service.takeOnAsOneTask(prepared, {
              title: "Never made",
              projectId: undefined,
              leadSessionId: "01a22093-0000-7000-8000-000000000001",
            }),
          ),
        );
        return { error, taskCount: yield* countTasks };
      }),
    );
    expect(lostAccess.error).toMatchObject({ error: { code: "conflict" } });
    expect(lostAccess.taskCount).toBe(0);
  });
});

describe("readBlocks", () => {
  const ARRANGE_ONE = ({ report, connectionId, entityId }: Arranged) =>
    Effect.gen(function* () {
      yield* report(connectionId, [buildObservation("1")]);
      return yield* entityId(ticketRef("1"));
    });

  it("returns validated blocks (or empty), maps unreadable/invalid/rate-limited errors, and refuses unknown, place, or unauthorized callers", async () => {
    const result = await run((arranged) =>
      Effect.gen(function* () {
        const id = yield* ARRANGE_ONE(arranged);
        const empty = yield* arranged.service.readBlocks(id);

        arranged.script.readBlocks = () => ({
          blocks: [
            { type: "text", markdown: "hello" },
            { type: "code", text: "const a = 1;" },
          ],
        });
        const filled = yield* arranged.service.readBlocks(id);

        arranged.script.readBlocks = () => ({ unreadable: true });
        const unreadable = yield* Effect.flip(arranged.service.readBlocks(id));
        arranged.script.readBlocks = () => ({ blocks: [{ type: "fields", rows: [] }] });
        const invalid = yield* Effect.flip(arranged.service.readBlocks(id));
        arranged.script.readBlocks = () => ({
          blocks: [{ type: "calender", day: "2026-11-12" }],
        });
        const misspelled = yield* Effect.flip(arranged.service.readBlocks(id));
        arranged.script.readBlocks = () => ({ unreadable: true, retryAfterSeconds: 30 });
        const rateLimited = yield* Effect.flip(arranged.service.readBlocks(id));

        yield* arranged.report(arranged.connectionId, [
          {
            kind: "project",
            ref: projectRef("harbour"),
            title: "Harbour",
            fields: { key: "HARBOUR" },
            concerns: [],
            sourceUpdatedAt: "2026-03-01T00:00:00.000Z",
          },
        ]);
        const noGrants = { ...A_SESSION, grants: ["task.read"] } as unknown as Actor;
        return {
          empty,
          filled,
          safeErrors: [unreadable, invalid, misspelled],
          rateLimited,
          unknown: yield* Effect.flip(
            arranged.service.readBlocks("0199e0e7-0000-7000-8000-000000000000"),
          ),
          place: yield* Effect.flip(
            arranged.service.readBlocks(yield* arranged.entityId(projectRef("harbour"))),
          ),
          forbidden: yield* Effect.flip(
            Effect.provideService(arranged.service.readBlocks(id), CurrentActor, noGrants),
          ),
        };
      }),
    );

    expect(result.empty).toEqual({ blocks: [] });
    expect(result.filled).toEqual({
      blocks: [
        { type: "text", markdown: "hello" },
        { type: "code", text: "const a = 1;" },
      ],
    });
    for (const error of result.safeErrors) {
      expect(error).toMatchObject({
        error: { code: "invalid_state", details: { reason: "source-unreadable" } },
      });
    }
    expect(result.safeErrors[1]).toEqual(result.safeErrors[0]);
    expect(result.safeErrors[2]).toEqual(result.safeErrors[0]);
    expect(result.rateLimited).toMatchObject({
      error: { code: "invalid_state", details: { reason: "rate-limited" } },
    });
    expect(result.unknown).toMatchObject({ error: { code: "not_found" } });
    expect(result.place).toMatchObject({ error: { code: "not_found" } });
    expect(result.forbidden).toMatchObject({
      error: { code: "forbidden", details: { grant: "signal.read" } },
    });
  });
});

describe("readChanges and readReviewThreads", () => {
  const ARRANGE_ONE = ({ report, connectionId, entityId }: Arranged) =>
    Effect.gen(function* () {
      yield* report(connectionId, [buildObservation("1")]);
      return yield* entityId(ticketRef("1"));
    });
  const BASE = "a".repeat(40);
  const HEAD = "b".repeat(40);
  const buildFile = (path: string, patch: string | null) => ({
    path,
    previousPath: null,
    change: "modified" as const,
    additions: 1,
    deletions: 1,
    binary: false,
    patch,
    ...(patch === null ? { patchOmitted: "tooLarge" as const } : {}),
  });
  const buildThread = (id: string, body = "Round this.") => ({
    id,
    path: "src/cart.ts",
    side: "new" as const,
    startLine: null,
    line: 3,
    originalLine: 3,
    resolved: false,
    outdated: false,
    diffHunk: "@@ -1,3 +1,3 @@\n a\n-b\n+c",
    comments: [
      {
        author: { name: "octocat" },
        body,
        createdAt: "2026-03-01T00:00:00Z",
        url: "https://github.com/acme/shop/pull/1#discussion_r1",
      },
    ],
  });

  it("returns paged files with 1 MiB / 4 MiB patch caps and review threads with truncated bodies", async () => {
    const result = await run((arranged) =>
      Effect.gen(function* () {
        const id = yield* ARRANGE_ONE(arranged);
        const cursors: Array<string | null> = [];
        arranged.script.readFiles = (cursor) => {
          cursors.push(cursor);
          return {
            read: {
              base: BASE,
              head: HEAD,
              additions: 2,
              deletions: 2,
              files: [buildFile(cursor === null ? "a.ts" : "b.ts", "@@ -1 +1 @@\n-a\n+b")],
              ...(cursor === null ? { nextCursor: "2" } : {}),
              truncated: false,
            },
          };
        };
        const first = yield* arranged.service.readChanges(id, null);
        const second = yield* arranged.service.readChanges(id, "2");

        const big = "+".repeat(1024 * 1024 + 1);
        const almost = "+".repeat(1000 * 1024);
        arranged.script.readFiles = () => ({
          read: {
            base: BASE,
            head: HEAD,
            additions: 0,
            deletions: 0,
            files: [
              buildFile("huge.ts", big),
              ...["1.ts", "2.ts", "3.ts", "4.ts", "5.ts"].map((path) => buildFile(path, almost)),
            ],
            truncated: false,
          },
        });
        const capped = yield* arranged.service.readChanges(id, null);

        arranged.script.readReviewThreads = () => ({
          read: { threads: [buildThread("t1", "x".repeat(70 * 1024))], truncated: true },
        });
        const threads = yield* arranged.service.readReviewThreads(id);
        return { first, second, cursors, capped, threads };
      }),
    );

    expect(result.cursors).toEqual([null, "2"]);
    expect(() => Schema.encodeSync(EntityChanges)(result.first)).not.toThrow();
    expect(result.first).toMatchObject({
      base: BASE,
      head: HEAD,
      nextCursor: "2",
      truncated: false,
    });
    expect(result.first.files.map((file) => file.path)).toEqual(["a.ts"]);
    expect(result.second.files.map((file) => file.path)).toEqual(["b.ts"]);
    expect(result.second).not.toHaveProperty("nextCursor");
    expect(result.capped.files.map((file) => file.patchOmitted ?? "kept")).toEqual([
      "tooLarge",
      "kept",
      "kept",
      "kept",
      "kept",
      "tooLarge",
    ]);
    expect(result.threads.truncated).toBe(true);
    expect(result.threads.threads).toHaveLength(1);
    expect(result.threads.threads[0]!.comments[0]!.createdAt).toBe("2026-03-01T00:00:00.000Z");
    expect(() => Schema.encodeSync(EntityReviewThreads)(result.threads)).not.toThrow();
    const body = result.threads.threads[0]!.comments[0]!.body;
    expect(body.endsWith("…")).toBe(true);
    expect(new TextEncoder().encode(body).byteLength).toBeLessThanOrEqual(64 * 1024);
  });

  it("maps rate-limited, unreadable/bound-violation, inactive-kind, unknown/place, and missing-grant errors", async () => {
    const result = await run((arranged) =>
      Effect.gen(function* () {
        const id = yield* ARRANGE_ONE(arranged);
        yield* arranged.report(arranged.connectionId, [
          {
            kind: "project",
            ref: projectRef("harbour"),
            title: "Harbour",
            fields: { key: "HARBOUR" },
            concerns: [],
            sourceUpdatedAt: "2026-03-01T00:00:00.000Z",
          },
        ]);

        arranged.script.readFiles = () => ({ unreadable: true, retryAfterSeconds: 41.2 });
        const rateLimited = yield* Effect.flip(arranged.service.readChanges(id, null));

        const unreadable = yield* Effect.flip(arranged.service.readReviewThreads(id));
        arranged.script.readReviewThreads = () => ({
          read: {
            threads: Array.from({ length: 101 }, (_, index) => buildThread(`t${index}`)),
            truncated: false,
          },
        });
        const tooMany = yield* Effect.flip(arranged.service.readReviewThreads(id));
        arranged.script.readFiles = () => ({
          read: {
            base: BASE,
            head: HEAD,
            additions: 0,
            deletions: 0,
            files: [{ ...buildFile("a.ts", "@@"), patchOmitted: "binary" }],
            truncated: false,
          },
        });
        const omittedWithPatch = yield* Effect.flip(arranged.service.readChanges(id, null));

        const noGrants = { ...A_SESSION, grants: ["task.read"] } as unknown as Actor;
        const unknown = yield* Effect.flip(
          arranged.service.readChanges("0199e0e7-0000-7000-8000-000000000000", null),
        );
        const place = yield* Effect.flip(
          arranged.service.readReviewThreads(yield* arranged.entityId(projectRef("harbour"))),
        );
        const forbidden = yield* Effect.flip(
          Effect.provideService(arranged.service.readReviewThreads(id), CurrentActor, noGrants),
        );

        let asked = 0;
        arranged.script.readFiles = () => {
          asked++;
          return { unreadable: true };
        };
        yield* withTransaction(
          arranged.sql,
          arranged.sql`UPDATE external_entities SET kind = 'gone/ticket'`,
        );
        const inactiveChanges = yield* Effect.flip(arranged.service.readChanges(id, null));
        const inactiveThreads = yield* Effect.flip(arranged.service.readReviewThreads(id));

        return {
          rateLimited,
          safeErrors: [unreadable, tooMany, omittedWithPatch],
          unknown,
          place,
          forbidden,
          inactiveChanges,
          inactiveThreads,
          asked,
        };
      }),
    );

    expect(result.rateLimited).toMatchObject({
      error: {
        code: "invalid_state",
        message: "The source asked to wait before it is read again. Try again in 42 seconds.",
        details: { reason: "rate-limited" },
      },
    });
    for (const error of result.safeErrors) {
      expect(error).toMatchObject({
        error: { code: "invalid_state", details: { reason: "source-unreadable" } },
      });
    }
    for (const error of [result.inactiveChanges, result.inactiveThreads]) {
      expect(error).toMatchObject({
        error: { code: "invalid_state", details: { reason: "no-change-review" } },
      });
    }
    expect(result.asked).toBe(0);
    expect(result.unknown).toMatchObject({ error: { code: "not_found" } });
    expect(result.place).toMatchObject({ error: { code: "not_found" } });
    expect(result.forbidden).toMatchObject({ error: { code: "forbidden" } });
  });
});

interface Refusal {
  readonly message: string;
  readonly details?: unknown;
}

describe("publishReviewComment", () => {
  const COMMENT: ChangeComment = {
    commit: "b".repeat(40),
    path: "src/cart.ts",
    side: "new",
    startLine: 3,
    endLine: 4,
    body: "Round this.",
  };
  const USER_ID = "0199f0b7-0000-7000-8000-000000000000";

  /** Sets the user's default GitHub account to `connectionId`. */
  const setDefaultAccount = (sql: SqlClient.SqlClient, connectionId: string) =>
    Effect.gen(function* () {
      const at = new Date().toISOString();
      yield* withTransaction(
        sql,
        Effect.andThen(
          sql`INSERT INTO users (id, username, password_hash, created_at, updated_at)
            VALUES (${uuidFromString(USER_ID)}, 'rogier', 'hash', ${at}, ${at})`,
          sql`INSERT INTO user_settings (user_id, key, value, updated_at)
            VALUES (${uuidFromString(USER_ID)}, 'github.defaultConnectionId',
              ${JSON.stringify(connectionId)}, ${at})`,
        ),
      );
    });

  it("selects default and repository Connections, refuses non-reviewable/unknown targets, and maps all source refusal modes", async () => {
    const remote = "github.com/acme/shop";
    const result = await run((arranged) =>
      Effect.gen(function* () {
        const workConnection = yield* arranged.insertAccount("acme-work");
        yield* arranged.report(arranged.connectionId, [
          buildObservation("1"),
          buildObservation("2", { repository: { target: { remote } } }),
          {
            kind: "project",
            ref: projectRef("harbour"),
            title: "Harbour",
            fields: { key: "HARBOUR" },
            concerns: [],
            sourceUpdatedAt: "2026-03-01T00:00:00.000Z",
          },
        ]);
        const id1 = yield* arranged.entityId(ticketRef("1"));
        const id2 = yield* arranged.entityId(ticketRef("2"));
        const placeId = yield* arranged.entityId(projectRef("harbour"));
        const repo = yield* insertRepo(arranged.sql, remote);
        yield* withTransaction(
          arranged.sql,
          arranged.sql`UPDATE resources SET connection_id = ${uuidFromString(workConnection)}
            WHERE id = ${uuidFromString(repo)}`,
        );
        yield* setDefaultAccount(arranged.sql, arranged.connectionId);

        // Place and unknown are refused before asking the source.
        const place = yield* Effect.flip(
          arranged.service.publishReviewComment(USER_ID, placeId, COMMENT),
        );
        const unknown = yield* Effect.flip(
          arranged.service.publishReviewComment(USER_ID, UNKNOWN_ENTITY_ID, COMMENT),
        );
        const askedBeforeValid = arranged.script.published.length;

        arranged.script.publishComment = () => ({
          published: { url: "https://github.com/acme/shop/pull/1#discussion_r9" },
        });
        const reply1 = yield* arranged.service.publishReviewComment(USER_ID, id1, COMMENT);
        yield* arranged.service.publishReviewComment(USER_ID, id2, COMMENT);
        const publishedChoices = [...arranged.script.published];

        const outcomes: ReadonlyArray<PublishOutcome> = [
          { refused: "Choose a default GitHub account in Settings." },
          { unreadable: true, retryAfterSeconds: 30 },
          { unreadable: true },
          { published: { url: "not an address" } },
          { timedOut: true },
        ];
        const errors = [];
        for (const outcome of outcomes) {
          arranged.script.publishComment = () => outcome;
          errors.push(
            yield* Effect.flip(arranged.service.publishReviewComment(USER_ID, id1, COMMENT)),
          );
        }
        return {
          place,
          unknown,
          askedBeforeValid,
          reply1,
          publishedChoices,
          work: workConnection,
          personal: arranged.connectionId,
          errors: errors.map((failure) => (failure as { readonly error: Refusal }).error),
        };
      }),
    );

    expect(result.place).toMatchObject({ error: { code: "not_found" } });
    expect(result.unknown).toMatchObject({ error: { code: "not_found" } });
    expect(result.askedBeforeValid).toBe(0);
    expect(result.reply1).toEqual({ url: "https://github.com/acme/shop/pull/1#discussion_r9" });
    expect(result.publishedChoices).toEqual([
      {
        choice: { repositoryConnectionId: undefined, defaultConnectionId: result.personal },
        comment: COMMENT,
      },
      {
        choice: { repositoryConnectionId: result.work, defaultConnectionId: result.personal },
        comment: COMMENT,
      },
    ]);
    expect(result.errors[0]).toMatchObject({
      code: "invalid_state",
      message: "Choose a default GitHub account in Settings.",
    });
    expect(result.errors[0]?.details).toBeUndefined();
    expect(result.errors[1]).toMatchObject({ details: { reason: "rate-limited" } });
    expect(result.errors[1]?.message).toContain("30 seconds");
    expect(result.errors[2]).toMatchObject({ details: { reason: "source-unreadable" } });
    expect(result.errors[3]?.message).toContain("address Hercule cannot keep");
    expect(result.errors[4]).toMatchObject({
      details: { reason: "publish-timed-out" },
      message: expect.stringContaining("may already be posted") as unknown,
    });
  });
});

describe("addToWork", () => {
  it("creates, follows, files under a Project, or reuses an active Task (with or without a record)", async () => {
    const created = await run((arranged) =>
      Effect.gen(function* () {
        const { script, service, tasks, sql, connectionId, entityId } = arranged;
        const projects = yield* projectRepository;
        const picked = yield* withTransaction(
          sql,
          projects.insert({
            name: "Web",
            description: undefined,
            mcpServerIds: [],
            at: new Date().toISOString(),
          }),
        );
        script.resolve = () => ({
          found: {
            connectionId,
            observation: buildObservation("9", { status: "doing", concerns: [] }),
          },
        });
        const result = yield* service.addToWork({ ref: ticketRef("9"), projectId: picked.id });
        const followed = (yield* service.read(yield* entityId(ticketRef("9")))).concerns;
        const entities = yield* externalEntityRepository;
        yield* withTransaction(
          sql,
          entities.reconcile({
            connectionId,
            kind: KIND,
            complete: true,
            observed: [],
            actor: "plugin:acme",
            environment: { now: new Date().toISOString(), activePluginIds: ["acme"] },
          }),
        );
        const detail = yield* service.read(yield* entityId(ticketRef("9")));
        return {
          result,
          picked: picked.id,
          task: yield* tasks.read(result.taskId),
          followed,
          inbox: yield* readEverything(service),
          stillThere: detail.concerns,
        };
      }),
    );
    expect(created.result).toMatchObject({ created: true, stage: "building", followed: true });
    expect(created.task).toMatchObject({
      stage: "building",
      title: "Ticket 9",
      projectId: created.picked,
    });
    expect(created.followed).toEqual(["following"]);
    expect(created.inbox.things.map((card) => card.ref)).toEqual([ticketRef("9")]);
    expect(created.inbox.things[0]).toMatchObject({ task: { id: created.task.id } });
    expect(created.stillThere).toEqual(["following"]);

    const reuse = await run(({ script, service, tasks, report, connectionId, countTasks }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [buildObservation("1")]);
        const first = yield* service.addToWork({ ref: ticketRef("1") });
        const second = yield* service.addToWork({ ref: ticketRef("1") });
        const made = yield* tasks.create({
          title: "Written by an agent",
          description: "",
          provenance: [{ ref: ticketRef("unseen") }],
        });
        const unseen = yield* service.addToWork({ ref: ticketRef("unseen") });
        return {
          first,
          second,
          made,
          unseen,
          resolved: script.resolved,
          taskCount: yield* countTasks,
        };
      }),
    );
    expect(reuse.first).toMatchObject({ followed: false, created: true });
    expect(reuse.second).toMatchObject({
      id: reuse.first.id,
      taskId: reuse.first.taskId,
      created: false,
    });
    expect(reuse.unseen).toEqual({
      taskId: reuse.made.id,
      created: false,
      stage: reuse.made.stage,
      followed: false,
    });
    expect(reuse.resolved).toEqual([]);
    expect(reuse.taskCount).toBe(2);
  });

  it("refuses a disabled account, unknown Project, context kind, or unowned ref without writing", async () => {
    const outcome = await run(({ script, service, sql, connectionId, countTasks }) =>
      Effect.gen(function* () {
        script.resolve = () => ({ found: { connectionId, observation: buildObservation("9") } });
        const badProject = yield* Effect.flip(
          service.addToWork({ ref: ticketRef("9"), projectId: UNKNOWN_ENTITY_ID }),
        );
        const contextErr = yield* Effect.flip(service.addToWork({ ref: projectRef("harbour") }));
        const unownedErr = yield* Effect.flip(service.addToWork({ ref: "other:thing:1" }));
        yield* withTransaction(
          sql,
          sql`UPDATE connections SET status = 'disabled' WHERE id = ${uuidFromString(connectionId)}`,
        );
        const disabledErr = yield* Effect.flip(service.addToWork({ ref: ticketRef("9") }));
        return {
          badProject,
          contextErr,
          unownedErr,
          disabledErr,
          tasks: yield* countTasks,
          entities: (yield* sql<{
            readonly n: number;
          }>`SELECT count(*) AS n FROM external_entities`)[0]!.n,
        };
      }),
    );
    expect(outcome.badProject).toMatchObject({ error: { code: "not_found" } });
    expect(outcome.contextErr).toMatchObject({ error: { code: "invalid_state" } });
    expect(outcome.unownedErr).toMatchObject({ error: { code: "invalid_state" } });
    expect(outcome.disabledErr).toMatchObject({ error: { code: "conflict" } });
    expect(outcome.tasks).toBe(0);
    expect(outcome.entities).toBe(0);
  });
});

describe("undoTakeOn", () => {
  it("deletes an untouched take-on Task, leaves newer/edited/relinked/other Tasks alone, and refuses sessions", async () => {
    const result = await run(({ service, tasks, report, connectionId, entityId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [buildObservation("1"), buildObservation("2")]);
        const one = yield* entityId(ticketRef("1"));
        const two = yield* entityId(ticketRef("2"));

        const made = yield* service.takeOn(one);
        const sessionErr = yield* Effect.flip(
          Effect.provideService(service.undoTakeOn(one, made.taskId), CurrentActor, A_SESSION),
        );
        const first = yield* service.undoTakeOn(one, made.taskId);
        const again = yield* service.takeOn(one);
        const second = yield* service.undoTakeOn(one, made.taskId);
        const survivor = yield* tasks.read(again.taskId);
        const gone = yield* Effect.flip(tasks.read(made.taskId));

        yield* tasks.update({ taskId: again.taskId, title: "Renamed" });
        const edited = yield* service.undoTakeOn(one, again.taskId);

        const madeTwo = yield* service.takeOn(two);
        const otherEntity = yield* service.undoTakeOn(one, madeTwo.taskId);
        const stillLive = (yield* tasks.read(madeTwo.taskId)).id === madeTwo.taskId;

        yield* tasks.update({ taskId: madeTwo.taskId, provenance: [{ ref: ticketRef("1") }] });
        const linked = yield* service.undoTakeOn(two, madeTwo.taskId);

        return {
          sessionErr,
          first,
          second,
          survivor,
          gone,
          edited,
          otherEntity,
          stillLive,
          linked,
        };
      }),
    );
    expect(result.sessionErr).toMatchObject({ error: { code: "forbidden" } });
    expect(result.first).toEqual({ undone: true });
    expect(result.second.undone).toBe(false);
    expect(result.survivor.id).toBeDefined();
    expect(result.gone).toMatchObject({ error: { code: "not_found" } });
    expect(result.edited.undone).toBe(false);
    expect(result.edited.reason).toContain("edited");
    expect(result.otherEntity.undone).toBe(false);
    expect(result.stillLive).toBe(true);
    expect(result.linked.undone).toBe(false);
    expect(result.linked.reason).toContain("another thing");
  });
});

/** Reads the links of a Task: the ref, and whether and when the user took it on. */
const readLinks = (sql: SqlClient.SqlClient, taskId: string) =>
  Effect.map(
    sql<{ readonly ref: string; readonly taken_at: string | null }>`
      SELECT ref, taken_at FROM task_entity_links
      WHERE task_id = ${uuidFromString(taskId)} ORDER BY ref`,
    (rows) => rows.map((row) => [row.ref, row.taken_at !== null] as const),
  );

describe("takeOnTogether and undoTakeOnTogether", () => {
  it("creates or joins one Task for multiple things, and refuses conflicting Tasks, places, unknown ids, or sessions", async () => {
    const created = await run(
      ({ service, tasks, sql, report, connectionId, entityId, countTasks }) =>
        Effect.gen(function* () {
          yield* report(connectionId, [
            buildObservation("1", { status: "doing" }),
            buildObservation("2"),
          ]);
          const ids = [yield* entityId(ticketRef("1")), yield* entityId(ticketRef("2"))];
          const result = yield* service.takeOnTogether({ ids, title: "Both tickets" });
          return {
            result,
            ids,
            links: yield* readLinks(sql, result.taskId),
            task: yield* tasks.read(result.taskId),
            taskCount: yield* countTasks,
          };
        }),
    );
    expect(created.result).toMatchObject({ created: true, added: 2, taken: 2 });
    expect(created.ids).toHaveLength(2);
    expect(created.links).toEqual([
      [ticketRef("1"), true],
      [ticketRef("2"), true],
    ]);
    expect(created.task).toMatchObject({ title: "Both tickets", stage: "building" });
    expect(created.taskCount).toBe(1);

    const joined = await run(
      ({ service, tasks, sql, report, connectionId, entityId, countTasks }) =>
        Effect.gen(function* () {
          yield* report(connectionId, [buildObservation("1"), buildObservation("2")]);
          const one = yield* entityId(ticketRef("1"));
          const two = yield* entityId(ticketRef("2"));
          const earlier = yield* tasks.create({
            title: "Earlier",
            description: "",
            stage: "planned",
            provenance: [{ ref: ticketRef("1") }],
          });
          const result = yield* service.takeOnTogether({ ids: [one, two], title: "Unused" });
          return {
            result,
            earlierId: earlier.id,
            links: yield* readLinks(sql, earlier.id),
            taskCount: yield* countTasks,
          };
        }),
    );
    expect(joined.result).toMatchObject({
      taskId: joined.earlierId,
      created: false,
      added: 1,
      taken: 2,
    });
    expect(joined.links).toEqual([
      [ticketRef("1"), true],
      [ticketRef("2"), true],
    ]);
    expect(joined.taskCount).toBe(1);

    const refusals = await run(({ service, report, connectionId, entityId, countTasks }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [
          buildObservation("1"),
          buildObservation("2"),
          {
            kind: "project",
            ref: projectRef("harbour"),
            title: "Harbour",
            fields: { key: "HARBOUR" },
            concerns: [],
            sourceUpdatedAt: "2026-03-01T00:00:00.000Z",
          },
        ]);
        const one = yield* entityId(ticketRef("1"));
        const two = yield* entityId(ticketRef("2"));
        const harbour = yield* entityId(projectRef("harbour"));
        const place = yield* Effect.flip(
          service.takeOnTogether({ ids: [one, harbour], title: "x" }),
        );
        const unknown = yield* Effect.flip(
          service.takeOnTogether({ ids: [one, UNKNOWN_ENTITY_ID], title: "x" }),
        );
        const session = yield* Effect.flip(
          Effect.provideService(
            service.takeOnTogether({ ids: [one, harbour], title: "x" }),
            CurrentActor,
            A_SESSION,
          ),
        );
        const tasksBeforeConflict = yield* countTasks;
        yield* service.takeOn(one);
        yield* service.takeOn(two);
        const twoTasks = yield* Effect.flip(
          service.takeOnTogether({ ids: [one, two], title: "Together" }),
        );
        return {
          place,
          unknown,
          session,
          tasksBeforeConflict,
          twoTasks,
          tasksAfterConflict: yield* countTasks,
        };
      }),
    );
    expect(refusals.place).toMatchObject({ error: { code: "invalid_state" } });
    expect(refusals.unknown).toMatchObject({ error: { code: "not_found" } });
    expect(refusals.session).toMatchObject({ error: { code: "forbidden" } });
    expect(refusals.tasksBeforeConflict).toBe(0);
    expect(refusals.twoTasks).toMatchObject({ error: { code: "invalid_state" } });
    expect(JSON.stringify(refusals.twoTasks)).toContain("Ticket 1");
    expect(JSON.stringify(refusals.twoTasks)).toContain("Ticket 2");
    expect(refusals.tasksAfterConflict).toBe(2);
  });

  it("undoes created and joined take-on-together calls, refuses edited or modified links", async () => {
    const createUndo = await run(({ service, tasks, report, connectionId, entityId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [buildObservation("1"), buildObservation("2")]);
        const ids = [yield* entityId(ticketRef("1")), yield* entityId(ticketRef("2"))];
        const first = yield* service.takeOnTogether({ ids, title: "First" });
        const undone = yield* service.undoTakeOnTogether(first);
        const second = yield* service.takeOnTogether({ ids, title: "Second" });
        yield* tasks.update({ taskId: second.taskId, title: "Renamed" });
        return {
          undone,
          kept: yield* service.undoTakeOnTogether(second),
          gone: yield* Effect.flip(tasks.read(first.taskId)),
        };
      }),
    );
    expect(createUndo.undone).toEqual({ undone: true });
    expect(createUndo.kept.undone).toBe(false);
    expect(createUndo.kept.reason).toContain("edited");
    expect(createUndo.gone).toMatchObject({ error: { code: "not_found" } });

    const joinUndo = await run(({ service, tasks, sql, report, connectionId, entityId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [buildObservation("1"), buildObservation("2")]);
        const ids = [yield* entityId(ticketRef("1")), yield* entityId(ticketRef("2"))];
        const earlier = yield* tasks.create({
          title: "Earlier",
          description: "",
          stage: "planned",
          provenance: [{ ref: ticketRef("1") }],
        });
        const joined = yield* service.takeOnTogether({ ids, title: "Unused" });
        const undone = yield* service.undoTakeOnTogether(joined);
        return {
          undone,
          links: yield* readLinks(sql, earlier.id),
          stillLive: (yield* tasks.read(earlier.id)).id === earlier.id,
        };
      }),
    );
    expect(joinUndo.undone).toEqual({ undone: true });
    expect(joinUndo.links).toEqual([[ticketRef("1"), false]]);
    expect(joinUndo.stillLive).toBe(true);

    const allLinkedUndo = await run(({ service, tasks, sql, report, connectionId, entityId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [buildObservation("1"), buildObservation("2")]);
        const ids = [yield* entityId(ticketRef("1")), yield* entityId(ticketRef("2"))];
        const earlier = yield* tasks.create({
          title: "Earlier",
          description: "",
          stage: "planned",
          provenance: [{ ref: ticketRef("1") }, { ref: ticketRef("2") }],
        });
        const joined = yield* service.takeOnTogether({ ids, title: "Unused" });
        const undone = yield* service.undoTakeOnTogether(joined);
        return { joined, undone, links: yield* readLinks(sql, earlier.id) };
      }),
    );
    expect(allLinkedUndo.joined).toMatchObject({ created: false, added: 0, taken: 2 });
    expect(allLinkedUndo.undone).toEqual({ undone: true });
    expect(allLinkedUndo.links).toEqual([
      [ticketRef("1"), false],
      [ticketRef("2"), false],
    ]);

    const changedTime = await run(({ service, tasks, sql, report, connectionId, entityId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [buildObservation("1"), buildObservation("2")]);
        const ids = [yield* entityId(ticketRef("1")), yield* entityId(ticketRef("2"))];
        const earlier = yield* tasks.create({
          title: "Earlier",
          description: "",
          stage: "planned",
          provenance: [{ ref: ticketRef("1") }],
        });
        const joined = yield* service.takeOnTogether({ ids, title: "Unused" });
        yield* withTransaction(
          sql,
          sql`UPDATE task_entity_links SET taken_at = '2030-01-01T00:00:00.000Z'
              WHERE task_id = ${uuidFromString(earlier.id)} AND ref = ${ticketRef("2")}`,
        );
        const undone = yield* service.undoTakeOnTogether(joined);
        return { undone, links: yield* readLinks(sql, earlier.id) };
      }),
    );
    expect(changedTime.undone.undone).toBe(false);
    expect(changedTime.undone.reason).toContain("changed");
    expect(changedTime.links).toEqual([
      [ticketRef("1"), true],
      [ticketRef("2"), true],
    ]);
  });
});

describe("takeOnTogether sends a fixed number of statements", () => {
  // Each thing the Task links also gets a first-sight fact and its event: two
  // statements per thing that the facts ledger writes one at a time. They are
  // left out of the count, which is about the reads, the preparation and the links.
  it("sends as many statements for 24 things as for 4, apart from the facts and their events, whether it makes the Task or joins one", async () => {
    const count = (things: number, joins: boolean) =>
      run(({ service, tasks, report, connectionId, entityId }) =>
        Effect.gen(function* () {
          const keys = Array.from({ length: things }, (_, index) => String(index));
          yield* report(
            connectionId,
            keys.map((key) => buildObservation(key)),
          );
          const ids = yield* Effect.forEach(keys, (key) => entityId(ticketRef(key)));
          if (joins) {
            yield* tasks.create({
              title: "Earlier",
              description: "",
              stage: "planned",
              provenance: [{ ref: ticketRef("0") }],
            });
          }
          const statements: Array<string> = [];
          const record = Effect.provideService(Statement.CurrentTransformer, (statement) =>
            Effect.sync(() => {
              statements.push(statement.compile()[0]);
              return statement;
            }),
          );
          const result = yield* service.takeOnTogether({ ids, title: "Together" }).pipe(record);
          expect(result.created).toBe(!joins);
          return statements.filter(
            (text) => !text.includes("INTO events") && !text.includes("INTO task_entity_facts"),
          ).length;
        }),
      );
    expect(await count(24, false)).toBe(await count(4, false));
    expect(await count(24, true)).toBe(await count(4, true));
  });
});

describe("undoTakeOnTogether checks the rows against its record", () => {
  /** A Task that links ticket 1 already; taking both tickets on together joins it and links ticket 2. */
  const joinEarlierTask = ({
    service,
    tasks,
    sql,
    report,
    connectionId,
    entityId,
  }: Parameters<Parameters<typeof run>[0]>[0]) =>
    Effect.gen(function* () {
      yield* report(connectionId, [buildObservation("1"), buildObservation("2")]);
      const ids = [yield* entityId(ticketRef("1")), yield* entityId(ticketRef("2"))] as const;
      const earlier = yield* tasks.create({
        title: "Earlier",
        description: "",
        stage: "planned",
        provenance: [{ ref: ticketRef("1") }],
      });
      const joined = yield* service.takeOnTogether({ ids: [...ids], title: "Unused" });
      return { ids, earlier, joined, sql };
    });

  const rewrite = (
    sql: SqlClient.SqlClient,
    taskId: string,
    ref: string,
    set: { readonly linkedAt?: string; readonly takenAt: string },
  ) =>
    withTransaction(
      sql,
      sql`UPDATE task_entity_links
          SET taken_at = ${set.takenAt}, linked_at = ${set.linkedAt ?? sql`linked_at`}
          WHERE task_id = ${uuidFromString(taskId)} AND ref = ${ref}`,
    );

  it("refuses rewritten/removed links, repeats a successful undo idempotently, and rejects unknown or empty records", async () => {
    const rewrittenAdded = await run((context) =>
      Effect.gen(function* () {
        const { earlier, joined, sql } = yield* joinEarlierTask(context);
        yield* rewrite(sql, earlier.id, ticketRef("2"), {
          linkedAt: "2030-01-01T00:00:00.000Z",
          takenAt: "2030-01-01T00:00:00.000Z",
        });
        const refused = yield* context.service.undoTakeOnTogether(joined);
        return { refused, links: yield* readLinks(sql, earlier.id) };
      }),
    );
    expect(rewrittenAdded.refused.undone).toBe(false);
    expect(rewrittenAdded.links).toEqual([
      [ticketRef("1"), true],
      [ticketRef("2"), true],
    ]);

    const rewrittenTaken = await run((context) =>
      Effect.gen(function* () {
        const { earlier, joined, sql } = yield* joinEarlierTask(context);
        yield* rewrite(sql, earlier.id, ticketRef("1"), { takenAt: "2030-01-01T00:00:00.000Z" });
        const refused = yield* context.service.undoTakeOnTogether(joined);
        return { refused, links: yield* readLinks(sql, earlier.id) };
      }),
    );
    expect(rewrittenTaken.refused.undone).toBe(false);
    expect(rewrittenTaken.links).toEqual([
      [ticketRef("1"), true],
      [ticketRef("2"), true],
    ]);

    const removed = await run((context) =>
      Effect.gen(function* () {
        const { earlier, joined, sql } = yield* joinEarlierTask(context);
        yield* withTransaction(
          sql,
          sql`DELETE FROM task_entity_links
              WHERE task_id = ${uuidFromString(earlier.id)} AND ref = ${ticketRef("2")}`,
        );
        return yield* context.service.undoTakeOnTogether(joined);
      }),
    );
    expect(removed.undone).toBe(false);
    expect(removed.reason).toContain("changed");

    const repeatedAndInvalid = await run((context) =>
      Effect.gen(function* () {
        const { ids, earlier, joined, sql } = yield* joinEarlierTask(context);
        const again = yield* context.service.takeOnTogether({ ids: [...ids], title: "Unused" });
        expect(joined.recordId).not.toBe(again.recordId);
        const unknown = yield* Effect.flip(
          context.service.undoTakeOnTogether({ recordId: UNKNOWN_ENTITY_ID }),
        );
        const empty = yield* context.service.undoTakeOnTogether(again);
        const first = yield* context.service.undoTakeOnTogether(joined);
        yield* rewrite(sql, earlier.id, ticketRef("1"), { takenAt: "2031-01-01T00:00:00.000Z" });
        const second = yield* context.service.undoTakeOnTogether(joined);
        return { unknown, empty, first, second, links: yield* readLinks(sql, earlier.id) };
      }),
    );
    expect(repeatedAndInvalid.unknown).toMatchObject({ error: { code: "not_found" } });
    expect(repeatedAndInvalid.empty.undone).toBe(false);
    expect(repeatedAndInvalid.empty.reason).toContain("Nothing was written");
    expect(repeatedAndInvalid.first).toEqual({ undone: true });
    expect(repeatedAndInvalid.second).toEqual(repeatedAndInvalid.first);
    expect(repeatedAndInvalid.links).toEqual([[ticketRef("1"), true]]);
  });
});

describe("after a merge", () => {
  it("routes reads/takeOn/Inbox to the survivor, keeps the older shared link, and refuses undoing a merged take-on", async () => {
    const { before, after, taken, takenOther, inbox, links, undoMerged, survivorLive } = await run(
      ({ service, tasks, sql, report, connectionId, entityId }) =>
        Effect.gen(function* () {
          yield* report(connectionId, [
            buildObservation("1"),
            buildObservation("2"),
            buildObservation("3"),
          ]);
          const one = yield* entityId(ticketRef("1"));
          const two = yield* entityId(ticketRef("2"));
          const three = yield* entityId(ticketRef("3"));
          const survivor = yield* tasks.create({
            title: "Survivor",
            description: "",
            provenance: [{ ref: ticketRef("1") }],
          });
          const source = yield* tasks.create({
            title: "Source",
            description: "",
            provenance: [{ ref: ticketRef("1") }, { ref: ticketRef("2") }],
          });
          yield* withTransaction(
            sql,
            sql`UPDATE task_entity_links SET linked_at = '2020-01-01T00:00:00.000Z', following = 1
                WHERE task_id = ${uuidFromString(source.id)} AND ref = ${ticketRef("1")}`,
          );
          const before = (yield* service.read(one)).taskId;
          yield* tasks.merge(source.id, { intoTaskId: survivor.id });

          const madeThree = yield* service.takeOn(three);
          yield* tasks.merge(madeThree.taskId, { intoTaskId: survivor.id });
          const undoMerged = yield* service.undoTakeOn(three, madeThree.taskId);

          return {
            before: { taskId: before, sourceId: source.id, survivorId: survivor.id },
            after: (yield* service.read(one)).taskId,
            taken: yield* service.takeOn(one),
            takenOther: yield* service.takeOn(two),
            inbox: (yield* readEverything(service)).things.map((card) => [card.ref, card.task?.id]),
            links: yield* sql<{ readonly following: number; readonly linked_at: string }>`
              SELECT following, linked_at FROM task_entity_links
              WHERE task_id = ${uuidFromString(survivor.id)} AND ref = ${ticketRef("1")}`,
            undoMerged,
            survivorLive: (yield* tasks.read(survivor.id)).id === survivor.id,
          };
        }),
    );
    expect(before.taskId).toBe(before.sourceId);
    expect(after).toBe(before.survivorId);
    expect(taken).toEqual({ taskId: before.survivorId, created: false });
    expect(takenOther).toEqual({ taskId: before.survivorId, created: false });
    expect(inbox).toEqual([
      [ticketRef("1"), before.survivorId],
      [ticketRef("2"), before.survivorId],
      [ticketRef("3"), before.survivorId],
    ]);
    expect(links).toEqual([{ following: 1, linked_at: "2020-01-01T00:00:00.000Z" }]);
    expect(undoMerged).toEqual({
      undone: false,
      reason: "The Task was merged into another Task, which now holds its work, so it stays.",
    });
    expect(survivorLive).toBe(true);
  });
});

describe("the summary of a Task that links an entity", () => {
  it("marks dirty on title, status, or lifecycle change and leaves it alone for non-summary changes", async () => {
    const revisions = await run(({ service, report, connectionId, entityId, sql }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [buildObservation("1")]);
        const made = yield* service.takeOn(yield* entityId(ticketRef("1")));
        const readRevision = Effect.map(
          sql<{ readonly dirty_revision: number }>`
            SELECT dirty_revision FROM task_summaries WHERE task_id = ${uuidFromString(made.taskId)}`,
          (rows) => rows[0]!.dirty_revision,
        );
        const steps: Array<readonly [string, number, number]> = [];
        const check = (label: string, changed: Partial<FullEntityObservation>) =>
          Effect.gen(function* () {
            const before = yield* readRevision;
            yield* report(connectionId, [buildObservation("1", changed)]);
            steps.push([label, before, yield* readRevision]);
          });
        yield* check("title", { title: "A new title" });
        yield* check("status", { title: "A new title", status: "doing" });
        yield* check("lifecycle", {
          title: "A new title",
          status: "doing",
          lifecycle: "completed",
        });
        yield* check("same", { title: "A new title", status: "doing", lifecycle: "completed" });
        yield* check("concerns+time", {
          title: "A new title",
          status: "doing",
          lifecycle: "completed",
          concerns: [],
          sourceUpdatedAt: "2026-03-02T00:00:00.000Z",
        });
        return steps;
      }),
    );
    for (const [label, before, after] of revisions) {
      if (label === "same" || label === "concerns+time") {
        expect(after, label).toBe(before);
      } else {
        expect(after, label).toBe(before + 1);
      }
    }
  });
});

describe("dismiss and restore", () => {
  it("dismisses stamped with user, restores to Inbox, fails NotFound for unknown id, and refuses sessions", async () => {
    const result = await run(({ service, sql, report, connectionId, entityId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [buildObservation("1")]);
        const id = yield* entityId(ticketRef("1"));
        const before = (yield* readEverything(service)).things.length;
        const errors = [
          yield* Effect.flip(service.dismiss({ ids: [UNKNOWN_ENTITY_ID] })),
          yield* Effect.flip(
            Effect.provideService(service.dismiss({ ids: [id] }), CurrentActor, A_SESSION),
          ),
          yield* Effect.flip(
            Effect.provideService(service.restore({ ids: [id] }), CurrentActor, A_SESSION),
          ),
        ];
        yield* service.dismiss({ ids: [id] });
        const rows = yield* sql<{ readonly dismissed_by: string }>`
          SELECT dismissed_by FROM external_entities WHERE id = ${uuidFromString(id)}`;
        const dismissed = (yield* readEverything(service)).things.length;
        yield* service.restore({ ids: [id] });
        return {
          before,
          dismissed,
          dismissedBy: rows[0]?.dismissed_by,
          restored: (yield* readEverything(service)).things.length,
          errors,
        };
      }),
    );
    expect({
      before: result.before,
      dismissed: result.dismissed,
      dismissedBy: result.dismissedBy,
      restored: result.restored,
    }).toEqual({ before: 1, dismissed: 0, dismissedBy: "user", restored: 1 });
    expect(result.errors).toMatchObject([
      { error: { code: "not_found" } },
      { error: { code: "forbidden" } },
      { error: { code: "forbidden" } },
    ]);
  });
});

describe("search", () => {
  it("marks standings, resolves pasted/unknown/inaccessible links, reports unavailable sources, and refuses sessions", async () => {
    const result = await run(({ script, service, report, connectionId, entityId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [buildObservation("known"), buildObservation("onwork")]);
        yield* service.takeOn(yield* entityId(ticketRef("onwork")));
        script.search = () => ({
          observations: ["new", "known", "onwork"].map((key) => ({
            connectionId,
            observation: buildObservation(key, {
              repository: { target: { remote: "github.com/acme/web" } },
            }),
          })),
          incomplete: false,
          outcome: "results",
        });
        const standings = yield* service.search({ source: "acme", text: "ticket" });

        script.recognize = (text) =>
          text.startsWith("https://tracker.example/")
            ? [{ recognized: "ref", form: "url", ref: ticketRef("7"), kind: KIND }]
            : [];
        script.resolve = () => ({ found: { connectionId, observation: buildObservation("7") } });
        const link = yield* service.search({ source: "other", text: "https://tracker.example/7" });
        const unknown = yield* service.search({
          source: "acme",
          text: "https://elsewhere.example/7",
        });

        script.resolve = () => ({ missing: "inaccessible" });
        const inaccessible = yield* service.search({
          source: "acme",
          text: "https://tracker.example/7",
        });

        script.recognize = () => [];
        script.search = () => ({
          observations: [],
          incomplete: false,
          outcome: "source-unavailable",
        });
        const refused = yield* Effect.flip(
          Effect.provideService(
            service.search({ source: "acme", text: "ticket" }),
            CurrentActor,
            A_SESSION,
          ),
        );
        const unavailable = yield* service.search({ source: "acme", text: "ticket" });
        return { standings, link, unknown, inaccessible, refused, unavailable };
      }),
    );

    expect(result.standings.outcome).toBe("results");
    expect(result.standings.results.map((r) => [r.identifier, r.standing])).toEqual([
      ["NEW", "new"],
      ["KNOWN", "known"],
      ["ONWORK", "on-work"],
    ]);
    expect(result.standings.results[0]).toMatchObject({
      location: "github.com/acme/web",
      noun: "Ticket",
    });
    expect(result.standings.results[2]!.taskId).toBeDefined();
    expect(result.link).toMatchObject({ source: "acme", outcome: "results" });
    expect(result.link.results[0]!.ref).toBe(ticketRef("7"));
    expect(result.unknown).toMatchObject({
      outcome: "unknown-link",
      linkSources: ["acme"],
      results: [],
    });
    expect(result.inaccessible.outcome).toBe("inaccessible");
    expect(result.inaccessible.results).toEqual([
      { ref: ticketRef("7"), kind: KIND, noun: "Ticket", standing: "new" },
    ]);
    expect(result.refused).toMatchObject({ error: { code: "forbidden" } });
    expect(result.unavailable.outcome).toBe("source-unavailable");
  });
});

describe("listSuggestions", () => {
  it("lists under a context (naming alsoIn and skipping taken), lists all concerned without context, and fails NotFound for unknown context", async () => {
    const result = await run(({ service, report, connectionId, entityId }) =>
      Effect.gen(function* () {
        const place = (key: string): EntityObservation => ({
          kind: "project",
          ref: projectRef(key),
          title: `Project ${key}`,
          fields: { key },
          concerns: [],
          sourceUpdatedAt: "2026-03-01T00:00:00.000Z",
        });
        const partOf = (...keys: ReadonlyArray<string>) => ({
          complete: true,
          partOf: keys.map(projectRef),
          linked: [],
        });
        yield* report(connectionId, [
          place("pricing"),
          place("checkout"),
          buildObservation("both", { relations: partOf("pricing", "checkout") }),
          buildObservation("only", { relations: partOf("checkout") }),
          buildObservation("loose"),
          buildObservation("unconcerned", { concerns: [] }),
        ]);
        const all = (yield* service.listSuggestions({})).suggestions.map((s) => s.ref);
        const error = yield* Effect.flip(
          service.listSuggestions({ contextRef: projectRef("nowhere") }),
        );
        const inPricing = yield* service.listSuggestions({ contextRef: projectRef("pricing") });
        const inCheckout = yield* service.listSuggestions({ contextRef: projectRef("checkout") });
        yield* service.takeOn(yield* entityId(ticketRef("only")));
        return {
          all,
          error,
          listed: inPricing.suggestions.map((s) => [s.ref, s.alsoIn]),
          others: inCheckout.suggestions.map((s) => s.ref),
          afterTake: (yield* service.listSuggestions({
            contextRef: projectRef("checkout"),
          })).suggestions.map((s) => s.ref),
          places: inPricing.places.map((p) => p.ref),
        };
      }),
    );
    expect(result.all).toEqual([ticketRef("both"), ticketRef("loose"), ticketRef("only")]);
    expect(result.error).toMatchObject({ error: { code: "not_found" } });
    expect(result.listed).toEqual([[ticketRef("both"), [projectRef("checkout")]]]);
    expect(result.places).toEqual([projectRef("checkout")]);
    expect(result.others).toEqual([ticketRef("both"), ticketRef("only")]);
    expect(result.afterTake).toEqual([ticketRef("both")]);
  });
});

describe("prune", () => {
  it("answers with what it deleted, and keeps what a Task links", async () => {
    const result = await run(({ service, report, connectionId, entityId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [buildObservation("1")]);
        yield* service.takeOn(yield* entityId(ticketRef("1")));
        return yield* service.prune();
      }),
    );
    expect(result).toEqual({ entities: 0, observations: 0 });
  });
});

describe("acting on a card that holds signals", () => {
  /** Writes an open signal raised from an event on the thread `threadRef`, and returns its id. */
  const raiseSignalOn = (connectionId: string, threadRef: string, number: number) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const signals = yield* signalRepository;
      const id = `0199e0e7-0005-7000-8000-${String(number).padStart(12, "0")}`;
      yield* withTransaction(
        sql,
        signals.insert(
          {
            id,
            kind: "acme/mentioned",
            origin: { type: "event", eventId: number, connectionId, threadRef },
            title: `Mention ${String(number)}`,
            priority: "normal",
            blocks: [],
            actions: [],
            match: {},
            status: "open",
            createdAt: "2026-03-01T00:00:00.000Z",
          },
          [],
        ),
      );
      return id;
    });

  const listOpenSignalIds = (sql: SqlClient.SqlClient) =>
    Effect.map(
      sql<{ readonly id: Uint8Array }>`SELECT id FROM signals WHERE status = 'open' ORDER BY id`,
      (rows) => rows.map((row) => uuidToString(row.id)),
    );

  it("ends no signal on take-on or dismiss, and keeps a dismissed card off Inbox on a non-ask signal", async () => {
    const found = await run(({ service, sql, report, connectionId, entityId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [buildObservation("1"), buildObservation("2")]);
        const first = yield* raiseSignalOn(connectionId, ticketRef("1"), 1);
        const second = yield* raiseSignalOn(connectionId, ticketRef("1"), 2);
        yield* service.takeOn(yield* entityId(ticketRef("1")));

        const third = yield* raiseSignalOn(connectionId, ticketRef("2"), 3);
        yield* service.dismiss({ ids: [yield* entityId(ticketRef("2"))] });
        const fourth = yield* raiseSignalOn(connectionId, ticketRef("2"), 4);

        const inbox = yield* readEverything(service);
        return {
          expectedOpen: [first, second, third, fourth],
          open: yield* listOpenSignalIds(sql),
          cards: inbox.things.map((card) => card.ref),
          takenCard: inbox.things.find((candidate) => candidate.ref === ticketRef("1")),
        };
      }),
    );
    expect(found.open).toEqual(found.expectedOpen);
    expect(found.cards).toEqual([ticketRef("1")]);
    expect(found.takenCard).toHaveProperty("openKinds");
  });
});

describe("link and unlink", () => {
  const UNREAD = ticketRef("never-read");

  it("links unread/known refs idempotently in either direction, requests unread on refresh, writes no timeline, and announces each changed entity once", async () => {
    const result = await run(({ service, sql, report, connectionId, published }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [
          buildObservation("1"),
          buildObservation("2"),
          buildObservation("3"),
        ]);
        const linkUnread = yield* service.link({ fromRef: ticketRef("1"), toRefs: [UNREAD] });
        const unreadClaims = yield* sql<{
          readonly from_ref: string;
          readonly to_ref: string;
          readonly claim_type: string;
          readonly actor: string | null;
          readonly connection_id: Uint8Array | null;
        }>`SELECT from_ref, to_ref, claim_type, actor, connection_id
           FROM external_entity_relation_claims`;
        const entities = yield* externalEntityRepository;
        const wanted = yield* withTransaction(
          sql,
          entities.listWanted({
            connectionId,
            refPrefix: "acme:ticket:",
            limit: 10,
            now: new Date().toISOString(),
            includesSignalRefs: false,
          }),
        );

        published.length = 0;
        const batch1 = yield* service.link({
          fromRef: ticketRef("1"),
          toRefs: [ticketRef("2"), ticketRef("3")],
        });
        const entityChanges = published.filter(
          (change) => change._tag === "record" && change.topic === "externalEntity",
        );
        const dupSame = yield* service.link({ fromRef: ticketRef("1"), toRefs: [ticketRef("2")] });
        const dupReversed = yield* service.link({
          fromRef: ticketRef("2"),
          toRefs: [ticketRef("1"), ticketRef("3")],
        });
        const timelineCount = (yield* sql<{ readonly n: number }>`
          SELECT count(*) AS n FROM external_entity_timeline`)[0]!.n;
        const claimCount = (yield* sql<{ readonly n: number }>`
          SELECT count(*) AS n FROM external_entity_relation_claims`)[0]!.n;
        return {
          linkUnread,
          unreadClaims,
          wanted,
          batch1,
          entityChanges,
          dupSame,
          dupReversed,
          timelineCount,
          claimCount,
        };
      }),
    );

    expect(result.linkUnread.created).toEqual([UNREAD]);
    expect(result.unreadClaims).toEqual([
      {
        from_ref: ticketRef("1"),
        to_ref: UNREAD,
        claim_type: "person",
        actor: "user",
        connection_id: null,
      },
    ]);
    expect(result.wanted).toContain(UNREAD);
    expect(result.batch1.created).toEqual([ticketRef("2"), ticketRef("3")]);
    expect(result.entityChanges).toHaveLength(3);
    expect(new Set(result.entityChanges.map((change) => (change as { id: string }).id)).size).toBe(
      3,
    );
    expect(result.dupSame.created).toEqual([]);
    expect(result.dupReversed.created).toEqual([ticketRef("3")]);
    expect(result.timelineCount).toBe(0);
    expect(result.claimCount).toBe(4);
  });

  it("unlinks only person claims (preserving source claims) and refuses bad targets, unknown fromRef, or sessions without entity.link without writing", async () => {
    const validation = await run(({ service, sql, report, connectionId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [buildObservation("1"), buildObservation("2")]);
        const input = { fromRef: ticketRef("1"), toRefs: [UNREAD] };
        const errors = [
          yield* Effect.flip(Effect.provideService(service.link(input), CurrentActor, A_SESSION)),
          yield* Effect.flip(Effect.provideService(service.unlink(input), CurrentActor, A_SESSION)),
          yield* Effect.flip(
            service.link({ fromRef: ticketRef("1"), toRefs: [ticketRef("2"), ticketRef("1")] }),
          ),
          yield* Effect.flip(
            service.link({
              fromRef: ticketRef("1"),
              toRefs: [ticketRef("2"), "unresolved:url:https://x.test"],
            }),
          ),
          yield* Effect.flip(
            service.link({ fromRef: ticketRef("1"), toRefs: [ticketRef("2"), ticketRef("2")] }),
          ),
          yield* Effect.flip(
            service.link({ fromRef: UNREAD, toRefs: [ticketRef("1"), ticketRef("2")] }),
          ),
        ];
        const rows = (yield* sql<{ readonly n: number }>`
          SELECT count(*) AS n FROM external_entity_relation_claims`)[0]!.n;
        return { errors, rows };
      }),
    );
    expect(validation.errors).toMatchObject([
      { error: { code: "forbidden" } },
      { error: { code: "forbidden" } },
      { error: { code: "invalid_state" } },
      { error: { code: "invalid_state" } },
      { error: { code: "invalid_state" } },
      { error: { code: "not_found" } },
    ]);
    expect(validation.rows).toBe(0);

    const unlinkResult = await run(({ service, sql, report, connectionId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [
          buildObservation("1", {
            relations: { complete: true, partOf: [], linked: [ticketRef("2")] },
          }),
          buildObservation("2"),
          buildObservation("3"),
          buildObservation("4"),
        ]);
        yield* service.link({ fromRef: ticketRef("2"), toRefs: [ticketRef("1")] });
        yield* service.link({ fromRef: ticketRef("1"), toRefs: [ticketRef("3")] });
        const batch = yield* service.unlink({
          fromRef: ticketRef("1"),
          toRefs: [ticketRef("3"), ticketRef("2"), ticketRef("4")],
        });
        const again = yield* service.unlink({ fromRef: ticketRef("1"), toRefs: [ticketRef("2")] });
        const left = yield* sql<{ readonly claim_type: string }>`
          SELECT claim_type FROM external_entity_relation_claims`;
        return { batch, again, left: left.map((row) => row.claim_type) };
      }),
    );
    expect(unlinkResult.batch.results).toEqual([
      { toRef: ticketRef("3"), removed: true },
      { toRef: ticketRef("2"), removed: true, remaining: "source" },
      { toRef: ticketRef("4"), removed: false },
    ]);
    expect(unlinkResult.again.results).toEqual([
      { toRef: ticketRef("2"), removed: false, remaining: "source" },
    ]);
    expect(unlinkResult.left).toEqual(["source"]);
  });
});

describe("an agent's link", () => {
  const TRIAGE_AGENT = "0199e0e7-0009-7000-8000-000000000000";
  const TRIAGE_SESSION = {
    _tag: "session",
    sessionId: "0199e0e7-0003-7000-8000-000000000000",
    agentId: TRIAGE_AGENT,
    grants: ["task.read", "signal.read", "entity.link"],
  } as unknown as Actor;
  const A_RUN = {
    _tag: "run",
    runId: "0199e0e7-0004-7000-8000-000000000000",
    stepId: "link",
    workflowId: null,
  } as unknown as Actor;

  const NOW = "2026-12-12T09:00:00.000Z";

  /** Inserts the Agent the triage session runs as, named "Triage". */
  const insertTriageAgent = (sql: SqlClient.SqlClient) =>
    withTransaction(
      sql,
      sql`INSERT INTO agents (id, kind, name, system_prompt, provider_account_id,
                              permission_profile_id, access_mode, disallowed_tools,
                              created_at, updated_at)
          VALUES (${uuidFromString(TRIAGE_AGENT)}, 'agent', 'Triage', '', ${mintUuid()},
                  ${mintUuid()}, 'auto', '[]', ${NOW}, ${NOW})`,
    );

  it("joins a group under the Agent's name, and a session takes back only an agent's link", async () => {
    const result = await run(({ service, sql, report, connectionId }) =>
      Effect.gen(function* () {
        yield* insertTriageAgent(sql);
        yield* report(connectionId, [
          buildObservation("1"),
          buildObservation("2"),
          buildObservation("3"),
        ]);
        const asTriage = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          Effect.provideService(effect, CurrentActor, TRIAGE_SESSION);
        const linked = yield* asTriage(
          service.link({ fromRef: ticketRef("1"), toRefs: [ticketRef("2"), ticketRef("3")] }),
        );
        // The user's own link on 1-3 is the user's word: a session cannot take it back.
        yield* service.link({ fromRef: ticketRef("3"), toRefs: [ticketRef("1")] });
        const group = yield* service.readInboxGroup(ticketRef("1"));
        const claims = yield* sql<{
          readonly claim_type: string;
          readonly actor: string;
          readonly state: string;
        }>`SELECT claim_type, actor, state FROM external_entity_relation_claims ORDER BY id`;
        const takenBack = yield* asTriage(
          service.unlink({ fromRef: ticketRef("1"), toRefs: [ticketRef("2"), ticketRef("3")] }),
        );
        const left = yield* sql<{ readonly claim_type: string }>`
          SELECT claim_type FROM external_entity_relation_claims ORDER BY id`;
        return { linked, group, claims, takenBack, left: left.map((row) => row.claim_type) };
      }),
    );
    expect(result.linked).toEqual({ created: [ticketRef("2"), ticketRef("3")] });
    expect(result.claims).toEqual([
      {
        claim_type: "agent",
        actor: "session:0199e0e7-0003-7000-8000-000000000000",
        state: "current",
      },
      {
        claim_type: "agent",
        actor: "session:0199e0e7-0003-7000-8000-000000000000",
        state: "current",
      },
      { claim_type: "person", actor: "user", state: "current" },
    ]);
    expect(result.group.members.map((member) => member.ref).sort()).toEqual([
      ticketRef("1"),
      ticketRef("2"),
      ticketRef("3"),
    ]);
    expect(result.group.links).toContainEqual({
      fromRef: ticketRef("1"),
      toRef: ticketRef("2"),
      claim: {
        type: "agent",
        actor: "session:0199e0e7-0003-7000-8000-000000000000",
        agentName: "Triage",
      },
      hasPersonClaim: false,
    });
    expect(result.takenBack.results).toEqual([
      { toRef: ticketRef("2"), removed: true },
      { toRef: ticketRef("3"), removed: true, remaining: "person" },
    ]);
    expect(result.left).toEqual(["person"]);
  });

  it("stays taken back once the user calls it Not related, until the user's undo restores the agent's link", async () => {
    const result = await run(({ service, sql, report, connectionId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [buildObservation("1"), buildObservation("2")]);
        const asTriage = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          Effect.provideService(effect, CurrentActor, TRIAGE_SESSION);
        yield* asTriage(service.link({ fromRef: ticketRef("1"), toRefs: [ticketRef("2")] }));
        const notRelated = yield* service.unlink({
          fromRef: ticketRef("2"),
          toRefs: [ticketRef("1")],
        });
        const groupAfter = yield* service.readInboxGroup(ticketRef("1"));
        const relinked = yield* asTriage(
          service.link({ fromRef: ticketRef("2"), toRefs: [ticketRef("1")] }),
        );
        const sessionUnlink = yield* asTriage(
          service.unlink({ fromRef: ticketRef("1"), toRefs: [ticketRef("2")] }),
        );
        const states = yield* sql<{ readonly claim_type: string; readonly state: string }>`
          SELECT claim_type, state FROM external_entity_relation_claims ORDER BY id`;
        const userLinked = yield* service.link({
          fromRef: ticketRef("1"),
          toRefs: [ticketRef("2")],
        });
        const groupAtLast = yield* service.readInboxGroup(ticketRef("1"));
        const statesAtLast = yield* sql<{ readonly claim_type: string; readonly state: string }>`
          SELECT claim_type, state FROM external_entity_relation_claims ORDER BY id`;
        return {
          notRelated,
          groupAfter,
          relinked,
          sessionUnlink,
          states,
          userLinked,
          groupAtLast,
          statesAtLast,
        };
      }),
    );
    expect(result.notRelated.results).toEqual([{ toRef: ticketRef("1"), removed: true }]);
    expect(result.groupAfter.links).toEqual([]);
    expect(result.relinked).toEqual({ created: [], refused: [ticketRef("1")] });
    expect(result.sessionUnlink.results).toEqual([{ toRef: ticketRef("2"), removed: false }]);
    expect(result.states).toEqual([{ claim_type: "agent", state: "refused" }]);
    expect(result.userLinked.created).toEqual([ticketRef("2")]);
    expect(result.groupAtLast.links).toHaveLength(1);
    expect(result.groupAtLast.links[0]?.claim.type).toBe("agent");
    expect(result.statesAtLast).toEqual([{ claim_type: "agent", state: "current" }]);
  });

  it("undoes the user's link without calling an agent's link Not related, whichever came first", async () => {
    const result = await run(({ service, sql, report, connectionId }) =>
      Effect.gen(function* () {
        yield* report(
          connectionId,
          ["1", "2", "3", "4", "5"].map((id) => buildObservation(id)),
        );
        const asTriage = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          Effect.provideService(effect, CurrentActor, TRIAGE_SESSION);
        // The agent links 1-2 before the user's link, and 1-5, which the user calls Not related.
        yield* asTriage(
          service.link({ fromRef: ticketRef("1"), toRefs: [ticketRef("2"), ticketRef("5")] }),
        );
        yield* service.unlink({ fromRef: ticketRef("1"), toRefs: [ticketRef("5")] });
        // The user links from a stale picker: 2 is the agent's already, 5 is restored.
        const linked = yield* service.link({
          fromRef: ticketRef("1"),
          toRefs: [ticketRef("2"), ticketRef("3"), ticketRef("4"), ticketRef("5")],
        });
        // The agent links 4-1 after the user's link, the other way round.
        yield* asTriage(service.link({ fromRef: ticketRef("4"), toRefs: [ticketRef("1")] }));
        const undone = yield* service.unlink({
          fromRef: ticketRef("1"),
          toRefs: linked.created,
          undoesLink: true,
        });
        const claims = () =>
          sql<{ readonly to_ref: string; readonly claim_type: string; readonly state: string }>`
            SELECT to_ref, claim_type, state FROM external_entity_relation_claims ORDER BY id`;
        const afterUndo = yield* claims();
        const group = yield* service.readInboxGroup(ticketRef("1"));
        // The user's own Unlink of a pair both linked still calls the agent's link Not related.
        yield* service.link({ fromRef: ticketRef("2"), toRefs: [ticketRef("1")] });
        yield* service.unlink({ fromRef: ticketRef("1"), toRefs: [ticketRef("2")] });
        const afterUnlink = yield* claims();
        return { linked, undone, afterUndo, group, afterUnlink };
      }),
    );
    expect(result.linked.created).toEqual([
      ticketRef("2"),
      ticketRef("3"),
      ticketRef("4"),
      ticketRef("5"),
    ]);
    expect(result.undone.results).toEqual([
      { toRef: ticketRef("2"), removed: true, remaining: "agent" },
      { toRef: ticketRef("3"), removed: true },
      { toRef: ticketRef("4"), removed: true, remaining: "agent" },
      { toRef: ticketRef("5"), removed: true },
    ]);
    expect(result.afterUndo).toEqual([
      { to_ref: ticketRef("2"), claim_type: "agent", state: "current" },
      { to_ref: ticketRef("5"), claim_type: "agent", state: "refused" },
      { to_ref: ticketRef("1"), claim_type: "agent", state: "current" },
    ]);
    expect(result.group.links.map((link) => link.claim.type)).toEqual(["agent", "agent"]);
    expect(result.afterUnlink).toEqual([
      { to_ref: ticketRef("2"), claim_type: "agent", state: "refused" },
      { to_ref: ticketRef("5"), claim_type: "agent", state: "refused" },
      { to_ref: ticketRef("1"), claim_type: "agent", state: "current" },
    ]);
  });

  it("refuses a session without entity.link and a workflow step, and writes nothing", async () => {
    const result = await run(({ service, sql, report, connectionId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [buildObservation("1"), buildObservation("2")]);
        const input = { fromRef: ticketRef("1"), toRefs: [ticketRef("2")] };
        const unrestricted = {
          ...TRIAGE_SESSION,
          grants: ["task.read", "task.update", "session.spawn", "permission.write"],
        } as unknown as Actor;
        const errors = [
          yield* Effect.flip(
            Effect.provideService(service.link(input), CurrentActor, unrestricted),
          ),
          yield* Effect.flip(
            Effect.provideService(service.unlink(input), CurrentActor, unrestricted),
          ),
          yield* Effect.flip(Effect.provideService(service.link(input), CurrentActor, A_RUN)),
          yield* Effect.flip(Effect.provideService(service.unlink(input), CurrentActor, A_RUN)),
        ];
        const rows = (yield* sql<{ readonly n: number }>`
          SELECT count(*) AS n FROM external_entity_relation_claims`)[0]!.n;
        return { errors, rows };
      }),
    );
    for (const error of result.errors) {
      expect(error).toMatchObject({
        error: { code: "forbidden", details: { grant: "entity.link" } },
      });
    }
    expect(result.rows).toBe(0);
  });
});

const WEB = "github.com/acme/web";
const API = "github.com/acme/api";

/** Inserts a stored workflow that takes an `acme/ticket` and an `acme/acme` account, and returns its id. */
const insertWorkflow = (
  sql: SqlClient.SqlClient,
  name: string,
  options: {
    readonly workspace?: unknown;
    readonly enabled?: boolean;
    readonly invalid?: boolean;
    readonly kinds?: ReadonlyArray<string>;
  } = {},
) =>
  Effect.gen(function* () {
    const id = uuidToString(mintUuid());
    const definition = {
      name,
      inputs: [
        { name: "ticket", entity: { kinds: options.kinds ?? [KIND] }, required: true },
        { name: "account", connection: { type: "acme/acme" }, required: true },
      ],
      steps: [],
      ...(options.workspace === undefined ? {} : { workspace: options.workspace }),
    };
    const at = new Date().toISOString();
    yield* withTransaction(
      sql,
      sql`
        INSERT INTO workflows (id, source, definition, enabled, invalid_since, created_at, updated_at)
        VALUES (${uuidFromString(id)}, '', ${JSON.stringify(definition)},
                ${options.enabled === false ? 0 : 1}, ${options.invalid === true ? at : null},
                ${at}, ${at})`,
    );
    return id;
  });

/** Inserts a repo Resource with this canonical remote, and returns its id. */
const insertRepo = (sql: SqlClient.SqlClient, canonicalRemote: string) =>
  Effect.gen(function* () {
    const id = uuidToString(mintUuid());
    const at = new Date().toISOString();
    yield* withTransaction(
      sql,
      sql`
        INSERT INTO resources (id, kind, remote, canonical_remote, workspace_include, created_at, updated_at)
        VALUES (${uuidFromString(id)}, 'repo', ${`https://${canonicalRemote}`}, ${canonicalRemote}, 1,
                ${at}, ${at})`,
    );
    return id;
  });

describe("what a card offers", () => {
  it("groups offer sets by kind/repository (handling forks, folders, no-repo kinds), marks disabled accounts, and caps actingConnections while handoff sees all", async () => {
    const sharedAndRepo = await run(
      ({ service, sql, report, connectionId, insertAccount, entityId }) =>
        Effect.gen(function* () {
          const second = yield* insertAccount("acme-2");
          yield* report(connectionId, [
            buildObservation("plain1"),
            buildObservation("plain2"),
            buildObservation("web", { repository: { target: { remote: WEB } } }),
            buildObservation("api", { repository: { target: { remote: API } } }),
            buildObservation("fork", {
              repository: {
                target: { remote: WEB },
                head: { remote: "github.com/someone/web", branch: "fix" },
              },
            }),
          ]);
          yield* report(second, [buildObservation("plain1")]);
          const review = yield* insertWorkflow(sql, "Review");
          yield* insertWorkflow(sql, "Disabled", { enabled: false });
          yield* insertWorkflow(sql, "Invalid", { invalid: true });
          yield* insertWorkflow(sql, "Other kind", { kinds: ["acme/epic"] });
          yield* insertWorkflow(sql, "Web only", {
            workspace: { kind: "primary", resourceId: yield* insertRepo(sql, WEB) },
          });
          const folder = uuidToString(mintUuid());
          const at = new Date().toISOString();
          yield* withTransaction(
            sql,
            sql`INSERT INTO resources (id, kind, workspace_include, created_at, updated_at)
              VALUES (${uuidFromString(folder)}, 'folder', 0, ${at}, ${at})`,
          );
          yield* insertWorkflow(sql, "Notes", {
            workspace: { kind: "primary", resourceId: folder },
          });
          const inbox = yield* readEverything(service);
          const detail = yield* service.read(yield* entityId(ticketRef("plain1")));
          yield* withTransaction(sql, sql`UPDATE connections SET status = 'disabled'`);
          const disabledDetail = yield* service.read(yield* entityId(ticketRef("plain1")));
          return { review, inbox, detail, disabledDetail };
        }),
    );

    const cardOf = (key: string) =>
      sharedAndRepo.inbox.things.find((card) => card.ref === ticketRef(key))!;
    expect(cardOf("plain1").offerSetId).toBe(cardOf("plain2").offerSetId);
    expect(cardOf("web").offerSetId).toBe(cardOf("fork").offerSetId);
    expect(cardOf("api").offerSetId).not.toBe(cardOf("web").offerSetId);
    expect(cardOf("plain1").actingConnections.map((a) => a.label)).toEqual(["acme-1", "acme-2"]);
    expect(cardOf("plain2").actingConnections.map((a) => a.label)).toEqual(["acme-1"]);
    expect(sharedAndRepo.detail.offers).toEqual(
      sharedAndRepo.inbox.offerSets[cardOf("plain1").offerSetId],
    );
    expect(sharedAndRepo.detail.actingConnections).toEqual(cardOf("plain1").actingConnections);
    expect(sharedAndRepo.detail.offers.map((o) => [o.name, o.unavailable])).toEqual([
      ["Notes", undefined],
      ["Review", undefined],
      ["Web only", undefined],
    ]);
    const apiOffers = sharedAndRepo.inbox.offerSets[cardOf("api").offerSetId]!;
    expect(apiOffers.find((o) => o.name === "Notes")!.unavailable).toBeUndefined();
    expect(apiOffers.find((o) => o.name === "Web only")!.unavailable).toEqual({
      reason: "repository",
      message: "Web only works on acme/web only",
    });
    expect(sharedAndRepo.disabledDetail.actingConnections).toEqual([]);
    expect(
      sharedAndRepo.disabledDetail.offers.every((o) => o.unavailable?.reason === "no-account"),
    ).toBe(true);

    const capped = await run(({ service, sql, report, connectionId, insertAccount, entityId }) =>
      Effect.gen(function* () {
        const entities = yield* externalEntityRepository;
        const ids = [connectionId];
        for (let index = 2; index <= MAX_ACTING_CONNECTIONS + 1; index++) {
          ids.push(yield* insertAccount(`acme-${String(index)}`));
        }
        for (const id of ids) yield* report(id, [buildObservation("1")]);
        const review = yield* insertWorkflow(sql, "Review");
        const detail = yield* service.read(yield* entityId(ticketRef("1")));
        const target = { ref: ticketRef("1"), kind: KIND, targetRemote: undefined };
        const kind = { kind: KIND, connectionType: "acme/acme", signalKinds: [] };
        const shown = new Set(detail.actingConnections.map((account) => account.id));
        const cutOff = ids.filter((id) => !shown.has(id));
        return {
          detail,
          cutOff,
          chosen: yield* entities.prepareHandoff(target, review, cutOff[0], kind),
        };
      }),
    );
    expect(capped.detail.actingConnections).toHaveLength(MAX_ACTING_CONNECTIONS);
    expect(capped.cutOff).toHaveLength(1);
    expect(capped.chosen).toMatchObject({
      _tag: "Accepted",
      offer: capped.detail.offers[0],
      connection: { id: capped.cutOff[0] },
    });
  });

  it("decides a handoff from one read: the offer by the menu's rules, and the account that acts or the words that refuse", async () => {
    const outcomes = await run(({ sql, report, connectionId, insertAccount }) =>
      Effect.gen(function* () {
        const entities = yield* externalEntityRepository;
        const second = yield* insertAccount("acme-2");
        const bystander = yield* insertAccount("acme-3");
        const observation = buildObservation("1", { repository: { target: { remote: API } } });
        yield* report(connectionId, [observation]);
        yield* report(second, [observation]);
        const workflowIds = {
          review: yield* insertWorkflow(sql, "Review"),
          webOnly: yield* insertWorkflow(sql, "Web only", {
            workspace: { kind: "primary", resourceId: yield* insertRepo(sql, WEB) },
          }),
          disabled: yield* insertWorkflow(sql, "Disabled", { enabled: false }),
          invalid: yield* insertWorkflow(sql, "Invalid", { invalid: true }),
          unknown: uuidToString(mintUuid()),
        };
        const accountIds = { oldest: connectionId, second, bystander };
        const target = { ref: ticketRef("1"), kind: KIND, targetRemote: API };
        const kind = { kind: KIND, connectionType: "acme/acme", signalKinds: [] };
        const decide = (
          workflow: keyof typeof workflowIds,
          account: keyof typeof accountIds | undefined,
          plugin: "running" | "stopped" = "running",
        ) =>
          Effect.map(
            entities.prepareHandoff(
              target,
              workflowIds[workflow],
              account === undefined ? undefined : accountIds[account],
              plugin === "running" ? kind : undefined,
            ),
            (prepared) =>
              prepared._tag === "Accepted"
                ? `${prepared.offer.name} by ${prepared.connection.label}`
                : prepared.words,
          );
        return [
          yield* decide("review", undefined),
          yield* decide("review", "second"),
          yield* decide("review", "bystander"),
          yield* decide("webOnly", undefined),
          yield* decide("disabled", undefined),
          yield* decide("invalid", undefined),
          yield* decide("unknown", undefined),
          yield* decide("review", undefined, "stopped"),
        ];
      }),
    );
    expect(outcomes).toEqual([
      "Review by acme-1",
      "Review by acme-2",
      "That account cannot act on this. Choose another account.",
      "Web only works on acme/web only",
      "That workflow cannot take this. Reload the Inbox and choose again.",
      "That workflow cannot take this. Reload the Inbox and choose again.",
      "That workflow cannot take this. Reload the Inbox and choose again.",
      "Review needs account, which a card cannot fill",
    ]);
  });
});

describe("what a card shows of the live work on its Task", () => {
  /** Inserts a run of a workflow on a Task, live or finished, created `minute` minutes into the hour. */
  const insertRun = (
    sql: SqlClient.SqlClient,
    run: {
      readonly taskId: string;
      readonly workflowId: string;
      readonly name: string;
      readonly status: "pending" | "running" | "completed";
      readonly minute: number;
    },
  ) => {
    const at = `2026-03-01T00:${String(run.minute).padStart(2, "0")}:00.000Z`;
    return withTransaction(
      sql,
      sql`
        INSERT INTO runs (id, workflow_id, plan, inputs, origin, status, created_at, finished_at, task_id)
        VALUES (${uuidFromString(uuidToString(mintUuid()))}, ${uuidFromString(run.workflowId)},
                ${JSON.stringify({ name: run.name })}, '{}', '{"kind":"manual","actor":"user"}',
                ${run.status}, ${at}, ${run.status === "completed" ? at : null},
                ${uuidFromString(run.taskId)})`,
    );
  };

  /** Inserts a Thread of `taskId` in `status`: a session with no agent, which is what makes it a Thread. */
  const insertThread = (
    sql: SqlClient.SqlClient,
    thread: { readonly taskId: string; readonly status: "queued" | "busy" | "idle" | "exited" },
  ) =>
    withTransaction(
      sql,
      sql`
        INSERT INTO sessions (id, permission_profile_id, provider_account_id, runner_id,
                              requested_access_mode, access_mode, spec, title, status, created_at,
                              last_activity_at, task_id, harness_id)
        VALUES (${uuidFromString(uuidToString(mintUuid()))}, randomblob(16), randomblob(16),
                randomblob(16), 'default', 'default', '{}', 'A thread', ${thread.status},
                '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z',
                ${uuidFromString(thread.taskId)}, 'test/test')`,
    );

  it("deduplicates and orders live workflows (capped at MAX_LIVE_WORKFLOWS) and counts working Threads", async () => {
    const result = await run(({ service, sql, report, connectionId, entityId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [
          buildObservation("1"),
          buildObservation("2"),
          buildObservation("3"),
          buildObservation("4"),
        ]);
        const taken = yield* service.takeOn(yield* entityId(ticketRef("1")));
        const finishedOnly = yield* service.takeOn(yield* entityId(ticketRef("2")));
        const capped = yield* service.takeOn(yield* entityId(ticketRef("4")));

        const review = yield* insertWorkflow(sql, "Review");
        const plan = yield* insertWorkflow(sql, "Plan");
        const ship = yield* insertWorkflow(sql, "Ship");
        const on =
          (taskId: string, workflowId: string, name: string) =>
          (status: "pending" | "running" | "completed", minute: number) =>
            insertRun(sql, { taskId, workflowId, name, status, minute });
        yield* on(taken.taskId, review, "Review")("pending", 1);
        yield* on(taken.taskId, plan, "Plan")("running", 2);
        yield* on(taken.taskId, ship, "Ship")("completed", 3);
        yield* on(taken.taskId, review, "Review")("running", 4);
        yield* on(finishedOnly.taskId, ship, "Ship")("completed", 5);

        yield* insertThread(sql, { taskId: taken.taskId, status: "busy" });
        yield* insertThread(sql, { taskId: taken.taskId, status: "queued" });
        yield* insertThread(sql, { taskId: taken.taskId, status: "idle" });
        yield* insertThread(sql, { taskId: finishedOnly.taskId, status: "idle" });
        yield* insertThread(sql, { taskId: finishedOnly.taskId, status: "exited" });

        for (let index = 1; index <= MAX_LIVE_WORKFLOWS + 1; index++) {
          const name = `Workflow ${String(index)}`;
          yield* insertRun(sql, {
            taskId: capped.taskId,
            workflowId: yield* insertWorkflow(sql, name),
            name,
            status: "running",
            minute: index,
          });
        }

        const inbox = yield* readEverything(service);
        return {
          ids: { review, plan, taken: taken.taskId, finishedOnly: finishedOnly.taskId },
          things: inbox.things,
        };
      }),
    );

    const byRef = new Map(result.things.map((card) => [card.ref, card]));
    expect(byRef.get(ticketRef("1"))!.liveWorkflows).toEqual([
      { workflowId: result.ids.review, name: "Review" },
      { workflowId: result.ids.plan, name: "Plan" },
    ]);
    expect(byRef.get(ticketRef("2"))!.liveWorkflows).toEqual([]);
    expect(byRef.get(ticketRef("3"))!.liveWorkflows).toEqual([]);
    expect([
      [byRef.get(ticketRef("1"))!.task?.id, byRef.get(ticketRef("1"))!.task?.workingThreadCount],
      [byRef.get(ticketRef("2"))!.task?.id, byRef.get(ticketRef("2"))!.task?.workingThreadCount],
      [byRef.get(ticketRef("3"))!.task?.id, byRef.get(ticketRef("3"))!.task?.workingThreadCount],
    ]).toEqual([
      [result.ids.taken, 2],
      [result.ids.finishedOnly, 0],
      [undefined, undefined],
    ]);
    expect(byRef.get(ticketRef("4"))!.liveWorkflows.map((w) => w.name)).toEqual(
      Array.from(
        { length: MAX_LIVE_WORKFLOWS },
        (_, index) => `Workflow ${String(MAX_LIVE_WORKFLOWS + 1 - index)}`,
      ),
    );
  });
});

describe("the prompt context of things", () => {
  const MISSING_ID = "0199f0b7-0000-7000-8000-00000000dead";

  const arrangeTickets = (
    arranged: Pick<Arranged, "report" | "connectionId" | "entityId">,
    keys: ReadonlyArray<string>,
  ) =>
    Effect.gen(function* () {
      yield* arranged.report(
        arranged.connectionId,
        keys.map((key) => buildObservation(key)),
      );
      return yield* Effect.forEach(keys, (key) => arranged.entityId(ticketRef(key)));
    });

  const writeBlock = (input: PromptContextInput): string => appendPromptContext("", input);

  it("builds prompt context (group label, fields/shared, access/partial redaction, label lock, and error/grant checks)", async () => {
    const main = await run((arranged) =>
      Effect.gen(function* () {
        const { service, sql } = arranged;
        const ids = yield* arrangeTickets(arranged, ["1", "2", "3", "4"]);
        yield* service.link({ fromRef: ticketRef("1"), toRefs: [ticketRef("2")] });
        yield* service.link({ fromRef: ticketRef("2"), toRefs: [ticketRef("3")] });
        const labels = {
          group: yield* service.readGroupLabelRef([ids[2]!, ids[0]!, ids[1]!]),
          subset: yield* service.readGroupLabelRef([ids[0]!, ids[1]!]),
          superset: yield* service.readGroupLabelRef(ids),
          unlinked: yield* service.readGroupLabelRef([ids[0]!, ids[3]!]),
          one: yield* service.readGroupLabelRef([ids[0]!]),
        };

        yield* withTransaction(
          sql,
          Effect.gen(function* () {
            yield* sql`UPDATE external_entities SET status = ${JSON.stringify({ shape: "half", tone: "active", label: "In progress" })} WHERE ref = ${ticketRef("1")}`;
            yield* replaceFieldRows([
              {
                ref: ticketRef("1"),
                fields: [
                  { key: "team", text_value: "Storefront", number_value: null },
                  { key: "size", text_value: null, number_value: 3 },
                ],
              },
              {
                ref: ticketRef("2"),
                fields: [{ key: "team", text_value: "Storefront", number_value: null }],
              },
            ]);
          }),
        );
        const block = writeBlock(yield* service.buildPromptContext([ids[0]!, ids[1]!], undefined));

        const withoutGrant = { ...A_SESSION, grants: ["task.update"] } as unknown as Actor;
        const withoutSignalQuery = { ...A_SESSION, grants: ["task.read"] } as unknown as Actor;
        const errors = {
          build: yield* Effect.flip(service.buildPromptContext([ids[0]!, MISSING_ID], undefined)),
          labelRef: yield* Effect.flip(service.readGroupLabelRef([MISSING_ID, ids[0]!])),
          refused: yield* Effect.flip(
            Effect.provideService(
              service.buildPromptContext([ids[0]!], undefined),
              CurrentActor,
              withoutGrant,
            ),
          ),
          labelRefWithoutSignalQuery: yield* Effect.flip(
            Effect.provideService(
              service.readGroupLabelRef([ids[0]!]),
              CurrentActor,
              withoutSignalQuery,
            ),
          ),
        };

        // Lock label after readGroupLabelRef
        yield* withTransaction(
          sql,
          Effect.gen(function* () {
            yield* sql`UPDATE external_entities SET pace = 'context' WHERE ref = ${ticketRef("1")}`;
            yield* sql`UPDATE external_entity_observations SET access = 'inaccessible'
                       WHERE ref = ${ticketRef("1")}`;
          }),
        );
        const lockedLabelBlock = writeBlock(
          yield* service.buildPromptContext([ids[0]!, ids[1]!], labels.group),
        );

        return { labels, block, errors, lockedLabelBlock };
      }),
    );

    expect(main.labels).toEqual({
      group: ticketRef("1"),
      subset: undefined,
      superset: undefined,
      unlinked: undefined,
      one: undefined,
    });
    expect(main.block.split("\n")).toEqual([
      "From your selection (2 things)",
      expect.stringMatching(
        new RegExp(
          `^1\\. ${ticketRef("1")} · “Ticket 1” · In progress · Team Storefront, Size 3 · [0-9a-f-]{36}$`,
        ),
      ),
      expect.stringMatching(
        new RegExp(
          `^2\\. ${ticketRef("2")} · “Ticket 2” · Todo · Team Storefront · [0-9a-f-]{36}$`,
        ),
      ),
      "They share: Team Storefront",
      "Read any of them in full: hercule entity read <id>",
    ]);
    expect(main.lockedLabelBlock.split("\n")[0]).toBe(
      "From your linked group “A ticket you cannot open” (2 things)",
    );
    expect(main.lockedLabelBlock).not.toContain("Ticket 1");
    expect(main.errors.build).toMatchObject({ error: { code: "not_found" } });
    expect(JSON.stringify(main.errors.build)).toContain(MISSING_ID);
    expect(JSON.stringify(main.errors.labelRef)).toContain(MISSING_ID);
    expect(main.errors.refused).toMatchObject({
      error: { code: "forbidden", details: { grant: "task.read" } },
    });
    expect(main.errors.labelRefWithoutSignalQuery).toMatchObject({
      error: { code: "forbidden", details: { grant: "signal.read" } },
    });

    const accessBlock = await run((arranged) =>
      Effect.gen(function* () {
        const { service, sql, report, connectionId, reportPartial, entityId } = arranged;
        yield* report(connectionId, [buildObservation("1")]);
        yield* reportPartial("2");
        yield* reportPartial("3");
        yield* withTransaction(
          sql,
          sql`UPDATE external_entity_observations SET access = 'inaccessible'
              WHERE ref IN (${ticketRef("1")}, ${ticketRef("3")})`,
        );
        const ids = yield* Effect.forEach(["1", "2", "3"], (key) => entityId(ticketRef(key)));
        return writeBlock(yield* service.buildPromptContext(ids, undefined));
      }),
    );
    const [, lostAccess, partial, place] = accessBlock.split("\n");
    expect(lostAccess).toMatch(
      new RegExp(`^1\\. ${ticketRef("1")} · “Ticket 1” · Todo · [0-9a-f-]{36}$`),
    );
    expect(partial).toMatch(new RegExp(`^2\\. ${ticketRef("2")} · “Ticket 2” · [0-9a-f-]{36}$`));
    expect(place).toMatch(new RegExp(`^3\\. ${ticketRef("3")} · [0-9a-f-]{36}$`));
  });
});

describe("readCards", () => {
  const MISSING_ID = "0199f0b7-0000-7000-8000-00000000dead";

  it("returns ordered cards with face, skips missing ids, handles restricted/partial access, and requires only task.read", async () => {
    const result = await run((arranged) =>
      Effect.gen(function* () {
        const { service, sql, report, connectionId, reportPartial, entityId } = arranged;
        yield* report(connectionId, [buildObservation("1"), buildObservation("2")]);
        yield* reportPartial("3");
        yield* reportPartial("4");
        yield* withTransaction(
          sql,
          replaceFieldRows([
            {
              ref: ticketRef("1"),
              fields: [
                { key: "team", text_value: "Storefront", number_value: null },
                { key: "size", text_value: null, number_value: 3 },
              ],
            },
          ]),
        );
        const ids = yield* Effect.forEach(["1", "2", "3", "4"], (key) => entityId(ticketRef(key)));
        const ordered = (yield* service.readCards({ ids: [ids[1]!, MISSING_ID, ids[0]!] })).cards;

        const only = (grants: ReadonlyArray<string>) =>
          Effect.provideService(service.readCards({ ids: [ids[0]!] }), CurrentActor, {
            ...A_SESSION,
            grants,
          } as unknown as Actor);
        const allowed = yield* only(["task.read"]);
        const refused = yield* Effect.flip(only([]));

        yield* withTransaction(
          sql,
          sql`UPDATE external_entity_observations SET access = 'inaccessible'
              WHERE ref IN (${ticketRef("1")}, ${ticketRef("4")})`,
        );
        const accessCards = (yield* service.readCards({ ids: [ids[0]!, ids[2]!, ids[3]!] })).cards;
        return { ordered, allowed, refused, accessCards };
      }),
    );

    expect(result.ordered.map((card) => card.ref)).toEqual([ticketRef("2"), ticketRef("1")]);
    expect(result.ordered[1]).toMatchObject({
      kind: KIND,
      noun: "Ticket",
      identifier: "1",
      title: "Ticket 1",
      restricted: false,
      face: {
        place: { key: "team", text: "Storefront" },
        fact: { key: "size", number: 3 },
      },
    });
    expect(result.ordered[0]!.face).toEqual({});
    expect(result.allowed.cards).toHaveLength(1);
    expect(result.refused).toMatchObject({
      error: { code: "forbidden", details: { grant: "task.read" } },
    });
    expect(result.accessCards[0]).toMatchObject({
      restricted: false,
      title: "Ticket 1",
      card: "compact",
      access: "inaccessible",
      face: { place: { key: "team", text: "Storefront" }, fact: { key: "size", number: 3 } },
    });
    expect(result.accessCards[1]).toMatchObject({
      restricted: false,
      title: "Ticket 3",
      access: "ok",
    });
    expect(Object.keys(result.accessCards[2]!).sort()).toEqual(
      ["face", "id", "kind", "noun", "ref", "restricted"].sort(),
    );
    expect(result.accessCards[2]).toMatchObject({ face: null, restricted: true, noun: "Ticket" });
  });

  it("sends as many statements for 24 things as for 4", async () => {
    const count = (things: number) =>
      run(({ service, report, connectionId, entityId }) =>
        Effect.gen(function* () {
          const keys = Array.from({ length: things }, (_, index) => String(index));
          yield* report(
            connectionId,
            keys.map((key) => buildObservation(key)),
          );
          const ids = yield* Effect.forEach(keys, (key) => entityId(ticketRef(key)));
          const statements: Array<string> = [];
          const record = Effect.provideService(Statement.CurrentTransformer, (statement) =>
            Effect.sync(() => {
              statements.push(statement.compile()[0]);
              return statement;
            }),
          );
          yield* service.readCards({ ids }).pipe(record);
          return statements.length;
        }),
      );
    expect(await count(24)).toBe(await count(4));
  });
});

describe("listForTask", () => {
  const MISSING_TASK = "0199f0b7-0000-7000-8000-00000000dead";

  /** Creates a Task and links `refs` to it, each at its own `linked_at`, as `[ref, at]` pairs. */
  const linkTask = (arranged: Arranged, links: ReadonlyArray<readonly [string, string]>) =>
    Effect.gen(function* () {
      const { sql, tasks } = arranged;
      const task = yield* tasks.create({ title: "Ship the refund button", description: "" });
      for (const [ref, linkedAt] of links) {
        yield* withTransaction(
          sql,
          sql`INSERT INTO task_entity_links (task_id, ref, linked_at, linked_by)
              VALUES (${uuidFromString(task.id)}, ${ref}, ${linkedAt}, 'user')`,
        );
      }
      return task.id;
    });

  it("lists full work records in link order (capped at 64), handles inaccessible/inactive/merged/unknown Tasks, and requires only task.read", async () => {
    const main = await run((arranged) =>
      Effect.gen(function* () {
        const { service, sql, tasks, report, connectionId, reportPartial } = arranged;
        yield* report(connectionId, [
          buildObservation("1"),
          buildObservation("2"),
          buildObservation("3"),
          {
            kind: "project",
            ref: projectRef("harbour"),
            title: "Harbour",
            fields: { key: "HARBOUR" },
            concerns: [],
            sourceUpdatedAt: "2026-03-01T00:00:00.000Z",
          },
        ]);
        yield* reportPartial("4");
        const taskId = yield* linkTask(arranged, [
          [projectRef("harbour"), "2026-03-01T00:00:00.000Z"],
          [ticketRef("3"), "2026-03-02T00:00:00.000Z"],
          [ticketRef("4"), "2026-03-02T00:00:00.000Z"],
          [ticketRef("2"), "2026-03-03T00:00:00.000Z"],
          [ticketRef("1"), "2026-03-03T00:00:00.000Z"],
          [ticketRef("unknown"), "2026-03-04T00:00:00.000Z"],
        ]);
        const items = (yield* service.listForTask(taskId)).items;

        const only = (grants: ReadonlyArray<string>) =>
          Effect.provideService(service.listForTask(taskId), CurrentActor, {
            ...A_SESSION,
            grants,
          } as unknown as Actor);
        const allowed = yield* only(["task.read"]);
        const refused = yield* Effect.flip(only([]));

        const merged = (yield* tasks.create({ title: "A duplicate", description: "" })).id;
        yield* withTransaction(
          sql,
          sql`UPDATE tasks SET merged_into_id = ${uuidFromString(taskId)}
              WHERE id = ${uuidFromString(merged)}`,
        );
        const viaMerged = (yield* service.listForTask(merged)).items.map((item) => item.ref);
        const missing = yield* Effect.flip(service.listForTask(MISSING_TASK));

        yield* withTransaction(
          sql,
          sql`UPDATE external_entity_observations SET access = 'inaccessible' WHERE ref = ${ticketRef("1")}`,
        );
        const withInaccessible = (yield* service.listForTask(taskId)).items;

        yield* withTransaction(
          sql,
          sql`UPDATE external_entities SET kind = 'gone/ticket' WHERE ref = ${ticketRef("1")}`,
        );
        const withInactive = (yield* service.listForTask(taskId)).items;

        return { items, allowed, refused, viaMerged, missing, withInaccessible, withInactive };
      }),
    );

    expect(main.items.map((item) => item.ref)).toEqual([
      ticketRef("3"),
      ticketRef("1"),
      ticketRef("2"),
    ]);
    expect(main.items[1]).toEqual({
      id: expect.any(String) as string,
      ref: ticketRef("1"),
      kind: KIND,
      noun: "Ticket",
      identifier: "1",
      title: "Ticket 1",
      url: "https://tracker.example/1",
      status: expect.objectContaining({ label: "Todo" }) as unknown,
      facts: [],
      pace: "fast",
      access: "ok",
      lasting: 1,
      hasChangeReview: true,
    });
    expect(main.allowed.items).toHaveLength(3);
    expect(main.refused).toMatchObject({
      error: { code: "forbidden", details: { grant: "task.read" } },
    });
    expect(main.viaMerged).toEqual([ticketRef("3"), ticketRef("1"), ticketRef("2")]);
    expect(main.missing).toMatchObject({ error: { code: "not_found" } });
    expect(main.withInaccessible.find((i) => i.ref === ticketRef("1"))).toMatchObject({
      access: "inaccessible",
    });
    const inactiveItem = main.withInactive.find((i) => i.ref === ticketRef("1"))!;
    expect(inactiveItem.kind).toBe("gone/ticket");
    expect(inactiveItem.hasChangeReview).toBe(false);
    expect(inactiveItem).not.toHaveProperty("lasting");

    // Cap at 64, places never take a slot
    const capped = await run((arranged) =>
      Effect.gen(function* () {
        const { service, report, connectionId } = arranged;
        const keys = Array.from({ length: 70 }, (_, index) => String(index).padStart(2, "0"));
        yield* report(
          connectionId,
          keys.map((key) => buildObservation(key)),
        );
        yield* report(connectionId, [
          {
            kind: "project",
            ref: projectRef("harbour"),
            title: "Harbour",
            fields: { key: "HARBOUR" },
            concerns: [],
            sourceUpdatedAt: "2026-03-01T00:00:00.000Z",
          },
        ]);
        const taskId = yield* linkTask(arranged, [
          [projectRef("harbour"), "2026-02-01T00:00:00.000Z"],
          ...keys.map((key) => [ticketRef(key), `2026-03-01T00:00:${key}.000Z`] as const),
        ]);
        return (yield* service.listForTask(taskId)).items;
      }),
    );
    expect(capped.map((item) => item.ref)).toEqual(
      Array.from({ length: 64 }, (_, index) => ticketRef(String(index).padStart(2, "0"))),
    );
  });

  it("reads the Task, its links and their observations in one read snapshot, the links through their primary key and each record by its ref", async () => {
    const { plan, order } = await run((arranged) =>
      Effect.gen(function* () {
        const { service, sql, report, connectionId } = arranged;
        yield* report(connectionId, [buildObservation("1")]);
        const taskId = yield* linkTask(arranged, [[ticketRef("1"), "2026-03-01T00:00:00.000Z"]]);
        const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
        yield* service.listForTask(taskId).pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) =>
            Effect.sync(() => {
              statements.push(statement.compile());
              return statement;
            }),
          ),
        );
        const [text, params] = statements.find(([text]) => text.includes("task_entity_links l"))!;
        const steps = yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${text}`,
          params,
        );
        return {
          plan: steps.map((step) => step.detail),
          order: statements.map(([text]) =>
            text === "BEGIN" || text === "COMMIT"
              ? text
              : text.includes("merged_into_id")
                ? "task"
                : text.includes("task_entity_links l")
                  ? "links"
                  : text.includes("external_entity_observations")
                    ? "observations"
                    : "other",
          ),
        };
      }),
    );

    expect(plan.some((step) => /^SEARCH l USING .*\(task_id=\?\)$/.test(step))).toBe(true);
    expect(plan.some((step) => /^SEARCH e USING .*\(ref=\?\)$/.test(step))).toBe(true);
    expect(plan.some((step) => step.startsWith("SCAN"))).toBe(false);
    // A merge committing between the Task and its links cannot be seen.
    const begin = order.indexOf("BEGIN");
    expect(begin).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("task")).toBeGreaterThan(begin);
    expect(order.indexOf("observations")).toBeLessThan(order.indexOf("COMMIT"));
  });
});
