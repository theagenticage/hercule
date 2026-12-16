/**
 * Tests the Slack mentions and DMs ingest end to end against a fake Slack: events
 * pushed over a real Socket Mode connection on this machine, what is kept and
 * acknowledged, and what each poll reports and emits. Time moves only on the
 * test clock.
 */
import { describe, expect, it } from "vitest";
import { Duration, Effect, Result, Scope } from "effect";
import { TestClock } from "effect/testing";
import type { IngestHandle, OpenSignal } from "@hercule/plugin-host";
import {
  describeMissed,
  MAX_PENDING,
  MENTIONS_FEED,
  openWithClient,
  WARNING_LIFETIME_MS,
} from "./ingest";
import { APP_TOKEN_FIELD, USER_TOKEN_FIELD } from "./mentions-connection-type";
import {
  ADA,
  APP_TOKEN,
  buildFakeSlack,
  buildIngestHarness,
  buildMessageEvent,
  buildPermalink,
  CONNECTION,
  DM_JUN,
  DM_MARTA,
  DM_MARTA_JUN,
  GROUP_DM,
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
  test: (open: Open) => Effect.Effect<void, unknown, Scope.Scope>,
  harness: IngestHarness = buildIngestHarness(),
  startAt = 0,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(startAt);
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

/** Returns the keys of the threads the handle remembers. */
const listThreads = (harness: IngestHarness) =>
  [...harness.state.keys()].filter((key) => key.startsWith("thread/"));

/**
 * Makes the socket drop and come back after `minutes`, and returns once the
 * new connection said hello: an event acknowledged on it orders what follows
 * after the hello.
 */
const dropFor = (slack: FakeSlack, minutes: number) =>
  Effect.gen(function* () {
    const hold = slack.socket.holdHello();
    slack.socket.sayDisconnect();
    yield* Effect.promise(() => hold.opened);
    yield* TestClock.adjust(Duration.minutes(minutes));
    hold.release();
    yield* Effect.promise(() => {
      const id = slack.socket.push({ not: "an event this source reads" });
      return slack.socket.until(() => slack.socket.acknowledged.includes(id));
    });
  });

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

  it("delivered late, after a newer mention in its thread reached the Inbox, is not put there", () =>
    withOpenHandle(({ slack, harness, post, poll }) =>
      Effect.gen(function* () {
        slack.messages.push(ROOT);
        const newer: FakeMessage = { ...mention, ts: tsAt(20), text: `<@${ADA.id}> and now?` };
        yield* post(newer);
        yield* poll();
        // Slack delays the older mention past the newer one, into a later poll.
        yield* post(mention);
        yield* poll();
        expect(harness.events.map(({ dedupKey }) => dedupKey)).toEqual([
          `slack.mentioned:${TEAM}/${LAUNCH.id}/${newer.ts}`,
        ]);
        expect(listKept(harness)).toEqual([]);
      }),
    ));

  it("kept twice in one poll, reaches the Inbox twice, once for each mention", () =>
    withOpenHandle(({ slack, harness, post, poll }) =>
      Effect.gen(function* () {
        slack.messages.push(ROOT);
        const newer: FakeMessage = { ...mention, ts: tsAt(20), text: `<@${ADA.id}> and now?` };
        yield* post(mention);
        yield* post(newer);
        yield* poll();
        expect(harness.events.map(({ dedupKey }) => dedupKey)).toEqual([
          `slack.mentioned:${TEAM}/${LAUNCH.id}/${mention.ts}`,
          `slack.mentioned:${TEAM}/${LAUNCH.id}/${newer.ts}`,
        ]);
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

  it("from another workspace or for another person is dropped, and the Connection warns until it is connected again", () =>
    withOpenHandle(({ harness, post, poll }) =>
      Effect.gen(function* () {
        expect(yield* poll()).toEqual(Result.succeed({ sourceWarning: null }));
        const text = `<@${ADA.id}> hello`;
        yield* post({ channel: LAUNCH.id, ts: tsAt(1), user: JUN.id, text }, { team: "T0OTHER" });
        expect(listKept(harness)).toEqual([]);
        expect(yield* poll()).toEqual(
          Result.succeed({
            sourceWarning:
              "Since 00:00 UTC on 1 Jan, Slack has sent events for another workspace or person, which Hercule dropped unread, so your mentions and DMs may not arrive. Use a Slack app that only you installed, and connect again with both of its tokens.",
          }),
        );

        // Such events may come once a day: the warning stays in between.
        yield* TestClock.adjust("25 hours");
        expect(yield* poll()).toEqual(Result.succeed({}));
        yield* post(
          { channel: LAUNCH.id, ts: tsAt(2), user: JUN.id, text },
          { authorizedUser: MARTA.id },
        );
        expect(yield* poll()).toEqual(Result.succeed({}));
        expect(harness.events).toEqual([]);
      }),
    ));
});

describe("an event Slack does not deliver for the user's own installation", () => {
  const mention: FakeMessage = {
    channel: INCIDENT.id,
    ts: tsAt(1),
    user: JUN.id,
    text: `<@${ADA.id}> secret rollback plan`,
  };
  const others: ReadonlyArray<{
    readonly name: string;
    readonly authorizations: ReadonlyArray<unknown> | null;
  }> = [
    { name: "no installation named", authorizations: null },
    { name: "an empty list", authorizations: [] },
    {
      name: "the user's id on a bot's installation",
      authorizations: [{ team_id: TEAM, user_id: ADA.id, is_bot: true }],
    },
    {
      name: "another person who installed the same app",
      authorizations: [{ team_id: TEAM, user_id: MARTA.id, is_bot: false }],
    },
    {
      name: "the user in another workspace",
      authorizations: [{ team_id: "T0OTHER", user_id: ADA.id, is_bot: false }],
    },
  ];

  for (const { name, authorizations } of others) {
    it(`is dropped unread, and the Connection warns: ${name}`, () =>
      withOpenHandle(({ slack, harness, post, poll }) =>
        Effect.gen(function* () {
          yield* post(mention, { authorizations });
          expect(listKept(harness)).toEqual([]);
          const result = yield* poll();
          expect(Result.isSuccess(result) && result.success.sourceWarning).toContain(
            "Slack has sent events for another workspace or person",
          );
          expect(harness.events).toEqual([]);
          expect(slack.calls.map(({ method }) => method)).toEqual(["apps.connections.open"]);
          expect(JSON.stringify([...harness.state.values()])).not.toContain("secret");
        }),
      ));
  }

  it("is dropped unread when it is a direct message between two other people who installed the same app", () =>
    withOpenHandle(({ slack, harness, post, poll }) =>
      Effect.gen(function* () {
        // Jun installed Ada's app too, and Slack delivers Marta's DM to Jun for him.
        yield* post(
          { channel: DM_MARTA_JUN.id, ts: tsAt(1), user: MARTA.id, text: "Between us: the offer" },
          { authorizedUser: JUN.id },
        );
        expect(listKept(harness)).toEqual([]);
        yield* poll();
        expect(harness.events).toEqual([]);
        expect(slack.calls.map(({ method }) => method)).toEqual(["apps.connections.open"]);
        expect(JSON.stringify([...harness.state.values()])).not.toContain("offer");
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

  it("ends the mention it came after, even before the core raised its signal, and keeps none of its text", () =>
    withOpenHandle(({ harness, post, poll }) =>
      Effect.gen(function* () {
        yield* post(mention);
        yield* poll();
        // The core raises signals on a loop of its own, which may run minutes
        // behind: no signal is open yet when the reply arrives.
        expect(harness.openSignals).toEqual([]);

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

  it("written before a newer mention never ends it, in one poll or delivered after it", () =>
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

  it("is kept even when too many mentions are waiting, and still ends its mention", () => {
    const harness = buildIngestHarness();
    return withOpenHandle(
      ({ post, poll }) =>
        Effect.gen(function* () {
          yield* post(mention);
          yield* poll();
          for (let index = 0; index < MAX_PENDING; index += 1) {
            harness.state.set(`pending/waiting-${String(index)}`, "not a message");
          }
          yield* post(replyAt(12));
          expect(yield* poll()).toEqual(Result.succeed({}));
          expect(listReplied(harness).map(({ dedupKey }) => dedupKey)).toEqual([
            `slack.replied:${TEAM}/${LAUNCH.id}/${tsAt(12)}`,
          ]);
        }),
      harness,
      START * 1000,
    );
  });

  it("where no mention is open emits nothing, and is forgotten two hours later", () =>
    withOpenHandle(({ harness, post, poll }) =>
      Effect.gen(function* () {
        yield* post(replyAt(12));
        yield* poll();
        expect(harness.events).toEqual([]);
        expect(listKept(harness)).toEqual([]);
        expect(listThreads(harness)).toHaveLength(1);

        yield* TestClock.adjust("130 minutes");
        yield* poll();
        expect(listThreads(harness)).toEqual([]);
      }),
    ));

  it("stops a mention Slack delivers after the reply below it from reaching the Inbox", () =>
    withOpenHandle(({ harness, post, poll }) =>
      Effect.gen(function* () {
        yield* post(replyAt(12));
        yield* poll();
        // Slack delayed the mention, written at 09:10, past the reply at 09:12.
        yield* post(mention);
        yield* poll();
        expect(harness.events).toEqual([]);
        expect(harness.observed).toEqual([]);
      }),
    ));

  it("forgets an unanswered mention a day later once its signal is closed, and not while it is open", () =>
    withOpenHandle(
      ({ harness, post, poll }) =>
        Effect.gen(function* () {
          const other: FakeMessage = {
            channel: INCIDENT.id,
            ts: tsAt(11),
            user: MARTA.id,
            text: mention.text,
          };
          yield* post(mention);
          yield* post(other);
          yield* poll();
          openFirstSignal(harness);
          expect(listThreads(harness)).toHaveLength(2);

          yield* TestClock.adjust("25 hours");
          yield* poll();
          expect(listThreads(harness)).toEqual([`thread/${LAUNCH.id}/${ROOT.ts}`]);
        }),
      buildIngestHarness(),
      START * 1000,
    ));
});

describe("a direct message", () => {
  /** A message in a direct message conversation, `minutes` after `START`. */
  const dm = (
    channel: string,
    minutes: number,
    user: string,
    text: string,
    extra: Partial<FakeMessage> = {},
  ): FakeMessage => ({ channel, ts: tsAt(minutes), user, text, ...extra });

  const conversationRef = (channel: string) => `slack:conversation:${TEAM}/${channel}`;

  const listKinds = (harness: IngestHarness) => harness.events.map(({ kind }) => kind);

  const payloadOf = (harness: IngestHarness, index: number) =>
    harness.events[index]?.payload as {
      readonly conversation: { readonly id: string; readonly group: boolean };
      readonly message: { readonly text: string; readonly author: { readonly name: string } };
      readonly earlier: ReadonlyArray<{
        readonly text: string;
        readonly author: { readonly name: string };
      }>;
    };

  it("lands without a mention, kept before Slack is told it arrived, on one item for its conversation", () =>
    withOpenHandle(({ harness, post, poll }) =>
      Effect.gen(function* () {
        const first = dm(DM_MARTA.id, 1, MARTA.id, "Got a minute for the launch notes?");
        yield* post(first);
        expect(listKept(harness)).toHaveLength(1);
        expect(harness.events).toEqual([]);

        expect(Result.isSuccess(yield* poll())).toBe(true);
        const permalink = buildPermalink(first);
        const ref = conversationRef(DM_MARTA.id);
        expect(harness.observed).toEqual([
          {
            ref,
            url: permalink,
            kind: "conversation",
            title: "DM with Marta Kovacs",
            lifecycle: "open",
            concerns: [],
            sourceUpdatedAt: "2026-12-12T09:01:00.000Z",
            fields: { place: "DM", author: "Marta Kovacs" },
          },
        ]);
        expect(harness.events).toEqual([
          {
            kind: "slack.messaged",
            dedupKey: `slack.messaged:${TEAM}/${DM_MARTA.id}/${first.ts}`,
            occurredAt: "2026-12-12T09:01:00.000Z",
            refs: [ref],
            url: permalink,
            title: "Marta Kovacs sent you a direct message",
            author: "Marta Kovacs",
            payload: {
              team: TEAM,
              conversation: { id: DM_MARTA.id, group: false },
              message: {
                ts: first.ts,
                threadTs: null,
                author: { id: MARTA.id, name: "Marta Kovacs" },
                text: first.text,
                permalink,
              },
              earlier: [],
            },
          },
        ]);
        expect(listKept(harness)).toEqual([]);
      }),
    ));

  it("repeated across polls stays on the same item, and the newest carries the ones before it", () =>
    withOpenHandle(({ harness, post, poll }) =>
      Effect.gen(function* () {
        yield* post(dm(DM_MARTA.id, 1, MARTA.id, "Got a minute?"));
        yield* poll();
        yield* post(dm(DM_MARTA.id, 2, MARTA.id, "It is about Thursday."));
        yield* poll();

        expect(harness.events.map(({ refs }) => refs)).toEqual([
          [conversationRef(DM_MARTA.id)],
          [conversationRef(DM_MARTA.id)],
        ]);
        expect(payloadOf(harness, 1).message.text).toBe("It is about Thursday.");
        expect(payloadOf(harness, 1).earlier.map(({ text }) => text)).toEqual(["Got a minute?"]);
      }),
    ));

  it("in two conversations makes two items", () =>
    withOpenHandle(({ harness, post, poll }) =>
      Effect.gen(function* () {
        yield* post(dm(DM_MARTA.id, 1, MARTA.id, "From Marta"));
        yield* post(dm(DM_JUN.id, 2, JUN.id, "From Jun"));
        yield* poll();
        expect(harness.events.map(({ refs }) => refs[0])).toEqual([
          conversationRef(DM_MARTA.id),
          conversationRef(DM_JUN.id),
        ]);
      }),
    ));

  it("in a group, from several people, is one item for the group, whoever writes", () =>
    withOpenHandle(({ harness, post, poll }) =>
      Effect.gen(function* () {
        yield* post(dm(GROUP_DM.id, 1, MARTA.id, "Can we move the review?"));
        yield* poll();
        yield* post(dm(GROUP_DM.id, 2, JUN.id, "Friday works for me."));
        yield* poll();

        expect(harness.events.map(({ refs }) => refs[0])).toEqual([
          conversationRef(GROUP_DM.id),
          conversationRef(GROUP_DM.id),
        ]);
        expect(harness.events[1]?.title).toBe("Jun Park wrote in a group DM");
        expect(payloadOf(harness, 1).conversation).toEqual({ id: GROUP_DM.id, group: true });
        expect(payloadOf(harness, 1).earlier.map(({ author }) => author.name)).toEqual([
          "Marta Kovacs",
        ]);
        expect(harness.observed.at(-1)).toMatchObject({
          title: "Group DM with Marta Kovacs, Jun Park",
          fields: { place: "Group DM", author: "Jun Park" },
        });
      }),
    ));

  it("keeps as context only what others sent since the user last wrote, from the day before, at most 8", () =>
    withOpenHandle(({ slack, harness, post, poll }) =>
      Effect.gen(function* () {
        slack.messages.push(
          dm(DM_MARTA.id, -3000, MARTA.id, "Two days old"),
          dm(DM_MARTA.id, 0, ADA.id, "My own private words"),
          ...Array.from({ length: 10 }, (_, index) =>
            dm(DM_MARTA.id, 1, MARTA.id, `burst ${String(index + 1)}`, { ts: tsAt(1, index + 1) }),
          ),
          dm(DM_MARTA.id, 1, "U0BOT", "A bot", { ts: tsAt(1, 50), botId: "B0BOT" }),
          dm(DM_MARTA.id, 1, "USLACKBOT", "Slackbot", { ts: tsAt(1, 51) }),
        );
        yield* post(dm(DM_MARTA.id, 2, MARTA.id, "And the last one"));
        yield* poll();
        expect(payloadOf(harness, 0).earlier.map(({ text }) => text)).toEqual(
          Array.from({ length: 8 }, (_, index) => `burst ${String(index + 3)}`),
        );

        // With no message of the user's, a day is as far back as it goes.
        slack.messages.push(dm(DM_JUN.id, -1500, JUN.id, "Yesterday morning"));
        slack.messages.push(dm(DM_JUN.id, 3, JUN.id, "Today"));
        yield* post(dm(DM_JUN.id, 4, JUN.id, "Still there?"));
        yield* poll();
        expect(payloadOf(harness, 1).earlier.map(({ text }) => text)).toEqual(["Today"]);
        expect(JSON.stringify(harness.events)).not.toContain("private words");
      }),
    ));

  it("ends when the user writes in the conversation, keeping none of the text, and a later one starts a new item", () =>
    withOpenHandle(({ harness, post, poll }) =>
      Effect.gen(function* () {
        yield* post(dm(DM_MARTA.id, 1, MARTA.id, "Ready for the review?"));
        yield* poll();
        yield* post(dm(DM_MARTA.id, 2, ADA.id, "Yes, my private words."));
        expect(JSON.stringify([...harness.state.values()])).not.toContain("private words");
        yield* poll();
        expect(harness.events[1]).toEqual({
          kind: "slack.replied",
          dedupKey: `slack.replied:${TEAM}/${DM_MARTA.id}/${tsAt(2)}`,
          occurredAt: "2026-12-12T09:02:00.000Z",
          refs: [conversationRef(DM_MARTA.id)],
          title: "You replied in a Slack DM",
          author: null,
          payload: {
            team: TEAM,
            channel: { id: DM_MARTA.id },
            message: { ts: tsAt(2), threadTs: null },
          },
        });

        yield* post(dm(DM_MARTA.id, 3, MARTA.id, "One more thing."));
        yield* poll();
        expect(listKinds(harness)).toEqual(["slack.messaged", "slack.replied", "slack.messaged"]);
        // The burst stops at the user's reply.
        expect(payloadOf(harness, 2).earlier).toEqual([]);
        expect(JSON.stringify(harness.events)).not.toContain("private words");
      }),
    ));

  it("from the user never lands, one-to-one or in a group", () =>
    withOpenHandle(({ slack, harness, post, poll }) =>
      Effect.gen(function* () {
        yield* post(dm(DM_MARTA.id, 1, ADA.id, "Hi Marta"));
        yield* post(dm(GROUP_DM.id, 2, ADA.id, `<@${ADA.id}> note to self`));
        yield* poll();
        expect(harness.events).toEqual([]);
        expect(slack.calls.map(({ method }) => method)).toEqual(["apps.connections.open"]);
      }),
    ));

  it("from a bot or Slackbot, or an edit, never lands", () =>
    withOpenHandle(({ harness, post, poll }) =>
      Effect.gen(function* () {
        yield* post(dm(DM_MARTA.id, 1, "U0BOT", "Deploy done", { botId: "B0BOT" }));
        yield* post(dm(DM_MARTA.id, 2, "USLACKBOT", "Reminder: stand-up"));
        yield* post(dm(DM_MARTA.id, 3, MARTA.id, "edited", { subtype: "message_changed" }));
        yield* poll();
        expect(harness.events).toEqual([]);
        expect(listKept(harness)).toEqual([]);
      }),
    ));

  it("that shares a file still lands with its text, and never with the file", () =>
    withOpenHandle(({ harness, post, poll }) =>
      Effect.gen(function* () {
        yield* post(
          dm(DM_MARTA.id, 1, MARTA.id, "Notes attached, have a look", { subtype: "file_share" }),
        );
        yield* post(dm(DM_JUN.id, 2, JUN.id, "", { subtype: "file_share" }));
        yield* poll();
        expect(listKinds(harness)).toEqual(["slack.messaged", "slack.messaged"]);
        expect(payloadOf(harness, 0).message.text).toBe("Notes attached, have a look");
        expect(payloadOf(harness, 1).message.text).toBe("");
      }),
    ));

  it("in a thread of the conversation lands on the conversation's item, with the thread as context", () =>
    withOpenHandle(({ slack, harness, post, poll }) =>
      Effect.gen(function* () {
        const root = dm(DM_MARTA.id, 1, MARTA.id, "Thread start");
        slack.messages.push(root, dm(DM_MARTA.id, 2, MARTA.id, "Elsewhere in the DM"));
        yield* post(dm(DM_MARTA.id, 3, MARTA.id, "In the thread", { threadTs: root.ts }));
        yield* poll();
        expect(harness.events[0]?.refs).toEqual([conversationRef(DM_MARTA.id)]);
        expect(payloadOf(harness, 0).earlier.map(({ text }) => text)).toEqual(["Thread start"]);
      }),
    ));

  it("after the user wrote in a thread, keeps nothing from before it, though the history holds only top-level messages, hours later too", () =>
    withOpenHandle(({ harness, post, poll }) =>
      Effect.gen(function* () {
        const question = dm(DM_MARTA.id, 1, MARTA.id, "Can you check the numbers?");
        yield* post(question);
        yield* poll();
        yield* post(
          dm(DM_MARTA.id, 2, ADA.id, "Checked, my private words", { threadTs: question.ts }),
        );
        yield* poll();
        yield* TestClock.adjust("3 hours");
        yield* poll();
        yield* post(dm(DM_MARTA.id, 182, MARTA.id, "Thanks! New topic."));
        yield* poll();
        expect(listKinds(harness)).toEqual(["slack.messaged", "slack.replied", "slack.messaged"]);
        expect(payloadOf(harness, 2).earlier).toEqual([]);
      }),
    ));

  it("in a thread, after the user wrote elsewhere in the conversation, keeps nothing from before it", () =>
    withOpenHandle(({ slack, harness, post, poll }) =>
      Effect.gen(function* () {
        const first = dm(DM_MARTA.id, 1, MARTA.id, "Thread one");
        const second = dm(DM_MARTA.id, 2, MARTA.id, "Thread two");
        slack.messages.push(first, second);
        yield* post(dm(DM_MARTA.id, 3, ADA.id, "My private words", { threadTs: first.ts }));
        yield* poll();
        yield* post(dm(DM_MARTA.id, 4, MARTA.id, "Back to two", { threadTs: second.ts }));
        yield* poll();
        expect(listKinds(harness)).toEqual(["slack.messaged"]);
        expect(payloadOf(harness, 0).earlier).toEqual([]);
      }),
    ));

  it("in a thread longer than Slack gives in one page, lands without context", () =>
    withOpenHandle(({ slack, harness, post, poll }) =>
      Effect.gen(function* () {
        const root = dm(DM_MARTA.id, 1, MARTA.id, "Long thread");
        slack.messages.push(
          root,
          ...Array.from({ length: 200 }, (_, index) =>
            dm(DM_MARTA.id, 2, MARTA.id, `old ${String(index)}`, {
              ts: tsAt(2, index + 1),
              threadTs: root.ts,
            }),
          ),
        );
        yield* post(dm(DM_MARTA.id, 5, MARTA.id, "Still there?", { threadTs: root.ts }));
        yield* poll();
        expect(listKinds(harness)).toEqual(["slack.messaged"]);
        expect(payloadOf(harness, 0).earlier).toEqual([]);
      }),
    ));

  it("sent again by Slack, delivered late, or kept several in one poll, puts only the newest on the Inbox", () =>
    withOpenHandle(({ slack, harness, post, poll }) =>
      Effect.gen(function* () {
        const older = dm(DM_MARTA.id, 1, MARTA.id, "First");
        const newer = dm(DM_MARTA.id, 2, MARTA.id, "Second");
        yield* post(older);
        yield* post(newer);
        // Slack sends the same event again when an acknowledgement is late.
        const again = slack.socket.push(buildMessageEvent(newer));
        yield* until(slack, () => slack.socket.acknowledged.includes(again));
        yield* poll();
        expect(harness.events.map(({ dedupKey }) => dedupKey)).toEqual([
          `slack.messaged:${TEAM}/${DM_MARTA.id}/${newer.ts}`,
        ]);
        expect(payloadOf(harness, 0).earlier.map(({ text }) => text)).toEqual(["First"]);

        // An older one Slack delivers after the newer reached the Inbox.
        yield* post(dm(DM_MARTA.id, 0, MARTA.id, "Zeroth"));
        yield* poll();
        expect(harness.events).toHaveLength(1);
        expect(listKept(harness)).toEqual([]);
      }),
    ));

  it("written before the user's message, and delivered after it, does not land", () =>
    withOpenHandle(({ harness, post, poll }) =>
      Effect.gen(function* () {
        yield* post(dm(DM_MARTA.id, 2, ADA.id, "Answering already"));
        yield* poll();
        yield* post(dm(DM_MARTA.id, 1, MARTA.id, "Late"));
        yield* poll();
        expect(harness.events).toEqual([]);
      }),
    ));

  it("still lands, without context, when Slack will not give the conversation's history", () =>
    withOpenHandle(({ slack, harness, post, poll }) =>
      Effect.gen(function* () {
        slack.failures.set("conversations.history", {
          status: 200,
          body: { ok: false, error: "channel_not_found" },
        });
        yield* post(dm(DM_MARTA.id, 1, MARTA.id, "Hello"));
        expect(Result.isSuccess(yield* poll())).toBe(true);
        expect(payloadOf(harness, 0).earlier).toEqual([]);
      }),
    ));

  it("waits, kept, when Slack refuses the user token, as a token without the scope does", () =>
    withOpenHandle(({ slack, harness, post, poll }) =>
      Effect.gen(function* () {
        slack.failures.set("conversations.history", {
          status: 200,
          body: { ok: false, error: "missing_scope" },
        });
        yield* post(dm(DM_MARTA.id, 1, MARTA.id, "Hello"));
        const polled = yield* poll();
        expect(Result.isFailure(polled) && polled.failure._tag).toBe("AuthError");
        expect(listKept(harness)).toHaveLength(1);
        expect(harness.events).toEqual([]);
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

  it("warns on the Connection about the mentions it could not keep, when too many are waiting", () => {
    const harness = buildIngestHarness();
    for (let index = 0; index < MAX_PENDING; index += 1) {
      harness.state.set(`pending/waiting-${String(index)}`, "not a message");
    }
    return withOpenHandle(
      ({ post, poll }) =>
        Effect.gen(function* () {
          yield* post(mention);
          expect(yield* poll()).toEqual(
            Result.succeed({
              sourceWarning: `Hercule dropped 1 message that arrived from 09:00 to 09:00 UTC on 12 Dec, as ${String(MAX_PENDING)} were already waiting. Check Slack for mentions and DMs from then.`,
            }),
          );
        }),
      harness,
      START * 1000,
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

  it("starts with no warning, warns on the Connection about a time it was down, and clears the warning a day later", () =>
    withOpenHandle(
      ({ slack, poll }) =>
        Effect.gen(function* () {
          expect(yield* poll()).toEqual(Result.succeed({ sourceWarning: null }));
          yield* dropFor(slack, 5);

          const warning =
            "Hercule was not connected to Slack from 09:00 to 09:05 UTC on 12 Dec. Check Slack for mentions and DMs from then.";
          expect(yield* poll()).toEqual(Result.succeed({ sourceWarning: warning }));
          // Unchanged, so the host is not asked to write it again.
          expect(yield* poll()).toEqual(Result.succeed({}));

          yield* TestClock.adjust(WARNING_LIFETIME_MS);
          expect(yield* poll()).toEqual(Result.succeed({}));
          yield* TestClock.adjust("1 minute");
          expect(yield* poll()).toEqual(Result.succeed({ sourceWarning: null }));
        }),
      buildIngestHarness(),
      START * 1000,
    ));

  it("sums up several times it was down into one warning", () =>
    withOpenHandle(
      ({ slack, poll }) =>
        Effect.gen(function* () {
          yield* dropFor(slack, 2);
          yield* poll();
          yield* TestClock.adjust("10 minutes");
          yield* dropFor(slack, 3);
          expect(yield* poll()).toEqual(
            Result.succeed({
              sourceWarning:
                "Some mentions and DMs sent from 09:00 to 09:15 UTC on 12 Dec may be missing: Hercule was not connected to Slack 2 times in that time. Check Slack for mentions and DMs from then.",
            }),
          );
        }),
      buildIngestHarness(),
      START * 1000,
    ));

  it("warns about the time Hercule was not running, from the last time it noted it was connected", () => {
    const harness = buildIngestHarness();
    return withOpenHandle(
      ({ handle, poll }) =>
        Effect.gen(function* () {
          expect(yield* poll()).toEqual(Result.succeed({ sourceWarning: null }));
          // Connected for a while: the checkpoint follows.
          yield* TestClock.adjust("50 seconds");
          expect(harness.state.get("live")).toBe(START * 1000 + 45_000);
          // Closing notes the last moment too.
          yield* TestClock.adjust("10 seconds");
          yield* handle.close;
          expect(harness.state.get("live")).toBe(START * 1000 + 60_000);

          // A new handle opens an hour later, as after a restart.
          const slack = buildFakeSlack();
          yield* Effect.addFinalizer(() => Effect.sync(slack.socket.stop));
          yield* TestClock.adjust("1 hour");
          const reopened = yield* openWithClient(CONNECTION, harness.context, slack.layer);
          yield* Effect.addFinalizer(() => reopened.close);
          yield* until(slack, () => slack.socket.isOpen());
          yield* Effect.promise(() => {
            const id = slack.socket.push({ not: "an event this source reads" });
            return slack.socket.until(() => slack.socket.acknowledged.includes(id));
          });
          expect(yield* pollOnce(reopened)).toEqual(
            Result.succeed({
              sourceWarning:
                "Hercule was not connected to Slack from 09:01 to 10:01 UTC on 12 Dec. Check Slack for mentions and DMs from then.",
            }),
          );
        }),
      harness,
      START * 1000,
    );
  });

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
            "Hercule has not been connected to Slack since 00:00 UTC on 1 Jan, so mentions and DMs sent since then may be missing. It keeps trying.",
          );
        }
        hold.release();
      }),
    ));

  it("closes the socket even when the host refuses the last checkpoint, as once the Connection is disabled", () =>
    withOpenHandle(({ slack, harness, handle }) =>
      Effect.gen(function* () {
        // An event acknowledged orders what follows after the hello, so the
        // handle knows it is connected and close writes a checkpoint.
        yield* Effect.promise(() => {
          const id = slack.socket.push({ not: "an event this source reads" });
          return slack.socket.until(() => slack.socket.acknowledged.includes(id));
        });
        harness.stopIngesting();
        yield* handle.close;
        yield* until(slack, () => !slack.socket.isOpen());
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

describe("the Connection's warning", () => {
  const at = (time: string) => Date.parse(`2026-12-${time}Z`);

  it("names the time exactly for one, sums up several, and says what it counted", () => {
    expect(
      describeMissed({ from: at("12T09:12"), until: at("12T10:05"), offline: 1, dropped: 0 }),
    ).toBe(
      "Hercule was not connected to Slack from 09:12 to 10:05 UTC on 12 Dec. Check Slack for mentions and DMs from then.",
    );
    expect(
      describeMissed({ from: at("11T23:50"), until: at("12T00:20"), offline: 1, dropped: 0 }),
    ).toBe(
      "Hercule was not connected to Slack from 23:50 UTC on 11 Dec to 00:20 UTC on 12 Dec. Check Slack for mentions and DMs from then.",
    );
    expect(
      describeMissed({ from: at("12T08:00"), until: at("12T10:05"), offline: 1, dropped: 3 }),
    ).toBe(
      `Some mentions and DMs sent from 08:00 to 10:05 UTC on 12 Dec may be missing: Hercule was not connected to Slack once in that time, and dropped 3 messages as ${String(MAX_PENDING)} were already waiting. Check Slack for mentions and DMs from then.`,
    );
  });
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
