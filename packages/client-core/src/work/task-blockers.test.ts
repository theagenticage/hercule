/** Tests the rows of Blocked by and Blocks, the Tasks that "Add a blocker" offers, and the words of each change. */
import { describe, expect, it } from "vitest";
import type { TaskStage } from "@hercule/contract";
import { buildCard } from "./cards.testing";
import {
  buildTaskBlockerSections,
  describeBlockerDone,
  describeBlockerFailure,
  describeBlockerGesture,
  describeBlockerLoopRefused,
  describeBlockerNothing,
  listBlockerCandidates,
  reverseBlockerDirection,
  type TaskBlockers,
} from "./task-blockers";

const task = (id: string, title: string, stage: TaskStage) => ({ id, title, stage });

const NO_BLOCKERS: TaskBlockers = { blockers: [], blockerCount: 0, blocks: [], blockCount: 0 };

describe("task-blockers", () => {
  it("builds Blocked by and Blocks sections with stage metadata, ordering, and overflow counts", () => {
    const stageCases: ReadonlyArray<{
      readonly stage: TaskStage;
      readonly stageName: string;
      readonly canOpen: boolean;
      readonly isQuiet: boolean;
    }> = [
      { stage: "exploring", stageName: "Exploring", canOpen: true, isQuiet: false },
      { stage: "planned", stageName: "Planned", canOpen: true, isQuiet: false },
      { stage: "building", stageName: "Building", canOpen: true, isQuiet: false },
      { stage: "in-review", stageName: "In review", canOpen: true, isQuiet: false },
      { stage: "landed", stageName: "Landed", canOpen: true, isQuiet: true },
      { stage: "done", stageName: "Done", canOpen: false, isQuiet: true },
      { stage: "dropped", stageName: "Dropped", canOpen: false, isQuiet: true },
    ];
    for (const { stage, ...row } of stageCases) {
      const { blockedBy } = buildTaskBlockerSections({
        ...NO_BLOCKERS,
        blockers: [task("t1", "Pack the crates", stage)],
        blockerCount: 1,
      });
      expect(blockedBy.rows, stage).toEqual([{ id: "t1", title: "Pack the crates", ...row }]);
    }

    expect(
      buildTaskBlockerSections({
        ...NO_BLOCKERS,
        blockers: [task("t2", "Second", "planned"), task("t1", "First", "done")],
        blockerCount: 2,
      }).blockedBy.rows.map((row) => row.id),
    ).toEqual(["t2", "t1"]);

    expect(
      buildTaskBlockerSections({
        ...NO_BLOCKERS,
        blocks: [task("t1", "Print labels", "building"), task("t2", "Ship the pallets", "done")],
        blockCount: 2,
      }).blocks.rows,
    ).toEqual([
      { id: "t1", title: "Print labels", stageName: "Building", canOpen: true, isQuiet: false },
      { id: "t2", title: "Ship the pallets", stageName: "Done", canOpen: false, isQuiet: false },
    ]);

    for (const { listed, total, words } of [
      { listed: 0, total: 0, words: null },
      { listed: 2, total: 2, words: null },
      { listed: 2, total: 3, words: "and 1 more" },
      { listed: 50, total: 62, words: "and 12 more" },
    ]) {
      const tasks = Array.from({ length: listed }, (_, index) =>
        task(`t${String(index)}`, `Task ${String(index)}`, "planned"),
      );
      const sections = buildTaskBlockerSections({
        blockers: tasks,
        blockerCount: total,
        blocks: tasks,
        blockCount: total,
      });
      expect(sections.blockedBy.moreWords, `${String(listed)}/${String(total)}`).toBe(words);
      expect(sections.blocks.moreWords, `${String(listed)}/${String(total)}`).toBe(words);
    }
  });

  it("filters and orders blocker candidates excluding self and existing blockers", () => {
    const cards = [
      buildCard("t1", { title: "Restore a basket after sign-in" }),
      buildCard("t2", { title: "Restore the wishlist", stage: "landed" }),
      buildCard("t3", { title: "Restore stock counts" }),
      buildCard("t4", { title: "Print depot pick lists" }),
    ];
    const scope = { taskId: "t1", blockedByIds: ["t3"] };

    expect(listBlockerCandidates(cards, "  ", scope)).toEqual([]);
    expect(listBlockerCandidates(cards, "restore", scope).map((card) => card.id)).toEqual(["t2"]);
    expect(
      listBlockerCandidates(cards, "restore", { taskId: "t4", blockedByIds: [] }).map(
        (card) => card.id,
      ),
    ).toEqual(["t1", "t3", "t2"]);

    const waiting = buildCard("t5", {
      title: "Restock the shelves",
      blockedBy: [{ id: "t1", title: "Restore a basket after sign-in", stage: "planned" }],
      blockedByCount: 1,
    });
    expect(listBlockerCandidates([...cards, waiting], "restock", scope)).toEqual([waiting]);
  });

  it("formats blocker change, failure, loop refusal, truncation, and direction reversal", () => {
    const title = "Restore a basket after sign-in";
    const blockerTitle = "Round loyalty points";

    expect(describeBlockerGesture("add", title, blockerTitle)).toBe(
      `Made ${title} wait on ${blockerTitle}`,
    );
    expect(describeBlockerGesture("remove", title, blockerTitle)).toBe(
      `Took ${blockerTitle} off what ${title} waits on`,
    );
    expect(describeBlockerDone("add", title, blockerTitle)).toBe(
      `${title} now waits on ${blockerTitle}.`,
    );
    expect(describeBlockerDone("remove", title, blockerTitle)).toBe(
      `${title} no longer waits on ${blockerTitle}.`,
    );
    expect(describeBlockerNothing("add", title, blockerTitle)).toBe(
      `${title} waited on ${blockerTitle} already, so nothing changed.`,
    );
    expect(describeBlockerNothing("remove", title, blockerTitle)).toBe(
      `${title} did not wait on ${blockerTitle}, so nothing was removed.`,
    );
    expect(describeBlockerFailure("add", title, blockerTitle, "That Task does not exist")).toBe(
      `${title} was not made to wait on ${blockerTitle}: That Task does not exist. Try again.`,
    );
    expect(describeBlockerFailure("remove", title, blockerTitle, "Offline")).toBe(
      `${blockerTitle} was not taken off what ${title} waits on: Offline. Try again.`,
    );
    expect(describeBlockerLoopRefused(title, blockerTitle)).toBe(
      `${title} was not made to wait on ${blockerTitle}.`,
    );
    expect(describeBlockerDone("add", "A".repeat(80), blockerTitle)).toMatch(/^A{1,40}… now waits/);
    expect(reverseBlockerDirection("add")).toBe("remove");
    expect(reverseBlockerDirection("remove")).toBe("add");
  });
});
