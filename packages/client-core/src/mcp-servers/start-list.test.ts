import { describe, expect, it } from "vitest";
import { buildProject, buildSession } from "../threads/workspaces.testing";
import {
  canResetToStart,
  decideThreadStart,
  decideThreadStartSource,
  describeStartLine,
  describeThreadStartFoot,
  listKnownServerIds,
  type StartProjectRecord,
  type StartRecord,
} from "./start-list";
import type { ThreadServersRecords } from "./thread-servers";
import { LINEAR, SENTRY_HOBBY, SENTRY_WORK, buildViews } from "./testing";

const VIEWS = buildViews([SENTRY_WORK, SENTRY_HOBBY, LINEAR]);
const WEBSHOP = { ...buildProject("p-shop", "webshop"), mcpServerIds: ["s-work"] };

describe("start-list helpers", () => {
  it("filters known server ids, checks reset eligibility, and formats start lines", () => {
    expect(listKnownServerIds(["s-linear", "s-gone", "s-work"], VIEWS)).toEqual([
      "s-linear",
      "s-work",
    ]);
    expect(listKnownServerIds(["s-gone"], VIEWS)).toEqual([]);

    const start = (mcpServerIds: string[], complete = true) => ({
      mcpServerIds,
      source: { kind: "default" } as const,
      complete,
    });
    expect(canResetToStart(start(["s-linear", "s-work"]), ["s-work"])).toBe(true);
    expect(canResetToStart(start(["s-linear", "s-work"]), ["s-work", "s-linear"])).toBe(false);
    expect(canResetToStart(start(["s-linear"], false), [])).toBe(false);

    const line = (source: Parameters<typeof describeStartLine>[0]["source"]) =>
      describeStartLine({ mcpServerIds: [], source, complete: true });
    expect(line({ kind: "project", projectName: "webshop" })).toEqual({
      line: "Starts from webshop's list. Changes are for this thread only.",
      resetLabel: "Back to webshop's list",
    });
    expect(line({ kind: "default" })).toEqual({
      line: "Starts from the default list. Changes are for this thread only.",
      resetLabel: "Back to the default list",
    });
    expect(line({ kind: "none" })).toEqual({
      line: "A thread in no project starts with no servers. Switch on what this one needs.",
      resetLabel: "Switch all off",
    });
  });

  it("decides thread start source from project, default, pending/failed/missing, empty, and incomplete lists", () => {
    const KNOWN = new Set(["s-work", "s-linear"]);
    const read = <Value>(value: Value): StartRecord<Value> => ({ kind: "read", value });
    const decide = (
      projectId: string | null,
      project: StartProjectRecord,
      defaultIds: StartRecord<readonly string[]>,
    ) => decideThreadStartSource({ projectId, project, defaultIds, knownServerIds: KNOWN });

    expect(decide("p-shop", read(WEBSHOP), { kind: "pending" })).toEqual({
      kind: "start",
      start: {
        mcpServerIds: ["s-work"],
        source: { kind: "project", projectName: "webshop" },
        complete: true,
      },
    });
    expect(decide(null, { kind: "pending" }, read(["s-linear"]))).toEqual({
      kind: "start",
      start: { mcpServerIds: ["s-linear"], source: { kind: "default" }, complete: true },
    });
    expect(decide("p-shop", { kind: "pending" }, read([]))).toEqual({ kind: "pending" });
    expect(decide("p-shop", { kind: "missing" }, read([]))).toEqual({ kind: "missing" });
    expect(decide(null, read(WEBSHOP), { kind: "failed", message: "no token" })).toEqual({
      kind: "failed",
      message: "no token",
    });
    expect(decide("p-empty", read(buildProject("p-empty", "empty")), read(["s-linear"]))).toEqual({
      kind: "start",
      start: {
        mcpServerIds: [],
        source: { kind: "project", projectName: "empty" },
        complete: true,
      },
    });
    expect(decide(null, { kind: "pending" }, read([]))).toMatchObject({
      start: { source: { kind: "none" }, complete: true },
    });
    expect(decide(null, { kind: "pending" }, read(["s-gone"]))).toMatchObject({
      start: { mcpServerIds: [], source: { kind: "none" }, complete: false },
    });
    expect(decide("p-shop", read(WEBSHOP), { kind: "failed", message: "no token" }).kind).toBe(
      "start",
    );
    expect(
      decide("p-shop", read({ ...WEBSHOP, mcpServerIds: ["s-new", "s-work"] }), {
        kind: "pending",
      }),
    ).toMatchObject({ start: { mcpServerIds: ["s-work"], complete: false } });
  });

  it("decides thread start from records and catalogue, preserving pending/failed/missing and incomplete states", () => {
    const SERVERS = [SENTRY_WORK, LINEAR];
    const inShop = (
      project: StartProjectRecord,
    ): Pick<ThreadServersRecords, "thread" | "project" | "defaultIds"> => ({
      thread: { kind: "started", session: buildSession({ id: "t-1", projectId: "p-shop" }) },
      project,
      defaultIds: { kind: "read", value: [] },
    });
    const failed: StartRecord<never> = { kind: "failed", message: "offline" };

    expect(decideThreadStart(inShop({ kind: "read", value: WEBSHOP }), undefined)).toBeUndefined();
    expect(decideThreadStart(inShop({ kind: "read", value: WEBSHOP }), SERVERS)).toEqual({
      kind: "start",
      start: {
        mcpServerIds: ["s-work"],
        source: { kind: "project", projectName: "webshop" },
        complete: true,
      },
    });
    expect(
      decideThreadStart(
        {
          thread: { kind: "draft", projectId: null, pickedIds: undefined },
          project: { kind: "pending" },
          defaultIds: { kind: "read", value: [] },
        },
        SERVERS,
      ),
    ).toEqual({
      kind: "start",
      start: { mcpServerIds: [], source: { kind: "none" }, complete: true },
    });
    expect(decideThreadStart(inShop({ kind: "pending" }), SERVERS)).toEqual({ kind: "pending" });
    expect(decideThreadStart(inShop({ kind: "missing" }), SERVERS)).toEqual({ kind: "missing" });
    expect(decideThreadStart(inShop(failed), SERVERS)).toEqual(failed);
    expect(
      decideThreadStart(
        {
          thread: { kind: "started", session: buildSession({ id: "t-1", projectId: null }) },
          project: { kind: "pending" },
          defaultIds: failed,
        },
        SERVERS,
      ),
    ).toEqual(failed);
    expect(
      decideThreadStart(
        inShop({ kind: "read", value: { ...WEBSHOP, mcpServerIds: ["s-gone", "s-work"] } }),
        SERVERS,
      ),
    ).toMatchObject({ kind: "start", start: { mcpServerIds: ["s-work"], complete: false } });
  });

  it("describes thread start foot and reset action across complete, incomplete, pending, failed, and missing states", () => {
    const start = (mcpServerIds: string[], complete = true) =>
      ({
        kind: "start",
        start: { mcpServerIds, source: { kind: "project", projectName: "webshop" }, complete },
      }) as const;

    expect(describeThreadStartFoot(start(["s-linear"]), ["s-linear"])).toEqual({
      foot: "Starts from webshop's list. Changes are for this thread only.",
      reset: null,
    });
    expect(describeThreadStartFoot(start(["s-linear"]), []).reset).toEqual({
      label: "Back to webshop's list",
    });
    expect(describeThreadStartFoot(start(["s-linear"], false), []).reset).toBeNull();
    expect(describeThreadStartFoot({ kind: "pending" }, [])).toEqual({
      foot: "Reading where this list started…",
      reset: null,
    });
    expect(describeThreadStartFoot({ kind: "failed", message: "no token" }, [])).toEqual({
      foot: "Where this list started could not be read (no token). Changes are for this thread only.",
      reset: null,
    });
    expect(describeThreadStartFoot({ kind: "missing" }, []).reset).toBeNull();
  });
});
