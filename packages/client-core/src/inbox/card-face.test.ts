/** Tests what the generic card draws for a card, with invented kinds. */
import type { EntityFact, EntityStatus } from "@hercule/contract";
import { describe, expect, it } from "vitest";
import { buildInboxCard, buildRequestCard } from "./cards.testing";
import { decideOpenCardFace } from "./card-face";

const TESSA = { name: "Tessa Hart" };
const APPROVED: EntityStatus = { shape: "check", tone: "good", label: "Approved" };
const OPEN: EntityStatus = { shape: "ring", tone: "active", label: "Open", norm: true };
const DRAFT: EntityStatus = { shape: "dashed", tone: "quiet", label: "Draft" };
const FAILING: EntityStatus = { shape: "cross", tone: "bad", label: "Checks failed" };

describe("decideOpenCardFace", () => {
  it("reads plugin id, title, noun, identifier, and status visibility for rows and requests", () => {
    expect(
      decideOpenCardFace(buildInboxCard("1", { kind: "quayside/purchase-order" })).pluginId,
    ).toBe("quayside");
    expect(decideOpenCardFace(buildInboxCard("1", { kind: "acme/ticket" })).pluginId).toBe("acme");
    expect(
      decideOpenCardFace(buildInboxCard("7", { title: "Refund flow", noun: "Ticket" })),
    ).toMatchObject({
      title: "Refund flow",
      noun: "Ticket",
      identifier: "ACME-7",
    });

    for (const status of [OPEN, DRAFT, APPROVED, FAILING]) {
      expect(decideOpenCardFace(buildInboxCard("1", { status })).status, status.label).toEqual(
        status,
      );
    }

    const requestStatusCases = [
      [OPEN, false],
      [DRAFT, true],
      [APPROVED, true],
      [FAILING, true],
      [{ shape: "hold", tone: "attention", label: "Changes requested" } as const, true],
    ] as const;
    for (const [status, shown] of requestStatusCases) {
      expect(
        decideOpenCardFace(buildRequestCard("1", { status })).status !== undefined,
        status.label,
      ).toBe(shown);
    }

    expect(decideOpenCardFace(buildInboxCard("1"))).not.toHaveProperty("status");
  });

  it("derives sentence and whose wording for rows and requests", () => {
    const reason = { say: "Mei asked for your review", tone: "plain" } as const;

    expect(decideOpenCardFace(buildInboxCard("1", { reason, person: TESSA })).sentence).toEqual({
      text: "Mei asked for your review",
      tone: "plain",
    });
    expect(decideOpenCardFace(buildRequestCard("1", { reason, person: TESSA })).sentence).toEqual({
      text: "Tessa Hart",
      tone: "plain",
    });

    const keptCases = [
      ["a toned reason", { say: "Checks failed again", tone: "bad" as const }, TESSA],
      ["a request with no person", reason, undefined],
    ] as const;
    for (const [label, kept, person] of keptCases) {
      const card = buildRequestCard("1", { reason: kept, ...(person ? { person } : {}) });
      expect(decideOpenCardFace(card).sentence, label).toEqual({
        text: kept.say,
        tone: kept.tone,
      });
    }
    expect(decideOpenCardFace(buildInboxCard("1"))).not.toHaveProperty("sentence");

    const whoseCases = [
      ["a colleague's row", buildInboxCard("1", { person: TESSA }), "Tessa Hart's"],
      ["your own row", buildInboxCard("1", { person: TESSA, yours: true }), undefined],
      ["a row with no person", buildInboxCard("1"), undefined],
      ["your request", buildRequestCard("1", { yours: true, person: TESSA }), "yours"],
      ["a colleague's request", buildRequestCard("1", { person: TESSA }), undefined],
    ] as const;
    for (const [label, card, whose] of whoseCases) {
      expect(decideOpenCardFace(card).whose, label).toBe(whose);
    }
  });

  it("formats all entity fact variants into display strings", () => {
    const factCases: ReadonlyArray<readonly [EntityFact, object]> = [
      [
        { form: "delta", added: 120, removed: 30 },
        { form: "delta", text: "+120 −30", added: "+120", removed: "−30" },
      ],
      [
        { form: "count", value: 1, unit: "file" },
        { form: "count", text: "1 file" },
      ],
      [
        { form: "count", value: 1200, unit: "event" },
        { form: "count", text: "1,200 events" },
      ],
      [
        { form: "word", text: "Urgent" },
        { form: "word", text: "Urgent" },
      ],
      [
        { form: "date", on: "2026-11-14T00:00:00.000Z" },
        { form: "date", text: "Due 14 Nov" },
      ],
      [
        { form: "money", text: "EUR 1,250.00" },
        { form: "money", text: "EUR 1,250.00" },
      ],
      [
        { form: "bars", level: 2 },
        { form: "bars", text: "2 of 3", level: 2 },
      ],
    ];
    for (const [fact, expected] of factCases) {
      expect(decideOpenCardFace(buildInboxCard("1", { facts: [fact] })).facts, fact.form).toEqual([
        expected,
      ]);
    }
  });
});
