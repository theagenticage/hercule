import { describe, expect, it } from "vitest";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/sql/SqlClient";
import {
  MEMORY_CORE_CAP,
  MEMORY_TOPIC_CAP,
  MEMORY_TOPIC_COUNT_CAP,
  type Grant,
} from "@hercule/contract";
import { CurrentActor, type Actor } from "../actor";
import { withTransaction } from "../db";
import { TestDatabase } from "../db/testing";
import { AuditLogLayer } from "../events";
import { readEventsOfKind } from "../events/testing";
import { MemoryService, MemoryServiceLayer, memoryRepository } from "./index";

type Deps = MemoryService | SqlClient.SqlClient;

const layer = MemoryServiceLayer.pipe(
  Layer.provideMerge(AuditLogLayer),
  Layer.provideMerge(TestDatabase),
);

const ASSISTANT = "0199e0e7-0000-7000-8000-0000000000a1";
const OTHER_ASSISTANT = "0199e0e7-0000-7000-8000-0000000000a2";
const UNKNOWN_ASSISTANT = "0199e0e7-0000-7000-8000-0000000000ff";
const AT = "2026-10-11T00:00:00.000Z";

const USER: Actor = {
  _tag: "user",
  userId: "0199e0e7-0000-7000-8000-000000000000",
  credential: { kind: "login", id: "0199e0e7-0001-7000-8000-000000000000", tokenHash: "x" },
};

const MEMORY_GRANTS: ReadonlyArray<Grant> = ["memory.read", "memory.write"];

/** A session of `assistantId`'s conversation, or a session outside any conversation for null. */
const buildSession = (assistantId: string | null): Actor => ({
  _tag: "session",
  sessionId: "0199e0e7-0000-7000-8000-00000000005e",
  profileId: "0199e0e7-0000-7000-8000-0000000000f0",
  grants: MEMORY_GRANTS,
  profileGrants: MEMORY_GRANTS,
  assistantId,
  agentId: assistantId,
});

const RUN: Actor = { _tag: "run", runId: "r1", stepId: "s1", workflowId: null };

/**
 * Inserts an assistant with an empty `core`, as `assistant.create` leaves
 * one. Only the rows memory reads are written.
 */
const insertAssistant = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const memory = yield* memoryRepository;
    const hex = id.replaceAll("-", "");
    yield* withTransaction(
      sql,
      Effect.gen(function* () {
        yield* sql`INSERT INTO agents (id, kind, name, system_prompt, provider_account_id, permission_profile_id,
                                       access_mode, model_selection, disallowed_tools,
                                       created_at, updated_at)
          VALUES (unhex(${hex}), 'assistant', 'Hercule', '', unhex(${hex}), unhex(${hex}),
                  'full-access', NULL, '[]', ${AT}, ${AT})`;
        yield* sql`INSERT INTO assistants (agent_id, heartbeat, rotation, reply, created_at)
          VALUES (unhex(${hex}), '{}', '{}', 'turn-end', ${AT})`;
        yield* memory.insert({
          assistantId: id,
          name: "core",
          gist: "",
          body: "",
          size: 0,
          at: AT,
          actor: "user",
        });
      }),
    );
  });

/** Runs an effect as `actor` against a database with two assistants. */
const runAs = <A, E>(actor: Actor, effect: Effect.Effect<A, E, Deps>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* insertAssistant(ASSISTANT);
      yield* insertAssistant(OTHER_ASSISTANT);
      return yield* Effect.provideService(effect, CurrentActor, actor);
    }).pipe(Effect.provide(layer), Effect.provide(TestClock.layer())),
  );

const run = <A, E>(effect: Effect.Effect<A, E, Deps>) => runAs(USER, effect);

const memory = MemoryService;

/** Returns the message of an API error, the text the caller reads. */
const readMessage = (error: unknown): string =>
  (error as { readonly error: { readonly message: string } }).error.message;

describe("memory.write", () => {
  it("creates and updates topics keeping gist, refuses gist on core, and audits size without body", async () => {
    const outcome = await run(
      Effect.gen(function* () {
        const service = yield* memory;
        yield* service.write({ id: ASSISTANT, name: "people", body: "Ada", gist: "who is who" });
        const updated = yield* service.write({
          id: ASSISTANT,
          name: "people",
          body: "Ada and Grace",
        });
        const coreGistError = yield* Effect.flip(
          service.write({ id: ASSISTANT, name: "core", body: "x", gist: "refused" }),
        );
        yield* service.write({ id: ASSISTANT, name: "secret", body: "the body text" });
        return { updated, coreGistError, entries: yield* readEventsOfKind("memory.written") };
      }),
    );

    expect(outcome.updated).toMatchObject({
      name: "people",
      body: "Ada and Grace",
      gist: "who is who",
      size: 13,
    });
    expect(outcome.coreGistError).toMatchObject({
      error: { code: "validation", details: { issues: [{ path: ["gist"] }] } },
    });
    expect(JSON.stringify(outcome.coreGistError)).toContain("core has no gist");
    const secretAudit = outcome.entries.at(-1)!;
    expect(secretAudit.payload).toEqual({ assistantId: ASSISTANT, name: "secret", size: 13 });
    expect(JSON.stringify(secretAudit)).not.toContain("the body text");
  });

  it("enforces optimistic versioning across writes, appends, expectedVersion 0, shrink guard ordering, and deleted/recreated topics", async () => {
    const outcome = await run(
      Effect.gen(function* () {
        const service = yield* memory;

        // Monotonic versions across write + append + matching expectedVersion.
        const created = yield* service.write({ id: ASSISTANT, name: "notes", body: "a" });
        const rewritten = yield* service.write({
          id: ASSISTANT,
          name: "notes",
          body: "b",
          expectedVersion: created.version,
        });
        const appended = yield* service.append({ id: ASSISTANT, name: "notes", body: "c" });
        const read = yield* service.read({ id: ASSISTANT, name: "notes" });

        // Stale write is refused with conflict and keeps newer text.
        const decRead = yield* service.write({ id: ASSISTANT, name: "decisions", body: "a" });
        const decAppended = yield* service.append({ id: ASSISTANT, name: "decisions", body: "b" });
        const staleRefused = yield* Effect.flip(
          service.write({
            id: ASSISTANT,
            name: "decisions",
            body: "x",
            expectedVersion: decRead.version,
          }),
        );
        const decStored = yield* service.read({ id: ASSISTANT, name: "decisions" });

        // Stale write fails with conflict before shrink guard.
        yield* service.write({ id: ASSISTANT, name: "big", body: "a".repeat(2_000) });
        const staleBeforeShrink = yield* Effect.flip(
          service.write({ id: ASSISTANT, name: "big", body: "", expectedVersion: 999 }),
        );

        // expectedVersion 0 creates when absent and conflicts when present.
        const fresh = yield* service.write({
          id: ASSISTANT,
          name: "fresh",
          body: "a",
          expectedVersion: 0,
        });
        const existsZero = yield* Effect.flip(
          service.write({ id: ASSISTANT, name: "fresh", body: "b", expectedVersion: 0 }),
        );

        // Deleted then recreated topic refuses stale version from prior incarnation.
        const oldCopy = yield* service.write({ id: ASSISTANT, name: "again", body: "old" });
        yield* service.delete({ id: ASSISTANT, name: "again" });
        const deletedRefused = yield* Effect.flip(
          service.write({
            id: ASSISTANT,
            name: "again",
            body: "b",
            expectedVersion: oldCopy.version,
          }),
        );
        yield* service.write({ id: ASSISTANT, name: "again", body: "new" });
        const recreatedRefused = yield* Effect.flip(
          service.write({
            id: ASSISTANT,
            name: "again",
            body: "from deleted copy",
            expectedVersion: oldCopy.version,
          }),
        );
        const againStored = yield* service.read({ id: ASSISTANT, name: "again" });

        return {
          created,
          rewritten,
          appended,
          read,
          decRead,
          decAppended,
          staleRefused,
          decStored,
          staleBeforeShrink,
          fresh,
          existsZero,
          deletedRefused,
          recreatedRefused,
          againStored,
        };
      }),
    );

    expect(outcome.created.version).toBeGreaterThan(0);
    expect(outcome.rewritten.version).toBeGreaterThan(outcome.created.version);
    expect(outcome.appended.version).toBeGreaterThan(outcome.rewritten.version);
    expect(outcome.read.version).toBe(outcome.appended.version);
    expect(outcome.rewritten.body).toBe("b");

    expect(outcome.staleRefused).toMatchObject({ error: { code: "conflict" } });
    expect(readMessage(outcome.staleRefused)).toBe(
      `topic "decisions" changed since you read it (version ${String(outcome.decAppended.version)}, you expected ${String(outcome.decRead.version)}); read it again and redo your edit`,
    );
    expect(outcome.decStored).toMatchObject({ body: "a\nb", version: outcome.decAppended.version });
    expect(outcome.staleBeforeShrink).toMatchObject({ error: { code: "conflict" } });

    expect(outcome.fresh).toMatchObject({ name: "fresh", body: "a" });
    expect(outcome.existsZero).toMatchObject({ error: { code: "conflict" } });
    expect(readMessage(outcome.existsZero)).toBe(
      'a topic named "fresh" already exists; read it, or write without expectedVersion to replace it',
    );

    expect(outcome.deletedRefused).toMatchObject({ error: { code: "conflict" } });
    expect(readMessage(outcome.deletedRefused)).toContain(
      "Write without expectedVersion to create it again",
    );
    expect(outcome.recreatedRefused).toMatchObject({ error: { code: "conflict" } });
    expect(outcome.againStored.body).toBe("new");
  });

  it("enforces core, topic, emoji character count, and topic-count caps", async () => {
    const outcome = await run(
      Effect.gen(function* () {
        const service = yield* memory;
        const atCap = yield* service.write({
          id: ASSISTANT,
          name: "core",
          body: "a".repeat(MEMORY_CORE_CAP),
        });
        const emojiAtCap = yield* service.write({
          id: ASSISTANT,
          name: "core",
          body: "🙂".repeat(MEMORY_CORE_CAP),
        });
        const coreOver = yield* Effect.flip(
          service.write({ id: ASSISTANT, name: "core", body: "a".repeat(MEMORY_CORE_CAP + 1) }),
        );
        const topicOver = yield* Effect.flip(
          service.write({ id: ASSISTANT, name: "decisions", body: "a".repeat(12_009) }),
        );
        for (let index = 0; index < MEMORY_TOPIC_COUNT_CAP; index += 1) {
          yield* service.write({ id: ASSISTANT, name: `topic ${String(index)}`, body: "x" });
        }
        const countOver = yield* Effect.flip(
          service.write({ id: ASSISTANT, name: "one too many", body: "x" }),
        );
        const rewritten = yield* service.write({ id: ASSISTANT, name: "topic 0", body: "y" });
        return { atCap, emojiAtCap, coreOver, topicOver, countOver, rewritten };
      }),
    );

    expect(outcome.atCap.size).toBe(MEMORY_CORE_CAP);
    expect(outcome.emojiAtCap.size).toBe(MEMORY_CORE_CAP);
    expect(outcome.coreOver).toMatchObject({
      error: {
        code: "cap_exceeded",
        details: { size: MEMORY_CORE_CAP + 1, cap: MEMORY_CORE_CAP },
      },
    });
    expect(readMessage(outcome.coreOver)).toMatch(/^core is 4,001 chars; cap is 4,000/);
    expect(readMessage(outcome.topicOver)).toMatch(
      /^topic "decisions" is 12,009 chars; cap is 12,000/,
    );
    expect(outcome.topicOver).toMatchObject({
      error: { details: { size: 12_009, cap: MEMORY_TOPIC_CAP } },
    });
    expect(outcome.countOver).toMatchObject({
      error: { code: "cap_exceeded", details: { count: 25, cap: MEMORY_TOPIC_COUNT_CAP } },
    });
    expect(outcome.rewritten.body).toBe("y");
  });

  it("enforces the shrink guard at 1,000 chars and allows exact half, under-1,000, or confirmed shrinks", async () => {
    const shrink = (name: string, before: number, after: number, confirmShrink?: boolean) =>
      Effect.gen(function* () {
        const service = yield* memory;
        yield* service.write({ id: ASSISTANT, name, body: "a".repeat(before) });
        return yield* service.write({
          id: ASSISTANT,
          name,
          body: "a".repeat(after),
          ...(confirmShrink === undefined ? {} : { confirmShrink }),
        });
      });

    const outcome = await run(
      Effect.gen(function* () {
        return {
          rejected: yield* Effect.flip(shrink("n1", 1_000, 499)),
          exactHalf: yield* shrink("n2", 1_000, 500),
          underThreshold: yield* shrink("n3", 999, 0),
          confirmed: yield* shrink("n4", 2_000, 10, true),
        };
      }),
    );

    expect(outcome.rejected).toMatchObject({
      error: { code: "shrink_rejected", details: { previousSize: 1_000, size: 499 } },
    });
    expect(readMessage(outcome.rejected)).toContain("from 1,000 to 499 chars");
    expect(readMessage(outcome.rejected)).toContain("discarding 501 chars");
    expect(readMessage(outcome.rejected)).toContain("confirmShrink: true");
    expect(readMessage(outcome.rejected)).toContain("--confirm-shrink true");
    expect(outcome.exactHalf.size).toBe(500);
    expect(outcome.underThreshold.size).toBe(0);
    expect(outcome.confirmed.size).toBe(10);
  });
});

describe("memory.append, delete, list, and search", () => {
  it("appends with newline joining, preserves gist, audits size, and refuses empty, missing, or over-cap appends", async () => {
    const outcome = await run(
      Effect.gen(function* () {
        const service = yield* memory;
        const fromEmpty = yield* service.append({ id: ASSISTANT, name: "core", body: "one" });
        const joined = yield* service.append({ id: ASSISTANT, name: "core", body: "two\n" });
        const afterNewline = yield* service.append({ id: ASSISTANT, name: "core", body: "three" });

        yield* service.write({ id: ASSISTANT, name: "people", body: "Ada", gist: "who" });
        const people = yield* service.append({ id: ASSISTANT, name: "people", body: "Grace" });
        const audit = yield* readEventsOfKind("memory.appended");

        const emptyErr = yield* Effect.flip(
          service.append({ id: ASSISTANT, name: "core", body: "" }),
        );
        const missingErr = yield* Effect.flip(
          service.append({ id: ASSISTANT, name: "missing", body: "x" }),
        );
        yield* service.write({ id: ASSISTANT, name: "core", body: "a".repeat(MEMORY_CORE_CAP) });
        const capErr = yield* Effect.flip(
          service.append({ id: ASSISTANT, name: "core", body: "b" }),
        );

        return {
          bodies: [fromEmpty.body, joined.body, afterNewline.body],
          people,
          audit,
          emptyErr,
          missingErr,
          capErr,
        };
      }),
    );

    expect(outcome.bodies).toEqual(["one", "one\ntwo\n", "one\ntwo\nthree"]);
    expect(outcome.people).toMatchObject({ gist: "who", body: "Ada\nGrace", size: 9 });
    expect(outcome.audit.at(-1)!.payload).toEqual({
      assistantId: ASSISTANT,
      name: "people",
      size: 9,
    });
    expect(outcome.emptyErr).toMatchObject({
      error: { code: "validation", details: { issues: [{ path: ["body"] }] } },
    });
    expect(outcome.missingErr).toMatchObject({ error: { code: "not_found" } });
    expect(readMessage(outcome.missingErr)).toContain("hercule memory write");
    // The joining newline counts too.
    expect(outcome.capErr).toMatchObject({
      error: { code: "cap_exceeded", details: { size: MEMORY_CORE_CAP + 2 } },
    });
  });

  it("deletes topics with audit, refuses deleting core or missing topics, lists core first, and searches within one assistant", async () => {
    const outcome = await run(
      Effect.gen(function* () {
        const service = yield* memory;
        yield* service.write({
          id: ASSISTANT,
          name: "core",
          body: "Rogier prefers short answers. He lives in Amsterdam.",
        });
        yield* service.write({ id: ASSISTANT, name: "zebra", body: "Flights to Amsterdam." });
        yield* service.write({ id: ASSISTANT, name: "alpha", body: "No cilantro.", gist: "first" });
        yield* service.write({ id: OTHER_ASSISTANT, name: "core", body: "Amsterdam too." });

        const indexBefore = yield* service.list({ id: ASSISTANT });
        const unknownList = yield* Effect.flip(service.list({ id: UNKNOWN_ASSISTANT }));
        const matches = yield* service.search({ id: ASSISTANT, text: "amsterdam" });
        const punctuationOnly = yield* service.search({ id: ASSISTANT, text: "!!" });

        const coreDeleteErr = yield* Effect.flip(service.delete({ id: ASSISTANT, name: "core" }));
        const missingDeleteErr = yield* Effect.flip(
          service.delete({ id: ASSISTANT, name: "missing" }),
        );
        yield* service.write({ id: ASSISTANT, name: "old", body: "abc" });
        yield* service.delete({ id: ASSISTANT, name: "old" });
        const indexAfter = yield* service.list({ id: ASSISTANT });
        const deletedAudit = yield* readEventsOfKind("memory.deleted");

        return {
          indexBefore,
          unknownList,
          matches,
          punctuationOnly,
          coreDeleteErr,
          missingDeleteErr,
          indexAfter,
          deletedAudit,
        };
      }),
    );

    expect(outcome.indexBefore).toEqual([
      { name: "core", gist: "", size: 52 },
      { name: "alpha", gist: "first", size: 12 },
      { name: "zebra", gist: "", size: 21 },
    ]);
    expect(outcome.unknownList).toMatchObject({ error: { code: "not_found" } });
    expect(outcome.matches.map((match) => match.name).sort()).toEqual(["core", "zebra"]);
    expect(outcome.matches.find((match) => match.name === "zebra")?.snippets).toEqual([
      "Flights to Amsterdam.",
    ]);
    expect(outcome.punctuationOnly).toEqual([]);
    expect(outcome.coreDeleteErr).toMatchObject({
      error: { code: "validation", details: { issues: [{ path: ["name"] }] } },
    });
    expect(JSON.stringify(outcome.coreDeleteErr)).toContain("empty body");
    expect(outcome.missingDeleteErr).toMatchObject({ error: { code: "not_found" } });
    expect(outcome.indexAfter.map((entry) => entry.name)).toEqual(["core", "alpha", "zebra"]);
    expect(outcome.deletedAudit[0]!.payload).toEqual({
      assistantId: ASSISTANT,
      name: "old",
      size: 3,
    });
  });
});

describe("the scope of a caller", () => {
  const readCore = (id: string) =>
    Effect.flatMap(memory, (service) => service.read({ id, name: "core" }));

  it("scopes sessions to their own assistant (including me), refuses other assistants before existence checks, and lets the user reach any assistant", async () => {
    const outcome = await run(
      Effect.gen(function* () {
        const service = yield* memory;
        const asSession = <A, E, R>(actor: Actor, eff: Effect.Effect<A, E, R>) =>
          Effect.provideService(eff, CurrentActor, actor);

        // Session writes via "me" and reads via its own assistant id.
        const session = buildSession(ASSISTANT);
        yield* asSession(session, service.write({ id: "me", name: "core", body: "mine" }));
        const ownRead = yield* asSession(session, readCore(ASSISTANT));

        // Session is refused reading/writing another assistant (even a missing topic) before existence checks.
        const otherRead = yield* asSession(session, Effect.flip(readCore(OTHER_ASSISTANT)));
        const otherWrite = yield* asSession(
          session,
          Effect.flip(service.write({ id: OTHER_ASSISTANT, name: "core", body: "x" })),
        );
        const otherMissing = yield* asSession(
          session,
          Effect.flip(service.read({ id: OTHER_ASSISTANT, name: "no such topic" })),
        );

        // "me" is refused from user, non-conversation session, and run.
        const meErrors: Array<unknown> = [];
        for (const actor of [USER, buildSession(null), RUN]) {
          meErrors.push(yield* asSession(actor, Effect.flip(readCore("me"))));
        }

        // User can reach any assistant by id.
        const userReadOther = yield* readCore(OTHER_ASSISTANT);

        return { ownRead, otherRead, otherWrite, otherMissing, meErrors, userReadOther };
      }),
    );

    expect(outcome.ownRead).toMatchObject({ name: "core", body: "mine" });
    expect(outcome.otherRead).toMatchObject({
      error: { code: "forbidden", details: { grant: "memory.read" } },
    });
    expect(outcome.otherWrite).toMatchObject({
      error: { code: "forbidden", details: { grant: "memory.write" } },
    });
    expect(outcome.otherMissing).toMatchObject({ error: { code: "forbidden" } });
    for (const error of outcome.meErrors) {
      expect(error).toMatchObject({
        error: { code: "validation", details: { issues: [{ path: ["id"] }] } },
      });
    }
    expect(outcome.userReadOther.name).toBe("core");
  });
});
