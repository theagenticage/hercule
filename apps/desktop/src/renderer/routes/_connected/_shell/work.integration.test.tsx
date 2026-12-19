/**
 * Tests the Work screen through the rendered app: the board's reads (once on
 * opening, again on a `task` push, none while the window is hidden), the cards
 * and their three facts, the filter and its chip, folding a lane, the states
 * of an empty board, Add to Work from a lane's `+`, and the offline line. Its
 * second part drives the board with the keyboard alone, and its third part
 * groups the board by an outside place, such as a repository. The details
 * pane and what is done from it are tested in `work.pane`, `work.answers` and
 * `work.actions`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { buildInboxCounts } from "@hercule/client-core/inbox/testing";
import { buildBoard, buildCard, buildPlace, buildSummary } from "@hercule/client-core/work/testing";
import type { BoardStage, WorkBoard, WorkCard } from "@hercule/contract";
import {
  CONTROLLER_URL,
  setVisibility,
  SIDEBAR_FIXTURE,
  stubIntersectionObserver,
  type Call,
} from "../../../app/testing";
import { buildWorkViewKey } from "../../../screens/work/work-view-storage";
import {
  BOARD_PATH,
  buildCreatedTask,
  buildDetail,
  buildRepositoryBoard,
  buildTaskId,
  CARDS,
  DEPOT_REPOSITORY,
  detailPath,
  getCard,
  openRepositoryWork,
  openWork,
  OPS,
  REPOSITORY_CAPTION,
  REPOSITORY_CARDS,
  REPOSITORY_KIND,
  SHARED_ID,
  SHARED_TITLE,
  STORE_REPOSITORY,
  WEBSHOP,
} from "./-work.testing";

// The ids of the cards that drew, in order. A card's reading for a screen
// reader is built on every draw of that card and nowhere else, so the list
// shows which cards a change drew again.
const drawnCardIds = vi.hoisted(() => [] as string[]);
vi.mock("@hercule/client-core/work", async (importOriginal) => {
  const original = await importOriginal<typeof import("@hercule/client-core/work")>();
  return {
    ...original,
    describeCardForReader: (...args: Parameters<typeof original.describeCardForReader>) => {
      drawnCardIds.push(args[0].id);
      return original.describeCardForReader(...args);
    },
  };
});

// The board stops the paws of a working colleague whose card is out of view.
beforeEach(() => {
  drawnCardIds.length = 0;
  stubIntersectionObserver();
});

afterEach(() => {
  setVisibility("visible");
  localStorage.clear();
});

/** Counts the board reads in `calls`. */
const countBoardReads = (calls: readonly Call[]): number =>
  calls.filter((call) => `${call.method} ${call.path}` === BOARD_PATH).length;

/**
 * Opens Work on a controller whose `task.move` really moves the card, so the
 * board read after a move agrees with it. `listMoves` returns the move
 * requests sent so far.
 */
const openMovableWork = async () => {
  let cards: readonly WorkCard[] = CARDS;
  const moveHandlers = Object.fromEntries(
    CARDS.map((card) => [
      `POST /api/v1/tasks/${card.id}/move`,
      (call: Call) => {
        const { stage = card.stage } = call.body as { stage?: BoardStage };
        cards = cards.map((each) => (each.id === card.id ? { ...each, stage } : each));
        return { body: { ...buildCreatedTask(card.title, undefined), id: card.id, stage } };
      },
    ]),
  );
  const app = await openWork({ board: () => buildBoard(...cards), handlers: moveHandlers });
  const listMoves = (): readonly Call[] =>
    app.calls.filter((call) => call.method === "POST" && call.path.endsWith("/move"));
  return { ...app, listMoves };
};

/** Presses Shift with the key, such as `{ArrowRight}`, in the syntax of `user.keyboard`. */
const withShift = (key: string): string => `{Shift>}${key}{/Shift}`;

const DEPOT_LANE = `place:${DEPOT_REPOSITORY.ref}`;
const STORE_LANE = `place:${STORE_REPOSITORY.ref}`;

/** Chooses a grouping in the Group by menu, which jsdom keeps open in the page. */
const groupBy = async (name: string): Promise<void> => {
  await userEvent.click(screen.getByRole("menuitemradio", { name, hidden: true }));
};

/** Returns the section of the lane whose head names `name`. */
const getLane = (name: RegExp | string): HTMLElement =>
  screen.getByRole("heading", { level: 3, name }).closest("section")!;

/** Returns every card named `title` that the board draws, one for each lane it is in. */
const getCardsNamed = (title: string): HTMLElement[] =>
  screen.getAllByRole("button", { name: new RegExp(`^${title}`) });

describe("the Work screen", () => {
  it("reads the board once, draws lanes per Project with stages, questions, failures and No project last", async () => {
    const { calls } = await openWork();

    const asking = await screen.findByRole("button", {
      name: /^Refund emails show the wrong currency, Which currency should win\?, Exploring/,
    });
    expect(countBoardReads(calls)).toBe(1);
    expect(asking.textContent).toContain("Which currency should win?");
    const webshop = screen.getByRole("heading", { name: /webshop/ }).closest("section")!;
    expect(
      within(within(webshop).getByRole("group", { name: /^In review/ })).getByRole("button", {
        name: /^Cache delivery slot lookups/,
      }),
    ).toBeTruthy();
    expect(getCard("Cache delivery slot lookups").textContent).toContain(
      "Review PR failed: the branch changed mid-run.",
    );
    expect(
      within(screen.getByRole("heading", { name: /webshop/ })).getByText("1 failed"),
    ).toBeTruthy();
    const lanes = screen
      .getAllByRole("heading", { level: 3 })
      .map((heading) => heading.textContent);
    expect(lanes.at(-1)).toContain("No project");
  });

  it("shows a card's summary or writing state, and Find reaches the summary", async () => {
    const user = userEvent.setup();
    await openWork({
      board: () =>
        buildBoard(
          buildCard(buildTaskId(1), {
            title: "Plan the depot move",
            stage: "planned",
            summary: buildSummary("Three designs, depots worried.", {
              standing: "Stuck on the carrier quote.",
              stale: true,
            }),
          }),
          buildCard(buildTaskId(2), { title: "Tidy the depot labels", summaryDue: true }),
          buildCard(buildTaskId(3), { title: "Weekly flake report" }),
        ),
    });

    const written = await screen.findByRole("button", {
      name: /^Plan the depot move, Planned, Three designs, depots worried\., /,
    });
    expect(written.textContent).toContain("Three designs, depots worried.");
    const pending = getCard("Tidy the depot labels");
    expect(pending.textContent).toContain("Writing a summary");
    expect(pending.getAttribute("aria-label")).toContain("Summary being written");
    const bare = getCard("Weekly flake report");
    expect(bare.textContent).not.toContain("Writing a summary");

    await user.type(screen.getByRole("combobox", { name: "Find on the board" }), "carrier quote");
    expect(screen.queryByRole("button", { name: /^Tidy the depot labels/ })).toBeNull();
    expect(screen.getByRole("button", { name: /^Plan the depot move/ })).toBeTruthy();
  });

  it("reads the board again on a task push and draws only the changed card", async () => {
    let title = "Order history hides cancelled items";
    const { calls, live } = await openWork({
      board: () =>
        buildBoard(
          ...CARDS.map((card) => (card.id === buildTaskId(3) ? { ...card, title } : card)),
        ),
    });
    await screen.findByRole("button", { name: /^Order history hides cancelled items/ });
    await live.waitForFirstPushes();
    const before = countBoardReads(calls);
    drawnCardIds.length = 0;

    title = "Order history hides refunded items";
    live.pushInvalidation("task", [buildTaskId(3)]);

    await screen.findByRole("button", { name: /^Order history hides refunded items/ });
    expect(countBoardReads(calls)).toBe(before + 1);
    expect(new Set(drawnCardIds)).toEqual(new Set([buildTaskId(3)]));
  });

  it("keeps the dent on the open Task's card when a read moves the card to another cell", async () => {
    const user = userEvent.setup();
    const task = CARDS[2]!;
    let stage: BoardStage = "planned";
    const { live } = await openWork({
      board: () =>
        buildBoard(...CARDS.map((card) => (card.id === task.id ? { ...card, stage } : card))),
      handlers: { [detailPath(task.id)]: { body: buildDetail(task) } },
    });
    await user.click(
      await screen.findByRole("button", { name: /^Order history hides cancelled items/ }),
    );
    await screen.findByRole("dialog", { name: "Order history hides cancelled items" });
    await live.waitForFirstPushes();
    const before = getCard("Order history hides cancelled items");
    expect(before.hasAttribute("data-away")).toBe(true);

    stage = "building";
    live.pushInvalidation("task", [task.id]);

    await waitFor(() => {
      expect(getCard("Order history hides cancelled items").closest("[data-stage]")).not.toBe(
        before.closest("[data-stage]"),
      );
    });
    expect(getCard("Order history hides cancelled items").hasAttribute("data-away")).toBe(true);
  });

  it("reads nothing while the window is hidden, and reads once when it shows", async () => {
    setVisibility("hidden");
    const { calls } = await openWork();
    await screen.findByLabelText("Loading the board");
    // Give a read that should not happen the time to start.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(countBoardReads(calls)).toBe(0);

    setVisibility("visible");

    await screen.findByRole("button", { name: /^Tidy the depot labels/ });
    expect(countBoardReads(calls)).toBe(1);
  });

  it("narrows the board with a filter chip, temporarily opens folded lanes, and persists folds across reloads", async () => {
    const user = userEvent.setup();
    await openWork();
    await screen.findByRole("button", { name: /^Tidy the depot labels/ });

    // Fold ops, then apply a filter that matches a card inside ops.
    await user.click(within(screen.getByRole("main")).getByRole("button", { name: /^ops/ }));
    expect(screen.queryByRole("button", { name: /^Renew the payment gateway/ })).toBeNull();

    await user.click(
      screen.getByRole("menuitemcheckbox", { name: /^With an agent/, hidden: true }),
    );
    expect(screen.getByRole("button", { name: "Remove filter With an agent" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Renew the payment gateway/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Tidy the depot labels/ })).toBeNull();

    // Removing the filter restores the board and keeps ops folded.
    await user.click(screen.getByRole("button", { name: "Remove filter With an agent" }));
    expect(screen.getByRole("button", { name: /^Tidy the depot labels/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Renew the payment gateway/ })).toBeNull();

    // Reopening the screen keeps ops folded.
    cleanup();
    await openWork();
    await screen.findByRole("button", { name: /^Tidy the depot labels/ });
    expect(screen.queryByRole("button", { name: /^Renew the payment gateway/ })).toBeNull();
  });

  it("says no Task matches, and keeps the chip, when a filter leaves nothing", async () => {
    const user = userEvent.setup();
    await openWork({ board: () => buildBoard(CARDS[2]!) });
    await screen.findByRole("button", { name: /^Order history hides cancelled items/ });

    await user.click(
      screen.getByRole("menuitemcheckbox", { name: /^With an agent/, hidden: true }),
    );

    expect(await screen.findByText("No Tasks match this filter.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove filter With an agent" })).toBeTruthy();
  });

  it("opens the rest of a crowded cell in place with its line", async () => {
    const user = userEvent.setup();
    const crowded = Array.from({ length: 8 }, (_, index) =>
      buildCard(buildTaskId(100 + index), {
        title: `Crowded card ${String(index)}`,
        projectId: OPS.id,
      }),
    );
    await openWork({ board: () => buildBoard(...crowded) });

    expect(await screen.findAllByRole("button", { name: /^Crowded card/ })).toHaveLength(4);
    await user.click(screen.getByRole("button", { name: "4 more" }));

    expect(screen.getAllByRole("button", { name: /^Crowded card/ })).toHaveLength(8);
    await user.click(screen.getByRole("button", { name: "Show fewer" }));
    expect(screen.getAllByRole("button", { name: /^Crowded card/ })).toHaveLength(4);
  });

  it("adds a Task to the lane whose plus was pressed, and says where it landed", async () => {
    const user = userEvent.setup();
    const { calls } = await openWork({
      handlers: {
        "POST /api/v1/tasks": (call) => ({
          body: buildCreatedTask(
            (call.body as { title: string }).title,
            (call.body as { projectId?: string }).projectId,
          ),
        }),
      },
    });

    await user.click(await screen.findByRole("button", { name: "Add to ops" }));
    await user.type(screen.getByRole("textbox", { name: "New Task" }), "Label the pallets{Enter}");

    expect(await screen.findByText("Added to Exploring in ops.")).toBeTruthy();
    const created = calls.find((call) => call.method === "POST" && call.path === "/api/v1/tasks");
    expect(created?.body).toEqual({
      title: "Label the pallets",
      description: "",
      stage: "exploring",
      projectId: OPS.id,
    });
  });

  it("says a clear desk is clear, and a controller with no Task yet that nothing is here", async () => {
    await openWork({ board: () => buildBoard(), hasAnyTask: true });
    expect(await screen.findByText("All clear.")).toBeTruthy();

    cleanup();
    await openWork({ board: () => buildBoard(), hasAnyTask: false });
    expect(await screen.findByText("Nothing here yet.")).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Start a thread/ })).toBeTruthy();
  });

  it("says since when the controller cannot be reached, in the toolbar", async () => {
    const { live } = await openWork();
    await screen.findByRole("button", { name: /^Tidy the depot labels/ });
    await live.waitForFirstPushes();

    live.drop();

    expect(await screen.findByText(/^Offline since/)).toBeTruthy();
  });

  it("shows the read's failure with a way to try again when the board cannot be read", async () => {
    // The controller stays down until the test says it is back, because the
    // controller's first pushes read the board again on their own timing (see
    // the test of the Task check above).
    let isControllerDown = true;
    const { live } = await openWork({
      retryFailedReads: false,
      handlers: {
        [BOARD_PATH]: () => {
          if (isControllerDown) throw new Error("connection refused");
          return { body: buildBoard(CARDS[2]!) };
        },
      },
    });
    const user = userEvent.setup();
    await live.waitForFirstPushes();

    const retry = await screen.findByRole("button", { name: "Try again" });
    isControllerDown = false;
    await user.click(retry);

    expect(
      await screen.findByRole("button", { name: /^Order history hides cancelled items/ }),
    ).toBeTruthy();
  });
});

describe("the Work screen's keys", () => {
  it("walks the board with arrows, H J K L, [ and ], starting from the pointer, and Return opens details", async () => {
    const user = userEvent.setup();
    const { router } = await openWork();
    await user.click(await screen.findByRole("button", { name: /^Tidy the depot labels/ }));

    // The pointer rests on a card: the walk starts there, not at the focused card.
    await user.pointer({
      target: getCard("Order history hides cancelled items"),
      coords: { clientX: 100, clientY: 100 },
    });
    await user.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(getCard("Cache delivery slot lookups"));

    await user.keyboard("h{ArrowLeft}jk{ArrowLeft}");
    expect(document.activeElement).toBe(getCard("Refund emails show the wrong currency"));

    await user.keyboard("]");
    expect(document.activeElement).toBe(getCard("Tidy the depot labels"));
    await user.keyboard("[[{Enter}");

    await waitFor(() => {
      expect(router.state.location.search).toEqual({ task: buildTaskId(1) });
    });
  });

  it("takes the keyboard focus when Work opens from the sidebar, so the keys act at once", async () => {
    const user = userEvent.setup();
    await openWork({
      handlers: {
        "GET /api/v1/external-entities/inbox/count": { body: buildInboxCounts() },
      },
    });
    await user.click(
      await within(screen.getByRole("navigation", { name: "Work" })).findByRole("link", {
        name: /^Inbox/,
      }),
    );
    await waitFor(() => {
      expect(document.querySelector(".ib")).not.toBeNull();
    });

    await user.click(screen.getByRole("link", { name: "Overview" }));
    await screen.findByRole("button", { name: /^Tidy the depot labels/ });
    expect(document.activeElement).toBe(document.querySelector(".board-scroll"));
    await user.keyboard("{ArrowDown}");

    expect(document.activeElement?.closest(".desk-card")).not.toBeNull();
  });

  it("moves a card with Shift+Arrow, keeps focus including into Landed, and puts it back with Undo", async () => {
    const user = userEvent.setup();
    const { listMoves } = await openMovableWork();
    await user.click(await screen.findByRole("button", { name: /^Tidy the depot labels/ }));

    await user.keyboard(withShift("{ArrowRight}"));

    const planned = screen.getByRole("group", { name: "Planned, 1 card, in No project" });
    const moved = within(planned).getByRole("button", { name: /^Tidy the depot labels/ });
    expect(document.activeElement).toBe(moved);
    expect(await screen.findByText('Moved "Tidy the depot labels" to Planned.')).toBeTruthy();
    await waitFor(() => {
      expect(listMoves()).toHaveLength(1);
    });
    expect(listMoves()[0]).toMatchObject({
      path: `/api/v1/tasks/${buildTaskId(5)}/move`,
      body: { stage: "planned" },
    });

    await user.keyboard("{Meta>}z{/Meta}");

    expect(
      await screen.findByText('Put back: Moved "Tidy the depot labels" to Planned.'),
    ).toBeTruthy();
    await waitFor(() => {
      expect(listMoves()).toHaveLength(2);
    });
    expect(listMoves()[1]?.body).toEqual({
      stage: "exploring",
      projectId: null,
      afterTaskId: null,
      refuseIfMerged: true,
    });

    // Moving a card into Landed keeps focus on the card.
    await user.click(getCard("Renew the payment gateway certificate"));
    await user.keyboard(withShift("{ArrowRight}"));
    await user.keyboard(withShift("{ArrowRight}"));
    const landed = screen.getByRole("button", { name: /^Renew the payment gateway/ });
    expect(landed.dataset["stage"]).toBe("landed");
    expect(document.activeElement).toBe(landed);
  });

  it("moves a card to a stage with 1 to 5, and the Display switch turns the single keys off but not the arrows", async () => {
    const user = userEvent.setup();
    const { listMoves } = await openMovableWork();
    await user.click(await screen.findByRole("button", { name: /^Tidy the depot labels/ }));

    await user.keyboard("3");
    await waitFor(() => {
      expect(listMoves()).toHaveLength(1);
    });
    expect(listMoves()[0]?.body).toEqual({ stage: "building" });

    await user.click(
      screen.getByRole("menuitemcheckbox", { name: /^Single-key shortcuts/, hidden: true }),
    );
    await user.click(getCard("Tidy the depot labels"));
    await user.keyboard("1");
    await user.keyboard("a");
    await user.keyboard(withShift("{ArrowLeft}"));

    await waitFor(() => {
      expect(listMoves()).toHaveLength(2);
    });
    expect(listMoves()[1]?.body).toEqual({ stage: "planned" });
    expect(screen.queryByRole("textbox", { name: "New Task" })).toBeNull();
  });

  it("opens Add to Work with A for the card under the pointer, moves under pointer, and leaves keys in text fields alone", async () => {
    const user = userEvent.setup();
    const { listMoves } = await openMovableWork();
    await user.click(await screen.findByRole("button", { name: /^Tidy the depot labels/ }));

    const find = screen.getByRole<HTMLInputElement>("combobox", { name: "Find on the board" });
    await user.click(find);
    await user.keyboard("a1");
    expect(find.value).toBe("a1");
    expect(screen.queryByRole("textbox", { name: "New Task" })).toBeNull();
    expect(listMoves()).toHaveLength(0);

    await user.keyboard("{Escape}");
    await user.click(getCard("Tidy the depot labels"));
    // Focus is in No project, pointer rests on a card in ops.
    await user.pointer({
      target: getCard("Renew the payment gateway certificate"),
      coords: { clientX: 100, clientY: 100 },
    });

    await user.keyboard("a");
    expect(await screen.findByText("Starts in Exploring, in ops.")).toBeTruthy();
    await user.keyboard("{Escape}");

    await user.keyboard(withShift("{ArrowRight}"));
    await waitFor(() => {
      expect(listMoves()).toHaveLength(1);
    });
    expect(listMoves()[0]).toMatchObject({
      path: `/api/v1/tasks/${buildTaskId(4)}/move`,
      body: { stage: "in-review" },
    });
  });

  it("folds the current lane with F and every lane with Shift F", async () => {
    const user = userEvent.setup();
    await openWork();
    await user.click(await screen.findByRole("button", { name: /^Renew the payment gateway/ }));

    await user.keyboard("f");
    expect(screen.queryByRole("button", { name: /^Renew the payment gateway/ })).toBeNull();
    const opsHead = within(screen.getByRole("main")).getByRole("button", { name: /^ops/ });
    expect(opsHead.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(opsHead);
    await user.keyboard("f");
    expect(getCard("Renew the payment gateway certificate")).toBeTruthy();

    await user.keyboard(withShift("F"));
    expect(screen.queryByRole("button", { name: /^Tidy the depot labels/ })).toBeNull();
    await user.keyboard(withShift("F"));
    expect(screen.getByRole("button", { name: /^Tidy the depot labels/ })).toBeTruthy();
  });

  it("walks Find matches with arrows and steps back one thing at a time with Esc", async () => {
    const user = userEvent.setup();
    await openWork();
    await screen.findByRole("button", { name: /^Tidy the depot labels/ });
    await user.click(screen.getByRole("menuitemcheckbox", { name: /^Failed/, hidden: true }));
    await user.click(document.body);

    await user.keyboard("?");
    expect(screen.getByRole("dialog", { name: "Keys" })).toBeTruthy();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Keys" })).toBeNull();
    expect(screen.getByRole("button", { name: "Remove filter Failed" })).toBeTruthy();

    const find = screen.getByRole<HTMLInputElement>("combobox", { name: "Find on the board" });
    await user.click(screen.getByRole("button", { name: "Remove filter Failed" }));
    await user.type(find, "ca");
    expect(find.getAttribute("aria-activedescendant")).toBe(`desk-find-${buildTaskId(2)}`);
    await user.keyboard("{ArrowDown}{ArrowDown}{ArrowUp}");
    expect(find.getAttribute("aria-activedescendant")).toBe(`desk-find-${buildTaskId(3)}`);
    await user.keyboard("{Backspace}");
    expect(find.getAttribute("aria-activedescendant")).toBe(`desk-find-${buildTaskId(1)}`);

    await user.keyboard("{Escape}");
    expect(find.value).toBe("");
  });
});

describe("the Work screen's board changes by themselves", () => {
  it("draws a run failure and a newly arrived Task on task pushes, announcing each on the toolbar", async () => {
    let hasFailed = false;
    let hasArrived = false;
    const arrival = buildCard(buildTaskId(60), { title: "Count the pallets", projectId: OPS.id });
    const { live } = await openWork({
      board: () =>
        buildBoard(
          ...CARDS.map((card) =>
            card.id === buildTaskId(3) && hasFailed
              ? {
                  ...card,
                  failure: {
                    runId: buildTaskId(910),
                    workflowName: "Deploy",
                    cause: "the build broke",
                  },
                }
              : card,
          ),
          ...(hasArrived ? [arrival] : []),
        ),
    });
    await screen.findByRole("button", { name: /^Order history hides cancelled items/ });
    await live.waitForFirstPushes();

    hasFailed = true;
    live.pushInvalidation("task", [buildTaskId(3)]);
    expect(await screen.findByText("Deploy failed")).toBeTruthy();
    expect(getCard("Order history hides cancelled items").textContent).toContain(
      "Deploy failed: the build broke.",
    );

    hasArrived = true;
    live.pushInvalidation("task", [buildTaskId(60)]);
    expect(await screen.findByText("New: Count the pallets")).toBeTruthy();
    expect(getCard("Count the pallets")).toBeTruthy();
  });
});

describe("the Work screen grouped by an outside place", () => {
  it("draws a lane per repository, places shared Tasks in both with one tab stop, and marks linked cards", async () => {
    await openRepositoryWork();
    const linked = await screen.findByRole("button", { name: /^Print depot pick lists/ });
    expect(linked.querySelector(".card-src")?.getAttribute("title")).toBe("Forge");
    expect(getCard("Tidy the depot labels").querySelector(".card-src")).toBeNull();

    await groupBy(REPOSITORY_CAPTION);

    const names = screen
      .getAllByRole("heading", { level: 3 })
      .flatMap((heading) => heading.querySelector(".board-lane-name")?.textContent ?? []);
    expect(names).toEqual(["depot-service", "store-web", `No ${REPOSITORY_CAPTION}`]);
    const depot = getLane(/^depot-service/);
    expect(within(depot).getByText(/Forge repository · Active/)).toBeTruthy();
    expect(within(depot).getByText("3 of 7")).toBeTruthy();
    expect(within(getLane(/^store-web/)).queryByText(/ of /)).toBeNull();

    const copies = getCardsNamed(SHARED_TITLE);
    expect(copies).toHaveLength(2);
    expect(copies.map((copy) => copy.closest("section")?.dataset["laneId"])).toEqual([
      DEPOT_LANE,
      STORE_LANE,
    ]);
    expect(
      within(screen.getByRole("main"))
        .getAllByRole("button")
        .filter((button) => button.getAttribute("tabindex") === "0"),
    ).toHaveLength(1);
  });

  it("keeps the grouping after the screen is opened again, and draws Project when its kind has gone", async () => {
    await openRepositoryWork();
    await screen.findByRole("button", { name: /^Print depot pick lists/ });
    await groupBy(REPOSITORY_CAPTION);
    expect(screen.getByRole("heading", { level: 3, name: /^depot-service/ })).toBeTruthy();

    cleanup();
    await openRepositoryWork();
    expect(await screen.findByRole("heading", { level: 3, name: /^depot-service/ })).toBeTruthy();

    cleanup();
    await openRepositoryWork({ board: () => buildBoard(...CARDS) });
    expect(await screen.findByRole("heading", { level: 3, name: /^webshop/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Group by\s*Project$/ })).toBeTruthy();
    const saved = localStorage.getItem(buildWorkViewKey(CONTROLLER_URL, SIDEBAR_FIXTURE.username));
    expect(JSON.parse(saved ?? "{}")).toMatchObject({ groupBy: REPOSITORY_KIND });
  });

  it("filters by a repository or source while keeping Tasks in their Project lanes", async () => {
    const user = userEvent.setup();
    await openRepositoryWork();
    await screen.findByRole("button", { name: /^Print depot pick lists/ });

    await user.click(screen.getByRole("menuitem", { name: /^Forge repository/, hidden: true }));
    await user.click(screen.getByRole("menuitemcheckbox", { name: /^store-web/, hidden: true }));

    expect(
      screen.getByRole("button", { name: "Remove filter Forge repository store-web" }),
    ).toBeTruthy();
    expect(getCard("Show the basket total")).toBeTruthy();
    expect(getCard(SHARED_TITLE)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Print depot pick lists/ })).toBeNull();
    expect(
      within(getLane(/^webshop/)).getByRole("button", { name: /^Show the basket total/ }),
    ).toBeTruthy();

    await user.click(
      screen.getByRole("button", { name: "Remove filter Forge repository store-web" }),
    );
    expect(getCard("Print depot pick lists")).toBeTruthy();
  });

  it("walks keys and moves a Task from its copy in the second lane while keeping focus there", async () => {
    const user = userEvent.setup();
    let cards = REPOSITORY_CARDS;
    const { calls } = await openRepositoryWork({
      board: () => buildRepositoryBoard(cards),
      handlers: {
        [`POST /api/v1/tasks/${SHARED_ID}/move`]: (call) => {
          const { stage } = call.body as { stage: BoardStage };
          cards = cards.map((card) => (card.id === SHARED_ID ? { ...card, stage } : card));
          return { body: { ...buildCreatedTask(SHARED_TITLE, undefined), id: SHARED_ID, stage } };
        },
      },
    });
    await screen.findByRole("button", { name: /^Print depot pick lists/ });
    await groupBy(REPOSITORY_CAPTION);
    const inStore = getCardsNamed(SHARED_TITLE)[1]!;

    await user.click(inStore);
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(getCard("Show the basket total"));
    await user.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(inStore);

    await user.keyboard(withShift("{ArrowRight}"));

    await waitFor(() => {
      expect(calls.filter((call) => call.path.endsWith("/move"))).toHaveLength(1);
    });
    expect(calls.find((call) => call.path.endsWith("/move"))?.body).toEqual({ stage: "planned" });
    const copies = getCardsNamed(SHARED_TITLE);
    expect(copies).toHaveLength(2);
    for (const copy of copies) {
      expect(copy.closest(".board-cell")?.getAttribute("data-stage")).toBe("planned");
    }
    expect(document.activeElement).toBe(copies[1]);
  });
});

describe("the Work screen's lanes for outside places, in their edge cases", () => {
  const ODD_REPOSITORY = buildPlace('forge:repo:"odd"\\name', "odd-service", {
    kind: REPOSITORY_KIND,
    noun: "Repository",
    caption: REPOSITORY_CAPTION,
  });
  const oddBoard = (...cards: readonly WorkCard[]): WorkBoard => ({
    ...buildBoard(...cards),
    places: [ODD_REPOSITORY],
    groupings: [{ kind: REPOSITORY_KIND, caption: REPOSITORY_CAPTION }],
  });
  const inOdd = (n: number, projectId: string | undefined): WorkCard =>
    buildCard(buildTaskId(60 + n), {
      title: `Odd task ${String(n)}`,
      ...(projectId === undefined ? {} : { projectId }),
      contextRefs: [ODD_REPOSITORY.ref],
    });

  it("folds a lane whose place ref has quotes/backslash and adds a Task into its majority Project", async () => {
    const user = userEvent.setup();
    const { calls } = await openRepositoryWork({
      board: () =>
        oddBoard(inOdd(1, WEBSHOP.id), inOdd(2, WEBSHOP.id), inOdd(3, OPS.id), inOdd(4, undefined)),
      handlers: {
        "POST /api/v1/tasks": (call) => ({
          body: buildCreatedTask(
            (call.body as { title: string }).title,
            (call.body as { projectId?: string }).projectId,
          ),
        }),
      },
    });
    await screen.findByRole("button", { name: /^Odd task 1/ });
    await groupBy(REPOSITORY_CAPTION);
    await user.click(getCard("Odd task 1"));

    await user.keyboard("f");
    expect(screen.queryByRole("button", { name: /^Odd task 1/ })).toBeNull();
    expect(screen.getByRole("button", { name: /^odd-service/ }).getAttribute("aria-expanded")).toBe(
      "false",
    );
    await user.keyboard("f");
    expect(getCard("Odd task 1")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Add to odd-service" }));
    await user.type(screen.getByRole("textbox", { name: "New Task" }), "Label the crates{Enter}");

    await waitFor(() => {
      expect(calls.some((call) => call.method === "POST" && call.path === "/api/v1/tasks")).toBe(
        true,
      );
    });
    expect(
      calls.find((call) => call.method === "POST" && call.path === "/api/v1/tasks")?.body,
    ).toEqual({
      title: "Label the crates",
      description: "",
      stage: "exploring",
      projectId: WEBSHOP.id,
    });
  });
});
