/**
 * Tests how the host decides a lookup: what `recognize` hands out, which
 * Connections `search` and `resolve` ask, and the one answer they give. The
 * plugins are fakes whose lookups answer from a table, so nothing here
 * touches a network. The database, the host and the Connections are real.
 */
import { describe, expect, it } from "vitest";
import { Deferred, Effect, Exit, Fiber, Layer, Logger, Redacted } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";
import {
  AuthError,
  PluginError,
  SourceRateLimited,
  type EntityBlockDraft,
  type EntityChangesDraft,
  type EntityReviewThreadsDraft,
  type PublishedComment,
  type EntityLookup,
  type EntityLookupContext,
  type EntityObservation,
  type EntityRecognition,
  type EntityResolution,
  type IngestConnection,
} from "@hercule/plugin-host";
import { connectionRepository } from "../connections";
import type { ConnectionStatus } from "@hercule/contract";
import { withTransaction } from "../db";
import { Secrets } from "../secrets";
import { PluginHost, Plugins } from "./index";
import { EntityLookups, EntityLookupsLayer } from "./entity-lookups";
import { asUser, buildLookupPlugin, buildPluginStack, insertLookupConnection } from "./testing";

/** What a fake Connection does when asked, by the Connection's account id. */
type Behavior<A> = (
  accountId: string,
) => Effect.Effect<A, AuthError | PluginError | SourceRateLimited>;

interface FakeLookup {
  readonly lookup: EntityLookup;
  /** The account id of every `search` and `resolve` call, in order. */
  readonly calls: Array<string>;
  /** The targets `resolve` received. */
  readonly targets: Array<EntityRecognition>;
  /** The context of every `resolve` call, in order. */
  readonly contexts: Array<EntityLookupContext>;
  recognitions: ReadonlyArray<EntityRecognition>;
  /** Makes `recognize` throw, as a broken plugin does. */
  recognizeThrows: boolean;
  search: Behavior<ReadonlyArray<EntityObservation>>;
  resolve: Behavior<EntityResolution>;
  readBlocks: Behavior<ReadonlyArray<EntityBlockDraft>>;
  readFiles: Behavior<EntityChangesDraft>;
  readReviewThreads: Behavior<EntityReviewThreadsDraft>;
  publishComment: Behavior<PublishedComment>;
  /** The ref and cursor of every `readFiles` call, and the ref of every `readReviewThreads` call. */
  readonly reads: Array<string>;
}

const buildObservation = (ref: string): EntityObservation => ({
  kind: "ticket",
  ref,
  title: `Title of ${ref}`,
  url: `https://tracker.example/${ref}`,
  lifecycle: "open",
  fields: {},
  concerns: [],
  sourceUpdatedAt: "2026-01-01T00:00:00Z",
});

/**
 * Builds a lookup that records its calls. `withOptionalReads` false leaves out
 * the optional `readBlocks` hook and the `changeReview` facet.
 */
const buildFakeLookup = (withOptionalReads = true): FakeLookup => {
  const fake: FakeLookup = {
    calls: [],
    targets: [],
    contexts: [],
    recognitions: [],
    recognizeThrows: false,
    search: () => Effect.succeed([]),
    resolve: () => Effect.succeed({ missing: "unknown" }),
    readBlocks: () => Effect.succeed([]),
    readFiles: () => Effect.fail(new PluginError({ message: "not scripted" })),
    readReviewThreads: () => Effect.fail(new PluginError({ message: "not scripted" })),
    publishComment: () => Effect.fail(new PluginError({ message: "not scripted" })),
    reads: [],
    lookup: {
      recognize: () => {
        if (fake.recognizeThrows) throw new Error("boom");
        return fake.recognitions;
      },
      search: (connection: IngestConnection) =>
        Effect.suspend(() => {
          fake.calls.push(connection.accountId);
          return fake.search(connection.accountId);
        }),
      resolve: (connection: IngestConnection, context, target) =>
        Effect.suspend(() => {
          fake.calls.push(connection.accountId);
          fake.contexts.push(context);
          fake.targets.push(target);
          return fake.resolve(connection.accountId);
        }),
      ...(withOptionalReads
        ? {
            readBlocks: (connection: IngestConnection) =>
              Effect.suspend(() => {
                fake.calls.push(connection.accountId);
                return fake.readBlocks(connection.accountId);
              }),
            changeReview: {
              readFiles: (connection: IngestConnection, _context, ref, cursor) =>
                Effect.suspend(() => {
                  fake.calls.push(connection.accountId);
                  fake.reads.push(`${ref} ${String(cursor)}`);
                  return fake.readFiles(connection.accountId);
                }),
              readReviewThreads: (connection: IngestConnection, _context, ref) =>
                Effect.suspend(() => {
                  fake.calls.push(connection.accountId);
                  fake.reads.push(ref);
                  return fake.readReviewThreads(connection.accountId);
                }),
              publishComment: (connection: IngestConnection) =>
                Effect.suspend(() => {
                  fake.calls.push(connection.accountId);
                  return fake.publishComment(connection.accountId);
                }),
            },
          }
        : {}),
    },
  };
  return fake;
};

const layer = EntityLookupsLayer.pipe(Layer.provideMerge(buildPluginStack()));

/** Boots `plugin` with the fake lookup, inserts one Connection per account id, and runs the test body. */
const runWith = <A>(
  accounts: ReadonlyArray<string | readonly [string, ConnectionStatus]>,
  body: (
    fake: FakeLookup,
    lookups: EntityLookups["Service"],
  ) => Effect.Effect<A, never, SqlClient.SqlClient | Plugins | Secrets>,
  withOptionalReads = true,
): Promise<A> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fake = buildFakeLookup(withOptionalReads);
      const host = yield* PluginHost;
      yield* host.boot([buildLookupPlugin("tracker", fake.lookup)]);
      for (const [index, account] of accounts.entries()) {
        const [accountId, status] = typeof account === "string" ? [account, undefined] : account;
        yield* insertLookupConnection("tracker", accountId, index, status);
      }
      return yield* body(fake, yield* EntityLookups);
    }).pipe(Effect.provide(layer), Effect.provide(TestClock.layer())) as Effect.Effect<A>,
  );

const scoped: EntityRecognition = {
  recognized: "scoped",
  form: "identifier",
  identifier: "SHOP-1",
};

const byRef: EntityRecognition = {
  recognized: "ref",
  form: "url",
  ref: "tracker:ticket:1",
  kind: "tracker/ticket",
};

describe("recognize", () => {
  it("qualifies kinds without calling out, logs warnings when recognize throws, and lists only link-capable plugins", async () => {
    await runWith(["a"], (fake, lookups) =>
      Effect.gen(function* () {
        fake.recognitions = [
          { recognized: "ref", form: "url", ref: "tracker:ticket:1", kind: "ticket" },
          { recognized: "scoped", form: "identifier", identifier: "SHOP-1" },
        ];
        const found = yield* lookups.recognize("see SHOP-1");
        expect(found).toEqual([
          {
            pluginId: "tracker",
            recognition: {
              recognized: "ref",
              form: "url",
              ref: "tracker:ticket:1",
              kind: "tracker/ticket",
            },
          },
          { pluginId: "tracker", recognition: scoped },
        ]);
        expect("kind" in (found[1]?.recognition ?? {})).toBe(false);
        expect(fake.calls).toEqual([]);
      }),
    );

    const logged: Array<string> = [];
    await runWith(["a"], (fake, lookups) =>
      Effect.gen(function* () {
        fake.recognizeThrows = true;
        expect(yield* lookups.recognize("see SHOP-1")).toEqual([]);
      }).pipe(
        Effect.provide(
          Logger.layer([
            Logger.make<unknown, void>(({ message }) => {
              logged.push(String(message));
            }),
          ]),
        ),
      ),
    );
    expect(logged.join("\n")).toContain("tracker");
    expect(logged.join("\n")).toContain("boom");

    await Effect.runPromise(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        yield* host.boot([
          buildLookupPlugin("tracker", buildFakeLookup().lookup),
          buildLookupPlugin("bare", undefined),
        ]);
        const lookups = yield* EntityLookups;
        expect(yield* lookups.listLinkSources()).toEqual(["tracker"]);
      }).pipe(Effect.provide(layer)),
    );
  });
});

describe("resolve", () => {
  it("resolves scoped recognitions across agreement, ambiguity, failures, auth errors, and out-of-scope Connections", async () => {
    const agreed = await runWith(["a", "b"], (fake, lookups) => {
      fake.resolve = () => Effect.succeed({ found: buildObservation("tracker:ticket:1") });
      return lookups.resolve("tracker", scoped);
    });
    expect(agreed).toMatchObject({ found: { observation: { ref: "tracker:ticket:1" } } });

    const ambiguous = await runWith(["a", "b"], (fake, lookups) => {
      fake.resolve = (account) =>
        Effect.succeed({
          found: buildObservation(account === "a" ? "tracker:ticket:1" : "tracker:ticket:2"),
        });
      return lookups.resolve("tracker", scoped);
    });
    expect(ambiguous).toEqual({ ambiguous: ["tracker:ticket:1", "tracker:ticket:2"] });

    for (const err of [
      new PluginError({ message: "boom" }),
      new AuthError({ message: "rejected" }),
    ]) {
      const incomplete = await runWith(["a", "b"], (fake, lookups) => {
        fake.resolve = (account) =>
          account === "a"
            ? Effect.succeed({ found: buildObservation("tracker:ticket:1") })
            : Effect.fail(err);
        return lookups.resolve("tracker", scoped);
      });
      expect(incomplete, err._tag).toEqual({ incomplete: true });
    }

    const ruledOut = await runWith(["a", "b"], (fake, lookups) => {
      fake.resolve = (account) =>
        account === "a"
          ? Effect.succeed({ found: buildObservation("tracker:ticket:1") })
          : Effect.succeed({ outOfScope: true });
      return lookups.resolve("tracker", scoped);
    });
    expect(ruledOut).toMatchObject({ found: { observation: { ref: "tracker:ticket:1" } } });
  });

  it("resolves ref recognitions oldest-first, picks firmest missing, reports incomplete on failure or limit of 8, and filters eligible Connections", async () => {
    const firstMatch = await runWith(["a", "b", "c"], (fake, lookups) =>
      Effect.gen(function* () {
        fake.resolve = (account) =>
          account === "a"
            ? Effect.fail(new PluginError({ message: "boom" }))
            : Effect.succeed({ found: buildObservation("tracker:ticket:1") });
        const answer = yield* lookups.resolve("tracker", byRef);
        return { answer, calls: fake.calls, targets: fake.targets };
      }),
    );
    expect(firstMatch.answer).toMatchObject({
      found: { observation: { ref: "tracker:ticket:1" } },
    });
    expect(firstMatch.calls).toEqual(["a", "b"]);
    expect(firstMatch.targets[0]).toMatchObject({ kind: "ticket" });

    const missingTable: ReadonlyArray<
      readonly [Record<string, "inaccessible" | "unknown" | "not-found">, string]
    > = [
      [{ a: "not-found", b: "unknown", c: "inaccessible" }, "inaccessible"],
      [{ a: "not-found", b: "unknown", c: "not-found" }, "unknown"],
      [{ a: "not-found", b: "not-found", c: "not-found" }, "not-found"],
    ];
    for (const [says, expected] of missingTable) {
      const answer = await runWith(["a", "b", "c"], (fake, lookups) => {
        fake.resolve = (account) => Effect.succeed({ missing: says[account] ?? "unknown" });
        return lookups.resolve("tracker", byRef);
      });
      expect(answer, expected).toEqual({ missing: expected });
    }

    const failedAndMissing = await runWith(["a", "b"], (fake, lookups) => {
      fake.resolve = (account) =>
        account === "a"
          ? Effect.fail(new PluginError({ message: "boom" }))
          : Effect.succeed({ missing: "not-found" });
      return lookups.resolve("tracker", byRef);
    });
    expect(failedAndMissing).toEqual({ incomplete: true });

    const nineAccounts = Array.from({ length: 9 }, (_, index) => `c${String(index)}`);
    const limited = await runWith(nineAccounts, (fake, lookups) =>
      Effect.gen(function* () {
        fake.resolve = () => Effect.succeed({ missing: "not-found" });
        const answer = yield* lookups.resolve("tracker", byRef);
        return { answer, calls: fake.calls };
      }),
    );
    expect(limited.answer).toEqual({ incomplete: true });
    expect(limited.calls).toHaveLength(8);
    expect(limited.calls).not.toContain("c8");

    const eligible = await Effect.runPromise(
      Effect.gen(function* () {
        const target = buildFakeLookup();
        const mentioner = buildFakeLookup();
        target.resolve = () => Effect.succeed({ found: buildObservation("tracker:ticket:1") });
        mentioner.resolve = () => Effect.succeed({ found: buildObservation("other:ticket:1") });
        const host = yield* PluginHost;
        yield* host.boot([
          buildLookupPlugin("tracker", target.lookup),
          buildLookupPlugin("other", mentioner.lookup),
        ]);
        const connection = yield* insertLookupConnection("tracker", "t-ok", 1);
        yield* insertLookupConnection("tracker", "t-reauth", 0, "needs-reauth");
        yield* insertLookupConnection("tracker", "t-disabled", 0, "disabled");
        yield* insertLookupConnection("other", "o-1", 0);
        const lookups = yield* EntityLookups;
        const answer = yield* lookups.resolve("tracker", byRef);
        return { answer, connection, asked: target.calls, askedOther: mentioner.calls };
      }).pipe(Effect.provide(layer), Effect.provide(TestClock.layer())),
    );
    expect(eligible.answer).toEqual({
      found: {
        connectionId: eligible.connection.id,
        observation: buildObservation("tracker:ticket:1"),
      },
    });
    expect(eligible.asked).toEqual(["t-ok"]);
    expect(eligible.askedOther).toEqual([]);

    expect(
      await runWith([["a", "error"]], (fake, lookups) => {
        fake.resolve = () => Effect.succeed({ missing: "not-found" });
        return lookups.resolve("tracker", byRef);
      }),
    ).toEqual({ missing: "not-found" });

    expect(
      await runWith([["a", "disabled"]], (_fake, lookups) => lookups.resolve("tracker", byRef)),
    ).toEqual({ unavailable: true });
    expect(await runWith(["a"], (_fake, lookups) => lookups.resolve("unknown", byRef))).toEqual({
      unavailable: true,
    });
  });

  it("enforces the 8-second deadline and distinguishes incomplete from unavailable on timeouts", async () => {
    const budgetExceeded = await runWith(["a", "b", "c"], (fake, lookups) =>
      Effect.gen(function* () {
        fake.resolve = (account) =>
          account === "a"
            ? Effect.sleep("7 seconds").pipe(Effect.as({ missing: "not-found" } as const))
            : Effect.sleep("2 seconds").pipe(Effect.as({ missing: "not-found" } as const));
        const fiber = yield* Effect.forkChild(lookups.resolve("tracker", byRef));
        yield* TestClock.adjust("20 seconds");
        return { answer: yield* Fiber.join(fiber), calls: [...fake.calls] };
      }),
    );
    expect(budgetExceeded.calls).toEqual(["a", "b"]);
    expect(budgetExceeded.answer).toEqual({ incomplete: true });

    const firstHung = await runWith(["a", "b"], (fake, lookups) =>
      Effect.gen(function* () {
        fake.resolve = (account) =>
          account === "a"
            ? Effect.never
            : Effect.succeed({ found: buildObservation("tracker:ticket:1") });
        const fiber = yield* Effect.forkChild(lookups.resolve("tracker", byRef));
        yield* TestClock.adjust("20 seconds");
        return { answer: yield* Fiber.join(fiber), calls: [...fake.calls] };
      }),
    );
    expect(firstHung.calls).toEqual(["a"]);
    expect(firstHung.answer).toEqual({ incomplete: true });

    const nineAccounts = Array.from({ length: 9 }, (_, index) => `c${String(index)}`);
    const allTimedOutWithNinth = await runWith(nineAccounts, (fake, lookups) =>
      Effect.gen(function* () {
        fake.resolve = () => Effect.never;
        const fiber = yield* Effect.forkChild(lookups.resolve("tracker", scoped));
        yield* TestClock.adjust("8 seconds");
        return yield* Fiber.join(fiber);
      }),
    );
    expect(allTimedOutWithNinth).toEqual({ incomplete: true });

    const allTimedOut = await runWith(["a", "b"], (fake, lookups) =>
      Effect.gen(function* () {
        fake.resolve = () => Effect.never;
        const fiber = yield* Effect.forkChild(lookups.resolve("tracker", scoped));
        yield* TestClock.adjust("8 seconds");
        return yield* Fiber.join(fiber);
      }),
    );
    expect(allTimedOut).toEqual({ unavailable: true });
  });
});

describe("readBlocks", () => {
  const BLOCK: EntityBlockDraft = { type: "text", markdown: "hello" };

  it("handles absent hook, ordering by observer then oldest, failover, 3-connection cap, and 8s timeout", async () => {
    const noHook = await runWith(
      ["a"],
      (fake, lookups) =>
        Effect.map(lookups.readBlocks("tracker", "tracker:ticket:1", []), (answer) => ({
          answer,
          calls: fake.calls,
        })),
      false,
    );
    expect(noHook).toEqual({ answer: { blocks: [] }, calls: [] });

    const emptyFirst = await runWith(["a", "b"], (fake, lookups) =>
      Effect.gen(function* () {
        fake.readBlocks = (account) =>
          account === "a" ? Effect.succeed([]) : Effect.succeed([BLOCK]);
        return {
          answer: yield* lookups.readBlocks("tracker", "tracker:ticket:1", []),
          calls: fake.calls,
        };
      }),
    );
    expect(emptyFirst).toEqual({ answer: { blocks: [] }, calls: ["a"] });

    const failover = await runWith(["a", "b"], (fake, lookups) =>
      Effect.gen(function* () {
        fake.readBlocks = (account) =>
          account === "a"
            ? Effect.fail(new AuthError({ message: "rejected" }))
            : Effect.succeed([BLOCK]);
        return {
          answer: yield* lookups.readBlocks("tracker", "tracker:ticket:1", []),
          calls: fake.calls,
          resolved: fake.targets,
        };
      }),
    );
    expect(failover).toEqual({ answer: { blocks: [BLOCK] }, calls: ["a", "b"], resolved: [] });

    const observerOrder = await runWith(["a", "b"], (fake, lookups) =>
      Effect.gen(function* () {
        const connections = yield* connectionRepository;
        const all = yield* Effect.orDie(connections.ofPlugin("tracker"));
        const id = (account: string) => all.find((c) => c.accountId === account)!.id;
        yield* lookups.readBlocks("tracker", "tracker:ticket:1", [id("b")]);
        const first = [...fake.calls];
        fake.calls.length = 0;
        yield* lookups.readBlocks("tracker", "tracker:ticket:1", [id("b"), id("a")]);
        return { first, second: [...fake.calls] };
      }),
    );
    expect(observerOrder).toEqual({ first: ["b"], second: ["b"] });

    const capped = await runWith(["a", "b", "c", "d"], (fake, lookups) =>
      Effect.gen(function* () {
        fake.readBlocks = () => Effect.fail(new PluginError({ message: "boom" }));
        return {
          answer: yield* lookups.readBlocks("tracker", "tracker:ticket:1", []),
          calls: fake.calls,
        };
      }),
    );
    expect(capped).toEqual({ answer: { unreadable: true }, calls: ["a", "b", "c"] });

    expect(
      await runWith([["a", "disabled"]], (_fake, lookups) =>
        lookups.readBlocks("tracker", "tracker:ticket:1", []),
      ),
    ).toEqual({ unreadable: true });

    const timedOut = await runWith(["a"], (fake, lookups) =>
      Effect.gen(function* () {
        fake.readBlocks = () => Effect.never;
        const fiber = yield* Effect.forkChild(
          lookups.readBlocks("tracker", "tracker:ticket:1", []),
        );
        yield* TestClock.adjust("8 seconds");
        return yield* Fiber.join(fiber);
      }),
    );
    expect(timedOut).toEqual({ unreadable: true });
  });
});

describe("publishComment", () => {
  const COMMENT = {
    commit: "b".repeat(40),
    path: "src/cart.ts",
    side: "new" as const,
    startLine: 3,
    endLine: 4,
    body: "Round this.",
  };
  const POSTED: PublishedComment = { url: "https://tracker.example/1#c1" };

  const readConnectionIds = Effect.gen(function* () {
    const connections = yield* connectionRepository;
    const all = yield* Effect.orDie(connections.ofPlugin("tracker"));
    return new Map(all.map((connection) => [connection.accountId, connection.id]));
  });

  it("selects repository Connection over default, never falls back when ineligible or deleted, and refuses plugins without changeReview", async () => {
    const byDefault = await runWith(["a", "b"], (fake, lookups) =>
      Effect.gen(function* () {
        fake.publishComment = () => Effect.succeed(POSTED);
        const ids = yield* readConnectionIds;
        return {
          outcome: yield* lookups.publishComment(
            "tracker",
            { repositoryConnectionId: undefined, defaultConnectionId: ids.get("b") },
            "tracker:change:1",
            COMMENT,
          ),
          calls: fake.calls,
        };
      }),
    );
    expect(byDefault).toEqual({ outcome: { published: POSTED }, calls: ["b"] });

    const byRepo = await runWith(["work", "personal"], (fake, lookups) =>
      Effect.gen(function* () {
        fake.publishComment = () => Effect.succeed(POSTED);
        const ids = yield* readConnectionIds;
        return {
          outcome: yield* lookups.publishComment(
            "tracker",
            { repositoryConnectionId: ids.get("work"), defaultConnectionId: ids.get("personal") },
            "tracker:change:1",
            COMMENT,
          ),
          calls: fake.calls,
        };
      }),
    );
    expect(byRepo).toEqual({ outcome: { published: POSTED }, calls: ["work"] });

    const disabledRepo = await runWith([["work", "disabled"], "personal"], (fake, lookups) =>
      Effect.gen(function* () {
        fake.publishComment = () => Effect.succeed(POSTED);
        const ids = yield* readConnectionIds;
        return {
          outcome: yield* lookups.publishComment(
            "tracker",
            { repositoryConnectionId: ids.get("work"), defaultConnectionId: ids.get("personal") },
            "tracker:change:1",
            COMMENT,
          ),
          calls: fake.calls,
        };
      }),
    );
    expect(disabledRepo.outcome).toEqual({
      refused: expect.stringContaining(
        "The GitHub account of this pull request's repository cannot be used now",
      ) as unknown,
    });
    expect(disabledRepo.calls).toEqual([]);

    const disabledDefault = await runWith(["a", ["b", "disabled"]], (fake, lookups) =>
      Effect.gen(function* () {
        const ids = yield* readConnectionIds;
        return {
          outcome: yield* lookups.publishComment(
            "tracker",
            { repositoryConnectionId: undefined, defaultConnectionId: ids.get("b") },
            "tracker:change:1",
            COMMENT,
          ),
          calls: fake.calls,
        };
      }),
    );
    expect(disabledDefault.outcome).toEqual({
      refused: expect.stringContaining("Your default GitHub account cannot be used now") as unknown,
    });
    expect(disabledDefault.calls).toEqual([]);

    const deletedDefault = await runWith(["a"], (fake, lookups) =>
      Effect.gen(function* () {
        fake.publishComment = () => Effect.succeed(POSTED);
        return {
          outcome: yield* lookups.publishComment(
            "tracker",
            {
              repositoryConnectionId: undefined,
              defaultConnectionId: "0199f0b7-0000-7000-8000-00000000beef",
            },
            "tracker:change:1",
            COMMENT,
          ),
          calls: fake.calls,
        };
      }),
    );
    expect(deletedDefault.outcome).toEqual({
      refused: expect.stringContaining("Your default GitHub account cannot be used now") as unknown,
    });
    expect(deletedDefault.calls).toEqual([]);

    const noChangeReview = await runWith(
      ["a"],
      (_fake, lookups) =>
        lookups.publishComment(
          "tracker",
          { repositoryConnectionId: undefined, defaultConnectionId: undefined },
          "tracker:change:1",
          COMMENT,
        ),
      false,
    );
    expect(noChangeReview).toEqual({
      refused: expect.stringContaining("cannot take a comment from Hercule") as unknown,
    });
  });

  it("propagates plugin refusal, rate-limit retryAfterSeconds, and publish timeout without trying another Connection", async () => {
    const refused = await runWith(["a", "b"], (fake, lookups) =>
      Effect.gen(function* () {
        fake.publishComment = (account) =>
          account === "a"
            ? Effect.fail(new PluginError({ message: "line 4 is not in the diff" }))
            : Effect.succeed(POSTED);
        const ids = yield* readConnectionIds;
        return {
          outcome: yield* lookups.publishComment(
            "tracker",
            { repositoryConnectionId: undefined, defaultConnectionId: ids.get("a") },
            "tracker:change:1",
            COMMENT,
          ),
          calls: fake.calls,
        };
      }),
    );
    expect(refused).toEqual({
      outcome: { refused: "Could not post as @a: line 4 is not in the diff" },
      calls: ["a"],
    });

    const rateLimited = await runWith(["a"], (fake, lookups) =>
      Effect.gen(function* () {
        fake.publishComment = () =>
          Effect.fail(new SourceRateLimited({ message: "slow down", retryAfterSeconds: 30 }));
        const ids = yield* readConnectionIds;
        return yield* lookups.publishComment(
          "tracker",
          { repositoryConnectionId: undefined, defaultConnectionId: ids.get("a") },
          "tracker:change:1",
          COMMENT,
        );
      }),
    );
    expect(rateLimited).toEqual({ unreadable: true, retryAfterSeconds: 30 });

    const timedOut = await runWith(["a", "b"], (fake, lookups) =>
      Effect.gen(function* () {
        fake.publishComment = () => Effect.never;
        const ids = yield* readConnectionIds;
        let early = false;
        const fiber = yield* Effect.forkChild(
          Effect.tap(
            lookups.publishComment(
              "tracker",
              { repositoryConnectionId: undefined, defaultConnectionId: ids.get("a") },
              "tracker:change:1",
              COMMENT,
            ),
            () => Effect.sync(() => (early = true)),
          ),
        );
        yield* TestClock.adjust("10 seconds");
        const answeredEarly = early;
        yield* TestClock.adjust("10 seconds");
        return { early: answeredEarly, outcome: yield* Fiber.join(fiber), calls: [...fake.calls] };
      }),
    );
    expect(timedOut).toEqual({ early: false, outcome: { timedOut: true }, calls: ["a"] });
  });
});

describe("readFiles and readReviewThreads", () => {
  const PAGE: EntityChangesDraft = {
    base: "a".repeat(40),
    head: "b".repeat(40),
    additions: 0,
    deletions: 0,
    files: [],
    truncated: false,
  };

  it("passes ref and cursor, fails over, reports unreadable without changeReview, and returns shortest retryAfterSeconds", async () => {
    const read = await runWith(["a", "b"], (fake, lookups) =>
      Effect.gen(function* () {
        fake.readFiles = (account) =>
          account === "a"
            ? Effect.fail(new PluginError({ message: "boom" }))
            : Effect.succeed(PAGE);
        fake.readReviewThreads = () => Effect.succeed({ threads: [], truncated: false });
        return {
          files: yield* lookups.readFiles("tracker", "tracker:change:1", "2", []),
          threads: yield* lookups.readReviewThreads("tracker", "tracker:change:1", []),
          calls: fake.calls,
          reads: fake.reads,
        };
      }),
    );
    expect(read.files).toEqual({ read: PAGE });
    expect(read.threads).toEqual({ read: { threads: [], truncated: false } });
    expect(read.calls).toEqual(["a", "b", "a"]);
    expect(read.reads).toEqual(["tracker:change:1 2", "tracker:change:1 2", "tracker:change:1"]);

    const noChangeReview = await runWith(
      ["a"],
      (fake, lookups) =>
        Effect.gen(function* () {
          return {
            files: yield* lookups.readFiles("tracker", "tracker:change:1", null, []),
            threads: yield* lookups.readReviewThreads("tracker", "tracker:change:1", []),
            calls: fake.calls,
          };
        }),
      false,
    );
    expect(noChangeReview).toEqual({
      files: { unreadable: true },
      threads: { unreadable: true },
      calls: [],
    });

    const rateLimited = await runWith(["a", "b", "c"], (fake, lookups) =>
      Effect.gen(function* () {
        fake.readFiles = (account) =>
          account === "c"
            ? Effect.fail(new PluginError({ message: "boom" }))
            : Effect.fail(
                new SourceRateLimited({
                  message: "wait",
                  retryAfterSeconds: account === "a" ? 50 : 20,
                }),
              );
        return yield* lookups.readFiles("tracker", "tracker:change:1", null, []);
      }),
    );
    expect(rateLimited).toEqual({ unreadable: true, retryAfterSeconds: 20 });
  });
});

describe("a Connection that stops being eligible while a lookup runs", () => {
  /** Finds the Connection of the account and sets its status, as the user disabling it does. */
  const setStatus = (accountId: string, status: ConnectionStatus) =>
    Effect.orDie(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const connections = yield* connectionRepository;
        const all = yield* connections.ofPlugin("tracker");
        const found = all.find((connection) => connection.accountId === accountId);
        if (found === undefined) return yield* Effect.die(`no Connection ${accountId}`);
        yield* withTransaction(
          sql,
          connections.update(found.id, { status }, "2026-02-01T00:00:00Z"),
        );
        return found;
      }),
    );

  it("is not asked when it was disabled during the call before it, and the answer is incomplete", async () => {
    const { answer, calls } = await runWith(["a", "b"], (fake, lookups) =>
      Effect.gen(function* () {
        const aIsAsked = yield* Deferred.make<void>();
        const aMayAnswer = yield* Deferred.make<void>();
        fake.resolve = (account) =>
          Effect.gen(function* () {
            if (account === "a") {
              yield* Deferred.succeed(aIsAsked, undefined);
              yield* Deferred.await(aMayAnswer);
            }
            return { missing: "not-found" } as const;
          });
        const fiber = yield* Effect.forkChild(lookups.resolve("tracker", byRef));
        yield* Deferred.await(aIsAsked);
        yield* setStatus("b", "disabled");
        yield* Deferred.succeed(aMayAnswer, undefined);
        const answer = yield* Fiber.join(fiber);
        return { answer, calls: [...fake.calls] };
      }),
    );
    expect(calls).toEqual(["a"]);
    expect(answer).toEqual({ incomplete: true });
  });

  it("is not asked when its plugin was disabled during the call before it", async () => {
    const { answer, calls } = await runWith(["a", "b"], (fake, lookups) =>
      Effect.gen(function* () {
        const aIsAsked = yield* Deferred.make<void>();
        const aMayAnswer = yield* Deferred.make<void>();
        fake.resolve = (account) =>
          Effect.gen(function* () {
            if (account === "a") {
              yield* Deferred.succeed(aIsAsked, undefined);
              yield* Deferred.await(aMayAnswer);
            }
            return { missing: "not-found" } as const;
          });
        const fiber = yield* Effect.forkChild(lookups.resolve("tracker", byRef));
        yield* Deferred.await(aIsAsked);
        const plugins = yield* Plugins;
        yield* Effect.orDie(asUser(plugins.disable("tracker")));
        yield* Deferred.succeed(aMayAnswer, undefined);
        const answer = yield* Fiber.join(fiber);
        return { answer, calls: [...fake.calls] };
      }),
    );
    expect(calls).toEqual(["a"]);
    expect(answer).toEqual({ incomplete: true });
  });

  it("refuses the credentials of a Connection disabled after its call began", async () => {
    const { before, after } = await runWith(["a"], (fake, lookups) =>
      Effect.gen(function* () {
        const secrets = yield* Secrets;
        const sql = yield* SqlClient.SqlClient;
        const [stored] = yield* Effect.orDie(
          Effect.flatMap(connectionRepository, (connections) => connections.ofPlugin("tracker")),
        );
        yield* Effect.orDie(
          withTransaction(
            sql,
            secrets.set({ kind: "connection", id: stored?.id ?? "" }, "token", Redacted.make("t")),
          ),
        );
        fake.resolve = () => Effect.succeed({ missing: "not-found" });
        yield* lookups.resolve("tracker", byRef);
        const context = fake.contexts[0];
        if (context === undefined) return yield* Effect.die("the lookup was not asked");
        const before = yield* Effect.exit(context.credentials());
        yield* setStatus("a", "disabled");
        const after = yield* Effect.exit(context.credentials());
        return { before, after };
      }),
    );
    expect(Exit.isSuccess(before)).toBe(true);
    expect(Exit.isFailure(after)).toBe(true);
  });
});

describe("search", () => {
  it("merges results by ref, enforces 4-connection cap, preserves partial results on failure, and handles timeouts and empty sources", async () => {
    const merged = await runWith(["a", "b"], (fake, lookups) => {
      fake.search = (account) =>
        Effect.succeed(
          account === "a"
            ? [buildObservation("tracker:ticket:1"), buildObservation("tracker:ticket:2")]
            : [buildObservation("tracker:ticket:2"), buildObservation("tracker:ticket:3")],
        );
      return lookups.search("tracker", { text: "words", limit: 20 });
    });
    expect(merged.outcome).toBe("results");
    expect(merged.incomplete).toBe(false);
    expect(merged.observations.map(({ observation }) => observation.ref)).toEqual([
      "tracker:ticket:1",
      "tracker:ticket:2",
      "tracker:ticket:3",
    ]);

    const capped = await runWith(["a", "b", "c", "d", "e"], (fake, lookups) =>
      Effect.gen(function* () {
        const outcome = yield* lookups.search("tracker", { text: "words", limit: 20 });
        return { outcome, calls: [...fake.calls] };
      }),
    );
    expect(capped.outcome.incomplete).toBe(true);
    expect(capped.outcome.outcome).toBe("results");
    expect([...capped.calls].sort()).toEqual(["a", "b", "c", "d"]);

    const partial = await runWith(["a", "b"], (fake, lookups) => {
      fake.search = (account) =>
        account === "a"
          ? Effect.fail(new AuthError({ message: "rejected" }))
          : Effect.succeed([buildObservation("tracker:ticket:1")]);
      return lookups.search("tracker", { text: "words", limit: 20 });
    });
    expect(partial.incomplete).toBe(true);
    expect(partial.observations).toHaveLength(1);

    const timedOutWithFifth = await runWith(["a", "b", "c", "d", "e"], (fake, lookups) =>
      Effect.gen(function* () {
        fake.search = () => Effect.never;
        const fiber = yield* Effect.forkChild(lookups.search("tracker", { text: "x", limit: 20 }));
        yield* TestClock.adjust("8 seconds");
        return yield* Fiber.join(fiber);
      }),
    );
    expect(timedOutWithFifth).toEqual({ observations: [], incomplete: true, outcome: "results" });

    const allTimedOut = await runWith(["a"], (fake, lookups) =>
      Effect.gen(function* () {
        fake.search = () => Effect.never;
        const fiber = yield* Effect.forkChild(lookups.search("tracker", { text: "x", limit: 20 }));
        yield* TestClock.adjust("8 seconds");
        return yield* Fiber.join(fiber);
      }),
    );
    expect(allTimedOut).toEqual({
      observations: [],
      incomplete: false,
      outcome: "source-unavailable",
    });

    const none = await runWith([], (_fake, lookups) =>
      lookups.search("tracker", { text: "x", limit: 20 }),
    );
    expect(none.outcome).toBe("source-unavailable");
  });
});
