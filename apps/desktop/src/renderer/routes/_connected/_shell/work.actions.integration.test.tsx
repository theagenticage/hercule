/**
 * Tests what the Work screen does to Tasks through the rendered app: marking
 * a Task Done or Dropped with Undo, starting a Thread on a Task, moving a
 * Thread to a new Task, merging two cards, and selecting several cards to act
 * on them at once.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { buildSession, buildWorkspace } from "@hercule/client-core/threads/testing";
import { buildBoard, buildCard } from "@hercule/client-core/work/testing";
import type { BoardStage, WorkCard } from "@hercule/contract";
import {
  buildErrorBody,
  buildSidebarHandlers,
  CONTROLLER_URL,
  setVisibility,
  SIDEBAR_FIXTURE,
  stubIntersectionObserver,
  type Handler,
} from "../../../app/testing";
import { buildPendingIntentsKey } from "../../../app/pending-intents";
import type { DesktopPlatform } from "../../../../ipc/platform/desktop-platform";
import {
  buildCreatedTask,
  buildDetail,
  buildTaskId,
  detailPath,
  focusCard,
  getCard,
  listCalls,
  openWork,
  readBodies,
  holdUndoWindow,
  endUndoWindow,
  WEBSHOP,
} from "./-work.testing";

// The board stops the paws of a working colleague whose card is out of view.
beforeEach(() => {
  stubIntersectionObserver();
});

afterEach(() => {
  setVisibility("visible");
  localStorage.clear();
});

const PACK = buildCard(buildTaskId(201), { title: "Pack the returns", projectId: WEBSHOP.id });
const LABEL = buildCard(buildTaskId(202), { title: "Label the pallets", projectId: WEBSHOP.id });
const WEIGH = buildCard(buildTaskId(203), { title: "Weigh the parcels", projectId: WEBSHOP.id });
const IN_ONE_CELL: readonly WorkCard[] = [PACK, LABEL, WEIGH];

// `task.update` can answer not_found, not invalid_state, so that is the refusal to test.
const TASK_GONE = { status: 404, body: buildErrorBody("not_found", "The Task no longer exists.") };

/** Returns a Thread whose ids the contract accepts, which a read decodes. */
const buildDecodableThread = (over: Parameters<typeof buildSession>[0]) =>
  buildSession({
    providerAccountId: buildTaskId(960),
    permissionProfileId: buildTaskId(961),
    runnerId: buildTaskId(962),
    ...over,
  });

const SPAWNED_THREAD = buildDecodableThread({ id: buildTaskId(910) });

/**
 * Opens Work with three Tasks in one cell on a controller that really ends and
 * moves them, so the board read after a change agrees with it. `refuseEnd`
 * makes `task.update` refuse. `threads` are the Threads each Task has, newest
 * first, for the details and for the read of the newest Thread.
 */
const openEndable = async ({
  refuseEnd = false,
  sessions = [],
  workspace = null,
  handlers = {},
  platform = "mac",
}: {
  readonly platform?: DesktopPlatform;
  readonly refuseEnd?: boolean;
  readonly sessions?: ReturnType<typeof buildSession>[];
  readonly workspace?: ReturnType<typeof buildWorkspace> | null;
  readonly handlers?: Readonly<Record<string, Handler>>;
} = {}) => {
  let cards: readonly WorkCard[] = IN_ONE_CELL;
  const sidebarSessions = buildSidebarHandlers(SIDEBAR_FIXTURE)["GET /api/v1/sessions"]!;
  const taskHandlers: Record<string, Handler> = {
    "GET /api/v1/sessions": (call) =>
      new URLSearchParams(call.search).get("taskId") === null
        ? typeof sidebarSessions === "function"
          ? sidebarSessions(call)
          : sidebarSessions
        : { body: { items: sessions } },
    "POST /api/v1/sessions": { body: SPAWNED_THREAD },
  };
  if (workspace !== null) {
    taskHandlers[`GET /api/v1/workspaces/${workspace.id}`] = { body: workspace };
  }
  for (const card of IN_ONE_CELL) {
    const toTask = (stage: BoardStage | "done") => ({
      ...buildCreatedTask(card.title, WEBSHOP.id),
      id: card.id,
      stage,
    });
    taskHandlers[`PATCH /api/v1/tasks/${card.id}`] = () => {
      if (refuseEnd) return TASK_GONE;
      cards = cards.filter((each) => each.id !== card.id);
      return { body: toTask("done") };
    };
    taskHandlers[`POST /api/v1/tasks/${card.id}/move`] = (call) => {
      const { afterTaskId } = call.body as { afterTaskId?: string | null };
      const others = cards.filter((each) => each.id !== card.id);
      const index =
        afterTaskId == null ? 0 : others.findIndex((each) => each.id === afterTaskId) + 1;
      cards = [...others.slice(0, index), card, ...others.slice(index)];
      return { body: toTask("exploring") };
    };
    taskHandlers[detailPath(card.id)] = {
      body: buildDetail(card, {
        sessions: sessions.map((session) => ({
          id: session.id,
          title: session.title,
          role: null,
          kind: "thread",
          status: "idle",
          openRequests: [],
          done: false,
        })),
        sessionCount: sessions.length,
      }),
    };
  }
  const app = await openWork({
    board: () => buildBoard(...cards),
    handlers: { ...taskHandlers, ...handlers },
    platform,
  });
  return { ...app, getBoardCards: () => cards };
};

/** Returns the bar over the board that offers Done, Drop and Clear for the selected cards. */
const getSelectionBar = (): HTMLElement => screen.getByRole("toolbar", { hidden: true });

/** Returns whether the selection bar is shown: it is in the page at all times and fades out. */
const isSelectionBarShown = (): boolean => getSelectionBar().classList.contains("is-on");

/** Returns the titles of the cards of the one cell, top to bottom. */
const readCellTitles = (): readonly string[] =>
  within(screen.getByRole("group", { name: /^Exploring/ }))
    .getAllByRole("button")
    .map((card) => card.textContent?.slice(0, 8) ?? "");

describe("marking a Task Done or Dropped", () => {
  it("marks Done and Dropped from the pane's foot with Undo restoring exact order", async () => {
    const user = userEvent.setup({ delay: null });
    const { calls } = await openEndable();
    await user.click(await screen.findByRole("button", { name: /^Label the pallets/ }));
    const pane = await screen.findByRole("dialog", { name: "Label the pallets" });

    await user.click(within(pane).getByRole("button", { name: /^Done/ }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(screen.queryByRole("button", { name: /^Label the pallets/ })).toBeNull();
    await waitFor(() => {
      expect(readBodies(calls, `PATCH /api/v1/tasks/${LABEL.id}`)).toEqual([{ stage: "done" }]);
    });

    await user.click(screen.getByRole("button", { name: /^Undo/ }));
    expect(await screen.findByRole("button", { name: /^Label the pallets/ })).toBeTruthy();
    await waitFor(() => {
      expect(readBodies(calls, `POST /api/v1/tasks/${LABEL.id}/move`)).toEqual([
        { stage: "exploring", projectId: WEBSHOP.id, afterTaskId: PACK.id, refuseIfMerged: true },
      ]);
    });
    expect(readCellTitles()).toEqual(["Pack the", "Label th", "Weigh th"]);

    // Drop from the pane's foot and Undo restores it as well.
    await user.click(getCard("Weigh the parcels"));
    const weighPane = await screen.findByRole("dialog", { name: "Weigh the parcels" });
    await user.click(within(weighPane).getByRole("button", { name: /^Drop/ }));
    await waitFor(() => {
      expect(readBodies(calls, `PATCH /api/v1/tasks/${WEIGH.id}`)).toEqual([{ stage: "dropped" }]);
    });
    await user.click(screen.getByRole("button", { name: /^Undo/ }));
    expect(await screen.findByRole("button", { name: /^Weigh the parcels/ })).toBeTruthy();
  });

  it("marks Done with D and Dropped with Backspace, moves focus to neighbour, and ignores keys in Find", async () => {
    const user = userEvent.setup({ delay: null });
    const { calls } = await openEndable();
    await screen.findByRole("button", { name: /^Label the pallets/ });

    await user.click(screen.getByRole("combobox", { name: "Find on the board" }));
    await user.keyboard("d{Backspace}");
    expect(listCalls(calls, `PATCH /api/v1/tasks/${LABEL.id}`)).toHaveLength(0);

    focusCard("Label the pallets");
    await user.keyboard("d");
    await waitFor(() => {
      expect(readBodies(calls, `PATCH /api/v1/tasks/${LABEL.id}`)).toEqual([{ stage: "done" }]);
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(getCard("Weigh the parcels"));

    await user.keyboard("{Backspace}");
    await waitFor(() => {
      expect(readBodies(calls, `PATCH /api/v1/tasks/${WEIGH.id}`)).toEqual([{ stage: "dropped" }]);
    });
    expect(document.activeElement).toBe(getCard("Pack the returns"));
  });

  it("brings the card back and says why, with no Undo, when the controller refuses", async () => {
    const user = userEvent.setup({ delay: null });
    await openEndable({ refuseEnd: true });
    await screen.findByRole("button", { name: /^Label the pallets/ });
    focusCard("Label the pallets");

    await user.keyboard("d");

    expect(
      await screen.findByText(
        'Marking "Label the pallets" Done did not save, so the card came back: The Task no longer exists. Try again.',
      ),
    ).toBeTruthy();
    expect(await screen.findByRole("button", { name: /^Label the pallets/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Undo/ })).toBeNull();
  });
});

describe("starting a Thread on a Task", () => {
  const NEWEST = buildDecodableThread({
    id: buildTaskId(920),
    title: "Earlier thread",
    workspaceId: buildTaskId(930),
    runnerId: buildTaskId(931),
    taskId: LABEL.id,
  });
  const READY_WORKSPACE = buildWorkspace({
    id: buildTaskId(930),
    runnerId: buildTaskId(931),
    status: "ready",
  });

  /** Presses T on the card "Label the pallets", types `words` on the line that opens, and presses Return. */
  const startFromKey = async (
    user: ReturnType<typeof userEvent.setup>,
    words: string,
  ): Promise<void> => {
    focusCard("Label the pallets");
    await user.keyboard("t");
    const line = await screen.findByRole("textbox", { name: "What should this thread do?" });
    await user.type(line, `${words}{Enter}`);
  };

  it("asks what the thread should do, ignores blank input, starts on the Task's workspace, and stays on Work", async () => {
    const user = userEvent.setup({ delay: null });
    const { calls, router } = await openEndable({
      sessions: [NEWEST],
      workspace: READY_WORKSPACE,
    });
    await screen.findByRole("button", { name: /^Label the pallets/ });
    focusCard("Label the pallets");

    await user.keyboard("t");
    const line = await screen.findByRole("textbox", { name: "What should this thread do?" });
    expect(document.activeElement).toBe(line);
    await user.type(line, "   {Enter}");
    expect(listCalls(calls, "POST /api/v1/sessions")).toHaveLength(0);

    await user.clear(line);
    await user.type(line, "Check the carrier labels{Enter}");
    await waitFor(() => {
      expect(readBodies(calls, "POST /api/v1/sessions")).toEqual([
        {
          prompt: "Check the carrier labels",
          taskId: LABEL.id,
          projectId: WEBSHOP.id,
          runnerId: READY_WORKSPACE.runnerId,
          workspace: { kind: "existing", workspaceId: READY_WORKSPACE.id },
        },
      ]);
    });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(await screen.findByText('A thread started on "Label the pallets".')).toBeTruthy();
    expect(router.state.location.pathname).toBe("/work");
  });

  it("starts from the pane's foot too, and Esc takes the line back without starting", async () => {
    const user = userEvent.setup({ delay: null });
    const { calls } = await openEndable();
    await user.click(await screen.findByRole("button", { name: /^Label the pallets/ }));
    const pane = await screen.findByRole("dialog", { name: "Label the pallets" });

    await user.click(within(pane).getByRole("button", { name: /^Start a thread/ }));
    const line = within(pane).getByRole("textbox", { name: "What should this thread do?" });
    await user.type(line, "Never mind{Escape}");

    expect(within(pane).queryByRole("textbox")).toBeNull();
    expect(within(pane).getByRole("button", { name: /^Done/ })).toBeTruthy();
    expect(listCalls(calls, "POST /api/v1/sessions")).toHaveLength(0);
  });

  it("starts without a workspace and says so when the newest Thread's workspace is no longer ready", async () => {
    const user = userEvent.setup({ delay: null });
    const { calls } = await openEndable({
      sessions: [NEWEST],
      workspace: { ...READY_WORKSPACE, status: "lost" },
    });
    await screen.findByRole("button", { name: /^Label the pallets/ });

    await startFromKey(user, "Check the carrier labels");

    await waitFor(() => {
      expect(readBodies(calls, "POST /api/v1/sessions")).toEqual([
        { prompt: "Check the carrier labels", taskId: LABEL.id, projectId: WEBSHOP.id },
      ]);
    });
    expect(
      await screen.findByText(
        'A thread started on "Label the pallets". The workspace of its last thread is no longer available, so the new thread started without one.',
      ),
    ).toBeTruthy();
  });

  it("says why when the controller refuses to start the thread and restores the words in the pane", async () => {
    const user = userEvent.setup({ delay: null });
    await openEndable({
      handlers: {
        "POST /api/v1/sessions": {
          status: 409,
          body: buildErrorBody("invalid_state", "The Task is finished."),
        },
      },
    });
    await screen.findByRole("button", { name: /^Label the pallets/ });

    await startFromKey(user, "Check the carrier labels");

    expect(
      await screen.findByText(
        'Could not start a thread on "Label the pallets": The Task is finished. Your words are back in the pane.',
      ),
    ).toBeTruthy();
    const line = await screen.findByRole("textbox", { name: "What should this thread do?" });
    expect((line as HTMLInputElement).value).toBe("Check the carrier labels");
  });
});

describe("moving a Thread to a new Task", () => {
  const MISPLACED = buildDecodableThread({ id: buildTaskId(940), title: "Fix the labels" });
  const MOVE_PATH = `POST /api/v1/sessions/${MISPLACED.id}/move-to-task`;

  const askToMove = async (user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> => {
    await user.click(await screen.findByRole("button", { name: /^Label the pallets/ }));
    const pane = await screen.findByRole("dialog", { name: "Label the pallets" });
    await user.click(await within(pane).findByText("Move to a new Task"));
    return pane;
  };

  it("confirms before moving, cancels on Esc, and moves on the second press", async () => {
    const user = userEvent.setup({ delay: null });
    const { calls } = await openEndable({
      sessions: [MISPLACED],
      handlers: { [MOVE_PATH]: { body: { ...MISPLACED, taskId: buildTaskId(950) } } },
    });

    const pane = await askToMove(user);
    expect(
      within(pane).getByText('The next thread here still joins "Label the pallets".'),
    ).toBeTruthy();
    await user.keyboard("{Escape}");
    expect(within(pane).queryByText(/still joins/)).toBeNull();
    expect(listCalls(calls, MOVE_PATH)).toHaveLength(0);

    await user.click(await within(pane).findByText("Move to a new Task"));
    await user.click(within(pane).getByRole("button", { name: "Move" }));

    await waitFor(() => {
      expect(readBodies(calls, MOVE_PATH)).toEqual([{}]);
    });
    expect(await screen.findByText("Moved the thread to a new Task.")).toBeTruthy();
  });

  it("offers the move only on Thread rows and shows controller refusal", async () => {
    const user = userEvent.setup({ delay: null });
    const row = (id: number, title: string, kind: "thread" | "agent" | "run") => ({
      id: buildTaskId(id),
      title,
      role: null,
      kind,
      status: "idle" as const,
      openRequests: [],
      done: false,
    });
    const threadRowId = buildTaskId(941);
    await openEndable({
      handlers: {
        [detailPath(LABEL.id)]: {
          body: buildDetail(LABEL, {
            sessions: [
              row(941, "Fix the labels", "thread"),
              row(942, "Nightly import", "agent"),
              row(943, "Review PR step", "run"),
            ],
            sessionCount: 3,
          }),
        },
        [`POST /api/v1/sessions/${threadRowId}/move-to-task`]: {
          status: 409,
          body: buildErrorBody("invalid_state", "Only a Thread can move to another Task."),
        },
      },
    });

    await user.click(await screen.findByRole("button", { name: /^Label the pallets/ }));
    const pane = await screen.findByRole("dialog", { name: "Label the pallets" });
    await within(pane).findByText("Nightly import");
    expect(within(pane).getAllByText("Move to a new Task")).toHaveLength(1);

    await user.click(within(pane).getByText("Move to a new Task"));
    await user.click(within(pane).getByRole("button", { name: "Move" }));
    expect(
      await screen.findByText(
        "Could not move the thread to a new Task: Only a Thread can move to another Task.",
      ),
    ).toBeTruthy();
  });
});

describe("merging two cards", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const openMergeable = async ({
    refusal,
    checkRefusal,
  }: { readonly refusal?: string; readonly checkRefusal?: string } = {}) => {
    let cards: readonly WorkCard[] = IN_ONE_CELL;
    const handlers: Record<string, Handler> = {};
    for (const card of IN_ONE_CELL) {
      handlers[`GET /api/v1/tasks/${card.id}/merge-check`] = {
        body: checkRefusal === undefined ? {} : { refusal: checkRefusal },
      };
      handlers[`POST /api/v1/tasks/${card.id}/merge`] = (call) => {
        if (refusal !== undefined) {
          return { status: 409, body: buildErrorBody("invalid_state", refusal) };
        }
        const { intoTaskId } = call.body as { intoTaskId: string };
        cards = cards.filter((each) => each.id !== card.id);
        const survivor = cards.find((each) => each.id === intoTaskId)!;
        return { body: { ...buildCreatedTask(survivor.title, WEBSHOP.id), id: survivor.id } };
      };
      handlers[detailPath(card.id)] = { body: buildDetail(card) };
    }
    const app = await openWork({ board: () => buildBoard(...cards), handlers });
    return app;
  };

  const mergeLabelIntoWeigh = async (user: ReturnType<typeof userEvent.setup>): Promise<void> => {
    await screen.findByRole("button", { name: /^Label the pallets/ });
    focusCard("Label the pallets");
    await user.keyboard("m");
    await user.keyboard("{ArrowDown}");
    await user.keyboard("{Enter}");
  };

  it("picks with M (or pane Merge), caches merge-check, holds for undo window, and sends task.merge after", async () => {
    const user = userEvent.setup({ delay: null });
    const { calls } = await openMergeable();
    await user.click(await screen.findByRole("button", { name: /^Label the pallets/ }));
    const pane = await screen.findByRole("dialog", { name: "Label the pallets" });
    holdUndoWindow();

    await user.click(within(pane).getByRole("button", { name: /^Merge/ }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(getCard("Label the pallets").hasAttribute("data-merge-source")).toBe(true);

    // Cancel via Esc sends nothing.
    await user.keyboard("d{Escape}");
    expect(getCard("Label the pallets").hasAttribute("data-merge-source")).toBe(false);
    expect(listCalls(calls, `PATCH /api/v1/tasks/${LABEL.id}`)).toHaveLength(0);

    // Pick again with M, walk back and forth to verify merge-check is cached, then merge.
    focusCard("Label the pallets");
    await user.keyboard("m{ArrowDown}");
    await waitFor(() => {
      expect(getCard("Weigh the parcels").dataset["mergeCheck"]).toBe("allowed");
    });
    await user.keyboard("{ArrowUp}{ArrowDown}");
    expect(listCalls(calls, `GET /api/v1/tasks/${LABEL.id}/merge-check`)).toHaveLength(1);

    await user.keyboard("{Enter}");
    expect(screen.queryByRole("button", { name: /^Label the pallets/ })).toBeNull();
    expect(listCalls(calls, `POST /api/v1/tasks/${LABEL.id}/merge`)).toHaveLength(0);

    await endUndoWindow();
    await waitFor(() => {
      expect(readBodies(calls, `POST /api/v1/tasks/${LABEL.id}/merge`)).toEqual([
        { intoTaskId: WEIGH.id },
      ]);
    });
    expect(getCard("Weigh the parcels")).toBeTruthy();
  });

  it("cancels a held merge on Undo without sending, and ignores Return on the picked card itself", async () => {
    const user = userEvent.setup({ delay: null });
    const { calls } = await openMergeable();
    await screen.findByRole("button", { name: /^Label the pallets/ });
    focusCard("Label the pallets");
    await user.keyboard("m{Enter}");
    expect(getCard("Label the pallets").hasAttribute("data-merge-source")).toBe(false);

    holdUndoWindow();
    await mergeLabelIntoWeigh(user);
    expect(screen.queryByRole("button", { name: /^Label the pallets/ })).toBeNull();

    await user.click(screen.getByRole("button", { name: /^Undo/ }));
    await endUndoWindow();

    expect(getCard("Label the pallets")).toBeTruthy();
    expect(listCalls(calls, `POST /api/v1/tasks/${LABEL.id}/merge`)).toHaveLength(0);
  });

  it("shows merge-check refusal and blocks Return, and restores card on task.merge refusal", async () => {
    const user = userEvent.setup({ delay: null });
    const { calls } = await openMergeable({
      checkRefusal: "Pack already waits on this Task.",
    });
    await screen.findByRole("button", { name: /^Label the pallets/ });
    focusCard("Label the pallets");
    holdUndoWindow();

    await user.keyboard("m{ArrowDown}");
    await waitFor(() => {
      expect(getCard("Weigh the parcels").dataset["mergeLabel"]).toBe(
        "Cannot merge: Pack already waits on this Task",
      );
    });
    await user.keyboard("{Enter}");
    expect(
      screen.getByText('"Label the pallets" was not merged: Pack already waits on this Task.'),
    ).toBeTruthy();
    await endUndoWindow();
    expect(listCalls(calls, `POST /api/v1/tasks/${LABEL.id}/merge`)).toHaveLength(0);
  });

  it("restores card on task.merge refusal and reports leftover pending merges from a closed app", async () => {
    localStorage.setItem(
      buildPendingIntentsKey(CONTROLLER_URL, SIDEBAR_FIXTURE.username),
      JSON.stringify([
        {
          intentId: "left-over",
          kind: "merge",
          taskId: LABEL.id,
          intoTaskId: WEIGH.id,
          state: "pending",
          failure: null,
        },
      ]),
    );
    const user = userEvent.setup({ delay: null });
    const { calls } = await openMergeable({
      refusal: "Those Tasks have 20 labels together. Remove some first.",
    });
    expect(
      await screen.findByText(
        'The merge did not happen, so "Label the pallets" is back on the board: The app closed before it was sent.',
      ),
    ).toBeTruthy();
    expect(listCalls(calls, `POST /api/v1/tasks/${LABEL.id}/merge`)).toHaveLength(0);

    holdUndoWindow();
    await mergeLabelIntoWeigh(user);
    await endUndoWindow();

    expect(
      await screen.findByText(
        'The merge did not happen, so "Label the pallets" is back on the board: Those Tasks have 20 labels together. Remove some first.',
      ),
    ).toBeTruthy();
    expect(getCard("Label the pallets")).toBeTruthy();
  });
});

describe("selecting several cards", () => {
  it("marks cards with X or platform modifier click, unwinds pane then marks on Esc, and drops hidden cards on Find", async () => {
    const user = userEvent.setup({ delay: null });
    await openEndable({ platform: "linux" });
    await screen.findByRole("button", { name: /^Pack the returns/ });
    expect(isSelectionBarShown()).toBe(false);

    await user.keyboard("{Control>}");
    await user.click(getCard("Pack the returns"));
    await user.keyboard("{/Control}");
    expect(getCard("Pack the returns").getAttribute("aria-pressed")).toBe("true");
    expect(getSelectionBar().textContent).toContain("1 selected");

    focusCard("Weigh the parcels");
    await user.keyboard("x");
    expect(getSelectionBar().textContent).toContain("2 selected");

    // Plain click opens pane without clearing selection; Esc closes pane first, then clears marks.
    await user.click(getCard("Label the pallets"));
    await screen.findByRole("dialog", { name: "Label the pallets" });
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(isSelectionBarShown()).toBe(true);

    // Find drops filtered-out cards from selection.
    await user.type(screen.getByRole("combobox", { name: "Find on the board" }), "Pack");
    await waitFor(() => {
      expect(getSelectionBar().textContent).toContain("1 selected");
    });

    await user.keyboard("{Escape}{Escape}");
    expect(isSelectionBarShown()).toBe(false);
  });

  it("marks selected cards Done with one Undo restoring order, and drops or clears from the bar", async () => {
    const user = userEvent.setup({ delay: null });
    const { calls } = await openEndable();
    await screen.findByRole("button", { name: /^Pack the returns/ });
    focusCard("Weigh the parcels");
    await user.keyboard("x");
    focusCard("Label the pallets");
    await user.keyboard("x");

    await user.click(within(getSelectionBar()).getByRole("button", { name: "Done" }));
    expect(readCellTitles()).toEqual(["Pack the"]);
    expect(isSelectionBarShown()).toBe(false);
    await waitFor(() => {
      expect(readBodies(calls, `PATCH /api/v1/tasks/${LABEL.id}`)).toEqual([{ stage: "done" }]);
      expect(readBodies(calls, `PATCH /api/v1/tasks/${WEIGH.id}`)).toEqual([{ stage: "done" }]);
    });

    await user.click(screen.getByRole("button", { name: /^Undo/ }));
    await waitFor(() => {
      expect(readCellTitles()).toEqual(["Pack the", "Label th", "Weigh th"]);
    });
    expect(readBodies(calls, `POST /api/v1/tasks/${LABEL.id}/move`)).toEqual([
      { stage: "exploring", projectId: WEBSHOP.id, afterTaskId: PACK.id, refuseIfMerged: true },
    ]);
    expect(readBodies(calls, `POST /api/v1/tasks/${WEIGH.id}/move`)).toEqual([
      { stage: "exploring", projectId: WEBSHOP.id, afterTaskId: LABEL.id, refuseIfMerged: true },
    ]);

    // Clear removes marks without sending; Drop ends selected cards.
    focusCard("Pack the returns");
    await user.keyboard("x");
    await user.click(within(getSelectionBar()).getByRole("button", { name: /^Clear/ }));
    expect(isSelectionBarShown()).toBe(false);
    expect(listCalls(calls, `PATCH /api/v1/tasks/${PACK.id}`)).toHaveLength(0);

    focusCard("Pack the returns");
    await user.keyboard("x");
    await user.click(within(getSelectionBar()).getByRole("button", { name: "Drop" }));
    await waitFor(() => {
      expect(readBodies(calls, `PATCH /api/v1/tasks/${PACK.id}`)).toEqual([{ stage: "dropped" }]);
    });
  });

  it("brings back the card that was refused, and the key still undoes the one that saved", async () => {
    const user = userEvent.setup({ delay: null });
    const { calls } = await openEndable({
      handlers: { [`PATCH /api/v1/tasks/${LABEL.id}`]: TASK_GONE },
    });
    await screen.findByRole("button", { name: /^Pack the returns/ });
    focusCard("Pack the returns");
    await user.keyboard("x");
    focusCard("Label the pallets");
    await user.keyboard("x");

    await user.click(within(getSelectionBar()).getByRole("button", { name: "Done" }));

    expect(
      await screen.findByText(
        /^Marking "Label the pallets" Done did not save, so the card came back/,
      ),
    ).toBeTruthy();
    expect(readCellTitles()).toEqual(["Label th", "Weigh th"]);
    // The line shows why and offers no Undo, but the key still undoes the card that did leave.
    await user.keyboard("{Meta>}z{/Meta}");
    await waitFor(() => {
      expect(readCellTitles()).toEqual(["Pack the", "Label th", "Weigh th"]);
    });
    expect(readBodies(calls, `POST /api/v1/tasks/${PACK.id}/move`)).toHaveLength(1);
    expect(listCalls(calls, `POST /api/v1/tasks/${LABEL.id}/move`)).toHaveLength(0);
  });
});
