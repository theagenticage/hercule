/**
 * Tests the signal kinds: the draft `build` returns for a mention and for a
 * direct message, checked against the contract's blocks as the core checks
 * them. Every payload is first checked against its event kind's schema, so a
 * draft is only ever built from a payload the host would accept.
 */
import { describe, expect, it } from "vitest";
import { Effect, Schema } from "effect";
import type { SignalBuildContext, SignalDraft, StoredEvent } from "@hercule/plugin-host";
import { KnownBlock } from "@hercule/contract";
import {
  DIRECT_MESSAGE_KIND,
  MENTIONED_KIND,
  SLACK_EVENT_KINDS,
  type MessagePayload,
} from "./kinds";
import { SLACK_SIGNAL_KINDS } from "./signal-kinds";
import { CONNECTION } from "./testing";

const CONTEXT: SignalBuildContext = {
  connection: CONNECTION,
  credentials: () => Effect.succeed({ accessToken: "unused" }),
};

const PERMALINK = "https://acme.slack.com/archives/C0DESIGN/p1797066180000100";

const MENTION: MessagePayload = {
  team: "T0ACME",
  channel: { id: "C0DESIGN", name: "design", kind: "channel" },
  message: {
    ts: "1797066180.000100",
    threadTs: "1797066120.000100",
    author: { id: "U0MARTA", name: "Marta Kovacs" },
    text: "@Ada can you check the empty state before Friday?",
    permalink: PERMALINK,
  },
  before: [
    {
      ts: "1797066120.000100",
      author: { id: "U0JUN", name: "Jun Park" },
      text: "Should the empty state show a hint?",
    },
  ],
  after: [{ ts: "1797066240.000100", author: { id: "U0JUN", name: "Jun Park" }, text: "+1" }],
};

/** Builds the stored event a poll would have written. Fails the test when the payload is not one the host accepts. */
const buildStoredEvent = (kind: string, payload: MessagePayload): StoredEvent => {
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
  it("is the message, asked by its author in its channel, with the thread around it", async () => {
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
            { author: { name: "Jun Park" }, at: "2026-12-12T09:04:00.000Z", text: "+1" },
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
});

describe("the signal of a direct message", () => {
  it("says where it was written, and does not mark the message as a mention", async () => {
    const payload: MessagePayload = {
      ...MENTION,
      channel: { id: "D0MARTA", name: null, kind: "dm" },
      message: { ...MENTION.message, threadTs: null, text: "The invoice is off by 12%." },
      before: [],
      after: [],
    };

    const draft = await build("direct-message", buildStoredEvent(DIRECT_MESSAGE_KIND, payload));

    expect(draft).toMatchObject({ title: "The invoice is off by 12%.", place: "Direct message" });
    expect(draft.blocks[0]).toMatchObject({
      messages: [{ text: "The invoice is off by 12%.", url: PERMALINK }],
    });
    expect(JSON.stringify(draft.blocks)).not.toContain("mentionsYou");
  });

  it("is titled by its author when the message has no text, such as a shared file", async () => {
    const payload: MessagePayload = {
      ...MENTION,
      channel: { id: "G0GROUP", name: "marta, jun, ada", kind: "group-dm" },
      message: { ...MENTION.message, text: "  " },
    };

    const draft = await build("direct-message", buildStoredEvent(DIRECT_MESSAGE_KIND, payload));

    expect(draft).toMatchObject({ title: "Message from Marta Kovacs", place: "Group message" });
  });
});

describe("the declarations", () => {
  it("end each kind when the user answers in Slack, as their own answer", () => {
    for (const kind of SLACK_SIGNAL_KINDS) {
      expect(kind.ends).toEqual([
        { eventKind: "slack.replied", resolution: "decided", outcome: '"Answered in Slack"' },
      ]);
      expect(kind).toMatchObject({ asks: true, namesYou: true, rule: '"yes"' });
    }
  });
});
