/** Tests the Work board's Filter menu: its rows, the cards each row has, what each value would leave. */
import { describe, expect, it } from "vitest";
import { countFacetValues, dropEmptyValues, filterItems, toggleFilterValue } from "../desk/filter";
import { buildCard, buildBoard, buildPlace, FAILURE, listIds, QUESTION } from "./cards.testing";
import { buildWorkFacets, FAILED_FILTER } from "./facets";
import { buildLanes } from "./lanes";

const BLOCKER = { id: "b", title: "Add a refund button", stage: "building" as const };

const PROJECTS = [
  { id: "depots", name: "Depot returns" },
  { id: "pricing", name: "Pricing rules" },
];

const BOARD = buildBoard(
  buildCard("asks", { projectId: "depots", openQuestion: QUESTION, workingSessionId: "s1" }),
  buildCard("broke", { projectId: "depots", failure: FAILURE }),
  buildCard("busy", { projectId: "pricing", workingSessionId: "s2" }),
  buildCard("quiet", { projectId: "pricing" }),
  buildCard("orphan", { projectId: "deleted" }),
  buildCard("loose"),
);

const FACETS = buildWorkFacets(buildLanes(BOARD, PROJECTS), BOARD, [], []);
const [STATE, PROJECT] = FACETS;

describe("buildWorkFacets", () => {
  it("builds state and project facets, filters cards, counts narrowing values, and lifts only question/failed", () => {
    expect(STATE?.values.map((value) => value.name)).toEqual([
      "Has a question",
      "Failed",
      "With an agent",
      "Blocked",
    ]);
    expect(STATE?.caption).toBe("");
    expect(PROJECT?.caption).toBe("Project");
    expect(PROJECT?.values.map((value) => value.name)).toEqual([
      "Depot returns",
      "Pricing rules",
      "No project",
    ]);

    expect(STATE?.values.map((value) => value.liftsItself)).toEqual([
      true,
      true,
      undefined,
      undefined,
    ]);
    const filter = toggleFilterValue(toggleFilterValue({}, "state", "agent"), "state", "failed");
    expect(dropEmptyValues(filter, FACETS, [buildCard("quiet")])).toEqual({ state: ["agent"] });

    for (const [label, facetId, valueId, expected] of [
      ["Has a question", "state", "question", ["asks"]],
      ["Failed", "state", "failed", ["broke"]],
      ["With an agent", "state", "agent", ["asks", "busy"]],
      ["a Project", "project", "pricing", ["busy", "quiet"]],
      [
        "No project, which also holds a deleted Project's card",
        "project",
        "no-project",
        ["orphan", "loose"],
      ],
    ] as const) {
      expect(listIds(filterItems(BOARD.cards, { [facetId]: [valueId] }, FACETS)), label).toEqual(
        expected,
      );
    }

    expect(countFacetValues(BOARD.cards, { state: ["agent"] }, FACETS, PROJECT!)).toEqual({
      depots: 1,
      pricing: 1,
      "no-project": 0,
    });
    expect(countFacetValues(BOARD.cards, { project: ["pricing"] }, FACETS, STATE!)).toEqual({
      question: 0,
      failed: 0,
      agent: 1,
      blocked: 0,
    });

    expect(listIds(filterItems(BOARD.cards, FAILED_FILTER, FACETS))).toEqual(["broke"]);

    const failedAndBusy = buildCard("both", { failure: FAILURE, workingSessionId: "s3" });
    const busyFacets = buildWorkFacets(
      buildLanes(buildBoard(failedAndBusy), PROJECTS),
      buildBoard(failedAndBusy),
      [],
      [],
    );
    expect(listIds(filterItems([failedAndBusy], { state: ["agent"] }, busyFacets))).toEqual([
      "both",
    ]);
  });

  it("adds Source and outside-place facets with headings, filtering, and cross-facet counts", () => {
    const mark = (plugin: string, kind: string) => ({ plugin, kind });
    const board = {
      ...buildBoard(
        buildCard("tracked", {
          projectId: "depots",
          entityMarks: [mark("acme", "acme/issue")],
          contextRefs: ["acme:project:returns", "acme:project:pricing"],
        }),
        buildCard("coded", {
          projectId: "depots",
          entityMarks: [mark("relay", "relay/pull-request"), mark("acme", "acme/issue")],
          contextRefs: ["acme:project:pricing"],
        }),
        buildCard("plain", { projectId: "pricing" }),
      ),
      places: [
        buildPlace("acme:project:returns", "Returns at the depots"),
        buildPlace("acme:project:pricing", "Pricing rules"),
      ],
      groupings: [{ kind: "acme/project", caption: "Acme project" }],
    };
    const plugins = [
      { id: "acme", displayName: "Acme Tracker" },
      { id: "relay", displayName: "Relay" },
    ];
    const facets = buildWorkFacets(buildLanes(board, PROJECTS), board, [], plugins);

    expect(facets.map((facet) => [facet.id, facet.caption])).toEqual([
      ["state", ""],
      ["project", "Project"],
      ["source", "Source"],
      ["acme/project", "Acme project"],
    ]);
    expect(facets.map((facet) => facet.heading)).toEqual([
      undefined,
      undefined,
      undefined,
      "From your sources",
    ]);

    const plain = buildBoard(buildCard("plain"));
    expect(
      buildWorkFacets(buildLanes(plain, PROJECTS), plain, [], []).map((facet) => facet.id),
    ).toEqual(["state", "project"]);

    expect(facets[2]?.values.map((value) => value.name)).toEqual([
      "Acme Tracker",
      "Relay",
      "No source",
    ]);

    for (const [label, facetId, valueId, expected] of [
      ["a plugin", "source", "relay", ["coded"]],
      ["one plugin among two marks", "source", "acme", ["tracked", "coded"]],
      ["no source", "source", "(none)", ["plain"]],
      ["a place", "acme/project", "acme:project:returns", ["tracked"]],
      ["a place above two cards", "acme/project", "acme:project:pricing", ["tracked", "coded"]],
    ] as const) {
      expect(listIds(filterItems(board.cards, { [facetId]: [valueId] }, facets)), label).toEqual(
        expected,
      );
    }

    const left = filterItems(board.cards, { "acme/project": ["acme:project:pricing"] }, facets);
    expect(left.map((card) => card.projectId)).toEqual(["depots", "depots"]);

    expect(countFacetValues(board.cards, { source: ["relay"] }, facets, facets[3]!)).toEqual({
      "acme:project:returns": 0,
      "acme:project:pricing": 1,
    });
  });

  it("filters Blocked by blocker presence and lists open Initiatives alongside outside initiatives", () => {
    const PLATFORM = { id: "platform", name: "Platform", hue: 245 as const };
    const LAUNCH = { id: "launch", name: "Spring launch", hue: 150 as const };
    const board = buildBoard(
      buildCard("waits", { blockedBy: [BLOCKER], blockedByCount: 1 }),
      buildCard("waits-and-broke", { blockedBy: [BLOCKER], blockedByCount: 1, failure: FAILURE }),
      buildCard("free", { initiativeId: "platform" }),
      buildCard("closed", { initiativeId: "closed-one" }),
    );
    const facets = buildWorkFacets(buildLanes(board, PROJECTS), board, [PLATFORM, LAUNCH], []);

    expect(listIds(filterItems(board.cards, { state: ["blocked"] }, facets))).toEqual([
      "waits",
      "waits-and-broke",
    ]);

    const looks = buildBoard(
      buildCard("asks", { openQuestion: QUESTION, blockedBy: [BLOCKER], blockedByCount: 1 }),
      buildCard("free"),
    );
    const lookFacets = buildWorkFacets(buildLanes(looks, PROJECTS), looks, [], []);
    expect(listIds(filterItems(looks.cards, { state: ["blocked"] }, lookFacets))).toEqual(["asks"]);

    expect(facets.map((facet) => facet.id)).toEqual(["state", "project", "initiative"]);
    expect(facets[2]).toMatchObject({
      caption: "Initiative",
      values: [
        { id: "platform", name: "Platform", hue: 245 },
        { id: "launch", name: "Spring launch", hue: 150 },
      ],
    });
    expect(listIds(filterItems(board.cards, { initiative: ["platform"] }, facets))).toEqual([
      "free",
    ]);
    expect(listIds(filterItems(board.cards, { initiative: ["closed-one"] }, facets))).toEqual([
      "closed",
    ]);
    expect(buildWorkFacets(buildLanes(board, PROJECTS), board, [], []).map((f) => f.id)).toEqual([
      "state",
      "project",
    ]);

    const outside = {
      ...buildBoard(buildCard("c", { contextRefs: ["linear:init:1"] })),
      places: [
        buildPlace("linear:init:1", "Returns at the depots", {
          kind: "linear/initiative",
          noun: "Initiative",
          caption: "Linear initiative",
        }),
      ],
      groupings: [{ kind: "linear/initiative", caption: "Linear initiative" }],
    };
    const both = buildWorkFacets(buildLanes(outside, PROJECTS), outside, [PLATFORM], []);
    expect(both.map((facet) => [facet.id, facet.caption])).toEqual([
      ["state", ""],
      ["project", "Project"],
      ["initiative", "Initiative"],
      ["linear/initiative", "Linear initiative"],
    ]);
    expect(
      listIds(filterItems(outside.cards, { "linear/initiative": ["linear:init:1"] }, both)),
    ).toEqual(["c"]);
  });
});
