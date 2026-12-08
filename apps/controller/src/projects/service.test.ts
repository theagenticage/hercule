import { describe, expect, it } from "vitest";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/sql/SqlClient";
import { MAX_PROJECT_NAME_LENGTH } from "@hercule/contract";
import { CurrentActor, type Actor } from "../actor";
import { mintUuid, uuidFromString, uuidToString, withTransaction } from "../db";
import { TestDatabase } from "../db/testing";
import { AuditLogLayer, PlatformEventsLayer } from "../events";
import { ModelProfileLookupLayer } from "../model-profiles";
import { NotifierLayer } from "../notifications";
import { readEventsOfKind } from "../events/testing";
import { TaskService, TaskServiceLayer } from "../tasks";
import { ProjectService, ProjectServiceLayer, type ProjectPage, type QueryInput } from "./index";
import { TaskServicePortsLayer } from "../daemon/tasks";

type Deps = ProjectService | TaskService | SqlClient.SqlClient;

const layer = ProjectServiceLayer.pipe(
  Layer.provideMerge(ModelProfileLookupLayer),
  Layer.provideMerge(TaskServiceLayer),
  Layer.provideMerge(NotifierLayer),
  Layer.provideMerge(TaskServicePortsLayer),
  Layer.provideMerge(Layer.mergeAll(AuditLogLayer, PlatformEventsLayer)),
  Layer.provideMerge(TestDatabase),
);

const USER: Actor = {
  _tag: "user",
  userId: "0199e0e7-0000-7000-8000-000000000000",
  credential: { kind: "login", id: "0199e0e7-0001-7000-8000-000000000000", tokenHash: "x" },
};

/**
 * Runs an effect as the test user. Every test runs on a `TestClock`, so a test
 * that needs a later `updatedAt` moves the clock forward instead of depending
 * on real time passing between two writes.
 */
const run = <A, E>(effect: Effect.Effect<A, E, Deps>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provideService(CurrentActor, USER),
      Effect.provide(layer),
      Effect.provide(TestClock.layer()),
    ),
  );

/**
 * Casts input that a caller can send over the API but the types here rule out.
 * Rejecting such input is the service's job, so the test must be able to pass
 * it in.
 */
const castMalformedInput = <T>(input: unknown): T => input as T;

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const UNKNOWN_ID = "0199e0e7-9999-7000-8000-000000000000";

/** One minute, so two writes never get the same timestamp by accident. */
const A_MINUTE = 60_000;

/** The three `project.*` audit kinds these tests read back. */
const CREATED = "project.created";
const UPDATED = "project.updated";
const DELETED = "project.deleted";

/**
 * Returns the project snapshot in an event payload, under whatever key it is
 * stored. The tests check that the event holds the snapshot, not which key
 * holds it.
 */
const findSnapshot = (payload: Readonly<Record<string, unknown>>, id: string) =>
  Object.values(payload).find(
    (value): value is Record<string, unknown> =>
      typeof value === "object" && value !== null && (value as { id?: unknown }).id === id,
  );

interface Diff {
  readonly old: unknown;
  readonly new: unknown;
}

/** Returns every `{old, new}` pair in an update event's payload, at any depth. */
const collectDiffs = (value: unknown, found: Array<Diff> = []): Array<Diff> => {
  if (typeof value !== "object" || value === null) return found;
  const record = value as Record<string, unknown>;
  if ("old" in record && "new" in record) found.push({ old: record["old"], new: record["new"] });
  for (const child of Object.values(record)) collectDiffs(child, found);
  return found;
};

/** The stored row, read directly from the table, because a soft delete keeps it. */
interface ProjectRow {
  readonly id: Uint8Array;
  readonly name: string;
  readonly deleted_at: string | null;
}

const sortNames = (projects: ReadonlyArray<{ readonly name: string }>) =>
  projects.map((project) => project.name).sort();

describe("project CRUD, soft delete, and audit events", () => {
  it("creates, validates, updates with diffs, clears description, soft-deletes keeping task projectId, and audits only successes", async () => {
    await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const projects = yield* ProjectService;
        const tasks = yield* TaskService;

        // Invalid creates & unknown-id mutations write no events
        for (const bad of [
          projects.create({ name: "" }),
          projects.create({ name: "x".repeat(MAX_PROJECT_NAME_LENGTH + 1) }),
          projects.create(castMalformedInput({ description: "no name" })),
        ]) {
          expect(yield* Effect.flip(bad)).toMatchObject({ error: { code: "validation" } });
        }
        expect(
          yield* Effect.flip(projects.update({ id: UNKNOWN_ID, name: "Renamed" })),
        ).toMatchObject({
          error: { code: "not_found" },
        });
        expect(yield* Effect.flip(projects.delete(UNKNOWN_ID))).toMatchObject({
          error: { code: "not_found" },
        });
        expect(yield* readEventsOfKind(CREATED)).toEqual([]);
        expect(yield* readEventsOfKind(UPDATED)).toEqual([]);
        expect(yield* readEventsOfKind(DELETED)).toEqual([]);

        // Create with description + bare create
        const project = yield* projects.create({
          name: "Hercule",
          description: "The orchestration platform",
        });
        expect(project).toMatchObject({
          name: "Hercule",
          description: "The orchestration platform",
        });
        expect(project.id).toMatch(UUID_V7);
        expect(project.createdAt).toMatch(TIMESTAMP);
        expect(project.createdAt).toBe(project.updatedAt);
        expect(project.deletedAt).toBeUndefined();

        const bare = yield* projects.create({ name: "Bare" });
        expect(bare.name).toBe("Bare");
        expect(bare.id).toMatch(UUID_V7);

        const createdEntries = yield* readEventsOfKind(CREATED);
        expect(createdEntries).toHaveLength(2);
        expect(createdEntries[0]?.actor).toBe("user");
        expect(findSnapshot(createdEntries[0]?.payload ?? {}, project.id)).toMatchObject({
          id: project.id,
          name: "Hercule",
          description: "The orchestration platform",
        });

        // Empty update -> validation; no-op update -> returns unchanged with no event
        yield* TestClock.adjust(A_MINUTE);
        expect(yield* Effect.flip(projects.update({ id: project.id }))).toMatchObject({
          error: { code: "validation" },
        });
        const noop = yield* projects.update({
          id: project.id,
          name: "Hercule",
          description: "The orchestration platform",
        });
        expect(noop).toEqual(project);
        expect(yield* readEventsOfKind(UPDATED)).toEqual([]);

        // Real update changes updatedAt, keeps createdAt, audits diff only
        const renamed = yield* projects.update({ id: project.id, name: "New name" });
        expect(renamed.name).toBe("New name");
        expect(renamed.description).toBe("The orchestration platform");
        expect(renamed.createdAt).toBe(project.createdAt);
        expect(renamed.updatedAt > project.updatedAt).toBe(true);
        const updatedEntries = yield* readEventsOfKind(UPDATED);
        expect(updatedEntries).toHaveLength(1);
        expect(updatedEntries[0]?.actor).toBe("user");
        expect(collectDiffs(updatedEntries[0]?.payload)).toEqual([
          { old: "Hercule", new: "New name" },
        ]);
        expect(JSON.stringify(updatedEntries[0]?.payload)).not.toContain(
          "The orchestration platform",
        );

        // Clearing description with null
        yield* TestClock.adjust(A_MINUTE);
        const cleared = yield* projects.update({ id: project.id, description: null });
        expect(cleared.description).toBeUndefined();
        const afterClear = yield* readEventsOfKind(UPDATED);
        expect(collectDiffs(afterClear[1]?.payload)).toEqual([
          { old: "The orchestration platform", new: null },
        ]);

        // Task linked to project keeps project_id after soft delete
        const task = yield* tasks.create({
          title: "In a project that goes away",
          description: "d",
          projectId: project.id,
        });
        yield* TestClock.adjust(A_MINUTE);
        yield* projects.delete(project.id);

        expect(yield* Effect.flip(projects.read(project.id))).toMatchObject({
          error: { code: "not_found" },
        });
        expect(yield* Effect.flip(projects.delete(project.id))).toMatchObject({
          error: { code: "not_found" },
        });
        expect(sortNames((yield* projects.query({})).items)).toEqual(["Bare"]);

        const rows = yield* sql<ProjectRow>`SELECT id, name, deleted_at FROM projects
                                            WHERE id = ${uuidFromString(project.id)}`;
        expect(rows).toHaveLength(1);
        expect(rows[0]?.deleted_at).toMatch(TIMESTAMP);

        const taskRows = yield* sql<{ readonly project_id: Uint8Array | null }>`
          SELECT project_id FROM tasks WHERE id = ${uuidFromString(task.id)}`;
        expect(uuidToString(taskRows[0]!.project_id!)).toBe(project.id);

        const deletedEntries = yield* readEventsOfKind(DELETED);
        expect(deletedEntries).toHaveLength(1);
        expect(deletedEntries[0]?.actor).toBe("user");
        const snap = findSnapshot(deletedEntries[0]?.payload ?? {}, project.id);
        expect(snap).toMatchObject({ id: project.id, name: "New name" });
        expect(snap?.["deletedAt"]).toMatch(TIMESTAMP);
      }),
    );
  });
});

describe("project.query", () => {
  const walkPages = (input: QueryInput, limit: number) =>
    Effect.gen(function* () {
      const projects = yield* ProjectService;
      const seen: Array<string> = [];
      let cursor: string | undefined = undefined;
      for (;;) {
        const page: ProjectPage = yield* projects.query({
          ...input,
          limit,
          ...(cursor === undefined ? {} : { cursor }),
        });
        seen.push(...page.items.map((project) => project.name));
        if (page.nextCursor === undefined) return seen;
        cursor = page.nextCursor;
      }
    });

  it("sorts, pages across orders, and rejects bad sort fields, duplicate sort keys, and mismatched/damaged cursors", async () => {
    await run(
      Effect.gen(function* () {
        const projects = yield* ProjectService;
        for (const name of ["Docs", "Hercule", "Atlas", "Runner", "Web"]) {
          yield* projects.create({ name });
          yield* TestClock.adjust(A_MINUTE);
        }
        const all = ["Atlas", "Docs", "Hercule", "Runner", "Web"];
        expect((yield* projects.query({})).items.map((p) => p.name)).toEqual(all);
        expect(
          (yield* projects.query({ sort: [{ field: "createdAt" }] })).items.map((p) => p.name),
        ).toEqual(["Docs", "Hercule", "Atlas", "Runner", "Web"]);

        expect(yield* walkPages({}, 2)).toEqual(all);
        expect(yield* walkPages({ sort: [{ field: "name", direction: "desc" }] }, 2)).toEqual(
          [...all].reverse(),
        );
        expect(
          (yield* walkPages({ sort: [{ field: "updatedAt", direction: "desc" }] }, 1)).sort(),
        ).toEqual(all);

        const page = yield* projects.query({ limit: 2, sort: [{ field: "name" }] });
        const cursor = page.nextCursor ?? "";
        for (const bad of [
          projects.query(castMalformedInput({ sort: [{ field: "size" }] })),
          projects.query({ cursor, sort: [{ field: "name", direction: "desc" }] }),
          projects.query({ cursor, sort: [{ field: "createdAt" }] }),
          projects.query({ cursor: `${cursor}x` }),
        ]) {
          expect(yield* Effect.flip(bad)).toMatchObject({ error: { code: "validation" } });
        }

        const dupSort = yield* Effect.flip(
          projects.query({ sort: [{ field: "name" }, { field: "name", direction: "desc" }] }),
        );
        expect(dupSort).toMatchObject({ error: { code: "validation" } });
        const messages = (
          dupSort as { error: { details: { issues: ReadonlyArray<{ message: string }> } } }
        ).error.details.issues.map((issue) => issue.message);
        expect(messages).toContainEqual(expect.stringContaining("name appears more than once"));
      }),
    );
  });

  it("orders rows equal on the first key by the second, across pages of one row", async () => {
    const { walk, otherKeys } = await run(
      Effect.gen(function* () {
        const projects = yield* ProjectService;
        for (const name of ["Docs", "Atlas"]) yield* projects.create({ name });
        yield* TestClock.adjust(A_MINUTE);
        for (const name of ["Web", "Hercule", "Runner"]) yield* projects.create({ name });
        const sort = [
          { field: "updatedAt", direction: "desc" },
          { field: "name", direction: "asc" },
        ] as const;
        const page = yield* projects.query({ limit: 1, sort });
        return {
          walk: yield* walkPages({ sort }, 1),
          otherKeys: yield* Effect.flip(
            projects.query({
              cursor: page.nextCursor ?? "",
              sort: [{ field: "updatedAt", direction: "desc" }],
            }),
          ),
        };
      }),
    );
    expect(walk).toEqual(["Hercule", "Runner", "Web", "Atlas", "Docs"]);
    expect(otherKeys).toMatchObject({
      error: { code: "validation", details: { issues: [{ path: ["cursor"] }] } },
    });
  });
});

/** Inserts an empty Model Profile and returns its id. */
const insertModelProfile = (name: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const id = mintUuid();
    yield* withTransaction(
      sql,
      sql`INSERT INTO model_profiles (id, name, revision, body, created_at, updated_at)
          VALUES (${id}, ${name}, 1,
                  '{"accounts":[],"defaultEntry":null,"dismissedNewModels":[]}',
                  '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z')`,
    );
    return uuidToString(id);
  });

describe("a project's Model Profile", () => {
  it("omits unset modelProfileId, sets/preserves/updates/clears it with diffs, and rejects unknown profile ids", async () => {
    await run(
      Effect.gen(function* () {
        const projects = yield* ProjectService;
        const bare = yield* projects.create({ name: "Bare" });
        expect("modelProfileId" in (yield* projects.read(bare.id))).toBe(false);

        const first = yield* insertModelProfile("First");
        const second = yield* insertModelProfile("Second");

        // Unknown profile id rejected on create and update
        for (const bad of [
          projects.create({ name: "Other", modelProfileId: UNKNOWN_ID }),
          projects.update({ id: bare.id, modelProfileId: UNKNOWN_ID }),
        ]) {
          expect(yield* Effect.flip(bad)).toMatchObject({
            error: { code: "validation", details: { issues: [{ path: ["modelProfileId"] }] } },
          });
        }

        // Create, preserve on unrelated rename, update, clear
        const created = yield* projects.create({ name: "Hercule", modelProfileId: first });
        expect(created.modelProfileId).toBe(first);
        yield* TestClock.adjust(A_MINUTE);
        const renamed = yield* projects.update({ id: created.id, name: "Renamed" });
        expect(renamed.modelProfileId).toBe(first);
        const changed = yield* projects.update({ id: created.id, modelProfileId: second });
        expect(changed.modelProfileId).toBe(second);
        const cleared = yield* projects.update({ id: created.id, modelProfileId: null });
        expect("modelProfileId" in cleared).toBe(false);

        const entries = yield* readEventsOfKind(UPDATED);
        expect(entries.flatMap((entry) => collectDiffs(entry.payload))).toEqual([
          { old: "Hercule", new: "Renamed" },
          { old: first, new: second },
          { old: second, new: null },
        ]);
      }),
    );
  });
});
