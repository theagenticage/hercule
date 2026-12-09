import { onlineManager, QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, type HerculeClient } from "@hercule/client-core";
import type { Session } from "@hercule/contract";
import { createQueryClient } from "./query-client";
import { createPendingSessionChanges } from "./pending-session-changes";
import { sessionQuery, threadAndAgentSessionsQuery } from "./queries";
import { retireAfterOrderedRead } from "./retire-after-read";

afterEach(() => {
  vi.useRealTimers();
  onlineManager.setOnline(true);
});

/** A read the test answers when it chooses. */
const hold = () => {
  let answer!: (session: Session) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<Session>((resolve, fail) => {
    answer = resolve;
    reject = fail;
  });
  return { promise, answer, reject };
};

/**
 * A client whose record reads (`session.read`) the test answers one by one, and
 * whose list answers at once. `reads` counts the record reads started.
 */
const buildClient = () => {
  const held: ReturnType<typeof hold>[] = [];
  const read = vi.fn(() => {
    const next = hold();
    held.push(next);
    return next.promise;
  });
  const client = {
    session: { read, query: () => Promise.resolve({ items: [], nextCursor: undefined }) },
  } as unknown as HerculeClient;
  return { client, held, read };
};

const session = (seenThroughAt: string) => ({ id: "s1", seenThroughAt }) as Session;

/** Returns a cache that holds the list and the record of `s1`, and the pending change over `s1`. */
const setup = async () => {
  const queryClient = createQueryClient();
  queryClient.setDefaultOptions({
    ...queryClient.getDefaultOptions(),
    queries: { ...queryClient.getDefaultOptions().queries, retryDelay: 0 },
  });
  const { client, held, read } = buildClient();
  await queryClient.fetchQuery(threadAndAgentSessionsQuery(client));
  const store = createPendingSessionChanges();
  const token = store.add(["s1"], { seenThroughAt: "mark" });
  return { queryClient, client, held, read, store, token };
};

/** Lets the promises that already settled run their continuations. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("retireAfterOrderedRead", () => {
  it("ends the change after the read that follows the one in flight, not after that one", async () => {
    const { queryClient, client, held, read, store, token } = await setup();
    void queryClient.fetchQuery(sessionQuery(client, "s1"));
    expect(read).toHaveBeenCalledTimes(1);

    const done = retireAfterOrderedRead(queryClient, store, client, ["s1"], token);
    // The read in flight began before the answer: it lands with the old session.
    held[0]!.answer(session("old"));
    await flush();
    expect(store.getSnapshot()).toHaveLength(1);
    expect(read).toHaveBeenCalledTimes(2);

    held[1]!.answer(session("rewound"));
    await done;
    expect(store.getSnapshot()).toHaveLength(0);
  });

  it("reads an entry that was idle once, and ends the change when that read lands", async () => {
    const { queryClient, client, held, read, store, token } = await setup();
    queryClient.setQueryData(sessionQuery(client, "s1").queryKey, session("old"));

    const done = retireAfterOrderedRead(queryClient, store, client, ["s1"], token);
    expect(read).toHaveBeenCalledTimes(1);
    held[0]!.answer(session("rewound"));
    await done;
    expect(store.getSnapshot()).toHaveLength(0);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("reads an entry no screen uses, which a disabled query holds", async () => {
    const { queryClient, client, held, read, store, token } = await setup();
    const unused = new QueryObserver(queryClient, {
      ...sessionQuery(client, "s1"),
      enabled: false,
    }).subscribe(() => {});

    const done = retireAfterOrderedRead(queryClient, store, client, ["s1"], token);
    expect(read).toHaveBeenCalledTimes(1);
    held[0]!.answer(session("rewound"));
    await done;
    expect(store.getSnapshot()).toHaveLength(0);
    unused();
  });

  it("does not read a record that is not in the cache", async () => {
    const { queryClient, client, read, store, token } = await setup();
    await retireAfterOrderedRead(queryClient, store, client, ["s1"], token);
    expect(read).not.toHaveBeenCalled();
    expect(store.getSnapshot()).toHaveLength(0);
  });

  it("reads again an ordered read that someone cancelled, and ends the change after that read", async () => {
    const { queryClient, client, held, read, store, token } = await setup();
    queryClient.setQueryData(sessionQuery(client, "s1").queryKey, session("old"));

    const done = retireAfterOrderedRead(queryClient, store, client, ["s1"], token);
    expect(read).toHaveBeenCalledTimes(1);
    await queryClient.cancelQueries({ queryKey: sessionQuery(client, "s1").queryKey });
    await flush();
    expect(store.getSnapshot()).toHaveLength(1);
    expect(read).toHaveBeenCalledTimes(2);

    held[1]!.answer(session("rewound"));
    await done;
    expect(store.getSnapshot()).toHaveLength(0);
  });

  it("reads again when its read is cancelled by someone else and rejects", async () => {
    const { queryClient, client, held, read, store, token } = await setup();
    queryClient.setQueryData(sessionQuery(client, "s1").queryKey, session("old"));
    const done = retireAfterOrderedRead(queryClient, store, client, ["s1"], token);
    await queryClient.cancelQueries(
      { queryKey: sessionQuery(client, "s1").queryKey },
      { revert: false },
    );
    await flush();
    expect(store.getSnapshot()).toHaveLength(1);
    expect(read).toHaveBeenCalledTimes(2);

    held[1]!.answer(session("rewound"));
    await done;
    expect(store.getSnapshot()).toHaveLength(0);
  });

  it("reads an entry whose time is in the future, as after the clock moved back", async () => {
    const { queryClient, client, held, read, store, token } = await setup();
    queryClient.setQueryData(sessionQuery(client, "s1").queryKey, session("old"), {
      updatedAt: Date.now() + 3_600_000,
    });
    const done = retireAfterOrderedRead(queryClient, store, client, ["s1"], token);
    expect(read).toHaveBeenCalledTimes(1);
    held[0]!.answer(session("rewound"));
    await done;
    expect(store.getSnapshot()).toHaveLength(0);
  });

  it("starts no read for a change that ended at the timeout, when the read in flight lands later", async () => {
    const { queryClient, client, held, read, store, token } = await setup();
    void queryClient.fetchQuery(sessionQuery(client, "s1"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const done = retireAfterOrderedRead(queryClient, store, client, ["s1"], token);
    await vi.advanceTimersByTimeAsync(15_000);
    await done;
    expect(store.getSnapshot()).toHaveLength(0);

    held[0]!.answer(session("old"));
    await vi.advanceTimersByTimeAsync(10);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("reads while the browser says it is offline, as the app's network mode allows", async () => {
    const { queryClient, client, held, read, store, token } = await setup();
    queryClient.setQueryData(sessionQuery(client, "s1").queryKey, session("old"));
    onlineManager.setOnline(false);

    const done = retireAfterOrderedRead(queryClient, store, client, ["s1"], token);
    expect(read).toHaveBeenCalledTimes(1);
    held[0]!.answer(session("rewound"));
    await done;
    expect(store.getSnapshot()).toHaveLength(0);
  });

  it("does not take a manual write of the cache for the read, when a cancel reverts to it", async () => {
    const { queryClient, client, held, read, store, token } = await setup();
    const { queryKey } = sessionQuery(client, "s1");
    queryClient.setQueryData(queryKey, session("old"));

    const done = retireAfterOrderedRead(queryClient, store, client, ["s1"], token);
    expect(read).toHaveBeenCalledTimes(1);
    // Another change writes the record by hand and cancels the read in flight.
    queryClient.setQueryData(queryKey, session("written by hand"));
    await queryClient.cancelQueries({ queryKey });
    await flush();
    expect(store.getSnapshot()).toHaveLength(1);
    expect(read).toHaveBeenCalledTimes(2);

    held[1]!.answer(session("rewound"));
    await done;
    expect(store.getSnapshot()).toHaveLength(0);
  });

  it("still runs an ordered read when the read in flight at the answer fails, for a record no screen uses", async () => {
    const { queryClient, client, held, read, store, token } = await setup();
    const { queryKey } = sessionQuery(client, "s1");
    queryClient.setQueryData(queryKey, session("old"));
    // The read in flight, begun before the answer; a live push does not read an inactive record.
    void queryClient
      .fetchQuery({ ...sessionQuery(client, "s1"), staleTime: 0 })
      .catch(() => undefined);
    expect(read).toHaveBeenCalledTimes(1);

    const done = retireAfterOrderedRead(queryClient, store, client, ["s1"], token);
    held[0]!.reject(new ApiError("not_found", "no such session"));
    await flush();
    expect(store.getSnapshot()).toHaveLength(1);
    expect(read).toHaveBeenCalledTimes(2);

    held[1]!.answer(session("rewound"));
    await done;
    expect(store.getSnapshot()).toHaveLength(0);
  });

  it("ends the change when a read fails", async () => {
    const { queryClient, client, read, store, token } = await setup();
    read.mockRejectedValue(new Error("offline"));
    queryClient.setQueryData(sessionQuery(client, "s1").queryKey, session("old"));
    await retireAfterOrderedRead(queryClient, store, client, ["s1"], token);
    expect(store.getSnapshot()).toHaveLength(0);
  });

  it("ends the change after 15 seconds without cancelling the read", async () => {
    const { queryClient, client, store, token } = await setup();
    queryClient.setQueryData(sessionQuery(client, "s1").queryKey, session("old"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const done = retireAfterOrderedRead(queryClient, store, client, ["s1"], token);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(store.getSnapshot()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(store.getSnapshot()).toHaveLength(0);
    expect(queryClient.getQueryState(sessionQuery(client, "s1").queryKey)?.fetchStatus).toBe(
      "fetching",
    );
  });
});
