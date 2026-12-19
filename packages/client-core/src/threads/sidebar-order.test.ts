/**
 * Tests the sidebar's order and the user's choices about it:
 *
 * - the attention of a row (`GroupRow.attention`): waiting, unread, rest or working;
 * - the order: by tier, then newest first by the time that suits the tier,
 *   which never moves while an agent streams;
 * - the filters of the Show choice, which always keep the open row;
 * - the projects the rows are narrowed to, by the filter or the rail's zoom;
 * - the preferences, each at its default when unset.
 *
 * Rows are described by `prepareSessionPresentation`, the way the sidebar gets
 * them, from sessions in no workspace, so each session is a row of its own.
 */
import type { OpenRequest, Runner, Session, SettingsState } from "@hercule/contract";
import { describe, expect, it } from "vitest";
import { ANTHROPIC_IDENTITY, buildProviderAccount } from "../providers.testing";
import type { GroupRow } from "./group-row";
import { prepareSessionPresentation } from "./session-presentation";
import {
  countHiddenRows,
  decideShownProjects,
  filterRowsByShow,
  narrowRowsByProject,
  orderByTier,
  readSidebarPreferences,
} from "./sidebar-order";
import {
  MOSS,
  OPS_PROJECT,
  PRIMARY,
  THREAD_3F1,
  WEBSHOP,
  WEBSHOP_PROJECT,
  buildSession,
} from "./workspaces.testing";

const at = (minute: number): string =>
  new Date(Date.parse("2026-09-10T09:00:00.000Z") + minute * 60_000).toISOString();

const ask: OpenRequest = {
  requestId: "r-1",
  itemId: "tool-1",
  decisions: ["allow", "deny"],
  kind: "command_approval",
  detail: { command: "git push" },
};

const turn = (ended: number, seen: number): Partial<Session> => ({
  lastTurnEndedAt: at(ended),
  seenThroughAt: at(seen),
});

const thread = (id: string, created: number, over: Partial<Session> = {}): Session =>
  buildSession({
    id,
    projectId: WEBSHOP_PROJECT.id,
    createdAt: at(created),
    lastActivityAt: at(created),
    ...over,
  });

const describeRows = (
  sessions: readonly Session[],
  runners: readonly Runner[] = [MOSS],
): readonly GroupRow[] =>
  prepareSessionPresentation({
    listedSessions: sessions,
    openSession: null,
    projects: [WEBSHOP_PROJECT, OPS_PROJECT],
    workspaces: [PRIMARY, THREAD_3F1],
    resources: [WEBSHOP],
    runners,
    accounts: [buildProviderAccount(ANTHROPIC_IDENTITY)],
  }).groupRows;

const leads = (rows: readonly GroupRow[]): string[] => rows.map((row) => row.leadId);

const BUSY: Partial<Session> = { status: "busy" };
const sameGroup = (session: Session): Session => ({ ...session, workspaceId: "w-1" });

describe("sidebar-order", () => {
  it("computes row attention tier, recencyAt, and unreadAt across statuses, offline runners, and ended agents", () => {
    const tierOf = (sessions: readonly Session[]) => describeRows(sessions)[0]!.attention.tier;

    expect(tierOf([thread("s", 0, { openRequests: [ask], ...turn(5, 2) })])).toBe("waiting");
    expect(tierOf([thread("s", 0, turn(5, 2))])).toBe("unread");
    expect(tierOf([thread("lead", 0, BUSY), thread("partner", 1, turn(5, 2))].map(sameGroup))).toBe(
      "unread",
    );
    for (const status of ["queued", "starting", "busy"] as const) {
      expect(tierOf([thread("s", 0, { status })]), status).toBe("working");
    }
    expect(tierOf([thread("s", 0)])).toBe("rest");
    expect(tierOf([thread("s", 0, turn(5, 5))])).toBe("rest");
    expect(tierOf([thread("s", 0, { status: "exited" })])).toBe("rest");

    const offlineRow = describeRows(
      [thread("s", 0, BUSY)],
      [{ ...MOSS, connectivity: "offline" }],
    )[0]!;
    expect(offlineRow.pose).toBe("away");
    expect(offlineRow.attention.tier).toBe("rest");

    expect(describeRows([thread("s", 0, turn(3, 5))])[0]!.attention.recencyAt).toBe(
      Date.parse(at(3)),
    );
    expect(describeRows([thread("s", 0, turn(8, 5))])[0]!.attention.recencyAt).toBe(
      Date.parse(at(8)),
    );
    expect(describeRows([thread("s", 4)])[0]!.attention.recencyAt).toBe(Date.parse(at(4)));
    expect(describeRows([thread("s", 0)])[0]!.attention.unreadAt).toBeNull();

    const multiUnread = describeRows(
      [thread("lead", 0, turn(9, 9)), thread("a", 1, turn(5, 2)), thread("b", 2, turn(7, 2))].map(
        sameGroup,
      ),
    )[0]!;
    expect(multiUnread.attention.unreadAt).toBe(Date.parse(at(7)));
    expect(multiUnread.attention.recencyAt).toBe(Date.parse(at(9)));

    const ended = buildSession({
      id: "reviewer",
      agentId: "a-1",
      workspaceId: "w-1",
      status: "exited",
      createdAt: at(1),
      exitedAt: at(6),
      ...turn(6, 2),
    });
    const live = describeRows([thread("lead", 0, { workspaceId: "w-1" }), ended])[0]!;
    const gone = describeRows([
      thread("lead", 0, { workspaceId: "w-1", done: { at: at(3), by: "user" } }),
      ended,
    ])[0]!;
    expect(live.attention).toMatchObject({
      tier: "unread",
      recencyAt: Date.parse(at(6)),
      unreadAt: Date.parse(at(6)),
    });
    expect(gone.attention).toMatchObject({
      tier: "rest",
      unreadAt: null,
      recencyAt: Date.parse(at(0)),
    });
  });

  it("orders rows by tier, unseen turn end, recency, and deterministic key tie-break without mutating input or moving while streaming", () => {
    expect(
      leads(
        orderByTier(
          describeRows([
            thread("working", 4, BUSY),
            thread("rest", 3),
            thread("unread", 2, turn(5, 1)),
            thread("waiting", 1, { openRequests: [ask] }),
          ]),
        ),
      ),
    ).toEqual(["waiting", "unread", "rest", "working"]);

    expect(
      leads(
        orderByTier(
          describeRows([
            thread("older", 9, turn(10, 1)),
            thread("newer", 0, turn(20, 1)),
            thread("middle", 5, turn(15, 1)),
          ]),
        ),
      ),
    ).toEqual(["newer", "middle", "older"]);

    expect(
      leads(
        orderByTier(
          describeRows([
            thread("started", 10),
            thread("ended-later", 0, turn(12, 12)),
            thread("oldest", 1),
          ]),
        ),
      ),
    ).toEqual(["ended-later", "started", "oldest"]);

    const base = [thread("a", 0), thread("b", 1), thread("c", 2)];
    const streaming = base.map((s) =>
      s.id === "a" ? { ...s, status: "busy" as const, lastActivityAt: at(60) } : s,
    );
    expect(leads(orderByTier(describeRows(base)))).toEqual(["c", "b", "a"]);
    expect(leads(orderByTier(describeRows(streaming)))).toEqual(["c", "b", "a"]);

    const tied = [thread("b", 0), thread("a", 0), thread("c", 0)];
    const forward = leads(orderByTier(describeRows(tied)));
    expect(forward).toEqual(leads(orderByTier(describeRows(tied.toReversed()))));
    expect(forward).toEqual(
      describeRows(tied)
        .toSorted((a, b) => (a.key < b.key ? -1 : 1))
        .map((row) => row.leadId),
    );

    const input = describeRows([thread("a", 0), thread("b", 1, BUSY)]);
    const copy = [...input];
    orderByTier(input);
    expect(input).toEqual(copy);
  });

  it("filters rows by Show choice while keeping open rows and preserving relative order", () => {
    const rows = orderByTier(
      describeRows([
        thread("waiting", 1, { openRequests: [ask] }),
        thread("unread", 2, turn(5, 1)),
        thread("rest", 3),
        thread("working", 4, BUSY),
        thread("working-unread", 5, { ...BUSY, ...turn(6, 1) }),
      ]),
    );
    const keyOf = (lead: string): string => rows.find((row) => row.leadId === lead)!.key;

    expect(leads(filterRowsByShow(rows, "all", null))).toEqual(leads(rows));
    expect(leads(filterRowsByShow(rows, "hideWorking", null)).toSorted()).toEqual([
      "rest",
      "unread",
      "waiting",
      "working-unread",
    ]);
    expect(leads(filterRowsByShow(rows, "needsMe", null)).toSorted()).toEqual([
      "unread",
      "waiting",
      "working-unread",
    ]);
    expect(leads(filterRowsByShow(rows, "hideWorking", keyOf("working")))).toContain("working");
    const kept = leads(filterRowsByShow(rows, "needsMe", keyOf("rest")));
    expect(kept).toContain("rest");
    expect(kept).toEqual(leads(rows).filter((lead) => kept.includes(lead)));
  });

  it("reads sidebar preferences with defaults and explicit values", () => {
    expect(readSidebarPreferences({})).toEqual({
      grouping: "state",
      show: "all",
      workingOpen: false,
      snoozedOpen: false,
      projects: [],
    });

    const user: SettingsState["user"] = {
      "ui.sidebar.grouping": "project",
      "ui.sidebar.show": "needsMe",
      "ui.sidebar.workingOpen": true,
      "ui.sidebar.snoozedOpen": true,
      "ui.sidebar.projects": ["p-ops", null],
    };
    expect(readSidebarPreferences(user)).toEqual({
      grouping: "project",
      show: "needsMe",
      workingOpen: true,
      snoozedOpen: true,
      projects: ["p-ops", null],
    });
    expect(
      readSidebarPreferences({ "ui.sidebar.show": "hideWorking", "ui.sidebar.workingOpen": false }),
    ).toEqual({
      grouping: "state",
      show: "hideWorking",
      workingOpen: false,
      snoozedOpen: false,
      projects: [],
    });
  });

  it("narrows to the zoomed-in project over the filter, else to the filter, dropping deleted projects", () => {
    const listed = new Set(["p-webshop", "p-ops"]);
    const cases: ReadonlyArray<
      readonly [
        string,
        readonly (string | null)[],
        { readonly projectId: string | null } | null,
        readonly (string | null)[] | null,
      ]
    > = [
      ["no filter, no zoom", [], null, null],
      ["the filter alone", ["p-webshop", null], null, ["p-webshop", null]],
      ["a zoom over a filter", ["p-webshop"], { projectId: "p-ops" }, ["p-ops"]],
      ["a zoom with no filter", [], { projectId: null }, [null]],
      [
        "a zoom on a deleted project falls back to the filter",
        ["p-ops"],
        { projectId: "p-gone" },
        ["p-ops"],
      ],
      ["a filter of deleted projects only is every project", ["p-gone"], null, null],
      ["a deleted project is dropped from the filter", ["p-gone", "p-ops"], null, ["p-ops"]],
    ];
    for (const [name, filter, zoom, expected] of cases) {
      const shown = decideShownProjects(filter, zoom, listed);
      expect(shown === null ? null : [...shown], name).toEqual(expected);
    }
  });

  it("keeps the rows of the shown projects in order, and the row the user has open", () => {
    const rows = describeRows([
      thread("webshop-a", 1),
      thread("ops", 2, { projectId: OPS_PROJECT.id }),
      thread("loose", 3, { projectId: null }),
      thread("webshop-b", 4),
    ]);

    expect(narrowRowsByProject(rows, null, null)).toBe(rows);
    expect(leads(narrowRowsByProject(rows, new Set([WEBSHOP_PROJECT.id]), null))).toEqual(
      leads(rows).filter((lead) => lead.startsWith("webshop")),
    );
    expect(leads(narrowRowsByProject(rows, new Set([null]), null))).toEqual(["loose"]);
    expect(leads(narrowRowsByProject(rows, new Set([null]), "ops")).toSorted()).toEqual([
      "loose",
      "ops",
    ]);
  });

  it("counts the rows not marked Done that a narrowing hides, but not the row the user has open", () => {
    const rows = describeRows([
      thread("webshop-1", 1),
      thread("webshop-2", 2),
      thread("webshop-done", 3, { done: { at: at(4), by: "user" } }),
      thread("ops", 5, { projectId: OPS_PROJECT.id }),
      thread("loose", 6, { projectId: null }),
    ]);

    expect(countHiddenRows(rows, new Set([OPS_PROJECT.id]), null)).toBe(3);
    expect(countHiddenRows(rows, new Set([WEBSHOP_PROJECT.id, null]), null)).toBe(1);
    expect(countHiddenRows(rows, new Set(["p-without-rows"]), null)).toBe(4);
    expect(countHiddenRows(rows, new Set([OPS_PROJECT.id]), "webshop-1")).toBe(2);
  });
});
