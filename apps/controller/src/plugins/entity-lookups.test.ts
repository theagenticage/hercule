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
  it("qualifies kinds, keeps an absent kind absent, and makes no call", async () => {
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
        // `recognize` takes only the text, so a lookup has no way to read credentials or call out.
        expect(fake.calls).toEqual([]);
      }),
    );
  });

  it("recognizes nothing for a lookup that throws, and logs a warning that names the plugin", async () => {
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
  });

  it("lists the plugins that can read links, and skips one with no lookup", async () => {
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
  it("gives one answer when two accounts see one thing in a scope", async () => {
    const answer = await runWith(["a", "b"], (fake, lookups) => {
      fake.resolve = () => Effect.succeed({ found: buildObservation("tracker:ticket:1") });
      return lookups.resolve("tracker", scoped);
    });
    expect(answer).toMatchObject({ found: { observation: { ref: "tracker:ticket:1" } } });
  });

  it("is ambiguous, not the first match, when two scopes hold different things", async () => {
    const answer = await runWith(["a", "b"], (fake, lookups) => {
      fake.resolve = (account) =>
        Effect.succeed({
          found: buildObservation(account === "a" ? "tracker:ticket:1" : "tracker:ticket:2"),
        });
      return lookups.resolve("tracker", scoped);
    });
    expect(answer).toEqual({ ambiguous: ["tracker:ticket:1", "tracker:ticket:2"] });
  });

  it("is incomplete when one Connection found it and another failed", async () => {
    const answer = await runWith(["a", "b"], (fake, lookups) => {
      fake.resolve = (account) =>
        account === "a"
          ? Effect.succeed({ found: buildObservation("tracker:ticket:1") })
          : Effect.fail(new PluginError({ message: "boom" }));
      return lookups.resolve("tracker", scoped);
    });
    expect(answer).toEqual({ incomplete: true });
  });

  it("counts a rejected credential as a failed Connection", async () => {
    const answer = await runWith(["a", "b"], (fake, lookups) => {
      fake.resolve = (account) =>
        account === "a"
          ? Effect.succeed({ found: buildObservation("tracker:ticket:1") })
          : Effect.fail(new AuthError({ message: "rejected" }));
      return lookups.resolve("tracker", scoped);
    });
    expect(answer).toEqual({ incomplete: true });
  });

  it("rules a Connection out when the scope is not its own", async () => {
    const answer = await runWith(["a", "b"], (fake, lookups) => {
      fake.resolve = (account) =>
        account === "a"
          ? Effect.succeed({ found: buildObservation("tracker:ticket:1") })
          : Effect.succeed({ outOfScope: true });
      return lookups.resolve("tracker", scoped);
    });
    expect(answer).toMatchObject({ found: { observation: { ref: "tracker:ticket:1" } } });
  });

  it("asks a ref recognition in turn, oldest first, and stops at the first that finds it", async () => {
    const { answer, calls, targets } = await runWith(["a", "b", "c"], (fake, lookups) =>
      Effect.gen(function* () {
        fake.resolve = (account) =>
          account === "a"
            ? Effect.fail(new PluginError({ message: "boom" }))
            : Effect.succeed({ found: buildObservation("tracker:ticket:1") });
        const answer = yield* lookups.resolve("tracker", byRef);
        return { answer, calls: fake.calls, targets: fake.targets };
      }),
    );
    expect(answer).toMatchObject({ found: { observation: { ref: "tracker:ticket:1" } } });
    expect(calls).toEqual(["a", "b"]);
    // The plugin gets the kind as it wrote it, without the plugin id.
    expect(targets[0]).toMatchObject({ kind: "ticket" });
  });

  it("answers the firmest missing, and no title, for a link nobody can read", async () => {
    const table: ReadonlyArray<
      readonly [Record<string, "inaccessible" | "unknown" | "not-found">, string]
    > = [
      [{ a: "not-found", b: "unknown", c: "inaccessible" }, "inaccessible"],
      [{ a: "not-found", b: "unknown", c: "not-found" }, "unknown"],
      [{ a: "not-found", b: "not-found", c: "not-found" }, "not-found"],
    ];
    for (const [says, expected] of table) {
      const answer = await runWith(["a", "b", "c"], (fake, lookups) => {
        fake.resolve = (account) => Effect.succeed({ missing: says[account] ?? "unknown" });
        return lookups.resolve("tracker", byRef);
      });
      expect(answer).toEqual({ missing: expected });
    }
  });

  it("is incomplete, not missing, when a Connection failed and none found it", async () => {
    const answer = await runWith(["a", "b"], (fake, lookups) => {
      fake.resolve = (account) =>
        account === "a"
          ? Effect.fail(new PluginError({ message: "boom" }))
          : Effect.succeed({ missing: "not-found" });
      return lookups.resolve("tracker", byRef);
    });
    expect(answer).toEqual({ incomplete: true });
  });

  it("is incomplete when eligible Connections were left out by the limit of 8", async () => {
    const accounts = Array.from({ length: 9 }, (_, index) => `c${String(index)}`);
    const { answer, calls } = await runWith(accounts, (fake, lookups) =>
      Effect.gen(function* () {
        fake.resolve = () => Effect.succeed({ missing: "not-found" });
        const answer = yield* lookups.resolve("tracker", byRef);
        return { answer, calls: fake.calls };
      }),
    );
    expect(answer).toEqual({ incomplete: true });
    expect(calls).toHaveLength(8);
    expect(calls).not.toContain("c8");
  });

  it("asks no further Connection once 8 seconds have passed, and answers incomplete", async () => {
    const { answer, calls } = await runWith(["a", "b", "c"], (fake, lookups) =>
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
    // a takes 7 s, b starts at 7 s and ends at 9 s, and c would start after the 8 s are gone.
    expect(calls).toEqual(["a", "b"]);
    expect(answer).toEqual({ incomplete: true });
  });

  it("is incomplete, not unavailable, when the first Connection times out and the deadline leaves the others out", async () => {
    const { answer, calls } = await runWith(["a", "b"], (fake, lookups) =>
      Effect.gen(function* () {
        // a hangs until its own 8 second timeout; b could read the ref but is never asked.
        fake.resolve = (account) =>
          account === "a"
            ? Effect.never
            : Effect.succeed({ found: buildObservation("tracker:ticket:1") });
        const fiber = yield* Effect.forkChild(lookups.resolve("tracker", byRef));
        yield* TestClock.adjust("20 seconds");
        return { answer: yield* Fiber.join(fiber), calls: [...fake.calls] };
      }),
    );
    expect(calls).toEqual(["a"]);
    expect(answer).toEqual({ incomplete: true });
  });

  it("is incomplete, not unavailable, when every asked Connection times out but the limit of 8 left others out", async () => {
    const accounts = Array.from({ length: 9 }, (_, index) => `c${String(index)}`);
    const answer = await runWith(accounts, (fake, lookups) =>
      Effect.gen(function* () {
        fake.resolve = () => Effect.never;
        const fiber = yield* Effect.forkChild(lookups.resolve("tracker", scoped));
        yield* TestClock.adjust("8 seconds");
        return yield* Fiber.join(fiber);
      }),
    );
    expect(answer).toEqual({ incomplete: true });
  });

  it("asks only eligible Connections of the target plugin", async () => {
    const answer = await Effect.runPromise(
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
    expect(answer.answer).toEqual({
      found: {
        connectionId: answer.connection.id,
        observation: buildObservation("tracker:ticket:1"),
      },
    });
    expect(answer.asked).toEqual(["t-ok"]);
    expect(answer.askedOther).toEqual([]);
  });

  it("asks a Connection in the error status", async () => {
    const answer = await runWith([["a", "error"]], (fake, lookups) => {
      fake.resolve = () => Effect.succeed({ missing: "not-found" });
      return lookups.resolve("tracker", byRef);
    });
    expect(answer).toEqual({ missing: "not-found" });
  });

  it("is unavailable with no eligible Connection, and for a plugin with no lookup", async () => {
    expect(
      await runWith([["a", "disabled"]], (_fake, lookups) => lookups.resolve("tracker", byRef)),
    ).toEqual({
      unavailable: true,
    });
    expect(await runWith(["a"], (_fake, lookups) => lookups.resolve("unknown", byRef))).toEqual({
      unavailable: true,
    });
  });

  it("is unavailable when every Connection times out after 8 seconds", async () => {
    const answer = await runWith(["a", "b"], (fake, lookups) =>
      Effect.gen(function* () {
        fake.resolve = () => Effect.never;
        const fiber = yield* Effect.forkChild(lookups.resolve("tracker", scoped));
        yield* TestClock.adjust("8 seconds");
        return yield* Fiber.join(fiber);
      }),
    );
    expect(answer).toEqual({ unavailable: true });
  });
});

describe("readBlocks", () => {
  const BLOCK: EntityBlockDraft = { type: "text", markdown: "hello" };

  it("answers no blocks, and asks no Connection, for a plugin whose lookup has no readBlocks", async () => {
    const { answer, calls } = await runWith(
      ["a"],
      (fake, lookups) =>
        Effect.map(lookups.readBlocks("tracker", "tracker:ticket:1", []), (answer) => ({
          answer,
          calls: fake.calls,
        })),
      false,
    );
    expect(answer).toEqual({ blocks: [] });
    expect(calls).toEqual([]);
  });

  it("reads from the first Connection that answers, oldest first, and an empty list is an answer", async () => {
    const { answer, calls } = await runWith(["a", "b"], (fake, lookups) =>
      Effect.gen(function* () {
        fake.readBlocks = (account) =>
          account === "a" ? Effect.succeed([]) : Effect.succeed([BLOCK]);
        return {
          answer: yield* lookups.readBlocks("tracker", "tracker:ticket:1", []),
          calls: fake.calls,
        };
      }),
    );
    expect(answer).toEqual({ blocks: [] });
    expect(calls).toEqual(["a"]);
  });

  it("goes on to the next Connection when one fails, and never resolves the thing first", async () => {
    const { answer, calls, resolved } = await runWith(["a", "b"], (fake, lookups) =>
      Effect.gen(function* () {
        fake.readBlocks = (account) =>
          account === "a"
            ? Effect.fail(new AuthError({ message: "rejected" }))
            : Effect.succeed([BLOCK]);
        const answer = yield* lookups.readBlocks("tracker", "tracker:ticket:1", []);
        return { answer, calls: fake.calls, resolved: fake.targets };
      }),
    );
    expect(answer).toEqual({ blocks: [BLOCK] });
    expect(calls).toEqual(["a", "b"]);
    expect(resolved).toEqual([]);
  });

  it("asks a Connection that observed the thing before an older one that did not", async () => {
    const calls = await runWith(["a", "b"], (fake, lookups) =>
      Effect.gen(function* () {
        const connections = yield* connectionRepository;
        const newer = (yield* Effect.orDie(connections.ofPlugin("tracker"))).find(
          (connection) => connection.accountId === "b",
        )!;
        yield* lookups.readBlocks("tracker", "tracker:ticket:1", [newer.id]);
        return fake.calls;
      }),
    );
    expect(calls).toEqual(["b"]);
  });

  it("keeps the caller's order among the Connections that observed the thing", async () => {
    const calls = await runWith(["a", "b"], (fake, lookups) =>
      Effect.gen(function* () {
        const connections = yield* connectionRepository;
        const all = yield* Effect.orDie(connections.ofPlugin("tracker"));
        const id = (account: string) => all.find((c) => c.accountId === account)!.id;
        yield* lookups.readBlocks("tracker", "tracker:ticket:1", [id("b"), id("a")]);
        return fake.calls;
      }),
    );
    expect(calls).toEqual(["b"]);
  });

  it("is unreadable when every asked Connection fails, at most 3 of them, or none is eligible", async () => {
    const { answer, calls } = await runWith(["a", "b", "c", "d"], (fake, lookups) =>
      Effect.gen(function* () {
        fake.readBlocks = () => Effect.fail(new PluginError({ message: "boom" }));
        return {
          answer: yield* lookups.readBlocks("tracker", "tracker:ticket:1", []),
          calls: fake.calls,
        };
      }),
    );
    expect(answer).toEqual({ unreadable: true });
    expect(calls).toEqual(["a", "b", "c"]);
    expect(
      await runWith([["a", "disabled"]], (_fake, lookups) =>
        lookups.readBlocks("tracker", "tracker:ticket:1", []),
      ),
    ).toEqual({ unreadable: true });
  });

  it("is unreadable when a Connection times out after 8 seconds", async () => {
    const answer = await runWith(["a"], (fake, lookups) =>
      Effect.gen(function* () {
        fake.readBlocks = () => Effect.never;
        const fiber = yield* Effect.forkChild(
          lookups.readBlocks("tracker", "tracker:ticket:1", []),
        );
        yield* TestClock.adjust("8 seconds");
        return yield* Fiber.join(fiber);
      }),
    );
    expect(answer).toEqual({ unreadable: true });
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

  /** Returns the id of the Connection of each account. */
  const readConnectionIds = Effect.gen(function* () {
    const connections = yield* connectionRepository;
    const all = yield* Effect.orDie(connections.ofPlugin("tracker"));
    return new Map(all.map((connection) => [connection.accountId, connection.id]));
  });

  it("asks the default Connection and no other when the repository names none", async () => {
    const { outcome, calls } = await runWith(["a", "b"], (fake, lookups) =>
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
    expect(outcome).toEqual({ published: POSTED });
    expect(calls).toEqual(["b"]);
  });

  it("asks the repository's Connection over the user's default", async () => {
    const { outcome, calls } = await runWith(["work", "personal"], (fake, lookups) =>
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
    expect(outcome).toEqual({ published: POSTED });
    expect(calls).toEqual(["work"]);
  });

  it("refuses a repository Connection that is not eligible, and never posts as the default", async () => {
    const { outcome, calls } = await runWith([["work", "disabled"], "personal"], (fake, lookups) =>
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
    expect(outcome).toEqual({
      refused: expect.stringContaining(
        "The GitHub account of this pull request's repository cannot be used now",
      ) as unknown,
    });
    expect(calls).toEqual([]);
  });

  it("asks no Connection when neither the repository nor the user names one, even when only one is eligible", async () => {
    const { outcome, calls } = await runWith(["a"], (fake, lookups) =>
      Effect.gen(function* () {
        fake.publishComment = () => Effect.succeed(POSTED);
        return {
          outcome: yield* lookups.publishComment(
            "tracker",
            { repositoryConnectionId: undefined, defaultConnectionId: undefined },
            "tracker:change:1",
            COMMENT,
          ),
          calls: fake.calls,
        };
      }),
    );
    expect(outcome).toEqual({
      refused: expect.stringContaining(
        "Hercule cannot tell which account posts this comment",
      ) as unknown,
    });
    expect(calls).toEqual([]);
  });

  it("refuses a default that is not eligible, and refuses a default that is not eligible even when another Connection is", async () => {
    const { disabled, calls } = await runWith(["a", ["b", "disabled"]], (fake, lookups) =>
      Effect.gen(function* () {
        const ids = yield* readConnectionIds;
        return {
          disabled: yield* lookups.publishComment(
            "tracker",
            { repositoryConnectionId: undefined, defaultConnectionId: ids.get("b") },
            "tracker:change:1",
            COMMENT,
          ),
          calls: fake.calls,
        };
      }),
    );
    expect(disabled).toEqual({
      refused: expect.stringContaining("Your default GitHub account cannot be used now") as unknown,
    });
    expect(calls).toEqual([]);
  });

  it("refuses a default that is no Connection of this plugin, such as a deleted one, and never posts as the only other account", async () => {
    const { outcome, calls } = await runWith(["a"], (fake, lookups) =>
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
    expect(outcome).toEqual({
      refused: expect.stringContaining("Your default GitHub account cannot be used now") as unknown,
    });
    expect(calls).toEqual([]);
  });

  it("keeps the refusal of the one Connection, naming its account, and never tries another", async () => {
    const { outcome, calls } = await runWith(["a", "b"], (fake, lookups) =>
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
    expect(outcome).toEqual({
      refused: "Could not post as @a: line 4 is not in the diff",
    });
    expect(calls).toEqual(["a"]);
  });

  it("passes on how long a source that asked to wait wants to be left alone", async () => {
    const outcome = await runWith(["a"], (fake, lookups) =>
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
    expect(outcome).toEqual({ unreadable: true, retryAfterSeconds: 30 });
  });

  it("says the outcome is unknown when the call passes the timeout, without asking another Connection", async () => {
    const { early, outcome, calls } = await runWith(["a", "b"], (fake, lookups) =>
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
        // A publish gets longer than a read's 8 seconds.
        yield* TestClock.adjust("10 seconds");
        const answeredEarly = early;
        yield* TestClock.adjust("10 seconds");
        return { early: answeredEarly, outcome: yield* Fiber.join(fiber), calls: [...fake.calls] };
      }),
    );
    expect(early).toBe(false);
    expect(outcome).toEqual({ timedOut: true });
    expect(calls).toEqual(["a"]);
  });

  it("refuses for a plugin whose lookup has no changeReview", async () => {
    const outcome = await runWith(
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
    expect(outcome).toEqual({
      refused: expect.stringContaining("cannot take a comment from Hercule") as unknown,
    });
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

  it("pass the ref and the cursor, and read from the first Connection that answers", async () => {
    const { files, threads, calls, reads } = await runWith(["a", "b"], (fake, lookups) =>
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
    expect(files).toEqual({ read: PAGE });
    expect(threads).toEqual({ read: { threads: [], truncated: false } });
    expect(calls).toEqual(["a", "b", "a"]);
    expect(reads).toEqual(["tracker:change:1 2", "tracker:change:1 2", "tracker:change:1"]);
  });

  it("are unreadable, and ask no Connection, for a plugin whose lookup has no changeReview", async () => {
    const { files, threads, calls } = await runWith(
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
    expect(files).toEqual({ unreadable: true });
    expect(threads).toEqual({ unreadable: true });
    expect(calls).toEqual([]);
  });

  it("say the shortest wait when a source asked a Connection to wait", async () => {
    const answer = await runWith(["a", "b", "c"], (fake, lookups) =>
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
    expect(answer).toEqual({ unreadable: true, retryAfterSeconds: 20 });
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
  it("merges the results of Connections by ref, oldest first", async () => {
    const outcome = await runWith(["a", "b"], (fake, lookups) => {
      fake.search = (account) =>
        Effect.succeed(
          account === "a"
            ? [buildObservation("tracker:ticket:1"), buildObservation("tracker:ticket:2")]
            : [buildObservation("tracker:ticket:2"), buildObservation("tracker:ticket:3")],
        );
      return lookups.search("tracker", { text: "words", limit: 20 });
    });
    expect(outcome.outcome).toBe("results");
    expect(outcome.incomplete).toBe(false);
    expect(outcome.observations.map(({ observation }) => observation.ref)).toEqual([
      "tracker:ticket:1",
      "tracker:ticket:2",
      "tracker:ticket:3",
    ]);
  });

  it("asks four Connections and sets incomplete when a fifth is eligible", async () => {
    const { outcome, calls } = await runWith(["a", "b", "c", "d", "e"], (fake, lookups) =>
      Effect.gen(function* () {
        const outcome = yield* lookups.search("tracker", { text: "words", limit: 20 });
        return { outcome, calls: [...fake.calls] };
      }),
    );
    expect(outcome.incomplete).toBe(true);
    expect(outcome.outcome).toBe("results");
    expect([...calls].sort()).toEqual(["a", "b", "c", "d"]);
  });

  it("keeps the results of the other Connections when one fails, and says incomplete", async () => {
    const outcome = await runWith(["a", "b"], (fake, lookups) => {
      fake.search = (account) =>
        account === "a"
          ? Effect.fail(new AuthError({ message: "rejected" }))
          : Effect.succeed([buildObservation("tracker:ticket:1")]);
      return lookups.search("tracker", { text: "words", limit: 20 });
    });
    expect(outcome.incomplete).toBe(true);
    expect(outcome.observations).toHaveLength(1);
  });

  it("returns no results, incomplete, when the four asked Connections time out and a fifth was left out", async () => {
    const outcome = await runWith(["a", "b", "c", "d", "e"], (fake, lookups) =>
      Effect.gen(function* () {
        fake.search = () => Effect.never;
        const fiber = yield* Effect.forkChild(lookups.search("tracker", { text: "x", limit: 20 }));
        yield* TestClock.adjust("8 seconds");
        return yield* Fiber.join(fiber);
      }),
    );
    expect(outcome).toEqual({ observations: [], incomplete: true, outcome: "results" });
  });

  it("is source-unavailable when every Connection times out, and with no Connection", async () => {
    const timedOut = await runWith(["a"], (fake, lookups) =>
      Effect.gen(function* () {
        fake.search = () => Effect.never;
        const fiber = yield* Effect.forkChild(lookups.search("tracker", { text: "x", limit: 20 }));
        yield* TestClock.adjust("8 seconds");
        return yield* Fiber.join(fiber);
      }),
    );
    expect(timedOut).toEqual({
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
