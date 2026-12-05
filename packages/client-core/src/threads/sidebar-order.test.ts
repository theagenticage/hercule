/**
 * Tests the sidebar's order and the user's choices about it:
 *
 * - the tier of a row: waiting, unread, rest or working;
 * - the order: by tier, then newest first by the time that suits the tier,
 *   which never moves while an agent streams;
 * - the filters of the Show choice, which always keep the open row;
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
  describeRowAttention,
  filterRowsByShow,
  orderRowsByAttention,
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

/** Returns a timestamp `minute` minutes after 09:00. */
const at = (minute: number): string =>
  new Date(Date.parse("2026-09-10T09:00:00.000Z") + minute * 60_000).toISOString();

const ask: OpenRequest = {
  requestId: "r-1",
  itemId: "tool-1",
  decisions: ["allow", "deny"],
  kind: "command_approval",
  detail: { command: "git push" },
};

/** The fields of a session whose agent ended a turn at minute `ended`, which the user saw through minute `seen`. */
const turn = (ended: number, seen: number): Partial<Session> => ({
  lastTurnEndedAt: at(ended),
  seenThroughAt: at(seen),
});

/** Returns a Thread in no workspace, so a group of its own, created at `created` minutes. */
const thread = (id: string, created: number, over: Partial<Session> = {}): Session =>
  buildSession({
    id,
    projectId: WEBSHOP_PROJECT.id,
    createdAt: at(created),
    lastActivityAt: at(created),
    ...over,
  });

/** Returns the rows of `sessions`, in the order the presentation lists them. */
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

/** Returns the lead ids of `rows`, in order. */
const leads = (rows: readonly GroupRow[]): string[] => rows.map((row) => row.leadId);

const BUSY: Partial<Session> = { status: "busy" };

describe("describeRowAttention", () => {
  const tierOf = (sessions: readonly Session[]) =>
    describeRowAttention(describeRows(sessions)[0]!).tier;

  it("puts a row that waits on the user in the waiting tier, even when it is unread", () => {
    expect(tierOf([thread("s", 0, { openRequests: [ask], ...turn(5, 2) })])).toBe("waiting");
  });

  it("puts a row with a result the user has not seen in the unread tier", () => {
    expect(tierOf([thread("s", 0, turn(5, 2))])).toBe("unread");
  });

  it("puts a working row with an unread member in the unread tier, not the working one", () => {
    expect(tierOf([thread("lead", 0, BUSY), thread("partner", 1, turn(5, 2))].map(sameGroup))).toBe(
      "unread",
    );
  });

  it("puts a row whose agent is queued, starting or busy in the working tier", () => {
    for (const status of ["queued", "starting", "busy"] as const) {
      expect(tierOf([thread("s", 0, { status })])).toBe("working");
    }
  });

  it("puts an idle row, a read row and a row of an offline or ended session in the rest tier", () => {
    expect(tierOf([thread("s", 0)])).toBe("rest");
    expect(tierOf([thread("s", 0, turn(5, 5))])).toBe("rest");
    expect(tierOf([thread("s", 0, { status: "exited" })])).toBe("rest");
  });

  it("puts a busy row on an offline machine in the rest tier, because nothing works there now", () => {
    const row = describeRows([thread("s", 0, BUSY)], [{ ...MOSS, connectivity: "offline" }])[0]!;

    expect(row.pose).toBe("away");
    expect(describeRowAttention(row).tier).toBe("rest");
  });

  it("dates the row by the later of its start and its counted sessions' turn ends", () => {
    const quiet = describeRowAttention(describeRows([thread("s", 0, turn(3, 5))])[0]!);
    const later = describeRowAttention(describeRows([thread("s", 0, turn(8, 5))])[0]!);

    expect(quiet.recencyAt).toBe(Date.parse(at(3)));
    expect(later.recencyAt).toBe(Date.parse(at(8)));
    expect(describeRowAttention(describeRows([thread("s", 4)])[0]!).recencyAt).toBe(
      Date.parse(at(4)),
    );
  });

  it("dates the unread time by the newest turn end among the sessions that make the row unread", () => {
    const row = describeRows(
      [thread("lead", 0, turn(9, 9)), thread("a", 1, turn(5, 2)), thread("b", 2, turn(7, 2))].map(
        sameGroup,
      ),
    )[0]!;

    expect(describeRowAttention(row).unreadAt).toBe(Date.parse(at(7)));
    expect(describeRowAttention(row).recencyAt).toBe(Date.parse(at(9)));
  });

  it("has no unread time for a row that is not unread", () => {
    expect(describeRowAttention(describeRows([thread("s", 0)])[0]!).unreadAt).toBeNull();
  });

  it("counts an ended Agent session while the row is live, and leaves it out of a row with none counted", () => {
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

    expect(describeRowAttention(live)).toMatchObject({
      tier: "unread",
      recencyAt: Date.parse(at(6)),
      unreadAt: Date.parse(at(6)),
    });
    expect(describeRowAttention(gone)).toMatchObject({ tier: "rest", unreadAt: null });
    expect(describeRowAttention(gone).recencyAt).toBe(Date.parse(at(0)));
  });
});

/** Puts a session in the workspace `w-1`, so the sessions of one test form one group. */
const sameGroup = (session: Session): Session => ({ ...session, workspaceId: "w-1" });

describe("orderRowsByAttention", () => {
  it("orders waiting, then unread, then rest, then working", () => {
    const rows = describeRows([
      thread("working", 4, BUSY),
      thread("rest", 3),
      thread("unread", 2, turn(5, 1)),
      thread("waiting", 1, { openRequests: [ask] }),
    ]);

    expect(leads(orderRowsByAttention(rows))).toEqual(["waiting", "unread", "rest", "working"]);
  });

  it("orders unread rows by their newest unseen turn end, whatever else happened", () => {
    const rows = describeRows([
      thread("older", 9, turn(10, 1)),
      thread("newer", 0, turn(20, 1)),
      thread("middle", 5, turn(15, 1)),
    ]);

    expect(leads(orderRowsByAttention(rows))).toEqual(["newer", "middle", "older"]);
  });

  it("orders the other tiers by recency, from a start or from a turn end", () => {
    const rows = describeRows([
      thread("started", 10),
      thread("ended-later", 0, turn(12, 12)),
      thread("oldest", 1),
    ]);

    expect(leads(orderRowsByAttention(rows))).toEqual(["ended-later", "started", "oldest"]);
  });

  it("does not reorder rows when an agent streams, which moves only its activity time", () => {
    const sessions = [thread("a", 0), thread("b", 1), thread("c", 2)];
    const before = leads(orderRowsByAttention(describeRows(sessions)));
    const streaming = sessions.map((session) =>
      session.id === "a"
        ? { ...session, status: "busy" as const, lastActivityAt: at(60) }
        : session,
    );
    const after = leads(orderRowsByAttention(describeRows(streaming)));

    expect(before).toEqual(["c", "b", "a"]);
    expect(after).toEqual(["c", "b", "a"]);
  });

  it("breaks a tie by key, so the order never depends on the input order", () => {
    const sessions = [thread("b", 0), thread("a", 0), thread("c", 0)];
    const forward = leads(orderRowsByAttention(describeRows(sessions)));
    const backward = leads(orderRowsByAttention(describeRows(sessions.toReversed())));

    expect(forward).toEqual(backward);
    expect(forward).toEqual(
      describeRows(sessions)
        .toSorted((a, b) => (a.key < b.key ? -1 : 1))
        .map((row) => row.leadId),
    );
  });

  it("returns the rows it was given, leaving the input as it was", () => {
    const rows = describeRows([thread("a", 0), thread("b", 1, BUSY)]);
    const copy = [...rows];
    orderRowsByAttention(rows);

    expect(rows).toEqual(copy);
  });
});

describe("filterRowsByShow", () => {
  const rows = orderRowsByAttention(
    describeRows([
      thread("waiting", 1, { openRequests: [ask] }),
      thread("unread", 2, turn(5, 1)),
      thread("rest", 3),
      thread("working", 4, BUSY),
      thread("working-unread", 5, { ...BUSY, ...turn(6, 1) }),
    ]),
  );
  const keyOf = (lead: string): string => rows.find((row) => row.leadId === lead)!.key;

  it("keeps every row for all", () => {
    expect(leads(filterRowsByShow(rows, "all", null))).toEqual(leads(rows));
  });

  it("drops only working rows for hideWorking, and keeps a working row that is unread", () => {
    expect(leads(filterRowsByShow(rows, "hideWorking", null)).toSorted()).toEqual([
      "rest",
      "unread",
      "waiting",
      "working-unread",
    ]);
  });

  it("keeps only waiting and unread rows for needsMe", () => {
    expect(leads(filterRowsByShow(rows, "needsMe", null)).toSorted()).toEqual([
      "unread",
      "waiting",
      "working-unread",
    ]);
  });

  it("keeps the open row whatever the choice", () => {
    expect(leads(filterRowsByShow(rows, "hideWorking", keyOf("working")))).toContain("working");
    expect(leads(filterRowsByShow(rows, "needsMe", keyOf("rest")))).toContain("rest");
  });

  it("keeps the order of the rows it keeps", () => {
    const kept = leads(filterRowsByShow(rows, "needsMe", keyOf("rest")));

    expect(kept).toEqual(leads(rows).filter((lead) => kept.includes(lead)));
  });
});

describe("readSidebarPreferences", () => {
  it("reads each unset choice as its default", () => {
    expect(readSidebarPreferences({})).toEqual({
      grouping: "state",
      show: "all",
      workingOpen: false,
    });
  });

  it("reads the explicit values, a false workingOpen included", () => {
    const user: SettingsState["user"] = {
      "ui.sidebar.grouping": "project",
      "ui.sidebar.show": "needsMe",
      "ui.sidebar.workingOpen": true,
    };

    expect(readSidebarPreferences(user)).toEqual({
      grouping: "project",
      show: "needsMe",
      workingOpen: true,
    });
    expect(
      readSidebarPreferences({ "ui.sidebar.show": "hideWorking", "ui.sidebar.workingOpen": false }),
    ).toEqual({ grouping: "state", show: "hideWorking", workingOpen: false });
  });
});
