/**
 * Tests the Inbox's pane through the rendered app: the asks of a thing as
 * sections, which one is current and how `[` and `]` step between them, an
 * answer that acts on the source being held for eight seconds with Undo,
 * Done, the one quiet line for blocks that cannot be read, and the pane of a
 * selection.
 */
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { buildFakeInboxDetail } from "@hercule/client-core/inbox/testing";
import type { EntitySignalLine, InboxThing, Signal } from "@hercule/contract";
import {
  buildErrorBody,
  buildThreadHandlers,
  holdAnswer,
  setVisibility,
  stubElementSize,
  stubIntersectionObserver,
  THREAD_FIXTURES,
  type Call,
} from "../../../app/testing";
import {
  BASKET,
  LOYALTY,
  OUTLINE,
  SLOTS,
  buildThingId,
  defaultInbox,
  openInbox,
  type FakeInbox,
} from "./-inbox.testing";

beforeEach(() => {
  stubIntersectionObserver();
  stubElementSize(400, 600);
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  setVisibility("visible");
  localStorage.clear();
});

const REVIEW_KIND = "acme/review-requested";
const MENTION_KIND = "acme/mentioned";
const REVIEW_ASK = buildThingId(201);
const MENTION_ASK = buildThingId(202);
const ACT_REVIEW = `POST /api/v1/signals/${REVIEW_ASK}/act`;
const MARK_DONE = "POST /api/v1/signals/mark-done";
const HOLD_MS = 8_000;

/** Builds the line a thing's read holds for one of its signals. */
const buildLine = (id: string, kind: string, say: string, createdAt: string): EntitySignalLine => ({
  id,
  kind,
  title: say,
  priority: "normal",
  status: "open",
  createdAt,
  say: { say, tone: "plain" },
  asks: true,
  asker: say.split(" ")[0]!,
});

const REVIEW_LINE = buildLine(
  REVIEW_ASK,
  REVIEW_KIND,
  "Mei asked for your review",
  "2026-11-07T09:00:00.000Z",
);
const MENTION_LINE = buildLine(
  MENTION_ASK,
  MENTION_KIND,
  "Omar mentioned you",
  "2026-11-07T10:00:00.000Z",
);

/** Builds the signal `signal.read` returns: Approve (suggested, acts on the source), Reply, and Done. */
const buildSignal = (id: string, kind: string, title: string): Signal => ({
  id,
  kind,
  origin: { type: "api", actor: "user", eventIds: [], reason: "Test" },
  title,
  priority: "normal",
  blocks: [],
  actions: [
    {
      id: "approve",
      label: "Approve",
      primary: true,
      operation: { op: "acme/pr.approve", input: {} },
      describeLine: [{ kind: "text", text: "Approves the pull request" }],
    },
    {
      id: "reply",
      label: "Reply…",
      operation: { op: "acme/pr.comment", input: { body: "" } },
      field: { name: "body", placeholder: "Write a reply" },
    },
    { id: "done", label: "Done", operation: null },
  ],
  match: {},
  status: "open",
  createdAt: "2026-11-07T09:00:00.000Z",
});

/** Returns the detail of `thing` with `lines` as its open signals. */
const withAsks = (thing: InboxThing, lines: readonly EntitySignalLine[]) => ({
  body: {
    ...buildFakeInboxDetail(thing),
    signals: [...lines],
    openCount: lines.length,
    signalCount: lines.length,
  },
});

/** The handlers of a pane whose first thing holds a review request and a mention. */
const askHandlers = (extra: Record<string, unknown> = {}) => ({
  [`GET /api/v1/external-entities/${SLOTS.id}`]: () => withAsks(SLOTS, [REVIEW_LINE, MENTION_LINE]),
  [`GET /api/v1/external-entities/${SLOTS.id}/blocks`]: { body: { blocks: [] } },
  [`GET /api/v1/signals/${REVIEW_ASK}`]: { body: buildSignal(REVIEW_ASK, REVIEW_KIND, "Review") },
  [`GET /api/v1/signals/${MENTION_ASK}`]: {
    body: buildSignal(MENTION_ASK, MENTION_KIND, "Mention"),
  },
  [ACT_REVIEW]: { body: { ...buildSignal(REVIEW_ASK, REVIEW_KIND, "Review"), status: "resolved" } },
  ...extra,
});

/** Opens the Inbox on `inbox` with the pane's asks, and waits for the current ask's answers. */
const open = async (change: (inbox: FakeInbox) => void = () => undefined, extra = {}) => {
  const inbox = defaultInbox();
  change(inbox);
  const opened = await openInbox(inbox, askHandlers(extra) as Parameters<typeof openInbox>[1]);
  await screen.findByRole("button", { name: /^Approve/ });
  return {
    ...opened,
    inbox,
    user: userEvent.setup(),
  };
};

const callsTo = (calls: readonly Call[], path: string): readonly Call[] =>
  calls.filter((call) => `${call.method} ${call.path}` === path);

/** Returns what the undo line says now. */
const readUndoLine = (): string =>
  document.querySelector(".ib .undo-line .undo-text")?.textContent ?? "";

/** Returns the words of the ask that is current, which is the one that is unfolded. */
const readCurrentAsk = (): string =>
  document.querySelector('#inbox-pane [aria-current="true"] .sig-say')?.textContent ?? "";

/** Returns the heads of the asks that are unfolded. */
const listOpenAsks = (): HTMLElement[] =>
  within(document.getElementById("inbox-pane")!).queryAllByRole("button", { expanded: true });

/** Presses the undo key, directly, because user-event cannot run while the clock is faked. */
const pressUndo = (): void => {
  fireEvent.keyDown(document.body, { key: "z", metaKey: true });
};

/** Lets time pass in the app: the pane's timers and the requests they start. */
const pass = (ms: number): Promise<void> =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

/** Opens the review ask as the current one and fakes the app's timers from then on. With `pressReturn`, answers it with Return. */
const answerWithReturn = async (pressReturn = true) => {
  const opened = await open((inbox) => {
    inbox.outline = {
      ...OUTLINE,
      savedQueries: OUTLINE.savedQueries.map((query) =>
        query.id === "waits" ? { ...query, signalKinds: [REVIEW_KIND] } : query,
      ),
    };
  });
  await screen.findByText("Approves the pull request");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  // user-event waits on a real timer, which the faked clock never fires: press the key directly.
  if (pressReturn) fireEvent.keyDown(document.body, { key: "Enter" });
  return opened;
};

describe("the Task and asks of a thing", () => {
  it("shows a Task on the thing with View task and hides Take on/Start a thread", async () => {
    await open((inbox) => {
      const task = { id: buildThingId(900), title: "Speed up slot lookups", workingThreadCount: 2 };
      inbox.lists.waits = [{ ...SLOTS, task }, LOYALTY, BASKET];
    });
    const pane = within(document.getElementById("inbox-pane")!);

    expect(pane.getByText("Speed up slot lookups")).toBeTruthy();
    expect(pane.getByText("2 threads working")).toBeTruthy();
    expect(pane.getByRole("button", { name: /View task/ })).toBeTruthy();
    expect(pane.queryByRole("button", { name: "Take on" })).toBeNull();
    expect(pane.queryByRole("button", { name: "Start a thread" })).toBeNull();
  });

  it("unfolds the newest ask, steps with [ and ] stopping at ends, and respects saved query kind", async () => {
    const { user } = await open();
    expect(readCurrentAsk()).toBe("Omar mentioned you");
    expect(listOpenAsks()).toHaveLength(1);

    await user.keyboard("]");
    await waitFor(() => {
      expect(readCurrentAsk()).toBe("Mei asked for your review");
    });
    await user.keyboard("]");
    expect(readCurrentAsk()).toBe("Mei asked for your review");
    await user.keyboard("[[");
    await waitFor(() => {
      expect(readCurrentAsk()).toBe("Omar mentioned you");
    });

    cleanup();
    await open(reviewOutline);
    expect(readCurrentAsk()).toBe("Mei asked for your review");
  });
});

describe("an answer that acts on the source", () => {
  it("is held for eight seconds on Return, pauses while undo line is focused, sends once, and rejects late Undo", async () => {
    const { calls } = await answerWithReturn();
    const line = document.querySelector<HTMLElement>(".ib .undo-line")!;
    expect(readUndoLine()).toMatch(/^Approve .* on .*\. Sends in 8s\.$/);

    fireEvent.focusIn(line);
    await pass(HOLD_MS + 4_000);
    expect(callsTo(calls, ACT_REVIEW)).toHaveLength(0);

    fireEvent.focusOut(line);
    await pass(0);
    expect(callsTo(calls, ACT_REVIEW)).toHaveLength(1);
    expect(callsTo(calls, ACT_REVIEW)[0]!.body).toEqual({ actionId: "approve" });
    expect(screen.queryByRole("button", { name: /^Approve/ })).toBeNull();

    pressUndo();
    await pass(0);
    expect(readUndoLine()).toMatch(/^Already sent to /);
    expect(callsTo(calls, ACT_REVIEW)).toHaveLength(1);
  });

  it("is cancelled by Undo within the hold, and the thing is current again", async () => {
    const { calls } = await answerWithReturn();
    expect(screen.getAllByRole("treeitem")).toHaveLength(3);

    pressUndo();
    await pass(HOLD_MS);

    expect(callsTo(calls, ACT_REVIEW)).toHaveLength(0);
    expect(readUndoLine()).toContain("Not sent");
    expect(screen.getByRole("treeitem", { name: new RegExp(SLOTS.title) }).tabIndex).toBe(0);
  });
});

/** Types `words` into the reply box of the current ask and sends them with the box's own key. */
const sendReply = (words: string): void => {
  fireEvent.click(document.querySelector<HTMLElement>("[data-answer='reply']")!);
  const box = screen.getByRole("textbox");
  fireEvent.change(box, { target: { value: words } });
  fireEvent.keyDown(box, { key: "Enter", metaKey: true });
};

describe("a reply", () => {
  it("keeps draft across Esc, reopens with words on Undo during hold even over a selection, and sends after hold", async () => {
    const { calls } = await answerWithReturn(false);
    // Draft is preserved across closing and reopening the reply box.
    fireEvent.click(document.querySelector<HTMLElement>("[data-answer='reply']")!);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Looks good to me" } });
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" });
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.click(document.querySelector<HTMLElement>("[data-answer='reply']")!);
    const box = screen.getByRole<HTMLTextAreaElement>("textbox");
    expect(box.value).toBe("Looks good to me");

    fireEvent.keyDown(box, { key: "Enter", metaKey: true });
    expect(readUndoLine()).toMatch(/^Reply to Mei on .*\. Sends in 8s\.$/);
    // Making a selection during hold still restores the reply box on Undo.
    fireEvent.keyDown(document.body, { key: "j", shiftKey: true });
    await pass(0);
    expect(
      within(document.getElementById("inbox-pane")!).getByText("2 things selected"),
    ).toBeTruthy();

    pressUndo();
    await pass(0);
    expect(callsTo(calls, ACT_REVIEW)).toHaveLength(0);
    const restored = screen.getByRole<HTMLTextAreaElement>("textbox");
    expect(restored.value).toBe("Looks good to me");
    expect(document.activeElement).toBe(restored);

    fireEvent.keyDown(restored, { key: "Enter", metaKey: true });
    await pass(HOLD_MS);
    await pass(0);
    expect(callsTo(calls, ACT_REVIEW)[0]!.body).toEqual({
      actionId: "reply",
      text: "Looks good to me",
    });
    pressUndo();
    await pass(0);
    expect(readUndoLine()).toMatch(/^Already sent to /);
    expect(screen.queryByRole("textbox")).toBeNull();
  });
});

describe("Done", () => {
  it("ends the ask at once with signal.markDone and says it cannot be undone here", async () => {
    const { calls, user } = await open(undefined, {
      [MARK_DONE]: { body: { done: [MENTION_ASK], skipped: [] } },
    });

    await user.click(screen.getByRole("button", { name: "Done" }));

    await waitFor(() => {
      expect(callsTo(calls, MARK_DONE)).toHaveLength(1);
    });
    expect(callsTo(calls, MARK_DONE)[0]!.body).toEqual({ signalIds: [MENTION_ASK] });
    await waitFor(() => {
      expect(readUndoLine()).toContain("can’t be undone here");
    });
  });
});

describe("the blocks of the source", () => {
  it("says so in one quiet line when the source cannot be read, and the asks still answer", async () => {
    await open(undefined, {
      [`GET /api/v1/external-entities/${SLOTS.id}/blocks`]: {
        status: 409,
        body: buildErrorBody("invalid_state", "The source could not be read."),
      },
    });

    expect(await screen.findByText(/couldn't be read just now\./)).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Approve/ })).toBeTruthy();
  });

  it("reads them once on the way back from a thread within the minute", async () => {
    const thread = THREAD_FIXTURES.finished;
    const { calls, router } = await open(undefined, buildThreadHandlers(thread));
    const blocks = `GET /api/v1/external-entities/${SLOTS.id}/blocks`;
    await waitFor(() => {
      expect(callsTo(calls, blocks)).toHaveLength(1);
    });
    const inbox = router.state.location.href;

    await act(() =>
      router.navigate({ to: "/threads/$sessionId", params: { sessionId: thread.session.id } }),
    );
    await screen.findByRole("textbox", { name: "Message" });
    await act(() => router.navigate({ href: inbox }));
    await screen.findByRole("button", { name: /^Approve/ });
    await act(() => new Promise((resolve) => setTimeout(resolve, 500)));
    expect(callsTo(calls, blocks)).toHaveLength(1);
  });
});

describe("the read of the current ask and stepping", () => {
  it("debounces ask reads while walking with J, starts read on Return if unread, and answers immediately if cached", async () => {
    const passedAsk = buildThingId(203);
    const restedAsk = buildThingId(204);
    const readsOf = (calls: readonly Call[], id: string) =>
      callsTo(calls, `GET /api/v1/signals/${id}`);
    const { calls } = await open(reviewOutline, {
      [`GET /api/v1/external-entities/${LOYALTY.id}`]: () =>
        withAsks(LOYALTY, [
          buildLine(passedAsk, MENTION_KIND, "Omar mentioned you", "2026-11-07T10:00:00.000Z"),
        ]),
      [`GET /api/v1/external-entities/${BASKET.id}`]: () =>
        withAsks(BASKET, [
          buildLine(restedAsk, MENTION_KIND, "Tessa mentioned you", "2026-11-07T10:00:00.000Z"),
        ]),
      [`GET /api/v1/signals/${passedAsk}`]: {
        body: buildSignal(passedAsk, MENTION_KIND, "Mention"),
      },
      [`GET /api/v1/signals/${restedAsk}`]: {
        body: buildSignal(restedAsk, MENTION_KIND, "Mention"),
      },
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    fireEvent.keyDown(document.body, { key: "j" });
    await pass(100);
    // Pressing Return on an unread ask fetches it immediately without answering.
    fireEvent.keyDown(document.body, { key: "Enter" });
    await pass(0);
    expect(readsOf(calls, passedAsk)).toHaveLength(1);
    expect(readUndoLine()).not.toMatch(/Approve/);

    fireEvent.keyDown(document.body, { key: "j" });
    await pass(100);
    expect(readsOf(calls, restedAsk)).toHaveLength(0);
    await pass(300);
    expect(readsOf(calls, restedAsk)).toHaveLength(1);

    // Stepping back to cached SLOTS answers immediately without waiting for rest.
    fireEvent.keyDown(document.body, { key: "k" });
    fireEvent.keyDown(document.body, { key: "k" });
    fireEvent.keyDown(document.body, { key: "Enter" });
    await pass(0);
    expect(readUndoLine()).toMatch(/Approve/);
  });
});

describe("a selection", () => {
  it("shows selection pane, rejects O, opens a member on click, and dismisses all on E", async () => {
    const open$ = vi.spyOn(window, "open").mockReturnValue(null);
    const { user, calls } = await open(undefined, {
      "POST /api/v1/external-entities/dismiss": { body: {} },
    });
    const pane = document.getElementById("inbox-pane")!;

    await user.keyboard("{Shift>}j{/Shift}");
    expect(await within(pane).findByText("2 things selected")).toBeTruthy();

    await user.keyboard("o");
    expect(open$).not.toHaveBeenCalled();
    expect(readUndoLine()).toMatch(/^O opens one thing\./);
    open$.mockRestore();

    await user.click(within(pane).getByRole("button", { name: new RegExp(SLOTS.title) }));
    expect(
      await within(pane).findByRole("heading", { name: new RegExp(SLOTS.title) }),
    ).toBeTruthy();

    await user.keyboard("{Shift>}j{/Shift}");
    await within(pane).findByText("2 things selected");
    await user.keyboard("e");
    await waitFor(() => {
      expect(callsTo(calls, "POST /api/v1/external-entities/dismiss")).toHaveLength(1);
    });
    expect(
      (callsTo(calls, "POST /api/v1/external-entities/dismiss")[0]!.body as { ids: string[] }).ids,
    ).toHaveLength(2);
  });
});

describe("the asks and blocks of the thing before", () => {
  it("get no answer from Return, and its blocks wait for the new thing's own read", async () => {
    const detail = holdAnswer();
    const { calls, user } = await open(undefined, {
      [`GET /api/v1/external-entities/${LOYALTY.id}`]: detail.handler,
      [`GET /api/v1/external-entities/${LOYALTY.id}/blocks`]: {
        body: { blocks: [{ type: "text", markdown: "Loyalty blocks" }] },
      },
    });

    await user.keyboard("j");
    await waitFor(() => {
      expect(callsTo(calls, `GET /api/v1/external-entities/${LOYALTY.id}/blocks`)).toHaveLength(1);
    });
    await user.keyboard("{Enter}");

    expect(document.querySelector(".ib-pane-content")?.getAttribute("aria-busy")).toBe("true");
    expect(screen.queryByText("Loyalty blocks")).toBeNull();
    expect(callsTo(calls, ACT_REVIEW)).toHaveLength(0);

    detail.answer({ body: buildFakeInboxDetail(LOYALTY) });
    expect(await screen.findByText("Loyalty blocks")).toBeTruthy();
  });
});

describe("an answer that fails after the user dismissed its thing", () => {
  it("leaves the dismissal alone", async () => {
    const markDone = holdAnswer();
    const { calls, user } = await open(undefined, {
      [MARK_DONE]: markDone.handler,
      "POST /api/v1/external-entities/dismiss": { body: {} },
    });
    await user.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => {
      expect(callsTo(calls, MARK_DONE)).toHaveLength(1);
    });
    await user.keyboard("k");
    await user.keyboard("e");
    await waitFor(() => {
      expect(screen.getAllByRole("treeitem")).toHaveLength(2);
    });

    markDone.answer({
      status: 409,
      body: buildErrorBody("invalid_state", "The source said no."),
    });

    await waitFor(() => {
      expect(readUndoLine()).toMatch(/was not sent to/);
    });
    expect(screen.queryByRole("treeitem", { name: new RegExp(SLOTS.title) })).toBeNull();
  });
});

describe("a folded current ask", () => {
  const THIRD_ASK = buildThingId(203);
  const THIRD_LINE = buildLine(
    THIRD_ASK,
    MENTION_KIND,
    "Tessa mentioned you",
    "2026-11-07T08:00:00.000Z",
  );

  it("unfolds on Return without answering, steps from folded ask with ], and unfolds replacement ask on live push", async () => {
    const state = { lines: [REVIEW_LINE, MENTION_LINE, THIRD_LINE] };
    const { calls, live, user } = await open(undefined, {
      [`GET /api/v1/external-entities/${SLOTS.id}`]: () => withAsks(SLOTS, state.lines),
      [`GET /api/v1/signals/${THIRD_ASK}`]: { body: buildSignal(THIRD_ASK, MENTION_KIND, "Third") },
    });
    await user.keyboard("]");
    await waitFor(() => {
      expect(readCurrentAsk()).toBe("Mei asked for your review");
    });
    await user.click(
      document.querySelector<HTMLElement>('#inbox-pane [aria-current="true"] .sig-head')!,
    );
    expect(listOpenAsks()).toHaveLength(0);

    await user.keyboard("{Enter}");
    await waitFor(() => {
      expect(listOpenAsks()).toHaveLength(1);
    });
    expect(callsTo(calls, ACT_REVIEW)).toHaveLength(0);

    await user.click(
      document.querySelector<HTMLElement>('#inbox-pane [aria-current="true"] .sig-head')!,
    );
    await user.keyboard("]");
    await waitFor(() => {
      expect(readCurrentAsk()).toBe("Tessa mentioned you");
    });

    await user.click(
      document.querySelector<HTMLElement>('#inbox-pane [aria-current="true"] .sig-head')!,
    );
    state.lines = [REVIEW_LINE];
    act(() => {
      live.pushInvalidation("externalEntity", [SLOTS.id]);
    });
    await waitFor(() => {
      expect(readCurrentAsk()).toBe("Mei asked for your review");
    });
    expect(listOpenAsks()).toHaveLength(1);
  });
});

/** Makes the Inbox's frame report `width`, so a width under 760 stacks the pane over the list. Returns the way back. */
const stubFrameWidth = (width: number): void => {
  const before = globalThis.ResizeObserver;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      readonly callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
      }
      observe(): void {
        this.callback([{ contentRect: { width } } as ResizeObserverEntry], this);
      }
      unobserve(): void {}
      disconnect(): void {}
    },
  );
  onTestFinished(() => {
    vi.stubGlobal("ResizeObserver", before);
  });
};

const reviewOutline = (inbox: FakeInbox): void => {
  inbox.outline = {
    ...OUTLINE,
    savedQueries: OUTLINE.savedQueries.map((query) =>
      query.id === "waits" ? { ...query, signalKinds: [REVIEW_KIND] } : query,
    ),
  };
};

describe("a stacked pane", () => {
  it("reads no ask while closed and reopens when Undo takes back a held reply", async () => {
    stubFrameWidth(500);
    const inbox = defaultInbox();
    reviewOutline(inbox);
    const { calls } = await openInbox(inbox, askHandlers() as Parameters<typeof openInbox>[1]);
    const user = userEvent.setup();
    await user.keyboard("{Enter}");
    await screen.findByText("Approves the pull request");

    await user.keyboard("{Escape}");
    const mentionReadsBefore = callsTo(calls, `GET /api/v1/signals/${MENTION_ASK}`).length;
    await user.keyboard("]");
    expect(callsTo(calls, `GET /api/v1/signals/${MENTION_ASK}`)).toHaveLength(mentionReadsBefore);

    await user.keyboard("{Enter}");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    sendReply("Looks good to me");
    fireEvent.keyDown(document.body, { key: "Escape" });
    const pane = document.getElementById("inbox-pane")!;
    expect(pane.hasAttribute("inert")).toBe(true);

    pressUndo();
    await pass(0);
    const box = screen.getByRole<HTMLTextAreaElement>("textbox");
    expect(pane.hasAttribute("inert")).toBe(false);
    expect(box.value).toBe("Looks good to me");
  });
});

describe("answers that were not sent", () => {
  const refused = {
    [ACT_REVIEW]: { status: 409, body: buildErrorBody("invalid_state", "The source said no.") },
  };

  it("shows failed answer across asks and offers Discard once its ask is no longer open", async () => {
    const state = { lines: [REVIEW_LINE, MENTION_LINE] };
    const { live, user } = await open(reviewOutline, {
      ...refused,
      [`GET /api/v1/external-entities/${SLOTS.id}`]: () => withAsks(SLOTS, state.lines),
    });
    await screen.findByText("Approves the pull request");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    sendReply("Looks good to me");
    await pass(HOLD_MS);
    await pass(0);
    vi.useRealTimers();
    await screen.findByRole("alert");

    await user.keyboard("[[");
    await waitFor(() => {
      expect(readCurrentAsk()).toBe("Omar mentioned you");
    });
    expect(screen.getByRole("button", { name: "Send again" })).toBeTruthy();

    state.lines = [MENTION_LINE];
    act(() => {
      live.pushInvalidation("externalEntity", [SLOTS.id]);
    });
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Send again" })).toBeNull();
    });
    const alert = screen.getByRole("alert");
    expect(within(alert).getByText("Looks good to me")).toBeTruthy();
    await user.click(within(alert).getByRole("button", { name: "Discard" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("refuses Send again while offline and keeps the saved answer", async () => {
    let isUnreachable = false;
    const { live, user } = await open(reviewOutline, {
      ...refused,
      "POST /api/v1/auth/ws-ticket": () =>
        isUnreachable
          ? { status: 503, body: buildErrorBody("unavailable", "The controller is down.") }
          : { body: { ticket: "ws-ticket" } },
    });
    await screen.findByText("Approves the pull request");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fireEvent.keyDown(document.body, { key: "Enter" });
    await pass(HOLD_MS);
    await pass(0);
    vi.useRealTimers();
    await screen.findByRole("alert");

    isUnreachable = true;
    act(() => {
      live.drop();
    });
    await screen.findByText(/Offline/);
    await user.click(screen.getByRole("button", { name: "Send again" }));
    expect(readUndoLine()).toMatch(/^You are offline, so that was not done\./);
    expect(screen.getByRole("button", { name: "Send again" })).toBeTruthy();
  });
});
