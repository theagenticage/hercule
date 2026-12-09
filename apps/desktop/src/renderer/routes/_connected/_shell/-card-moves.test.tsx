/**
 * Tests moving cards through `useCardMoves`: a move shows at once and is sent
 * in order, a read that lands meanwhile cannot undo it, an answered move is
 * written into the cached board, a failed move goes back and says why, and
 * Undo takes its place in the queue the moment it is pressed and puts the
 * card back where it stood. What the cards do on screen needs a real layout,
 * so these tests only check which spring a change is played on.
 */
import { useSyncExternalStore, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { notifyManager, QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { invalidateWithoutCancelling, queryKeys, type HerculeClient } from "@hercule/client-core";
import { buildLogicalBoard } from "@hercule/client-core/work";
import { buildBoard, buildCard, listIds } from "@hercule/client-core/work/testing";
import type { WorkBoard } from "@hercule/contract";
import { flipByKey } from "../../../app/motion";
import type { PendingMove } from "../../../app/pending-card-moves";
import { openTestAccountScope } from "../../../app/testing-account-scope";
import { useCardMoves } from "./-card-moves";
import { workBoardQuery } from "./-work-board";

// The motion kernel measures a real layout. Here it only makes the change it is given and notes the spring.
vi.mock("../../../app/motion", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../app/motion")>()),
  flipByKey: vi.fn((options: { readonly mutate: () => void }) => {
    options.mutate();
  }),
}));

/** Returns the springs the board has been played on since the last call, oldest first. */
const takePlayedSprings = (): unknown[] => {
  const springs = vi.mocked(flipByKey).mock.calls.map(([options]) => options.spring);
  vi.mocked(flipByKey).mockClear();
  return springs;
};

const BOARD = buildBoard(
  buildCard("a", { stage: "building" }),
  buildCard("b", { stage: "building" }),
  buildCard("c", { stage: "in-review" }),
);

/** A request the test answers when it chooses. `via` is the operation it calls. */
interface HeldMove {
  readonly via: "move" | "update";
  readonly payload: unknown;
  readonly taskId: string;
  readonly accept: () => void;
  readonly refuse: (message: string) => void;
}

/**
 * Returns a client whose `task.move` and `task.update` wait for the test to
 * accept or refuse each request, and whose board read answers with `readBoard()`.
 */
const buildClient = (readBoard: () => WorkBoard | Promise<WorkBoard>) => {
  const held: HeldMove[] = [];
  let token = "token-of-ada";
  const hold =
    (via: HeldMove["via"]) =>
    ({ params, payload }: { params: { id: string }; payload: unknown }) =>
      new Promise((resolve, reject) => {
        held.push({
          via,
          payload,
          taskId: params.id,
          accept: () => {
            resolve({});
          },
          refuse: (message) => {
            reject(new Error(message));
          },
        });
      });
  const client = {
    getToken: () => token,
    task: {
      queryBoard: () => Promise.resolve().then(readBoard),
      move: hold("move"),
      update: hold("update"),
    },
  } as unknown as HerculeClient;
  /** Signs out and signs in as another user: the client then holds another token. */
  const signInAsAnotherUser = (): void => {
    token = "token-of-grace";
  };
  return { client, held, signInAsAnotherUser };
};

/** A read the test answers when it chooses. */
interface HeldRead {
  readonly resolve: (board: WorkBoard) => void;
  readonly reject: () => void;
}

/** Returns a `readBoard` for `setUp` whose every read waits for the test, and the reads so far, oldest first. */
const holdReads = () => {
  const reads: HeldRead[] = [];
  const readBoard = () =>
    new Promise<WorkBoard>((resolve, reject) => {
      reads.push({
        resolve,
        reject: () => {
          reject(new Error("offline"));
        },
      });
    });
  return { reads, readBoard };
};

const setUp = (readBoard: () => WorkBoard | Promise<WorkBoard> = () => BOARD) => {
  const { client, held, signInAsAnotherUser } = buildClient(readBoard);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(queryKeys.workBoard(), BOARD);
  // The undo stack and the pending moves belong to the scope and outlive a screen.
  const { scope, scopes } = openTestAccountScope(client, queryClient);
  const { undoStack, pendingCardMoves: pendingMoves } = scope;
  const returning: Array<readonly [string, string]> = [];
  const wrapper = ({ children }: { readonly children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  /** Mounts the hook as the Work screen does, with the board in the query cache. */
  const mount = () => {
    const scrollRef = { current: document.createElement("div") };
    const view = renderHook(
      () => {
        const { data } = useQuery(workBoardQuery(client));
        // The screen's logical board (`useLogicalBoard`), without held answers or merges.
        const shownMoves = useSyncExternalStore(pendingMoves.subscribe, pendingMoves.getSnapshot);
        const buildShownBoard = (
          serverBoard: WorkBoard | undefined,
          pending: readonly PendingMove[],
        ) =>
          serverBoard === undefined
            ? undefined
            : buildLogicalBoard(serverBoard, {
                changes: pending.map((each) => each.change),
                heldAnswers: [],
                heldMerges: [],
              }).board;
        const moves = useCardMoves({
          client,
          scope,
          readBoard: () =>
            buildShownBoard(
              queryClient.getQueryData<WorkBoard>(queryKeys.workBoard()),
              pendingMoves.getSnapshot(),
            ),
          scrollRef,
          onCardReturning: (taskId, stage) => {
            returning.push([taskId, stage]);
          },
          isCarrying: false,
        });
        return { ...moves, board: buildShownBoard(data, shownMoves) };
      },
      { wrapper },
    );
    takePlayedSprings();
    return view;
  };
  const view = mount();
  const findStage = (id: string, board = view.result.current.board) =>
    board?.cards.find((card) => card.id === id)?.stage;
  return {
    ...view,
    held,
    client,
    queryClient,
    undoStack,
    scopes,
    findStage,
    mount,
    returning,
    signInAsAnotherUser,
  };
};

/** Waits until `count` requests have been sent. A move is sent a moment after it is made. */
const waitForRequests = (held: readonly HeldMove[], count: number) =>
  waitFor(() => {
    expect(held).toHaveLength(count);
  });

/** Lets the promises of the queued requests and the reads that follow them run. */
const settleQueue = async (): Promise<void> => {
  for (let turn = 0; turn < 80; turn++) await Promise.resolve();
};

/** Lets the timer pass that delivers a changed query to the screen. */
const settleNews = (): Promise<unknown> => new Promise((resolve) => setTimeout(resolve, 20));

describe("useCardMoves", () => {
  it("shows moves at once, ignores no-ops, appends optional notes, and sends requests in order", async () => {
    const { result, findStage, held } = setUp();

    act(() => {
      result.current.moveCard({ taskId: "a", stage: "building" }, "No-op");
      result.current.moveCard({ taskId: "a", stage: "building", afterTaskId: null }, "No-op");
    });
    expect(held).toHaveLength(0);
    expect(result.current.line.isShown).toBe(false);

    act(() => {
      result.current.moveCard(
        { taskId: "a", stage: "in-review" },
        'Moved "a" to In review',
        "A note.",
      );
      result.current.moveCard({ taskId: "b", stage: "planned" }, "Moved b");
    });

    expect(findStage("a")).toBe("in-review");
    expect(findStage("b")).toBe("planned");
    await waitForRequests(held, 1);
    await settleQueue();
    expect(held.map((each) => each.taskId)).toEqual(["a"]);
    expect(result.current.line).toMatchObject({
      text: "Moved b.",
      canUndo: true,
      isShown: true,
    });

    await act(() => {
      held[0]!.accept();
      return Promise.resolve();
    });
    await waitForRequests(held, 2);
    expect(held.map((each) => each.taskId)).toEqual(["a", "b"]);
  });

  it("puts the card back, says why, and drops the refused move from Undo even when other moves succeeded", async () => {
    const { result, findStage, held } = setUp();
    act(() => {
      result.current.moveCard({ taskId: "a", stage: "in-review" }, "Moved a");
      result.current.moveCard({ taskId: "b", stage: "planned" }, "Moved b");
    });
    await waitForRequests(held, 1);
    await act(() => {
      held[0]!.refuse("the Task is gone.");
      return Promise.resolve();
    });
    await waitFor(() => {
      expect(findStage("a")).toBe("building");
    });
    expect(result.current.line.text).toBe(
      "The move did not save, so the card went back: the Task is gone. Try the move again.",
    );
    expect(result.current.line.canUndo).toBe(false);

    await waitForRequests(held, 2);
    await act(() => {
      held[1]!.accept();
      return Promise.resolve();
    });

    // Undo reverses b, and a is not left on the stack.
    act(() => {
      result.current.undoLastMove();
    });
    await waitForRequests(held, 3);
    expect(held[2]).toMatchObject({ taskId: "b", payload: { stage: "building" } });
    await act(() => {
      held[2]!.accept();
      return Promise.resolve();
    });
    await waitFor(() => {
      expect(result.current.line.text).toBe("Put back: Moved b.");
    });
    act(() => {
      result.current.undoLastMove();
    });
    await waitFor(() => {
      expect(result.current.line.text).toBe("Nothing to undo.");
    });
  });

  it("moves a card onto an Initiative, ignores a repeat move onto the same Initiative, and clears it on Undo", async () => {
    const { result, findStage, held } = setUp();
    const findInitiative = (id: string) =>
      result.current.board?.cards.find((card) => card.id === id)?.initiativeId;

    act(() => {
      result.current.moveCard(
        { taskId: "a", stage: "in-review", initiativeId: "checkout-rework" },
        "Moved a",
      );
      result.current.moveCard({ taskId: "a", initiativeId: "checkout-rework" }, "Moved a again");
    });
    expect(findInitiative("a")).toBe("checkout-rework");
    expect(result.current.line.text).toBe("Moved a.");

    act(() => {
      result.current.undoLastMove();
    });
    expect(findStage("a")).toBe("building");
    expect(findInitiative("a")).toBeUndefined();
    await waitForRequests(held, 1);
    expect(held[0]).toMatchObject({
      taskId: "a",
      payload: { stage: "in-review", initiativeId: "checkout-rework" },
    });
    await act(() => {
      held[0]!.accept();
      return Promise.resolve();
    });

    await waitForRequests(held, 2);
    expect(held[1]).toMatchObject({
      taskId: "a",
      payload: { stage: "building", initiativeId: null, afterTaskId: null },
    });
  });

  it("offers no Undo for a move made with canUndo false, and still says why when it is refused", async () => {
    const { result, held } = setUp();
    act(() => {
      result.current.moveCard(
        { taskId: "a", initiativeId: "checkout-rework" },
        "Put a on it",
        undefined,
        {
          canUndo: false,
        },
      );
    });

    expect(result.current.line).toMatchObject({
      text: "Put a on it.",
      canUndo: false,
      isShown: true,
    });
    await waitForRequests(held, 1);
    act(() => {
      result.current.undoLastMove();
    });
    await waitFor(() => {
      expect(result.current.line.text).toBe("Nothing to undo.");
    });

    await act(() => {
      held[0]!.refuse("the Task is gone.");
      return Promise.resolve();
    });
    await waitFor(() => {
      expect(result.current.line.text).toBe(
        "The move did not save, so the card went back: the Task is gone. Try the move again.",
      );
    });
  });

  it("queues Undo right behind a pending move and sends a later move after that Undo", async () => {
    const { result, findStage, held } = setUp();
    act(() => {
      result.current.moveCard({ taskId: "b", stage: "in-review", afterTaskId: "c" }, "Moved b");
    });
    act(() => {
      result.current.undoLastMove();
    });
    expect(findStage("b")).toBe("building");
    act(() => {
      result.current.moveCard({ taskId: "b", stage: "planned" }, "Moved b again");
    });

    await waitForRequests(held, 1);
    await act(() => {
      held[0]!.accept();
      return Promise.resolve();
    });
    await waitForRequests(held, 2);
    expect(held[1]).toMatchObject({
      taskId: "b",
      payload: { stage: "building", projectId: null, afterTaskId: "a" },
    });
    await act(() => {
      held[1]!.accept();
      return Promise.resolve();
    });
    await waitForRequests(held, 3);
    expect(held.map((each) => (each.payload as { stage: string }).stage)).toEqual([
      "in-review",
      "building",
      "planned",
    ]);
  });

  it("puts the card back through the Work screen that is open now, after a visit elsewhere", async () => {
    const { result, held, mount, findStage, queryClient, unmount } = setUp();
    act(() => {
      result.current.moveCard({ taskId: "a", stage: "in-review" }, "Moved a");
    });
    await waitForRequests(held, 1);
    await act(() => {
      held[0]!.accept();
      return Promise.resolve();
    });
    unmount();

    const movedBoard = buildBoard(
      buildCard("a", { stage: "in-review" }),
      buildCard("b", { stage: "building" }),
      buildCard("c", { stage: "in-review" }),
    );
    queryClient.setQueryData(queryKeys.workBoard(), movedBoard);
    const again = mount();
    expect(findStage("a", again.result.current.board)).toBe("in-review");
    act(() => {
      again.result.current.undoLastMove();
    });

    expect(findStage("a", again.result.current.board)).toBe("building");
    await waitForRequests(held, 2);
  });

  it("sends no undo when the move being undone was refused, even if another client moved the card", async () => {
    const { result, held, queryClient } = setUp();
    act(() => {
      result.current.moveCard({ taskId: "a", stage: "in-review" }, "Moved a");
    });
    await waitForRequests(held, 1);
    act(() => {
      queryClient.setQueryData(
        queryKeys.workBoard(),
        buildBoard(
          buildCard("a", { stage: "landed" }),
          buildCard("b", { stage: "building" }),
          buildCard("c", { stage: "in-review" }),
        ),
      );
      result.current.undoLastMove();
    });

    await act(async () => {
      held[0]!.refuse("afterTaskId is no longer in this cell");
      await settleQueue();
    });

    expect(held).toHaveLength(1);
    await waitFor(() => {
      expect(result.current.line.text).toMatch(
        /^Could not put back: Moved a\. That move did not save/,
      );
    });
  });

  describe("when the controller answers", () => {
    const BOARD_WITH_A_MOVED = buildBoard(
      buildCard("a", { stage: "in-review" }),
      buildCard("b", { stage: "building" }),
      buildCard("c", { stage: "in-review" }),
    );

    it("cancels an in-flight read on answer and preserves later pending moves when the next read lands", async () => {
      const { readBoard, reads } = holdReads();
      const setup = setUp(readBoard);
      const { held, findStage, queryClient } = setup;
      act(() => {
        setup.result.current.moveCard({ taskId: "a", stage: "in-review" }, "Moved a");
        setup.result.current.moveCard({ taskId: "b", stage: "planned" }, "Moved b");
      });
      await waitForRequests(held, 1);
      act(() => {
        invalidateWithoutCancelling(queryClient, queryKeys.workBoard());
      });
      await waitFor(() => {
        expect(reads).toHaveLength(1);
      });

      await act(async () => {
        held[0]!.accept();
        await settleQueue();
      });
      await waitFor(() => {
        expect(reads).toHaveLength(2);
      });
      // Old read resolving with stale board cannot publish; new read keeps pending move b.
      await act(async () => {
        reads[0]!.resolve(BOARD);
        reads[1]!.resolve(BOARD_WITH_A_MOVED);
        await settleQueue();
        await settleNews();
      });

      expect(findStage("a")).toBe("in-review");
      expect(findStage("b")).toBe("planned");
    });

    it("refetches after the last move without blocking the next move, and recovers after a failed refetch", async () => {
      const { readBoard, reads } = holdReads();
      const { result, held, findStage, queryClient } = setUp(readBoard);
      act(() => {
        result.current.moveCard({ taskId: "a", stage: "in-review" }, "Moved a");
      });
      await waitForRequests(held, 1);
      await act(async () => {
        held[0]!.accept();
        await settleQueue();
      });
      await waitFor(() => {
        expect(reads).toHaveLength(1);
      });

      // Next move does not wait for the post-move read to finish.
      act(() => {
        result.current.moveCard({ taskId: "b", stage: "planned" }, "Moved b");
      });
      await waitForRequests(held, 2);
      await act(async () => {
        held[1]!.accept();
        await settleQueue();
      });

      await act(async () => {
        reads[0]!.reject();
        await settleQueue();
      });
      expect(findStage("a")).toBe("in-review");

      act(() => {
        invalidateWithoutCancelling(queryClient, queryKeys.workBoard());
      });
      await waitFor(() => {
        expect(reads.length).toBeGreaterThanOrEqual(2);
      });
      await act(async () => {
        reads
          .at(-1)!
          .resolve(
            buildBoard(
              buildCard("a", { stage: "landed" }),
              buildCard("b", { stage: "planned" }),
              buildCard("c", { stage: "in-review" }),
            ),
          );
        await settleQueue();
      });

      await waitFor(() => {
        expect(findStage("a")).toBe("landed");
      });
    });

    it("keeps a move that is pending when an older read's news arrives late", async () => {
      const { readBoard, reads } = holdReads();
      const { result, held, findStage, queryClient } = setUp(readBoard);
      // Hold back the news of reads, as the default scheduler does with a timer.
      const delayed: (() => void)[] = [];
      notifyManager.setScheduler((callback) => {
        delayed.push(callback);
      });
      try {
        // This read ends before the move below is made.
        act(() => {
          invalidateWithoutCancelling(queryClient, queryKeys.workBoard());
        });
        await waitFor(() => {
          expect(reads).toHaveLength(1);
        });
        await act(async () => {
          reads[0]!.resolve(BOARD);
          await settleQueue();
        });
        act(() => {
          result.current.moveCard({ taskId: "a", stage: "in-review" }, "Moved a");
        });
        await waitForRequests(held, 1);
        await act(async () => {
          held[0]!.accept();
          await settleQueue();
        });
        await waitFor(() => {
          expect(reads).toHaveLength(2);
        });
        await act(async () => {
          reads[1]!.reject();
          await settleQueue();
        });
        expect(findStage("a")).toBe("in-review");

        // The news of the older read arrives now. It predates the move, so it cannot undo it.
        await act(async () => {
          while (delayed.length > 0) delayed.shift()!();
          await settleQueue();
        });

        expect(findStage("a")).toBe("in-review");
      } finally {
        notifyManager.setScheduler((callback) => setTimeout(callback, 0));
      }
    });
  });

  describe("motion", () => {
    it("plays key moves and undo on hand, refusal on travel, and plain moves without motion", async () => {
      const { result, held } = setUp();

      act(() => {
        result.current.moveCard({ taskId: "a", stage: "in-review" }, "Moved a");
      });
      expect(takePlayedSprings()).toEqual([]);
      await waitForRequests(held, 1);
      await act(() => {
        held[0]!.refuse("the Task is gone.");
        return Promise.resolve();
      });
      await waitFor(() => {
        expect(takePlayedSprings()).toEqual(["travel"]);
      });

      act(() => {
        result.current.moveCardWithMotion({ taskId: "b", stage: "planned" }, "Moved b");
      });
      expect(takePlayedSprings()).toEqual(["hand"]);
      act(() => {
        result.current.undoLastMove();
      });
      await waitForRequests(held, 2);
      await act(() => {
        held[1]!.accept();
        return Promise.resolve();
      });
      await waitFor(() => {
        expect(takePlayedSprings()).toEqual(["hand"]);
      });
    });
  });

  describe("ending a card (Done and Drop)", () => {
    /** Accepts the request at `index` and lets the queue go on. */
    const accept = async (held: readonly HeldMove[], index: number): Promise<void> => {
      await act(() => {
        held[index]!.accept();
        return Promise.resolve();
      });
    };

    /** Returns the board the controller shows once it has ended `taskId`: the board without that Task. */
    const withoutTask = (taskId: string): WorkBoard =>
      buildBoard(...BOARD.cards.filter((card) => card.id !== taskId));

    it("takes the card off the board, updates the cache on accept, restores on Undo, and ignores unknown cards", async () => {
      const { result, held, returning, queryClient } = setUp(() => withoutTask("b"));
      act(() => {
        result.current.endCard("nobody", "done");
      });
      expect(held).toHaveLength(0);

      act(() => {
        result.current.endCard("b", "done");
      });
      expect(listIds(result.current.board!.cards)).toEqual(["a", "c"]);
      expect(takePlayedSprings()).toEqual(["hand"]);
      await waitForRequests(held, 1);
      expect(held[0]).toMatchObject({ via: "update", taskId: "b", payload: { stage: "done" } });
      await accept(held, 0);
      await waitFor(() => {
        expect(listIds(queryClient.getQueryData<WorkBoard>(queryKeys.workBoard())!.cards)).toEqual([
          "a",
          "c",
        ]);
      });

      act(() => {
        result.current.undoLastMove();
      });
      expect(listIds(result.current.board!.cards)).toEqual(["a", "b", "c"]);
      expect(returning).toEqual([["b", "done"]]);
      await waitForRequests(held, 2);
      expect(held[1]).toMatchObject({
        via: "move",
        taskId: "b",
        payload: { stage: "building", projectId: null, afterTaskId: "a" },
      });
      await accept(held, 1);
      await waitFor(() => {
        expect(result.current.line.text).toBe('Put back: Marked "Task b" Done.');
      });
    });

    it("brings the card back on refusal, offers no Undo, and skips a queued undo for a refused update", async () => {
      const { result, held, returning } = setUp();
      act(() => {
        result.current.endCard("b", "dropped");
      });
      await waitForRequests(held, 1);
      await act(() => {
        held[0]!.refuse("Order is locked.");
        return Promise.resolve();
      });

      await waitFor(() => {
        expect(listIds(result.current.board!.cards)).toEqual(["a", "b", "c"]);
      });
      expect(returning).toEqual([["b", "dropped"]]);
      expect(result.current.line.canUndo).toBe(false);
      expect(takePlayedSprings()).toContain("travel");

      // A queued undo behind a refused update sends no move.
      act(() => {
        result.current.endCard("b", "done");
        result.current.undoLastMove();
      });
      await waitForRequests(held, 2);
      await act(() => {
        held[1]!.refuse("Order is locked.");
        return Promise.resolve();
      });
      await settleNews();
      expect(held).toHaveLength(2);
    });

    it("queues an end after prior moves, recovers endCardsTogether on error, and queues undo across remount", async () => {
      const { result, held, mount, unmount } = setUp(() =>
        buildBoard(...BOARD.cards.filter((card) => card.id !== "a")),
      );
      act(() => {
        expect(() => {
          result.current.endCardsTogether("done", () => {
            result.current.endCard("a", "done");
            throw new Error("stopped");
          });
        }).toThrow("stopped");
      });
      await waitForRequests(held, 1);
      await accept(held, 0);

      act(() => {
        result.current.endCard("b", "done");
      });
      await waitForRequests(held, 2);
      unmount();

      const again = mount();
      expect(listIds(again.result.current.board!.cards)).toEqual(["c"]);
      act(() => {
        again.result.current.undoLastMove();
      });
      expect(listIds(again.result.current.board!.cards)).toEqual(["c", "b"]);
      await settleQueue();
      expect(held).toHaveLength(2);
      await accept(held, 1);
      await waitForRequests(held, 3);
      expect(held.slice(1).map((each) => each.via)).toEqual(["update", "move"]);
    });
  });
});

describe("useCardMoves across a sign-out", () => {
  const NEXT_USERS_BOARD = buildBoard(
    buildCard("a", { stage: "building" }),
    buildCard("b", { stage: "building" }),
  );

  it("ignores late accept/refuse and drops queued moves after sign-out or scope close", async () => {
    const { result, held, queryClient, undoStack, scopes, signInAsAnotherUser } = setUp();
    act(() => {
      result.current.moveCard({ taskId: "a", stage: "in-review" }, "Moved a");
      result.current.moveCard({ taskId: "b", stage: "in-review" }, "Moved b");
    });
    await waitForRequests(held, 1);

    signInAsAnotherUser();
    act(() => {
      queryClient.setQueryData(queryKeys.workBoard(), NEXT_USERS_BOARD);
      scopes.close();
    });
    expect(await undoStack.undo()).toEqual({ kind: "empty" });
    await act(() => {
      held[0]!.accept();
      return Promise.resolve();
    });
    await settleQueue();

    expect(held).toHaveLength(1);
    expect(
      queryClient.getQueryData<WorkBoard>(queryKeys.workBoard())?.cards.map((card) => card.stage),
    ).toEqual(["building", "building"]);
  });
});

describe("useCardMoves with several cards at once", () => {
  const accept = async (held: readonly HeldMove[], index: number): Promise<void> => {
    await act(() => {
      held[index]!.accept();
      return Promise.resolve();
    });
  };

  const acceptRequests = async (
    held: readonly HeldMove[],
    first: number,
    end: number,
  ): Promise<void> => {
    for (let index = first; index < end; index++) {
      await waitFor(() => {
        expect(held.length).toBeGreaterThan(index);
      });
      await accept(held, index);
    }
  };

  const BOTH_TO_REVIEW = [
    { taskId: "a", stage: "in-review", afterTaskId: "c" },
    { taskId: "b", stage: "in-review", afterTaskId: "a" },
  ] as const;

  it("moves multiple cards in order, skips no-ops, and restores all with one Undo", async () => {
    const { result, findStage, held } = setUp();
    act(() => {
      result.current.moveCards([{ taskId: "a", stage: "building" }], () => "never");
    });
    expect(held).toHaveLength(0);

    act(() => {
      result.current.moveCards(BOTH_TO_REVIEW, (moves) => `Moved ${String(moves.length)} Tasks`);
    });
    expect(findStage("a")).toBe("in-review");
    expect(findStage("b")).toBe("in-review");
    expect(
      listIds(result.current.board!.cards.filter((card) => card.stage === "in-review")),
    ).toEqual(["c", "a", "b"]);
    await acceptRequests(held, 0, 2);

    act(() => {
      result.current.undoLastMove();
    });
    expect(findStage("a")).toBe("building");
    expect(findStage("b")).toBe("building");
    await acceptRequests(held, 2, 4);
    expect(held.slice(2).map((each) => [each.taskId, each.payload])).toEqual([
      ["a", { stage: "building", projectId: null, afterTaskId: null, refuseIfMerged: true }],
      ["b", { stage: "building", projectId: null, afterTaskId: "a", refuseIfMerged: true }],
    ]);
    await waitFor(() => {
      expect(result.current.line.text).toBe("Put back: Moved 2 Tasks.");
    });
  });

  it("moves a second card whose place the first card's move left looking unchanged, and undoes both", async () => {
    const { result, queryClient, held } = setUp();
    act(() => {
      queryClient.setQueryData(
        queryKeys.workBoard(),
        buildBoard(
          buildCard("a", { stage: "building" }),
          buildCard("b", { stage: "building" }),
          buildCard("c", { stage: "building" }),
        ),
      );
    });

    act(() => {
      result.current.moveCards(
        [
          { taskId: "a", stage: "building", afterTaskId: "c" },
          { taskId: "b", stage: "building", afterTaskId: "a" },
        ],
        () => "Moved 2 Tasks",
      );
    });

    expect(listIds(result.current.board!.cards)).toEqual(["c", "a", "b"]);
    await acceptRequests(held, 0, 2);
    expect(held.map((each) => each.taskId)).toEqual(["a", "b"]);

    act(() => {
      result.current.undoLastMove();
    });

    expect(listIds(result.current.board!.cards)).toEqual(["a", "b", "c"]);
  });

  it("says nothing was put back, and sends nothing, when none of the moves saved", async () => {
    const { result, held } = setUp();
    act(() => {
      result.current.moveCards(BOTH_TO_REVIEW, () => "Moved 2 Tasks");
    });
    await waitForRequests(held, 1);
    await act(() => {
      held[0]!.refuse("the Task is gone.");
      return Promise.resolve();
    });
    await waitForRequests(held, 2);
    await act(() => {
      held[1]!.refuse("the Task is gone.");
      return Promise.resolve();
    });

    // A gesture none of whose requests saved is not on the stack.
    await waitFor(() => {
      act(() => {
        result.current.undoLastMove();
      });
      expect(result.current.line.text).toBe("Nothing to undo.");
    });
    expect(held).toHaveLength(2);
  });
});
