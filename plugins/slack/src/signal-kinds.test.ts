/**
 * Tests the signal kind of a mention: the draft `build` returns, checked
 * against the contract's blocks as the core checks them. Every payload is first checked against its event kind's schema, so a
 * draft is only ever built from a payload the host would accept.
 */
import { describe, expect, it } from "vitest";
import { Effect, Schema } from "effect";
import type { SignalBuildContext, SignalDraft, StoredEvent } from "@hercule/plugin-host";
import { KnownBlock } from "@hercule/contract";
import { MENTIONED_KIND, SLACK_EVENT_KINDS, type MentionPayload } from "./kinds";
import { SLACK_SIGNAL_KINDS } from "./signal-kinds";
import { CONNECTION } from "./testing";

const CONTEXT: SignalBuildContext = {
  connection: CONNECTION,
  credentials: () => Effect.succeed({ accessToken: "unused" }),
};

const PERMALINK = "https://acme.slack.com/archives/C0DESIGN/p1797066180000100";

const MENTION: MentionPayload = {
  team: "T0ACME",
  channel: { id: "C0DESIGN", name: "design", private: false },
  message: {
    ts: "1797066180.000100",
    threadTs: "1797066120.000100",
    author: { id: "U0MARTA", name: "Marta Kovacs" },
    text: "@Ada can you check the empty state before Friday?",
    permalink: PERMALINK,
  },
  earlier: [
    {
      ts: "1797066120.000100",
      author: { id: "U0JUN", name: "Jun Park" },
      text: "Should the empty state show a hint?",
    },
  ],
};

/** Builds the stored event a poll would have written. Fails the test when the payload is not one the host accepts. */
const buildStoredEvent = (kind: string, payload: MentionPayload): StoredEvent => {
  const decoded = Schema.decodeUnknownResult(
    SLACK_EVENT_KINDS[kind]!.schema as Schema.Codec<unknown>,
    {
      onExcessProperty: "error",
    },
  )(payload);
  expect(decoded._tag).toBe("Success");
  return {
    id: 7,
    kind,
    occurredAt: "2026-12-12T09:03:00.000Z",
    payload,
    refs: ["slack:thread:T0ACME/C0DESIGN/1797066120.000100"],
    url: PERMALINK,
    title: "Marta Kovacs mentioned you in #design",
    author: "Marta Kovacs",
  };
};

const build = (word: string, event: StoredEvent): Promise<SignalDraft> =>
  Effect.runPromise(SLACK_SIGNAL_KINDS.find((kind) => kind.word === word)!.build(event, CONTEXT));

describe("the signal of a mention", () => {
  it("is the message, asked by its author in its channel, after the thread before it", async () => {
    const draft = await build("mention", buildStoredEvent(MENTIONED_KIND, MENTION));

    expect(draft).toEqual({
      title: "@Ada can you check the empty state before Friday?",
      asker: "Marta Kovacs",
      place: "#design",
      priority: "normal",
      blocks: [
        {
          type: "messages",
          messages: [
            {
              author: { name: "Jun Park" },
              at: "2026-12-12T09:02:00.000Z",
              text: "Should the empty state show a hint?",
            },
            {
              author: { name: "Marta Kovacs" },
              at: "2026-12-12T09:03:00.000Z",
              text: "@Ada can you check the empty state before Friday?",
              url: PERMALINK,
              mentionsYou: true,
            },
          ],
          omitted: 0,
        },
      ],
      actions: [],
    });
    for (const block of draft.blocks) {
      expect(Schema.decodeUnknownResult(KnownBlock)(block)._tag).toBe("Success");
    }
  });

  it("offers no answer, because the plugin never writes to Slack", async () => {
    const draft = await build("mention", buildStoredEvent(MENTIONED_KIND, MENTION));

    expect(draft.actions).toEqual([]);
  });

  it("is titled by its author when the message has no text, such as a shared file", async () => {
    const payload: MentionPayload = { ...MENTION, message: { ...MENTION.message, text: "  " } };

    const draft = await build("mention", buildStoredEvent(MENTIONED_KIND, payload));

    expect(draft.title).toBe("Message from Marta Kovacs");
  });
});

describe("the declarations", () => {
  it("end a mention when the user answers in Slack, as their own answer", () => {
    for (const kind of SLACK_SIGNAL_KINDS) {
      expect(kind.ends).toEqual([
        { eventKind: "slack.replied", resolution: "decided", outcome: '"Answered in Slack"' },
      ]);
      expect(kind).toMatchObject({ asks: true, namesYou: true, rule: '"yes"' });
    }
  });
});
