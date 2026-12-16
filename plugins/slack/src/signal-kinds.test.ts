/**
 * Tests the signal kinds of a mention and a direct message: the draft `build` returns, checked
 * against the contract's blocks as the core checks them. Every payload is first checked against its event kind's schema, so a
 * draft is only ever built from a payload the host would accept.
 */
import { describe, expect, it } from "vitest";
import { Effect, Schema } from "effect";
import type { SignalBuildContext, SignalDraft, StoredEvent } from "@hercule/plugin-host";
import { KnownBlock } from "@hercule/contract";
import {
  MENTIONED_KIND,
  MESSAGED_KIND,
  SLACK_EVENT_KINDS,
  type DirectMessagePayload,
  type MentionPayload,
} from "./kinds";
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
const buildStoredEvent = (
  kind: string,
  payload: MentionPayload | DirectMessagePayload,
): StoredEvent => {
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

const DIRECT: DirectMessagePayload = {
  team: "T0ACME",
  conversation: { id: "G0MPDM", group: true },
  message: {
    ts: "1797066180.000100",
    threadTs: null,
    author: { id: "U0JUN", name: "Jun Park" },
    text: "Friday works for me.",
    permalink: PERMALINK,
  },
  earlier: [
    {
      ts: "1797066120.000100",
      author: { id: "U0MARTA", name: "Marta Kovacs" },
      text: "Can we move the review?",
    },
  ],
};

describe("the signal of a direct message", () => {
  it("is the message, asked by its author in the DM, after the burst before it, with no mention mark", async () => {
    const draft = await build("direct-message", buildStoredEvent(MESSAGED_KIND, DIRECT));

    expect(draft).toEqual({
      title: "Friday works for me.",
      asker: "Jun Park",
      place: "Group DM",
      priority: "normal",
      blocks: [
        {
          type: "messages",
          messages: [
            {
              author: { name: "Marta Kovacs" },
              at: "2026-12-12T09:02:00.000Z",
              text: "Can we move the review?",
            },
            {
              author: { name: "Jun Park" },
              at: "2026-12-12T09:03:00.000Z",
              text: "Friday works for me.",
              url: PERMALINK,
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

  it("is placed in a DM when it is one-to-one, and titled by its author when it only shares a file", async () => {
    const payload: DirectMessagePayload = {
      ...DIRECT,
      conversation: { id: "D0JUN", group: false },
      message: { ...DIRECT.message, text: "" },
      earlier: [],
    };

    const draft = await build("direct-message", buildStoredEvent(MESSAGED_KIND, payload));

    expect(draft).toMatchObject({ title: "Message from Jun Park", place: "DM" });
  });
});

describe("the declarations", () => {
  it("end a mention or a direct message when the user answers in Slack, as their own answer", () => {
    expect(SLACK_SIGNAL_KINDS.map(({ word, from }) => [word, from])).toEqual([
      ["mention", [MENTIONED_KIND]],
      ["direct-message", [MESSAGED_KIND]],
    ]);
    for (const kind of SLACK_SIGNAL_KINDS) {
      expect(kind.ends).toEqual([
        { eventKind: "slack.replied", resolution: "decided", outcome: '"Answered in Slack"' },
      ]);
      expect(kind).toMatchObject({ asks: true, namesYou: true, rule: '"yes"' });
    }
  });
});
