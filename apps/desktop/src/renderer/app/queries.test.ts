/**
 * Tests `storeNewestMessages` and `storeSentMessage`: a fresh newest page,
 * or a message just sent, stored in the pages a Conversation holds, also
 * while an earlier page is being read, and never once the pages are gone.
 * Tests `removeQueryOnceUnobserved`, which drops those pages, and that
 * `ensureShellData` keeps every read it loads. Tests `readSenders`, which
 * reads only the senders the shell's session lists do not hold. Tests
 * `readSkillsIfStale`, which reads the composer's skills again only when the
 * ones held are old. Tests that `setupQuery` is kept for the life of the
 * window, so the entry guard never waits for a second read. Tests that
 * `transcriptQuery` reads the whole transcript when the cache holds none,
 * merges only the rows after the ones held when it holds some, replaces them
 * when the controller's log was replaced, takes the whole transcript from a
 * controller that ignores `after`, and does not retry a read from held rows;
 * that a first open of a long transcript stores its latest whole turns
 * first and marks them until the older rows are read;
 * that `forgetGoneThread` reads the session before it deletes the copy; that
 * `showThreadCopy` starts the read the copy needs. Tests that the sidebar's session
 * read asks for the Threads and Agent sessions of the last 14 days under a
 * key that does not change while the app runs, and that `threadsQuery` keeps
 * the Threads of it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { InfiniteQueryObserver, QueryClient, QueryObserver } from "@tanstack/react-query";
import {
  createClient,
  flattenMessagePages,
  type HerculeClient,
  queryKeys,
  type MessagePage,
  type MessagePages,
  isNotFound,
} from "@hercule/client-core";
import type { TranscriptRow } from "@hercule/contract";
import { createApiStub } from "@hercule/client-core/testing";
import { buildSession } from "@hercule/client-core/threads/testing";
import {
  ensureShellData,
  forgetGoneThread,
  previewSkillsQuery,
  readSenders,
  readSkillsIfStale,
  removeQueryOnceUnobserved,
  reviewCommentsQuery,
  showThreadCopy,
  setupQuery,
  storeNewestMessages,
  storeSentMessage,
  liveAgentSessionsQuery,
  threadAndAgentSessionsQuery,
  threadsQuery,
  readTranscriptExtent,
  transcriptQuery,
} from "./queries";
import { answerTranscriptRead, buildLongThread, readTranscriptReads } from "./testing-transcript";
import type { ThreadCopies } from "./thread-copies";
import {
  buildErrorBody,
  buildFixtureAssistant,
  buildFixtureMessage,
  buildSidebarHandlers,
  CONTROLLER_URL,
  holdAnswer,
  SIDEBAR_FIXTURE,
  THREAD_FIXTURES,
} from "./testing";

const ADA = buildFixtureAssistant({
  id: "01a06d02-a000-7000-8000-000000000005",
  name: "Ada",
  mainConversationId: "01a06d02-c000-7000-8000-000000000005",
});

const KEY = queryKeys.conversationMessages(ADA.mainConversationId);

/** Returns the page holding the messages from `from` to `to`, newest first. */
const buildPage = (
  { from, to }: { readonly from: number; readonly to: number },
  nextCursor?: string,
): MessagePage => ({
  items: Array.from({ length: to - from + 1 }, (_, index) =>
    buildFixtureMessage(ADA, { position: to - index, text: `Message ${String(to - index)}` }),
  ),
  ...(nextCursor === undefined ? {} : { nextCursor }),
});

/** Returns the positions of the messages `queryClient` holds for Ada, oldest first. */
const readHeldPositions = (queryClient: QueryClient): number[] =>
  flattenMessagePages(queryClient.getQueryData<MessagePages>(KEY)?.pages ?? []).map(
    (message) => message.position,
  );

/** Returns a query client holding Ada's messages 1 to 4, in two pages. */
const holdFourMessages = (): QueryClient => {
  const queryClient = new QueryClient();
  queryClient.setQueryData<MessagePages>(KEY, {
    pages: [buildPage({ from: 3, to: 4 }, "3"), buildPage({ from: 1, to: 2 })],
    pageParams: [undefined, "3"],
  });
  return queryClient;
};

/**
 * Returns a client whose controller answers a read of Ada's messages with
 * `newest`, and records how many reads it was asked for.
 */
const answerNewestPage = (newest: MessagePage) => {
  const reads: string[] = [];
  const { fetch } = createApiStub({
    [`GET /api/v1/conversations/${ADA.mainConversationId}/messages`]: (call) => {
      reads.push(call.search);
      return { body: newest };
    },
  });
  return { client: createClient({ baseUrl: CONTROLLER_URL, fetch }), reads };
};

describe("storeNewestMessages and storeSentMessage", () => {
  it("merges newest pages, ignores empty cache, and preserves merge when an earlier page resolves later", async () => {
    const empty = new QueryClient();
    await storeNewestMessages(empty, ADA.mainConversationId, buildPage({ from: 4, to: 5 }, "4"));
    expect(empty.getQueryCache().find({ queryKey: KEY })).toBeUndefined();

    const queryClient = new QueryClient();
    let answerEarlier: (page: MessagePage) => void = () => {};
    const queryFn = ({ pageParam }: { pageParam: string | undefined }) =>
      pageParam === undefined
        ? Promise.resolve(buildPage({ from: 3, to: 4 }, "3"))
        : new Promise<MessagePage>((resolve) => {
            answerEarlier = resolve;
          });
    const observer = new InfiniteQueryObserver(queryClient, {
      queryKey: KEY,
      queryFn,
      initialPageParam: undefined as string | undefined,
      getNextPageParam: (page: MessagePage) => page.nextCursor,
    });
    await observer.refetch();
    const earlier = observer.fetchNextPage();

    const stored = storeNewestMessages(
      queryClient,
      ADA.mainConversationId,
      buildPage({ from: 4, to: 5 }, "4"),
    );
    expect(readHeldPositions(queryClient)).toEqual([3, 4, 5]);
    answerEarlier(buildPage({ from: 1, to: 2 }));
    await earlier;
    await stored;
    expect(readHeldPositions(queryClient)).toEqual([1, 2, 3, 4, 5]);
  });

  it("merges contiguous sent messages without fetching, fetches on gap, and no-ops when cache is empty", async () => {
    const empty = new QueryClient();
    const emptyStub = answerNewestPage(buildPage({ from: 5, to: 5 }));
    await storeSentMessage(
      empty,
      emptyStub.client,
      ADA.mainConversationId,
      buildFixtureMessage(ADA, { position: 5, text: "Message 5" }),
    );
    expect(empty.getQueryCache().find({ queryKey: KEY })).toBeUndefined();
    expect(emptyStub.reads).toEqual([]);

    const contiguous = holdFourMessages();
    const contiguousStub = answerNewestPage(buildPage({ from: 5, to: 5 }));
    await storeSentMessage(
      contiguous,
      contiguousStub.client,
      ADA.mainConversationId,
      buildFixtureMessage(ADA, { position: 5, text: "Message 5" }),
    );
    expect(readHeldPositions(contiguous)).toEqual([1, 2, 3, 4, 5]);
    expect(contiguousStub.reads).toEqual([]);

    const gapped = holdFourMessages();
    const gappedStub = answerNewestPage(buildPage({ from: 4, to: 7 }, "4"));
    await storeSentMessage(
      gapped,
      gappedStub.client,
      ADA.mainConversationId,
      buildFixtureMessage(ADA, { position: 7, text: "Message 7" }),
    );
    expect(readHeldPositions(gapped)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(gappedStub.reads).toHaveLength(1);
  });
});

describe("removeQueryOnceUnobserved", () => {
  it("removes unobserved queries after commit, and keeps them if re-subscribed first", async () => {
    vi.useFakeTimers();
    try {
      const removed = holdFourMessages();
      removeQueryOnceUnobserved(removed, KEY);
      expect(readHeldPositions(removed)).toEqual([1, 2, 3, 4]);
      await vi.advanceTimersByTimeAsync(0);
      expect(removed.getQueryCache().find({ queryKey: KEY })).toBeUndefined();

      const kept = holdFourMessages();
      removeQueryOnceUnobserved(kept, KEY);
      const unsubscribe = new QueryObserver(kept, { queryKey: KEY, enabled: false }).subscribe(
        () => {},
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(readHeldPositions(kept)).toEqual([1, 2, 3, 4]);
      unsubscribe();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("ensureShellData", () => {
  it("keeps every read it loads for the life of the window", async () => {
    const { fetch } = createApiStub(buildSidebarHandlers(SIDEBAR_FIXTURE));
    const queryClient = new QueryClient();

    await ensureShellData(queryClient, createClient({ baseUrl: CONTROLLER_URL, fetch }));

    const kept = queryClient
      .getQueryCache()
      .getAll()
      .map((query) => [JSON.stringify(query.queryKey), query.gcTime]);
    expect(kept.length).toBeGreaterThan(0);
    expect(kept).toEqual(kept.map(([key]) => [key, Infinity]));
  });
});

describe("session list queries", () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const NOW = new Date("2026-10-23T12:00:00.000Z");

  afterEach(() => {
    vi.useRealTimers();
  });

  it("queries non-archived threads/agents with a per-client 14-day cutoff and narrows threadsQuery from cache", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    const { fetch, calls } = createApiStub({ "GET /api/v1/sessions": { body: { items: [] } } });
    const client = createClient({ baseUrl: CONTROLLER_URL, fetch });
    const queryClient = new QueryClient();

    await queryClient.fetchQuery(threadAndAgentSessionsQuery(client));
    const search = new URLSearchParams(calls[0]!.search);
    expect(search.getAll("kind")).toEqual(["thread", "agent"]);
    expect(search.get("doneSince")).toBe(new Date(NOW.getTime() - 14 * DAY_MS).toISOString());
    expect(search.get("archived")).toBe("false");

    const firstKey = threadAndAgentSessionsQuery(client).queryKey;
    vi.setSystemTime(NOW.getTime() + 3 * DAY_MS);
    expect(threadAndAgentSessionsQuery(client).queryKey).toEqual(firstKey);
    expect(threadsQuery(client).queryKey).toEqual(firstKey);
    expect(
      threadAndAgentSessionsQuery(createClient({ baseUrl: CONTROLLER_URL, fetch })).queryKey,
    ).not.toEqual(firstKey);

    const thread = buildSession({ id: "thread" });
    const partner = buildSession({ id: "partner", agentId: "ada" });
    queryClient.setQueryData(firstKey, [thread, partner]);
    expect(new QueryObserver(queryClient, threadsQuery(client)).getCurrentResult().data).toEqual([
      thread,
    ]);

    await queryClient.fetchQuery(liveAgentSessionsQuery(client));
    const liveSearch = new URLSearchParams(calls[1]!.search);
    expect(liveSearch.getAll("kind")).toEqual(["agent", "run", "assistant"]);
    expect(liveSearch.get("archived")).toBe("false");
  });
});

describe("setupQuery", () => {
  // The entry guard reads setup before every navigation. A read Query had
  // removed would put a round trip in front of the loaders of the next one.
  it("is not read again by a navigation made long after the first one", async () => {
    vi.useFakeTimers();
    try {
      const { fetch, calls } = createApiStub({ "GET /api/v1/setup": { body: { complete: true } } });
      const queryClient = new QueryClient();
      const client = createClient({ baseUrl: CONTROLLER_URL, fetch });

      await queryClient.ensureQueryData(setupQuery(client));
      await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
      await queryClient.ensureQueryData(setupQuery(client));

      expect(calls.filter((call) => call.path === "/api/v1/setup")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("readSenders", () => {
  /** A session the sidebar's lists do not hold, as an archived one is. */
  const ARCHIVED = { ...SIDEBAR_FIXTURE.threads[0]!, id: "01a06d02-7400-7000-8000-0000000000b1" };

  it("reads only the senders the shell's session lists do not hold, once each", async () => {
    const listed = SIDEBAR_FIXTURE.threads[0]!;
    const { fetch, calls } = createApiStub({
      ...buildSidebarHandlers(SIDEBAR_FIXTURE),
      [`GET /api/v1/sessions/${ARCHIVED.id}`]: { body: ARCHIVED },
    });
    const queryClient = new QueryClient();
    const client = createClient({ baseUrl: CONTROLLER_URL, fetch });

    await readSenders(queryClient, client, [listed.id, ARCHIVED.id]);
    await readSenders(queryClient, client, [listed.id, ARCHIVED.id]);

    const reads = calls.filter((call) => call.path.startsWith("/api/v1/sessions/"));
    expect(reads.map((call) => call.path)).toEqual([`/api/v1/sessions/${ARCHIVED.id}`]);
    expect(queryClient.getQueryData(queryKeys.sender(ARCHIVED.id))).toEqual(ARCHIVED);
  });
});

describe("readSkillsIfStale", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Returns a client whose skill preview fails or answers, and the spy that counts its reads. */
  const buildSkillsClient = (failing = false) => {
    const previewSkills = vi.fn(() =>
      failing ? Promise.reject(new Error("Runner offline.")) : Promise.resolve({ items: [] }),
    );
    return { client: { session: { previewSkills } } as unknown as HerculeClient, previewSkills };
  };

  it("reads once, and again only when the skills held are older than a few seconds", async () => {
    vi.useFakeTimers();
    const queryClient = new QueryClient();
    const { client, previewSkills } = buildSkillsClient();
    const options = previewSkillsQuery(client, {});

    readSkillsIfStale(queryClient, options);
    await vi.advanceTimersByTimeAsync(0);
    expect(previewSkills).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(4_000);
    readSkillsIfStale(queryClient, options);
    await vi.advanceTimersByTimeAsync(0);
    expect(previewSkills).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(2_000);
    readSkillsIfStale(queryClient, options);
    await vi.advanceTimersByTimeAsync(0);
    expect(previewSkills).toHaveBeenCalledTimes(2);
  });

  it("keeps a failure in the query and reads again the next time", async () => {
    const queryClient = new QueryClient();
    const { client, previewSkills } = buildSkillsClient(true);
    const options = previewSkillsQuery(client, {});

    readSkillsIfStale(queryClient, options);
    await vi.waitFor(() => {
      expect(queryClient.getQueryState(options.queryKey)?.status).toBe("error");
    });
    readSkillsIfStale(queryClient, options);
    await vi.waitFor(() => {
      expect(previewSkills).toHaveBeenCalledTimes(2);
    });
  });
});

describe("transcriptQuery", () => {
  const thread = THREAD_FIXTURES.finished;
  const sessionId = thread.session.id;
  const transcriptKey = queryKeys.transcript(sessionId);
  const heldRows = thread.transcript.slice(0, 5);

  /** Returns a client whose controller answers from the finished thread, and the calls it gets. */
  const buildThreadClient = () => {
    const { fetch, calls } = createApiStub({
      [`GET /api/v1/sessions/${sessionId}/transcript`]: answerTranscriptRead(thread),
      [`GET /api/v1/sessions/${sessionId}`]: { body: thread.session },
    });
    return { client: createClient({ baseUrl: CONTROLLER_URL, fetch }), calls };
  };

  /** Returns the options that read the transcript again, as `fetchQuery` does for a stale one. */
  const readAgain = (client: HerculeClient) => ({
    ...transcriptQuery(client, sessionId),
    staleTime: 0,
  });

  it("reads full transcript when empty, merges incrementally from held rows (including 1-row copy), and retries failed full reads", async () => {
    const empty = new QueryClient();
    const { client: c1, calls: calls1 } = buildThreadClient();
    await empty.fetchQuery(transcriptQuery(c1, sessionId));
    expect(readTranscriptReads(calls1, sessionId)).toEqual([{ after: null, subagentId: null }]);
    expect(empty.getQueryData(transcriptKey)).toEqual(thread.transcript);

    const partial = new QueryClient();
    partial.setQueryData(transcriptKey, heldRows);
    const { client: c2, calls: calls2 } = buildThreadClient();
    await partial.fetchQuery(readAgain(c2));
    expect(readTranscriptReads(calls2, sessionId)).toEqual([
      { after: String(heldRows.at(-2)!.position), subagentId: null },
    ]);
    expect(partial.getQueryData(transcriptKey)).toEqual(thread.transcript);

    const oneRow = new QueryClient();
    oneRow.setQueryData(transcriptKey, heldRows.slice(0, 1));
    const { client: c3, calls: calls3 } = buildThreadClient();
    await oneRow.fetchQuery(readAgain(c3));
    expect(readTranscriptReads(calls3, sessionId)).toEqual([{ after: "0", subagentId: null }]);
    expect(oneRow.getQueryData(transcriptKey)).toEqual(thread.transcript);

    const retried = new QueryClient();
    let attempts = 0;
    const { fetch } = createApiStub({
      [`GET /api/v1/sessions/${sessionId}/transcript`]: (call) => {
        attempts += 1;
        if (attempts === 1) throw new Error("Network down.");
        return answerTranscriptRead(thread)(call);
      },
    });
    await retried.fetchQuery({
      ...transcriptQuery(createClient({ baseUrl: CONTROLLER_URL, fetch }), sessionId),
      retryDelay: 0,
    });
    expect(attempts).toBe(2);
    expect(retried.getQueryData(transcriptKey)).toEqual(thread.transcript);
  });

  describe("on the first open of a long transcript", () => {
    // 50 turns of 6 rows: 300 rows, more than the first page from the end
    // holds, and turns that do not line up with it.
    const longThread = buildLongThread(thread, 50);
    const readQueries = (calls: readonly { path: string; search: string }[]) =>
      calls
        .filter((call) => call.path === `/api/v1/sessions/${sessionId}/transcript`)
        .map((call) => Object.fromEntries(new URLSearchParams(call.search)));
    /**
     * Records the rows of every write to the transcript, and the extent the
     * cache gave them then. A write of the rows already held, as when the
     * read commits the rows it stored, is not recorded again.
     */
    const recordWrites = (queryClient: QueryClient) => {
      const writes: { rows: readonly TranscriptRow[]; extent: string }[] = [];
      queryClient.getQueryCache().subscribe((event) => {
        const rows = event.query.state.data as readonly TranscriptRow[] | undefined;
        if (event.type !== "updated" || event.action.type !== "success" || rows === undefined) {
          return;
        }
        if (writes.at(-1)?.rows === rows) return;
        writes.push({ rows, extent: readTranscriptExtent(queryClient, sessionId) });
      });
      return writes;
    };

    it("shows the latest whole turns first, then reads the older rows once, from where it stopped", async () => {
      const queryClient = new QueryClient();
      const writes = recordWrites(queryClient);
      const { fetch, calls } = createApiStub({
        [`GET /api/v1/sessions/${sessionId}/transcript`]: answerTranscriptRead(longThread),
      });
      await queryClient.fetchQuery(
        transcriptQuery(createClient({ baseUrl: CONTROLLER_URL, fetch }), sessionId),
      );

      // The first page from the end holds rows 101 to 300; the oldest turn
      // in it that starts there is the one at row 103.
      expect(writes.map(({ rows, extent }) => [rows[0]!.position, rows.length, extent])).toEqual([
        [103, 198, "latestTurns"],
        [1, 300, "whole"],
      ]);
      expect(queryClient.getQueryData(transcriptKey)).toEqual(longThread.transcript);
      expect(readQueries(calls)).toEqual([
        { sort: "position:desc", limit: "200" },
        { sort: "position:desc", limit: "500", cursor: "101" },
      ]);
    });

    it("keeps the latest turns marked when the older rows fail, and reads the whole transcript when asked again", async () => {
      const queryClient = new QueryClient();
      let olderReadFails = true;
      const answer = answerTranscriptRead(longThread);
      const { fetch, calls } = createApiStub({
        [`GET /api/v1/sessions/${sessionId}/transcript`]: (call) => {
          if (olderReadFails && new URLSearchParams(call.search).has("cursor")) {
            throw new Error("Network down.");
          }
          return answer(call);
        },
      });
      const client = createClient({ baseUrl: CONTROLLER_URL, fetch });
      await expect(
        queryClient.fetchQuery({ ...transcriptQuery(client, sessionId), retry: false }),
      ).rejects.toThrow();
      expect(queryClient.getQueryData<readonly TranscriptRow[]>(transcriptKey)).toHaveLength(198);
      expect(readTranscriptExtent(queryClient, sessionId)).toBe("latestTurns");

      olderReadFails = false;
      await queryClient.fetchQuery(readAgain(client));
      expect(readQueries(calls).at(-1)).toEqual({ limit: "500" });
      expect(queryClient.getQueryData(transcriptKey)).toEqual(longThread.transcript);
      expect(readTranscriptExtent(queryClient, sessionId)).toBe("whole");
    });

    it.each([
      ["the first page from the end", false],
      ["the older rows", true],
    ])(
      "writes nothing once the cache drops the query while it reads %s, as sign-out does",
      async (_read, holdsOlderRows) => {
        const queryClient = new QueryClient();
        const answer = answerTranscriptRead(longThread);
        let reachRead!: () => void;
        const readReached = new Promise<void>((resolve) => (reachRead = resolve));
        let answerRead!: () => void;
        const readAnswered = new Promise<void>((resolve) => (answerRead = resolve));
        const { fetch } = createApiStub({
          [`GET /api/v1/sessions/${sessionId}/transcript`]: async (call) => {
            if (new URLSearchParams(call.search).has("cursor") === holdsOlderRows) {
              reachRead();
              await readAnswered;
            }
            return answer(call);
          },
        });
        const options = transcriptQuery(
          createClient({ baseUrl: CONTROLLER_URL, fetch }),
          sessionId,
        );
        const queryFn = options.queryFn!;
        let read: Promise<readonly TranscriptRow[]> | undefined;
        void queryClient
          .fetchQuery({
            ...options,
            retry: false,
            queryFn: (context) => (read = Promise.resolve(queryFn(context))),
          })
          .catch(() => undefined);
        await readReached;
        queryClient.clear();
        answerRead();
        await read;

        expect(queryClient.getQueryCache().getAll()).toEqual([]);
      },
    );
  });

  describe("when the controller's log was replaced since the copy was saved", () => {
    const restoreRows = (rows: readonly TranscriptRow[]): TranscriptRow[] =>
      rows.map((row) => ({
        ...row,
        event: { ...row.event, eventId: `restored-${String(row.position)}` },
      }));

    it("replaces held rows with full transcript (same length or shorter), and clears stale cache if full read fails", async () => {
      const restored = { ...thread, transcript: restoreRows(thread.transcript) };
      const qc1 = new QueryClient();
      qc1.setQueryData(transcriptKey, heldRows);
      const stub1 = createApiStub({
        [`GET /api/v1/sessions/${sessionId}/transcript`]: answerTranscriptRead(restored),
      });
      await qc1.fetchQuery(
        readAgain(createClient({ baseUrl: CONTROLLER_URL, fetch: stub1.fetch })),
      );
      expect(readTranscriptReads(stub1.calls, sessionId)).toEqual([
        { after: String(heldRows.at(-2)!.position), subagentId: null },
        { after: null, subagentId: null },
      ]);
      expect(qc1.getQueryData(transcriptKey)).toEqual(restored.transcript);

      const shorter = { ...thread, transcript: restoreRows(thread.transcript.slice(0, 2)) };
      const qc2 = new QueryClient();
      qc2.setQueryData(transcriptKey, heldRows);
      const stub2 = createApiStub({
        [`GET /api/v1/sessions/${sessionId}/transcript`]: answerTranscriptRead(shorter),
      });
      await qc2.fetchQuery(
        readAgain(createClient({ baseUrl: CONTROLLER_URL, fetch: stub2.fetch })),
      );
      expect(qc2.getQueryData(transcriptKey)).toEqual(shorter.transcript);

      const qc3 = new QueryClient();
      qc3.setQueryData(transcriptKey, heldRows);
      const answerRestored = answerTranscriptRead(restored);
      const stub3 = createApiStub({
        [`GET /api/v1/sessions/${sessionId}/transcript`]: (call) => {
          if (new URLSearchParams(call.search).get("after") === null) {
            throw new Error("Network down.");
          }
          return answerRestored(call);
        },
      });
      await expect(
        qc3.fetchQuery({
          ...readAgain(createClient({ baseUrl: CONTROLLER_URL, fetch: stub3.fetch })),
          retry: false,
        }),
      ).rejects.toThrow();
      expect(readTranscriptReads(stub3.calls, sessionId)).toHaveLength(2);
      expect(qc3.getQueryData(transcriptKey)).toEqual([]);
      expect(qc3.getQueryState(transcriptKey)?.status).toBe("error");
    });
  });

  it("handles older controller ignoring `after`, logs/keeps held rows on network error, and throws silently on 404", async () => {
    const qcIgnore = new QueryClient();
    qcIgnore.setQueryData(transcriptKey, heldRows);
    const written: (readonly TranscriptRow[] | undefined)[] = [];
    qcIgnore.getQueryCache().subscribe((event) => {
      if (event.type === "updated" && event.action.type === "success") {
        written.push(event.query.state.data as readonly TranscriptRow[] | undefined);
      }
    });
    const stubIgnore = createApiStub({
      [`GET /api/v1/sessions/${sessionId}/transcript`]: { body: { items: thread.transcript } },
    });
    await qcIgnore.fetchQuery(
      readAgain(createClient({ baseUrl: CONTROLLER_URL, fetch: stubIgnore.fetch })),
    );
    expect(readTranscriptReads(stubIgnore.calls, sessionId)).toHaveLength(1);
    expect(qcIgnore.getQueryData(transcriptKey)).toEqual(thread.transcript);
    expect(written.filter((rows) => rows?.length === 0)).toEqual([]);

    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const qcErr = new QueryClient();
      qcErr.setQueryData(transcriptKey, heldRows);
      const stubErr = createApiStub({
        [`GET /api/v1/sessions/${sessionId}/transcript`]: () => {
          throw new Error("Network down.");
        },
      });
      await expect(
        qcErr.fetchQuery(
          readAgain(createClient({ baseUrl: CONTROLLER_URL, fetch: stubErr.fetch })),
        ),
      ).resolves.toBe(heldRows);
      expect(logged).toHaveBeenCalledOnce();

      logged.mockClear();
      const qc404 = new QueryClient();
      qc404.setQueryData(transcriptKey, heldRows);
      const stub404 = createApiStub({
        [`GET /api/v1/sessions/${sessionId}/transcript`]: {
          status: 404,
          body: buildErrorBody("not_found", "no such session"),
        },
      });
      await expect(
        qc404.fetchQuery(
          readAgain(createClient({ baseUrl: CONTROLLER_URL, fetch: stub404.fetch })),
        ),
      ).rejects.toThrow();
      expect(logged).not.toHaveBeenCalled();
      expect(qc404.getQueryData(transcriptKey)).toEqual(heldRows);
    } finally {
      logged.mockRestore();
    }
  });
});

describe("forgetGoneThread", () => {
  const thread = THREAD_FIXTURES.finished;
  const sessionId = thread.session.id;

  it("reads the session again before it deletes the copy, so a page that closes in between finds the thread gone", async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(queryKeys.session(sessionId), thread.session);
    const sessionRead = holdAnswer();
    const { fetch } = createApiStub({
      [`GET /api/v1/sessions/${sessionId}`]: sessionRead.handler,
    });
    const client = createClient({ baseUrl: CONTROLLER_URL, fetch });
    const deleteCopy = vi.fn(() => Promise.resolve());
    const threadCopies: ThreadCopies = {
      read: vi.fn(),
      save: vi.fn(),
      delete: deleteCopy,
      deleteAll: vi.fn(),
    };

    const forgotten = forgetGoneThread(queryClient, client, threadCopies, sessionId);
    await vi.waitFor(() => {
      expect(queryClient.getQueryState(queryKeys.session(sessionId))?.fetchStatus).toBe("fetching");
    });
    // The read is out: the copy is still there, as is a session that exists.
    expect(deleteCopy).not.toHaveBeenCalled();

    sessionRead.answer({
      status: 404,
      body: buildErrorBody("not_found", "no such session"),
    });
    await forgotten;

    expect(isNotFound(queryClient.getQueryState(queryKeys.session(sessionId))?.error)).toBe(true);
    expect(deleteCopy).toHaveBeenCalledWith(sessionId);
  });
});

describe("showThreadCopy", () => {
  const thread = THREAD_FIXTURES.finished;
  const sessionId = thread.session.id;
  const copy = {
    session: thread.session,
    subagents: [],
    queuedInputs: [],
    transcript: thread.transcript.slice(0, 5),
    subagentTranscripts: {},
  };

  it("reads the rows after the copy's last row and merges them", async () => {
    const { fetch, calls } = createApiStub({
      [`GET /api/v1/sessions/${sessionId}/transcript`]: answerTranscriptRead(thread),
      [`GET /api/v1/sessions/${sessionId}`]: { body: thread.session },
      [`GET /api/v1/sessions/${sessionId}/subagents`]: { body: { items: [] } },
      [`GET /api/v1/sessions/${sessionId}/inputs`]: { body: { items: [] } },
      ...buildSidebarHandlers(SIDEBAR_FIXTURE),
    });
    const queryClient = new QueryClient();
    const client = createClient({ baseUrl: CONTROLLER_URL, fetch });

    const threadCopies: ThreadCopies = {
      read: vi.fn(),
      save: vi.fn(),
      delete: vi.fn(),
      deleteAll: vi.fn(),
    };

    showThreadCopy(queryClient, client, threadCopies, copy);

    await vi.waitFor(() => {
      expect(queryClient.getQueryData(queryKeys.transcript(sessionId))).toEqual(thread.transcript);
    });
    expect(readTranscriptReads(calls, sessionId)).toHaveLength(1);
  });
});

describe("reviewCommentsQuery", () => {
  it("follows the cursor to the last page, and stops at once when the read is cancelled", async () => {
    const path = "/api/v1/sessions/01a06d02-7400-7000-8000-000000000003/review-comments";
    const queryClient = new QueryClient();
    let cancelOnFirstPage = false;
    const { fetch, calls } = createApiStub({
      [`GET ${path}`]: (call) => {
        const second = new URLSearchParams(call.search).get("cursor") === "next";
        if (!second && cancelOnFirstPage) void queryClient.cancelQueries();
        return { body: { items: [], ...(second ? {} : { nextCursor: "next" }) } };
      },
    });
    const client = createClient({ baseUrl: CONTROLLER_URL, fetch });
    const query = reviewCommentsQuery(client, "01a06d02-7400-7000-8000-000000000003");

    await queryClient.fetchQuery(query);
    expect(calls).toHaveLength(2);

    cancelOnFirstPage = true;
    await queryClient.fetchQuery({ ...query, staleTime: 0 }).catch(() => undefined);
    // The cancelled read's promise settles at once; a loop that went on would ask meanwhile.
    await new Promise((resolve) => setTimeout(resolve, 50));
    // The first page answered after the cancel, and no second page was asked for.
    expect(calls).toHaveLength(3);
  });
});
