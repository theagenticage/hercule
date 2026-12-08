/**
 * Tests how a Task's branch finds its pull request, on real rows and the real
 * Task service, through the Entity Observations port that plugins report
 * through and through `BranchLinks`:
 *
 * - the link step: both orders of branch and pull request, a rename, the
 *   workspaces and branches that never link, the Tasks that share a branch, a
 *   fork, a pull request that was merged before it was first seen, and an
 *   unlink that holds;
 * - the branches a plugin is asked to look up, their rotation and the Tasks
 *   that already have their pull request;
 * - the plan of the match, which must use the index on the head.
 */
import { describe, expect, it } from "vitest";
import { Clock, Context, Effect, Layer, Logger } from "effect";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/sql/SqlClient";
import type { EntityObservation, QualifiedEntityKindDeclaration } from "@hercule/plugin-host";
import { CurrentActor } from "../../actor";
import { mintUuid, uuidFromString, uuidToString, withTransaction } from "../../db";
import { EntityObservations, type EntityReporter } from "../../plugins";
import { TaskService } from "../../tasks";
import {
  A_MINUTE,
  arrangeConnection,
  CONNECTION,
  createTaskLinking,
  declareKinds,
  PLUGIN,
  PULL_REQUEST,
  PULL_REQUEST_PREFIX,
  pr,
  readFacts,
  TaskTestLayer,
  USER,
} from "../../tasks/testing";
import { EntityObservationsLayer } from "../ingest";
import { buildBranchMatch, BranchLinks, BranchLinksLayer } from "./branch-links";

const REMOTE = "github.com/northwind/web";
const FORK_REMOTE = "github.com/octo-fork/web";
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

const reporter: EntityReporter = {
  connectionId: CONNECTION,
  pluginId: PLUGIN,
  kinds: [PULL_REQUEST_KIND],
};

const layer = Layer.mergeAll(EntityObservationsLayer, BranchLinksLayer).pipe(
  Layer.provideMerge(TaskTestLayer),
);

/** Runs `body` on a fresh database that holds the northwind plugin, its kinds and a Connection. */
const run = <A>(
  body: Effect.Effect<
    A,
    unknown,
    EntityObservations | BranchLinks | TaskService | SqlClient.SqlClient
  >,
  logged: Array<string> = [],
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-01T00:00:00Z"));
      yield* arrangeConnection;
      yield* declareKinds;
      return yield* body;
    }).pipe(
      Effect.provideService(CurrentActor, USER),
      Effect.provide(layer),
      Effect.provide(
        Logger.layer([
          Logger.make<unknown, void>(({ message }) => {
            logged.push(String(message));
          }),
        ]),
      ),
      Effect.provide(TestClock.layer()),
      Effect.orDie,
    ),
  );

/** Builds the observation of pull request `number`, whose head is `head` (a branch of `REMOTE` unless a remote is given). */
const pullRequest = (
  number: number,
  head: { readonly branch: string; readonly remote?: string } | undefined,
  lifecycle: "open" | "completed" | "abandoned" = "open",
  createdAt: string | null = AT,
  sourceUpdatedAt = AT,
): EntityObservation => ({
  kind: "pull-request",
  ref: pr(number),
  title: `Pull request ${String(number)}`,
  url: `https://northwind.example/pull/${String(number)}`,
  lifecycle,
  fields: { key: String(number) },
  concerns: ["assigned"],
  ...(createdAt === null ? {} : { sourceCreatedAt: createdAt }),
  sourceUpdatedAt,
  repository: {
    target: { remote: REMOTE },
    ...(head === undefined ? {} : { head: { remote: head.remote ?? REMOTE, branch: head.branch } }),
  },
});

/** Reports pull requests as a complete scan, a minute after the last call. */
const scan = (...observations: ReadonlyArray<EntityObservation>) =>
  Effect.gen(function* () {
    yield* TestClock.adjust(A_MINUTE);
    const observed = yield* EntityObservations;
    yield* observed.reconcile(reporter, { kind: "pull-request", complete: true, observations });
  });

/** Reports pull requests as a refresh does, a minute after the last call. */
const refresh = (...observations: ReadonlyArray<EntityObservation>) =>
  Effect.gen(function* () {
    yield* TestClock.adjust(A_MINUTE);
    const observed = yield* EntityObservations;
    yield* observed.refresh(reporter, observations);
  });

/** What `arrangeBranch` is given. */
interface ArrangedBranch {
  /** The branch the checkout is on, or null for none. */
  readonly branch: string | null;
  readonly remote?: string;
  readonly defaultBranch?: string | null;
  readonly workspaceKind?: "ephemeral" | "primary";
  /** Whether the checkout's branch is on its remote; false by default. */
  readonly onRemote?: boolean;
  /** When the workspace was created. */
  readonly createdAt?: string;
  /** The Tasks that have a session in the workspace: one session for each. */
  readonly taskIds: ReadonlyArray<string>;
  /** Whether those sessions' Threads are archived. */
  readonly archived?: boolean;
  /** The Connection the remote's Resource is bound to, when it is created here; none by default. */
  readonly connectionId?: string;
}

/** Writes a workspace with one checkout and a session for each Task, and returns the checkout's id. */
const arrangeBranch = (arranged: ArrangedBranch) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const remote = arranged.remote ?? REMOTE;
    return yield* withTransaction(
      sql,
      Effect.gen(function* () {
        const existing = yield* sql<{ readonly id: Uint8Array }>`
          SELECT id FROM resources WHERE canonical_remote = ${remote}`;
        const resource = existing[0]?.id ?? mintUuid();
        if (existing.length === 0) {
          yield* sql`INSERT INTO resources (id, kind, remote, canonical_remote, workspace_include,
                                            connection_id, created_at, updated_at)
                     VALUES (${resource}, 'repo', ${`https://${remote}`}, ${remote}, 1,
                             ${arranged.connectionId === undefined ? null : uuidFromString(arranged.connectionId)},
                             ${AT}, ${AT})`;
        }
        const runner = mintUuid();
        const workspace = mintUuid();
        const checkout = mintUuid();
        yield* sql`INSERT INTO runners (id, name, connectivity, lifecycle, reserved, labels,
                                        credential_hash, created_at, updated_at)
                   VALUES (${runner}, ${uuidToString(runner)}, 'online', 'active', 0, '[]',
                           ${uuidToString(runner)}, ${AT}, ${AT})`;
        yield* sql`INSERT INTO workspaces (id, runner_id, kind, status, created_at)
                   VALUES (${workspace}, ${runner}, ${arranged.workspaceKind ?? "ephemeral"}, 'ready', ${arranged.createdAt ?? AT})`;
        yield* sql`INSERT INTO checkouts (id, workspace_id, resource_id, form, branch,
                                          default_branch, branch_on_remote, position, created_at)
                   VALUES (${checkout}, ${workspace}, ${resource}, 'clone', ${arranged.branch},
                           ${arranged.defaultBranch === undefined ? "main" : arranged.defaultBranch},
                           ${arranged.onRemote === true ? 1 : 0}, 0, ${AT})`;
        for (const taskId of arranged.taskIds) {
          yield* sql`INSERT INTO sessions (id, permission_profile_id, provider_account_id, runner_id,
                                           requested_access_mode, access_mode, spec, title, status,
                                           created_at, last_activity_at, task_id, workspace_id,
                                           archived_at, archived_by)
                     VALUES (${mintUuid()}, ${mintUuid()}, ${mintUuid()}, ${runner}, 'default', 'default',
                             '{}', 'thread', 'idle', ${AT}, ${AT}, ${uuidFromString(taskId)},
                             ${workspace}, ${arranged.archived === true ? AT : null},
                             ${arranged.archived === true ? "user" : null})`;
        }
        return uuidToString(checkout);
      }),
    );
  });

/** Moves a checkout to another branch, as a runner's report of the workspace does. */
const moveCheckout = (checkoutId: string, branch: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* withTransaction(
      sql,
      sql`UPDATE checkouts SET branch = ${branch} WHERE id = ${uuidFromString(checkoutId)}`,
    );
  });

/** Creates a Task that links nothing. */
const createTask = (title: string) =>
  Effect.gen(function* () {
    yield* TestClock.adjust(A_MINUTE);
    const tasks = yield* TaskService;
    return yield* tasks.create({ title, description: "" });
  });

/** Returns the refs a Task links, each with who linked it. */
const readLinks = (taskId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly ref: string; readonly linked_by: string }>`
      SELECT ref, linked_by FROM task_entity_links
      WHERE task_id = ${uuidFromString(taskId)} ORDER BY ref`;
    return rows.map((row) => ({ ref: row.ref, linkedBy: row.linked_by }));
  });

/** Returns the refs a Task links. */
const readLinkedRefs = (taskId: string) =>
  Effect.map(readLinks(taskId), (links) => links.map((link) => link.ref));

describe("linking a pull request to the Task whose branch it comes from", () => {
  it("links PRs in both scan/branch orders, on rename, unknown default branch, multi-session Tasks, and ticket-linked Tasks", async () => {
    const scanAfter = await run(
      Effect.gen(function* () {
        const task = yield* createTask("Fix login");
        yield* arrangeBranch({ branch: "fix-login", taskIds: [task.id, task.id] });
        yield* scan(pullRequest(1, { branch: "fix-login" }));
        return { links: yield* readLinks(task.id), facts: yield* readFacts };
      }),
    );
    expect(scanAfter.links).toEqual([{ ref: pr(1), linkedBy: "system" }]);
    expect(scanAfter.facts).toMatchObject([
      { ref: pr(1), lifecycle: "open", previousLifecycle: null },
    ]);

    const branchAfterAndRename = await run(
      Effect.gen(function* () {
        const links = yield* BranchLinks;
        const task = yield* createTask("Fix login");
        const checkout = yield* arrangeBranch({ branch: "hercule/thread-1", taskIds: [task.id] });
        yield* scan(pullRequest(1, { branch: "fix-login" }));
        const before = yield* readLinkedRefs(task.id);
        yield* moveCheckout(checkout, "fix-login");
        yield* links.linkEntitiesByBranch();
        const linked = yield* readLinkedRefs(task.id);
        yield* scan(
          pullRequest(1, { branch: "fix-login" }),
          pullRequest(2, { branch: "new-name" }),
        );
        yield* moveCheckout(checkout, "new-name");
        yield* links.linkEntitiesByBranch();
        return { before, linked, now: yield* readLinkedRefs(task.id) };
      }),
    );
    expect(branchAfterAndRename).toEqual({
      before: [],
      linked: [pr(1)],
      now: [pr(1), pr(2)],
    });

    const unknownDefaultAndTicket = await run(
      Effect.gen(function* () {
        const task = yield* createTaskLinking("From a ticket", "northwind:ticket:NW-12");
        yield* arrangeBranch({ branch: "fix-login", defaultBranch: null, taskIds: [task.id] });
        yield* scan(pullRequest(1, { branch: "fix-login" }));
        return yield* readLinks(task.id);
      }),
    );
    expect(unknownDefaultAndTicket).toEqual([
      { ref: pr(1), linkedBy: "system" },
      { ref: "northwind:ticket:NW-12", linkedBy: "user" },
    ]);
  });

  it("never links primary workspaces, default/detached branches, forks/other repos, headless PRs, or finished/deleted Tasks", async () => {
    const result = await run(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        const primary = yield* createTask("Primary");
        const onDefault = yield* createTask("On default");
        const detached = yield* createTask("Detached");
        const targetRepo = yield* createTask("Target repo");
        const forkRepo = yield* createTask("Fork repo");
        const headless = yield* createTask("Headless");
        const finished = yield* createTask("Finished");
        const deleted = yield* createTask("Deleted");

        yield* arrangeBranch({ branch: "b-prim", workspaceKind: "primary", taskIds: [primary.id] });
        yield* arrangeBranch({ branch: "main", defaultBranch: "main", taskIds: [onDefault.id] });
        yield* arrangeBranch({ branch: null, taskIds: [detached.id] });
        yield* arrangeBranch({ branch: "shared-name", taskIds: [targetRepo.id] });
        yield* arrangeBranch({
          branch: "shared-name",
          remote: FORK_REMOTE,
          taskIds: [forkRepo.id],
        });
        yield* arrangeBranch({ branch: "no-head", taskIds: [headless.id] });
        yield* arrangeBranch({ branch: "done-b", taskIds: [finished.id] });
        yield* arrangeBranch({ branch: "del-b", taskIds: [deleted.id] });
        yield* tasks.update({ taskId: finished.id, stage: "done" });
        yield* tasks.delete(deleted.id);

        yield* scan(
          pullRequest(1, { branch: "b-prim" }),
          pullRequest(2, { branch: "main" }),
          pullRequest(3, { branch: "shared-name", remote: FORK_REMOTE }),
          pullRequest(4, undefined),
          pullRequest(5, { branch: "done-b" }),
          pullRequest(6, { branch: "del-b" }),
        );
        return {
          primary: yield* readLinkedRefs(primary.id),
          onDefault: yield* readLinkedRefs(onDefault.id),
          detached: yield* readLinkedRefs(detached.id),
          targetRepo: yield* readLinkedRefs(targetRepo.id),
          forkRepo: yield* readLinkedRefs(forkRepo.id),
          headless: yield* readLinkedRefs(headless.id),
          finished: yield* readLinkedRefs(finished.id),
          deleted: yield* readLinkedRefs(deleted.id),
        };
      }),
    );
    expect(result).toEqual({
      primary: [],
      onDefault: [],
      detached: [],
      targetRepo: [],
      forkRepo: [pr(3)],
      headless: [],
      finished: [],
      deleted: [],
    });
  });

  it("skips branches shared by two live Tasks (logging once), counts unlinked Tasks, and links once the sibling finishes", async () => {
    const logged: Array<string> = [];
    const shared = await run(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        const first = yield* createTask("First");
        const second = yield* createTask("Second");
        yield* arrangeBranch({ branch: "shared", taskIds: [first.id] });
        yield* arrangeBranch({ branch: "shared", taskIds: [second.id] });
        yield* scan(pullRequest(1, { branch: "shared" }));
        yield* scan(pullRequest(1, { branch: "shared" }));
        const whileBothLive = [yield* readLinkedRefs(first.id), yield* readLinkedRefs(second.id)];
        yield* tasks.update({ taskId: second.id, stage: "dropped" });
        yield* scan(pullRequest(1, { branch: "shared" }));
        const afterDropped = [yield* readLinkedRefs(first.id), yield* readLinkedRefs(second.id)];
        return { whileBothLive, afterDropped };
      }),
      logged,
    );
    expect(shared.whileBothLive).toEqual([[], []]);
    expect(shared.afterDropped).toEqual([[pr(1)], []]);
    const sharedLogs = logged.filter((line) => line.includes("shared"));
    expect(sharedLogs).toHaveLength(1);
    expect(sharedLogs[0]).toContain("2 live Tasks");
    expect(sharedLogs[0]).toContain(REMOTE);

    const afterUnlink = await run(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        const first = yield* createTask("First");
        const second = yield* createTask("Second");
        yield* arrangeBranch({ branch: "shared", taskIds: [first.id] });
        yield* scan(pullRequest(1, { branch: "shared" }));
        const alone = yield* readLinkedRefs(first.id);
        yield* tasks.unlinkEntity({ id: first.id, ref: pr(1) });
        yield* arrangeBranch({ branch: "shared", taskIds: [second.id] });
        yield* scan(pullRequest(1, { branch: "shared" }));
        return {
          alone,
          first: yield* readLinkedRefs(first.id),
          second: yield* readLinkedRefs(second.id),
        };
      }),
    );
    expect(afterUnlink).toEqual({ alone: [pr(1)], first: [], second: [] });
  });

  it("links merged PRs created after workspace (and open PRs of any age), skips pre-workspace/unknown-createdAt merged PRs, and finds PRs between scans", async () => {
    const ageRules = await run(
      Effect.gen(function* () {
        const task = yield* createTask("Fix a typo again");
        yield* arrangeBranch({
          branch: "fix-typo",
          createdAt: "2026-11-01T00:00:00.000Z",
          taskIds: [task.id],
        });
        yield* refresh(
          pullRequest(
            1,
            { branch: "fix-typo" },
            "completed",
            "2026-09-01T00:00:00.000Z",
            "2026-11-02T00:00:00.000Z",
          ),
          pullRequest(
            2,
            { branch: "fix-typo" },
            "abandoned",
            "2026-10-15T00:00:00.000Z",
            "2026-11-03T00:00:00.000Z",
          ),
          pullRequest(3, { branch: "fix-typo" }, "completed", null),
          pullRequest(4, { branch: "fix-typo" }, "open", "2026-09-01T00:00:00.000Z"),
          pullRequest(
            5,
            { branch: "fix-typo" },
            "completed",
            "2026-11-01T06:00:00.000Z",
            "2026-11-02T00:00:00.000Z",
          ),
        );
        return { refs: yield* readLinkedRefs(task.id), facts: yield* readFacts };
      }),
    );
    expect(ageRules.refs).toEqual([pr(4), pr(5)]);
    expect(ageRules.facts).toMatchObject([
      { ref: pr(4), lifecycle: "open", previousLifecycle: null },
      { ref: pr(5), lifecycle: "completed", previousLifecycle: null },
    ]);

    const betweenScans = await run(
      Effect.gen(function* () {
        const observed = yield* EntityObservations;
        const task = yield* createTask("Fix login");
        yield* arrangeBranch({ branch: "fix-login", onRemote: true, taskIds: [task.id] });
        yield* scan();
        const asked = yield* observed.listTrackedBranches(reporter, "github.com/", 50);
        yield* refresh(
          pullRequest(
            7,
            { branch: "fix-login" },
            "completed",
            "2026-11-01T06:00:00.000Z",
            "2026-11-01T12:00:00.000Z",
          ),
        );
        return { asked, refs: yield* readLinkedRefs(task.id), facts: yield* readFacts };
      }),
    );
    expect(betweenScans.asked).toEqual([{ remote: REMOTE, branch: "fix-login" }]);
    expect(betweenScans.refs).toEqual([pr(7)]);
    expect(betweenScans.facts).toMatchObject([{ lifecycle: "completed", previousLifecycle: null }]);
  });

  it("respects unlink suppression across scans/refreshes, clears suppression on manual relink, and no-ops when unmatched or already linked", async () => {
    const result = await run(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        const links = yield* BranchLinks;
        const task = yield* createTask("Fix login");
        yield* arrangeBranch({ branch: "fix-login", taskIds: [task.id] });
        const none = yield* links.linkEntitiesByBranch();
        yield* scan(pullRequest(1, { branch: "fix-login" }));
        const again = yield* links.linkEntitiesByBranch();
        yield* tasks.unlinkEntity({ id: task.id, ref: pr(1) });
        yield* scan(pullRequest(1, { branch: "fix-login" }));
        yield* refresh(pullRequest(1, { branch: "fix-login" }, "completed"));
        const linkedAgain = yield* links.linkEntitiesByBranch();
        const afterUnlink = yield* readLinkedRefs(task.id);
        yield* tasks.linkEntity({ id: task.id, ref: pr(1) });
        const sql = yield* SqlClient.SqlClient;
        const suppressions = yield* sql`SELECT * FROM task_entity_link_suppressions`;
        return {
          none,
          again,
          linkedAgain,
          afterUnlink,
          afterRelink: yield* readLinkedRefs(task.id),
          suppressions,
        };
      }),
    );
    expect(result).toEqual({
      none: [],
      again: [],
      linkedAgain: [],
      afterUnlink: [],
      afterRelink: [pr(1)],
      suppressions: [],
    });
  });

  it("reads the match and writes the links in one transaction, so no write lands between them", async () => {
    const { seenWhileLinking, branchAfter, refs } = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const tasks = yield* TaskService;
        const task = yield* createTask("Fix login");
        const checkout = yield* arrangeBranch({ branch: "fix-login", taskIds: [task.id] });
        yield* scan(pullRequest(1, { branch: "fix-login" }));
        yield* withTransaction(sql, sql`DELETE FROM task_entity_links`);
        let seenWhileLinking: string | undefined;
        let competitor: Promise<unknown> | undefined;
        // A task service that, just before it writes, lets another writer try to
        // move the checkout, waits, and looks at the branch.
        const racing = {
          ...tasks,
          linkMatchedEntities: (pairs: Parameters<typeof tasks.linkMatchedEntities>[0]) =>
            Effect.gen(function* () {
              // A fresh fiber tree has no ambient transaction, as another request has none.
              competitor = Effect.runPromise(
                withTransaction(
                  sql,
                  sql`UPDATE checkouts SET branch = 'elsewhere' WHERE id = ${uuidFromString(checkout)}`,
                ),
              );
              yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 50)));
              const rows = yield* sql<{ readonly branch: string }>`
                SELECT branch FROM checkouts WHERE id = ${uuidFromString(checkout)}`;
              seenWhileLinking = rows[0]!.branch;
              return yield* tasks.linkMatchedEntities(pairs);
            }),
        };
        const links = yield* Effect.scoped(
          Effect.map(Layer.build(Layer.fresh(BranchLinksLayer)), (context) =>
            Context.get(context, BranchLinks),
          ),
        ).pipe(Effect.provideService(TaskService, racing));
        const linkedNow = yield* links.linkEntitiesByBranch();
        if (competitor === undefined) throw new Error(`no race: ${JSON.stringify(linkedNow)}`);
        yield* Effect.promise(() => competitor!);
        const after = yield* sql<{ readonly branch: string }>`
          SELECT branch FROM checkouts WHERE id = ${uuidFromString(checkout)}`;
        return {
          seenWhileLinking,
          branchAfter: after[0]!.branch,
          refs: yield* readLinkedRefs(task.id),
        };
      }),
    );
    expect(seenWhileLinking).toBe("fix-login");
    expect(branchAfter).toBe("elsewhere");
    expect(refs).toEqual([pr(1)]);
  });
});

/** Asks for the branches of the Connection, as a plugin does; `asker` asks as another Connection. */
const askTracked = (limit = 50, remotePrefix = "github.com/", asker = reporter) =>
  Effect.flatMap(EntityObservations, (observed) =>
    observed.listTrackedBranches(asker, remotePrefix, limit),
  );

/** A second Connection of the plugin, such as the user's personal account beside a work one. */
const OTHER_CONNECTION = "0190c000-0000-7000-8000-0000000000a2";

/** Writes `OTHER_CONNECTION`, and returns a reporter that asks as it. */
const arrangeOtherConnection = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* withTransaction(
    sql,
    sql`INSERT INTO connections (id, plugin_id, type, label, display_name, account_id,
          status, labels, config, created_at, updated_at)
        VALUES (${uuidFromString(OTHER_CONNECTION)}, ${PLUGIN}, ${`${PLUGIN}/account`}, 'b', 'b', 'b',
          'connected', '[]', '{}', ${AT}, ${AT})`,
  );
  return { ...reporter, connectionId: OTHER_CONNECTION } satisfies EntityReporter;
});

describe("the branches a plugin is asked to look up", () => {
  it("deduplicates across Tasks, filters out non-eligible/archived/already-linked branches, and keeps unlinked or sibling-needing branches", async () => {
    const asked = await run(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        const first = yield* createTask("First");
        const second = yield* createTask("Second");
        const finished = yield* createTask("Finished");
        const archived = yield* createTask("Archived");
        const withTicket = yield* createTaskLinking("Has a ticket", "northwind:ticket:NW-1");
        const withPullRequest = yield* createTask("Has its pull request");
        const unlinked = yield* createTask("Unlinked it");

        // Shared across two Tasks: deduplicated to one entry.
        yield* arrangeBranch({ branch: "shared", onRemote: true, taskIds: [first.id] });
        yield* arrangeBranch({ branch: "shared", onRemote: true, taskIds: [second.id] });
        // Non-eligible branches: local, primary, default, wrong remote, done, archived-only.
        yield* arrangeBranch({ branch: "local-only", taskIds: [first.id] });
        yield* arrangeBranch({
          branch: "in-main-workspace",
          workspaceKind: "primary",
          onRemote: true,
          taskIds: [first.id],
        });
        yield* arrangeBranch({ branch: "main", onRemote: true, taskIds: [first.id] });
        yield* arrangeBranch({
          branch: "elsewhere",
          remote: "gitlab.com/northwind/web",
          onRemote: true,
          taskIds: [first.id],
        });
        yield* arrangeBranch({ branch: "done", onRemote: true, taskIds: [finished.id] });
        yield* tasks.update({ taskId: finished.id, stage: "done" });
        yield* arrangeBranch({
          branch: "archived-only",
          onRemote: true,
          taskIds: [archived.id],
          archived: true,
        });
        // Ticket-linked, PR-linked, unlinked PR, and sibling-still-missing PR.
        yield* arrangeBranch({ branch: "ticket-branch", onRemote: true, taskIds: [withTicket.id] });
        yield* arrangeBranch({
          branch: "pr-branch",
          onRemote: true,
          taskIds: [withPullRequest.id],
        });
        yield* arrangeBranch({
          branch: "unlinked-branch",
          onRemote: true,
          taskIds: [unlinked.id],
        });
        yield* arrangeBranch({ branch: "sibling-branch", onRemote: true, taskIds: [first.id] });
        yield* scan(
          pullRequest(1, { branch: "sibling-branch" }),
          pullRequest(2, { branch: "pr-branch" }),
          pullRequest(3, { branch: "unlinked-branch" }),
        );
        yield* arrangeBranch({ branch: "sibling-branch", onRemote: true, taskIds: [second.id] });
        yield* tasks.unlinkEntity({ id: unlinked.id, ref: pr(3) });
        return yield* askTracked();
      }),
    );
    expect(asked.map((b) => b.branch).toSorted()).toEqual([
      "shared",
      "sibling-branch",
      "ticket-branch",
      "unlinked-branch",
    ]);
  });

  it("scopes Connection-bound Resources, rotates with limit, handles zero/unmatched prefix, and forgets untracked branches", async () => {
    const scoped = await run(
      Effect.gen(function* () {
        const other = yield* arrangeOtherConnection;
        const task = yield* createTask("Fix login");
        yield* arrangeBranch({
          branch: "bound",
          onRemote: true,
          taskIds: [task.id],
          connectionId: CONNECTION,
        });
        yield* arrangeBranch({
          branch: "unbound",
          remote: "github.com/northwind/api",
          onRemote: true,
          taskIds: [task.id],
        });
        return {
          bound: yield* askTracked(),
          other: yield* askTracked(50, "github.com/", other),
          zero: yield* askTracked(0),
          noMatch: yield* askTracked(50, "bitbucket.org/"),
        };
      }),
    );
    expect(scoped).toEqual({
      bound: [
        { remote: "github.com/northwind/api", branch: "unbound" },
        { remote: REMOTE, branch: "bound" },
      ],
      other: [{ remote: "github.com/northwind/api", branch: "unbound" }],
      zero: [],
      noMatch: [],
    });

    const rotatedAndForgotten = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const task = yield* createTask("Many branches");
        const checkouts: Array<string> = [];
        for (const branch of ["a", "b", "c", "d", "e"]) {
          checkouts.push(yield* arrangeBranch({ branch, onRemote: true, taskIds: [task.id] }));
        }
        const rounds: Array<ReadonlyArray<string>> = [];
        for (let round = 0; round < 4; round++) {
          yield* TestClock.adjust(A_MINUTE);
          rounds.push((yield* askTracked(2)).map(({ branch }) => branch));
        }
        yield* moveCheckout(checkouts[0]!, "main");
        yield* askTracked();
        const remaining = yield* sql<{ readonly branch: string }>`
          SELECT branch FROM tracked_branch_attempts ORDER BY branch`;
        return { rounds, remaining: remaining.map((r) => r.branch) };
      }),
    );
    expect(rotatedAndForgotten.rounds).toEqual([
      ["a", "b"],
      ["c", "d"],
      ["e", "a"],
      ["b", "c"],
    ]);
    expect(rotatedAndForgotten.remaining).toEqual(["b", "c", "d", "e"]);
  });
});

/** One second, one hour and one day, in milliseconds. */
const A_SECOND = 1000;
const AN_HOUR = 60 * A_MINUTE;
const A_DAY = 24 * AN_HOUR;

/**
 * Creates a Task with one idle session on branch `branch`, then lets `idleFor`
 * milliseconds pass, so the Task last moved that long ago. Returns the Task.
 */
const arrangeIdleBranch = (branch: string, idleFor: number) =>
  Effect.gen(function* () {
    const task = yield* createTask(`Work on ${branch}`);
    yield* arrangeBranch({ branch, onRemote: true, taskIds: [task.id] });
    yield* TestClock.adjust(idleFor);
    return task;
  });

/** Returns the branch names `askTracked` lists now. */
const askBranchNames = (limit = 50) =>
  Effect.map(askTracked(limit), (branches) => branches.map(({ branch }) => branch));

describe("how often a tracked branch is looked up again", () => {
  it("polls hot branches every time and waits per warm/cool/cold tier while keeping cold turn rows", async () => {
    const hot = await run(
      Effect.gen(function* () {
        yield* arrangeIdleBranch("a", 0);
        return { first: yield* askBranchNames(), again: yield* askBranchNames() };
      }),
    );
    expect(hot).toEqual({ first: ["a"], again: ["a"] });

    for (const { tier, idleFor, waits } of [
      { tier: "warm", idleFor: AN_HOUR, waits: 5 * A_MINUTE },
      { tier: "cool", idleFor: 2 * A_DAY, waits: 15 * A_MINUTE },
      { tier: "cold", idleFor: 8 * A_DAY, waits: 30 * A_MINUTE },
    ]) {
      const asked = await run(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* arrangeIdleBranch("a", idleFor);
          const first = yield* askBranchNames();
          yield* TestClock.adjust(waits - A_SECOND);
          const early = yield* askBranchNames();
          const kept = yield* sql<{ readonly branch: string }>`
            SELECT branch FROM tracked_branch_attempts`;
          yield* TestClock.adjust(A_SECOND);
          const due = yield* askBranchNames();
          return { first, early, kept, due };
        }),
      );
      expect(asked, tier).toEqual({
        first: ["a"],
        early: [],
        kept: [{ branch: "a" }],
        due: ["a"],
      });
    }
  });

  it("wakes cold branches on active (not archived) busy sessions, prioritizes hot over cold, and never starves cold", async () => {
    const busyWake = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const task = yield* arrangeIdleBranch("a", 8 * A_DAY);
        yield* askBranchNames();
        yield* arrangeBranch({ branch: "a", onRemote: true, taskIds: [task.id], archived: true });
        const now = new Date(yield* Clock.currentTimeMillis).toISOString();
        yield* withTransaction(
          sql,
          sql`UPDATE sessions SET status = 'busy', last_activity_at = ${now}
              WHERE archived_at IS NOT NULL`,
        );
        yield* TestClock.adjust(A_MINUTE);
        const withArchivedBusy = yield* askBranchNames();
        yield* withTransaction(
          sql,
          sql`UPDATE sessions SET status = 'busy' WHERE archived_at IS NULL`,
        );
        yield* TestClock.adjust(A_MINUTE);
        const withLiveBusy = yield* askBranchNames();
        return { withArchivedBusy, withLiveBusy };
      }),
    );
    expect(busyWake).toEqual({ withArchivedBusy: [], withLiveBusy: ["a"] });

    const priority = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* arrangeIdleBranch("cold", 8 * A_DAY);
        yield* arrangeIdleBranch("hot", 0);
        yield* askBranchNames();
        yield* TestClock.adjust(30 * A_MINUTE);
        yield* withTransaction(
          sql,
          sql`UPDATE sessions SET status = 'busy'
              WHERE task_id = (SELECT id FROM tasks WHERE title = 'Work on hot')`,
        );
        return yield* askBranchNames(1);
      }),
    );
    expect(priority).toEqual(["hot"]);

    const noStarvation = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* arrangeIdleBranch("z-cold", 8 * A_DAY);
        yield* arrangeIdleBranch("hot-1", 0);
        yield* arrangeIdleBranch("hot-2", 0);
        yield* withTransaction(
          sql,
          sql`UPDATE sessions SET status = 'busy'
              WHERE task_id IN (SELECT id FROM tasks WHERE title LIKE 'Work on hot-%')`,
        );
        yield* askBranchNames();
        yield* TestClock.adjust(30 * A_MINUTE + 10 * A_SECOND);
        const whenColdBecameDue = yield* askBranchNames(2);
        yield* TestClock.adjust(50 * A_SECOND);
        const aMinuteLater = yield* askBranchNames(2);
        return { whenColdBecameDue, aMinuteLater };
      }),
    );
    expect(noStarvation).toEqual({
      whenColdBecameDue: ["hot-1", "hot-2"],
      aMinuteLater: ["z-cold", "hot-1"],
    });
  });
});

describe("the plan of the match", () => {
  it("reads only the joinable Tasks and reaches everything else by key, with no scan of sessions, workspaces or entities", async () => {
    const plan = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const [text, parameters] = buildBranchMatch(sql).compile();
        const rows = yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${text}`,
          parameters,
        );
        return rows.map((row) => row.detail);
      }),
    );
    const searches = (table: string) => plan.filter((line) => line.startsWith(`SEARCH ${table} `));
    const scans = plan.filter((line) => line.startsWith("SCAN "));
    // `INDEXED BY tasks_board_rank` makes it read the joinable Tasks and not the finished ones.
    expect(scans.filter((line) => /^SCAN tasks\b/.test(line))).toEqual([
      expect.stringMatching(/^SCAN tasks USING (COVERING )?INDEX tasks_board_rank/),
    ]);
    expect(searches("s")).toEqual([expect.stringMatching(/USING INDEX \w+ \(task_id=\?\)/)]);
    expect(searches("w")).toHaveLength(1);
    expect(searches("c")).toEqual([
      expect.stringContaining("checkouts_workspace (workspace_id=?)"),
    ]);
    expect(searches("e")).toEqual([
      expect.stringContaining("external_entities_head (<expr>=? AND <expr>=?)"),
    ]);
    // The only reads of a whole table are the joinable Tasks and the few rows of the branches.
    expect(scans.filter((line) => /^SCAN (s|w|c|r|e)\b/.test(line))).toEqual([]);
  });
});
