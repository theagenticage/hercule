/**
 * Tests the `position` search param of a thread's page: a thread opened with
 * it shows the block that draws that transcript row near the top instead of
 * the bottom, marks the block for a moment, and removes the param, whether
 * the thread opens with it or is already open. A row that no block draws, or
 * that the transcript read once more does not hold, ends the same way at the
 * bottom, with no mark. A row the cached rows lack lands when that read has
 * it. A maximized side pane returns to the split so the block lands in view.
 *
 * jsdom lays nothing out, so each block measures 100px, the view is 800px
 * tall, and a write to the view's `scrollTop` is reported as the scroll event
 * a browser would send.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, screen, waitFor, within } from "@testing-library/react";
import {
  queryKeys,
  SUBAGENTS_TAB,
  resolveWorkKey,
  toggleSidePaneMaximized,
  toggleSidePaneTab,
} from "@hercule/client-core";
import {
  buildSidebarHandlers,
  buildThreadHandlers,
  buildTranscript,
  buildErrorBody,
  CONTROLLER_URL,
  createFakeBridge,
  holdAnswer,
  renderApp,
  SIDEBAR_FIXTURE,
  stubApi,
  stubBlockSize,
  stubElementSize,
  THREAD_FIXTURES,
  type Answer,
  type Call,
  type EventBody,
  type TranscriptStep,
} from "../../../../../app/testing";
import { answerTranscriptRead, readTranscriptReads } from "../../../../../app/testing-transcript";
import {
  changeSidePaneLayout,
  forgetSidePaneLayouts,
} from "../../../../../screens/side-pane/use-side-pane";

const THREAD = THREAD_FIXTURES.finished;
const SESSION_ID = THREAD.session.id;

/** How many turns the long thread has: each draws a message and an answer, far more than the view holds. */
const TURNS = 40;

/** Returns the steps of turn `n`: the user's message, then the agent's answer, in one row of text. */
const buildTurnSteps = (n: number): TranscriptStep[] => {
  const turnId = `turn-${String(n)}`;
  const user = { turnId, itemId: `${turnId}-user`, kind: "user_message" } as const;
  const answer = { turnId, itemId: `${turnId}-answer`, kind: "assistant_message" } as const;
  const at = n * 10;
  const body = (event: EventBody): TranscriptStep => [at, event];
  return [
    body({ _tag: "turn.started", turnId, model: "claude-sonnet-5" }),
    body({ _tag: "item.started", ...user, detail: { text: `Question ${String(n)}` } }),
    body({
      _tag: "item.completed",
      ...user,
      status: "completed",
      detail: { text: `Question ${String(n)}` },
    }),
    body({ _tag: "item.started", ...answer }),
    body({
      _tag: "content.delta",
      turnId,
      itemId: answer.itemId,
      streamKind: "assistant_text",
      delta: `Answer ${String(n)}`,
    }),
    body({ _tag: "item.completed", ...answer, status: "completed" }),
    body({ _tag: "turn.completed", turnId, state: "completed" }),
  ];
};

const LONG_THREAD = {
  ...THREAD,
  transcript: buildTranscript(
    SESSION_ID,
    "2026-09-10T09:00:00.000Z",
    Array.from({ length: TURNS }, (_, index) => buildTurnSteps(index + 1)).flat(),
  ),
};

/** Returns the position of the row that carries the text of turn `n`'s answer. */
const findAnswerPosition = (n: number): number =>
  LONG_THREAD.transcript.find(
    (row) => row.event._tag === "content.delta" && row.event.itemId === `turn-${String(n)}-answer`,
  )!.position;

/**
 * Starts the app signed in at `path`, with the long thread's reads. The
 * transcript is answered by `readTranscript` when it is given.
 */
const openApp = async (
  path: string,
  readTranscript?: (call: Call, readNumber: number) => Answer | Promise<Answer>,
) => {
  let reads = 0;
  const calls = stubApi({
    ...buildSidebarHandlers(SIDEBAR_FIXTURE),
    ...buildThreadHandlers(LONG_THREAD),
    ...(readTranscript === undefined
      ? {}
      : {
          [`GET /api/v1/sessions/${SESSION_ID}/transcript`]: (call: Call) => {
            reads += 1;
            return readTranscript(call, reads);
          },
        }),
  });
  const app = await renderApp(
    createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" }),
    { path },
  );
  return { ...app, calls };
};

/**
 * Returns the answer of a controller that holds the long thread's rows up to
 * `lastRow`: the rows after `after`, and no row past `lastRow`.
 */
const answerUpTo =
  (lastRow: { current: number }) =>
  (call: Call): Answer => {
    const answer = answerTranscriptRead(LONG_THREAD)(call);
    const { items } = answer.body as { items: typeof LONG_THREAD.transcript };
    return { body: { items: items.filter((row) => row.position <= lastRow.current) } };
  };

/** Returns the block of the message `text`, the element the mark sits on. */
const findBlock = async (text: string): Promise<Element> =>
  (await screen.findByText(text)).closest(".tx-item")!;

beforeEach(() => {
  stubElementSize(800, 800);
  // Each block measures 100px, so the virtualizer draws a few blocks, not all.
  stubBlockSize(100);
});

afterEach(() => {
  forgetSidePaneLayouts();
  vi.restoreAllMocks();
});

/** Makes a write to the view's `scrollTop` send the scroll event a browser sends. */
const scrollOnWrite = (view: HTMLElement): void => {
  let top = 0;
  Object.defineProperty(view, "scrollTop", {
    configurable: true,
    get: () => top,
    set: (value: number) => {
      top = value;
      setTimeout(() => {
        act(() => {
          view.dispatchEvent(new Event("scroll"));
        });
      }, 0);
    },
  });
};

describe("a thread opened at a position", () => {
  it("opens at the block of the row, marks it, and removes the param", async () => {
    const { router } = await openApp(
      `/threads/${SESSION_ID}?position=${String(findAnswerPosition(20))}`,
    );

    const block = await findBlock("Answer 20");
    // Not at the bottom: the last answer is far below what the transcript draws.
    expect(screen.queryByText(`Answer ${String(TURNS)}`)).toBeNull();
    await waitFor(() => {
      expect(block.getAttribute("data-landed")).toBe("");
    });
    await waitFor(() => {
      expect(router.state.location.search).toEqual({});
    });
    expect(router.state.location.pathname).toBe(`/threads/${SESSION_ID}`);

    // The mark's animation fades it, and it goes by itself when the animation is over.
    await waitFor(() => {
      expect(block.hasAttribute("data-landed")).toBe(false);
    });
  });

  it("lands on the block of a row among the latest turns while the earlier turns are still read", async () => {
    // The thread is longer than the first page from the end, so it opens with
    // its latest turns, under the line about the earlier ones, which counts
    // as a block of the list. The older rows are never answered.
    const olderRows = holdAnswer();
    const { router } = await openApp(
      `/threads/${SESSION_ID}?position=${String(findAnswerPosition(30))}`,
      (call) =>
        new URLSearchParams(call.search).has("cursor")
          ? olderRows.handler()
          : answerTranscriptRead(LONG_THREAD)(call),
    );

    const block = await findBlock("Answer 30");
    await waitFor(() => {
      expect(block.getAttribute("data-landed")).toBe("");
    });
    await waitFor(() => {
      expect(router.state.location.search).toEqual({});
    });
  });

  it.each([-3, 0])(
    "opens at the bottom when the param is %i, which is not a position",
    async (value) => {
      const { router } = await openApp(`/threads/${SESSION_ID}?position=${String(value)}`);

      expect(await screen.findByText(`Answer ${String(TURNS)}`)).toBeTruthy();
      expect(screen.queryByText("Answer 20")).toBeNull();
      expect(router.state.location.search).toEqual({});
    },
  );

  it("stays at the bottom, marks nothing, and removes the param for a row no block draws", async () => {
    // The first row starts the first turn, which draws nothing.
    const { router } = await openApp(
      `/threads/${SESSION_ID}?position=${String(LONG_THREAD.transcript[0]!.position)}`,
    );

    expect(await screen.findByText(`Answer ${String(TURNS)}`)).toBeTruthy();
    await waitFor(() => {
      expect(router.state.location.search).toEqual({});
    });
    expect(document.querySelector("[data-landed]")).toBeNull();
  });

  it("reads the transcript once more for a row the cached rows lack, and lands when the read has it", async () => {
    const lastRow = { current: findAnswerPosition(20) - 1 };
    const refresh = holdAnswer();
    const answerRows = answerUpTo(lastRow);
    let refreshCall: Call | undefined;
    const { router } = await openApp(
      `/threads/${SESSION_ID}?position=${String(findAnswerPosition(20))}`,
      (call, readNumber) => {
        if (readNumber === 1) return answerRows(call);
        refreshCall = call;
        return refresh.handler();
      },
    );

    // The page waits for the read: the param stays and the page is at the bottom.
    expect(await screen.findByText("Answer 19")).toBeTruthy();
    expect(router.state.location.search).not.toEqual({});

    refresh.answer(answerTranscriptRead(LONG_THREAD)(refreshCall!));
    const block = await findBlock("Answer 20");
    await waitFor(() => {
      expect(block.getAttribute("data-landed")).toBe("");
    });
    await waitFor(() => {
      expect(router.state.location.search).toEqual({});
    });
  });

  it("stays at the bottom and removes the param when the read once more lacks the row, and tries again for the same row later", async () => {
    const position = findAnswerPosition(20);
    const lastRow = { current: position - 1 };
    const { router, calls } = await openApp(
      `/threads/${SESSION_ID}?position=${String(position)}`,
      answerUpTo(lastRow),
    );

    expect(await screen.findByText("Answer 19")).toBeTruthy();
    await waitFor(() => {
      expect(router.state.location.search).toEqual({});
    });
    expect(document.querySelector("[data-landed]")).toBeNull();
    // The first read, and one more.
    expect(readTranscriptReads(calls, SESSION_ID)).toHaveLength(2);

    // The row has come since: the same request lands now.
    lastRow.current = Infinity;
    await act(() =>
      router.navigate({
        to: "/threads/$sessionId",
        params: { sessionId: SESSION_ID },
        search: { position },
      }),
    );
    const block = await findBlock("Answer 20");
    await waitFor(() => {
      expect(block.getAttribute("data-landed")).toBe("");
    });
    await waitFor(() => {
      expect(router.state.location.search).toEqual({});
    });
  });

  it("stays at the bottom and removes the param when the read once more fails", async () => {
    const answerRows = answerUpTo({ current: findAnswerPosition(20) - 1 });
    const { router } = await openApp(
      `/threads/${SESSION_ID}?position=${String(findAnswerPosition(20))}`,
      (call, readNumber) =>
        readNumber === 1
          ? answerRows(call)
          : { status: 500, body: buildErrorBody("internal", "The controller failed.") },
    );

    expect(await screen.findByText("Answer 19")).toBeTruthy();
    await waitFor(() => {
      expect(router.state.location.search).toEqual({});
    });
    expect(document.querySelector("[data-landed]")).toBeNull();
  });
});

describe("a thread whose earlier turns arrive while it is open", () => {
  it("keeps the blocks on screen mounted, the same elements, when the earlier turns go in above", async () => {
    // The thread opens with its latest turns, at the bottom; the older rows
    // are held until the test answers them.
    const olderRows = holdAnswer();
    let olderCall: Call | undefined;
    const { context } = await openApp(`/threads/${SESSION_ID}`, (call) => {
      if (!new URLSearchParams(call.search).has("cursor")) {
        return answerTranscriptRead(LONG_THREAD)(call);
      }
      olderCall = call;
      return olderRows.handler();
    });
    const lastBlock = await findBlock(`Answer ${String(TURNS)}`);
    await waitFor(() => {
      expect(olderCall).toBeDefined();
    });

    olderRows.answer(answerTranscriptRead(LONG_THREAD)(olderCall!));
    await waitFor(() => {
      expect(context.queryClient.getQueryData(queryKeys.transcript(SESSION_ID))).toHaveLength(
        LONG_THREAD.transcript.length,
      );
    });

    // Remounting it would close a fold the reader opened in it, and drop
    // the focus inside it.
    expect(lastBlock.isConnected).toBe(true);
    expect(await findBlock(`Answer ${String(TURNS)}`)).toBe(lastBlock);
  });

  it("keeps a reader at the top with the turns they were reading, not the earliest turns", async () => {
    const olderRows = holdAnswer();
    let olderCall: Call | undefined;
    const { context } = await openApp(`/threads/${SESSION_ID}`, (call) => {
      if (!new URLSearchParams(call.search).has("cursor")) {
        return answerTranscriptRead(LONG_THREAD)(call);
      }
      olderCall = call;
      return olderRows.handler();
    });
    await findBlock(`Answer ${String(TURNS)}`);
    const view = screen.getByRole("region", { name: "Transcript" });
    scrollOnWrite(view);
    view.scrollTop = 0;
    // The reader is at the top, where the first of the latest turns shows
    // under the lead.
    await waitFor(() => {
      expect(screen.queryByText(`Answer ${String(TURNS)}`)).toBeNull();
    });
    const [firstQuestion] = within(view).getAllByText(/^Question \d+$/);
    const firstLatest = firstQuestion!.closest(".tx-item")!;
    const question = firstQuestion!.textContent;
    await waitFor(() => {
      expect(olderCall).toBeDefined();
    });

    olderRows.answer(answerTranscriptRead(LONG_THREAD)(olderCall!));
    await waitFor(() => {
      expect(context.queryClient.getQueryData(queryKeys.transcript(SESSION_ID))).toHaveLength(
        LONG_THREAD.transcript.length,
      );
    });

    // The earliest turns went in above it, out of view, and the block the
    // reader was on is still drawn, the same element.
    expect(firstLatest.isConnected).toBe(true);
    expect(screen.queryByText("Question 1")).toBeNull();
    expect((await screen.findByText(question)).closest(".tx-item")).toBe(firstLatest);
  });
});

describe("a thread that is already open", () => {
  it("jumps to the row of a new position, marks the block, and removes the param", async () => {
    const { router } = await openApp(`/threads/${SESSION_ID}`);
    expect(await screen.findByText(`Answer ${String(TURNS)}`)).toBeTruthy();
    scrollOnWrite(screen.getByRole("region", { name: "Transcript" }));

    await act(() =>
      router.navigate({
        to: "/threads/$sessionId",
        params: { sessionId: SESSION_ID },
        search: { position: findAnswerPosition(8) },
      }),
    );

    const block = await findBlock("Answer 8");
    await waitFor(() => {
      expect(block.getAttribute("data-landed")).toBe("");
    });
    await waitFor(() => {
      expect(router.state.location.search).toEqual({});
    });
    // The jump took the view off the bottom, and the list does not follow new rows back there.
    expect(screen.queryByText(`Answer ${String(TURNS)}`)).toBeNull();
  });
});

describe("a thread whose side pane is maximized", () => {
  it("returns to the split, keeps the pane's tab, and lands where the reader can see it", async () => {
    const workKey = resolveWorkKey(THREAD.session);
    const { router } = await openApp(`/threads/${SESSION_ID}`);
    expect(await screen.findByText(`Answer ${String(TURNS)}`)).toBeTruthy();
    scrollOnWrite(screen.getByRole("region", { name: "Transcript" }));
    act(() => {
      changeSidePaneLayout(workKey, (current) => toggleSidePaneTab(current, SUBAGENTS_TAB));
    });
    const pane = await screen.findByRole("complementary", { name: "Side pane" });
    act(() => {
      changeSidePaneLayout(workKey, toggleSidePaneMaximized);
    });
    expect(pane.classList.contains("is-maximized")).toBe(true);

    await act(() =>
      router.navigate({
        to: "/threads/$sessionId",
        params: { sessionId: SESSION_ID },
        search: { position: findAnswerPosition(8) },
      }),
    );

    await waitFor(() => {
      expect(pane.classList.contains("is-maximized")).toBe(false);
    });
    expect(within(pane).getByRole("tab", { name: "Subagents" }).getAttribute("aria-selected")).toBe(
      "true",
    );
    expect(document.querySelector(".thread-split-main")!.hasAttribute("inert")).toBe(false);
    const block = await findBlock("Answer 8");
    await waitFor(() => {
      expect(block.getAttribute("data-landed")).toBe("");
    });
  });
});
