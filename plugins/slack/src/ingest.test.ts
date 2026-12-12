/**
 * Tests the `messages` feed as a tape: a fake workspace that gains messages
 * between polls, and what each poll reports and emits. Also how a poll fails.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Effect, Result } from "effect";
import { AuthError, type OpenSignal } from "@hercule/plugin-host";
import { pollWithConnection } from "./ingest";
import {
  ADA,
  buildFakeSlack,
  buildIngestHarness,
  CONNECTION,
  JUN,
  MARTA,
  TEAM,
  TEST_TOKEN,
  type FakeMessage,
} from "./testing";

/** 2026-12-12 09:00 UTC, the clock of every test, in UNIX seconds. */
const START = 1_797_066_000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START * 1000);
});

afterEach(() => {
  vi.useRealTimers();
});

/** A Slack timestamp `minutes` after the start of the tests. */
const tsAt = (minutes: number, sequence = 1): string =>
  `${String(START + minutes * 60)}.${String(sequence).padStart(6, "0")}`;

/** A fake workspace, a harness, and a way to poll at a minute of the tape. */
const buildTape = () => {
  const slack = buildFakeSlack();
  const harness = buildIngestHarness();
  const poll = async (minute: number) => {
    vi.setSystemTime((START + minute * 60) * 1000);
    return Effect.runPromise(
      Effect.result(pollWithConnection("messages", CONNECTION, harness.context)).pipe(
        Effect.provide(slack.layer),
      ),
    );
  };
  const post = (message: FakeMessage) => void slack.messages.push(message);
  /** Marks the signal of `ref` open, as the core does once an event raised it. */
  const openSignal = (ref: string) =>
    harness.openSignals.push({
      kind: "slack/mention",
      threadRef: ref,
      event: { dedupKey: "x", occurredAt: "2026-12-12T09:00:00.000Z" },
      raisedAt: "2026-12-12T09:00:00.000Z",
    } satisfies OpenSignal);
  return { slack, harness, poll, post, openSignal };
};

const THREAD_REF = `slack:thread:${TEAM}/C0DESIGN/${tsAt(2)}`;

describe("the messages feed", () => {
  it("records where it stands on its first poll and brings no history", async () => {
    const tape = buildTape();
    tape.post({ channel: "D0MARTA", ts: tsAt(-30), user: MARTA.id, text: "old news" });

    expect(Result.isSuccess(await tape.poll(0))).toBe(true);

    expect(tape.harness.events).toEqual([]);
    expect(tape.slack.calls).toEqual([]);
  });

  it("reports a mention in a thread with the thread around it, then emits it", async () => {
    const tape = buildTape();
    await tape.poll(0);
    tape.post({
      channel: "C0DESIGN",
      channelName: "design",
      ts: tsAt(2),
      user: JUN.id,
      text: "Should the empty state show a hint?",
    });
    tape.post({
      channel: "C0DESIGN",
      channelName: "design",
      ts: tsAt(3),
      threadTs: tsAt(2),
      user: MARTA.id,
      text: `<@${ADA.id}> can you check this with <@${JUN.id}> before Friday? &lt;3`,
    });

    await tape.poll(4);

    expect(tape.harness.observed).toEqual([
      expect.objectContaining({
        kind: "thread",
        ref: THREAD_REF,
        title: "Should the empty state show a hint?",
        url: `https://acme.slack.com/archives/C0DESIGN/p${tsAt(3).replace(".", "")}?thread_ts=${tsAt(2)}&cid=C0DESIGN`,
        lifecycle: "open",
        concerns: [],
        fields: { channel: "design", author: JUN.name },
      }),
    ]);
    expect(tape.harness.events).toHaveLength(1);
    expect(tape.harness.events[0]).toMatchObject({
      kind: "slack.mentioned",
      dedupKey: `slack.mentioned:${TEAM}/C0DESIGN/${tsAt(3)}`,
      refs: [THREAD_REF],
      title: "Marta Kovacs mentioned you in #design",
      author: MARTA.name,
      payload: {
        channel: { id: "C0DESIGN", name: "design", kind: "channel" },
        message: {
          threadTs: tsAt(2),
          author: { id: MARTA.id, name: MARTA.name },
          text: "@Ada can you check this with @Jun Park before Friday? <3",
        },
        before: [{ author: JUN, text: "Should the empty state show a hint?" }],
        after: [],
      },
    });
  });

  it("puts every direct message from one person on one conversation, and skips the user's own", async () => {
    const tape = buildTape();
    await tape.poll(0);
    tape.post({ channel: "D0MARTA", ts: tsAt(1), user: MARTA.id, text: "Got a minute?" });
    tape.post({
      channel: "D0MARTA",
      ts: tsAt(2),
      user: MARTA.id,
      text: "The invoice is off by 12%.",
    });

    await tape.poll(3);

    const ref = `slack:conversation:${TEAM}/D0MARTA`;
    expect(tape.harness.events.map((event) => [event.kind, event.refs])).toEqual([
      ["slack.direct-message", [ref]],
      ["slack.direct-message", [ref]],
    ]);
    expect(tape.harness.observed.at(-1)).toMatchObject({
      kind: "conversation",
      ref,
      title: "The invoice is off by 12%.",
      fields: { with: MARTA.name, author: MARTA.name },
    });
    expect(tape.harness.events[1]?.payload).toMatchObject({
      channel: { kind: "dm", name: null },
      before: [{ text: "Got a minute?" }],
    });
  });

  it("names a group direct message by its people", async () => {
    const tape = buildTape();
    await tape.poll(0);
    tape.post({
      channel: "G0GROUP",
      channelName: "mpdm-marta--jun--ada-1",
      ts: tsAt(1),
      user: JUN.id,
      text: "Lunch?",
    });

    await tape.poll(2);

    expect(tape.harness.observed[0]).toMatchObject({
      kind: "conversation",
      fields: { with: "marta, jun, ada" },
    });
    expect(tape.harness.events[0]?.payload).toMatchObject({
      channel: { kind: "group-dm", name: "marta, jun, ada" },
    });
  });

  it("emits the user's answer where a signal is open, and never what they wrote", async () => {
    const tape = buildTape();
    await tape.poll(0);
    tape.openSignal(THREAD_REF);
    tape.post({ channel: "C0DESIGN", ts: tsAt(3), threadTs: tsAt(2), user: ADA.id, text: "On it" });
    tape.post({ channel: "C0RANDOM", ts: tsAt(3, 2), user: ADA.id, text: "Morning all" });

    await tape.poll(4);

    expect(tape.harness.events).toEqual([
      expect.objectContaining({
        kind: "slack.replied",
        refs: [THREAD_REF],
        payload: {
          team: TEAM,
          channel: { id: "C0DESIGN", kind: "channel" },
          message: { ts: tsAt(3), threadTs: tsAt(2) },
        },
      }),
    ]);
    expect(tape.harness.observed).toEqual([]);
  });

  it("ends a mention it found in the same poll when the user answered after it", async () => {
    const tape = buildTape();
    await tape.poll(0);
    tape.post({ channel: "C0DESIGN", ts: tsAt(2), user: MARTA.id, text: `<@${ADA.id}> ready?` });
    tape.post({ channel: "C0DESIGN", ts: tsAt(3), threadTs: tsAt(2), user: ADA.id, text: "Yes" });

    await tape.poll(4);

    expect(tape.harness.events.map((event) => event.kind)).toEqual([
      "slack.mentioned",
      "slack.replied",
    ]);
  });

  it("does not search the user's own channel messages while no mention is open", async () => {
    const tape = buildTape();
    await tape.poll(0);

    await tape.poll(2);

    expect(tape.slack.calls.map((call) => call.args.get("query"))).toEqual([
      `<@${ADA.id}>`,
      "is:dm",
    ]);
  });

  it("asks Slack with the user's token for keyword matches, oldest first, from a little before the last poll", async () => {
    const tape = buildTape();
    await tape.poll(0);
    await tape.poll(2);
    tape.slack.calls.length = 0;

    await tape.poll(4);

    const search = tape.slack.calls[0]!;
    expect(search.authorization).toBe(`Bearer ${TEST_TOKEN}`);
    expect(Object.fromEntries(search.args)).toMatchObject({
      channel_types: "public_channel,private_channel",
      sort: "timestamp",
      sort_dir: "asc",
      include_bots: "false",
      disable_semantic_search: "true",
      after: String(START + 2 * 60 - 600),
      limit: "20",
    });
  });

  it("reads on from the last message of a full page", async () => {
    const tape = buildTape();
    await tape.poll(0);
    for (let i = 1; i <= 25; i += 1) {
      const ts = `${String(START + 60 + i)}.000100`;
      tape.post({ channel: "D0MARTA", ts, user: MARTA.id, text: `ping ${String(i)}` });
    }

    await tape.poll(2);
    await tape.poll(4);

    expect(tape.harness.events).toHaveLength(25);
    expect(tape.harness.state.get("after.dms")).toBe(START + 4 * 60 - 600);
  });

  it("waits as long as Slack asks when it is limited, and keeps its cursors", async () => {
    const tape = buildTape();
    await tape.poll(0);
    tape.slack.fail = { status: 429, headers: { "retry-after": "90" } };

    const result = await tape.poll(2);

    expect(result).toEqual(Result.succeed({ nextAfterSeconds: 90 }));
    expect(tape.harness.state.get("after.mentions")).toBe(START);
  });

  it("fails with an AuthError when Slack no longer accepts the sign-in", async () => {
    const tape = buildTape();
    await tape.poll(0);
    tape.slack.fail = { status: 200, body: { ok: false, error: "token_revoked" } };

    const result = await tape.poll(2);

    expect(Result.isFailure(result) && result.failure).toBeInstanceOf(AuthError);
  });

  it("fails with an AuthError when the Connection holds no token", async () => {
    const harness = buildIngestHarness({});
    const result = await Effect.runPromise(
      Effect.result(pollWithConnection("messages", CONNECTION, harness.context)).pipe(
        Effect.provide(buildFakeSlack().layer),
      ),
    );

    expect(Result.isFailure(result) && result.failure).toBeInstanceOf(AuthError);
  });
});
