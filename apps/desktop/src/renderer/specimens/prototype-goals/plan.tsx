/**
 * PROTOTYPE, throwaway (#1529). The plan: one row per task, in an order where
 * every task comes after what it waits on, with the dependencies drawn as arcs
 * in a rail on the left. While the plan is a draft, every title, dependency
 * and task can be changed; once it runs, a row opens in place to show its
 * attempts, its PR, the review it got and its proof.
 */
import { useLayoutEffect, useRef, useState, type JSX } from "react";
import { CloseIcon } from "../../icons/close";
import { PlusIcon } from "../../icons/plus";
import { ChevronRightIcon } from "../../icons/chevron-right";
import { AgentFace, poseOf, SourceMark, statusWords, TaskNode } from "./parts";
import { addTask, removeTask, renameTask, toggleDep, toggleTask, type TaskView } from "./store";
import type { Entry } from "./world";

const NODE_X = 30;

export function Plan({
  tasks,
  editing,
  openTask,
}: {
  readonly tasks: readonly TaskView[];
  readonly editing: boolean;
  readonly openTask: string | null;
}): JSX.Element {
  const listRef = useRef<HTMLOListElement>(null);
  const [ys, setYs] = useState<ReadonlyMap<string, number>>(new Map());
  const [hover, setHover] = useState<string | null>(null);
  const names = new Map(tasks.map((task) => [task.id, task.title]));

  // Where each node sits, for the arcs. Measured after every draw, and again when the list resizes.
  useLayoutEffect(() => {
    const list = listRef.current;
    if (list === null) return;
    const measure = (): void => {
      const top = list.getBoundingClientRect().top;
      const next = new Map<string, number>();
      for (const node of list.querySelectorAll<HTMLElement>("[data-node]")) {
        const box = node.getBoundingClientRect();
        next.set(node.dataset.node ?? "", box.top - top + box.height / 2);
      }
      setYs((prev) =>
        prev.size === next.size &&
        [...next].every(([id, y]) => Math.abs((prev.get(id) ?? -1) - y) < 0.5)
          ? prev
          : next,
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(list);
    return () => observer.disconnect();
  });

  const order = new Map(tasks.map((task, index) => [task.id, index]));
  const lit = hover ?? openTask;
  const edges = tasks.flatMap((task) =>
    task.deps.map((dep) => ({
      from: dep,
      to: task.id,
      done: tasks[order.get(dep) ?? 0]?.status === "done",
    })),
  );
  const height = Math.max(0, ...ys.values()) + 40;

  return (
    <div className="gp-plan" data-editing={editing ? "" : undefined}>
      <svg className="gp-arcs" width="64" height={height} aria-hidden="true">
        {edges.map((edge) => {
          const y1 = ys.get(edge.from);
          const y2 = ys.get(edge.to);
          if (y1 === undefined || y2 === undefined) return null;
          const span = Math.abs((order.get(edge.to) ?? 0) - (order.get(edge.from) ?? 0));
          const d = Math.min(30, 9 + span * 5);
          const isLit = lit !== null && (edge.from === lit || edge.to === lit);
          const dim = lit !== null && !isLit;
          return (
            <path
              key={`${edge.from}-${edge.to}`}
              d={`M${String(NODE_X)} ${String(y1 + 9)} C${String(NODE_X - d)} ${String(y1 + 9)} ${String(NODE_X - d)} ${String(y2 - 9)} ${String(NODE_X)} ${String(y2 - 9)}`}
              className={`gp-arc${edge.done ? " is-done" : ""}${isLit ? " is-lit" : ""}${dim ? " is-dim" : ""}`}
            />
          );
        })}
      </svg>
      <ol className="gp-tasks" ref={listRef}>
        {tasks.map((task) => (
          <TaskRow
            key={task.id}
            task={task}
            tasks={tasks}
            names={names}
            editing={editing}
            open={openTask === task.id}
            onHover={setHover}
          />
        ))}
      </ol>
      {editing ? <AddTask /> : null}
    </div>
  );
}

function TaskRow({
  task,
  tasks,
  names,
  editing,
  open,
  onHover,
}: {
  readonly task: TaskView;
  readonly tasks: readonly TaskView[];
  readonly names: ReadonlyMap<string, string>;
  readonly editing: boolean;
  readonly open: boolean;
  readonly onHover: (id: string | null) => void;
}): JSX.Element {
  const [picking, setPicking] = useState(false);
  const earlier = tasks.slice(
    0,
    tasks.findIndex((t) => t.id === task.id),
  );
  const head = (
    <>
      <span className="gp-node-slot" data-node={task.id}>
        <TaskNode task={task} />
      </span>
      <span className="gp-task-main">
        <span className="gp-task-title-line">
          {editing ? (
            <input
              className="gp-title-input"
              value={task.title}
              aria-label="Task title"
              onChange={(event) => renameTask(task.id, event.target.value)}
            />
          ) : (
            <span className="gp-task-title">{task.title}</span>
          )}
          {task.links.map((link) => (
            <span key={link.ref} className="gp-ref">
              <SourceMark kind={link.kind} size={12} />
              {link.ref}
            </span>
          ))}
          {task.byYou === true ? <span className="gp-ref gp-ref--you">Added by you</span> : null}
          {task.fromDecision ? (
            <span className="gp-ref gp-ref--you">From your decision</span>
          ) : null}
        </span>
        {editing ? (
          <span className="gp-deps">
            <span className="gp-deps-label">
              {task.deps.length === 0 ? "Starts right away" : "After"}
            </span>
            {task.deps.map((dep) => (
              <span key={dep} className="gp-dep-chip">
                {names.get(dep)}
                <button
                  type="button"
                  aria-label={`Do not wait on ${names.get(dep) ?? dep}`}
                  onClick={() => toggleDep(task.id, dep)}
                >
                  <CloseIcon size={10} />
                </button>
              </span>
            ))}
            {earlier.length > 0 ? (
              <span className="gp-dep-add">
                <button
                  type="button"
                  className="gp-dep-plus"
                  onClick={() => setPicking(!picking)}
                  aria-expanded={picking}
                >
                  <PlusIcon size={10} /> wait on…
                </button>
                {picking ? (
                  <span className="gp-dep-menu" role="menu">
                    {earlier.map((other) => (
                      <button
                        key={other.id}
                        type="button"
                        role="menuitemcheckbox"
                        aria-checked={task.deps.includes(other.id)}
                        onClick={() => {
                          toggleDep(task.id, other.id);
                          setPicking(false);
                        }}
                      >
                        <i className="menu-box" />
                        {other.title}
                      </button>
                    ))}
                  </span>
                ) : null}
              </span>
            ) : null}
          </span>
        ) : (
          <span
            className={`gp-task-now${task.status === "needs-you" ? " is-you" : ""}${task.status === "retrying" ? " is-fail" : ""}`}
          >
            {task.now === "" ? task.why : task.now}
          </span>
        )}
      </span>
      <span className="gp-task-side">
        {editing ? (
          <button
            type="button"
            className="icon-btn icon-btn--sm gp-remove"
            aria-label={`Remove ${task.title}`}
            onClick={() => removeTask(task.id)}
          >
            <CloseIcon size={14} />
          </button>
        ) : (
          <>
            <span className={`gp-status gp-status--${task.status}`}>
              {statusWords(task, names)}
            </span>
            {task.status === "queued" ? (
              <span className="gp-face-slot" />
            ) : (
              <AgentFace agent={task.agent} pose={poseOf(task)} size={22} />
            )}
            <span className={`gp-chev${open ? " is-open" : ""}`}>
              <ChevronRightIcon size={12} />
            </span>
          </>
        )}
      </span>
    </>
  );
  return (
    <li
      className={`gp-task gp-task--${task.status}${open ? " is-open" : ""}`}
      onMouseEnter={() => onHover(task.id)}
      onMouseLeave={() => onHover(null)}
    >
      {editing ? (
        <div className="gp-task-head">{head}</div>
      ) : (
        <button
          type="button"
          className="gp-task-head"
          aria-expanded={open}
          onClick={() => toggleTask(task.id)}
        >
          {head}
        </button>
      )}
      {open && !editing ? <TaskDetail task={task} /> : null}
    </li>
  );
}

const ENTRY_LABEL: { readonly [K in Entry["kind"]]: string } = {
  start: "Started",
  pr: "PR",
  "ci-pass": "Checks",
  "ci-fail": "Failed",
  retry: "Retry",
  review: "Review",
  addressed: "Fixed",
  merged: "Merged",
  decision: "You",
  proof: "Proof",
  flag: "Rollout",
};

function TaskDetail({ task }: { readonly task: TaskView }): JSX.Element {
  return (
    <div className="gp-detail">
      <p className="gp-detail-why">
        <b>Why this task</b> {task.why}
      </p>
      {task.pr !== null ? (
        <div className="gp-pr">
          <SourceMark kind="github" size={14} />
          <span className="gp-pr-ref">{task.pr.ref}</span>
          <span className="gp-pr-title">{task.pr.title}</span>
          <span className={`chip gp-pr-state gp-pr-state--${task.pr.state}`}>
            {task.pr.state === "merged" ? "Merged" : "Open"}
          </span>
          {task.pr.checks !== undefined ? (
            <span className="gp-pr-checks">{task.pr.checks}</span>
          ) : null}
        </div>
      ) : null}
      {task.log.length === 0 ? (
        <p className="gp-detail-empty">
          Nothing has happened yet: this task starts when what it waits on is done.
        </p>
      ) : (
        <ol className="gp-log">
          {task.log.map((entry, index) => (
            <li key={`${entry.at}-${String(index)}`} className={`gp-entry gp-entry--${entry.kind}`}>
              <time>{entry.at}</time>
              <span className="gp-entry-kind">{ENTRY_LABEL[entry.kind]}</span>
              <span className="gp-entry-text">
                {entry.text}
                {entry.detail !== undefined ? (
                  entry.kind === "ci-fail" ? (
                    <code className="gp-entry-code">{entry.detail}</code>
                  ) : (
                    <q className="gp-entry-quote">{entry.detail}</q>
                  )
                ) : null}
              </span>
            </li>
          ))}
        </ol>
      )}
      {task.proof.length > 0 ? (
        <div className="gp-proofs">
          {task.proof.map((proof) => (
            <div key={proof.label} className="gp-proof">
              <b>{proof.label}</b>
              <span>{proof.detail}</span>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function AddTask(): JSX.Element {
  const [title, setTitle] = useState("");
  return (
    <form
      className="gp-add"
      onSubmit={(event) => {
        event.preventDefault();
        if (title.trim() === "") return;
        addTask(title.trim());
        setTitle("");
      }}
    >
      <span className="gp-add-plus">
        <PlusIcon size={14} />
      </span>
      <input
        value={title}
        onChange={(event) => setTitle(event.target.value)}
        placeholder="Add a task, such as “Tell support about wallet refunds”"
        aria-label="Add a task"
      />
    </form>
  );
}
