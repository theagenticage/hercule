import { describe, expect, it } from "vitest";
import { QueryClient, QueryObserver } from "@tanstack/query-core";
import type { Session } from "@hercule/contract";
import { buildSession } from "../threads/workspaces.testing";
import { queryKeys } from "./keys";
import { writeSessionActivity } from "./session-activity";

const EARLIER = "2026-12-12T09:00:00.000Z";
const READ_AT = "2026-12-12T09:00:03.000Z";
const LATER = "2026-12-12T09:00:05.000Z";
const LATEST = "2026-12-12T09:00:07.000Z";

const working = buildSession({ id: "working", lastActivityAt: EARLIER });
const idle = buildSession({ id: "idle", lastActivityAt: EARLIER });

describe("writeSessionActivity", () => {
  it("moves a session's last activity in every list and conversation session that holds it, leaving the others", () => {
    const queryClient = new QueryClient();
    // The desktop's lists hold every page as one array, the web app's one page.
    queryClient.setQueryData(queryKeys.sessions({ kind: ["thread"] }), [working, idle]);
    queryClient.setQueryData(queryKeys.sessions(), { items: [idle, working], nextCursor: null });
    queryClient.setQueryData(queryKeys.conversationSession("c1"), working);
    queryClient.setQueryData(queryKeys.conversationSession("c2"), null);

    writeSessionActivity(queryClient, { working: LATER });

    const lastActivity = (sessions: readonly { readonly lastActivityAt: string }[]) =>
      sessions.map((session) => session.lastActivityAt);
    expect(
      lastActivity(queryClient.getQueryData(queryKeys.sessions({ kind: ["thread"] })) ?? []),
    ).toEqual([LATER, EARLIER]);
    expect(
      lastActivity(
        queryClient.getQueryData<{ items: readonly { lastActivityAt: string }[] }>(
          queryKeys.sessions(),
        )?.items ?? [],
      ),
    ).toEqual([EARLIER, LATER]);
    expect(queryClient.getQueryData(queryKeys.conversationSession("c1"))).toEqual({
      ...working,
      lastActivityAt: LATER,
    });
    expect(queryClient.getQueryData(queryKeys.conversationSession("c2"))).toBeNull();
  });

  it("never moves a last activity back, because a read can be newer than the push", () => {
    const queryClient = new QueryClient();
    const read = [buildSession({ id: "working", lastActivityAt: LATER })];
    queryClient.setQueryData(queryKeys.sessions(), read);

    writeSessionActivity(queryClient, { working: EARLIER });

    expect(queryClient.getQueryData(queryKeys.sessions())).toBe(read);
  });

  it("leaves a list already marked out of date as it is, so its next use still reads it", async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(queryKeys.sessions(), [working]);
    await queryClient.invalidateQueries({ queryKey: queryKeys.sessions() });

    writeSessionActivity(queryClient, { working: LATER });

    const query = queryClient.getQueryCache().find({ queryKey: queryKeys.sessions() });
    expect(query?.state.isInvalidated).toBe(true);
    expect(query?.state.data).toEqual([working]);
  });
});

/**
 * Returns a client with a list a screen reads, whose reads each wait until
 * the test answers them, as a read the controller ran before a change but
 * whose answer arrives after that change's push. `cached` is what the list
 * held before; without it the screen's first read is running.
 */
const buildHeldList = (cached?: readonly Session[]) => {
  const queryClient = new QueryClient();
  const queryKey = queryKeys.sessions({ kind: ["thread"] });
  if (cached !== undefined) queryClient.setQueryData(queryKey, cached);
  const reads: Array<(sessions: readonly Session[]) => void> = [];
  new QueryObserver(queryClient, {
    queryKey,
    queryFn: () => new Promise<readonly Session[]>((resolve) => reads.push(resolve)),
    staleTime: Infinity,
    retry: false,
  }).subscribe(() => {});
  const query = queryClient.getQueryCache().find({ queryKey, exact: true })!;
  /**
   * Answers the running read with `sessions`, and returns once the cache
   * holds the answer, or once the read has failed when it was cancelled.
   */
  const answer = async (sessions: readonly Session[]): Promise<void> => {
    const read = query.promise;
    reads.at(-1)?.(sessions);
    await read?.catch(() => {});
  };
  const lastActivity = (): string | undefined =>
    queryClient.getQueryData<readonly Session[]>(queryKey)?.[0]?.lastActivityAt;
  return { queryClient, queryKey, reads, answer, lastActivity };
};

describe("writeSessionActivity while a list is being read", () => {
  const readBefore = [buildSession({ id: "working", lastActivityAt: READ_AT })];

  it.each([
    {
      case: "a cached list read again",
      start: (list: ReturnType<typeof buildHeldList>) =>
        void list.queryClient.refetchQueries({ queryKey: list.queryKey }),
      cached: [working],
    },
    { case: "a list's first read", start: () => {}, cached: undefined },
    {
      case: "a list marked out of date by an earlier push",
      start: (list: ReturnType<typeof buildHeldList>) =>
        void list.queryClient.invalidateQueries({ queryKey: list.queryKey }),
      cached: [working],
    },
  ])(
    "keeps the push's last activity when $case answers after it with an older one, reading once",
    async ({ start, cached }) => {
      const list = buildHeldList(cached);
      start(list);

      writeSessionActivity(list.queryClient, { working: LATER });
      await list.answer(readBefore);

      expect(list.lastActivity()).toBe(LATER);
      expect(list.reads).toHaveLength(1);
    },
  );

  it("keeps the latest of several pushes during one read, whatever their order", async () => {
    const list = buildHeldList();

    writeSessionActivity(list.queryClient, { working: LATEST });
    writeSessionActivity(list.queryClient, { working: LATER });
    await list.answer(readBefore);

    expect(list.lastActivity()).toBe(LATEST);
  });

  it("keeps a read's answer that is newer than the pushes during it", async () => {
    const list = buildHeldList();

    writeSessionActivity(list.queryClient, { working: LATER });
    await list.answer([buildSession({ id: "working", lastActivityAt: LATEST })]);

    expect(list.lastActivity()).toBe(LATEST);
  });

  it("puts nothing back into a cache cleared on sign-out while the read ran", async () => {
    const list = buildHeldList([working]);
    void list.queryClient.refetchQueries({ queryKey: list.queryKey });
    writeSessionActivity(list.queryClient, { working: LATER });

    list.queryClient.clear();
    await list.answer(readBefore);

    expect(list.queryClient.getQueryCache().getAll()).toEqual([]);
  });

  it("keeps the push's last activity through a cancelled read, leaving no rejection unhandled", async () => {
    const list = buildHeldList([working]);
    void list.queryClient.refetchQueries({ queryKey: list.queryKey });
    writeSessionActivity(list.queryClient, { working: LATER });

    await list.queryClient.cancelQueries({ queryKey: list.queryKey });

    expect(list.lastActivity()).toBe(LATER);
    expect(list.reads).toHaveLength(1);
  });
});
