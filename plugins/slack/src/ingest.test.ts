/**
 * Tests the Slack mentions ingest end to end against a fake Slack: events
 * pushed over a real Socket Mode connection on this machine, what is kept and
 * acknowledged, and what each poll reports and emits. Time moves only on the
 * test clock.
 */
import { describe, expect, it } from "vitest";
import { Effect, Result } from "effect";
import { TestClock } from "effect/testing";
import type { IngestHandle, OpenSignal } from "@hercule/plugin-host";
import { MAX_PENDING, MENTIONS_FEED, openWithClient } from "./ingest";
import { APP_TOKEN_FIELD, USER_TOKEN_FIELD } from "./mentions-connection-type";
import {
  ADA,
  APP_TOKEN,
  buildFakeSlack,
  buildIngestHarness,
  buildMessageEvent,
  buildPermalink,
  CONNECTION,
  INCIDENT,
  JUN,
  LAUNCH,
  MARTA,
  TEAM,
  USER_TOKEN,
  type FakeMessage,
  type FakeSlack,
  type IngestHarness,
} from "./testing";

/** 2026-12-12 09:00 UTC in UNIX seconds, where every message of the tests starts. */
const START = 1_797_066_000;

/** A Slack timestamp `minutes` after `START`. */
const tsAt = (minutes: number, sequence = 1): string =>
  `${String(START + minutes * 60)}.${String(sequence).padStart(6, "0")}`;

const pollOnce = (handle: IngestHandle) => Effect.result(handle.poll(MENTIONS_FEED));

/** What a test drives: the fake Slack, the host's side, and the open handle. */
interface Open {
  readonly slack: FakeSlack;
  readonly harness: IngestHarness;
  readonly handle: IngestHandle;
  /** Adds the message to the workspace, pushes its event, and waits until it is acknowledged. */
  readonly post: (
    message: FakeMessage,
    options?: Parameters<typeof buildMessageEvent>[1],
  ) => Effect.Effect<void>;
  readonly poll: () => ReturnType<typeof pollOnce>;
}

/** Waits until the fake Slack's `condition` holds. */
const until = (slack: FakeSlack, condition: () => boolean) =>
  Effect.promise(() => slack.socket.until(condition));

/**
 * Opens a handle against a fresh fake Slack on the test clock, waits for its
 * first Socket Mode connection, runs `test`, and closes everything.
 */
const withOpenHandle = (
  test: (open: Open) => Effect.Effect<void, unknown>,
  harness: IngestHarness = buildIngestHarness(),
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const slack = buildFakeSlack();
        yield* Effect.addFinalizer(() => Effect.sync(slack.socket.stop));
        const handle = yield* openWithClient(CONNECTION, harness.context, slack.layer);
        yield* Effect.addFinalizer(() => handle.close);
        yield* until(slack, () => slack.socket.isOpen());
        yield* test({
          slack,
          harness,
          handle,
          post: (message, options) =>
            Effect.suspend(() => {
              slack.messages.push(message);
              const id = slack.socket.push(buildMessageEvent(message, options));
              return until(slack, () => slack.socket.acknowledged.includes(id));
            }),
          poll: () => pollOnce(handle),
        });
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  );

/** Returns the keys of what the handle kept and has not yet put on the Inbox. */
const listKept = (harness: IngestHarness) =>
  [...harness.state.keys()].filter((key) => key.startsWith("pending/"));

/** Marks the signal of the harness's first event open, as the core does once the event raised it. */
const openFirstSignal = (harness: IngestHarness) => {
  const [event] = harness.events;
  harness.openSignals.push({
    kind: "slack/mention",
    threadRef: event!.refs[0]!,
    event: { dedupKey: event!.dedupKey, occurredAt: event!.occurredAt },
    raisedAt: event!.occurredAt,
  } satisfies OpenSignal);
};

const ROOT: FakeMessage = {
  channel: LAUNCH.id,
  ts: tsAt(0),
  user: JUN.id,
  text: "Launch checklist for Thursday: who owns the status page?",
};

describe("a mention in a thread", () => {
  const mention: FakeMessage = {
    channel: LAUNCH.id,
    ts: tsAt(5),
    threadTs: ROOT.ts,
    user: MARTA.id,
    text: `<@${ADA.id}> can you take the status page? &lt;3`,
  };

  it("is kept before Slack is told it arrived, and reaches the Inbox on the next poll", () =>
    withOpenHandle(({ slack, harness, post, poll }) =>
      Effect.gen(function* () {
        slack.messages.push(ROOT);
        yield* post(mention);
        expect(listKept(harness)).toHaveLength(1);
        expect(harness.events).toEqual([]);

        expect(Result.isSuccess(yield* poll())).toBe(true);
        const ref = `slack:thread:${TEAM}/${LAUNCH.id}/${ROOT.ts}`;
        const permalink = buildPermalink(mention);
        expect(harness.observed).toEqual([
          {
            ref,
            url: permalink,
            kind: "thread",
            title: ROOT.text,
            lifecycle: "open",
            concerns: [],
            sourceCreatedAt: "2026-12-12T09:00:00.000Z",
            sourceUpdatedAt: "2026-12-12T09:05:00.000Z",
            fields: { channel: "launch", author: "Jun Park" },
          },
        ]);
        expect(harness.events).toEqual([
          {
            kind: "slack.mentioned",
            dedupKey: `slack.mentioned:${TEAM}/${LAUNCH.id}/${mention.ts}`,
            occurredAt: "2026-12-12T09:05:00.000Z",
            refs: [ref],
            url: permalink,
            title: "Marta Kovacs mentioned you in #launch",
            author: "Marta Kovacs",
            payload: {
              team: TEAM,
              channel: { id: LAUNCH.id, name: "launch", private: false },
              message: {
                ts: mention.ts,
                threadTs: ROOT.ts,
                author: { id: MARTA.id, name: "Marta Kovacs" },
                text: "@Ada can you take the status page? <3",
                permalink,
              },
              earlier: [{ ts: ROOT.ts, author: { id: JUN.id, name: "Jun Park" }, text: ROOT.text }],
            },
          },
        ]);
        expect(listKept(harness)).toEqual([]);
      }),
    ));

  it("keeps only the thread's first message and the last 8 before the mention", () =>
    withOpenHandle(({ slack, harness, post, poll }) =>
      Effect.gen(function* () {
        slack.messages.push(ROOT);
        const replies = Array.from({ length: 12 }, (_, index) => ({
          channel: LAUNCH.id,
          ts: tsAt(1, index + 1),
          threadTs: ROOT.ts,
          user: JUN.id,
          text: `note ${String(index + 1)}`,
        }));
        slack.messages.push(...replies, {
          channel: LAUNCH.id,
          ts: tsAt(1, 50),
          threadTs: ROOT.ts,
          user: JUN.id,
          text: "Jun joined",
          subtype: "channel_join",
        });
        yield* post(mention);
        // A later reply is not the mention's context.
        slack.messages.push({ ...mention, ts: tsAt(9), text: "after" });

        yield* poll();
        const payload = harness.events[0]?.payload as { earlier: Array<{ text: string }> };
        expect(payload.earlier.map(({ text }) => text)).toEqual([
          ROOT.text,
          ...replies.slice(-8).map(({ text }) => text),
        ]);
      }),
    ));
});

describe("a mention that starts no thread", () => {
  it("lands on a thread of its own, with no context, in a private channel too", () =>
    withOpenHandle(({ slack, harness, post, poll }) =>
      Effect.gen(function* () {
        const mention: FakeMessage = {
          channel: INCIDENT.id,
          ts: tsAt(3),
          user: JUN.id,
          text: `<@${ADA.id}> paging you for the rollback`,
        };
        yield* post(mention);
        yield* poll();
        expect(harness.events.map(({ refs }) => refs)).toEqual([
          [`slack:thread:${TEAM}/${INCIDENT.id}/${mention.ts}`],
        ]);
        expect(harness.events[0]?.payload).toMatchObject({
          channel: { id: INCIDENT.id, name: "incident-42", private: true },
          earlier: [],
        });
        expect(slack.calls.map(({ method }) => method)).not.toContain("conversations.replies");
      }),
    ));
});

describe("what is not a mention of the user", () => {
  it("is acknowledged and dropped at once: not kept, not read from Slack, not emitted", () =>
    withOpenHandle(({ slack, harness, post, poll }) =>
      Effect.gen(function* () {
        yield* post({ channel: LAUNCH.id, ts: tsAt(1), user: JUN.id, text: "lunch?" });
        yield* post({ channel: LAUNCH.id, ts: tsAt(2), user: ADA.id, text: `<@${ADA.id}> me` });
        yield* post({
          channel: LAUNCH.id,
          ts: tsAt(3),
          user: JUN.id,
          text: `<@${ADA.id}> edited`,
          subtype: "message_changed",
        });
        yield* post({ channel: LAUNCH.id, ts: tsAt(4), user: JUN.id, text: `<@${JUN.id}> self` });
        expect(listKept(harness)).toEqual([]);

        expect(Result.isSuccess(yield* poll())).toBe(true);
        expect(harness.events).toEqual([]);
        expect(slack.calls.map(({ method }) => method)).toEqual(["apps.connections.open"]);
      }),
    ));

  it("from another workspace or for another person is dropped, and the poll says so once", () =>
    withOpenHandle(({ harness, post, poll }) =>
      Effect.gen(function* () {
        const text = `<@${ADA.id}> hello`;
        yield* post({ channel: LAUNCH.id, ts: tsAt(1), user: JUN.id, text }, { team: "T0OTHER" });
        yield* post(
          { channel: LAUNCH.id, ts: tsAt(2), user: JUN.id, text },
          { authorizedUser: MARTA.id },
        );
        expect(listKept(harness)).toEqual([]);

        const polled = yield* poll();
        expect(Result.isFailure(polled) && polled.failure.message).toContain(
          "Slack sent 2 events for another workspace or person",
        );
        expect(harness.events).toEqual([]);
        expect(Result.isSuccess(yield* poll())).toBe(true);
      }),
    ));
});

describe("the user's reply", () => {
  const mention: FakeMessage = {
    channel: LAUNCH.id,
    ts: tsAt(10),
    threadTs: ROOT.ts,
    user: MARTA.id,
    text: `<@${ADA.id}> ready?`,
  };
  const replyAt = (minutes: number): FakeMessage => ({
    channel: LAUNCH.id,
    ts: tsAt(minutes),
    threadTs: ROOT.ts,
    user: ADA.id,
    text: "On it, my private words.",
  });
  const listReplied = (harness: IngestHarness) =>
    harness.events.filter(({ kind }) => kind === "slack.replied");

  it("ends the mention it came after, and keeps none of its text", () =>
    withOpenHandle(({ harness, post, poll }) =>
      Effect.gen(function* () {
        yield* post(mention);
        yield* poll();
        openFirstSignal(harness);

        yield* post(replyAt(12));
        yield* poll();
        expect(listReplied(harness)).toEqual([
          {
            kind: "slack.replied",
            dedupKey: `slack.replied:${TEAM}/${LAUNCH.id}/${tsAt(12)}`,
            occurredAt: "2026-12-12T09:12:00.000Z",
            refs: [`slack:thread:${TEAM}/${LAUNCH.id}/${ROOT.ts}`],
            title: "You replied in a Slack thread",
            author: null,
            payload: {
              team: TEAM,
              channel: { id: LAUNCH.id },
              message: { ts: tsAt(12), threadTs: ROOT.ts },
            },
          },
        ]);
        expect(JSON.stringify(harness.events)).not.toContain("private words");
      }),
    ));

  it("written before a newer mention never ends it, even when both arrive in one poll", () =>
    withOpenHandle(({ harness, post, poll }) =>
      Effect.gen(function* () {
        yield* post(replyAt(8));
        yield* post(mention);
        yield* poll();
        expect(harness.events.map(({ kind }) => kind)).toEqual(["slack.mentioned"]);

        // Another reply older than the mention, now that its signal is open.
        openFirstSignal(harness);
        yield* post(replyAt(9));
        yield* poll();
        expect(listReplied(harness)).toEqual([]);
      }),
    ));

  it("where no mention is open emits nothing", () =>
    withOpenHandle(({ harness, post, poll }) =>
      Effect.gen(function* () {
        yield* post(replyAt(12));
        yield* poll();
        expect(harness.events).toEqual([]);
        expect(listKept(harness)).toEqual([]);
      }),
    ));
});

describe("when the poll cannot finish", () => {
  const mention: FakeMessage = {
    channel: LAUNCH.id,
    ts: tsAt(2),
    user: MARTA.id,
    text: `<@${ADA.id}> quick one`,
  };

  it("keeps the mention and waits as long as Slack asks, when Slack limits the rate", () =>
    withOpenHandle(({ slack, harness, post, poll }) =>
      Effect.gen(function* () {
        yield* post(mention);
        slack.failures.set("chat.getPermalink", { status: 429, headers: { "retry-after": "30" } });
        expect(yield* poll()).toEqual(Result.succeed({ nextAfterSeconds: 30 }));
        expect(listKept(harness)).toHaveLength(1);

        slack.failures.clear();
        yield* poll();
        expect(harness.events).toHaveLength(1);
      }),
    ));

  it("keeps the mention and asks to reconnect, when Slack refuses the user token", () =>
    withOpenHandle(({ slack, harness, post, poll }) =>
      Effect.gen(function* () {
        yield* post(mention);
        slack.failures.set("chat.getPermalink", {
          status: 200,
          body: { ok: false, error: "token_revoked" },
        });
        const polled = yield* poll();
        expect(Result.isFailure(polled) && polled.failure._tag).toBe("AuthError");
        expect(listKept(harness)).toHaveLength(1);
      }),
    ));

  it("reports the mentions it could not keep, when too many are waiting", () => {
    const harness = buildIngestHarness();
    for (let index = 0; index < MAX_PENDING; index += 1) {
      harness.state.set(`pending/waiting-${String(index)}`, "not a message");
    }
    return withOpenHandle(
      ({ post, poll }) =>
        Effect.gen(function* () {
          yield* post(mention);
          const polled = yield* poll();
          expect(Result.isFailure(polled) && polled.failure.message).toContain(
            `1 mentions arrived while ${String(MAX_PENDING)} were waiting`,
          );
        }),
      harness,
    );
  });
});

describe("the Socket Mode connection", () => {
  it("moves to a new connection when Slack asks, and goes on receiving", () =>
    withOpenHandle(({ slack, harness, post, poll }) =>
      Effect.gen(function* () {
        slack.socket.sayDisconnect();
        yield* until(slack, () => slack.socket.opened() === 2 && slack.socket.isOpen());
        yield* post({ channel: LAUNCH.id, ts: tsAt(4), user: JUN.id, text: `<@${ADA.id}> hi` });
        expect(Result.isSuccess(yield* poll())).toBe(true);
        expect(harness.events).toHaveLength(1);
      }),
    ));

  it("reports a time it was down, once", () =>
    withOpenHandle(({ slack, poll }) =>
      Effect.gen(function* () {
        const hold = slack.socket.holdHello();
        slack.socket.sayDisconnect();
        yield* Effect.promise(() => hold.opened);
        yield* TestClock.adjust("5 minutes");
        hold.release();
        // An event acknowledged on the second connection orders the poll after its hello.
        yield* Effect.promise(() => {
          const id = slack.socket.push({ not: "an event this source reads" });
          return slack.socket.until(() => slack.socket.acknowledged.includes(id));
        });

        const polled = yield* poll();
        expect(Result.isFailure(polled) && polled.failure.message).toBe(
          "Hercule was not connected to Slack from 00:00 UTC to 00:05 UTC, so mentions sent then are not on the Inbox.",
        );
        expect(Result.isSuccess(yield* poll())).toBe(true);
      }),
    ));

  it("says on every poll that it is down, after a minute without a connection", () =>
    withOpenHandle(({ slack, poll }) =>
      Effect.gen(function* () {
        const hold = slack.socket.holdHello();
        slack.socket.sayDisconnect();
        yield* Effect.promise(() => hold.opened);
        expect(Result.isSuccess(yield* poll())).toBe(true);

        yield* TestClock.adjust("2 minutes");
        for (const polled of [yield* poll(), yield* poll()]) {
          expect(Result.isFailure(polled) && polled.failure.message).toBe(
            "Hercule has not been connected to Slack since 00:00 UTC, so mentions sent since then are missing. It keeps trying.",
          );
        }
        hold.release();
      }),
    ));

  it("never puts the tokens or the socket address in a message", () =>
    withOpenHandle(({ slack, poll }) =>
      Effect.gen(function* () {
        const hold = slack.socket.holdHello();
        slack.socket.sayDisconnect();
        yield* Effect.promise(() => hold.opened);
        yield* TestClock.adjust("2 minutes");
        const polled = yield* poll();
        const message = Result.isFailure(polled) ? polled.failure.message : "";
        expect(message).not.toBe("");
        for (const secret of [USER_TOKEN, APP_TOKEN, slack.socket.address]) {
          expect(message).not.toContain(secret);
        }
        hold.release();
      }),
    ));
});

describe("opening", () => {
  it("fails with an AuthError when the Connection has no app token", async () => {
    const slack = buildFakeSlack();
    try {
      const harness = buildIngestHarness({ [USER_TOKEN_FIELD]: USER_TOKEN, [APP_TOKEN_FIELD]: "" });
      const opened = await Effect.runPromise(
        Effect.result(openWithClient(CONNECTION, harness.context, slack.layer)),
      );
      expect(Result.isFailure(opened) && opened.failure._tag).toBe("AuthError");
    } finally {
      slack.socket.stop();
    }
  });
});
