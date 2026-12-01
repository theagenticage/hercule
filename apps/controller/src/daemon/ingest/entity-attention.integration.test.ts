/**
 * Tests Entity Attention on real rows, the real Task service and the real
 * Entity Observations port, with a fake of the plugins' lookups that answers
 * every read with a newer title:
 *
 * - what each kind of screen reads again: an entity, a finished Task, and an
 *   archived Thread with an unlinked branch;
 * - that a ref read less than 30 seconds ago, or still being read, is not
 *   read again, and that nothing is read once reports stop;
 * - that an unknown id reads nothing, and that a session may not report.
 */
import { describe, expect, it } from "vitest";
import { Deferred, Effect, Exit, Fiber, Layer, Semaphore } from "effect";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/sql/SqlClient";
import type { AttentionTarget } from "@hercule/contract";
import type { EntityObservation, QualifiedEntityKindDeclaration } from "@hercule/plugin-host";
import { CurrentActor, type Actor } from "../../actor";
import { mintUuid, uuidFromString, uuidToString, withTransaction } from "../../db";
import { EntityLookups, PluginHost, type RefreshRequest } from "../../plugins";
import { PromotionState } from "../../promotion";
import type { TaskService } from "../../tasks";
import {
  arrange,
  arrangeConnection,
  CONNECTION,
  createTaskLinking,
  declareKinds,
  PLUGIN,
  PULL_REQUEST,
  PULL_REQUEST_PREFIX,
  pr,
  TaskTestLayer,
  USER,
} from "../../tasks/testing";
import { EntityAttention, EntityAttentionLayer } from "./entity-attention";
import { EntityObservationsLayer } from "./entity-observations";

const REMOTE = "github.com/northwind/web";
const AT = "2026-11-01T00:00:00.000Z";

const PULL_REQUEST_KIND: QualifiedEntityKindDeclaration = {
  word: PULL_REQUEST,
  noun: "Pull request",
  refPrefix: PULL_REQUEST_PREFIX,
  pace: "fast",
  patience: 24,
  identifier: "#{key}",
  person: null,
  owner: null,
  status: null,
  facts: [],
  reasons: {},
};

/** Builds the observation of pull request `number`, with `title`, on `branch` when one is given. */
const pullRequest = (number: number, title: string, branch?: string): EntityObservation => ({
  kind: "pull-request",
  ref: pr(number),
  title,
  url: `https://northwind.example/pull/${String(number)}`,
  lifecycle: "open",
  fields: { key: String(number) },
  concerns: [],
  sourceCreatedAt: AT,
  sourceUpdatedAt: AT,
  repository: {
    target: { remote: REMOTE },
    ...(branch === undefined ? {} : { head: { remote: REMOTE, branch } }),
  },
});

/** The fake lookups: every request `refresh` got, and the pull request each branch has. */
interface FakeLookups {
  readonly requests: Array<RefreshRequest>;
  readonly branchPullRequests: Map<string, number>;
  /** When set, each `refresh` waits for it, so a test can hold a read open. */
  gate: Deferred.Deferred<void> | undefined;
  /** The plugin's current activation, or undefined while it is not running. */
  activation: number | undefined;
  /** The host's lifecycle gate, which `plugin.disable` holds while it stops a plugin. */
  readonly lifecycle: Semaphore.Semaphore;
  /** How many writes passed the promotion gate. */
  gatedWrites: number;
}

/** Builds lookups whose `refresh` answers each ref, and each branch it knows, with a pull request titled `Read <n>`. */
const buildFakeLookups = (fake: FakeLookups): EntityLookups["Service"] => ({
  recognize: () => Effect.succeed([]),
  listLinkSources: () => Effect.succeed([PLUGIN]),
  search: () => Effect.die("not used"),
  resolve: () => Effect.die("not used"),
  readBlocks: () => Effect.die("not used"),
  refresh: (request) =>
    Effect.gen(function* () {
      fake.requests.push(request);
      // The activation the read begins under, as the real lookups capture it.
      const activation = fake.activation;
      if (activation === undefined) return [];
      if (fake.gate !== undefined) yield* Deferred.await(fake.gate);
      const title = `Read ${String(fake.requests.length)}`;
      const observations = [
        ...request.refs.map(({ ref }) =>
          pullRequest(Number(ref.slice(PULL_REQUEST_PREFIX.length)), title),
        ),
        ...request.branches.flatMap(({ branch }) => {
          const number = fake.branchPullRequests.get(branch);
          return number === undefined ? [] : [pullRequest(number, title, branch)];
        }),
      ];
      return [
        {
          reporter: { connectionId: CONNECTION, pluginId: PLUGIN, kinds: [PULL_REQUEST_KIND] },
          observations,
          activation,
        },
      ];
    }),
});

type TestServices = EntityAttention | TaskService | SqlClient.SqlClient;

/** Runs `body` on a fresh database that holds the northwind plugin, its kinds and a Connection. */
const run = <A>(body: (fake: FakeLookups) => Effect.Effect<A, unknown, TestServices>) => {
  const fake: FakeLookups = {
    requests: [],
    branchPullRequests: new Map(),
    gate: undefined,
    activation: 1,
    gatedWrites: 0,
    lifecycle: Semaphore.makeUnsafe(1),
  };
  const host = {
    readActivation: () => Effect.sync(() => fake.activation),
    serialized: <A, E, R>(move: Effect.Effect<A, E, R>) => fake.lifecycle.withPermits(1)(move),
  };
  const promotion = {
    whenServing: <A, E, R>(work: Effect.Effect<A, E, R>) =>
      Effect.suspend(() => {
        fake.gatedWrites += 1;
        return work;
      }),
  };
  const layer = EntityAttentionLayer.pipe(
    Layer.provide(Layer.succeed(EntityLookups, buildFakeLookups(fake))),
    Layer.provide(Layer.succeed(PluginHost, host as unknown as PluginHost["Service"])),
    Layer.provide(Layer.succeed(PromotionState, promotion as unknown as PromotionState["Service"])),
    Layer.provide(EntityObservationsLayer),
    Layer.provideMerge(TaskTestLayer),
  );
  return Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(AT));
      yield* arrangeConnection;
      yield* declareKinds;
      return yield* body(fake);
    }).pipe(
      Effect.provideService(CurrentActor, USER),
      Effect.provide(layer),
      Effect.provide(TestClock.layer()),
      Effect.orDie,
    ),
  );
};

/** Reports attention to `target`, as the user. */
const report = (target: AttentionTarget) =>
  Effect.flatMap(EntityAttention, (attention) => attention.reportAttention(target));

/** Returns the stored title of `ref`, or undefined when no record holds it. */
const readTitle = (ref: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* sql<{ readonly title: string }>`
      SELECT title FROM external_entities WHERE ref = ${ref}`;
    return row?.title;
  });

/** Waits until the stored title of `ref` is `title`: the background read stored it. */
const awaitTitle = (ref: string, title: string) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 1000; attempt++) {
      if ((yield* readTitle(ref)) === title) return;
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 1)));
    }
    return yield* Effect.die(`${ref} never got the title ${title}`);
  });

/** Returns the refs the Task `taskId` links, sorted. */
const readLinks = (taskId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly ref: string }>`
      SELECT ref FROM task_entity_links WHERE task_id = ${uuidFromString(taskId)} ORDER BY ref`;
    return rows.map(({ ref }) => ref);
  });

/**
 * Writes a Thread in an ephemeral workspace whose checkout is on `branch` of
 * `REMOTE`, a branch the remote has, and returns the Thread's id.
 */
const arrangeThread = (input: {
  readonly taskId: string | null;
  readonly branch: string;
  readonly archived: boolean;
  /** Writes the session of a run step instead of a Thread. */
  readonly runStep?: boolean;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const resource = mintUuid();
    const runner = mintUuid();
    const workspace = mintUuid();
    const session = mintUuid();
    yield* withTransaction(
      sql,
      Effect.gen(function* () {
        yield* sql`INSERT INTO resources (id, kind, remote, canonical_remote, workspace_include,
                                          created_at, updated_at)
                   VALUES (${resource}, 'repo', ${`https://${REMOTE}`}, ${REMOTE}, 1, ${AT}, ${AT})`;
        yield* sql`INSERT INTO runners (id, name, connectivity, lifecycle, reserved, labels,
                                        credential_hash, created_at, updated_at)
                   VALUES (${runner}, ${uuidToString(runner)}, 'online', 'active', 0, '[]',
                           ${uuidToString(runner)}, ${AT}, ${AT})`;
        yield* sql`INSERT INTO workspaces (id, runner_id, kind, status, created_at)
                   VALUES (${workspace}, ${runner}, 'ephemeral', 'ready', ${AT})`;
        yield* sql`INSERT INTO checkouts (id, workspace_id, resource_id, form, branch, branches,
                                          default_branch, remote_branches, position, created_at)
                   VALUES (${mintUuid()}, ${workspace}, ${resource}, 'clone', ${input.branch}, '[]',
                           'main', ${JSON.stringify([input.branch])}, 0, ${AT})`;
        yield* sql`INSERT INTO sessions (id, permission_profile_id, provider_account_id, runner_id,
                                         requested_access_mode, access_mode, spec, title, status,
                                         created_at, last_activity_at, task_id, workspace_id,
                                         archived_at, archived_by, agent_id, run_id)
                   VALUES (${session}, ${mintUuid()}, ${mintUuid()}, ${runner}, 'default', 'default',
                           '{}', 'thread', 'idle', ${AT}, ${AT},
                           ${input.taskId === null ? null : uuidFromString(input.taskId)},
                           ${workspace}, ${input.archived ? AT : null},
                           ${input.archived ? "user" : null},
                           ${input.runStep === true ? mintUuid() : null},
                           ${input.runStep === true ? mintUuid() : null})`;
      }),
    );
    return uuidToString(session);
  });

describe("what a screen in view reads again", () => {
  it("reads an entity through the Connection that observed it, and stores the newer read", async () => {
    const { requests, title } = await run((fake) =>
      Effect.gen(function* () {
        yield* arrange({ ref: pr(1) });
        const sql = yield* SqlClient.SqlClient;
        const [entity] = yield* sql<{ readonly id: Uint8Array }>`
          SELECT id FROM external_entities WHERE ref = ${pr(1)}`;

        const answer = yield* report({ kind: "entity", id: uuidToString(entity!.id) });
        yield* awaitTitle(pr(1), "Read 1");

        return { answer, requests: fake.requests, title: yield* readTitle(pr(1)) };
      }),
    );

    expect(requests).toEqual([{ refs: [{ ref: pr(1), observedBy: [CONNECTION] }], branches: [] }]);
    expect(title).toBe("Read 1");
  });

  it("reads a finished Task's links, which background polls skip", async () => {
    const requests = await run((fake) =>
      Effect.gen(function* () {
        yield* arrange({ ref: pr(1) });
        const task = yield* createTaskLinking("Slots", pr(1));
        const sql = yield* SqlClient.SqlClient;
        yield* withTransaction(
          sql,
          sql`UPDATE tasks SET stage = 'done' WHERE id = ${uuidFromString(task.id)}`,
        );

        yield* report({ kind: "task", id: task.id });
        yield* awaitTitle(pr(1), "Read 1");
        return fake.requests;
      }),
    );

    expect(requests.map(({ refs }) => refs.map(({ ref }) => ref))).toEqual([[pr(1)]]);
  });

  it("reads an archived Thread's Task links and its unlinked branch, and links the pull request found on it", async () => {
    const { requests, links } = await run((fake) =>
      Effect.gen(function* () {
        yield* arrange({ ref: pr(1) });
        const task = yield* createTaskLinking("Slots", pr(1));
        const thread = yield* arrangeThread({
          taskId: task.id,
          branch: "feature/slots",
          archived: true,
        });
        fake.branchPullRequests.set("feature/slots", 2);

        yield* report({ kind: "thread", id: thread });
        yield* awaitTitle(pr(2), "Read 1");
        return { requests: fake.requests, links: yield* readLinks(task.id) };
      }),
    );

    expect(requests).toEqual([
      {
        refs: [{ ref: pr(1), observedBy: [CONNECTION] }],
        branches: [{ remote: REMOTE, branch: "feature/slots", connectionId: null }],
      },
    ]);
    expect(links).toEqual([pr(1), pr(2)]);
  });

  it("reads the branch of a Thread with no Task", async () => {
    const requests = await run((fake) =>
      Effect.gen(function* () {
        const thread = yield* arrangeThread({ taskId: null, branch: "spike", archived: false });
        fake.branchPullRequests.set("spike", 3);

        yield* report({ kind: "thread", id: thread });
        yield* awaitTitle(pr(3), "Read 1");
        return fake.requests;
      }),
    );

    expect(requests).toEqual([
      { refs: [], branches: [{ remote: REMOTE, branch: "spike", connectionId: null }] },
    ]);
  });

  it("leaves out a branch whose pull request the Task links already", async () => {
    const requests = await run((fake) =>
      Effect.gen(function* () {
        yield* arrange({ ref: pr(1) });
        const task = yield* createTaskLinking("Slots", pr(1));
        const sql = yield* SqlClient.SqlClient;
        yield* withTransaction(
          sql,
          sql`UPDATE external_entities
              SET repository = ${JSON.stringify({ head: { remote: REMOTE, branch: "feature/slots" } })}
              WHERE ref = ${pr(1)}`,
        );
        yield* arrangeThread({ taskId: task.id, branch: "feature/slots", archived: false });

        yield* report({ kind: "task", id: task.id });
        yield* awaitTitle(pr(1), "Read 1");
        return fake.requests;
      }),
    );

    expect(requests.map(({ branches }) => branches)).toEqual([[]]);
  });

  it("reads the Task a merged Task was merged into", async () => {
    const requests = await run((fake) =>
      Effect.gen(function* () {
        yield* arrange({ ref: pr(1) }, { ref: pr(2) });
        const merged = yield* createTaskLinking("Slots", pr(1));
        const survivor = yield* createTaskLinking("Checkout", pr(2));
        const sql = yield* SqlClient.SqlClient;
        yield* withTransaction(
          sql,
          sql`UPDATE tasks SET merged_into_id = ${uuidFromString(survivor.id)}
              WHERE id = ${uuidFromString(merged.id)}`,
        );

        yield* report({ kind: "task", id: merged.id });
        yield* awaitTitle(pr(2), "Read 1");
        return fake.requests;
      }),
    );

    expect(requests.map(({ refs }) => refs.map(({ ref }) => ref))).toEqual([[pr(2)]]);
  });

  it("leaves out the branch of a run step's session", async () => {
    const requests = await run((fake) =>
      Effect.gen(function* () {
        yield* arrange({ ref: pr(1) });
        const task = yield* createTaskLinking("Slots", pr(1));
        yield* arrangeThread({
          taskId: task.id,
          branch: "run-step",
          archived: false,
          runStep: true,
        });

        yield* report({ kind: "task", id: task.id });
        yield* awaitTitle(pr(1), "Read 1");
        return fake.requests;
      }),
    );

    expect(requests.map(({ branches }) => branches)).toEqual([[]]);
  });

  it("does not count a Connection whose read failed as one that observed the thing", async () => {
    const requests = await run((fake) =>
      Effect.gen(function* () {
        yield* arrange({ ref: pr(1), access: "inaccessible" });
        const task = yield* createTaskLinking("Slots", pr(1));

        yield* report({ kind: "task", id: task.id });
        yield* awaitTitle(pr(1), "Read 1");
        return fake.requests;
      }),
    );

    // No Connection read it, so the lookups ask every eligible Connection.
    expect(requests.map(({ refs }) => refs)).toEqual([[{ ref: pr(1), observedBy: [] }]]);
  });

  it("stores through the promotion gate, and nothing after a disable that raced the store", async () => {
    const { gatedWrites, title } = await run((fake) =>
      Effect.gen(function* () {
        yield* arrange({ ref: pr(1) });
        const task = yield* createTaskLinking("Slots", pr(1));
        yield* report({ kind: "task", id: task.id });
        yield* awaitTitle(pr(1), "Read 1");

        // The next read is out when a disable takes the lifecycle gate.
        fake.gate = yield* Deferred.make<void>();
        yield* TestClock.adjust(45_000);
        yield* report({ kind: "task", id: task.id });
        const gateTaken = yield* Deferred.make<void>();
        const finishDisable = yield* Deferred.make<void>();
        const disable = yield* Effect.forkChild(
          fake.lifecycle.withPermits(1)(
            Effect.gen(function* () {
              yield* Deferred.succeed(gateTaken, undefined);
              yield* Deferred.await(finishDisable);
              fake.activation = undefined;
            }),
          ),
        );
        yield* Deferred.await(gateTaken);
        // The read answers while the disable still runs, so its store waits at the gate.
        yield* Deferred.succeed(fake.gate, undefined);
        for (let attempt = 0; attempt < 20; attempt++) {
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 1)));
        }
        yield* Deferred.succeed(finishDisable, undefined);
        yield* Fiber.join(disable);
        for (let attempt = 0; attempt < 50; attempt++) {
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 1)));
        }
        return { gatedWrites: fake.gatedWrites, title: yield* readTitle(pr(1)) };
      }),
    );

    expect(gatedWrites).toBe(2);
    expect(title).toBe("Read 1");
  });

  it("stores nothing from a read that began before the plugin was disabled and enabled again", async () => {
    const title = await run((fake) =>
      Effect.gen(function* () {
        yield* arrange({ ref: pr(1) });
        const task = yield* createTaskLinking("Slots", pr(1));
        fake.gate = yield* Deferred.make<void>();
        yield* report({ kind: "task", id: task.id });

        // While the read is out, the plugin stops and starts again: a new activation.
        fake.activation = 2;
        yield* Deferred.succeed(fake.gate, undefined);
        for (let attempt = 0; attempt < 50; attempt++) {
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 1)));
        }
        return yield* readTitle(pr(1));
      }),
    );

    expect(title).toBe("A change");
  });

  it("reads nothing for a session that is not a Thread, even when asked as one", async () => {
    const requests = await run((fake) =>
      Effect.gen(function* () {
        yield* arrange({ ref: pr(1) });
        const task = yield* createTaskLinking("Slots", pr(1));
        const step = yield* arrangeThread({
          taskId: task.id,
          branch: "run-step",
          archived: false,
          runStep: true,
        });

        yield* report({ kind: "thread", id: step });
        return fake.requests;
      }),
    );

    expect(requests).toEqual([]);
  });

  it("reads nothing for an unknown id, and answers as for a known one", async () => {
    const { answers, requests } = await run((fake) =>
      Effect.gen(function* () {
        const unknown = "0199e0e7-0009-7000-8000-000000000000";
        const answers = [
          yield* report({ kind: "entity", id: unknown }),
          yield* report({ kind: "task", id: unknown }),
          yield* report({ kind: "thread", id: unknown }),
        ];
        return { answers, requests: fake.requests };
      }),
    );

    expect(answers).toEqual([{}, {}, {}]);
    expect(requests).toEqual([]);
  });
});

describe("how often a screen in view is read", () => {
  it("reads a ref again only once 30 seconds passed since its last read, and never while one runs", async () => {
    const counts = await run((fake) =>
      Effect.gen(function* () {
        yield* arrange({ ref: pr(1) });
        const task = yield* createTaskLinking("Slots", pr(1));
        const target: AttentionTarget = { kind: "task", id: task.id };
        const counts: Array<number> = [];

        fake.gate = yield* Deferred.make<void>();
        yield* report(target);
        // The read is still running, a minute later: no second read starts.
        yield* TestClock.adjust(60_000);
        yield* report(target);
        counts.push(fake.requests.length);
        yield* Deferred.succeed(fake.gate, undefined);
        fake.gate = undefined;
        yield* awaitTitle(pr(1), "Read 1");

        // The last read began over 30 seconds ago and ended: it is due again.
        yield* report(target);
        yield* awaitTitle(pr(1), "Read 2");
        counts.push(fake.requests.length);

        // A redraw 29 seconds later reads nothing.
        yield* TestClock.adjust(29_000);
        yield* report(target);
        counts.push(fake.requests.length);

        // The renewal 45 seconds after the read reads again.
        yield* TestClock.adjust(16_000);
        yield* report(target);
        yield* awaitTitle(pr(1), "Read 3");
        counts.push(fake.requests.length);

        // No more reports: nothing reads on its own, however long it waits.
        yield* TestClock.adjust(10 * 60_000);
        counts.push(fake.requests.length);
        return counts;
      }),
    );

    expect(counts).toEqual([1, 2, 2, 3, 3]);
  });
});

describe("who may report attention", () => {
  it("refuses a session", async () => {
    const exit = await run(() =>
      report({ kind: "task", id: "0199e0e7-0009-7000-8000-000000000000" }).pipe(
        Effect.provideService(CurrentActor, {
          _tag: "session",
          sessionId: "0199e0e7-0002-7000-8000-000000000000",
          grants: ["task.read"],
        } as unknown as Actor),
        Effect.exit,
      ),
    );

    expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain("forbidden");
  });
});
