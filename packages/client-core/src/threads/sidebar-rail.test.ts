/**
 * Tests the desktop sidebar's rail: its tiles by default and once the user
 * pinned some, a deleted project's tile, pinning and moving a tile, the count
 * of what waits on the user in each project, what a narrowing hides, and the
 * letters a project's tile shows.
 *
 * Rows are described by `prepareSessionPresentation`, the way the sidebar gets
 * them, from sessions in no workspace, so each session is a row of its own.
 */
import type { OpenRequest, RailTile, Session } from "@hercule/contract";
import { describe, expect, it } from "vitest";
import { ANTHROPIC_IDENTITY, buildProviderAccount } from "../providers.testing";
import type { GroupRow } from "./group-row";
import { prepareSessionPresentation } from "./session-presentation";
import {
  abbreviateProjectName,
  countHiddenRows,
  countRowsByProject,
  decideRailTiles,
  moveRailTile,
  toggleRailTile,
} from "./sidebar-rail";
import {
  MOSS,
  OPS_PROJECT,
  PRIMARY,
  THREAD_3F1,
  WEBSHOP,
  WEBSHOP_PROJECT,
  buildSession,
} from "./workspaces.testing";

const ask: OpenRequest = {
  requestId: "r-1",
  itemId: "tool-1",
  decisions: ["allow", "deny"],
  kind: "command_approval",
  detail: { command: "git push" },
};

const PROJECTS = [WEBSHOP_PROJECT, OPS_PROJECT];
const DONE = { at: "2026-09-10T09:00:00.000Z", by: "user" } as const;

const thread = (id: string, over: Partial<Session> = {}): Session =>
  buildSession({ id, projectId: WEBSHOP_PROJECT.id, ...over });

const describeRows = (sessions: readonly Session[]): readonly GroupRow[] =>
  prepareSessionPresentation({
    listedSessions: sessions,
    openSession: null,
    projects: PROJECTS,
    workspaces: [PRIMARY, THREAD_3F1],
    resources: [WEBSHOP],
    runners: [MOSS],
    accounts: [buildProviderAccount(ANTHROPIC_IDENTITY)],
  }).groupRows;

const project = (projectId: string | null): RailTile => ({ kind: "project", projectId });
const INBOX: RailTile = { kind: "page", page: "inbox" };
const WIKI: RailTile = { kind: "page", page: "wiki" };

describe("the sidebar's rail", () => {
  it("holds every project with a thread not marked Done, in the projects' order, then the Inbox, until the user changes it", () => {
    const rows = describeRows([
      thread("ops", { projectId: OPS_PROJECT.id }),
      thread("webshop"),
      thread("loose", { projectId: null }),
    ]);
    expect(decideRailTiles(null, PROJECTS, countRowsByProject(rows))).toEqual([
      project(WEBSHOP_PROJECT.id),
      project(OPS_PROJECT.id),
      INBOX,
    ]);

    const opsDone = describeRows([
      thread("webshop"),
      thread("ops", { projectId: OPS_PROJECT.id, done: DONE }),
    ]);
    expect(decideRailTiles(null, PROJECTS, countRowsByProject(opsDone))).toEqual([
      project(WEBSHOP_PROJECT.id),
      INBOX,
    ]);
  });

  it("keeps the user's tiles in their order, but drops a deleted project's tile", () => {
    const saved = [WIKI, project("p-deleted"), project(null), project(OPS_PROJECT.id)];
    expect(decideRailTiles(saved, PROJECTS, {})).toEqual([
      WIKI,
      project(null),
      project(OPS_PROJECT.id),
    ]);
    expect(
      decideRailTiles([], PROJECTS, countRowsByProject(describeRows([thread("webshop")]))),
    ).toEqual([]);
  });

  it("pins a tile at the end, and unpins a pinned one", () => {
    expect(toggleRailTile([INBOX], project(null))).toEqual([INBOX, project(null)]);
    expect(toggleRailTile([project(null), INBOX, WIKI], INBOX)).toEqual([project(null), WIKI]);
  });

  it("moves a dragged tile to the place of the tile it is dropped on", () => {
    const tiles = [project("a"), project("b"), project("c"), INBOX];
    expect(moveRailTile(tiles, project("a"), project("c"))).toEqual([
      project("b"),
      project("c"),
      project("a"),
      INBOX,
    ]);
    expect(moveRailTile(tiles, INBOX, project("b"))).toEqual([
      project("a"),
      INBOX,
      project("b"),
      project("c"),
    ]);
    expect(moveRailTile(tiles, project("a"), project("a"))).toBe(tiles);
    expect(moveRailTile(tiles, WIKI, project("a"))).toBe(tiles);
  });

  it("counts each project's rows not marked Done, and those that wait on the user", () => {
    const rows = describeRows([
      thread("webshop-asks", { openRequests: [ask] }),
      thread("webshop-quiet"),
      thread("ops-done", { projectId: OPS_PROJECT.id, done: DONE }),
      thread("loose-asks", { projectId: null, openRequests: [ask] }),
    ]);
    expect(countRowsByProject(rows)).toEqual({
      [`project:${WEBSHOP_PROJECT.id}`]: { live: 2, waiting: 1 },
      [`project:${OPS_PROJECT.id}`]: { live: 0, waiting: 0 },
      "project:": { live: 1, waiting: 1 },
    });
  });

  it("counts the rows not marked Done that a narrowing to some projects hides", () => {
    const counts = countRowsByProject(
      describeRows([
        thread("webshop-1"),
        thread("webshop-2"),
        thread("webshop-done", { done: DONE }),
        thread("ops", { projectId: OPS_PROJECT.id }),
        thread("loose", { projectId: null }),
      ]),
    );
    expect(countHiddenRows(counts, new Set([OPS_PROJECT.id]))).toBe(3);
    expect(countHiddenRows(counts, new Set([WEBSHOP_PROJECT.id, null]))).toBe(1);
    expect(countHiddenRows(counts, new Set(["p-without-rows"]))).toBe(4);
  });
});

describe("abbreviateProjectName", () => {
  it.each([
    ["webshop", "W"],
    ["web-shop api", "WS"],
    ["payments  platform team", "PP"],
    ["-ops-", "O"],
  ])("abbreviates %j as %j", (name, expected) => {
    expect(abbreviateProjectName(name)).toBe(expected);
  });
});
