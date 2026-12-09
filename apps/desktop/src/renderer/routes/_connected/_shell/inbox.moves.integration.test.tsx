/**
 * Tests the Inbox's keys and moves through the rendered app: walking and
 * selecting, Dismiss with its one Undo, Take on that keeps the row until the
 * list is read again, the hand-off with one workflow and with several, the
 * refusals the undo line says, the keys that do nothing outside the list, the
 * saved-query digits, and the offline refusal.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { buildWorkflowOffer } from "@hercule/client-core/inbox/testing";
import type { HandOffUndo } from "@hercule/contract";
import {
  buildErrorBody,
  neverAnswer,
  setVisibility,
  stubElementSize,
  stubIntersectionObserver,
  type Call,
} from "../../../app/testing";
import {
  BASKET,
  LOYALTY,
  SLOTS,
  defaultInbox,
  openInbox,
  readQueries,
  request,
  type FakeInbox,
} from "./-inbox.testing";

beforeEach(() => {
  stubIntersectionObserver();
  stubElementSize(400, 600);
});

afterEach(() => {
  cleanup();
  setVisibility("visible");
  localStorage.clear();
});

const BASE = "POST /api/v1/external-entities";
const DISMISS = `${BASE}/dismiss`;
const RESTORE = `${BASE}/restore`;
const takeOnPath = (id: string): string => `${BASE}/${id}/take-on`;
const TAKE_ON_TOGETHER = `${BASE}/take-on`;
const UNDO_TAKE_ON_TOGETHER = `${BASE}/take-on/undo`;
const undoTakeOnPath = (id: string): string => `${BASE}/${id}/take-on/undo`;
const handOffPath = (id: string): string => `${BASE}/${id}/hand-off`;
const RUN_ID = "01a1b576-c999-7000-8000-000000000901";
const TASK_ID = "01a1b576-c999-7000-8000-000000000902";
const RECORD_ID = "01a1b576-c999-7000-8000-000000000903";
const UNDO_HAND_OFF = `${BASE}/handoffs/${RUN_ID}/undo`;

const REVIEW = {
  ...buildWorkflowOffer("Review PR", ["acme/review-requested"]),
  workflowId: "01a1b576-c999-7000-8000-000000000801",
};
const REPAIR = {
  ...buildWorkflowOffer("Repair the build", ["acme/checks-failed"]),
  workflowId: "01a1b576-c999-7000-8000-000000000802",
};

/** Returns the calls to `path`, in order. */
const callsTo = (calls: readonly Call[], path: string): readonly Call[] =>
  calls.filter((call) => `${call.method} ${call.path}` === path);

const getRow = (title: string): HTMLElement =>
  screen.getByRole("treeitem", { name: new RegExp(title) });

/** Returns what the undo line says now, with the title it ends on. */
const readUndoLine = (): string =>
  document.querySelector(".ib .undo-line .undo-text")?.textContent ?? "";

const waitForUndoLine = (text: string): Promise<void> =>
  waitFor(() => {
    expect(readUndoLine()).toContain(text);
  });

/** Opens the Inbox with the three review requests, and waits for them to be drawn. */
const open = async (
  change: (inbox: FakeInbox) => void = () => undefined,
  handlers: Parameters<typeof openInbox>[1] = {},
) => {
  const inbox = defaultInbox();
  change(inbox);
  let isUnreachable = false;
  const opened = await openInbox(inbox, {
    [DISMISS]: (call) => {
      // As the controller does: a dismissed thing is gone from every later read. A fake that kept
      // listing it would make the app show it again as an arrival, and a test that waits for the
      // empty list would pass or fail by the order of two reads.
      const dismissed = new Set((call.body as { ids: readonly string[] }).ids);
      for (const [name, things] of Object.entries(inbox.lists)) {
        inbox.lists[name] = things.filter((thing) => !dismissed.has(thing.id));
      }
      return { body: {} };
    },
    ...handlers,
    "POST /api/v1/auth/ws-ticket": () =>
      isUnreachable
        ? { status: 503, body: buildErrorBody("unavailable", "The controller is down.") }
        : { body: { ticket: "ws-ticket" } },
  });
  await screen.findByRole("treeitem", { name: /Cache delivery slot lookups/ });
  /**
   * Drops the live connection and keeps the controller unreachable. Without
   * that, the app reconnects after about a second and a slow machine can lose
   * the offline state before the test has looked at it.
   */
  const dropConnection = (): void => {
    isUnreachable = true;
    act(() => {
      opened.live.drop();
    });
  };
  return { ...opened, inbox, dropConnection, user: userEvent.setup() };
};

describe("walking and selecting", () => {
  it("walks with J/K/arrows, selects ranges and select-all, and clears with Esc", async () => {
    const { user } = await open();

    await user.keyboard("j");
    expect(document.activeElement).toBe(getRow(LOYALTY.title));
    await user.keyboard("{ArrowDown}k");
    expect(document.activeElement).toBe(getRow(LOYALTY.title));

    await user.keyboard("{Shift>}j{/Shift}");
    expect(screen.getByText("selected").parentElement!.textContent).toContain("2");
    await user.keyboard("{Shift>}k{/Shift}");
    expect(screen.getByText("selected").parentElement!.textContent).toContain("1");
    await user.keyboard("{Control>}a{/Control}");
    expect(getRow(BASKET.title).getAttribute("aria-selected")).toBe("true");
    await user.keyboard("{Escape}");
    expect(getRow(BASKET.title).getAttribute("aria-selected")).toBe("false");
  });

  it("ignores single keys in the rail, picks saved queries with digits, and takes in arrivals with dot", async () => {
    const { user, calls, live, inbox } = await open();
    await waitFor(() => {
      expect(live.readTopics()).toContain("externalEntity");
    });
    const arrival = request(4, "Bump the checkout SDK", "Noa");
    inbox.lists.waits = [SLOTS, LOYALTY, BASKET, arrival];
    act(() => {
      live.pushInvalidation("externalEntity", [arrival.id]);
    });
    await screen.findByRole("button", { name: /1 new/ });
    await user.keyboard(".");
    expect(await screen.findByRole("treeitem", { name: /Bump the checkout SDK/ })).toBeTruthy();

    within(screen.getByRole("navigation", { name: "Inbox lists" }))
      .getAllByRole("button")[0]!
      .focus();
    await user.keyboard("ejx");
    expect(callsTo(calls, DISMISS)).toHaveLength(0);

    await user.keyboard("2");
    await screen.findByRole("heading", { name: "Mine" });
    await user.keyboard("3");
    await screen.findByRole("heading", { name: "Updates" });
  });
});

describe("Dismiss", () => {
  it("dismisses a thing or a selection with Undo restoring it, and respects row-button selection rules", async () => {
    const { user, calls } = await open(undefined, {
      [DISMISS]: { body: {} },
      [RESTORE]: { body: {} },
    });

    await user.keyboard("e");
    expect(screen.queryByRole("treeitem", { name: /Cache delivery slot lookups/ })).toBeNull();
    expect(document.activeElement).toBe(getRow(LOYALTY.title));
    await waitForUndoLine("Dismissed");
    expect(callsTo(calls, DISMISS)[0]?.body).toEqual({ ids: [SLOTS.id] });

    await user.click(
      within(document.querySelector<HTMLElement>(".ib .undo-line")!).getByRole("button", {
        name: /Undo/,
      }),
    );
    await screen.findByRole("treeitem", { name: /Cache delivery slot lookups/ });
    expect(callsTo(calls, RESTORE)[0]?.body).toEqual({ ids: [SLOTS.id] });

    // Row button on an unselected row dismisses only that row, preserving selection elsewhere.
    await user.keyboard("x");
    const basket = getRow(BASKET.title);
    await user.hover(basket);
    await user.click(within(basket).getByRole("button", { name: "Dismiss", hidden: true }));
    expect(callsTo(calls, DISMISS)[1]?.body).toEqual({ ids: [BASKET.id] });
    expect(getRow(SLOTS.title).getAttribute("aria-selected")).toBe("true");

    // Dismissing a selection sends one batch call and Undo restores the same ids.
    await user.keyboard("jx");
    await user.keyboard("e");
    await waitForUndoLine("Dismissed 2 things");
    expect(callsTo(calls, DISMISS)[2]?.body).toEqual({ ids: [SLOTS.id, LOYALTY.id] });
    await user.click(
      within(document.querySelector<HTMLElement>(".ib .undo-line")!).getByRole("button", {
        name: /Undo/,
      }),
    );
    expect(callsTo(calls, RESTORE)[1]?.body).toEqual({ ids: [SLOTS.id, LOYALTY.id] });
  });

  it("puts the rows back and says why when the controller refuses", async () => {
    const { user } = await open(undefined, {
      [DISMISS]: { status: 500, body: buildErrorBody("internal", "The database is locked.") },
    });

    await user.keyboard("e");

    await waitForUndoLine("was not dismissed, so it is back: The database is locked");
    expect(
      await screen.findByRole("treeitem", { name: /Cache delivery slot lookups/ }),
    ).toBeTruthy();
  });

  it("dismisses a thing again after a new ask brought it back, and sends the second dismissal", async () => {
    const { user, calls, live, inbox } = await open(undefined, { [DISMISS]: { body: {} } });
    await waitFor(() => {
      expect(live.readTopics()).toContain("externalEntity");
    });
    await user.keyboard("e");
    await waitFor(() => {
      expect(callsTo(calls, DISMISS)).toHaveLength(1);
    });
    inbox.lists.waits = [LOYALTY, BASKET];
    const readsBeforePush = readQueries(calls).length;
    act(() => {
      live.pushInvalidation("externalEntity", [SLOTS.id]);
    });
    await waitFor(() => {
      expect(readQueries(calls).length).toBeGreaterThan(readsBeforePush);
    });
    await act(async () => {
      await Promise.resolve();
    });
    inbox.lists.waits = [{ ...SLOTS, askCount: 2 }, LOYALTY, BASKET];
    act(() => {
      live.pushInvalidation("externalEntity", [SLOTS.id]);
    });
    await user.click(await screen.findByRole("button", { name: /1 new/ }));
    const row = await screen.findByRole("treeitem", { name: /Cache delivery slot lookups/ });

    await user.hover(row);
    await user.click(within(row).getByRole("button", { name: "Dismiss", hidden: true }));

    await waitFor(() => {
      expect(callsTo(calls, DISMISS)).toHaveLength(2);
    });
    expect(callsTo(calls, DISMISS)[1]?.body).toEqual({ ids: [SLOTS.id] });
  });
});

describe("the last thing leaving", () => {
  it("focuses the empty heading on dismiss, and shows arrivals behind the new pill when new work arrived", async () => {
    const { user, live, inbox } = await open((fake) => {
      fake.lists.waits = [SLOTS];
    });
    await waitFor(() => {
      expect(live.readTopics()).toContain("externalEntity");
    });
    inbox.lists.waits = [request(4, "Bump the checkout SDK", "Noa"), SLOTS];
    act(() => {
      live.pushInvalidation("externalEntity", [SLOTS.id]);
    });
    await screen.findByRole("button", { name: /1 new/ });

    await user.keyboard("e");

    const heading = await screen.findByRole("heading", { name: "Nothing left here" });
    await waitFor(() => {
      expect(document.activeElement).toBe(heading);
    });
    inbox.lists.waits = [request(4, "Bump the checkout SDK", "Noa")];
    await user.click(screen.getByRole("button", { name: /Show what is new/ }));
    await screen.findByRole("treeitem", { name: /Bump the checkout SDK/ });
  });

  it("moves focus to the empty state heading when the last thing leaves with no arrivals", async () => {
    const { user } = await open((inbox) => {
      inbox.lists.waits = [SLOTS];
    });

    await user.keyboard("e");

    const heading = await screen.findByRole("heading", { name: /Nobody waits on you|All clear/ });
    await waitFor(() => {
      expect(document.activeElement).toBe(heading);
    });
  });
});

describe("Take on", () => {
  it("takes on one thing or a selection with Undo, and shows refusal reason when Undo is refused", async () => {
    let refuseUndo = false;
    const { user, calls } = await open(undefined, {
      [takeOnPath(SLOTS.id)]: { body: { taskId: TASK_ID, created: true } },
      [undoTakeOnPath(SLOTS.id)]: () =>
        refuseUndo
          ? { body: { undone: false, reason: "A thread was started on the Task." } }
          : { body: { undone: true } },
      [TAKE_ON_TOGETHER]: {
        body: { taskId: TASK_ID, created: true, recordId: RECORD_ID, added: 2, taken: 2 },
      },
      [UNDO_TAKE_ON_TOGETHER]: { body: { undone: true } },
    });

    await user.keyboard("t");
    expect(getRow(SLOTS.title)).toBeTruthy();
    expect(document.activeElement).toBe(getRow(LOYALTY.title));
    await waitForUndoLine("Took on, a Task on Work");
    await user.click(
      within(document.querySelector<HTMLElement>(".ib .undo-line")!).getByRole("button", {
        name: /Undo/,
      }),
    );
    await waitForUndoLine("The Task is gone, and nothing had started.");
    expect(callsTo(calls, undoTakeOnPath(SLOTS.id))[0]?.body).toEqual({ taskId: TASK_ID });

    // Refused undo shows reason.
    refuseUndo = true;
    await user.keyboard("kt");
    await waitForUndoLine("Took on");
    await user.click(
      within(document.querySelector<HTMLElement>(".ib .undo-line")!).getByRole("button", {
        name: /Undo/,
      }),
    );
    await waitForUndoLine("A thread was started on the Task.");

    // Multi-select take on + undo.
    await user.keyboard("kxjx");
    await user.keyboard("t");
    await waitForUndoLine("Took on, a Task on Work");
    expect(callsTo(calls, TAKE_ON_TOGETHER)[0]?.body).toEqual({
      ids: [SLOTS.id, LOYALTY.id],
      title: SLOTS.title,
    });
    await user.click(
      within(document.querySelector<HTMLElement>(".ib .undo-line")!).getByRole("button", {
        name: /Undo/,
      }),
    );
    expect(callsTo(calls, UNDO_TAKE_ON_TOGETHER)[0]?.body).toEqual({ recordId: RECORD_ID });
  });
});

describe("the hand-off", () => {
  const handable = (inbox: FakeInbox): void => {
    inbox.offerSets = { one: [REVIEW], several: [REVIEW, REPAIR] };
    inbox.lists.waits = [
      { ...SLOTS, offerSetId: "one" },
      { ...LOYALTY, offerSetId: "several" },
      BASKET,
    ];
  };

  it("hands to a single workflow with Undo, opens menu for several (Esc restores focus, digit sends), and refuses invalid targets", async () => {
    const undo: HandOffUndo = {
      outcome: "undone",
      stopRequested: true,
      taskRemoved: true,
      stageRestored: false,
      failureRestored: false,
    };
    const { user, calls } = await open(handable, {
      [handOffPath(SLOTS.id)]: { body: { runId: RUN_ID, taskId: TASK_ID } },
      [handOffPath(LOYALTY.id)]: { body: { runId: RUN_ID, taskId: TASK_ID } },
      [UNDO_HAND_OFF]: { body: undo },
    });

    await user.keyboard("h");
    expect(document.activeElement).toBe(getRow(LOYALTY.title));
    await waitForUndoLine("Handed to Review PR");
    expect(callsTo(calls, handOffPath(SLOTS.id))[0]?.body).toEqual({
      workflowId: REVIEW.workflowId,
    });
    await user.click(
      within(document.querySelector<HTMLElement>(".ib .undo-line")!).getByRole("button", {
        name: /Undo/,
      }),
    );
    await waitForUndoLine("Took back Review PR. Nothing had started.");

    // Multi-workflow menu: Esc restores focus, digit 2 picks second workflow.
    await user.keyboard("jh");
    await screen.findByRole("menuitem", { name: /Repair the build/, hidden: true });
    await user.keyboard("{Escape}");
    expect(document.activeElement).toBe(getRow(LOYALTY.title));

    await user.keyboard("h2");
    await waitForUndoLine("Handed to Repair the build");
    expect(callsTo(calls, handOffPath(LOYALTY.id))[0]?.body).toEqual({
      workflowId: REPAIR.workflowId,
    });

    // No workflow on BASKET, and selection refuses hand-off.
    await user.keyboard("h");
    await waitForUndoLine("No workflow can take this ticket yet.");
    await user.keyboard("xkx");
    await user.keyboard("h");
    await waitForUndoLine("Hand-off takes one thing at a time.");
    const pane = document.getElementById("inbox-pane")!;
    expect(within(pane).queryByRole("button", { name: /Hand to/ })).toBeNull();
  });

  it("refuses a hand-off from an open menu when the connection drops", async () => {
    const { user, live, calls, dropConnection } = await open(handable, {
      [handOffPath(LOYALTY.id)]: { body: { runId: RUN_ID, taskId: TASK_ID } },
    });
    await live.waitForFirstPushes();
    await user.keyboard("jh");
    await screen.findByRole("menuitem", { name: /Repair the build/, hidden: true });
    dropConnection();
    await screen.findByText(/Offline/);

    await user.keyboard("2");

    await waitForUndoLine("You are offline, so that was not done.");
    expect(callsTo(calls, handOffPath(LOYALTY.id))).toHaveLength(0);
  });

  it("shows optimistic handed state while pending and reverts with error on refusal", async () => {
    const { user } = await open(handable, {
      [handOffPath(SLOTS.id)]: neverAnswer,
      [handOffPath(LOYALTY.id)]: {
        status: 409,
        body: buildErrorBody("invalid_state", "Review PR already works on its Task."),
      },
    });

    await user.keyboard("h");
    await waitFor(() => {
      expect(getRow(SLOTS.title).getAttribute("aria-label")).toContain("Review PR running");
    });

    await user.keyboard("h1");
    await waitForUndoLine("was not handed to Review PR: Review PR already works on its Task");
    expect(getRow(LOYALTY.title).getAttribute("aria-label")).not.toContain("Review PR running");
  });
});

describe("Narrow, View task, Open at source, Keys, and offline", () => {
  it("opens Narrow menu, navigates via View task (G), opens at source (O), and toggles Keys (?)", async () => {
    const open_ = vi.spyOn(window, "open").mockReturnValue(null);
    const { user, router } = await open((inbox) => {
      inbox.lists.waits = [
        SLOTS,
        { ...LOYALTY, url: "", task: { id: TASK_ID, title: "Its Task", workingThreadCount: 0 } },
        BASKET,
      ];
    });

    await user.keyboard("f");
    expect(await screen.findByText("Narrow what the list holds")).toBeTruthy();
    await user.click(document.body);
    await waitFor(() => {
      expect(screen.queryByText("Narrow what the list holds")).toBeNull();
    });

    await user.keyboard("?");
    expect(await screen.findByRole("dialog", { name: "Keys" })).toBeTruthy();
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Keys" })).toBeNull();
    });

    await user.keyboard("o");
    expect(open_).toHaveBeenCalledWith(SLOTS.url, "_blank", "noreferrer");
    await user.keyboard("g");
    await waitForUndoLine("This is on no Task yet. T takes it on.");

    await user.keyboard("jo");
    await waitForUndoLine("This has no address to open at its source.");
    open_.mockRestore();

    await user.keyboard("g");
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/work");
    });
    expect(router.state.location.search).toMatchObject({ task: TASK_ID });
  });

  it("refuses moves while offline and sends nothing", async () => {
    const { user, live, calls, dropConnection } = await open(undefined, {
      [DISMISS]: { body: {} },
    });
    await live.waitForFirstPushes();
    dropConnection();
    await screen.findByText(/Offline/);

    await user.keyboard("e");

    await waitForUndoLine("You are offline, so that was not done.");
    expect(callsTo(calls, DISMISS)).toHaveLength(0);
    expect(screen.getAllByRole("treeitem")).toHaveLength(3);
  });
});
