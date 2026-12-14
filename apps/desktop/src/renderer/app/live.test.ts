/**
 * Tests `useSubagentsLive`: it holds the `subagent` topic only while it has a
 * thread, and its pushes read the thread's subagent list again. The
 * controller's first push on the subscription names no session, so a list
 * cached before the topic was held does not stay out of date.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { keepPreviousData, QueryClient, QueryObserver } from "@tanstack/react-query";
import { buildQueryKeys, queryKeys, type HerculeClient, type Live } from "@hercule/client-core";
import { entityQuery } from "./queries";
import {
  invalidateForPush,
  listenForInboxPushes,
  SHARED_READ_WINDOW_MS,
  useSubagentsLive,
  type InboxPushChange,
} from "./live";

/** What a subscription to a topic like `subagent` is called with on each push. */
type InvalidateHandler = (keys: ReadonlyArray<ReadonlyArray<unknown>>) => void;

/** The query observers the current test made, removed after it. */
const observers: Array<() => void> = [];

afterEach(() => {
  for (const unsubscribe of observers.splice(0)) unsubscribe();
});

/**
 * Returns a live connection that records its subscriptions, with a way to
 * push an invalidation to them. Only `subscribe` is used by the hook.
 */
const buildFakeLive = () => {
  const handlers = new Map<string, InvalidateHandler>();
  const live = {
    subscribe: (topic: string, handler: InvalidateHandler) => {
      handlers.set(topic, handler);
      return () => handlers.delete(topic);
    },
  } as unknown as Live;
  return { live, handlers };
};

/**
 * Returns a query cache holding the subagent list of the session `s-1`, read
 * before, with a screen reading it so an invalidation reads it again. Also
 * returns how many times the list was read since.
 */
const buildCachedSubagents = () => {
  const queryClient = new QueryClient();
  const queryKey = queryKeys.subagents("s-1");
  queryClient.setQueryData(queryKey, []);
  const reads = { count: 0 };
  const observer = new QueryObserver(queryClient, {
    queryKey,
    queryFn: () => {
      reads.count += 1;
      return Promise.resolve([]);
    },
    staleTime: Infinity,
  });
  observers.push(observer.subscribe(() => {}));
  return { queryClient, reads };
};

describe("useSubagentsLive", () => {
  it("subscribes to the subagent topic, and reads the thread's cached list again on each push", async () => {
    const { live, handlers } = buildFakeLive();
    const { queryClient, reads } = buildCachedSubagents();

    const { unmount } = renderHook(() => {
      useSubagentsLive(live, queryClient, "s-1");
    });

    expect([...handlers.keys()]).toEqual(["subagent"]);
    expect(reads.count).toBe(0);

    // The controller's first push names no session, and reads the list again.
    handlers.get("subagent")?.(buildQueryKeys("subagent", []));
    await waitFor(() => {
      expect(reads.count).toBe(1);
    });

    // A push naming the thread reads its list again.
    handlers.get("subagent")?.([queryKeys.subagents("s-1")]);
    await waitFor(() => {
      expect(reads.count).toBe(2);
    });

    unmount();
    expect(handlers.size).toBe(0);
  });

  it("holds no topic and reads nothing while it has no thread", () => {
    const { live, handlers } = buildFakeLive();
    const { queryClient, reads } = buildCachedSubagents();

    renderHook(() => {
      useSubagentsLive(live, queryClient, null);
    });

    expect(handlers.size).toBe(0);
    expect(reads.count).toBe(0);
  });
});

describe("invalidateForPush for the shared reads, while a read is out", () => {
  const push = { ids: ["e-1"], kind: "updated", derived: false } as const;

  afterEach(() => {
    vi.useRealTimers();
  });

  /**
   * Returns the entity pane's read of `e-1`, with a screen reading it, over a
   * client whose every read waits until the test answers it. A read answers
   * with the version the controller had when it started. `isShown` false is
   * a pane the user cannot see: its read is disabled.
   */
  const buildHeldEntityRead = (isShown = true) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const queryClient = new QueryClient();
    const controller = { version: 0 };
    const reads: Array<{ readonly startedAt: number; readonly answer: () => void }> = [];
    const client = {
      externalEntity: {
        read: () =>
          new Promise((resolve) => {
            const startedAt = controller.version;
            reads.push({ startedAt, answer: () => resolve({ version: startedAt }) });
          }),
      },
    } as unknown as HerculeClient;
    const options = { ...entityQuery(client, "e-1"), placeholderData: keepPreviousData };
    const observer = new QueryObserver(queryClient, { ...options, enabled: isShown });
    /** Shows the pane: its read is enabled. */
    const show = () => {
      observer.setOptions({ ...options, enabled: true });
    };
    observers.push(observer.subscribe(() => {}));
    /** Commits a change at the controller and delivers its push, then lets its window end. */
    const change = async (): Promise<void> => {
      controller.version += 1;
      invalidateForPush(
        queryClient,
        "externalEntity",
        buildQueryKeys("externalEntity", ["e-1"]),
        push,
      );
      await vi.advanceTimersByTimeAsync(SHARED_READ_WINDOW_MS);
    };
    /** Answers read number `index` (from 0) and lets what follows it start. */
    const answer = async (index: number): Promise<void> => {
      reads[index]?.answer();
      await vi.advanceTimersByTimeAsync(0);
    };
    const drawn = () =>
      (observer.getCurrentResult().data as { version: number } | undefined)?.version;
    return { queryClient, reads, change, answer, drawn, show };
  };

  it("reads again after a first read that was out when the push came, so the pane draws the change", async () => {
    const { reads, change, answer, drawn } = buildHeldEntityRead();
    await vi.advanceTimersByTimeAsync(0);
    expect(reads.map((read) => read.startedAt)).toEqual([0]);

    await change();
    await answer(0);

    expect(reads.map((read) => read.startedAt)).toEqual([0, 1]);
    await answer(1);
    expect(drawn()).toBe(1);
  });

  it("ends a burst of pushes during a read with one more read, which starts after the last push", async () => {
    const { reads, change, answer, drawn } = buildHeldEntityRead();
    await vi.advanceTimersByTimeAsync(0);
    await answer(0);

    await change();
    await change();
    await change();
    await answer(1);
    await change();
    await answer(2);
    await answer(3);

    expect(reads.map((read) => read.startedAt)).toEqual([0, 1, 3, 4]);
    expect(drawn()).toBe(4);
  });

  it("reads nothing for a pane that is not shown, and reads it once when it shows", async () => {
    const { queryClient, reads, change, show } = buildHeldEntityRead(false);

    await change();
    await change();
    expect(queryClient.isFetching()).toBe(0);
    expect(reads).toEqual([]);

    show();
    await vi.advanceTimersByTimeAsync(0);
    expect(reads.map((read) => read.startedAt)).toEqual([2]);
  });
});

/** Waits longer than the window in which pushes that name a shared read are gathered. */
const waitPastPushWindow = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 120));

describe("invalidateForPush for pushes of one change on several topics", () => {
  const push = { ids: ["e-1"], kind: "updated", derived: false } as const;

  /** Returns a client whose Inbox page, outline, count and entity reads are counted by key. */
  const buildCountedInboxReads = async () => {
    const queryClient = new QueryClient();
    const reads = new Map<string, number>();
    const keys = [
      queryKeys.inbox({ list: "all" }),
      queryKeys.inboxOutline(),
      queryKeys.inboxCount(),
      queryKeys.externalEntity("e-1"),
    ];
    for (const queryKey of keys) {
      const observer = new QueryObserver(queryClient, {
        queryKey,
        queryFn: () => {
          const name = JSON.stringify(queryKey);
          reads.set(name, (reads.get(name) ?? 0) + 1);
          return Promise.resolve(null);
        },
      });
      observers.push(observer.subscribe(() => {}));
    }
    await waitPastPushWindow();
    reads.clear();
    return { queryClient, reads };
  };

  it("reads each key once for the pushes of five topics that arrive together, as a reload's first pushes do", async () => {
    const { queryClient, reads } = await buildCountedInboxReads();
    let visitPushes = 0;
    listenForInboxPushes(queryClient, () => {
      visitPushes += 1;
    });

    for (const topic of ["signal", "task", "connection", "plugin", "externalEntity"] as const) {
      invalidateForPush(queryClient, topic, buildQueryKeys(topic, []), {
        ids: [],
        kind: "updated",
        derived: false,
      });
    }
    await waitPastPushWindow();

    expect([...reads.values()]).toEqual([1, 1, 1, 1]);
    expect(visitPushes).toBe(1);
  });

  it("reads each key once for a signal push followed by an externalEntity push", async () => {
    const { queryClient, reads } = await buildCountedInboxReads();

    invalidateForPush(queryClient, "signal", buildQueryKeys("signal", ["s-1"]), push);
    invalidateForPush(
      queryClient,
      "externalEntity",
      buildQueryKeys("externalEntity", ["e-1"]),
      push,
    );
    await waitPastPushWindow();

    expect([...reads.values()]).toEqual([1, 1, 1, 1]);
  });

  it("reads again for a push that arrives after the window, which may report a later change", async () => {
    const { queryClient, reads } = await buildCountedInboxReads();

    invalidateForPush(queryClient, "signal", buildQueryKeys("signal", ["s-1"]), push);
    await waitPastPushWindow();
    invalidateForPush(
      queryClient,
      "externalEntity",
      buildQueryKeys("externalEntity", ["e-1"]),
      push,
    );
    await waitPastPushWindow();

    expect([...reads.values()]).toEqual([2, 2, 2, 2]);
  });
});

describe("listenForInboxPushes", () => {
  const push = { ids: ["e-1"], kind: "updated", derived: false } as const;

  it("calls the listener once for the pushes that name the Inbox's keys, however many keys and topics", async () => {
    const queryClient = new QueryClient();
    let calls = 0;
    const stop = listenForInboxPushes(queryClient, () => {
      calls += 1;
    });

    invalidateForPush(
      queryClient,
      "externalEntity",
      [queryKeys.inbox(), queryKeys.inboxOutline(), queryKeys.inboxCount()],
      push,
    );
    invalidateForPush(queryClient, "signal", [queryKeys.inbox()], push);
    await waitPastPushWindow();

    expect(calls).toBe(1);
    stop();
  });

  it("ignores a push that names no Inbox key, and another client's push", async () => {
    const queryClient = new QueryClient();
    let calls = 0;
    const stop = listenForInboxPushes(queryClient, () => {
      calls += 1;
    });

    invalidateForPush(queryClient, "task", [queryKeys.tasks()], push);
    invalidateForPush(new QueryClient(), "externalEntity", [queryKeys.inbox()], push);
    await waitPastPushWindow();

    expect(calls).toBe(0);
    stop();
  });

  it("stops calling the listener once it is stopped", async () => {
    const queryClient = new QueryClient();
    let calls = 0;
    listenForInboxPushes(queryClient, () => {
      calls += 1;
    })();

    invalidateForPush(queryClient, "externalEntity", [queryKeys.inbox()], push);
    await waitPastPushWindow();

    expect(calls).toBe(0);
  });
});
describe("listenForInboxPushes with derived task pushes", () => {
  const derived = { ids: ["t-1", "t-2"], kind: "updated", derived: true } as const;
  const keysOf = (push: { readonly ids: readonly string[]; readonly derived: boolean }) =>
    buildQueryKeys("task", push.ids, { derived: push.derived ? true : undefined });

  it("names the Tasks of the derived pushes of one window, once", async () => {
    const queryClient = new QueryClient();
    const changes: InboxPushChange[] = [];
    const stop = listenForInboxPushes(queryClient, (change) => {
      changes.push(change);
    });

    invalidateForPush(queryClient, "task", keysOf(derived), derived);
    const later = { ids: ["t-3"], kind: "updated", derived: true } as const;
    invalidateForPush(queryClient, "task", keysOf(later), later);
    await waitPastPushWindow();
    stop();

    expect(changes).toEqual([{ kind: "tasks", taskIds: ["t-1", "t-2", "t-3"] }]);
  });

  it("says the whole Inbox changed when a push in the same window named its keys", async () => {
    const queryClient = new QueryClient();
    const changes: InboxPushChange[] = [];
    const stop = listenForInboxPushes(queryClient, (change) => {
      changes.push(change);
    });

    invalidateForPush(queryClient, "task", keysOf(derived), derived);
    const plain = { ids: ["t-1"], kind: "updated", derived: false } as const;
    invalidateForPush(queryClient, "task", keysOf(plain), plain);
    await waitPastPushWindow();
    stop();

    expect(changes).toEqual([{ kind: "inbox" }]);
  });
});

describe("invalidateForPush for a counts-only session push", () => {
  it("moves the named threads' last activity in the sidebar's list without reading the list again", async () => {
    const queryClient = new QueryClient();
    const queryKey = queryKeys.sessions({ kind: ["thread", "agent"] });
    const before = "2026-12-12T09:00:00.000Z";
    const after = "2026-12-12T09:00:01.000Z";
    queryClient.setQueryData(queryKey, [
      { id: "working", lastActivityAt: before },
      { id: "idle", lastActivityAt: before },
    ]);
    const reads = { count: 0 };
    const observer = new QueryObserver(queryClient, {
      queryKey,
      queryFn: () => {
        reads.count += 1;
        return Promise.resolve([]);
      },
      staleTime: Infinity,
    });
    observers.push(observer.subscribe(() => {}));

    const push = {
      ids: ["working"],
      kind: "updated",
      derived: false,
      lastActivityAt: { working: after },
    } as const;
    invalidateForPush(
      queryClient,
      "session",
      buildQueryKeys("session", push.ids, { countsOnly: true }),
      push,
    );
    await waitPastPushWindow();

    expect(queryClient.getQueryData(queryKey)).toEqual([
      { id: "working", lastActivityAt: after },
      { id: "idle", lastActivityAt: before },
    ]);
    expect(reads.count).toBe(0);
  });
});
