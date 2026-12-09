/**
 * Tests `useSessionLive` against a fake live connection: stream/tap
 * subscriptions, frame-batched tap painting, progressive markdown/code-fence
 * rendering, row/tail reconciliation, resets, external prefetch races,
 * visibility hidden/visible buffering, subagent topics, and gone/unreadable
 * terminal states.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import type { JSX } from "react";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { queryKeys, type Live } from "@hercule/client-core";
import {
  buildSessionStreamTopic,
  buildSessionTapTopic,
  buildSubagentStreamTopic,
  buildSubagentTapTopic,
  type TapItem,
  type TranscriptRow,
} from "@hercule/contract";
import { buildNextRows, setVisibility, THREAD_FIXTURES, type EventBody } from "../../app/testing";
import { buildLook } from "../../faces";
import { holdAnimationFrames, type HeldFrames } from "../thread/testing";
import { AgentMessage } from "../thread/blocks";
import { useSessionLive } from "./use-session-live";

const THREAD = THREAD_FIXTURES.finished;
const SESSION_ID = THREAD.session.id;
const STREAM_TOPIC = buildSessionStreamTopic(SESSION_ID);
const TAP_TOPIC = buildSessionTapTopic(SESSION_ID);
const SUBAGENT_ID = "agent-1";
const NEW_ITEM_ID = "turn-2-answer";

interface Delivery {
  readonly cursor: string | null;
  readonly items: readonly unknown[];
  readonly reset: boolean;
  readonly replay: boolean;
  readonly gone: boolean;
  readonly unreadable: boolean;
}

const createFakeLive = () => {
  const subscriptions = new Map<
    string,
    { readonly handler: (delivery: Delivery) => void; readonly cursor: string | undefined }
  >();
  const live = {
    start: () => {},
    stop: () => Promise.resolve(),
    subscribe: (topic: string, handler: (delivery: Delivery) => void, cursor?: string) => {
      const subscription = { handler, cursor };
      subscriptions.set(topic, subscription);
      return () => {
        if (subscriptions.get(topic) === subscription) subscriptions.delete(topic);
      };
    },
    serverVersion: null,
  };
  const deliver = (topic: string, delivery: Partial<Delivery>): void => {
    const subscription = subscriptions.get(topic);
    if (subscription === undefined) throw new Error(`nothing is subscribed to ${topic}`);
    act(() => {
      subscription.handler({
        cursor: null,
        items: [],
        reset: false,
        replay: false,
        gone: false,
        unreadable: false,
        ...delivery,
      });
    });
  };
  return {
    live: live as unknown as Live,
    readSubscriptions: () => [...subscriptions].map(([topic, { cursor }]) => ({ topic, cursor })),
    pushRows: (rows: readonly TranscriptRow[]) => {
      deliver(STREAM_TOPIC, { items: rows });
    },
    pushTaps: (...deltas: readonly string[]) => {
      const taps: TapItem[] = deltas.map((delta) => ({
        turnId: "turn-2",
        itemId: NEW_ITEM_ID,
        streamKind: "assistant_text",
        delta,
      }));
      deliver(TAP_TOPIC, { items: taps });
    },
    deliver,
    captureStreamHandler: () => subscriptions.get(STREAM_TOPIC)!.handler,
  };
};

let frames: HeldFrames;

const settle = (): Promise<void> =>
  act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

beforeEach(() => {
  frames = holdAnimationFrames();
});

afterEach(() => {
  setVisibility("visible");
});

const NEW_ITEM_STARTED: EventBody = {
  _tag: "item.started",
  turnId: "turn-2",
  itemId: NEW_ITEM_ID,
  kind: "assistant_message",
};

const buildTextRow = (delta: string): EventBody => ({
  _tag: "content.delta",
  turnId: "turn-2",
  itemId: NEW_ITEM_ID,
  streamKind: "assistant_text",
  delta,
});

const readCachedRows = (queryClient: QueryClient, subagentId?: string) =>
  queryClient.getQueryData<readonly TranscriptRow[]>(
    queryKeys.transcript(SESSION_ID, subagentId),
  ) ?? [];

const readStoredText = (rows: readonly TranscriptRow[]): string =>
  rows
    .map(({ event }) =>
      event._tag === "content.delta" && event.itemId === NEW_ITEM_ID ? event.delta : "",
    )
    .join("");

const countCacheWrites = (queryClient: QueryClient): (() => number) => {
  let writes = 0;
  queryClient.getQueryCache().subscribe((event) => {
    if (event.type === "updated" && event.action.type === "success") writes += 1;
  });
  return () => writes;
};

function Page({
  live,
  queryClient,
  subagentId,
  readTranscript,
  onGone,
}: {
  readonly live: Live;
  readonly queryClient: QueryClient;
  readonly subagentId: string | undefined;
  readonly readTranscript: () => Promise<readonly TranscriptRow[]>;
  readonly onGone?: () => void;
}): JSX.Element | null {
  const { data } = useQuery({
    queryKey: queryKeys.transcript(SESSION_ID, subagentId),
    queryFn: readTranscript,
    staleTime: Infinity,
  });
  const rows = data ?? [];
  const { attachOpenParagraph, streamUnreadableAt } = useSessionLive({
    live,
    queryClient,
    sessionId: SESSION_ID,
    subagentId,
    rowsKey: queryKeys.transcript(SESSION_ID, subagentId),
    rows,
    onGone,
  });
  const started = rows.some(
    ({ event }) => event._tag === "item.started" && event.itemId === NEW_ITEM_ID,
  );
  const unreadableNote =
    streamUnreadableAt === undefined ? null : (
      <p>The stream is unreadable at {streamUnreadableAt}.</p>
    );
  if (!started) return unreadableNote;
  return (
    <>
      {unreadableNote}
      <AgentMessage
        look={buildLook(SESSION_ID)}
        itemId={NEW_ITEM_ID}
        agent="Sonnet 5"
        text={readStoredText(rows)}
        startedAt={rows.at(-1)!.at}
        timezone="UTC"
        today={0}
        pose="idle"
        open
        attachOpenParagraph={attachOpenParagraph}
      />
    </>
  );
}

const mountHook = (subagentId?: string, onGone?: () => void) => {
  const fake = createFakeLive();
  // gcTime: Infinity avoids TanStack Query scheduling a 5-minute setTimeout.
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  queryClient.setQueryData(queryKeys.transcript(SESSION_ID, subagentId), THREAD.transcript);
  const readTranscript = vi.fn(() => Promise.resolve(readCachedRows(queryClient, subagentId)));
  const { container, unmount } = render(
    <QueryClientProvider client={queryClient}>
      <Page
        live={fake.live}
        queryClient={queryClient}
        subagentId={subagentId}
        readTranscript={readTranscript}
        {...(onGone === undefined ? {} : { onGone })}
      />
    </QueryClientProvider>,
  );
  frames.run();
  return {
    fake,
    queryClient,
    readTranscript,
    unmount,
    findOpenParagraph: () => container.querySelector(".streaming"),
    readFinishedBlocks: () =>
      [...(container.querySelector(".msg-body")?.children ?? [])]
        .filter((element) => !element.matches(".msg-meta, .streaming"))
        .map(
          (element) =>
            (element.matches(".code-block") ? element.querySelector("pre")! : element).textContent,
        ),
  };
};

const holdNextRead = (readTranscript: ReturnType<typeof mountHook>["readTranscript"]) => {
  let finish!: (rows: readonly TranscriptRow[]) => void;
  let fail!: (error: Error) => void;
  readTranscript.mockImplementationOnce(
    () =>
      new Promise<readonly TranscriptRow[]>((resolve, reject) => {
        finish = resolve;
        fail = reject;
      }),
  );
  const settleRead = (settleCall: () => void): Promise<void> =>
    act(() => {
      settleCall();
      return new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
  return {
    finish: (rows: readonly TranscriptRow[]) => settleRead(() => finish(rows)),
    fail: () => settleRead(() => fail(new Error("the controller is unreachable"))),
  };
};

describe("useSessionLive", () => {
  it("subscribes from last position, merges rows, batches taps per frame on one text node, buffers early taps, and dedupes repeated rows", async () => {
    const first = mountHook();
    expect(first.fake.readSubscriptions()).toEqual([
      { topic: STREAM_TOPIC, cursor: String(THREAD.transcript.at(-1)!.position) },
      { topic: TAP_TOPIC, cursor: undefined },
    ]);

    // Early taps before item.started are buffered and painted once item starts.
    first.fake.pushTaps("Early ");
    frames.run();
    expect(first.findOpenParagraph()).toBeNull();

    const [started, stored] = buildNextRows(
      THREAD.session.id,
      THREAD.transcript,
      NEW_ITEM_STARTED,
      buildTextRow("Early "),
    );
    first.fake.pushRows([started!]);
    await settle();
    expect(readCachedRows(first.queryClient)).toEqual([...THREAD.transcript, started!]);
    expect(first.findOpenParagraph()?.textContent).toBe("Early ");

    // Multiple taps batch into 1 animation frame and mutate the same text node.
    const requestedBefore = frames.countRequested();
    const paragraph = first.findOpenParagraph()!;
    const node = paragraph.firstChild;
    first.fake.pushTaps("fix ", "is ");
    first.fake.pushTaps("here.");
    expect(frames.countRequested() - requestedBefore).toBe(1);
    expect(paragraph.textContent).toBe("Early ");
    frames.run();
    expect(paragraph.textContent).toBe("Early fix is here.");
    expect(paragraph.firstChild).toBe(node);

    // Repeating already-held rows keeps cache reference and tail intact.
    first.fake.pushRows([stored!]);
    await settle();
    frames.run();
    const heldBefore = readCachedRows(first.queryClient);
    first.fake.pushRows([started!, stored!]);
    await settle();
    frames.run();
    expect(readCachedRows(first.queryClient)).toBe(heldBefore);
    expect(first.findOpenParagraph()?.textContent).toBe("Early fix is here.");
    first.unmount();
  });

  it("renders completed paragraphs and closed code fences as markdown, joins landed rows without flicker, and drops tail on tap reset", async () => {
    const first = mountHook();
    const [started, stored] = buildNextRows(
      THREAD.session.id,
      THREAD.transcript,
      NEW_ITEM_STARTED,
      buildTextRow("The **f"),
    );
    first.fake.pushRows([started!]);
    await settle();

    // Joins landed row's text to tail without vanishing for a frame.
    first.fake.pushTaps("The **fix** ", "is to ");
    frames.run();
    expect(first.findOpenParagraph()?.textContent).toBe("The **fix** is to ");
    first.fake.pushTaps("await.\n\nThen **retry**");
    first.fake.pushRows([stored!]);
    frames.run();
    expect(first.findOpenParagraph()?.textContent).toBe("The **fix** is to ");
    await settle();
    frames.run();
    expect(first.readFinishedBlocks()).toEqual(["The fix is to await."]);
    expect(first.findOpenParagraph()?.previousElementSibling?.innerHTML).toBe(
      "The <strong>fix</strong> is to await.",
    );
    expect(first.findOpenParagraph()?.textContent).toBe("Then **retry**");
    first.unmount();

    // Code block stays plain text across blank lines until closing fence.
    const second = mountHook();
    second.fake.pushRows(buildNextRows(THREAD.session.id, THREAD.transcript, NEW_ITEM_STARTED));
    await settle();
    second.fake.pushTaps("```ts\nawait retry();\n\nreturn");
    frames.run();
    expect(second.readFinishedBlocks()).toEqual([]);
    expect(second.findOpenParagraph()?.textContent).toBe("```ts\nawait retry();\n\nreturn");
    second.fake.pushTaps(";\n```\n\nDone");
    frames.run();
    expect(second.readFinishedBlocks()).toEqual(["await retry();\n\nreturn;"]);
    expect(second.findOpenParagraph()?.textContent).toBe("Done");
    second.unmount();

    // Tap reset drops unstored finished paragraphs and tail.
    const third = mountHook();
    const [s3, r3] = buildNextRows(
      THREAD.session.id,
      THREAD.transcript,
      NEW_ITEM_STARTED,
      buildTextRow("First.\n\n"),
    );
    third.fake.pushRows([s3!]);
    await settle();
    third.fake.pushTaps("First.\n\n", "Second.\n\nThird");
    third.fake.pushRows([r3!]);
    await settle();
    frames.run();
    expect(third.readFinishedBlocks()).toEqual(["First.", "Second."]);
    third.fake.deliver(TAP_TOPIC, { reset: true });
    frames.run();
    expect(third.readFinishedBlocks()).toEqual(["First."]);
    expect(third.findOpenParagraph()?.textContent).toBe("");
    third.unmount();
  });

  it("handles stream resets: unsubscribes during reload, ignores stale deliveries, skips open items, and recovers on failure or unmount", async () => {
    // Full reload: unsubscribes stream, ignores stale delivery, skips open items, resumes from last read row.
    const first = mountHook();
    const [started, r1, r2] = buildNextRows(
      THREAD.session.id,
      THREAD.transcript,
      NEW_ITEM_STARTED,
      buildTextRow("The fix "),
      buildTextRow("two "),
    ) as [TranscriptRow, TranscriptRow, TranscriptRow];
    const staleDelivery = first.fake.captureStreamHandler();
    const read1 = holdNextRead(first.readTranscript);

    first.fake.deliver(STREAM_TOPIC, { reset: true });
    await settle();
    expect(first.readTranscript).toHaveBeenCalledOnce();
    expect(first.fake.readSubscriptions().map(({ topic }) => topic)).toEqual([TAP_TOPIC]);

    // Stale delivery from dropped subscription is ignored.
    act(() =>
      staleDelivery({
        cursor: null,
        items: [started],
        reset: false,
        replay: false,
        gone: false,
        unreadable: false,
      }),
    );
    await settle();
    expect(readCachedRows(first.queryClient)).toEqual(THREAD.transcript);

    // Taps arriving while stream was unsubscribed are dropped for items open in reloaded rows.
    first.fake.pushTaps("The fix ", "is to ");
    await read1.finish([...THREAD.transcript, started, r1]);
    await settle();
    frames.run();
    expect(first.findOpenParagraph()?.textContent).toBe("The fix ");
    expect(first.fake.readSubscriptions()).toContainEqual({
      topic: STREAM_TOPIC,
      cursor: String(r1.position),
    });

    first.fake.deliver(STREAM_TOPIC, { items: [r2], replay: true });
    await settle();
    expect(readCachedRows(first.queryClient)).toEqual([...THREAD.transcript, started, r1, r2]);
    first.unmount();

    // Failed reload re-subscribes from last held row and accepts replay.
    const second = mountHook();
    const read2 = holdNextRead(second.readTranscript);
    second.fake.deliver(STREAM_TOPIC, { reset: true });
    await settle();
    await read2.fail();
    await settle();
    expect(second.fake.readSubscriptions()).toContainEqual({
      topic: STREAM_TOPIC,
      cursor: String(THREAD.transcript.at(-1)!.position),
    });
    const rows = buildNextRows(THREAD.session.id, THREAD.transcript, NEW_ITEM_STARTED);
    second.fake.deliver(STREAM_TOPIC, { items: rows, replay: true });
    await settle();
    expect(readCachedRows(second.queryClient)).toEqual([...THREAD.transcript, ...rows]);
    second.unmount();

    // Unmounting during reload does not re-subscribe.
    const third = mountHook();
    const read3 = holdNextRead(third.readTranscript);
    third.fake.deliver(STREAM_TOPIC, { reset: true });
    await settle();
    third.unmount();
    await read3.finish(THREAD.transcript);
    await settle();
    expect(third.fake.readSubscriptions()).toEqual([]);
  });

  it("ignores rows delivered during an external prefetch and recovers them from replay", async () => {
    const { fake, queryClient, readTranscript } = mountHook();
    const [started, first] = buildNextRows(
      THREAD.session.id,
      THREAD.transcript,
      NEW_ITEM_STARTED,
      buildTextRow("one "),
    ) as [TranscriptRow, TranscriptRow];
    const deliverToStream = fake.captureStreamHandler();

    readTranscript.mockImplementationOnce(() => {
      const snapshot = readCachedRows(queryClient);
      deliverToStream({
        cursor: null,
        items: [started],
        reset: false,
        replay: false,
        gone: false,
        unreadable: false,
      });
      return Promise.resolve(snapshot);
    });

    await queryClient.prefetchQuery({
      queryKey: queryKeys.transcript(SESSION_ID),
      queryFn: readTranscript,
      staleTime: 0,
    });
    deliverToStream({
      cursor: null,
      items: [first],
      reset: false,
      replay: false,
      gone: false,
      unreadable: false,
    });
    await settle();
    expect(readCachedRows(queryClient)).toEqual(THREAD.transcript);
    expect(fake.readSubscriptions()).toContainEqual({
      topic: STREAM_TOPIC,
      cursor: String(THREAD.transcript.at(-1)!.position),
    });

    fake.deliver(STREAM_TOPIC, { items: [started, first], replay: true });
    await settle();
    expect(readCachedRows(queryClient)).toEqual([...THREAD.transcript, started, first]);
  });

  it("buffers rows and drops tap while hidden, flushes in one write on show, and lets resets/prefetches win over buffered rows", async () => {
    // Buffers rows while hidden, flushes once on show, and skips items open/started while hidden.
    const first = mountHook();
    const rows = buildNextRows(
      THREAD.session.id,
      THREAD.transcript,
      NEW_ITEM_STARTED,
      buildTextRow("The fix "),
    );
    const readWriteCount = countCacheWrites(first.queryClient);

    setVisibility("hidden");
    expect(first.fake.readSubscriptions().map(({ topic }) => topic)).toEqual([STREAM_TOPIC]);
    for (const row of rows) first.fake.pushRows([row]);
    await settle();
    expect(readCachedRows(first.queryClient)).toEqual(THREAD.transcript);
    expect(readWriteCount()).toBe(0);

    setVisibility("visible");
    await settle();
    expect(first.fake.readSubscriptions().map(({ topic }) => topic)).toEqual([
      STREAM_TOPIC,
      TAP_TOPIC,
    ]);
    expect(readCachedRows(first.queryClient)).toEqual([...THREAD.transcript, ...rows]);
    expect(readWriteCount()).toBe(1);
    first.fake.pushTaps("ignored");
    frames.run();
    expect(first.findOpenParagraph()?.textContent).toBe("The fix ");
    first.unmount();

    // Reset while hidden discards buffered rows (even when read returns identical rows).
    const second = mountHook();
    const [started] = buildNextRows(THREAD.session.id, THREAD.transcript, NEW_ITEM_STARTED);
    const writes2 = countCacheWrites(second.queryClient);
    setVisibility("hidden");
    second.fake.pushRows([started!]);
    second.fake.deliver(STREAM_TOPIC, { reset: true });
    await settle();
    expect(writes2()).toBe(1);
    setVisibility("visible");
    await settle();
    expect(readCachedRows(second.queryClient)).toEqual(THREAD.transcript);
    expect(writes2()).toBe(1);
    second.unmount();

    // External prefetch while hidden discards buffered rows and updates stream cursor.
    const third = mountHook();
    const [s3, t3] = buildNextRows(
      THREAD.session.id,
      THREAD.transcript,
      NEW_ITEM_STARTED,
      buildTextRow("The fix "),
    ) as [TranscriptRow, TranscriptRow];
    const writes3 = countCacheWrites(third.queryClient);
    setVisibility("hidden");
    third.fake.pushRows([s3, t3]);
    await act(() =>
      third.queryClient.prefetchQuery({
        queryKey: queryKeys.transcript(SESSION_ID),
        queryFn: () => Promise.resolve([...THREAD.transcript, s3]),
        staleTime: 0,
      }),
    );
    await settle();
    expect(third.fake.readSubscriptions()).toContainEqual({
      topic: STREAM_TOPIC,
      cursor: String(s3.position),
    });
    setVisibility("visible");
    await settle();
    expect(writes3()).toBe(1);
    expect(readCachedRows(third.queryClient)).toEqual([...THREAD.transcript, s3]);
    third.unmount();
  });

  it("skips items started during replay regardless of tap order, and keeps tail when replay has no new rows", async () => {
    for (const tapsFirst of [true, false]) {
      const view = mountHook();
      view.fake.deliver(TAP_TOPIC, { reset: true });
      if (tapsFirst) view.fake.pushTaps("is 42.");
      view.fake.deliver(STREAM_TOPIC, {
        items: buildNextRows(THREAD.session.id, THREAD.transcript, NEW_ITEM_STARTED),
        replay: true,
      });
      await settle();
      if (!tapsFirst) view.fake.pushTaps("is 42.");
      frames.run();
      expect(view.findOpenParagraph()?.textContent).toBe("");
      view.unmount();
    }

    // Replay with no new rows keeps existing open item tail.
    const kept = mountHook();
    const rows = buildNextRows(THREAD.session.id, THREAD.transcript, NEW_ITEM_STARTED);
    kept.fake.pushRows(rows);
    await settle();
    kept.fake.pushTaps("The fix ");
    kept.fake.deliver(STREAM_TOPIC, { items: rows, replay: true });
    await settle();
    frames.run();
    expect(kept.findOpenParagraph()?.textContent).toBe("The fix ");
  });

  it("follows subagent topics into the subagent transcript cache and drops tap when hidden", async () => {
    const stream = buildSubagentStreamTopic(SESSION_ID, SUBAGENT_ID);
    const tap = buildSubagentTapTopic(SESSION_ID, SUBAGENT_ID);
    const { fake, queryClient, findOpenParagraph } = mountHook(SUBAGENT_ID);
    expect(fake.readSubscriptions()).toEqual([
      { topic: stream, cursor: String(THREAD.transcript.at(-1)!.position) },
      { topic: tap, cursor: undefined },
    ]);

    const rows = buildNextRows(THREAD.session.id, THREAD.transcript, NEW_ITEM_STARTED);
    fake.deliver(stream, { items: rows });
    await settle();
    expect(readCachedRows(queryClient, SUBAGENT_ID)).toEqual([...THREAD.transcript, ...rows]);
    expect(readCachedRows(queryClient)).toEqual([]);

    fake.deliver(tap, {
      items: [
        { turnId: "turn-2", itemId: NEW_ITEM_ID, streamKind: "assistant_text", delta: "On it" },
      ],
    });
    frames.run();
    expect(findOpenParagraph()?.textContent).toBe("On it");

    setVisibility("hidden");
    expect(fake.readSubscriptions().map(({ topic }) => topic)).toEqual([stream]);
    setVisibility("visible");
    expect(fake.readSubscriptions().map(({ topic }) => topic)).toEqual([stream, tap]);
  });

  it("handles gone and unreadable terminal states, clearing tails and staying unsubscribed after invalidation", async () => {
    // Gone: calls onGone once for stream (not tap), unsubscribes, stays unsubscribed after refetch.
    const onGone = vi.fn();
    const goneView = mountHook(undefined, onGone);
    goneView.fake.deliver(TAP_TOPIC, { gone: true });
    expect(onGone).not.toHaveBeenCalled();
    goneView.fake.deliver(STREAM_TOPIC, { gone: true });
    expect(onGone).toHaveBeenCalledTimes(1);
    expect(goneView.fake.readSubscriptions()).toEqual([]);

    void goneView.queryClient.invalidateQueries({ queryKey: queryKeys.transcript(SESSION_ID) });
    await settle();
    await settle();
    expect(goneView.readTranscript).toHaveBeenCalledOnce();
    expect(goneView.fake.readSubscriptions()).toEqual([]);
    expect(onGone).toHaveBeenCalledTimes(1);
    goneView.unmount();

    // Unreadable: reports ISO timestamp, clears tail, keeps cached rows, stays unsubscribed after refetch.
    const unreadableView = mountHook();
    unreadableView.fake.pushRows(
      buildNextRows(THREAD.session.id, THREAD.transcript, NEW_ITEM_STARTED),
    );
    await settle();
    unreadableView.fake.pushTaps("The fix ");
    frames.run();
    expect(unreadableView.findOpenParagraph()?.textContent).toBe("The fix ");

    const before = Date.now();
    unreadableView.fake.deliver(STREAM_TOPIC, { unreadable: true });
    const after = Date.now();
    await settle();
    frames.run();
    const [, reportedAt] = /^The stream is unreadable at (.+)\.$/.exec(
      screen.getByText(/^The stream is unreadable at /).textContent,
    )!;
    expect(new Date(reportedAt!).toISOString()).toBe(reportedAt);
    expect(Date.parse(reportedAt!)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(reportedAt!)).toBeLessThanOrEqual(after);
    expect(unreadableView.findOpenParagraph()?.textContent).toBe("");
    expect(unreadableView.fake.readSubscriptions()).toEqual([]);

    void unreadableView.queryClient.invalidateQueries({
      queryKey: queryKeys.transcript(SESSION_ID),
    });
    await settle();
    await settle();
    expect(unreadableView.readTranscript).toHaveBeenCalledOnce();
    expect(unreadableView.fake.readSubscriptions()).toEqual([]);
  });
});
