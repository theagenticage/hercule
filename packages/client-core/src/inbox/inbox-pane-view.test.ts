/** Tests what the pane draws besides its asks: the meta line, the linked things and what happened. */
import { describe, expect, it } from "vitest";
import type { EntityLink, EntityPeer, EntityPlace } from "@hercule/contract";
import { buildFakeInboxDetail, buildInboxThing } from "./cards.testing";
import { describePaneMeta, listPaneHistory, listPaneLinks } from "./inbox-pane-view";

const NOW = new Date("2026-11-07T12:00:00.000Z");
const detail = buildFakeInboxDetail(buildInboxThing("1"));

describe("describePaneMeta", () => {
  const words = (items: ReturnType<typeof describePaneMeta>): string[] =>
    items.flatMap((item) => (item.kind === "words" ? [item.words] : []));

  it("says an assigned thing is assigned to the user, and when it last changed", () => {
    const assigned: typeof detail = {
      ...detail,
      concerns: ["assigned"],
      sourceUpdatedAt: "2026-11-07T10:00:00.000Z",
    };
    expect(words(describePaneMeta(assigned, { now: NOW }))).toEqual([
      "Assigned to you",
      "Updated 2 hours ago",
    ]);
  });

  it("names the person of a thing that is not the user's", () => {
    const theirs: typeof detail = {
      ...detail,
      concerns: ["review-requested"],
      person: { name: "Mei" },
      sourceUpdatedAt: "2026-11-07T11:59:30.000Z",
    };
    expect(words(describePaneMeta(theirs, { now: NOW }))).toEqual(["Mei’s", "Updated just now"]);
  });

  it("words the author of a thing by what they did, and an assignee as before", () => {
    const base: typeof detail = {
      ...detail,
      concerns: ["review-requested"],
      person: { name: "zhang-jerry123" },
    };
    const authored: typeof detail = {
      ...base,
      fields: [{ key: "author", label: "Author", type: "person", text: "zhang-jerry123" }],
    };
    const assigned: typeof detail = {
      ...base,
      fields: [{ key: "assignee", label: "Assignee", type: "person", text: "zhang-jerry123" }],
    };
    expect(words(describePaneMeta(authored, { now: NOW }))[0]).toBe("zhang-jerry123 opened it");
    expect(words(describePaneMeta(assigned, { now: NOW }))[0]).toBe("zhang-jerry123’s");
  });

  it("leaves out the priority bars, which only the open card draws", () => {
    const urgent: typeof detail = { ...detail, facts: [{ form: "bars", level: 2 }] };
    expect(describePaneMeta(urgent, { now: NOW }).some((item) => item.kind === "fact")).toBe(false);
  });

  it("adds the account and the dismissal words after the record's own items", () => {
    const items = describePaneMeta(detail, {
      now: NOW,
      account: "northwind-bot",
      dismissalReturn: "Dismissed 1d ago",
    });
    expect(items.slice(-2)).toEqual([
      { kind: "words", words: "in northwind-bot" },
      { kind: "words", words: "Dismissed 1d ago" },
    ]);
  });

  it("adds neither account nor dismissal words when there are none", () => {
    expect(words(describePaneMeta(detail, { now: NOW }))).toEqual([
      expect.stringMatching(/^Updated /),
    ]);
  });
});

describe("listPaneHistory", () => {
  it("lists what changed at the source newest first, with each time as an age", () => {
    const lines = listPaneHistory(
      {
        timeline: [
          {
            reason: "moved",
            at: "2026-11-07T09:00:00.000Z",
            sentence: { say: "Moved to Doing", tone: "plain" },
          },
          {
            reason: "reassigned",
            at: "2026-11-07T11:00:00.000Z",
            sentence: { say: "Reassigned to Mei", tone: "plain" },
          },
        ],
      },
      NOW,
    );
    expect(lines).toEqual([
      { when: "1h", sentence: "Reassigned to Mei" },
      { when: "3h", sentence: "Moved to Doing" },
    ]);
  });
});

describe("listPaneLinks", () => {
  it("has no links for a thing nothing links to", () => {
    expect(listPaneLinks(detail, [])).toEqual([]);
  });

  it("says the title of a linked thing that lost access is the last known one, and gives a restricted thing no title", () => {
    const place = (ref: string, overrides: Partial<EntityPlace>): EntityPlace => ({
      ref,
      kind: "acme/ticket",
      noun: "Ticket",
      restricted: false,
      ...overrides,
    });
    const link = (toRef: string): EntityLink => ({
      fromRef: detail.ref,
      toRef,
      claim: { type: "source", plugin: "acme" },
      hasPersonClaim: false,
    });
    const links = listPaneLinks(
      {
        ...detail,
        links: [link("acme:ticket:lost"), link("acme:ticket:locked")],
        places: [
          place("acme:ticket:lost", { title: "Lost", access: "inaccessible" }),
          place("acme:ticket:locked", { restricted: true }),
        ],
      },
      [],
    );
    expect(links.map((one) => [one.title, one.lastKnownNote])).toEqual([
      ["Lost", "Last known state - you can no longer open it"],
      ["Ticket", undefined],
    ]);
  });

  it("offers Not related for a link only an agent claims, Unlink for the user's, and nothing for a source's", () => {
    const peer = (ref: string): EntityPeer => ({
      id: "01a1b576-c999-7000-8000-00000000090" + ref.slice(-1),
      ref,
      kind: "acme/ticket",
      noun: "Ticket",
      identifier: `ACME-${ref.slice(-1)}`,
      title: `Ticket ${ref.slice(-1)}`,
      yours: false,
      restricted: false,
    });
    const refs = ["acme:ticket:1", "acme:ticket:2", "acme:ticket:3"];
    const claims: ReadonlyArray<Pick<EntityLink, "claim" | "hasPersonClaim">> = [
      { claim: { type: "agent", actor: "session:a", agentName: "Triage" }, hasPersonClaim: false },
      { claim: { type: "source", plugin: "acme" }, hasPersonClaim: true },
      { claim: { type: "source", plugin: "acme" }, hasPersonClaim: false },
    ];
    const links = listPaneLinks(
      {
        ...detail,
        links: refs.map((toRef, index) => ({ fromRef: detail.ref, toRef, ...claims[index]! })),
        peers: refs.map(peer),
      },
      [],
    );
    expect(links.map((one) => [one.claim, one.unlink])).toEqual([
      ["Triage linked this", "Not related"],
      ["acme reports this", "Unlink"],
      ["acme reports this", undefined],
    ]);
  });
});
