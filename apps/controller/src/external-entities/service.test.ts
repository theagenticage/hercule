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

  it("gives a second account the Task the first one made", async () => {
    const results = await run(({ service, report, connectionId, insertAccount, entityId }) =>
      Effect.gen(function* () {
        const second = yield* insertAccount("acme-2");
        yield* report(connectionId, [buildObservation("1")]);
        yield* report(second, [buildObservation("1")]);
        const id = yield* entityId(ticketRef("1"));
        return [yield* service.takeOn(id), yield* service.takeOn(id)];
      }),
    );
    expect(results[1]).toEqual({ taskId: results[0]!.taskId, created: false });
  });

  it("takes on a Task that something else made, once, and keeps the first time", async () => {
    const { first, second, links } = await run(
      ({ service, sql, report, connectionId, entityId, countTasks }) =>
        Effect.gen(function* () {
          yield* report(connectionId, [buildObservation("1")]);
          const id = yield* entityId(ticketRef("1"));
          const tasks = yield* taskRepository;
          // A Task made some other way (a hand-off, a session): its link is not taken.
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
    expect(first.created).toBe(false);
    expect(second.created).toBe(false);
    expect(links).toHaveLength(1);
    expect(links[0]!.taken_at).not.toBeNull();
    // The link that was marked is the Task the call returned, stamped with the user,
    // and the link keeps its original author.
    expect(uuidToString(links[0]!.task_id)).toBe(first.taskId);
    expect(links[0]!.taken_by).toBe("user");
    expect(links[0]!.linked_by).toBe("session:0190c000-0000-7000-8000-0000000000e1");
  });

  it("fails NotFound for an unknown id", async () => {
    const error = await run(({ service }) =>
      Effect.flip(service.takeOn("0199e0e7-9999-7000-8000-000000000000")),
    );
    expect(error).toMatchObject({ error: { code: "not_found" } });
  });

  it("makes a new Task for an entity whose Task finished", async () => {
    const { first, second } = await run(({ service, tasks, report, connectionId, entityId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [buildObservation("1")]);
        const id = yield* entityId(ticketRef("1"));
        const first = yield* service.takeOn(id);
        yield* tasks.update({ taskId: first.taskId, stage: "done" });
        const second = yield* service.takeOn(id);
        return { first, second };
      }),
    );
    expect(second.created).toBe(true);
    expect(second.taskId).not.toBe(first.taskId);
  });

  it("refuses a session, even one that holds the grants", async () => {
    const error = await run(({ service, report, connectionId, entityId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [buildObservation("1")]);
        const id = yield* entityId(ticketRef("1"));
        return yield* Effect.flip(
          Effect.provideService(service.takeOn(id), CurrentActor, A_SESSION),
        );
      }),
    );
    expect(error).toMatchObject({ error: { code: "forbidden" } });
  });

  it("refuses the Inbox and the detail to a session that lacks a grant they need, and the detail does not need the run grant", async () => {
    const ALL = ["task.read", "signal.read", "workflow.read", "connection.read", "run.read"];
    const refused = await run(({ service, report, connectionId, entityId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [buildObservation("1")]);
        const id = yield* entityId(ticketRef("1"));
        return yield* Effect.forEach(ALL, (missing) => {
          const actor = {
            ...A_SESSION,
            grants: ALL.filter((grant) => grant !== missing),
          } as unknown as Actor;
          return Effect.all([
            Effect.flip(Effect.provideService(readEverything(service), CurrentActor, actor)),
            Effect.exit(Effect.provideService(service.read(id), CurrentActor, actor)),
          ]).pipe(Effect.map(([inbox, detail]) => ({ missing, inbox, detail })));
        });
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
  });

  it("refuses the group of a thing to a session without the grants for the Inbox's text, and reads it with them", async () => {
    const result = await run(({ service, report, connectionId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [buildObservation("1")]);
        const as = (grants: ReadonlyArray<string>) =>
          Effect.provideService(service.readInboxGroup(ticketRef("1")), CurrentActor, {
            ...A_SESSION,
            grants,
          } as unknown as Actor);
        return {
          noSignals: yield* Effect.flip(as(["task.read"])),
          noTasks: yield* Effect.flip(as(["signal.read"])),
          allowed: yield* as(["task.read", "signal.read"]),
        };
      }),
    );
    expect(result.noSignals).toMatchObject({
      error: { code: "forbidden", details: { grant: "signal.read" } },
    });
    expect(result.noTasks).toMatchObject({
      error: { code: "forbidden", details: { grant: "task.read" } },
    });
    expect(result.allowed.labelRef).toBe(ticketRef("1"));
  });

  it("refuses a place, saying why", async () => {
    const error = await run(({ service, report, connectionId, entityId }) =>
      Effect.gen(function* () {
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
        const id = yield* entityId(projectRef("harbour"));
        return yield* Effect.flip(service.takeOn(id));
      }),
    );
    expect(error).toMatchObject({ error: { code: "invalid_state" } });
    expect(JSON.stringify(error)).toContain("place");
  });

  describe("the stage", () => {
    it("is the stage the status declares, else planned", async () => {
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
      // The stage is stored beside the status, and the API does not show it.
      expect(doingStatus).toEqual({ shape: "half", tone: "active", label: "In progress" });
    });

    it("is planned for a thing with no stored stage", () => {
      expect(chooseStageForEntity({ stage: undefined })).toBe("planned");
    });
  });

  describe("the Project", () => {
    const REMOTE = "github.com/acme/web";

    /**
     * Puts a ticket that lands in `REMOTE` on the Inbox, and files that
     * repository's Resource under `projectNames` and under `deletedNames`,
     * which are then deleted.
     */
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

    it("is the only Project of the Resource the repository points at", async () => {
      const { projectId, projectIds } = await run(arrange(["Web"], true));
      expect(projectId).toBe(projectIds[0]);
    });

    it("is none when the Resource is in two Projects", async () => {
      expect((await run(arrange(["Web", "Shop"], true))).projectId).toBeUndefined();
    });

    it("is none when no Resource has that remote", async () => {
      expect((await run(arrange(["Web"], false))).projectId).toBeUndefined();
    });

    it("is none when the only Project of the Resource was deleted, and the Task is still made", async () => {
      expect((await run(arrange([], true, ["Old"]))).projectId).toBeUndefined();
    });

    it("is the live Project when the Resource is also filed under a deleted one", async () => {
      const { projectId, projectIds } = await run(arrange(["Web"], true, ["Old"]));
      expect(projectId).toBe(projectIds[0]);
    });
  });

  describe("the read before a Task", () => {
    it("reads a thing it holds only in part, and then makes the Task", async () => {
      const { made, resolved } = await run((arranged) =>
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
      expect(made.created).toBe(true);
      expect(resolved).toEqual([
        { recognized: "ref", form: "identifier", ref: ticketRef("1"), kind: KIND },
      ]);
    });

    it("reads a thing that lost access first, and makes no Task when the read fails", async () => {
      const { error, taskCount } = await run((arranged) =>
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
              environment: {
                now: new Date().toISOString(),
                activePluginIds: ["acme"],
              },
            }),
          );
          script.resolve = () => ({ missing: "inaccessible" });
          const error = yield* Effect.flip(service.takeOn(yield* entityId(ticketRef("1"))));
          return { error, taskCount: yield* countTasks };
        }),
      );
      expect(error).toMatchObject({ error: { code: "invalid_state" } });
      expect(taskCount).toBe(0);
    });

    it("refuses a partial answer, and makes no Task", async () => {
      const { error, taskCount } = await run((arranged) =>
        Effect.gen(function* () {
          const { script, service, reportPartial, connectionId, entityId, countTasks } = arranged;
          yield* reportPartial("1");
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
          const error = yield* Effect.flip(service.takeOn(yield* entityId(ticketRef("1"))));
          return { error, taskCount: yield* countTasks };
        }),
      );
      expect(error).toMatchObject({ error: { code: "invalid_state" } });
      expect(taskCount).toBe(0);
    });

    it("refuses an answer about another ref", async () => {
      const error = await run((arranged) =>
        Effect.gen(function* () {
          const { script, service, reportPartial, connectionId, entityId } = arranged;
          yield* reportPartial("1");
          script.resolve = () => ({
            found: { connectionId, observation: buildObservation("2") },
          });
          return yield* Effect.flip(service.takeOn(yield* entityId(ticketRef("1"))));
        }),
      );
      expect(error).toMatchObject({ error: { code: "invalid_state" } });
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

  it("refuses with the thing named and makes no Task when a read fails", async () => {
    const { error, taskCount, links } = await run((arranged) =>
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
    expect(error).toMatchObject({ error: { code: "invalid_state" } });
    expect((error as { error: { message: string } }).error.message).toContain(ticketRef("2"));
    expect(taskCount).toBe(0);
    expect(links).toBe(0);
  });

  it("refuses a thing already on an active Task before any source is read", async () => {
    const { error, resolved } = await run((arranged) =>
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
    expect(error).toMatchObject({ error: { code: "conflict" } });
    expect((error as { error: { message: string } }).error.message).toContain(
      "is already on the Task",
    );
    expect(resolved).toBe(0);
  });

  it("refuses with a conflict when a thing loses access between the preparation and the write", async () => {
    const { error, taskCount } = await run((arranged) =>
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
    expect(error).toMatchObject({ error: { code: "conflict" } });
    expect(taskCount).toBe(0);
  });
});

describe("readBlocks", () => {
  const ARRANGE_ONE = ({ report, connectionId, entityId }: Arranged) =>
    Effect.gen(function* () {
      yield* report(connectionId, [buildObservation("1")]);
      return yield* entityId(ticketRef("1"));
    });

  it("returns the blocks the lookup read, checked against the contract", async () => {
    const reply = await run((arranged) =>
      Effect.gen(function* () {
        arranged.script.readBlocks = () => ({
          blocks: [
            { type: "text", markdown: "hello" },
            { type: "code", text: "const a = 1;" },
          ],
        });
        return yield* arranged.service.readBlocks(yield* ARRANGE_ONE(arranged));
      }),
    );
    expect(reply).toEqual({
      blocks: [
        { type: "text", markdown: "hello" },
        { type: "code", text: "const a = 1;" },
      ],
    });
  });

  it("returns no blocks for a plugin that offers none", async () => {
    const reply = await run((arranged) =>
      Effect.gen(function* () {
        return yield* arranged.service.readBlocks(yield* ARRANGE_ONE(arranged));
      }),
    );
    expect(reply).toEqual({ blocks: [] });
  });

  it("fails with one safe error when no Connection could read, a draft breaks the contract, or its type is misspelled", async () => {
    const errors = await run((arranged) =>
      Effect.gen(function* () {
        const id = yield* ARRANGE_ONE(arranged);
        arranged.script.readBlocks = () => ({ unreadable: true });
        const unreadable = yield* Effect.flip(arranged.service.readBlocks(id));
        arranged.script.readBlocks = () => ({
          blocks: [{ type: "fields", rows: [] }],
        });
        const invalid = yield* Effect.flip(arranged.service.readBlocks(id));
        arranged.script.readBlocks = () => ({
          blocks: [{ type: "calender", day: "2026-11-12" }],
        });
        const misspelled = yield* Effect.flip(arranged.service.readBlocks(id));
        return [unreadable, invalid, misspelled];
      }),
    );
    for (const error of errors) {
      expect(error).toMatchObject({
        error: { code: "invalid_state", details: { reason: "source-unreadable" } },
      });
    }
    expect(errors[1]).toEqual(errors[0]);
    expect(errors[2]).toEqual(errors[0]);
  });

  it("fails rate-limited when the source asked to wait", async () => {
    const error = await run((arranged) =>
      Effect.gen(function* () {
        arranged.script.readBlocks = () => ({ unreadable: true, retryAfterSeconds: 30 });
        return yield* Effect.flip(arranged.service.readBlocks(yield* ARRANGE_ONE(arranged)));
      }),
    );
    expect(error).toMatchObject({
      error: { code: "invalid_state", details: { reason: "rate-limited" } },
    });
  });

  it("refuses an unknown id, a place, and a session without the grants", async () => {
    const { unknown, place, forbidden } = await run((arranged) =>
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
        const noGrants = { ...A_SESSION, grants: ["task.read"] } as unknown as Actor;
        return {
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
    expect(unknown).toMatchObject({ error: { code: "not_found" } });
    expect(place).toMatchObject({ error: { code: "not_found" } });
    expect(forbidden).toMatchObject({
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

  it("returns the page of files the lookup read for the cursor asked", async () => {
    const { first, second, cursors } = await run((arranged) =>
      Effect.gen(function* () {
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
        const id = yield* ARRANGE_ONE(arranged);
        return {
          first: yield* arranged.service.readChanges(id, null),
          second: yield* arranged.service.readChanges(id, "2"),
          cursors,
        };
      }),
    );
    expect(cursors).toEqual([null, "2"]);
    // The reply is what the HTTP layer encodes with the contract's schema.
    expect(() => Schema.encodeSync(EntityChanges)(first)).not.toThrow();
    expect(first).toMatchObject({ base: BASE, head: HEAD, nextCursor: "2", truncated: false });
    expect(first.files.map((file) => file.path)).toEqual(["a.ts"]);
    expect(second.files.map((file) => file.path)).toEqual(["b.ts"]);
    expect(second).not.toHaveProperty("nextCursor");
  });

  it("leaves out a patch over 1 MiB as tooLarge, and patches from the last file back past 4 MiB", async () => {
    const reply = await run((arranged) =>
      Effect.gen(function* () {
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
        return yield* arranged.service.readChanges(yield* ARRANGE_ONE(arranged), null);
      }),
    );
    expect(reply.files.map((file) => file.patchOmitted ?? "kept")).toEqual([
      "tooLarge",
      "kept",
      "kept",
      "kept",
      "kept",
      "tooLarge",
    ]);
  });

  it("returns the review threads the lookup read, with a long body cut", async () => {
    const reply = await run((arranged) =>
      Effect.gen(function* () {
        arranged.script.readReviewThreads = () => ({
          read: { threads: [buildThread("t1", "x".repeat(70 * 1024))], truncated: true },
        });
        return yield* arranged.service.readReviewThreads(yield* ARRANGE_ONE(arranged));
      }),
    );
    expect(reply.truncated).toBe(true);
    expect(reply.threads).toHaveLength(1);
    // GitHub's time has no milliseconds; the contract sends one form of a time.
    expect(reply.threads[0]!.comments[0]!.createdAt).toBe("2026-03-01T00:00:00.000Z");
    expect(() => Schema.encodeSync(EntityReviewThreads)(reply)).not.toThrow();
    const body = reply.threads[0]!.comments[0]!.body;
    expect(body.endsWith("…")).toBe(true);
    expect(new TextEncoder().encode(body).byteLength).toBeLessThanOrEqual(64 * 1024);
  });

  it("fails rate-limited, with the shortest wait, when the source asked to wait", async () => {
    const error = await run((arranged) =>
      Effect.gen(function* () {
        arranged.script.readFiles = () => ({ unreadable: true, retryAfterSeconds: 41.2 });
        return yield* Effect.flip(arranged.service.readChanges(yield* ARRANGE_ONE(arranged), null));
      }),
    );
    expect(error).toMatchObject({
      error: {
        code: "invalid_state",
        message: "The source asked to wait before it is read again. Try again in 42 seconds.",
        details: { reason: "rate-limited" },
      },
    });
  });

  it("fails with one safe error when no Connection could read or a draft breaks the bounds", async () => {
    const errors = await run((arranged) =>
      Effect.gen(function* () {
        const id = yield* ARRANGE_ONE(arranged);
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
            // A patch with patchOmitted breaks the rule that only a left-out patch says why.
            files: [{ ...buildFile("a.ts", "@@"), patchOmitted: "binary" }],
            truncated: false,
          },
        });
        const omittedWithPatch = yield* Effect.flip(arranged.service.readChanges(id, null));
        return [unreadable, tooMany, omittedWithPatch];
      }),
    );
    for (const error of errors) {
      expect(error).toMatchObject({
        error: { code: "invalid_state", details: { reason: "source-unreadable" } },
      });
    }
  });

  it("fails no-change-review for a thing whose kind is not active, before asking the source", async () => {
    const { changes, threads, asked } = await run((arranged) =>
      Effect.gen(function* () {
        let asked = 0;
        arranged.script.readFiles = () => {
          asked++;
          return { unreadable: true };
        };
        const id = yield* ARRANGE_ONE(arranged);
        yield* withTransaction(
          arranged.sql,
          arranged.sql`UPDATE external_entities SET kind = 'gone/ticket'`,
        );
        return {
          changes: yield* Effect.flip(arranged.service.readChanges(id, null)),
          threads: yield* Effect.flip(arranged.service.readReviewThreads(id)),
          asked,
        };
      }),
    );
    for (const error of [changes, threads]) {
      expect(error).toMatchObject({
        error: { code: "invalid_state", details: { reason: "no-change-review" } },
      });
    }
    expect(asked).toBe(0);
  });

  it("refuses an unknown id, a place, and a session without the grants", async () => {
    const { unknown, place, forbidden } = await run((arranged) =>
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
        const noGrants = { ...A_SESSION, grants: ["task.read"] } as unknown as Actor;
        return {
          unknown: yield* Effect.flip(
            arranged.service.readChanges("0199e0e7-0000-7000-8000-000000000000", null),
          ),
          place: yield* Effect.flip(
            arranged.service.readReviewThreads(yield* arranged.entityId(projectRef("harbour"))),
          ),
          forbidden: yield* Effect.flip(
            Effect.provideService(arranged.service.readReviewThreads(id), CurrentActor, noGrants),
          ),
        };
      }),
    );
    expect(unknown).toMatchObject({ error: { code: "not_found" } });
    expect(place).toMatchObject({ error: { code: "not_found" } });
    expect(forbidden).toMatchObject({ error: { code: "forbidden" } });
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
  const arrangeOne = ({ report, connectionId, entityId }: Arranged) =>
    Effect.gen(function* () {
      yield* report(connectionId, [buildObservation("1")]);
      return yield* entityId(ticketRef("1"));
    });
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

  it("returns the address of the new comment and names the user's default account when the repository has no Resource", async () => {
    const { reply, published, connectionId } = await run((arranged) =>
      Effect.gen(function* () {
        const id = yield* arrangeOne(arranged);
        yield* setDefaultAccount(arranged.sql, arranged.connectionId);
        arranged.script.publishComment = () => ({
          published: { url: "https://github.com/acme/shop/pull/1#discussion_r9" },
        });
        return {
          reply: yield* arranged.service.publishReviewComment(USER_ID, id, COMMENT),
          published: arranged.script.published,
          connectionId: arranged.connectionId,
        };
      }),
    );
    expect(reply).toEqual({ url: "https://github.com/acme/shop/pull/1#discussion_r9" });
    expect(published).toEqual([
      {
        choice: { repositoryConnectionId: undefined, defaultConnectionId: connectionId },
        comment: COMMENT,
      },
    ]);
  });

  it("names the Connection the pull request's repository designates beside the default", async () => {
    const remote = "github.com/acme/shop";
    const { published, work, personal } = await run((arranged) =>
      Effect.gen(function* () {
        const workConnection = yield* arranged.insertAccount("acme-work");
        yield* arranged.report(arranged.connectionId, [
          buildObservation("1", { repository: { target: { remote } } }),
        ]);
        const id = yield* arranged.entityId(ticketRef("1"));
        const repo = yield* insertRepo(arranged.sql, remote);
        yield* withTransaction(
          arranged.sql,
          arranged.sql`UPDATE resources SET connection_id = ${uuidFromString(workConnection)}
            WHERE id = ${uuidFromString(repo)}`,
        );
        yield* setDefaultAccount(arranged.sql, arranged.connectionId);
        arranged.script.publishComment = () => ({
          published: { url: "https://github.com/acme/shop/pull/1#discussion_r9" },
        });
        yield* arranged.service.publishReviewComment(USER_ID, id, COMMENT);
        return {
          published: arranged.script.published,
          work: workConnection,
          personal: arranged.connectionId,
        };
      }),
    );
    expect(published).toEqual([
      {
        choice: { repositoryConnectionId: work, defaultConnectionId: personal },
        comment: COMMENT,
      },
    ]);
  });

  it("refuses a thing that is not a change to review, and an unknown id, without asking the source", async () => {
    const { place, unknown, asked } = await run((arranged) =>
      Effect.gen(function* () {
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
        return {
          place: yield* Effect.flip(
            arranged.service.publishReviewComment(
              USER_ID,
              yield* arranged.entityId(projectRef("harbour")),
              COMMENT,
            ),
          ),
          unknown: yield* Effect.flip(
            arranged.service.publishReviewComment(USER_ID, UNKNOWN_ENTITY_ID, COMMENT),
          ),
          asked: arranged.script.published.length,
        };
      }),
    );
    expect(place).toMatchObject({ error: { code: "not_found" } });
    expect(unknown).toMatchObject({ error: { code: "not_found" } });
    expect(asked).toBe(0);
  });

  it("says each way the source did not take the comment, with the refusal's own words", async () => {
    const errors = await run((arranged) =>
      Effect.gen(function* () {
        const id = yield* arrangeOne(arranged);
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
            yield* Effect.flip(arranged.service.publishReviewComment(USER_ID, id, COMMENT)),
          );
        }
        return errors.map((failure) => (failure as { readonly error: Refusal }).error);
      }),
    );
    expect(errors[0]).toMatchObject({
      code: "invalid_state",
      message: "Choose a default GitHub account in Settings.",
    });
    expect(errors[0]?.details).toBeUndefined();
    expect(errors[1]).toMatchObject({ details: { reason: "rate-limited" } });
    expect(errors[1]?.message).toContain("30 seconds");
    expect(errors[2]).toMatchObject({ details: { reason: "source-unreadable" } });
    expect(errors[3]?.message).toContain("address Hercule cannot keep");
    expect(errors[4]).toMatchObject({
      details: { reason: "publish-timed-out" },
      message: expect.stringContaining("may already be posted") as unknown,
    });
  });
});

describe("addToWork", () => {
  it("creates the entity and then the Task for a thing Hercule has never seen, and follows it", async () => {
    const { result, task, followed, inbox, stillThere } = await run((arranged) =>
      Effect.gen(function* () {
        const { script, service, tasks, sql, connectionId, entityId } = arranged;
        script.resolve = () => ({
          found: {
            connectionId,
            observation: buildObservation("9", { status: "doing", concerns: [] }),
          },
        });
        const result = yield* service.addToWork({ ref: ticketRef("9") });
        const followed = (yield* service.read(yield* entityId(ticketRef("9")))).concerns;
        // A poll that lists nothing must not take the entity off Work.
        const entities = yield* externalEntityRepository;
        yield* withTransaction(
          sql,
          entities.reconcile({
            connectionId,
            kind: KIND,
            complete: true,
            observed: [],
            actor: "plugin:acme",
            environment: {
              now: new Date().toISOString(),
              activePluginIds: ["acme"],
            },
          }),
        );
        const id = yield* entityId(ticketRef("9"));
        const detail = yield* service.read(id);
        return {
          result,
          task: yield* tasks.read(result.taskId),
          followed,
          inbox: yield* readEverything(service),
          stillThere: detail.concerns,
        };
      }),
    );
    expect(result).toMatchObject({ created: true, stage: "building", followed: true });
    expect(task).toMatchObject({ stage: "building", title: "Ticket 9" });
    expect(followed).toEqual(["following"]);
    expect(inbox.things.map((card) => card.ref)).toEqual([ticketRef("9")]);
    expect(inbox.things[0]).toMatchObject({ task: { id: task.id } });
    expect(stillThere).toEqual(["following"]);
  });

  it("fails Conflict and stores nothing when the account that read the thing can no longer read", async () => {
    const outcome = await run(({ script, service, sql, connectionId, countTasks }) =>
      Effect.gen(function* () {
        script.resolve = () => ({
          found: { connectionId, observation: buildObservation("9") },
        });
        // The account leaves the ingesting statuses while the lookup waits.
        yield* withTransaction(
          sql,
          sql`UPDATE connections SET status = 'disabled' WHERE id = ${uuidFromString(connectionId)}`,
        );
        const error = yield* Effect.flip(service.addToWork({ ref: ticketRef("9") }));
        return {
          failure: "error" in error ? error.error.code : "other",
          tasks: yield* countTasks,
          entities: (yield* sql<{
            readonly n: number;
          }>`SELECT count(*) AS n FROM external_entities`)[0]!.n,
        };
      }),
    );
    expect(outcome.failure).toBe("conflict");
    expect(outcome.tasks).toBe(0);
    expect(outcome.entities).toBe(0);
  });

  it("does not follow a thing that concerns the user already", async () => {
    const result = await run(({ script, service, report, connectionId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [buildObservation("1")]);
        script.resolve = () => ({ found: { connectionId, observation: buildObservation("1") } });
        return yield* service.addToWork({ ref: ticketRef("1") });
      }),
    );
    expect(result.followed).toBe(false);
    expect(result.created).toBe(true);
  });

  it("returns the active Task of a thing it holds, without a read", async () => {
    const { first, second, resolved } = await run(({ script, service, report, connectionId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [buildObservation("1")]);
        const first = yield* service.addToWork({ ref: ticketRef("1") });
        const second = yield* service.addToWork({ ref: ticketRef("1") });
        return { first, second, resolved: script.resolved };
      }),
    );
    expect(second).toMatchObject({ id: first.id, taskId: first.taskId, created: false });
    expect(resolved).toEqual([]);
  });

  it("returns the active Task that links a ref Hercule holds no record of, without a read", async () => {
    const { result, made, resolved, taskCount } = await run(
      ({ script, service, tasks, countTasks }) =>
        Effect.gen(function* () {
          const made = yield* tasks.create({
            title: "Written by an agent",
            description: "",
            provenance: [{ ref: ticketRef("unseen") }],
          });
          const result = yield* service.addToWork({ ref: ticketRef("unseen") });
          return { result, made, resolved: script.resolved, taskCount: yield* countTasks };
        }),
    );
    expect(result).toEqual({
      taskId: made.id,
      created: false,
      stage: made.stage,
      followed: false,
    });
    expect(resolved).toEqual([]);
    expect(taskCount).toBe(1);
  });

  it("files the Task under the Project the user picked", async () => {
    const { projectId, picked } = await run(({ script, service, tasks, sql, connectionId }) =>
      Effect.gen(function* () {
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
        script.resolve = () => ({ found: { connectionId, observation: buildObservation("9") } });
        const result = yield* service.addToWork({ ref: ticketRef("9"), projectId: picked.id });
        return { projectId: (yield* tasks.read(result.taskId)).projectId, picked: picked.id };
      }),
    );
    expect(projectId).toBe(picked);
  });

  it("fails NotFound for a Project that does not exist, and makes no Task", async () => {
    const { error, taskCount } = await run(({ script, service, connectionId, countTasks }) =>
      Effect.gen(function* () {
        script.resolve = () => ({ found: { connectionId, observation: buildObservation("9") } });
        const error = yield* Effect.flip(
          service.addToWork({
            ref: ticketRef("9"),
            projectId: "0199e0e7-9999-7000-8000-000000000000",
          }),
        );
        return { error, taskCount: yield* countTasks };
      }),
    );
    expect(error).toMatchObject({ error: { code: "not_found" } });
    expect(taskCount).toBe(0);
  });

  it("refuses a context kind, and a ref no plugin owns", async () => {
    const errors = await run(({ service }) =>
      Effect.all([
        Effect.flip(service.addToWork({ ref: projectRef("harbour") })),
        Effect.flip(service.addToWork({ ref: "other:thing:1" })),
      ]),
    );
    expect(errors).toMatchObject([
      { error: { code: "invalid_state" } },
      { error: { code: "invalid_state" } },
    ]);
  });
});

describe("undoTakeOn", () => {
  it("deletes the Task a take-on made, and a second undo leaves a newer Task alone", async () => {
    const { first, second, survivor, gone } = await run(
      ({ service, tasks, report, connectionId, entityId }) =>
        Effect.gen(function* () {
          yield* report(connectionId, [buildObservation("1")]);
          const id = yield* entityId(ticketRef("1"));
          const made = yield* service.takeOn(id);
          const first = yield* service.undoTakeOn(id, made.taskId);
          const again = yield* service.takeOn(id);
          // The old id again: it must not reach the new Task.
          const second = yield* service.undoTakeOn(id, made.taskId);
          const survivor = yield* tasks.read(again.taskId);
          const gone = yield* Effect.flip(tasks.read(made.taskId));
          return { first, second, survivor, gone };
        }),
    );
    expect(first).toEqual({ undone: true });
    expect(second.undone).toBe(false);
    expect(survivor.id).toBeDefined();
    expect(gone).toMatchObject({ error: { code: "not_found" } });
  });

  it("keeps a Task that was edited, or that links another thing", async () => {
    const { edited, linked } = await run(({ service, tasks, report, connectionId, entityId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [buildObservation("1"), buildObservation("2")]);
        const one = yield* entityId(ticketRef("1"));
        const two = yield* entityId(ticketRef("2"));
        const madeOne = yield* service.takeOn(one);
        const madeTwo = yield* service.takeOn(two);
        yield* tasks.update({ taskId: madeOne.taskId, title: "Renamed" });
        yield* tasks.update({ taskId: madeTwo.taskId, provenance: [{ ref: ticketRef("1") }] });
        return {
          edited: yield* service.undoTakeOn(one, madeOne.taskId),
          linked: yield* service.undoTakeOn(two, madeTwo.taskId),
        };
      }),
    );
    expect(edited.undone).toBe(false);
    expect(edited.reason).toContain("edited");
    expect(linked.undone).toBe(false);
    expect(linked.reason).toContain("another thing");
  });

  it("keeps the Task of another entity", async () => {
    const { outcome, stillLive } = await run(({ service, tasks, report, connectionId, entityId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [buildObservation("1"), buildObservation("2")]);
        const madeTwo = yield* service.takeOn(yield* entityId(ticketRef("2")));
        const outcome = yield* service.undoTakeOn(yield* entityId(ticketRef("1")), madeTwo.taskId);
        return { outcome, stillLive: (yield* tasks.read(madeTwo.taskId)).id === madeTwo.taskId };
      }),
    );
    expect(outcome.undone).toBe(false);
    expect(stillLive).toBe(true);
  });

  it("refuses a session", async () => {
    const error = await run(({ service, report, connectionId, entityId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [buildObservation("1")]);
        const id = yield* entityId(ticketRef("1"));
        const made = yield* service.takeOn(id);
        return yield* Effect.flip(
          Effect.provideService(service.undoTakeOn(id, made.taskId), CurrentActor, A_SESSION),
        );
      }),
    );
    expect(error).toMatchObject({ error: { code: "forbidden" } });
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
  it("makes one Task for things that have none, linked and taken, with the stage of the first", async () => {
    const { result, links, task, taskCount, ids } = await run(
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
    expect(result).toMatchObject({ created: true, added: 2, taken: 2 });
    expect(ids).toHaveLength(2);
    expect(links).toEqual([
      [ticketRef("1"), true],
      [ticketRef("2"), true],
    ]);
    expect(task).toMatchObject({ title: "Both tickets", stage: "building" });
    expect(taskCount).toBe(1);
  });

  it("joins the Task that things share, adding only the new links and taking every link on", async () => {
    const { result, links, taskCount, earlierId } = await run(
      ({ service, tasks, sql, report, connectionId, entityId, countTasks }) =>
        Effect.gen(function* () {
          yield* report(connectionId, [buildObservation("1"), buildObservation("2")]);
          const one = yield* entityId(ticketRef("1"));
          const two = yield* entityId(ticketRef("2"));
          // A Task that something else made: its link is not taken on yet.
          const earlier = yield* tasks.create({
            title: "Earlier",
            description: "",
            stage: "planned",
            provenance: [{ ref: ticketRef("1") }],
          });
          const result = yield* service.takeOnTogether({ ids: [one, two], title: "Unused" });
          return {
            result: { ...result, one, two },
            earlierId: earlier.id,
            links: yield* readLinks(sql, earlier.id),
            taskCount: yield* countTasks,
          };
        }),
    );
    expect(result).toMatchObject({
      taskId: earlierId,
      created: false,
      added: 1,
      taken: 2,
    });
    expect(links).toEqual([
      [ticketRef("1"), true],
      [ticketRef("2"), true],
    ]);
    expect(taskCount).toBe(1);
  });

  it("refuses things on two different Tasks, naming them, and writes nothing", async () => {
    const { error, taskCount } = await run(
      ({ service, report, connectionId, entityId, countTasks }) =>
        Effect.gen(function* () {
          yield* report(connectionId, [buildObservation("1"), buildObservation("2")]);
          const one = yield* entityId(ticketRef("1"));
          const two = yield* entityId(ticketRef("2"));
          yield* service.takeOn(one);
          yield* service.takeOn(two);
          const error = yield* Effect.flip(
            service.takeOnTogether({ ids: [one, two], title: "Together" }),
          );
          return { error, taskCount: yield* countTasks };
        }),
    );
    expect(error).toMatchObject({ error: { code: "invalid_state" } });
    expect(JSON.stringify(error)).toContain("Ticket 1");
    expect(JSON.stringify(error)).toContain("Ticket 2");
    expect(taskCount).toBe(2);
  });

  it("fails like takeOn for a place or an unknown id, and for a session, and makes no Task", async () => {
    const { place, unknown, session, taskCount } = await run(
      ({ service, report, connectionId, entityId, countTasks }) =>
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
          const one = yield* entityId(ticketRef("1"));
          const harbour = yield* entityId(projectRef("harbour"));
          return {
            place: yield* Effect.flip(service.takeOnTogether({ ids: [one, harbour], title: "x" })),
            unknown: yield* Effect.flip(
              service.takeOnTogether({
                ids: [one, "0199e0e7-9999-7000-8000-000000000000"],
                title: "x",
              }),
            ),
            session: yield* Effect.flip(
              Effect.provideService(
                service.takeOnTogether({ ids: [one, harbour], title: "x" }),
                CurrentActor,
                A_SESSION,
              ),
            ),
            taskCount: yield* countTasks,
          };
        }),
    );
    expect(place).toMatchObject({ error: { code: "invalid_state" } });
    expect(unknown).toMatchObject({ error: { code: "not_found" } });
    expect(session).toMatchObject({ error: { code: "forbidden" } });
    expect(taskCount).toBe(0);
  });

  it("deletes the Task it made when nothing was added, and keeps it once it was edited", async () => {
    const { undone, kept, gone } = await run(({ service, tasks, report, connectionId, entityId }) =>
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
    expect(undone).toEqual({ undone: true });
    expect(kept.undone).toBe(false);
    expect(kept.reason).toContain("edited");
    expect(gone).toMatchObject({ error: { code: "not_found" } });
  });

  it("takes back a join: removes what it linked, clears what it took on, keeps the Task", async () => {
    const { undone, links, stillLive } = await run(
      ({ service, tasks, sql, report, connectionId, entityId }) =>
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
    expect(undone).toEqual({ undone: true });
    expect(links).toEqual([[ticketRef("1"), false]]);
    expect(stillLive).toBe(true);
  });

  it("has a real undo when every thing already links the Task: it clears the taken mark", async () => {
    const { joined, undone, links } = await run(
      ({ service, tasks, sql, report, connectionId, entityId }) =>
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
    expect(joined).toMatchObject({ created: false, added: 0, taken: 2 });
    expect(undone).toEqual({ undone: true });
    expect(links).toEqual([
      [ticketRef("1"), false],
      [ticketRef("2"), false],
    ]);
  });

  it("refuses to undo a join when a link no longer holds the time the call wrote", async () => {
    const { undone, links } = await run(({ service, tasks, sql, report, connectionId, entityId }) =>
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
        // Something else took the second link on again, later.
        yield* withTransaction(
          sql,
          sql`UPDATE task_entity_links SET taken_at = '2030-01-01T00:00:00.000Z'
              WHERE task_id = ${uuidFromString(earlier.id)} AND ref = ${ticketRef("2")}`,
        );
        const undone = yield* service.undoTakeOnTogether(joined);
        return { undone, links: yield* readLinks(sql, earlier.id) };
      }),
    );
    expect(undone.undone).toBe(false);
    expect(undone.reason).toContain("changed");
    expect(links).toEqual([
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

  it("refuses when a link it added was written again at another time, and changes nothing", async () => {
    const { refused, links } = await run((context) =>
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
    expect(refused.undone).toBe(false);
    expect(links).toEqual([
      [ticketRef("1"), true],
      [ticketRef("2"), true],
    ]);
  });

  it("refuses when a link it marked taken was marked again, and keeps the other marks", async () => {
    const { refused, links } = await run((context) =>
      Effect.gen(function* () {
        const { earlier, joined, sql } = yield* joinEarlierTask(context);
        yield* rewrite(sql, earlier.id, ticketRef("1"), { takenAt: "2030-01-01T00:00:00.000Z" });
        const refused = yield* context.service.undoTakeOnTogether(joined);
        return { refused, links: yield* readLinks(sql, earlier.id) };
      }),
    );
    expect(refused.undone).toBe(false);
    expect(links).toEqual([
      [ticketRef("1"), true],
      [ticketRef("2"), true],
    ]);
  });

  it("refuses when a link it added was removed", async () => {
    const refused = await run((context) =>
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
    expect(refused.undone).toBe(false);
    expect(refused.reason).toContain("changed");
  });

  it("answers a repeat of a successful undo with the same answer, and writes nothing the second time", async () => {
    const { first, second, links } = await run((context) =>
      Effect.gen(function* () {
        const { earlier, joined, sql } = yield* joinEarlierTask(context);
        const first = yield* context.service.undoTakeOnTogether(joined);
        // The links are taken on again by hand: a repeat must not undo them.
        yield* rewrite(sql, earlier.id, ticketRef("1"), { takenAt: "2031-01-01T00:00:00.000Z" });
        const second = yield* context.service.undoTakeOnTogether(joined);
        return { first, second, links: yield* readLinks(sql, earlier.id) };
      }),
    );
    expect(first).toEqual({ undone: true });
    expect(second).toEqual(first);
    expect(links).toEqual([[ticketRef("1"), true]]);
  });

  it("refuses an unknown record id with not_found, and a record that wrote nothing with a reason", async () => {
    const { unknown, empty } = await run((context) =>
      Effect.gen(function* () {
        const { ids, joined } = yield* joinEarlierTask(context);
        // The second call finds every link written and taken already.
        const again = yield* context.service.takeOnTogether({ ids: [...ids], title: "Unused" });
        expect(joined.recordId).not.toBe(again.recordId);
        return {
          unknown: yield* Effect.flip(
            context.service.undoTakeOnTogether({
              recordId: "0199e0e7-9999-7000-8000-000000000000",
            }),
          ),
          empty: yield* context.service.undoTakeOnTogether(again),
        };
      }),
    );
    expect(unknown).toMatchObject({ error: { code: "not_found" } });
    expect(empty.undone).toBe(false);
    expect(empty.reason).toContain("Nothing was written");
  });
});

describe("after a merge", () => {
  it("gives the survivor to a take-on, a read and the Inbox, and keeps the older link of a shared ref", async () => {
    const { before, after, taken, takenOther, inbox, links } = await run(
      ({ service, tasks, sql, report, connectionId, entityId }) =>
        Effect.gen(function* () {
          yield* report(connectionId, [buildObservation("1"), buildObservation("2")]);
          const one = yield* entityId(ticketRef("1"));
          const two = yield* entityId(ticketRef("2"));
          // The survivor is made first; the Task merged into it links both tickets, and links
          // ticket 1 earlier, so it is the active Task of both until the merge.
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
          return {
            before: { taskId: before, sourceId: source.id, survivorId: survivor.id },
            after: (yield* service.read(one)).taskId,
            taken: yield* service.takeOn(one),
            takenOther: yield* service.takeOn(two),
            inbox: (yield* readEverything(service)).things.map((card) => [card.ref, card.task?.id]),
            links: yield* sql<{ readonly following: number; readonly linked_at: string }>`
              SELECT following, linked_at FROM task_entity_links
              WHERE task_id = ${uuidFromString(survivor.id)} AND ref = ${ticketRef("1")}`,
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
    ]);
    expect(links).toEqual([{ following: 1, linked_at: "2020-01-01T00:00:00.000Z" }]);
  });

  it("refuses to undo a take-on whose Task was merged, and says why", async () => {
    const { outcome, survivorLive } = await run(
      ({ service, tasks, report, connectionId, entityId }) =>
        Effect.gen(function* () {
          yield* report(connectionId, [buildObservation("1")]);
          const id = yield* entityId(ticketRef("1"));
          const survivor = yield* tasks.create({ title: "Survivor", description: "" });
          const made = yield* service.takeOn(id);
          yield* tasks.merge(made.taskId, { intoTaskId: survivor.id });
          return {
            outcome: yield* service.undoTakeOn(id, made.taskId),
            survivorLive: (yield* tasks.read(survivor.id)).id === survivor.id,
          };
        }),
    );
    expect(outcome).toEqual({
      undone: false,
      reason: "The Task was merged into another Task, which now holds its work, so it stays.",
    });
    expect(survivorLive).toBe(true);
  });
});

describe("the summary of a Task that links an entity", () => {
  /** Takes ticket 1 on, then reports it again as `changed` says, and returns the summary's dirty revision before and after. */
  const reportAgain = (changed: Partial<FullEntityObservation>) =>
    run(({ service, report, connectionId, entityId, sql }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [buildObservation("1")]);
        const made = yield* service.takeOn(yield* entityId(ticketRef("1")));
        const readRevision = Effect.map(
          sql<{ readonly dirty_revision: number }>`
            SELECT dirty_revision FROM task_summaries WHERE task_id = ${uuidFromString(made.taskId)}`,
          (rows) => rows[0]?.dirty_revision,
        );
        const before = yield* readRevision;
        yield* report(connectionId, [buildObservation("1", changed)]);
        return { before, after: yield* readRevision };
      }),
    );

  it.each([
    ["its title", { title: "A new title" }],
    ["its status", { status: "doing" as const }],
    ["its lifecycle", { lifecycle: "completed" as const }],
  ])("is marked dirty when a poll changes %s", async (_name, changed) => {
    const { before, after } = await reportAgain(changed);
    expect(after).toBe(before! + 1);
  });

  it("is left alone when a poll changes nothing the summary reads", async () => {
    const same = await reportAgain({});
    const other = await reportAgain({
      concerns: [],
      sourceUpdatedAt: "2026-03-02T00:00:00.000Z",
    });
    expect(same.after).toBe(same.before);
    expect(other.after).toBe(other.before);
  });
});

describe("dismiss and restore", () => {
  it("takes the card off the Inbox, stamped with the user, and brings it back", async () => {
    const { before, dismissed, dismissedBy, restored } = await run(
      ({ service, sql, report, connectionId, entityId }) =>
        Effect.gen(function* () {
          yield* report(connectionId, [buildObservation("1")]);
          const id = yield* entityId(ticketRef("1"));
          const before = (yield* readEverything(service)).things.length;
          yield* service.dismiss({ ids: [id] });
          const rows = yield* sql<{ readonly dismissed_by: string }>`
            SELECT dismissed_by FROM external_entities WHERE id = ${uuidFromString(id)}`;
          const dismissed = yield* readEverything(service);
          yield* service.restore({ ids: [id] });
          return {
            before,
            dismissed: dismissed.things.length,
            dismissedBy: rows[0]?.dismissed_by,
            restored: (yield* readEverything(service)).things.length,
          };
        }),
    );
    expect({ before, dismissed, dismissedBy, restored }).toEqual({
      before: 1,
      dismissed: 0,
      dismissedBy: "user",
      restored: 1,
    });
  });

  it("fails NotFound for an unknown id, and refuses a session", async () => {
    const errors = await run(({ service, report, connectionId, entityId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [buildObservation("1")]);
        const id = yield* entityId(ticketRef("1"));
        return [
          yield* Effect.flip(service.dismiss({ ids: ["0199e0e7-9999-7000-8000-000000000000"] })),
          yield* Effect.flip(
            Effect.provideService(service.dismiss({ ids: [id] }), CurrentActor, A_SESSION),
          ),
          yield* Effect.flip(
            Effect.provideService(service.restore({ ids: [id] }), CurrentActor, A_SESSION),
          ),
        ];
      }),
    );
    expect(errors).toMatchObject([
      { error: { code: "not_found" } },
      { error: { code: "forbidden" } },
      { error: { code: "forbidden" } },
    ]);
  });
});

describe("search", () => {
  it("marks each result new, known or on Work, and reads it from the source", async () => {
    const reply = await run(({ script, service, report, connectionId, entityId }) =>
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
        return yield* service.search({ source: "acme", text: "ticket" });
      }),
    );
    expect(reply.outcome).toBe("results");
    expect(reply.results.map((result) => [result.identifier, result.standing])).toEqual([
      ["NEW", "new"],
      ["KNOWN", "known"],
      ["ONWORK", "on-work"],
    ]);
    expect(reply.results[0]).toMatchObject({ location: "github.com/acme/web", noun: "Ticket" });
    expect(reply.results[2]!.taskId).toBeDefined();
  });

  it("changes the source for a pasted link, and says when no plugin reads it", async () => {
    const { link, unknown } = await run(({ script, service, connectionId }) =>
      Effect.gen(function* () {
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
        return { link, unknown };
      }),
    );
    expect(link).toMatchObject({ source: "acme", outcome: "results" });
    expect(link.results[0]!.ref).toBe(ticketRef("7"));
    expect(unknown).toMatchObject({ outcome: "unknown-link", linkSources: ["acme"], results: [] });
  });

  it("returns a link no account can open without a title", async () => {
    const reply = await run(({ script, service }) =>
      Effect.gen(function* () {
        script.recognize = () => [
          { recognized: "ref", form: "url", ref: ticketRef("7"), kind: KIND },
        ];
        script.resolve = () => ({ missing: "inaccessible" });
        return yield* service.search({ source: "acme", text: "https://tracker.example/7" });
      }),
    );
    expect(reply.outcome).toBe("inaccessible");
    expect(reply.results).toEqual([
      { ref: ticketRef("7"), kind: KIND, noun: "Ticket", standing: "new" },
    ]);
  });

  it("needs the user, and says when the source is unavailable", async () => {
    const { refused, unavailable } = await run(({ script, service }) =>
      Effect.gen(function* () {
        script.search = () => ({
          observations: [],
          incomplete: false,
          outcome: "source-unavailable",
        });
        return {
          refused: yield* Effect.flip(
            Effect.provideService(
              service.search({ source: "acme", text: "ticket" }),
              CurrentActor,
              A_SESSION,
            ),
          ),
          unavailable: yield* service.search({ source: "acme", text: "ticket" }),
        };
      }),
    );
    expect(refused).toMatchObject({ error: { code: "forbidden" } });
    expect(unavailable.outcome).toBe("source-unavailable");
  });
});

describe("listSuggestions", () => {
  it("lists a thing once under a chosen context, names its other contexts, and skips what has a Task", async () => {
    const { listed, others, afterTake, places } = await run(
      ({ service, report, connectionId, entityId }) =>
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
          ]);
          const inPricing = yield* service.listSuggestions({ contextRef: projectRef("pricing") });
          const inCheckout = yield* service.listSuggestions({ contextRef: projectRef("checkout") });
          yield* service.takeOn(yield* entityId(ticketRef("only")));
          return {
            listed: inPricing.suggestions.map((s) => [s.ref, s.alsoIn]),
            others: inCheckout.suggestions.map((s) => s.ref),
            afterTake: (yield* service.listSuggestions({
              contextRef: projectRef("checkout"),
            })).suggestions.map((s) => s.ref),
            places: inPricing.places.map((p) => p.ref),
          };
        }),
    );
    expect(listed).toEqual([[ticketRef("both"), [projectRef("checkout")]]]);
    expect(places).toEqual([projectRef("checkout")]);
    expect(others).toEqual([ticketRef("both"), ticketRef("only")]);
    expect(afterTake).toEqual([ticketRef("both")]);
  });

  it("lists everything that concerns the user when no context is chosen, and fails NotFound for an unknown one", async () => {
    const { all, error } = await run(({ service, report, connectionId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [
          buildObservation("1"),
          buildObservation("2", { concerns: [] }),
        ]);
        return {
          all: (yield* service.listSuggestions({})).suggestions.map((s) => s.ref),
          error: yield* Effect.flip(service.listSuggestions({ contextRef: projectRef("nowhere") })),
        };
      }),
    );
    expect(all).toEqual([ticketRef("1")]);
    expect(error).toMatchObject({ error: { code: "not_found" } });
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

  it("ends no signal when the card is taken on, and the card keeps its signals", async () => {
    const found = await run(({ service, sql, report, connectionId, entityId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [buildObservation("1")]);
        const first = yield* raiseSignalOn(connectionId, ticketRef("1"), 1);
        const second = yield* raiseSignalOn(connectionId, ticketRef("1"), 2);
        yield* service.takeOn(yield* entityId(ticketRef("1")));
        const inbox = yield* readEverything(service);
        return {
          expected: [first, second],
          open: yield* listOpenSignalIds(sql),
          card: inbox.things.find((candidate) => candidate.ref === ticketRef("1")),
        };
      }),
    );
    expect(found.open).toEqual(found.expected);
    expect(found.card).toHaveProperty("openKinds");
  });

  it("ends no signal when the card is dismissed, and a new signal leaves it dismissed", async () => {
    const found = await run(({ service, sql, report, connectionId, entityId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [buildObservation("1")]);
        yield* raiseSignalOn(connectionId, ticketRef("1"), 1);
        yield* service.dismiss({ ids: [yield* entityId(ticketRef("1"))] });
        yield* raiseSignalOn(connectionId, ticketRef("1"), 2);
        const inbox = yield* readEverything(service);
        return { open: (yield* listOpenSignalIds(sql)).length, cards: inbox.things.length };
      }),
    );
    expect(found).toEqual({ open: 2, cards: 0 });
  });
});

describe("link and unlink", () => {
  const UNREAD = ticketRef("never-read");

  it("links to a ref nobody has read, as the user's claim, and the next refresh asks for it", async () => {
    const { claims, wanted } = await run(({ service, sql, report, connectionId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [buildObservation("1")]);
        yield* service.link({ fromRef: ticketRef("1"), toRefs: [UNREAD] });
        const claims = yield* sql<{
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
        return { claims, wanted };
      }),
    );

    expect(claims).toEqual([
      {
        from_ref: ticketRef("1"),
        to_ref: UNREAD,
        claim_type: "person",
        actor: "user",
        connection_id: null,
      },
    ]);
    expect(wanted).toContain(UNREAD);
  });

  it("writes no timeline row: a person's own link is not news from outside", async () => {
    const rows = await run(({ service, sql, report, connectionId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [buildObservation("1"), buildObservation("2")]);
        yield* service.link({ fromRef: ticketRef("1"), toRefs: [ticketRef("2")] });
        const timeline = yield* sql<{ readonly n: number }>`
          SELECT count(*) AS n FROM external_entity_timeline`;
        return timeline[0]!.n;
      }),
    );

    expect(rows).toBe(0);
  });

  it("writes one claim for a pair however often and from whichever side it is linked", async () => {
    const count = await run(({ service, sql, report, connectionId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [buildObservation("1"), buildObservation("2")]);
        const first = yield* service.link({ fromRef: ticketRef("1"), toRefs: [ticketRef("2")] });
        const again = yield* service.link({ fromRef: ticketRef("1"), toRefs: [ticketRef("2")] });
        const reversed = yield* service.link({ fromRef: ticketRef("2"), toRefs: [ticketRef("1")] });
        const rows = yield* sql<{ readonly n: number }>`
          SELECT count(*) AS n FROM external_entity_relation_claims`;
        return {
          count: rows[0]!.n,
          created: [first, again, reversed].map((r) => r.created.length),
        };
      }),
    );

    expect(count).toEqual({ count: 1, created: [1, 0, 0] });
  });

  it("removes only the person's claim, in either direction, and says what a source's claim leaves", async () => {
    const result = await run(({ service, sql, report, connectionId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [
          buildObservation("1", {
            relations: { complete: true, partOf: [], linked: [ticketRef("2")] },
          }),
          buildObservation("2"),
        ]);
        yield* service.link({ fromRef: ticketRef("2"), toRefs: [ticketRef("1")] });
        const removed = yield* service.unlink({
          fromRef: ticketRef("1"),
          toRefs: [ticketRef("2")],
        });
        const again = yield* service.unlink({ fromRef: ticketRef("1"), toRefs: [ticketRef("2")] });
        const left = yield* sql<{ readonly claim_type: string }>`
          SELECT claim_type FROM external_entity_relation_claims`;
        return { removed, again, left: left.map((row) => row.claim_type) };
      }),
    );

    expect(result.removed.results).toEqual([
      { toRef: ticketRef("2"), removed: true, remaining: "source" },
    ]);
    expect(result.again.results).toEqual([
      { toRef: ticketRef("2"), removed: false, remaining: "source" },
    ]);
    expect(result.left).toEqual(["source"]);
  });

  it("links a whole set in one call and says which claims it wrote, leaving out one already linked", async () => {
    const { first, second, rows } = await run(({ service, sql, report, connectionId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [
          buildObservation("1"),
          buildObservation("2"),
          buildObservation("3"),
        ]);
        const first = yield* service.link({ fromRef: ticketRef("1"), toRefs: [ticketRef("2")] });
        // Ticket 1 is linked already, from the other side.
        const second = yield* service.link({
          fromRef: ticketRef("2"),
          toRefs: [ticketRef("1"), ticketRef("3"), UNREAD],
        });
        const rows = yield* sql<{ readonly n: number }>`
          SELECT count(*) AS n FROM external_entity_relation_claims`;
        return { first, second, rows: rows[0]!.n };
      }),
    );
    expect(first.created).toEqual([ticketRef("2")]);
    expect(second.created).toEqual([ticketRef("3"), UNREAD]);
    expect(rows).toBe(3);
  });

  it("changes nothing when one target is bad, and when the first ref is unknown", async () => {
    const { errors, rows } = await run(({ service, sql, report, connectionId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [buildObservation("1"), buildObservation("2")]);
        const errors = [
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
        const rows = yield* sql<{ readonly n: number }>`
          SELECT count(*) AS n FROM external_entity_relation_claims`;
        return { errors, rows: rows[0]!.n };
      }),
    );
    expect(errors).toMatchObject([
      { error: { code: "invalid_state" } },
      { error: { code: "invalid_state" } },
      { error: { code: "invalid_state" } },
      { error: { code: "not_found" } },
    ]);
    expect(rows).toBe(0);
  });

  it("announces a set once: each changed thing is announced one time", async () => {
    const entityChanges = await run(({ service, report, connectionId, published }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [
          buildObservation("1"),
          buildObservation("2"),
          buildObservation("3"),
        ]);
        published.length = 0;
        yield* service.link({ fromRef: ticketRef("1"), toRefs: [ticketRef("2"), ticketRef("3")] });
        return published.filter(
          (change) => change._tag === "record" && change.topic === "externalEntity",
        );
      }),
    );
    expect(entityChanges).toHaveLength(3);
    expect(new Set(entityChanges.map((change) => (change as { id: string }).id)).size).toBe(3);
  });

  it("unlinks a set with one answer per pair, and a claim a source made remains", async () => {
    const { result, left } = await run(({ service, sql, report, connectionId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [
          buildObservation("1", {
            relations: { complete: true, partOf: [], linked: [ticketRef("2")] },
          }),
          buildObservation("2"),
          buildObservation("3"),
          buildObservation("4"),
        ]);
        yield* service.link({
          fromRef: ticketRef("1"),
          toRefs: [ticketRef("2"), ticketRef("3")],
        });
        const result = yield* service.unlink({
          fromRef: ticketRef("1"),
          toRefs: [ticketRef("3"), ticketRef("2"), ticketRef("4")],
        });
        const left = yield* sql<{ readonly claim_type: string }>`
          SELECT claim_type FROM external_entity_relation_claims`;
        return { result, left: left.map((row) => row.claim_type) };
      }),
    );
    expect(result.results).toEqual([
      { toRef: ticketRef("3"), removed: true },
      { toRef: ticketRef("2"), removed: true, remaining: "source" },
      { toRef: ticketRef("4"), removed: false },
    ]);
    expect(left).toEqual(["source"]);
  });

  it("refuses a session, a link to itself, and a ref that is not one; and a thing Hercule never saw", async () => {
    const errors = await run(({ service, report, connectionId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [buildObservation("1")]);
        const input = { fromRef: ticketRef("1"), toRefs: [UNREAD] };
        return [
          yield* Effect.flip(Effect.provideService(service.link(input), CurrentActor, A_SESSION)),
          yield* Effect.flip(Effect.provideService(service.unlink(input), CurrentActor, A_SESSION)),
          yield* Effect.flip(service.link({ fromRef: ticketRef("1"), toRefs: [ticketRef("1")] })),
          yield* Effect.flip(
            service.link({ fromRef: ticketRef("1"), toRefs: ["unresolved:url:https://x.test"] }),
          ),
          yield* Effect.flip(service.link({ fromRef: UNREAD, toRefs: [ticketRef("1")] })),
        ];
      }),
    );

    expect(errors).toMatchObject([
      { error: { code: "forbidden" } },
      { error: { code: "forbidden" } },
      { error: { code: "invalid_state" } },
      { error: { code: "invalid_state" } },
      { error: { code: "not_found" } },
    ]);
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
  it("gives cards of one kind and repository one offer set, and each card its own accounts", async () => {
    const result = await run(({ service, sql, report, connectionId, insertAccount, entityId }) =>
      Effect.gen(function* () {
        const second = yield* insertAccount("acme-2");
        yield* report(connectionId, [buildObservation("1"), buildObservation("2")]);
        yield* report(second, [buildObservation("1")]);
        const review = yield* insertWorkflow(sql, "Review");
        yield* insertWorkflow(sql, "Disabled", { enabled: false });
        yield* insertWorkflow(sql, "Invalid", { invalid: true });
        yield* insertWorkflow(sql, "Other kind", { kinds: ["acme/epic"] });
        const inbox = yield* readEverything(service);
        const detail = yield* service.read(yield* entityId(ticketRef("1")));
        return { review, inbox, detail, second };
      }),
    );
    const [first, other] = result.inbox.things;
    expect(first!.offerSetId).toBe(other!.offerSetId);
    expect(result.inbox.offerSets).toEqual({
      [first!.offerSetId]: [
        {
          workflowId: result.review,
          name: "Review",
          answers: [],
          connectionInputName: "account",
        },
      ],
    });
    expect(first!.actingConnections.map((account) => account.label)).toEqual(["acme-1", "acme-2"]);
    expect(other!.actingConnections.map((account) => account.label)).toEqual(["acme-1"]);
    expect(result.detail.offers).toEqual(result.inbox.offerSets[first!.offerSetId]);
    expect(result.detail.actingConnections).toEqual(first!.actingConnections);
  });

  it("splits offer sets by the repository the work lands in, and a fork compares its target", async () => {
    const result = await run(({ service, sql, report, connectionId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [
          buildObservation("web", { repository: { target: { remote: WEB } } }),
          buildObservation("api", { repository: { target: { remote: API } } }),
          buildObservation("fork", {
            repository: {
              target: { remote: WEB },
              head: { remote: "github.com/someone/web", branch: "fix" },
            },
          }),
        ]);
        const webOnly = yield* insertWorkflow(sql, "Web only", {
          workspace: { kind: "primary", resourceId: yield* insertRepo(sql, WEB) },
        });
        const inbox = yield* readEverything(service);
        const setOf = (key: string) =>
          inbox.things.find((card) => card.ref === ticketRef(key))!.offerSetId;
        return { webOnly, inbox, setOf };
      }),
    );
    const { inbox, setOf } = result;
    expect(setOf("web")).toBe(setOf("fork"));
    expect(setOf("api")).not.toBe(setOf("web"));
    expect(inbox.offerSets[setOf("web")]![0]!.unavailable).toBeUndefined();
    expect(inbox.offerSets[setOf("api")]![0]!.unavailable).toEqual({
      reason: "repository",
      message: "Web only works on acme/web only",
    });
  });

  it("offers a workflow with a fixed repository on a kind that has none", async () => {
    const offers = await run(({ service, sql, report, connectionId, entityId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [buildObservation("1")]);
        yield* insertWorkflow(sql, "Web only", {
          workspace: { kind: "primary", resourceId: yield* insertRepo(sql, WEB) },
        });
        return (yield* service.read(yield* entityId(ticketRef("1")))).offers;
      }),
    );
    expect(offers.map((offer) => offer.unavailable)).toEqual([undefined]);
  });

  it("offers a workflow whose workspace names only a folder on a thing with a repository", async () => {
    const offers = await run(({ service, sql, report, connectionId, entityId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [
          buildObservation("1", { repository: { target: { remote: API } } }),
        ]);
        const folder = uuidToString(mintUuid());
        const at = new Date().toISOString();
        yield* withTransaction(
          sql,
          sql`INSERT INTO resources (id, kind, workspace_include, created_at, updated_at)
              VALUES (${uuidFromString(folder)}, 'folder', 0, ${at}, ${at})`,
        );
        yield* insertWorkflow(sql, "Notes", { workspace: { kind: "primary", resourceId: folder } });
        return (yield* service.read(yield* entityId(ticketRef("1")))).offers;
      }),
    );
    expect(offers.map((offer) => offer.unavailable)).toEqual([undefined]);
  });

  it("says no account can act when the only Connection is disabled", async () => {
    const detail = await run(({ service, sql, report, connectionId, entityId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [buildObservation("1")]);
        yield* insertWorkflow(sql, "Review");
        yield* withTransaction(sql, sql`UPDATE connections SET status = 'disabled'`);
        return yield* service.read(yield* entityId(ticketRef("1")));
      }),
    );
    expect(detail.actingConnections).toEqual([]);
    expect(detail.offers.map((offer) => offer.unavailable)).toEqual([
      { reason: "no-account", message: "No connected account can act on this" },
    ]);
  });

  it("cuts the accounts of a card to the bound, while the handoff still sees every account", async () => {
    const result = await run(({ service, sql, report, connectionId, insertAccount, entityId }) =>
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
    expect(result.detail.actingConnections).toHaveLength(MAX_ACTING_CONNECTIONS);
    expect(result.cutOff).toHaveLength(1);
    expect(result.chosen).toMatchObject({
      _tag: "Accepted",
      offer: result.detail.offers[0],
      connection: { id: result.cutOff[0] },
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

  it("names each workflow with a live run on the card's Task once, newest run first, and no finished one", async () => {
    const cards = await run(({ service, sql, report, connectionId, entityId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [
          buildObservation("1"),
          buildObservation("2"),
          buildObservation("3"),
        ]);
        const taken = yield* service.takeOn(yield* entityId(ticketRef("1")));
        const finishedOnly = yield* service.takeOn(yield* entityId(ticketRef("2")));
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
        const inbox = yield* readEverything(service);
        return {
          ids: { review, plan },
          things: inbox.things.map((card) => [card.ref, card.liveWorkflows] as const),
        };
      }),
    );
    expect(cards.things).toEqual([
      [
        ticketRef("1"),
        [
          { workflowId: cards.ids.review, name: "Review" },
          { workflowId: cards.ids.plan, name: "Plan" },
        ],
      ],
      [ticketRef("2"), []],
      [ticketRef("3"), []],
    ]);
  });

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

  it("counts the working Threads of each card's Task, and no idle or ended one", async () => {
    const tasks = await run(({ service, sql, report, connectionId, entityId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [
          buildObservation("1"),
          buildObservation("2"),
          buildObservation("3"),
        ]);
        const busy = yield* service.takeOn(yield* entityId(ticketRef("1")));
        const quiet = yield* service.takeOn(yield* entityId(ticketRef("2")));
        yield* insertThread(sql, { taskId: busy.taskId, status: "busy" });
        yield* insertThread(sql, { taskId: busy.taskId, status: "queued" });
        yield* insertThread(sql, { taskId: busy.taskId, status: "idle" });
        yield* insertThread(sql, { taskId: quiet.taskId, status: "idle" });
        yield* insertThread(sql, { taskId: quiet.taskId, status: "exited" });
        const inbox = yield* readEverything(service);
        return {
          ids: { busy: busy.taskId, quiet: quiet.taskId },
          things: inbox.things.map(
            (card) => [card.ref, card.task?.id, card.task?.workingThreadCount] as const,
          ),
        };
      }),
    );
    expect(tasks.things).toEqual([
      [ticketRef("1"), tasks.ids.busy, 2],
      [ticketRef("2"), tasks.ids.quiet, 0],
      [ticketRef("3"), undefined, undefined],
    ]);
  });

  it("cuts the workflows of a card to the bound, keeping the newest runs", async () => {
    const live = await run(({ service, sql, report, connectionId, entityId }) =>
      Effect.gen(function* () {
        yield* report(connectionId, [buildObservation("1")]);
        const taken = yield* service.takeOn(yield* entityId(ticketRef("1")));
        for (let index = 1; index <= MAX_LIVE_WORKFLOWS + 1; index++) {
          const name = `Workflow ${String(index)}`;
          yield* insertRun(sql, {
            taskId: taken.taskId,
            workflowId: yield* insertWorkflow(sql, name),
            name,
            status: "running",
            minute: index,
          });
        }
        return (yield* readEverything(service)).things[0]!.liveWorkflows;
      }),
    );
    expect(live.map((workflow) => workflow.name)).toEqual(
      Array.from(
        { length: MAX_LIVE_WORKFLOWS },
        (_, index) => `Workflow ${String(MAX_LIVE_WORKFLOWS + 1 - index)}`,
      ),
    );
  });
});

describe("the prompt context of things", () => {
  const MISSING_ID = "0199f0b7-0000-7000-8000-00000000dead";

  /** Reports the tickets, makes each live Task-free thing show on the Inbox, and returns their ids. */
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

  /** Writes the block of the things, as a prompt with no words has it. */
  const writeBlock = (input: PromptContextInput): string => appendPromptContext("", input);

  it("reads a group label only when the things are exactly one linked group of the Inbox", async () => {
    const labels = await run((arranged) =>
      Effect.gen(function* () {
        const { service } = arranged;
        const ids = yield* arrangeTickets(arranged, ["1", "2", "3", "4"]);
        yield* service.link({ fromRef: ticketRef("1"), toRefs: [ticketRef("2")] });
        yield* service.link({ fromRef: ticketRef("2"), toRefs: [ticketRef("3")] });
        return {
          group: yield* service.readGroupLabelRef([ids[2]!, ids[0]!, ids[1]!]),
          subset: yield* service.readGroupLabelRef([ids[0]!, ids[1]!]),
          superset: yield* service.readGroupLabelRef(ids),
          unlinked: yield* service.readGroupLabelRef([ids[0]!, ids[3]!]),
          one: yield* service.readGroupLabelRef([ids[0]!]),
        };
      }),
    );
    expect(labels.group).toBe(ticketRef("1"));
    expect(labels.subset).toBeUndefined();
    expect(labels.superset).toBeUndefined();
    expect(labels.unlinked).toBeUndefined();
    expect(labels.one).toBeUndefined();
  });

  it("writes each thing with its ref, title, status label, declared fields and id, and what they share", async () => {
    const block = await run((arranged) =>
      Effect.gen(function* () {
        const { service, sql } = arranged;
        const ids = yield* arrangeTickets(arranged, ["1", "2"]);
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
        return writeBlock(yield* service.buildPromptContext(ids, undefined));
      }),
    );
    const [first, second] = [ticketRef("1"), ticketRef("2")];
    expect(block.split("\n")).toEqual([
      "From your selection (2 things)",
      expect.stringMatching(
        new RegExp(
          `^1\\. ${first} · “Ticket 1” · In progress · Team Storefront, Size 3 · [0-9a-f-]{36}$`,
        ),
      ),
      expect.stringMatching(
        new RegExp(`^2\\. ${second} · “Ticket 2” · Todo · Team Storefront · [0-9a-f-]{36}$`),
      ),
      "They share: Team Storefront",
      "Read any of them in full: hercule entity read <id>",
    ]);
  });

  it("gives a place no Connection can read only its ref and id, and a full record that lost access, or a readable partial record, what its rows hold", async () => {
    const block = await run((arranged) =>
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
    const [, lostAccess, partial, place] = block.split("\n");
    expect(lostAccess).toMatch(
      new RegExp(`^1\\. ${ticketRef("1")} · “Ticket 1” · Todo · [0-9a-f-]{36}$`),
    );
    expect(partial).toMatch(new RegExp(`^2\\. ${ticketRef("2")} · “Ticket 2” · [0-9a-f-]{36}$`));
    expect(place).toMatch(new RegExp(`^3\\. ${ticketRef("3")} · [0-9a-f-]{36}$`));
  });

  it("writes the label from the label thing's record at the time of the write, so access lost after the groups were read locks it", async () => {
    const block = await run((arranged) =>
      Effect.gen(function* () {
        const { service, sql } = arranged;
        const ids = yield* arrangeTickets(arranged, ["1", "2"]);
        yield* service.link({ fromRef: ticketRef("1"), toRefs: [ticketRef("2")] });
        const labelRef = yield* service.readGroupLabelRef(ids);
        // The label thing becomes a place nobody can read after the groups were decided.
        yield* withTransaction(
          sql,
          Effect.gen(function* () {
            yield* sql`UPDATE external_entities SET pace = 'context' WHERE ref = ${ticketRef("1")}`;
            yield* sql`UPDATE external_entity_observations SET access = 'inaccessible'
                       WHERE ref = ${ticketRef("1")}`;
          }),
        );
        return writeBlock(yield* service.buildPromptContext(ids, labelRef));
      }),
    );
    const [firstLine] = block.split("\n");
    expect(firstLine).toBe("From your linked group “A ticket you cannot open” (2 things)");
    expect(block).not.toContain("Ticket 1");
  });

  it("fails with not_found naming each unknown id, and with forbidden naming the missing grant of task.read and signal.read", async () => {
    const result = await run((arranged) =>
      Effect.gen(function* () {
        const { service } = arranged;
        const [id] = yield* arrangeTickets(arranged, ["1"]);
        const withoutGrant = {
          ...A_SESSION,
          grants: ["task.update"],
        } as unknown as Actor;
        const withoutSignalQuery = {
          ...A_SESSION,
          grants: ["task.read"],
        } as unknown as Actor;
        return {
          build: yield* Effect.flip(service.buildPromptContext([id!, MISSING_ID], undefined)),
          labelRef: yield* Effect.flip(service.readGroupLabelRef([MISSING_ID, id!])),
          refused: yield* Effect.flip(
            Effect.provideService(
              service.buildPromptContext([id!], undefined),
              CurrentActor,
              withoutGrant,
            ),
          ),
          labelRefWithoutSignalQuery: yield* Effect.flip(
            Effect.provideService(
              service.readGroupLabelRef([id!]),
              CurrentActor,
              withoutSignalQuery,
            ),
          ),
        };
      }),
    );
    expect(result.build).toMatchObject({ error: { code: "not_found" } });
    expect(JSON.stringify(result.build)).toContain(MISSING_ID);
    expect(JSON.stringify(result.labelRef)).toContain(MISSING_ID);
    expect(result.refused).toMatchObject({
      error: { code: "forbidden", details: { grant: "task.read" } },
    });
    expect(result.labelRefWithoutSignalQuery).toMatchObject({
      error: { code: "forbidden", details: { grant: "signal.read" } },
    });
  });
});

describe("readCards", () => {
  const MISSING_ID = "0199f0b7-0000-7000-8000-00000000dead";

  it("returns a card for each thing in the order asked, leaves out an id that names nothing, and draws the face", async () => {
    const cards = await run((arranged) =>
      Effect.gen(function* () {
        const { service, sql, report, connectionId, entityId } = arranged;
        yield* report(connectionId, [buildObservation("1"), buildObservation("2")]);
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
        const first = yield* entityId(ticketRef("1"));
        const second = yield* entityId(ticketRef("2"));
        return (yield* service.readCards({ ids: [second, MISSING_ID, first] })).cards;
      }),
    );
    expect(cards.map((card) => card.ref)).toEqual([ticketRef("2"), ticketRef("1")]);
    expect(cards[1]).toMatchObject({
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
    expect(cards[0]!.face).toEqual({});
  });

  it("gives a place no Connection can read only its id, ref, kind and noun, and a full record that lost access, or a readable partial record, what its rows hold", async () => {
    const cards = await run((arranged) =>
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
        return (yield* service.readCards({ ids })).cards;
      }),
    );
    expect(cards[0]).toMatchObject({
      restricted: false,
      title: "Ticket 1",
      card: "compact",
      access: "inaccessible",
      face: {},
    });
    expect(cards[1]).toMatchObject({ restricted: false, title: "Ticket 2", access: "ok" });
    expect(Object.keys(cards[2]!).sort()).toEqual(
      ["face", "id", "kind", "noun", "ref", "restricted"].sort(),
    );
    expect(cards[2]).toMatchObject({ face: null, restricted: true, noun: "Ticket" });
  });

  it("needs only task.read, and refuses without it naming the grant", async () => {
    const result = await run((arranged) =>
      Effect.gen(function* () {
        const { service, report, connectionId, entityId } = arranged;
        yield* report(connectionId, [buildObservation("1")]);
        const id = yield* entityId(ticketRef("1"));
        const only = (grants: ReadonlyArray<string>) =>
          Effect.provideService(service.readCards({ ids: [id] }), CurrentActor, {
            ...A_SESSION,
            grants,
          } as unknown as Actor);
        return { allowed: yield* only(["task.read"]), refused: yield* Effect.flip(only([])) };
      }),
    );
    expect(result.allowed.cards).toHaveLength(1);
    expect(result.refused).toMatchObject({
      error: { code: "forbidden", details: { grant: "task.read" } },
    });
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

  it("lists the full work records in link order, then by ref, and leaves out places, partial records and refs with no record", async () => {
    const items = await run((arranged) =>
      Effect.gen(function* () {
        const { service, report, connectionId, reportPartial } = arranged;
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
        return (yield* service.listForTask(taskId)).items;
      }),
    );

    expect(items.map((item) => item.ref)).toEqual([ticketRef("3"), ticketRef("1"), ticketRef("2")]);
    expect(items[1]).toEqual({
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
  });

  it("keeps a record that lost access, and says so in its access", async () => {
    const items = await run((arranged) =>
      Effect.gen(function* () {
        const { service, sql, report, connectionId } = arranged;
        yield* report(connectionId, [buildObservation("1")]);
        yield* withTransaction(
          sql,
          sql`UPDATE external_entity_observations SET access = 'inaccessible'`,
        );
        return (yield* service.listForTask(
          yield* linkTask(arranged, [[ticketRef("1"), "2026-03-01T00:00:00.000Z"]]),
        )).items;
      }),
    );

    expect(items).toMatchObject([{ ref: ticketRef("1"), access: "inaccessible" }]);
  });

  it("lists at most 64, the first ones linked, and places never take a slot", async () => {
    const items = await run((arranged) =>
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

    expect(items.map((item) => item.ref)).toEqual(
      Array.from({ length: 64 }, (_, index) => ticketRef(String(index).padStart(2, "0"))),
    );
  });

  it("says nothing of a kind whose plugin is not active: no lasting, and no change review", async () => {
    const items = await run((arranged) =>
      Effect.gen(function* () {
        const { service, sql, report, connectionId } = arranged;
        yield* report(connectionId, [buildObservation("1")]);
        // A record whose kind no active plugin declares, as one of a plugin
        // that was turned off keeps.
        yield* withTransaction(sql, sql`UPDATE external_entities SET kind = 'gone/ticket'`);
        return (yield* service.listForTask(
          yield* linkTask(arranged, [[ticketRef("1"), "2026-03-01T00:00:00.000Z"]]),
        )).items;
      }),
    );

    expect(items).toHaveLength(1);
    expect(items[0]!.kind).toBe("gone/ticket");
    expect(items[0]!.hasChangeReview).toBe(false);
    expect(items[0]).not.toHaveProperty("lasting");
  });

  it("reads the Task a merged id was merged into, and fails not_found for an unknown Task", async () => {
    const result = await run((arranged) =>
      Effect.gen(function* () {
        const { service, sql, tasks, report, connectionId } = arranged;
        yield* report(connectionId, [buildObservation("1")]);
        const survivor = yield* linkTask(arranged, [[ticketRef("1"), "2026-03-01T00:00:00.000Z"]]);
        const merged = (yield* tasks.create({ title: "A duplicate", description: "" })).id;
        yield* withTransaction(
          sql,
          sql`UPDATE tasks SET merged_into_id = ${uuidFromString(survivor)}
              WHERE id = ${uuidFromString(merged)}`,
        );
        return {
          viaMerged: (yield* service.listForTask(merged)).items.map((item) => item.ref),
          missing: yield* Effect.flip(service.listForTask(MISSING_TASK)),
        };
      }),
    );

    expect(result.viaMerged).toEqual([ticketRef("1")]);
    expect(result.missing).toMatchObject({ error: { code: "not_found" } });
  });

  it("needs only task.read, so a session may call it, and refuses without it naming the grant", async () => {
    const result = await run((arranged) =>
      Effect.gen(function* () {
        const { service, report, connectionId } = arranged;
        yield* report(connectionId, [buildObservation("1")]);
        const taskId = yield* linkTask(arranged, [[ticketRef("1"), "2026-03-01T00:00:00.000Z"]]);
        const only = (grants: ReadonlyArray<string>) =>
          Effect.provideService(service.listForTask(taskId), CurrentActor, {
            ...A_SESSION,
            grants,
          } as unknown as Actor);
        return { allowed: yield* only(["task.read"]), refused: yield* Effect.flip(only([])) };
      }),
    );

    expect(result.allowed.items).toHaveLength(1);
    expect(result.refused).toMatchObject({
      error: { code: "forbidden", details: { grant: "task.read" } },
    });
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
