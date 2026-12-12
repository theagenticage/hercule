/**
 * PROTOTYPE, throwaway (#1529). Small pieces the Goals screens share: a
 * source's brand mark, a task's state words, the progress rail.
 */
import type { CSSProperties, JSX } from "react";
import { Face } from "../../faces/face";
import { Mark } from "../../marks/mark";
import type { TaskView } from "./store";
import { AGENTS, GITHUB_MARK_PATH, LINEAR_MARK_PATH, type AgentId, type SourceKind } from "./world";

export function SourceMark({
  kind,
  size,
}: {
  readonly kind: SourceKind;
  readonly size?: number;
}): JSX.Element {
  const px = size ?? 14;
  return (
    <svg
      className={`gp-brand gp-brand--${kind}`}
      viewBox="0 0 16 16"
      width={px}
      height={px}
      aria-hidden="true"
    >
      <path d={kind === "linear" ? LINEAR_MARK_PATH : GITHUB_MARK_PATH} fill="currentColor" />
    </svg>
  );
}

export function AgentFace({
  agent,
  pose,
  size,
}: {
  readonly agent: AgentId;
  readonly pose: "working" | "waiting" | "done" | "idle" | "failed";
  readonly size: number;
}): JSX.Element {
  return <Face look={AGENTS[agent].look} pose={pose} size={size} />;
}

/** The pose of the agent on a task, by the task's status. */
export const poseOf = (task: TaskView): "working" | "waiting" | "done" | "idle" | "failed" => {
  switch (task.status) {
    case "working":
      return "working";
    case "retrying":
      return "failed";
    case "needs-you":
      return "waiting";
    case "review":
      return "idle";
    case "done":
      return "done";
    case "queued":
      return "idle";
  }
};

/** A task's status in a few words, for the right-hand side of its row. */
export const statusWords = (task: TaskView, names: ReadonlyMap<string, string>): string => {
  switch (task.status) {
    case "working":
      return "Working";
    case "retrying":
      return "Retrying, attempt 2";
    case "needs-you":
      return "Needs you";
    case "review": {
      // An agent making a reviewer's change is still at work; otherwise the PR waits on a person.
      const words = task.now.startsWith("Waiting") ? "In review" : "Addressing review";
      return task.pr === null || task.pr.ref.length > 6 ? words : `${words} · ${task.pr.ref}`;
    }
    case "done":
      return task.pr === null
        ? "Done"
        : task.pr.ref.length > 6
          ? "Merged"
          : `Merged ${task.pr.ref}`;
    case "queued": {
      const waiting = task.deps.map((dep) => names.get(dep)).filter((name) => name !== undefined);
      return waiting.length === 0
        ? "Ready"
        : `After ${String(waiting.length)} ${waiting.length === 1 ? "task" : "tasks"}`;
    }
  }
};

/** The node a task draws in the plan's rail. */
export function TaskNode({ task }: { readonly task: TaskView }): JSX.Element {
  switch (task.status) {
    case "done":
      return <Mark state="done" size={16} />;
    case "needs-you":
      return <Mark state="waiting" size={16} />;
    case "retrying":
      return <Mark state="failed" size={16} />;
    case "working":
      return <i className="gp-node gp-node--working" />;
    case "review":
      return <i className="gp-node gp-node--review" />;
    case "queued":
      return <i className="gp-node" />;
  }
}

/** One segment per task, in plan order, coloured by where the task stands. */
export function ProgressRail({ tasks }: { readonly tasks: readonly TaskView[] }): JSX.Element {
  return (
    <div
      className="gp-rail"
      role="img"
      aria-label={`${String(tasks.filter((t) => t.status === "done").length)} of ${String(tasks.length)} tasks done`}
    >
      {tasks.map((task) => (
        <i
          key={task.id}
          className={`gp-seg gp-seg--${task.status}`}
          style={{ "--n": tasks.length } as CSSProperties}
        />
      ))}
    </div>
  );
}
