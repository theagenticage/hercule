/**
 * Tests the ingest loops on a `TestClock`: when each feed is polled, how
 * failures back off and set the Connection's status, and how a handle is
 * closed. The plugin is the scripted fixture from `./testing`; the host, the
 * database, the notifier and the controller daemon's Ingest Executor are
 * real.
 */
import { describe, expect, it } from "vitest";
import { Clock, Deferred, Duration, Effect, Fiber, Layer, Logger, Option, Redacted } from "effect";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/sql/SqlClient";
import { AuthError, PluginError, type FeedDeclaration } from "@hercule/plugin-host";
import { MAX_FEED_INTERVAL_SECONDS } from "@hercule/contract";
import {
  connectionRepository,
  ConnectionTypes,
  OAUTH_TOKENS,
  type StoredConnection,
} from "../connections";
import { serializeTokens } from "../oauth";
import { buildJsonResponse } from "../connections/testing";
import { nowIso } from "../db";
import { Secrets } from "../secrets";
import {
  CLOSE_TIMEOUT_SECONDS,
  computeFeedInterval,
  computeRetryDelay,
  FAILURES_BEFORE_ERROR,
  IngestLoops,
  POLL_TIMEOUT_SECONDS,
} from "./ingest";
import { PluginHost } from "./index";
import {
  asUser,
  buildPluginStack,
  createEventSourceFixture,
  EVENT_SOURCE_FIXTURE,
  insertFixtureConnection,
  type EventSourceFixture,
} from "./testing";
import { buildAnnouncementRecorder, inTransaction } from "../db/testing";
import { startFakeOAuthProvider } from "../oauth/testing";

const START = Date.parse("2026-09-01T12:00:00.000Z");

/** Runs a test body on a fresh plugin stack and a `TestClock` set to `START`. */
const run = <A, E>(
  body: Effect.Effect<
    A,
    E,
    PluginHost | IngestLoops | Secrets | SqlClient.SqlClient | ConnectionTypes
  >,
): Promise<A> =>
  Effect.runPromise(
    Effect.andThen(TestClock.setTime(START), body).pipe(
      Effect.provide(buildPluginStack()),
      Effect.provide(TestClock.layer()),
      asUser,
    ),
  );

/**
 * Runs a test body as `run` does, and returns what it returned with the
 * warnings logged and the changes announced while it ran.
 */
const runRecording = async <A, E>(
  body: Effect.Effect<
    A,
    E,
    PluginHost | IngestLoops | Secrets | SqlClient.SqlClient | ConnectionTypes
  >,
) => {
  const warnings: Array<string> = [];
  const { listener, announced } = buildAnnouncementRecorder();
  const logger = Logger.make<unknown, void>(({ logLevel, message }) => {
    if (logLevel === "Warn") warnings.push(String(message));
  });
  const value = await Effect.runPromise(
    Effect.andThen(TestClock.setTime(START), body).pipe(
      Effect.provide(Layer.merge(buildPluginStack(), listener)),
      Effect.provide(TestClock.layer()),
      Effect.provide(Logger.layer([logger])),
      asUser,
    ),
  );
  return { value, warnings, announced };
};

/** Moves the clock forward by whole seconds, running every timer that comes due. */
const advance = (seconds: number) => TestClock.adjust(Duration.seconds(seconds));

/** Returns the seconds since `START` on the test clock. */
const readElapsedSeconds = Effect.map(Clock.currentTimeMillis, (now) => (now - START) / 1000);

/**
 * Boots the fixture's plugin, inserts one Connection named `work` of its type,
 * and opens it. The feed intervals are stored before the open, as the user
 * would have set them.
 */
const openConnection = (
  fixture: EventSourceFixture,
  feedIntervals: Readonly<Record<string, number>> = {},
) =>
  Effect.gen(function* () {
    const host = yield* PluginHost;
    yield* host.boot([fixture.plugin]);
    const connection = yield* insertFixtureConnection({ feedIntervals });
    const source = (yield* host.listActiveEventSources())[0];
    if (source === undefined) return yield* Effect.die("the fixture registered no source");
    const ingest = yield* IngestLoops;
    yield* ingest.open(source, connection, host.listActiveEventSources);
    yield* advance(0);
    return { connection, ingest };
  });

/** Reads the Connection's status and detail. */
const readStatus = (connection: StoredConnection) =>
  Effect.gen(function* () {
    const connections = yield* connectionRepository;
    const stored = Option.getOrThrow(yield* connections.one(connection.id));
    return { status: stored.status, detail: stored.statusDetail };
  });

/** Lists the titles of the `core.connection-error` notifications, oldest first. */
const listConnectionErrorTitles = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly title: string }>`
    SELECT title FROM notifications WHERE kind = 'core.connection-error' ORDER BY created_at, id
  `;
  return rows.map((row) => row.title);
});

/** Makes the fixture record the second each poll starts at, and returns that list. */
const recordPollTimes = (fixture: EventSourceFixture, feed: string): Array<number> => {
  const times: Array<number> = [];
  const poll = fixture.poll;
  fixture.poll = (polled) =>
    polled === feed
      ? Effect.andThen(
          Effect.map(readElapsedSeconds, (seconds) => times.push(seconds)),
          poll(polled),
        )
      : poll(polled);
  return times;
};

const failWithBadGateway = () => Effect.fail(new PluginError({ message: "Acme answered 502" }));

describe("computeFeedInterval", () => {
  const feed: FeedDeclaration = { defaultIntervalSeconds: 60, minIntervalSeconds: 30 };

  it.each([
    ["no interval of its own gets the default", feed, undefined, 60],
    ["its own interval above the minimum keeps it", feed, 45, 45],
    ["its own interval below the minimum gets the minimum", feed, 10, 30],
    ["no minimum has the default as its minimum", { defaultIntervalSeconds: 60 }, 10, 60],
  ] as const)("a Connection with %s", (_, declaration, override, expected) => {
    expect(computeFeedInterval(declaration, override)).toBe(expected);
  });
});

describe("computeRetryDelay", () => {
  it("doubles the interval per failure up to 15 minutes", () => {
    expect([1, 2, 3, 4, 5].map((failures) => computeRetryDelay(60, failures))).toEqual([
      120, 240, 480, 900, 900,
    ]);
  });

  it("never waits less than the interval itself", () => {
    expect(computeRetryDelay(3600, 3)).toBe(3600);
  });
});

describe("IngestLoops polling", () => {
  it("polls each feed right after the open, then once per interval", async () => {
    const fixture = createEventSourceFixture({
      feeds: {
        notifications: { defaultIntervalSeconds: 60 },
        repos: { defaultIntervalSeconds: 300 },
      },
    });
    const notifications = recordPollTimes(fixture, "notifications");
    const repos = recordPollTimes(fixture, "repos");

    await run(
      Effect.gen(function* () {
        yield* openConnection(fixture);
        yield* advance(300);
      }),
    );

    expect(notifications).toEqual([0, 60, 120, 180, 240, 300]);
    expect(repos).toEqual([0, 300]);
    expect(fixture.calls.filter((call) => call === "open")).toHaveLength(1);
  });

  it("uses the Connection's own interval, but never one below the feed's minimum", async () => {
    const fixture = createEventSourceFixture({
      feeds: {
        notifications: { defaultIntervalSeconds: 60, minIntervalSeconds: 30 },
        repos: { defaultIntervalSeconds: 300 },
      },
    });
    const notifications = recordPollTimes(fixture, "notifications");
    const repos = recordPollTimes(fixture, "repos");

    await run(
      Effect.gen(function* () {
        yield* openConnection(fixture, { notifications: 10, repos: 600 });
        yield* advance(600);
      }),
    );

    expect(notifications.slice(0, 4)).toEqual([0, 30, 60, 90]);
    expect(repos).toEqual([0, 600]);
  });

  it("waits as long as the external system asks, but never less than the interval", async () => {
    const fixture = createEventSourceFixture();
    const hints = [200, 10];
    fixture.poll = () => Effect.succeed({ nextAfterSeconds: hints.shift() ?? 0 });
    const times = recordPollTimes(fixture, "notifications");

    await run(
      Effect.gen(function* () {
        yield* openConnection(fixture);
        yield* advance(320);
      }),
    );

    expect(times).toEqual([0, 200, 260, 320]);
  });

  it("ignores a wait that is not a finite number, and caps a longer one at one day", async () => {
    const fixture = createEventSourceFixture();
    const hints = [Number.NaN, Number.POSITIVE_INFINITY, 1e9];
    fixture.poll = () => Effect.succeed({ nextAfterSeconds: hints.shift() ?? 0 });
    const times = recordPollTimes(fixture, "notifications");

    await run(
      Effect.gen(function* () {
        yield* openConnection(fixture);
        yield* advance(120 + MAX_FEED_INTERVAL_SECONDS);
      }),
    );

    expect(times).toEqual([0, 60, 120, 120 + MAX_FEED_INTERVAL_SECONDS]);
  });

  it("never runs two polls of one handle at a time", async () => {
    const fixture = createEventSourceFixture({
      feeds: {
        notifications: { defaultIntervalSeconds: 60 },
        repos: { defaultIntervalSeconds: 60 },
      },
    });
    fixture.poll = () => Effect.as(Effect.sleep(Duration.seconds(20)), {});

    await run(
      Effect.gen(function* () {
        yield* openConnection(fixture);
        yield* advance(200);
      }),
    );

    expect(fixture.calls.filter((call) => call.startsWith("poll ")).length).toBeGreaterThan(4);
    expect(fixture.countMostPollsAtOnce()).toBe(1);
  });
});

describe("IngestLoops failures", () => {
  it("backs off, sets error with one notification at the fifth failure, and keeps polling", async () => {
    const fixture = createEventSourceFixture();
    fixture.poll = failWithBadGateway;
    const times = recordPollTimes(fixture, "notifications");

    const seen = await run(
      Effect.gen(function* () {
        const { connection } = yield* openConnection(fixture);
        yield* advance(840);
        const afterFour = yield* readStatus(connection);
        yield* advance(900);
        const afterFive = yield* readStatus(connection);
        yield* advance(1800);
        return {
          afterFour,
          afterFive,
          afterSeven: yield* readStatus(connection),
          titles: yield* listConnectionErrorTitles,
        };
      }),
    );

    // Waits of 120, 240, 480, then 900 seconds, the cap.
    expect(times).toEqual([0, 120, 360, 840, 1740, 2640, 3540]);
    expect(seen.afterFour).toEqual({ status: "connected", detail: undefined });
    expect(seen.afterFive).toEqual({
      status: "error",
      detail: "notifications: Acme answered 502",
    });
    expect(seen.afterSeven.status).toBe("error");
    expect(seen.titles).toEqual(["Acme connection 'work' keeps failing"]);
  });

  it("logs every failed poll as a warning that names the source, the Connection and the feed", async () => {
    const fixture = createEventSourceFixture();
    fixture.poll = failWithBadGateway;

    const { value, warnings } = await runRecording(
      Effect.gen(function* () {
        const { connection } = yield* openConnection(fixture);
        yield* advance(120);
        const source = (yield* (yield* PluginHost).listActiveEventSources())[0];
        return { connectionId: connection.id, sourceId: source?.id };
      }),
    );

    const warning = `The event source ${String(value.sourceId)} failed to poll the feed notifications on the Connection ${value.connectionId}: Acme answered 502`;
    expect(warnings).toEqual([warning, warning]);
  });

  it("follows the latest failure in the detail of an error Connection, announcing only a change and raising no second notification", async () => {
    const fixture = createEventSourceFixture();
    const messages = ["Acme answered 502", "Acme answered 504"];
    let polls = 0;
    // Five failures with the first message, two with the second, then two with it again.
    fixture.poll = () => Effect.fail(new PluginError({ message: messages[polls++ < 5 ? 0 : 1]! }));

    const { value, announced } = await runRecording(
      Effect.gen(function* () {
        const { connection } = yield* openConnection(fixture);
        yield* advance(1740);
        const atError = yield* readStatus(connection);
        yield* advance(1800);
        return {
          connection,
          atError,
          later: yield* readStatus(connection),
          titles: yield* listConnectionErrorTitles,
        };
      }),
    );

    expect(polls).toBe(7);
    expect(value.atError.detail).toBe("notifications: Acme answered 502");
    expect(value.later).toEqual({ status: "error", detail: "notifications: Acme answered 504" });
    expect(value.titles).toHaveLength(1);
    // One announcement for the change to error, one for the changed detail; none for the repeat.
    const connectionChanges = announced.filter(
      (change) => change._tag === "record" && change.topic === "connection",
    );
    expect(connectionChanges).toHaveLength(2);
  });

  it("keeps the source warning a poll returns until a later poll replaces or clears it, announcing only a change", async () => {
    const fixture = createEventSourceFixture();
    const gap = "Hercule was not connected from 09:12 to 10:05 UTC, so some events may be missing.";
    // Set, left out, set again unchanged, replaced, cleared.
    const answers = [
      { sourceWarning: gap },
      {},
      { sourceWarning: gap },
      { sourceWarning: `${gap} And more.` },
      { sourceWarning: null },
    ];
    fixture.poll = () => Effect.succeed(answers.shift() ?? {});

    const { value, announced } = await runRecording(
      Effect.gen(function* () {
        const { connection } = yield* openConnection(fixture);
        const read = Effect.map(
          Effect.flatMap(connectionRepository, (connections) => connections.one(connection.id)),
          (stored) => Option.getOrThrow(stored).sourceWarning,
        );
        const seen = [yield* read];
        for (let poll = 1; poll < 5; poll++) {
          yield* advance(60);
          seen.push(yield* read);
        }
        return seen;
      }),
    );

    expect(value).toEqual([gap, gap, gap, `${gap} And more.`, undefined]);
    const connectionChanges = announced.filter(
      (change) => change._tag === "record" && change.topic === "connection",
    );
    expect(connectionChanges).toHaveLength(3);
  });

  it("names the failing feed in the detail when an error Connection is opened again", async () => {
    const fixture = createEventSourceFixture({
      feeds: {
        notifications: { defaultIntervalSeconds: 60 },
        entities: { defaultIntervalSeconds: 60 },
      },
    });
    fixture.poll = (feed) => (feed === "notifications" ? failWithBadGateway() : Effect.succeed({}));

    const seen = await run(
      Effect.gen(function* () {
        const { connection, ingest } = yield* openConnection(fixture);
        yield* advance(1740);
        const before = yield* readStatus(connection);
        yield* ingest.close(connection.id);
        fixture.poll = (feed) =>
          feed === "entities"
            ? Effect.fail(new PluginError({ message: "GitHub returned status 502" }))
            : Effect.succeed({});
        const stored = Option.getOrThrow(
          yield* Effect.flatMap(connectionRepository, (connections) =>
            connections.one(connection.id),
          ),
        );
        const host = yield* PluginHost;
        const source = (yield* host.listActiveEventSources())[0];
        if (source === undefined) return yield* Effect.die("the fixture registered no source");
        yield* ingest.open(source, stored, host.listActiveEventSources);
        yield* advance(0);
        return {
          before,
          after: yield* readStatus(connection),
          notes: (yield* listConnectionErrorTitles).length,
        };
      }),
    );

    expect(seen).toEqual({
      before: { status: "error", detail: "notifications: Acme answered 502" },
      after: { status: "error", detail: "entities: GitHub returned status 502" },
      notes: 1,
    });
  });

  it("follows a failure in the detail of a Connection set to error from outside the loop, with no notification", async () => {
    const fixture = createEventSourceFixture();
    let failing = false;
    fixture.poll = () => (failing ? failWithBadGateway() : Effect.succeed({}));

    const seen = await run(
      Effect.gen(function* () {
        const { connection } = yield* openConnection(fixture);
        // Set to error as a failed token refresh would, while the handle is open.
        const connections = yield* connectionRepository;
        yield* inTransaction(
          connections.update(
            connection.id,
            { status: "error", statusDetail: "The token could not be refreshed" },
            yield* nowIso,
          ),
        );
        failing = true;
        yield* advance(60);
        return {
          status: yield* readStatus(connection),
          titles: yield* listConnectionErrorTitles,
        };
      }),
    );

    expect(seen).toEqual({
      status: { status: "error", detail: "notifications: Acme answered 502" },
      titles: [],
    });
  });

  it("never writes a failure's detail over needs-reauth", async () => {
    const fixture = createEventSourceFixture();
    fixture.poll = failWithBadGateway;

    const seen = await run(
      Effect.gen(function* () {
        const { connection } = yield* openConnection(fixture);
        yield* advance(1740);
        const connections = yield* connectionRepository;
        yield* inTransaction(
          connections.update(
            connection.id,
            { status: "needs-reauth", statusDetail: "Sign in again" },
            yield* nowIso,
          ),
        );
        yield* advance(1800);
        return yield* readStatus(connection);
      }),
    );

    expect(seen).toEqual({ status: "needs-reauth", detail: "Sign in again" });
  });

  it("sets the Connection back to connected after a success, with the detail cleared", async () => {
    const fixture = createEventSourceFixture();
    fixture.poll = failWithBadGateway;

    const seen = await run(
      Effect.gen(function* () {
        const { connection } = yield* openConnection(fixture);
        yield* advance(1740);
        const failed = yield* readStatus(connection);
        fixture.poll = () => Effect.succeed({});
        yield* advance(900);
        return { failed, recovered: yield* readStatus(connection) };
      }),
    );

    expect(seen.failed.status).toBe("error");
    expect(seen.recovered).toEqual({ status: "connected", detail: undefined });
  });

  it("keeps an error Connection in error when it is opened again and its feed still fails", async () => {
    const fixture = createEventSourceFixture();
    fixture.poll = failWithBadGateway;

    const seen = await run(
      Effect.gen(function* () {
        const { connection, ingest } = yield* openConnection(fixture);
        yield* advance(1740);
        const before = (yield* readStatus(connection)).status;
        const notesBefore = (yield* listConnectionErrorTitles).length;
        yield* ingest.close(connection.id);
        // Opened again as the reconciler would: from the Connection as it is now stored.
        const stored = Option.getOrThrow(
          yield* Effect.flatMap(connectionRepository, (connections) =>
            connections.one(connection.id),
          ),
        );
        const host = yield* PluginHost;
        const source = (yield* host.listActiveEventSources())[0];
        if (source === undefined) return yield* Effect.die("the fixture registered no source");
        yield* ingest.open(source, stored, host.listActiveEventSources);
        yield* advance(0);
        const afterReopen = (yield* readStatus(connection)).status;
        yield* advance(1740);
        return {
          before,
          notesBefore,
          afterReopen,
          after: (yield* readStatus(connection)).status,
          notes: (yield* listConnectionErrorTitles).length,
        };
      }),
    );

    expect(seen).toEqual({
      before: "error",
      notesBefore: 1,
      afterReopen: "error",
      after: "error",
      notes: 1,
    });
  });

  it("keeps a Connection in error until every feed has polled successfully", async () => {
    const fixture = createEventSourceFixture({
      feeds: {
        notifications: { defaultIntervalSeconds: 60 },
        repos: { defaultIntervalSeconds: 60 },
      },
    });
    fixture.poll = (feed) => (feed === "notifications" ? failWithBadGateway() : Effect.succeed({}));

    const seen = await run(
      Effect.gen(function* () {
        const { connection } = yield* openConnection(fixture);
        yield* advance(1740);
        const failed = (yield* readStatus(connection)).status;
        yield* advance(600);
        const stillFailing = (yield* readStatus(connection)).status;
        fixture.poll = () => Effect.succeed({});
        yield* advance(900);
        return { failed, stillFailing, recovered: (yield* readStatus(connection)).status };
      }),
    );

    expect(seen).toEqual({ failed: "error", stillFailing: "error", recovered: "connected" });
  });

  it("stops a poll that runs longer than 5 minutes, and counts it as a failure", async () => {
    const fixture = createEventSourceFixture();
    fixture.poll = () => Effect.never;
    const times = recordPollTimes(fixture, "notifications");

    const seen = await run(
      Effect.gen(function* () {
        const { connection } = yield* openConnection(fixture);
        yield* advance(3240);
        return yield* readStatus(connection);
      }),
    );

    // Each poll is stopped after 300 seconds, then waits 120, 240, 480 and 900 seconds.
    expect(times).toEqual([0, 420, 960, 1740, 2940]);
    expect(seen.status).toBe("error");
    expect(seen.detail).toContain(`stopped after ${POLL_TIMEOUT_SECONDS} seconds`);
  });

  it("does not count a poll whose emit is refused because the Connection was disabled", async () => {
    const fixture = createEventSourceFixture();
    let emitted = 0;
    fixture.poll = () => {
      const handle = fixture.opened[0];
      if (handle === undefined) return Effect.die("the source was never opened");
      emitted += 1;
      return Effect.as(
        handle.context.emit({
          kind: EVENT_SOURCE_FIXTURE.kind,
          dedupKey: `thing-${emitted}`,
          occurredAt: "2026-09-01T12:00:00Z",
          payload: { title: "Shipped" },
          refs: [],
          title: "Shipped",
          author: null,
        }),
        {},
      );
    };
    const times = recordPollTimes(fixture, "notifications");

    const written = await run(
      Effect.gen(function* () {
        const { connection } = yield* openConnection(fixture);
        const connections = yield* connectionRepository;
        yield* inTransaction(
          connections.update(connection.id, { status: "disabled" }, yield* nowIso),
        );
        yield* advance(300);
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{ readonly dedupKey: string }>`
          SELECT dedup_key AS dedupKey FROM events WHERE kind = ${EVENT_SOURCE_FIXTURE.kind}
        `;
      }),
    );

    // Not counted, so the feed keeps its interval instead of backing off.
    expect(times).toEqual([0, 60, 120, 180, 240, 300]);
    expect(written).toEqual([{ dedupKey: "thing-1" }]);
  });

  it("counts a crash in poll as a failure", async () => {
    const fixture = createEventSourceFixture();
    fixture.poll = () => Effect.die(new Error("undefined is not a function"));

    const seen = await run(
      Effect.gen(function* () {
        const { connection } = yield* openConnection(fixture);
        yield* advance(1740);
        return yield* readStatus(connection);
      }),
    );

    expect(seen).toEqual({ status: "error", detail: "notifications: undefined is not a function" });
  });

  it("leaves a status the user set while the polls were failing", async () => {
    const fixture = createEventSourceFixture();
    fixture.poll = failWithBadGateway;

    const seen = await run(
      Effect.gen(function* () {
        const { connection } = yield* openConnection(fixture);
        const connections = yield* connectionRepository;
        yield* inTransaction(
          connections.update(connection.id, { status: "disabled" }, yield* nowIso),
        );
        yield* advance(1740);
        return { status: yield* readStatus(connection), titles: yield* listConnectionErrorTitles };
      }),
    );

    expect(seen.status.status).toBe("disabled");
    expect(seen.titles).toEqual([]);
  });

  it("sets needs-reauth at the first AuthError, closes the handle and stops polling", async () => {
    const fixture = createEventSourceFixture();
    fixture.poll = () => Effect.fail(new AuthError({ message: "Acme rejected the token" }));

    const seen = await run(
      Effect.gen(function* () {
        const { connection, ingest } = yield* openConnection(fixture);
        yield* advance(3600);
        return { status: yield* readStatus(connection), open: yield* ingest.listOpen() };
      }),
    );

    expect(seen.status).toEqual({ status: "needs-reauth", detail: "Acme rejected the token" });
    expect(fixture.calls).toEqual(["open", "poll notifications", "polled notifications", "close"]);
    expect(seen.open).toEqual([]);
  });

  it("raises one Notification for an AuthError, and one more for an AuthError after a reconnect", async () => {
    const fixture = createEventSourceFixture();
    fixture.poll = () => Effect.fail(new AuthError({ message: "Acme rejected the token" }));

    const seen = await run(
      Effect.gen(function* () {
        const { connection, ingest } = yield* openConnection(fixture);
        yield* advance(3600);
        const afterFirst = yield* listConnectionErrorTitles;
        // The user reconnects, which sets the Connection `connected`, and the
        // controller daemon opens it again.
        const connections = yield* connectionRepository;
        yield* inTransaction(
          connections.update(connection.id, { status: "connected" }, yield* nowIso),
        );
        const host = yield* PluginHost;
        const source = (yield* host.listActiveEventSources())[0];
        if (source === undefined) return yield* Effect.die("the fixture registered no source");
        yield* ingest.open(source, connection, host.listActiveEventSources);
        yield* advance(3600);
        return { afterFirst, afterSecond: yield* listConnectionErrorTitles };
      }),
    );

    expect(seen.afterFirst).toHaveLength(1);
    expect(seen.afterFirst[0]).toContain("needs signing in again");
    expect(seen.afterSecond).toHaveLength(2);
  });

  it("ignores an AuthError when the credentials were replaced while the poll ran", async () => {
    const fixture = createEventSourceFixture();
    const started = Deferred.makeUnsafe<void>();
    const rejected = Deferred.makeUnsafe<void>();
    let polls = 0;
    // The first poll is rejected, but the user reconnects with a new token
    // before the rejection comes back.
    fixture.poll = () => {
      polls += 1;
      if (polls > 1) return Effect.succeed({});
      return Effect.andThen(
        Effect.andThen(Deferred.succeed(started, undefined), Deferred.await(rejected)),
        Effect.fail(new AuthError({ message: "Acme rejected the token" })),
      );
    };

    const seen = await run(
      Effect.gen(function* () {
        const { connection, ingest } = yield* openConnection(fixture);
        yield* Deferred.await(started);
        // Written from here rather than inside the poll: encrypting a secret
        // takes real time, which the test clock does not wait for.
        const owner = { kind: "connection", id: connection.id } as const;
        yield* inTransaction(
          Effect.flatMap(Secrets, (secrets) =>
            secrets.set(owner, "token", Redacted.make("a-new-token")),
          ),
        );
        yield* Deferred.succeed(rejected, undefined);
        yield* advance(60);
        return {
          status: yield* readStatus(connection),
          open: yield* ingest.listOpen(),
          calls: [...fixture.calls],
        };
      }),
    );

    expect(seen.status).toEqual({ status: "connected", detail: undefined });
    // Polled again one interval later, with the handle still open.
    expect(seen.calls.filter((call) => call === "poll notifications")).toHaveLength(2);
    expect(seen.calls).not.toContain("close");
    expect(seen.open).toHaveLength(1);
  });
});

describe("an AuthError while a refresh of the Connection's token is in flight", () => {
  it("does not mark the Connection once the refresh has stored its new token", async () => {
    const provider = startFakeOAuthProvider();
    const fixture = createEventSourceFixture({ deviceProviderUrl: provider.base });
    const rejected = Deferred.makeUnsafe<void>();
    let polls = 0;
    // The first poll is rejected, as a poll is when the provider has already
    // invalidated the old token for a refresh that has not stored the new one.
    fixture.poll = () => {
      polls += 1;
      if (polls > 1) return Effect.succeed({});
      return Effect.andThen(
        Deferred.await(rejected),
        Effect.fail(new AuthError({ message: "Acme rejected the token" })),
      );
    };
    const refreshAsked = Promise.withResolvers<void>();
    const refreshMayAnswer = Promise.withResolvers<void>();
    provider.answers.token = async () => {
      refreshAsked.resolve();
      await refreshMayAnswer.promise;
      return buildJsonResponse({
        access_token: "refreshed-token",
        refresh_token: "refresh-2",
        token_type: "bearer",
        expires_in: 8 * 60 * 60,
      });
    };
    const waitRealMillis = (millis: number) =>
      Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, millis)));

    try {
      const seen = await run(
        Effect.gen(function* () {
          const host = yield* PluginHost;
          yield* host.boot([fixture.plugin]);
          const connection = yield* insertFixtureConnection();
          // A token inside the refresh margin, so the first read refreshes it.
          yield* inTransaction(
            Effect.flatMap(Secrets, (secrets) =>
              secrets.set(
                { kind: "connection", id: connection.id },
                OAUTH_TOKENS,
                Redacted.make(
                  serializeTokens({
                    accessToken: "stored-token",
                    refreshToken: "refresh-1",
                    expiresAt: new Date(START + 5 * 60 * 1000).toISOString(),
                  }),
                ),
              ),
            ),
          );
          const source = (yield* host.listActiveEventSources())[0];
          if (source === undefined) return yield* Effect.die("the fixture registered no source");
          const ingest = yield* IngestLoops;
          yield* ingest.open(source, connection, host.listActiveEventSources);
          yield* advance(0);

          const types = yield* ConnectionTypes;
          const refreshing = yield* Effect.forkChild(types.readCredentialsForUse(connection.id));
          yield* Effect.promise(() => refreshAsked.promise);
          yield* Deferred.succeed(rejected, undefined);
          // The poll's AuthError now waits for the refresh to end.
          yield* waitRealMillis(50);
          refreshMayAnswer.resolve();
          yield* Fiber.join(refreshing);

          // The ingest goes on polling one interval after it ignored the AuthError.
          for (let attempt = 0; attempt < 100 && polls < 2; attempt++) {
            yield* advance(60);
            yield* waitRealMillis(10);
          }
          return {
            status: yield* readStatus(connection),
            polls,
            open: yield* ingest.listOpen(),
          };
        }),
      );

      expect(seen.status).toEqual({ status: "connected", detail: undefined });
      expect(seen.polls).toBe(2);
      expect(seen.open).toHaveLength(1);
    } finally {
      await provider.stop();
    }
  });
});

describe("IngestLoops opening", () => {
  it("retries a failing open with backoff, counting toward error like a poll", async () => {
    const fixture = createEventSourceFixture();
    let failures = FAILURES_BEFORE_ERROR;
    fixture.open = () =>
      failures-- > 0 ? Effect.fail(new PluginError({ message: "Acme is down" })) : Effect.void;

    const seen = await run(
      Effect.gen(function* () {
        const { connection } = yield* openConnection(fixture);
        yield* advance(1740);
        const failed = yield* readStatus(connection);
        yield* advance(900);
        return {
          failed,
          opened: yield* readStatus(connection),
          titles: yield* listConnectionErrorTitles,
        };
      }),
    );

    expect(seen.failed).toEqual({ status: "error", detail: "open: Acme is down" });
    expect(seen.opened).toEqual({ status: "connected", detail: undefined });
    expect(seen.titles).toHaveLength(1);
    expect(fixture.calls.filter((call) => call === "open")).toHaveLength(6);
    // The handle polls once it opens, and the stack closes it when the test ends.
    expect(fixture.calls.slice(-4)).toEqual([
      "open",
      "poll notifications",
      "polled notifications",
      "close",
    ]);
  });

  it("sets needs-reauth when the open fails with an AuthError, and never polls", async () => {
    const fixture = createEventSourceFixture();
    fixture.open = () => Effect.fail(new AuthError({ message: "Acme rejected the token" }));

    const seen = await run(
      Effect.gen(function* () {
        const { connection } = yield* openConnection(fixture);
        yield* advance(600);
        return yield* readStatus(connection);
      }),
    );

    expect(seen).toEqual({ status: "needs-reauth", detail: "Acme rejected the token" });
    expect(fixture.calls).toEqual(["open"]);
  });

  it("passes the Connection's id, config and account to open", async () => {
    const fixture = createEventSourceFixture();

    const connection = await run(
      Effect.map(openConnection(fixture), (opened) => opened.connection),
    );

    expect(fixture.opened.map((one) => one.connection)).toEqual([
      { id: connection.id, config: {}, accountId: "acme-1", displayName: "Acme" },
    ]);
  });
});

describe("IngestLoops closing", () => {
  it("interrupts a running poll, then calls close once, and polls no more", async () => {
    const fixture = createEventSourceFixture();
    fixture.poll = () => Effect.as(Effect.sleep(Duration.seconds(30)), {});

    const seen = await run(
      Effect.gen(function* () {
        const { connection, ingest } = yield* openConnection(fixture);
        yield* advance(10);
        yield* ingest.close(connection.id);
        const calls = [...fixture.calls];
        yield* advance(600);
        return { calls, open: yield* ingest.listOpen() };
      }),
    );

    expect(seen.calls).toEqual(["open", "poll notifications", "polled notifications", "close"]);
    expect(fixture.calls).toEqual(seen.calls);
    expect(seen.open).toEqual([]);
  });

  it("closes every Connection of a plugin when the plugin stops", async () => {
    const fixture = createEventSourceFixture();

    const open = await run(
      Effect.gen(function* () {
        const { ingest } = yield* openConnection(fixture);
        const host = yield* PluginHost;
        yield* host.stop(EVENT_SOURCE_FIXTURE.pluginId);
        return yield* ingest.listOpen();
      }),
    );

    expect(open).toEqual([]);
    expect(fixture.calls.at(-1)).toBe("close");
  });

  it("gives up on a close that does not return within 10 seconds", async () => {
    const fixture = createEventSourceFixture();
    fixture.close = () => Effect.never;

    const open = await run(
      Effect.gen(function* () {
        const { connection, ingest } = yield* openConnection(fixture);
        const closing = yield* Effect.forkChild(ingest.close(connection.id));
        yield* advance(CLOSE_TIMEOUT_SECONDS);
        yield* Fiber.join(closing);
        return yield* ingest.listOpen();
      }),
    );

    expect(open).toEqual([]);
    expect(fixture.calls.at(-1)).toBe("close");
  });
});
