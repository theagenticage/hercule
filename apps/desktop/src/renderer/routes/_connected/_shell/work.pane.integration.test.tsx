/**
 * Tests the details pane of the Work screen through the rendered app: opening
 * it from a card and from the address, its reads, a Task that is gone, moving
 * the Task along its stages, trying a failed run again, the runs of the Task,
 * and the outside things the Task is part of or links.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { buildBoard, buildCard, buildPlace, buildSummary } from "@hercule/client-core/work/testing";
import type { TaskDetail } from "@hercule/contract";
import {
  buildErrorBody,
  setVisibility,
  stubIntersectionObserver,
  type Call,
  type Handler,
} from "../../../app/testing";
import {
  buildDetail,
  buildTaskId,
  CARDS,
  DEPOT_REPOSITORY,
  detailPath,
  focusCard,
  getCard,
  listCalls,
  openRepositoryWork,
  openWork,
  readBodies,
  REPOSITORY_CARDS,
  SHARED_TITLE,
  THREAD_ID,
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

/** Counts the reads of one Task's details in `calls`. */
const countDetailReads = (calls: readonly Call[], taskId: string): number =>
  calls.filter((call) => `${call.method} ${call.path}` === detailPath(taskId)).length;

const SUMMARISED_CARD = buildCard(buildTaskId(1), {
  title: "Refund emails show the wrong currency",
  projectId: WEBSHOP.id,
  summary: buildSummary("Currency is read from the shop.", {
    standing: "The carrier quote is still missing.",
    left: "Ask the finance team which currency wins.",
  }),
});

describe("the Work screen's details pane", () => {
  it("opens from a card (or URL), swaps to another card without a second sheet, moves stages, and closes with Esc", async () => {
    const user = userEvent.setup();
    const second = CARDS[2]!;
    const { calls, router } = await openWork({
      board: () => buildBoard(SUMMARISED_CARD, second, CARDS[4]!),
      handlers: {
        [detailPath(SUMMARISED_CARD.id)]: {
          body: buildDetail(SUMMARISED_CARD, {
            sessions: [
              {
                id: THREAD_ID,
                title: "Fix the currency",
                role: null,
                kind: "thread",
                status: "idle",
                openRequests: [],
                done: false,
              },
            ],
            sessionCount: 12,
          }),
        },
        [detailPath(second.id)]: { body: buildDetail(second) },
        [`POST /api/v1/tasks/${second.id}/move`]: () => ({
          body: { ...buildDetail(second).task, stage: "building" },
        }),
      },
    });

    await user.click(
      await screen.findByRole("button", { name: /^Refund emails show the wrong currency/ }),
    );
    const pane = await screen.findByRole("dialog", {
      name: "Refund emails show the wrong currency",
    });
    expect(router.state.location.search).toEqual({ task: SUMMARISED_CARD.id });
    expect(await within(pane).findByText("The carrier quote is still missing.")).toBeTruthy();
    expect(within(pane).getByText("and 11 more")).toBeTruthy();
    expect(countDetailReads(calls, SUMMARISED_CARD.id)).toBe(1);

    // Swap to another card without opening a second dialog.
    await user.click(getCard("Order history hides cancelled items"));
    const secondPane = await screen.findByRole("dialog", {
      name: "Order history hides cancelled items",
    });
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(countDetailReads(calls, second.id)).toBe(1);

    // Move stage via stage path button with keyboard Return.
    const building = within(secondPane).getByRole("button", { name: "Building" });
    act(() => {
      building.focus();
    });
    await user.keyboard("{Enter}");
    await waitFor(() => {
      expect(listCalls(calls, `POST /api/v1/tasks/${second.id}/move`)).toHaveLength(1);
    });

    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(router.state.location.search).toEqual({});
  });

  it("opens a Thread from its question or row, and opens a failed run from its failure", async () => {
    const user = userEvent.setup();
    const asking = CARDS[0]!;
    const failed = CARDS[1]!;
    const { router } = await openWork({
      handlers: {
        [detailPath(asking.id)]: {
          body: buildDetail(asking, {
            sessions: [
              {
                id: THREAD_ID,
                title: "Currencies",
                role: null,
                kind: "thread",
                status: "idle",
                openRequests: [
                  {
                    requestId: asking.openQuestion!.requestId,
                    itemId: "item-1",
                    kind: "question",
                    detail: {
                      questions: [
                        {
                          header: "Currency",
                          question: "Which currency should win?",
                          options: [{ label: "The shop's" }, { label: "The customer's" }],
                          multiSelect: false,
                        },
                      ],
                    },
                  },
                ],
                done: false,
              },
            ],
            sessionCount: 1,
          }),
        },
        [detailPath(failed.id)]: { body: buildDetail(failed) },
      },
    });

    await user.click(
      await screen.findByRole("button", { name: /^Refund emails show the wrong currency/ }),
    );
    const pane = await screen.findByRole("dialog", {
      name: "Refund emails show the wrong currency",
    });
    expect(await within(pane).findByRole("button", { name: "The shop's" })).toBeTruthy();
    await user.click(within(pane).getByRole("button", { name: "Open thread" }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(`/threads/${THREAD_ID}`);
    });

    await act(() => router.navigate({ to: "/work", search: { task: failed.id } }));
    const failedPane = await screen.findByRole("dialog", { name: "Cache delivery slot lookups" });
    await user.click(await within(failedPane).findByRole("button", { name: "Open the run" }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(`/runs/${failed.failure!.runId}`);
    });
  });

  it("reads the open Task again on a derived task push, and redirects to merge survivor without re-reading", async () => {
    const user = userEvent.setup();
    let standing = "Waiting on the carrier.";
    const merged = CARDS[2]!;
    const card = () =>
      buildCard(SUMMARISED_CARD.id, {
        ...SUMMARISED_CARD,
        summary: buildSummary("Currency is read from the shop.", { standing }),
      });
    const { calls, live, router } = await openWork({
      board: () => buildBoard(card(), merged),
      handlers: {
        [detailPath(SUMMARISED_CARD.id)]: () => ({ body: buildDetail(card()) }),
        [detailPath(merged.id)]: () => ({ body: buildDetail(card()) }),
      },
    });
    await user.click(
      await screen.findByRole("button", { name: /^Order history hides cancelled items/ }),
    );
    await waitFor(() => {
      expect(router.state.location.search).toEqual({ task: SUMMARISED_CARD.id });
    });
    expect(countDetailReads(calls, SUMMARISED_CARD.id)).toBe(0);
    await screen.findByText("Waiting on the carrier.");
    await live.waitForFirstPushes();

    standing = "The carrier answered.";
    live.pushInvalidation("task", [SUMMARISED_CARD.id], { derived: true });
    await screen.findByText("The carrier answered.");
    expect(countDetailReads(calls, SUMMARISED_CARD.id)).toBe(1);
  });

  it("closes with message when a Task is deleted on open or live push, and retries on 500 error", async () => {
    const user = userEvent.setup();
    const task = CARDS[2]!;
    let state: "error" | "ok" | "deleted" = "error";
    const { router, live } = await openWork({
      retryFailedReads: false,
      handlers: {
        [detailPath(task.id)]: () =>
          state === "error"
            ? { status: 500, body: buildErrorBody("internal", "the controller broke") }
            : state === "deleted"
              ? { status: 404, body: buildErrorBody("not_found", "no such Task") }
              : { body: buildDetail(task) },
      },
    });

    await user.click(
      await screen.findByRole("button", { name: /^Order history hides cancelled items/ }),
    );
    const pane = await screen.findByRole("dialog", { name: "Order history hides cancelled items" });
    expect(await within(pane).findByText(/Could not read the Task/)).toBeTruthy();

    state = "ok";
    await user.click(within(pane).getByRole("button", { name: "Try again" }));
    await within(pane).findByRole("button", { name: /^Done/ });
    await live.waitForFirstPushes();

    state = "deleted";
    live.pushInvalidation("task", [task.id], { derived: true });
    expect(await screen.findByText("This Task no longer exists.")).toBeTruthy();
    expect(within(pane).queryByRole("button", { name: /^Done/ })).toBeNull();
    await waitFor(() => {
      expect(router.state.location.search).toEqual({});
    });
  });
});

describe("trying a failed run again from the details pane", () => {
  const FAILED = CARDS[1]!;
  const RERUN_PATH = `POST /api/v1/runs/${FAILED.failure!.runId}/rerun`;
  const UNDO_PATH = `POST /api/v1/tasks/${FAILED.id}/try-again/undo`;
  const NEW_RUN_ID = buildTaskId(950);

  const openFailedPane = async (user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> => {
    await user.click(await screen.findByRole("button", { name: /^Cache delivery slot lookups/ }));
    const pane = await screen.findByRole("dialog", { name: "Cache delivery slot lookups" });
    await within(pane).findByRole("button", { name: /^Try again/ });
    return pane;
  };

  const openFailed = (
    rerun: Handler = { body: { runId: NEW_RUN_ID } },
    undo: Handler = { body: {} },
  ) =>
    openWork({
      handlers: {
        [detailPath(FAILED.id)]: () => ({ body: buildDetail(FAILED) }),
        [RERUN_PATH]: rerun,
        [UNDO_PATH]: undo,
      },
    });

  it("starts the run once on repeated clicks, closes sheet, and undoes via try-again/undo", async () => {
    const user = userEvent.setup({ delay: null });
    const { calls } = await openFailed(
      { body: { runId: NEW_RUN_ID } },
      { body: { outcome: "restored", stopRequested: true } },
    );
    const pane = await openFailedPane(user);
    const button = within(pane).getByRole("button", { name: /^Try again/ });

    fireEvent.click(button);
    fireEvent.click(button);

    expect(await screen.findByText('Tried again on "Cache delivery slot lookups".')).toBeTruthy();
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(listCalls(calls, RERUN_PATH)).toHaveLength(1);

    await user.click(screen.getByRole("button", { name: /^Undo/ }));
    expect(
      await screen.findByText('Put back: Tried again on "Cache delivery slot lookups".'),
    ).toBeTruthy();
    expect(listCalls(calls, UNDO_PATH)[0]?.body).toEqual({ runId: NEW_RUN_ID });
  });

  it("keeps the lock across navigation and refuses Done/Drop while the rerun is in flight", async () => {
    const user = userEvent.setup({ delay: null });
    const { calls, router } = await openFailed(() => new Promise<never>(() => undefined));
    const pane = await openFailedPane(user);
    fireEvent.click(within(pane).getByRole("button", { name: /^Try again/ }));
    await waitFor(() => {
      expect(listCalls(calls, RERUN_PATH)).toHaveLength(1);
    });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    focusCard("Cache delivery slot lookups");
    await user.keyboard("d");
    expect(
      await screen.findByText(
        '"Cache delivery slot lookups" is starting again, so it cannot be marked Done yet. Try again in a moment.',
      ),
    ).toBeTruthy();
    expect(listCalls(calls, `PATCH /api/v1/tasks/${FAILED.id}`)).toHaveLength(0);

    await act(() => router.navigate({ to: "/" }));
    await act(() => router.navigate({ to: "/work", search: { task: FAILED.id } }));
    const reopened = await screen.findByRole("dialog", { name: "Cache delivery slot lookups" });
    fireEvent.click(await within(reopened).findByRole("button", { name: /^Try again/ }));
    await act(() => Promise.resolve());
    expect(listCalls(calls, RERUN_PATH)).toHaveLength(1);
  });

  it("says why the run could not start, and keeps the failure", async () => {
    const user = userEvent.setup({ delay: null });
    await openFailed({
      status: 409,
      body: { error: { code: "invalid_state", message: "The runner is away." } },
    });
    const pane = await openFailedPane(user);

    fireEvent.click(within(pane).getByRole("button", { name: /^Try again/ }));

    expect(
      await screen.findByText(
        'Could not try "Cache delivery slot lookups" again: The runner is away.',
      ),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Undo/ })).toBeNull();
  });
});

describe("the runs of a Task in the details pane", () => {
  const ASKING = CARDS[0]!;
  const RUNNING_ID = buildTaskId(970);
  const FINISHED_ID = buildTaskId(971);
  const RUNNING = {
    id: RUNNING_ID,
    workflowId: null,
    workflowName: "Review PR",
    status: "running" as const,
    createdAt: "2026-09-29T09:00:00.000Z",
    awaitedSignalIds: [],
  };
  const FINISHED = {
    ...RUNNING,
    id: FINISHED_ID,
    workflowName: "Check the refund rules",
    status: "completed" as const,
    finishedAt: "2026-09-29T09:05:00.000Z",
  };
  const STOP_PATH = `POST /api/v1/runs/${RUNNING_ID}/cancel`;
  const CANCELLED = {
    id: RUNNING_ID,
    workflowId: null,
    plan: { name: "Review PR", inputs: [], triggers: [], steps: [], edges: [] },
    inputs: {},
    origin: { kind: "manual", actor: "user" },
    runnerId: buildTaskId(7001),
    workspaceId: buildTaskId(7002),
    subscriptions: [],
    createdAt: RUNNING.createdAt,
    status: "cancelled",
    finishedAt: "2026-09-29T09:06:00.000Z",
    steps: [],
    edgeTraversals: [],
  };

  const openPane = async (handlers: Readonly<Record<string, Handler>> = {}) => {
    const user = userEvent.setup({ delay: null });
    const opened = await openWork({
      handlers: {
        [detailPath(ASKING.id)]: {
          body: buildDetail(ASKING, { runs: [RUNNING, FINISHED], runCount: 5 }),
        },
        ...handlers,
      },
    });
    await user.click(
      await screen.findByRole("button", { name: /^Refund emails show the wrong currency/ }),
    );
    const pane = await screen.findByRole("dialog", { name: ASKING.title });
    await within(pane).findByText("Check the refund rules");
    return { ...opened, user, pane };
  };

  it("lists runs with Stop only on live runs, stops a live run keeping workspace, and navigates to a run", async () => {
    const { user, pane, calls, router } = await openPane({ [STOP_PATH]: { body: CANCELLED } });

    expect(within(pane).getByText("and 3 more")).toBeTruthy();
    expect(within(pane).getAllByText("Stop")).toHaveLength(1);

    await user.click(within(pane).getByText("Stop"));
    expect(await screen.findByText('Asked "Review PR" to stop.')).toBeTruthy();
    expect(readBodies(calls, STOP_PATH)).toEqual([{ keepWorkspace: true }]);

    await user.click(within(pane).getByRole("button", { name: /Check the refund rules/ }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(`/runs/${FINISHED_ID}`);
    });
  });

  it("says why when the controller refuses to stop the run", async () => {
    const { user, pane } = await openPane({
      [STOP_PATH]: {
        status: 409,
        body: buildErrorBody("invalid_state", "The run has already ended."),
      },
    });

    await user.click(within(pane).getByText("Stop"));

    expect(
      await screen.findByText('Could not stop "Review PR": The run has already ended.'),
    ).toBeTruthy();
  });
});

describe("the details pane's outside things", () => {
  const ORDER = "forge:issue:pick-lists";
  const SECRET = "forge:issue:secret";
  const DEPOT_ROUND = buildPlace("forge:round:depot", "Depot round", {
    kind: "forge/round",
    noun: "Round",
  });
  const STORE_ROUND = buildPlace("forge:round:store", "Store round", {
    kind: "forge/round",
    noun: "Round",
  });
  const LOCKED_ROUND = {
    ref: "forge:round:private",
    kind: "forge/round",
    noun: "Round",
    restricted: true,
  } as const;
  const PICK_LISTS = buildPlace(ORDER, "Print the pick lists", {
    kind: "forge/issue",
    noun: "Issue",
    identifier: "DEP-12",
    status: { shape: "ring", tone: "active", label: "In progress" },
  });
  const SECRET_ISSUE = {
    ref: SECRET,
    kind: "forge/issue",
    noun: "Issue",
    restricted: true,
  } as const;
  const CARD = buildCard(buildTaskId(40), { title: "Print depot pick lists" });

  const openPaneWith = async (detail: Partial<TaskDetail>) => {
    const user = userEvent.setup();
    await openRepositoryWork({
      board: () => buildBoard(CARD),
      handlers: { [detailPath(CARD.id)]: { body: buildDetail(CARD, detail) } },
    });
    await user.click(await screen.findByRole("button", { name: /^Print depot pick lists/ }));
    return screen.findByRole("dialog", { name: "Print depot pick lists" });
  };

  it("renders Part of and Linked sections including locked rows, and omits Part of when empty", async () => {
    const pane = await openPaneWith({
      entities: [PICK_LISTS, SECRET_ISSUE],
      places: [PICK_LISTS, SECRET_ISSUE, DEPOT_ROUND, STORE_ROUND, LOCKED_ROUND],
      edges: [
        { fromRef: ORDER, toRef: DEPOT_ROUND.ref },
        { fromRef: ORDER, toRef: STORE_ROUND.ref },
        { fromRef: DEPOT_ROUND.ref, toRef: LOCKED_ROUND.ref },
        { fromRef: STORE_ROUND.ref, toRef: LOCKED_ROUND.ref },
      ],
    });

    const partOf = await within(pane).findByRole("region", { name: "Part of" });
    expect(
      within(partOf)
        .getAllByRole("listitem")
        .map((row) => row.textContent),
    ).toEqual(["Depot roundRound", "Store roundRound", "A Forge round you cannot open"]);
    const linked = within(pane).getByRole("region", { name: "Linked" });
    expect(
      within(linked)
        .getAllByRole("listitem")
        .map((row) => row.textContent),
    ).toEqual(["DEP-12 Print the pick listsIn progress", "A Forge issue you cannot open"]);

    cleanup();
    const empty = await openPaneWith({});
    await within(empty).findByRole("button", { name: /^Done/ });
    expect(within(empty).queryByRole("region", { name: "Part of" })).toBeNull();
    expect(
      within(within(empty).getByRole("region", { name: "Linked" })).getByRole("button", {
        name: "Link something",
      }),
    ).toBeTruthy();
  });

  const REPOSITORY_ISSUE = buildPlace("forge:issue:depot-labels", "Print depot pick lists", {
    kind: "forge/issue",
    noun: "Issue",
    identifier: "DEP-13",
  });

  it("filters the board to a Part of place on click, clearing existing filters and closing the pane", async () => {
    const user = userEvent.setup();
    await openRepositoryWork({
      handlers: {
        [detailPath(REPOSITORY_CARDS[1]!.id)]: {
          body: buildDetail(REPOSITORY_CARDS[1]!, {
            entities: [REPOSITORY_ISSUE],
            places: [REPOSITORY_ISSUE, DEPOT_REPOSITORY, LOCKED_ROUND],
            edges: [
              { fromRef: REPOSITORY_ISSUE.ref, toRef: DEPOT_REPOSITORY.ref },
              { fromRef: REPOSITORY_ISSUE.ref, toRef: LOCKED_ROUND.ref },
            ],
          }),
        },
      },
    });
    await user.click(await screen.findByRole("button", { name: /^Print depot pick lists/ }));
    const pane = await screen.findByRole("dialog", { name: "Print depot pick lists" });
    const partOf = await within(pane).findByRole("region", { name: "Part of" });
    expect(within(partOf).getAllByRole("button")).toHaveLength(1);

    await user.click(
      screen.getByRole("menuitemcheckbox", { name: /^With an agent/, hidden: true }),
    );
    const find = screen.getByRole<HTMLInputElement>("combobox", { name: "Find on the board" });
    fireEvent.change(find, { target: { value: "no such Task" } });

    await user.click(await within(pane).findByRole("button", { name: /^depot-service/ }));

    expect(screen.queryByRole("button", { name: "Remove filter With an agent" })).toBeNull();
    expect(find.value).toBe("");
    expect(
      screen.getByRole("button", { name: "Remove filter Forge repository depot-service" }),
    ).toBeTruthy();
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Print depot pick lists" })).toBeNull();
    });
    expect(getCard(SHARED_TITLE)).toBeTruthy();
  });
});
