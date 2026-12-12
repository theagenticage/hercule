/** Tests the rows of the outside graph, with an invented purchase order that sits in two delivery rounds. */
import type {
  EntityEdge,
  EntityHint,
  EntityLink,
  EntityPeer,
  EntityPlace,
} from "@hercule/contract";
import { describe, expect, it } from "vitest";
import {
  buildLinkedRows,
  buildPeerRow,
  buildPlaceRow,
  indexRelationGraph,
  readAncestorRows,
} from "./relation-rows";

const place = (ref: string, title: string, overrides: Partial<EntityPlace> = {}): EntityPlace => ({
  ref,
  kind: "quayside/round",
  noun: "Delivery round",
  title,
  restricted: false,
  ...overrides,
});

const edge = (fromRef: string, toRef: string): EntityEdge => ({ fromRef, toRef });

const ORDER = "quayside:order:po-1";
const ROUND_A = "quayside:round:a";
const ROUND_B = "quayside:round:b";
const SITE = "quayside:site:rotterdam";

const SITE_PLACE = place(SITE, "Rotterdam depot", {
  kind: "quayside/site",
  noun: "Site",
  caption: "Quayside site",
  status: { shape: "half", tone: "active", label: "Receiving" },
  progress: { fraction: 4 / 9, done: 4, total: 9 },
  targetDate: "2026-11-14T00:00:00.000Z",
});

/** The order is in two rounds, and both rounds are in one site: a diamond. */
const DIAMOND = {
  places: [place(ROUND_A, "Round A"), place(ROUND_B, "Round B"), SITE_PLACE],
  edges: [edge(ORDER, ROUND_A), edge(ORDER, ROUND_B), edge(ROUND_A, SITE), edge(ROUND_B, SITE)],
};

describe("relation-rows", () => {
  it("walks ancestor graphs with deduplication, depth, indexing, missing nodes, loops, and restricted/untitled rows", () => {
    const rows = readAncestorRows(ORDER, DIAMOND);
    expect(rows.map((row) => [row.ref, row.depth])).toEqual([
      [ROUND_A, 1],
      [ROUND_B, 1],
      [SITE, 2],
    ]);
    expect(rows[2]).toMatchObject({
      isLocked: false,
      pluginId: "quayside",
      noun: "Site",
      caption: "Quayside site",
      title: "Rotterdam depot",
      status: { label: "Receiving" },
      progress: { fraction: 4 / 9, words: "4 of 9" },
      targetDate: "2026-11-14T00:00:00.000Z",
    });
    expect(rows[0]).not.toHaveProperty("status");
    expect(rows[0]).not.toHaveProperty("progress");

    const bare = buildPlaceRow(place(SITE, "Bare", { progress: { fraction: 0.5 } }));
    expect(bare).toMatchObject({ progress: { fraction: 0.5 } });
    expect(bare).not.toHaveProperty("progress.words");

    const index = indexRelationGraph(DIAMOND);
    expect(readAncestorRows(ORDER, DIAMOND, index)).toEqual(rows);
    expect(readAncestorRows(ROUND_A, DIAMOND, index)).toEqual(readAncestorRows(ROUND_A, DIAMOND));

    const hidden = place(SITE, "Leaked label", {
      kind: "sentry/issue",
      noun: "Error",
      restricted: true,
    });
    const restrictedRows = readAncestorRows(ORDER, {
      places: [hidden],
      edges: [edge(ORDER, SITE)],
    });
    expect(restrictedRows).toEqual([
      {
        isLocked: true,
        ref: SITE,
        kind: "sentry/issue",
        pluginId: "sentry",
        noun: "Error",
        depth: 1,
      },
    ]);
    expect(restrictedRows[0]).not.toHaveProperty("title");

    expect(
      readAncestorRows(ORDER, {
        places: [SITE_PLACE],
        edges: [edge(ORDER, ROUND_A), edge(ROUND_A, SITE)],
      }).map((row) => row.ref),
    ).toEqual([SITE]);

    const untitled: EntityPlace = {
      ref: ROUND_A,
      kind: "quayside/round",
      noun: "Delivery round",
      restricted: false,
    };
    expect(
      readAncestorRows(ORDER, { places: [untitled], edges: [edge(ORDER, ROUND_A)] })[0],
    ).toMatchObject({ title: "Delivery round" });

    expect(
      readAncestorRows(ORDER, {
        places: [place(ROUND_A, "Round A"), place(ORDER, "The order")],
        edges: [edge(ORDER, ROUND_A), edge(ROUND_A, ORDER)],
      }).map((row) => row.ref),
    ).toEqual([ROUND_A]);

    expect(readAncestorRows(ORDER, { places: DIAMOND.places, edges: [] })).toEqual([]);
  });

  it("propagates URLs, lost-access notes, restricted locking, and latest changes on place and peer rows", () => {
    const url = "https://quayside.example/rounds/a";
    const peer: EntityPeer = {
      ref: ROUND_A,
      kind: "quayside/round",
      noun: "Delivery round",
      title: "Round A",
      yours: false,
      restricted: false,
    };

    expect(buildPlaceRow(place(ROUND_A, "Round A", { url }))).toMatchObject({ url });
    expect(buildPeerRow({ ...peer, url })).toMatchObject({ url });
    expect(buildPlaceRow(place(ROUND_A, "Round A"))).not.toHaveProperty("url");

    expect(buildPlaceRow(place(ROUND_A, "Round A", { access: "inaccessible" }))).toMatchObject({
      isLocked: false,
      title: "Round A",
      lastKnownNote: "Last known state - you can no longer open it",
    });
    expect(buildPeerRow({ ...peer, access: "deleted" })).toMatchObject({
      isLocked: false,
      title: "Round A",
      lastKnownNote: "Last known state - deleted at the source",
    });
    expect(buildPlaceRow(place(ROUND_A, "Round A"))).not.toHaveProperty("lastKnownNote");
    expect(buildPeerRow(peer)).not.toHaveProperty("lastKnownNote");

    expect(buildPlaceRow(place(ROUND_A, "x", { restricted: true }))).toMatchObject({
      isLocked: true,
    });
    expect(buildPeerRow({ ...peer, restricted: true })).toMatchObject({ isLocked: true });

    const change = {
      reason: "reassigned",
      sentence: { say: "Now with Tessa", tone: "plain" },
      at: "x",
    } as const;
    for (const row of [
      buildPlaceRow(place(SITE, "Depot", { latestChange: change })),
      buildPeerRow({
        ...peer,
        ref: SITE,
        kind: "quayside/site",
        noun: "Site",
        latestChange: change,
      }),
    ]) {
      expect(!row.isLocked && row.latestChange).toEqual({ say: "Now with Tessa", tone: "plain" });
    }
  });

  it("builds confirmed link rows and hint rows with claim permissions, place preference, and restricted filtering", () => {
    const plugins = [{ id: "quayside", displayName: "Quayside" }];
    const other = "quayside:order:po-2";
    const peerRef = "quayside:order:po-3";
    const claimOf = (
      type: EntityLink["claim"]["type"],
      extra: object = {},
    ): EntityLink["claim"] => ({
      type,
      ...extra,
    });
    type TestLink = Omit<EntityLink, "hasPersonClaim"> & { readonly hasPersonClaim?: boolean };
    const build = (
      links: readonly TestLink[],
      peers: readonly EntityPeer[] = [],
      hints: readonly EntityHint[] = [],
    ) =>
      buildLinkedRows({
        ref: ORDER,
        links: links.map((link) => ({
          ...link,
          hasPersonClaim: link.hasPersonClaim ?? link.claim.type === "person",
        })),
        hints,
        places: [place(other, "Chilled crates", { identifier: "PO-2", noun: "Order" })],
        peers,
        plugins,
      });

    expect(
      build([{ fromRef: ORDER, toRef: other, claim: claimOf("source", { plugin: "quayside" }) }])
        .confirmed[0]?.link,
    ).toEqual({
      kind: "confirmed",
      claimWords: "Quayside reports this",
      canUnlink: false,
    });
    expect(
      build([{ fromRef: other, toRef: ORDER, claim: claimOf("person") }]).confirmed[0]?.link,
    ).toEqual({
      kind: "confirmed",
      claimWords: "You linked this",
      canUnlink: true,
      unlink: "Unlink",
    });
    expect(
      build([
        {
          fromRef: ORDER,
          toRef: other,
          claim: { type: "agent", actor: "session:a", agentName: "Triage" },
        },
      ]).confirmed[0]?.link,
    ).toEqual({
      kind: "confirmed",
      claimWords: "Triage linked this",
      canUnlink: true,
      unlink: "Not related",
    });
    expect(
      build([
        {
          fromRef: ORDER,
          toRef: other,
          claim: claimOf("source", { plugin: "quayside" }),
          hasPersonClaim: true,
        },
      ]).confirmed[0]?.link,
    ).toEqual({
      kind: "confirmed",
      claimWords: "Quayside reports this",
      canUnlink: true,
      unlink: "Unlink",
    });

    const fromOther = build([], [], [{ fromRef: other, toRef: ORDER, evidenceKey: "description" }]);
    const fromSelf = build([], [], [{ fromRef: ORDER, toRef: other, evidenceKey: "description" }]);
    expect(fromOther.confirmed).toEqual([]);
    expect(fromOther.hints[0]?.link).toMatchObject({
      kind: "hint",
      claimWords: "Found in the description of PO-2",
      canUnlink: false,
    });
    expect(fromSelf.hints[0]?.link).toMatchObject({ claimWords: "Found in the description" });

    const fromPeers = build(
      [
        { fromRef: ORDER, toRef: peerRef, claim: claimOf("person") },
        { fromRef: ORDER, toRef: "quayside:order:po-4", claim: claimOf("source") },
        { fromRef: ORDER, toRef: "quayside:order:unknown", claim: claimOf("source") },
      ],
      [
        {
          ref: peerRef,
          kind: "quayside/order",
          noun: "Order",
          title: "Dry goods",
          yours: false,
          restricted: false,
        },
        {
          ref: "quayside:order:po-4",
          kind: "quayside/order",
          noun: "Order",
          yours: false,
          restricted: true,
        },
      ],
    );
    expect(fromPeers.confirmed.map((row) => [row.ref, row.isLocked])).toEqual([
      [peerRef, false],
      ["quayside:order:po-4", true],
    ]);

    const placeWins = build(
      [{ fromRef: ORDER, toRef: other, claim: claimOf("source") }],
      [
        {
          ref: other,
          kind: "quayside/order",
          noun: "Order",
          title: "Stale peer",
          yours: false,
          restricted: false,
        },
      ],
    );
    expect(placeWins.confirmed.map((row) => !row.isLocked && row.title)).toEqual([
      "Chilled crates",
    ]);

    expect(
      build(
        [],
        [{ ref: peerRef, kind: "quayside/order", noun: "Order", yours: false, restricted: true }],
        [{ fromRef: ORDER, toRef: peerRef }],
      ).hints,
    ).toEqual([]);
  });
});
