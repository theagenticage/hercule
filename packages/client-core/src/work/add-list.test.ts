/**
 * Tests what the Add sheet says: the line under the search, which list shows
 * for each outcome of a search with its exact sentence, the suggestion
 * groups, and the line that reports an add.
 */
import { describe, expect, it } from "vitest";
import type { EntitySearchReply, EntitySearchResult, EntitySuggestions } from "@hercule/contract";
import {
  buildResultRows,
  buildSuggestionGroups,
  decideAddList,
  describeAddedLine,
  describeSearchLine,
  describeSearchPlaceholder,
  type AddListView,
  type SearchState,
} from "./add-list";
import { buildPlace } from "./cards.testing";

const NAMES = new Map([
  ["relay", "Relay"],
  ["acme", "Acme"],
  ["sentry", "Sentry"],
]);
const BASKET: Parameters<typeof describeSearchLine>[0]["scope"] = {
  ref: "relay:project:basket",
  title: "Basket rebuild",
  label: "Basket rebuild (project)",
};

const buildResult = (overrides: Partial<EntitySearchResult> = {}): EntitySearchResult => ({
  ref: "relay:issue:301",
  kind: "relay/issue",
  noun: "Issue",
  identifier: "WEB-301",
  title: "Gift message is cut off at 140 characters",
  location: "Gift cards",
  status: { shape: "dashed", tone: "quiet", label: "Backlog" },
  standing: "new",
  ...overrides,
});

/** Returns a result of a link that no Connection can read: no title, identifier or address. */
const buildUnreadableResult = (): EntitySearchResult => ({
  ref: "relay:issue:301",
  kind: "relay/issue",
  noun: "Issue",
  standing: "new",
});

const buildReply = (overrides: Partial<EntitySearchReply> = {}): EntitySearchReply => ({
  source: "relay",
  outcome: "results",
  results: [buildResult()],
  incomplete: false,
  linkSources: [],
  ...overrides,
});

const answered = (overrides: Partial<EntitySearchReply> = {}): SearchState => ({
  status: "answered",
  reply: buildReply(overrides),
});

/** Decides the list for a search on "Relay", with the words "toaster" unless `input` says otherwise. */
const decide = (
  search: SearchState,
  input: Partial<Parameters<typeof decideAddList>[0]> = {},
): AddListView =>
  decideAddList({
    sourceName: "Relay",
    names: NAMES,
    text: "toaster",
    isLink: false,
    isOffline: false,
    scope: undefined,
    search,
    ...input,
  });

describe("add-list", () => {
  it("describes search line and placeholder across scope, offline, and pasted link states", () => {
    expect(
      describeSearchLine({
        sourceName: "Relay",
        scope: undefined,
        isOffline: false,
        isLink: false,
      }),
    ).toEqual({ kind: "scope", lead: "Searches", allLabel: "all of Relay", trailing: null });
    expect(
      describeSearchLine({ sourceName: "Relay", scope: BASKET, isOffline: false, isLink: false }),
    ).toEqual({ kind: "scope", lead: "Searches", allLabel: "all of Relay", trailing: "in Relay" });
    expect(
      describeSearchLine({ sourceName: "Relay", scope: BASKET, isOffline: true, isLink: true }),
    ).toEqual({
      kind: "offline",
      text: "You are offline, so Relay cannot be searched. Typing only narrows the suggestions.",
    });

    const linkBase = { sourceName: "Relay", scope: undefined, isOffline: false, isLink: true };
    expect(describeSearchLine(linkBase)).toEqual({ kind: "link", text: "Reading this link." });
    expect(describeSearchLine({ ...linkBase, linkSourceName: "Acme" })).toEqual({
      kind: "link",
      text: "Reading this link from Acme.",
    });
    expect(describeSearchPlaceholder("Relay")).toBe("Search Relay, or paste a link");
  });

  it("decides Add list views for suggestions, pending, results, failures, and empty/error outcomes", () => {
    expect(decide({ status: "idle" }, { text: "" })).toEqual({
      kind: "suggestions",
      title: "Suggestions",
      text: "Things that concern you, with no Task yet. Search to reach everything else.",
    });
    expect(decide({ status: "pending" }, { isOffline: true })).toEqual({
      kind: "suggestions",
      title: "Suggestions",
      text: "Things that concern you, with no Task yet.",
    });
    expect(decide({ status: "pending" })).toEqual({ kind: "searching", text: "Searching Relay…" });
    expect(decide({ status: "pending" }, { isLink: true })).toEqual({
      kind: "searching",
      text: "Reading this link…",
    });
    expect(decide({ status: "failed", reason: "The controller did not answer." })).toMatchObject({
      kind: "message",
      text: "Could not search Relay. The controller did not answer.",
    });

    expect(
      decide(
        answered({
          results: [buildResult(), buildResult({ ref: "relay:issue:302", identifier: "WEB-302" })],
        }),
      ),
    ).toMatchObject({ kind: "results", heading: "From Relay", caption: "2 results" });
    expect(decide(answered())).toMatchObject({ caption: "1 result" });
    expect(decide(answered(), { isLink: true })).toMatchObject({
      kind: "results",
      caption: "Found from the link",
    });

    const incompleteNote = "Not every Relay account answered, so this list may be short.";
    expect(decide(answered({ incomplete: true }))).toMatchObject({ note: incompleteNote });
    expect(
      decide(answered({ outcome: "incomplete", results: [], incomplete: true })),
    ).toMatchObject({ kind: "message", text: incompleteNote });

    for (const [label, search] of [
      ["no match", answered({ outcome: "no-match", results: [] })],
      ["not found", answered({ outcome: "not-found", results: [] })],
      ["unknown", answered({ outcome: "unknown", results: [] })],
    ] as const) {
      expect(decide(search), label).toEqual({
        kind: "message",
        text: 'Relay has nothing that matches "toaster".',
        widenLabel: undefined,
        lockedHint: undefined,
      });
    }

    expect(decide(answered({ outcome: "no-match", results: [] }), { scope: BASKET })).toEqual({
      kind: "message",
      text: 'Nothing in Basket rebuild matches "toaster".',
      widenLabel: "Search all of Relay",
      lockedHint: undefined,
    });

    expect(
      decide(answered({ outcome: "inaccessible", results: [buildUnreadableResult()] }), {
        isLink: true,
      }),
    ).toEqual({
      kind: "message",
      text: "You cannot open this Relay issue.",
      widenLabel: undefined,
      lockedHint:
        "It exists, but your connection to Relay has no access to it. Ask for access, then paste the link again.",
    });

    for (const outcome of ["not-found", "unknown"] as const) {
      expect(decide(answered({ outcome, results: [] }), { isLink: true }), outcome).toMatchObject({
        text: "Relay found nothing at this link. It may be wrong, or the thing may be gone.",
      });
    }

    expect(
      decide(
        answered({
          outcome: "unknown-link",
          results: [],
          linkSources: ["relay", "acme", "sentry"],
        }),
        { isLink: true },
      ),
    ).toMatchObject({
      text: "This link is not from a connected source. Hercule can read links from Relay, Acme, Sentry.",
    });
    expect(decide(answered({ outcome: "source-unavailable", results: [] }))).toMatchObject({
      text: "Relay has no connection to search. Add one in Connections.",
    });
    expect(
      decide(answered({ outcome: "ambiguous", results: [] }), { text: "SHOP-1" }),
    ).toMatchObject({
      text: '"SHOP-1" names different things in different workspaces of Relay. Paste its link instead.',
    });
  });

  it("builds result rows for new, on-work, and unreadable results", () => {
    expect(buildResultRows([buildResult()])).toEqual([
      {
        ref: "relay:issue:301",
        identifier: "WEB-301",
        title: "Gift message is cut off at 140 characters",
        note: "Gift cards · New to Hercule",
        state: "Backlog",
        taskId: undefined,
      },
    ]);
    expect(
      buildResultRows([buildResult({ standing: "on-work", taskId: "task-1" })])[0],
    ).toMatchObject({
      taskId: "task-1",
      note: "Gift cards",
    });
    expect(buildResultRows([buildUnreadableResult()])).toEqual([]);
  });

  it("groups suggestions by context with headings, scoping, source filtering, and text narrowing", () => {
    const basketPlace = buildPlace("relay:project:basket", "Basket rebuild", {
      kind: "relay/project",
      noun: "Project",
      caption: "Relay project",
      status: { shape: "half", tone: "active", label: "In progress" },
      progress: { fraction: 0.4, done: 9, total: 22 },
    });
    const pricingPlace = buildPlace("relay:project:pricing", "Pricing rules", {
      kind: "relay/project",
      caption: "Relay project",
    });
    const suggestion = (
      ref: string,
      identifier: string,
      alsoIn: readonly string[],
      kind = "relay/issue",
    ): EntitySuggestions["suggestions"][number] => ({
      ref,
      kind,
      noun: "Issue",
      identifier,
      title: `Title of ${identifier}`,
      url: `https://relay.example/${identifier}`,
      status: { shape: "dashed", tone: "quiet", label: "Todo" },
      alsoIn: [...alsoIn],
    });
    const reply: EntitySuggestions = {
      suggestions: [
        suggestion("relay:issue:1", "WEB-1", [basketPlace.ref]),
        suggestion("relay:issue:2", "WEB-2", [pricingPlace.ref, basketPlace.ref]),
        suggestion("relay:issue:3", "WEB-3", [basketPlace.ref]),
        suggestion("acme:pr:1", "#9", [], "acme/pull-request"),
      ],
      places: [pricingPlace],
      truncated: false,
    };
    const build = (overrides: Partial<Parameters<typeof buildSuggestionGroups>[0]> = {}) =>
      buildSuggestionGroups({
        reply,
        places: [basketPlace],
        sourceId: "relay",
        scopeRef: undefined,
        narrowedBy: "",
        ...overrides,
      });

    const groups = build();
    expect(groups.map((group) => [group.ref, group.rows.map((row) => row.identifier)])).toEqual([
      [basketPlace.ref, ["WEB-1", "WEB-3"]],
      [pricingPlace.ref, ["WEB-2"]],
    ]);
    expect(groups[1]?.rows[0]?.note).toBe("Also in Basket rebuild");
    expect(groups[0]?.rows[0]?.note).toBeUndefined();
    expect(groups[0]?.heading).toEqual({
      title: "Basket rebuild",
      facts: "Relay project · In progress",
      progress: { fraction: 0.4, words: "9 of 22" },
    });

    const scoped = build({ scopeRef: basketPlace.ref });
    expect(scoped).toHaveLength(1);
    expect(scoped[0]?.ref).toBe(basketPlace.ref);
    expect(scoped[0]?.rows.find((row) => row.identifier === "WEB-2")?.note).toBe(
      "Also in Pricing rules, Basket rebuild",
    );

    const acme = build({ sourceId: "acme" });
    expect(acme.flatMap((group) => group.rows.map((row) => row.identifier))).toEqual(["#9"]);
    expect(acme[0]?.heading).toBeUndefined();

    expect(
      build({ narrowedBy: "title of web-3" })
        .flatMap((group) => group.rows)
        .map((row) => row.identifier),
    ).toEqual(["WEB-3"]);
  });

  it("formats added-line copy for newly followed, already followed, and already on-work items", () => {
    expect(
      describeAddedLine({
        stage: "exploring",
        identifier: "WEB-301",
        followed: true,
        created: true,
      }),
    ).toBe("Added to Exploring. Hercule now follows WEB-301.");
    expect(
      describeAddedLine({ stage: "in-review", identifier: "#9", followed: false, created: true }),
    ).toBe("Added to In review.");
    expect(
      describeAddedLine({ stage: "building", identifier: "#9", followed: false, created: false }),
    ).toBe("#9 is already on Work, in Building.");
  });
});
