import { describe, expect, it } from "vitest";
import type { Session } from "@hercule/contract";
import { buildProject, buildSession } from "../threads/workspaces.testing";
import type { StartRecord } from "./start-list";
import { LINEAR, SENTRY_WORK, buildServer } from "./testing";
import {
  decideThreadServersDemand,
  describeThreadServers,
  type ThreadServersRecords,
} from "./thread-servers";

const WEBSHOP = { ...buildProject("p-shop", "webshop"), mcpServerIds: ["s-work"] };
const EMPTY = buildProject("p-empty", "empty");
const SERVERS = [SENTRY_WORK, LINEAR];

const startedWith = (ids: readonly string[], projectId: string | null = null): Session =>
  buildSession({
    id: "t-1",
    projectId,
    mcpServers: ids.map((mcpServerId) => ({ mcpServerId, name: mcpServerId, leftOut: null })),
  });

/** Returns records of a started thread with `ids` as its list, in no project, with nothing open. */
const started = (
  ids: readonly string[],
  over: Partial<ThreadServersRecords> = {},
): ThreadServersRecords => ({
  thread: { kind: "started", session: startedWith(ids) },
  project: { kind: "pending" },
  defaultIds: { kind: "read", value: [] },
  hasMcpLine: false,
  editing: false,
  ...over,
});

/** Returns records of a draft in `projectId`, with `pick` as its own list. */
const draft = (
  projectId: string | null,
  pickedIds: readonly string[] | undefined,
  over: Partial<ThreadServersRecords> = {},
): ThreadServersRecords => ({
  thread: { kind: "draft", projectId, pickedIds },
  project: projectId === null ? { kind: "pending" } : { kind: "read", value: WEBSHOP },
  defaultIds: { kind: "read", value: ["s-linear"] },
  hasMcpLine: false,
  editing: false,
  ...over,
});

describe("thread servers demand and description", () => {
  it("computes catalogue/views/start demand for started threads and drafts", () => {
    expect(decideThreadServersDemand(started([]))).toEqual({
      catalogue: false,
      views: false,
      start: false,
    });
    expect(decideThreadServersDemand(started(["s-work"]))).toEqual({
      catalogue: true,
      views: false,
      start: false,
    });
    expect(decideThreadServersDemand(started([], { hasMcpLine: true }))).toEqual({
      catalogue: true,
      views: true,
      start: false,
    });
    expect(decideThreadServersDemand(started([], { editing: true }))).toEqual({
      catalogue: true,
      views: true,
      start: true,
    });

    const deletedPick = draft("p-shop", ["s-gone"]);
    expect(decideThreadServersDemand(deletedPick).catalogue).toBe(true);
    expect(describeThreadServers(deletedPick, SERVERS).mcpServerIds).toEqual([]);

    expect(
      decideThreadServersDemand(
        draft("p-empty", undefined, { project: { kind: "read", value: EMPTY } }),
      ).catalogue,
    ).toBe(false);
    expect(decideThreadServersDemand(draft("p-shop", undefined)).catalogue).toBe(true);
    expect(decideThreadServersDemand(draft(null, undefined)).catalogue).toBe(true);
    expect(decideThreadServersDemand(draft("p-shop", [])).catalogue).toBe(false);
  });

  it("describes a started thread's servers, unknown ids, failing status, and ignores failed start records", () => {
    expect(describeThreadServers(started(["s-work", "s-linear"]), undefined)).toEqual({
      storedIds: ["s-work", "s-linear"],
      mcpServerIds: ["s-work", "s-linear"],
      row: { words: "2", failing: false },
    });
    expect(describeThreadServers(started(["s-gone", "s-work"]), SERVERS).mcpServerIds).toEqual([
      "s-gone",
      "s-work",
    ]);

    const signedOut = buildServer("s-work", "sentry", "c-work", { status: "needs-sign-in" });
    expect(describeThreadServers(started(["s-work"]), [signedOut, LINEAR]).row).toEqual({
      words: "1 needs sign-in",
      failing: true,
    });

    const failed: StartRecord<never> = { kind: "failed", message: "offline" };
    const inShop = started(["s-work"], {
      thread: { kind: "started", session: startedWith(["s-work"], "p-shop") },
      project: failed,
    });
    expect(describeThreadServers(inShop, SERVERS).mcpServerIds).toEqual(["s-work"]);
  });

  it("describes a draft's servers from project, default, explicit pick, deleted server filtering, and unread project states", () => {
    expect(describeThreadServers(draft("p-shop", undefined), SERVERS)).toMatchObject({
      storedIds: ["s-work"],
      mcpServerIds: ["s-work"],
      row: { words: "1", failing: false },
    });

    const defaultDraft = draft(null, undefined, {
      defaultIds: { kind: "read", value: ["s-gone", "s-linear"] },
    });
    expect(describeThreadServers(defaultDraft, undefined).mcpServerIds).toEqual([
      "s-gone",
      "s-linear",
    ]);
    expect(describeThreadServers(defaultDraft, SERVERS).mcpServerIds).toEqual(["s-linear"]);

    expect(describeThreadServers(draft("p-shop", []), SERVERS)).toMatchObject({
      storedIds: [],
      mcpServerIds: [],
      row: { words: "none" },
    });

    const pickedWithGone = draft("p-shop", ["s-linear", "s-gone"]);
    expect(describeThreadServers(pickedWithGone, undefined).mcpServerIds).toEqual([
      "s-linear",
      "s-gone",
    ]);
    expect(describeThreadServers(pickedWithGone, SERVERS).mcpServerIds).toEqual(["s-linear"]);

    for (const project of [
      { kind: "pending" },
      { kind: "failed", message: "offline" },
      { kind: "missing" },
    ] as const) {
      expect(
        describeThreadServers(draft("p-shop", undefined, { project }), SERVERS),
        project.kind,
      ).toMatchObject({ storedIds: [], mcpServerIds: [] });
    }
  });
});
