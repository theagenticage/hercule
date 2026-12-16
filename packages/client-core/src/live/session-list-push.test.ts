import { afterEach, describe, expect, it } from "vitest";
import { QueryClient, QueryObserver } from "@tanstack/query-core";
import type { Session } from "@hercule/contract";
import type { HerculeClient } from "../client";
import { buildSession } from "../threads/workspaces.testing";
import { buildQueryKeys, queryKeys } from "./keys";
import type { LiveInvalidatePush } from "./live";
import { invalidateForSessionPush } from "./session-list-push";

const LIVE_LIST_KEY = queryKeys.sessions({ status: ["queued", "starting", "idle", "busy"] });
const SIDEBAR_KEY = queryKeys.sessions({ kind: ["thread", "agent"] });

const a = buildSession({ id: "a", status: "idle" });
const b = buildSession({ id: "b", status: "busy" });

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

/** Settles every promise callback queued so far. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Returns a query client holding the live list (`[a, b]`) and the sidebar's
 * list, each with its reads counted and answered by the test; and a client
 * whose session reads wait until the test answers them.
 */
const buildWorld = (options: { readonly shown?: boolean } = {}) => {
  const queryClient = new QueryClient();
  const listReads: Array<(sessions: readonly Session[]) => void> = [];
  const listFailures: Array<() => void> = [];
  const sidebarReads = { count: 0 };
  let hide = () => {};
  queryClient.setQueryData(LIVE_LIST_KEY, [a, b]);
  queryClient.setQueryData(SIDEBAR_KEY, [a, b]);
  if (options.shown !== false) {
    const list = new QueryObserver(queryClient, {
      queryKey: LIVE_LIST_KEY,
      queryFn: () =>
        new Promise<readonly Session[]>((resolve, reject) => {
          listReads.push(resolve);
          listFailures.push(() => reject(new Error()));
        }),
      staleTime: Infinity,
      retry: false,
    });
    hide = list.subscribe(() => {});
    stops.push(() => hide());
  }
  const sidebar = new QueryObserver(queryClient, {
    queryKey: SIDEBAR_KEY,
    queryFn: () => {
      sidebarReads.count += 1;
      return Promise.resolve([a, b]);
    },
    staleTime: Infinity,
  });
  stops.push(sidebar.subscribe(() => {}));

  const sessionReads: Array<{
    readonly id: string;
    readonly answer: (session: Session) => void;
    readonly fail: () => void;
  }> = [];
  const client = {
    session: {
      read: ({ params }: { params: { id: string } }) =>
        new Promise<Session>((resolve, reject) => {
          sessionReads.push({ id: params.id, answer: resolve, fail: () => reject(new Error()) });
        }),
    },
  } as unknown as HerculeClient;

  const push = (pushed: Partial<LiveInvalidatePush> & { readonly countsOnly?: true }) => {
    const { countsOnly, ...fields } = pushed;
    const full: LiveInvalidatePush = { ids: [], kind: "updated", derived: false, ...fields };
    invalidateForSessionPush(
      queryClient,
      client,
      buildQueryKeys("session", full.ids, countsOnly === true ? { countsOnly } : {}),
      full,
      LIVE_LIST_KEY,
    );
  };
  const listQuery = () =>
    queryClient.getQueryCache().find({ queryKey: LIVE_LIST_KEY, exact: true })!;
  return {
    queryClient,
    client,
    listReads,
    listFailures,
    sidebarReads,
    sessionReads,
    push,
    listQuery,
    hide: () => hide(),
  };
};

describe("invalidateForSessionPush", () => {
  it("reads only the one session a push names and writes it into the live list, while the other lists are read again", async () => {
    const world = buildWorld();
    world.push({ ids: ["a"] });
    await settle();

    expect(world.listReads).toHaveLength(0);
    expect(world.sessionReads.map((read) => read.id)).toEqual(["a"]);
    expect(world.sidebarReads.count).toBe(1);

    const busy = { ...a, status: "busy" as const };
    world.sessionReads[0]!.answer(busy);
    await settle();
    expect(world.queryClient.getQueryData(LIVE_LIST_KEY)).toEqual([busy, b]);
    expect(world.listQuery().state.isInvalidated).toBe(false);
  });

  it("takes a session that exited out of the live list", async () => {
    const world = buildWorld();
    world.push({ ids: ["b"] });
    world.sessionReads[0]!.answer({ ...b, status: "exited" });
    await settle();

    expect(world.queryClient.getQueryData(LIVE_LIST_KEY)).toEqual([a]);
    expect(world.listReads).toHaveLength(0);
  });

  it("reads nothing for a counts-only push, and writes its last activity into the lists", async () => {
    const world = buildWorld();
    const later = new Date(Date.parse(a.lastActivityAt) + 1000).toISOString();
    world.push({ ids: ["a"], countsOnly: true, lastActivityAt: { a: later } });
    await settle();

    expect(world.listReads).toHaveLength(0);
    expect(world.sessionReads).toHaveLength(0);
    expect(world.sidebarReads.count).toBe(0);
    expect(
      world.queryClient.getQueryData<readonly Session[]>(LIVE_LIST_KEY)?.[0]?.lastActivityAt,
    ).toBe(later);
  });

  it.each([
    ["names no session, as the first push on a subscription does", { ids: [] }],
    ["names several sessions", { ids: ["a", "b"] }],
    ["creates a session", { ids: ["c"], kind: "created" as const }],
    ["deletes a session", { ids: ["a"], kind: "deleted" as const }],
    ["names a session the list does not hold", { ids: ["c"] }],
  ])("reads the whole live list again for a push that %s", async (_, pushed) => {
    const world = buildWorld();
    world.push(pushed);
    await settle();

    expect(world.listReads).toHaveLength(1);
    expect(world.sessionReads).toHaveLength(0);
  });

  it("only marks a live list nobody shows out of date, and reads nothing", async () => {
    const world = buildWorld({ shown: false });
    world.push({ ids: ["a"] });
    await settle();

    expect(world.sessionReads).toHaveLength(0);
    expect(world.listQuery().state.isInvalidated).toBe(true);
  });

  it("reads the session once a whole-list read that was running when the push came answers, instead of the list again", async () => {
    const world = buildWorld();
    world.push({ ids: [] });
    world.push({ ids: ["a"] });
    await settle();

    expect(world.sessionReads).toHaveLength(0);
    expect(world.listReads).toHaveLength(1);
    // That read may have run before the change, so the session is read after it.
    world.listReads[0]!([a, b]);
    await settle();
    expect(world.sessionReads.map((read) => read.id)).toEqual(["a"]);
    const busy = { ...a, status: "busy" as const };
    world.sessionReads[0]!.answer(busy);
    await settle();
    expect(world.queryClient.getQueryData(LIVE_LIST_KEY)).toEqual([busy, b]);
    expect(world.listReads).toHaveLength(1);
  });

  it("reads the whole list again when a push names another session while one waits for a whole-list read", async () => {
    const world = buildWorld();
    world.push({ ids: [] });
    world.push({ ids: ["a"] });
    world.push({ ids: ["b"] });
    await settle();
    world.listReads[0]!([a, b]);
    await settle();

    expect(world.listReads).toHaveLength(2);
    expect(world.sessionReads).toHaveLength(0);
  });

  it("reads the whole list again when the whole-list read that a session read waited for fails", async () => {
    const world = buildWorld();
    world.push({ ids: [] });
    world.push({ ids: ["a"] });
    await settle();
    world.listFailures[0]!();
    await settle();

    expect(world.sessionReads).toHaveLength(0);
    expect(world.listReads).toHaveLength(2);
  });

  it("reads the whole list when the session read fails", async () => {
    const world = buildWorld();
    world.push({ ids: ["a"] });
    world.sessionReads[0]!.fail();
    await settle();

    expect(world.listReads).toHaveLength(1);
  });

  it("reads the whole list when the list's data was written while the session was read, because either may be newer", async () => {
    const world = buildWorld();
    world.push({ ids: ["a"] });
    world.queryClient.setQueryData(LIVE_LIST_KEY, [a]);
    world.sessionReads[0]!.answer({ ...a, status: "busy" });
    await settle();

    expect(world.listReads).toHaveLength(1);
  });

  it.each([
    ["the same session", "a"],
    ["another session", "b"],
  ])(
    "writes the answer, and keeps the later last activity, when a counts-only push about %s comes during the read",
    async (_, countedId) => {
      const world = buildWorld();
      const later = new Date(Date.parse(a.lastActivityAt) + 60_000).toISOString();
      world.push({ ids: ["a"] });
      world.push({ ids: [countedId], countsOnly: true, lastActivityAt: { [countedId]: later } });
      const busy = { ...a, status: "busy" as const };
      world.sessionReads[0]!.answer(busy);
      await settle();

      const [heldA, heldB] = world.queryClient.getQueryData<readonly Session[]>(LIVE_LIST_KEY)!;
      expect(heldA).toEqual(countedId === "a" ? { ...busy, lastActivityAt: later } : busy);
      expect(heldB).toEqual(countedId === "b" ? { ...b, lastActivityAt: later } : b);
      expect(world.listReads).toHaveLength(0);
    },
  );

  it("lands a turn's start and end amid counts-only pushes every second, without reading the whole list", async () => {
    const world = buildWorld();
    const at = (seconds: number) =>
      new Date(Date.parse(a.lastActivityAt) + seconds * 1000).toISOString();
    world.push({ ids: ["a"] });
    world.push({ ids: ["a", "b"], countsOnly: true, lastActivityAt: { a: at(1), b: at(1) } });
    // The turn ends before the read of its start answers.
    world.push({ ids: ["a"] });
    world.push({ ids: ["b"], countsOnly: true, lastActivityAt: { b: at(2) } });
    world.sessionReads[0]!.answer({ ...a, status: "busy", lastActivityAt: at(0) });
    await settle();
    world.push({ ids: ["a", "b"], countsOnly: true, lastActivityAt: { a: at(3), b: at(3) } });
    expect(world.sessionReads).toHaveLength(2);
    world.sessionReads[1]!.answer({ ...a, status: "idle", lastActivityAt: at(2) });
    await settle();

    expect(world.queryClient.getQueryData(LIVE_LIST_KEY)).toEqual([
      { ...a, status: "idle", lastActivityAt: at(3) },
      { ...b, lastActivityAt: at(3) },
    ]);
    expect(world.listReads).toHaveLength(0);
  });

  it("writes the answer when the activity a counts-only push carried is written again after the whole-list read it waited for", async () => {
    const world = buildWorld();
    const later = new Date(Date.parse(b.lastActivityAt) + 60_000).toISOString();
    world.push({ ids: [] });
    world.push({ ids: ["a"] });
    world.push({ ids: ["b"], countsOnly: true, lastActivityAt: { b: later } });
    world.listReads[0]!([a, b]);
    await settle();
    const busy = { ...a, status: "busy" as const };
    world.sessionReads[0]!.answer(busy);
    await settle();

    expect(world.queryClient.getQueryData(LIVE_LIST_KEY)).toEqual([
      busy,
      { ...b, lastActivityAt: later },
    ]);
    expect(world.listReads).toHaveLength(1);
  });

  it("drops the answer when a whole-list read started after the push is running", async () => {
    const world = buildWorld();
    world.push({ ids: ["a"] });
    void world.listQuery().fetch();
    world.sessionReads[0]!.answer({ ...a, status: "busy" });
    await settle();

    expect(world.queryClient.getQueryData(LIVE_LIST_KEY)).toEqual([a, b]);
    expect(world.listReads).toHaveLength(1);
    world.listReads[0]!([a, b]);
    await settle();
    expect(world.queryClient.getQueryData(LIVE_LIST_KEY)).toEqual([a, b]);
    expect(world.listReads).toHaveLength(1);
  });

  it("leaves a list marked out of date during the session read out of date, so its next use still reads it", async () => {
    const world = buildWorld();
    world.push({ ids: ["a"] });
    // The window is hidden, and a push about every session marks the list out of date.
    world.hide();
    world.push({ ids: [] });
    world.sessionReads[0]!.answer({ ...a, status: "busy" });
    await settle();

    expect(world.listQuery().state.isInvalidated).toBe(true);
    expect(world.queryClient.getQueryData(LIVE_LIST_KEY)).toEqual([a, b]);
    expect(world.listReads).toHaveLength(0);
  });

  it("reads the session once more when a push names it again during its read", async () => {
    const world = buildWorld();
    world.push({ ids: ["a"] });
    world.push({ ids: ["a"] });
    expect(world.sessionReads).toHaveLength(1);

    world.sessionReads[0]!.answer({ ...a, status: "busy" });
    await settle();
    expect(world.sessionReads).toHaveLength(2);
    expect(world.queryClient.getQueryData(LIVE_LIST_KEY)).toEqual([a, b]);

    world.sessionReads[1]!.answer({ ...a, status: "idle", title: "Renamed" });
    await settle();
    expect(world.queryClient.getQueryData(LIVE_LIST_KEY)).toEqual([{ ...a, title: "Renamed" }, b]);
    expect(world.listReads).toHaveLength(0);
  });

  it("forgets a session read that never answered once a reconnect read the whole list, so the next push about that session reads it", async () => {
    const world = buildWorld();
    world.push({ ids: ["a"] });
    // The read hangs. The connection drops and comes back: the controller's
    // first push names no session, and the whole list is read again.
    world.push({ ids: [] });
    await settle();
    world.listReads[0]!([a, b]);
    await settle();

    const busy = { ...a, status: "busy" as const };
    world.push({ ids: ["a"] });
    expect(world.sessionReads.map((read) => read.id)).toEqual(["a", "a"]);
    world.sessionReads[1]!.answer(busy);
    await settle();
    expect(world.queryClient.getQueryData(LIVE_LIST_KEY)).toEqual([busy, b]);

    // The hung read answers at last, with what it read before the reconnect.
    world.sessionReads[0]!.answer(a);
    await settle();
    expect(world.queryClient.getQueryData(LIVE_LIST_KEY)).toEqual([busy, b]);
    expect(world.listReads).toHaveLength(1);
  });

  it.each([
    ["the same rows", () => [a, b]],
    ["only a later last activity", () => [{ ...a, lastActivityAt: "2099-01-01T00:00:00.000Z" }, b]],
    ["another status", () => [{ ...a, status: "busy" as const }, b]],
  ])(
    "forgets a session read that never answered once the whole list was read without a push, answering %s, so the next push about that session reads it",
    async (_, answer) => {
      const world = buildWorld();
      world.push({ ids: ["a"] });
      // The read hangs, and the list is read whole on its own, as when Fleet is opened again.
      void world.listQuery().fetch();
      world.listReads[0]!(answer());
      await settle();

      world.push({ ids: ["a"] });
      expect(world.sessionReads.map((read) => read.id)).toEqual(["a", "a"]);
      const busy = { ...a, status: "busy" as const, lastActivityAt: "2099-01-02T00:00:00.000Z" };
      world.sessionReads[1]!.answer(busy);
      await settle();
      expect(world.queryClient.getQueryData<readonly Session[]>(LIVE_LIST_KEY)?.[0]).toEqual(busy);
      expect(world.listReads).toHaveLength(1);
    },
  );

  it("still forgets a session read that never answered when a counts-only push comes after the whole list was read without a push", async () => {
    const world = buildWorld();
    const later = new Date(Date.parse(a.lastActivityAt) + 60_000).toISOString();
    world.push({ ids: ["a"] });
    void world.listQuery().fetch();
    world.listReads[0]!([a, b]);
    await settle();
    world.push({ ids: ["a"], countsOnly: true, lastActivityAt: { a: later } });

    world.push({ ids: ["a"] });
    expect(world.sessionReads.map((read) => read.id)).toEqual(["a", "a"]);
  });

  it("forgets a session read that never answered once a push reads the whole list, so a push about that session during that read reads it after", async () => {
    const world = buildWorld();
    world.push({ ids: ["a"] });
    world.push({ ids: [] });
    world.push({ ids: ["a"] });
    await settle();
    world.listReads[0]!([a, b]);
    await settle();

    expect(world.sessionReads.map((read) => read.id)).toEqual(["a", "a"]);
    expect(world.listReads).toHaveLength(1);
  });

  it("reads the whole list when a push names another session during a session read", async () => {
    const world = buildWorld();
    world.push({ ids: ["a"] });
    world.push({ ids: ["b"] });
    await settle();

    expect(world.sessionReads.map((read) => read.id)).toEqual(["a"]);
    expect(world.listReads).toHaveLength(1);
  });

  it("does not create the list again when it left the cache during the read, as on sign-out", async () => {
    const world = buildWorld();
    world.push({ ids: ["a"] });
    world.queryClient.clear();
    world.sessionReads[0]!.answer({ ...a, status: "busy" });
    await settle();

    expect(world.queryClient.getQueryCache().find({ queryKey: LIVE_LIST_KEY })).toBeUndefined();
  });

  it("does not write into a new list made under the same key during the read, as after signing in again", async () => {
    const world = buildWorld();
    world.push({ ids: ["a"] });
    world.queryClient.clear();
    world.queryClient.setQueryData(LIVE_LIST_KEY, [a, b]);
    world.sessionReads[0]!.answer({ ...a, status: "busy" });
    await settle();

    expect(world.queryClient.getQueryData(LIVE_LIST_KEY)).toEqual([a, b]);
  });
});
