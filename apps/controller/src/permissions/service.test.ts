import { describe, expect, it } from "vitest";
import { Effect, Layer, Option } from "effect";
import type { Grant } from "@hercule/contract";
import * as SqlClient from "effect/sql/SqlClient";
import { CurrentActor, type Actor } from "../actor";
import { withTransaction } from "../db";
import { TestDatabase } from "../db/testing";
import { AuditLogLayer } from "../events";
import { readEventsOfKind } from "../events/testing";
import { PermissionProfiles, PermissionProfilesLayer } from "./profiles";
import { Profiles, ProfilesLayer, requireMayAssignAgentProfile } from "./service";
import { SessionTokensLayer } from "./tokens";

type Deps = Profiles | PermissionProfiles | SqlClient.SqlClient;

const layer = ProfilesLayer.pipe(
  Layer.provideMerge(Layer.mergeAll(PermissionProfilesLayer, AuditLogLayer, SessionTokensLayer)),
  Layer.provideMerge(TestDatabase),
);

const USER: Actor = {
  _tag: "user",
  userId: "0199e0e7-0000-7000-8000-000000000000",
  credential: { kind: "login", id: "0199e0e7-0001-7000-8000-000000000000", tokenHash: "x" },
};

const run = <A, E>(effect: Effect.Effect<A, E, Deps>) =>
  Effect.runPromise(effect.pipe(Effect.provideService(CurrentActor, USER), Effect.provide(layer)));

const READER: ReadonlyArray<Grant> = ["task.read", "run.read"];

describe("profile CRUD and querying", () => {
  it("creates, reads, updates (including shipped), rejects conflicts/empty patches/unknown ids without auditing failures", async () => {
    await run(
      Effect.gen(function* () {
        const profiles = yield* Profiles;
        const store = yield* PermissionProfiles;
        const sql = yield* SqlClient.SqlClient;

        // Create + audit
        const created = yield* profiles.create({ name: "reviewer", grants: READER });
        expect(created).toMatchObject({ name: "reviewer", grants: READER, shipped: false });
        expect(created.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-/);
        expect(created.createdAt).toBe(created.updatedAt);
        const createdEvents = yield* readEventsOfKind("profile.created");
        expect(createdEvents).toHaveLength(1);
        expect(createdEvents[0]?.actor).toBe("user");
        expect(createdEvents[0]?.payload).toEqual({ id: created.id, name: "reviewer" });

        // Duplicate create fails with conflict and writes no event
        const dupCreate = yield* Effect.flip(profiles.create({ name: "reviewer", grants: [] }));
        expect(dupCreate).toMatchObject({ error: { code: "conflict" } });
        expect(yield* readEventsOfKind("profile.created")).toHaveLength(1);

        // Empty update fails with validation and writes no event
        const emptyPatch = yield* Effect.flip(profiles.update({ id: created.id }));
        expect(emptyPatch).toMatchObject({ error: { code: "validation" } });
        expect(yield* readEventsOfKind("profile.updated")).toEqual([]);

        // Partial update keeps unspecified fields; duplicate name update conflicts
        const other = yield* profiles.create({ name: "temp", grants: [] });
        const renamed = yield* profiles.update({ id: created.id, name: "auditor" });
        expect(renamed).toMatchObject({ name: "auditor", grants: READER });
        const dupUpdate = yield* Effect.flip(profiles.update({ id: other.id, name: "auditor" }));
        expect(dupUpdate).toMatchObject({ error: { code: "conflict" } });

        // Shipped profile is editable
        yield* withTransaction(sql, store.ensureShipped("worker", ["task.read"]));
        const shipped = Option.getOrThrow(yield* store.getByName("worker"));
        const changedShipped = yield* profiles.update({ id: shipped.id, grants: READER });
        expect(changedShipped).toMatchObject({ name: "worker", grants: READER, shipped: true });

        // Unknown id on read and update -> not_found
        const missing = "0199e0e7-9999-7000-8000-000000000000";
        expect(yield* Effect.flip(profiles.read({ id: missing }))).toMatchObject({
          error: { code: "not_found" },
        });
        expect(yield* Effect.flip(profiles.update({ id: missing, name: "x" }))).toMatchObject({
          error: { code: "not_found" },
        });
      }),
    );
  });

  it("queries by name asc/desc with cursor paging, and rejects invalid cursors and duplicate sort fields", async () => {
    await run(
      Effect.gen(function* () {
        const profiles = yield* Profiles;
        for (const name of ["charlie", "alpha", "bravo"]) {
          yield* profiles.create({ name, grants: [] });
        }
        const first = yield* profiles.query({ limit: 2 });
        expect(first.items.map((p) => p.name)).toEqual(["alpha", "bravo"]);
        expect(first.nextCursor).toBeDefined();
        const second = yield* profiles.query({ limit: 2, cursor: first.nextCursor! });
        expect(second.items.map((p) => p.name)).toEqual(["charlie"]);
        expect(second.nextCursor).toBeUndefined();

        const desc = yield* profiles.query({ sort: [{ field: "name", direction: "desc" }] });
        expect(desc.items.map((p) => p.name)).toEqual(["charlie", "bravo", "alpha"]);

        const badCursor = yield* Effect.flip(profiles.query({ cursor: "not-a-cursor" }));
        expect(badCursor).toMatchObject({
          error: { code: "validation", details: { issues: [{ path: ["cursor"] }] } },
        });
        const dupSort = yield* Effect.flip(
          profiles.query({ sort: [{ field: "name" }, { field: "name", direction: "desc" }] }),
        );
        expect(dupSort).toMatchObject({ error: { code: "validation" } });
        expect(JSON.stringify(dupSort)).toMatch(/name appears more than once/);
      }),
    );
  });
});

/**
 * A session on a profile that holds `permission.write`, as the shipped
 * `unrestricted` profile does. Its profile id names no row: the guard reads
 * only the profile being changed.
 */
const SESSION: Actor = {
  _tag: "session",
  sessionId: "0199e0e7-0002-7000-8000-000000000000",
  profileId: "0199e0e7-0003-7000-8000-000000000000",
  grants: ["permission.write", "skill.write", "skill.apply", "mcp.manage"],
  profileGrants: ["permission.write", "skill.write", "skill.apply", "mcp.manage"],
  assistantId: null,
  agentId: null,
};

/**
 * Checks that `error` is the refusal of a grant only the user gives to a
 * session: a 403 naming `permission.write`, whose message says only the user
 * gives it and names all three grants.
 */
const expectUserOnlyGrantRefusal = (error: unknown) =>
  expect(error).toMatchObject({
    error: {
      code: "forbidden",
      details: { grant: "permission.write" },
      message: expect.stringMatching(
        /^Only the user gives a profile `skill\.write`, `skill\.apply`, `mcp\.manage` or `entity\.link`/,
      ) as unknown,
    },
  });

/** Runs `effect` as the session, from inside a test that runs as the user. */
const asSession = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provideService(CurrentActor, SESSION));

describe("user-only grants (skill.write, skill.apply, mcp.manage, entity.link)", () => {
  it("refuses a session creating or adding user-only grants, allows keeping/removing/non-privileged/user writes, and returns not_found for unknown ids", async () => {
    await run(
      Effect.gen(function* () {
        const profiles = yield* Profiles;

        // Session cannot create profiles with user-only grants
        for (const [name, grants] of [
          ["a", ["task.read", "skill.write"] as ReadonlyArray<Grant>],
          ["b", ["skill.apply"] as ReadonlyArray<Grant>],
          ["c", ["mcp.manage"] as ReadonlyArray<Grant>],
        ] as const) {
          expectUserOnlyGrantRefusal(
            yield* Effect.flip(asSession(profiles.create({ name, grants }))),
          );
        }

        // Session can create a profile without them
        const safe = yield* asSession(
          profiles.create({ name: "reader", grants: ["task.read", "skill.read"] }),
        );
        expect(safe.grants).toEqual(["task.read", "skill.read"]);

        // Session cannot add them via update (and leaves profile unchanged)
        const reviewer = yield* profiles.create({ name: "reviewer", grants: READER });
        for (const extra of ["skill.write", "skill.apply", "mcp.manage"] as const) {
          expectUserOnlyGrantRefusal(
            yield* Effect.flip(
              asSession(profiles.update({ id: reviewer.id, grants: [...READER, extra] })),
            ),
          );
        }
        expect((yield* profiles.read({ id: reviewer.id })).grants).toEqual(READER);

        // Session can keep or remove them on a profile that already holds them
        const applier = yield* profiles.create({
          name: "applier",
          grants: ["skill.write", "skill.apply"],
        });
        const kept = yield* asSession(
          profiles.update({ id: applier.id, grants: ["task.read", "skill.write", "skill.apply"] }),
        );
        expect(kept.grants).toEqual(["task.read", "skill.write", "skill.apply"]);
        const removed = yield* asSession(
          profiles.update({ id: applier.id, grants: ["task.read"] }),
        );
        expect(removed.grants).toEqual(["task.read"]);

        // User can create and update with them
        const userCreated = yield* profiles.create({ name: "u-applier", grants: ["skill.apply"] });
        expect(userCreated.grants).toEqual(["skill.apply"]);
        const userUpdated = yield* profiles.update({
          id: reviewer.id,
          grants: [...READER, "skill.write"],
        });
        expect(userUpdated.grants).toEqual([...READER, "skill.write"]);

        // Unknown profile id returns not_found, not forbidden
        const unknownErr = yield* Effect.flip(
          asSession(
            profiles.update({
              id: "0199e0e7-9999-7000-8000-000000000000",
              grants: ["skill.apply"],
            }),
          ),
        );
        expect(unknownErr).toMatchObject({ error: { code: "not_found" } });
      }),
    );
  });

  it("requireMayAssignAgentProfile refuses sessions for user-only grants and allows non-privileged, user, and run actors", async () => {
    const errors = await Effect.runPromise(
      Effect.all(
        [
          Effect.flip(requireMayAssignAgentProfile(SESSION, ["task.read", "skill.write"])),
          Effect.flip(requireMayAssignAgentProfile(SESSION, ["skill.apply"])),
          Effect.flip(requireMayAssignAgentProfile(SESSION, ["mcp.manage"])),
        ],
        { concurrency: 1 },
      ),
    );
    for (const error of errors) {
      expect(error).toMatchObject({
        error: {
          code: "forbidden",
          details: { grant: "agent.write" },
          message: expect.stringMatching(
            /^Only the user puts an Agent or an assistant on a profile that holds `skill\.write`, `skill\.apply`, `mcp\.manage` or `entity\.link`.*ask the user/,
          ) as unknown,
        },
      });
    }

    const runActor: Actor = { _tag: "run", runId: "r", stepId: "s", workflowId: null };
    await Effect.runPromise(
      Effect.all([
        requireMayAssignAgentProfile(SESSION, ["task.read", "skill.read"]),
        requireMayAssignAgentProfile(USER, ["skill.write", "skill.apply"]),
        requireMayAssignAgentProfile(runActor, ["skill.write", "skill.apply"]),
      ]),
    );
  });
});
