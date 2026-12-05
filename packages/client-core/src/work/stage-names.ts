/**
 * The names of a Task's stages, as every screen shows them. They have a
 * module of their own, so a screen that names a stage, such as a thread's
 * card, does not carry the Work screen's code to do it.
 */
import type { BoardStage, TaskStage } from "@hercule/contract";

/** The name of each stage as the board shows it. */
export const STAGE_NAMES: Readonly<Record<BoardStage, string>> = {
  exploring: "Exploring",
  planned: "Planned",
  building: "Building",
  "in-review": "In review",
  landed: "Landed",
};

const TASK_STAGE_NAMES: Readonly<Record<TaskStage, string>> = {
  ...STAGE_NAMES,
  done: "Done",
  dropped: "Dropped",
};

/** Returns the name of a stage a Task can be at: the board's name, or "Done" or "Dropped". */
export const nameTaskStage = (stage: TaskStage): string => TASK_STAGE_NAMES[stage];
