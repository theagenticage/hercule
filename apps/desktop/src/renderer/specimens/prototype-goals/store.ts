/**
 * PROTOTYPE, throwaway (#1529). The prototype's one store: where Rogier is in
 * the story, the plan as he edited it, and his decision. What each task shows
 * is derived from the draft plan and the events applied so far, so jumping to
 * any step of the story is setting two numbers.
 */
import { useSyncExternalStore } from "react";
import {
  DRAFT_PLAN,
  EVENTS,
  GOAL_TEXT,
  REFUNDS_TASK,
  SOURCES,
  type Choice,
  type Entry,
  type PlanTask,
  type Pr,
  type Proof,
  type StoryEvent,
  type TaskStatus,
} from "./world";

export type Phase = "compose" | "discover" | "plan" | "run" | "done";
export type Screen = "index" | "goal";

export interface State {
  readonly screen: Screen;
  readonly phase: Phase;
  /** How many sources discovery has shown so far. */
  readonly found: number;
  /** Whether discovery has drafted the plan yet. */
  readonly drafted: boolean;
  /** How many events of the story have happened. */
  readonly applied: number;
  readonly playing: boolean;
  /** Whether Rogier paused the goal itself, which is part of the design; `playing` is the prototype's clock. */
  readonly paused: boolean;
  readonly choice: Choice | null;
  readonly plan: readonly PlanTask[];
  readonly openTask: string | null;
  readonly draft: string;
}

const INITIAL: State = {
  screen: "index",
  phase: "compose",
  found: 0,
  drafted: false,
  applied: 0,
  playing: true,
  paused: false,
  choice: null,
  plan: DRAFT_PLAN,
  openTask: null,
  draft: "",
};

let state: State = INITIAL;
const listeners = new Set<() => void>();

const set = (patch: Partial<State>): void => {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
  schedule();
};

export const useStory = (): State =>
  useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => state,
  );

export const getStory = (): State => state;

// ---------- The events that apply, given the decision ----------

/** The events of the story on the branch Rogier chose; before he chose, the shared ones. */
const eventsFor = (choice: Choice | null): readonly StoryEvent[] =>
  EVENTS.filter((event) => event.when === undefined || event.when === choice);

/** The index of the event that asks the decision. */
const ASK_INDEX = EVENTS.findIndex((event) => event.asks === true);

export const storyEvents = (): readonly StoryEvent[] => eventsFor(state.choice);

// ---------- Derived: the tasks as they stand ----------

export interface TaskView extends PlanTask {
  readonly status: TaskStatus;
  readonly now: string;
  readonly log: readonly Entry[];
  readonly pr: Pr | null;
  readonly proof: readonly Proof[];
  /** Whether the task came from the decision. */
  readonly fromDecision: boolean;
}

/**
 * The plan's tasks after the events applied so far. A task Rogier added runs
 * beside the proof task: it starts and finishes with it.
 */
export const deriveTasks = (s: State): readonly TaskView[] => {
  const events = eventsFor(s.choice).slice(0, s.applied);
  const hasRefunds =
    s.choice === "upgrade" && events.some((e) => e.steps.some((p) => p.task === "t8"));
  const plan: PlanTask[] = [...s.plan];
  if (hasRefunds) {
    const at = plan.findIndex((task) => task.id === "t1");
    plan.splice(at + 1, 0, REFUNDS_TASK);
    // The rollout waits for refunds-service too.
    const rollout = plan.findIndex((task) => task.id === "t7");
    if (rollout !== -1) plan[rollout] = { ...plan[rollout]!, deps: [...plan[rollout]!.deps, "t8"] };
  }
  const ids = new Set(plan.map((task) => task.id));
  const views = new Map<string, TaskView>(
    plan.map((task) => [
      task.id,
      {
        ...task,
        deps: task.deps.filter((dep) => ids.has(dep)),
        status: "queued",
        now: "",
        log: [],
        pr: null,
        proof: [],
        fromDecision: task.id === REFUNDS_TASK.id,
      },
    ]),
  );
  const yours = plan.filter((task) => task.byYou === true).map((task) => task.id);
  for (const event of events) {
    for (const step of event.steps) {
      const targets = step.task === "t6" ? ["t6", ...yours] : [step.task];
      for (const id of targets) {
        const view = views.get(id);
        if (view === undefined) continue;
        const own = id === step.task;
        views.set(id, {
          ...view,
          status: step.status ?? view.status,
          now: own
            ? (step.now ?? view.now)
            : step.status === "done"
              ? "Done beside the proof"
              : "Working beside the proof",
          log: own && step.entry !== undefined ? [...view.log, step.entry] : view.log,
          pr: own ? (step.pr ?? view.pr) : view.pr,
          proof: own && step.proof !== undefined ? [...view.proof, ...step.proof] : view.proof,
        });
      }
    }
  }
  return plan.map((task) => views.get(task.id)!);
};

/** Tasks an agent is on right now: working, retrying, or handling a review. */
export const movingTasks = (tasks: readonly TaskView[]): readonly TaskView[] =>
  tasks.filter(
    (task) => task.status === "working" || task.status === "review" || task.status === "retrying",
  );

/** The unfinished tasks that wait, directly or through others, on the given ones. */
export const tasksAfter = (
  tasks: readonly TaskView[],
  roots: readonly TaskView[],
): readonly TaskView[] => {
  const blocked = new Set(roots.map((task) => task.id));
  let grew = true;
  while (grew) {
    grew = false;
    for (const task of tasks) {
      if (!blocked.has(task.id) && task.deps.some((dep) => blocked.has(dep))) {
        blocked.add(task.id);
        grew = true;
      }
    }
  }
  return tasks.filter(
    (task) => blocked.has(task.id) && !roots.includes(task) && task.status !== "done",
  );
};

export const currentEvent = (s: State): StoryEvent | undefined =>
  eventsFor(s.choice)[s.applied - 1];

export const isAsking = (s: State): boolean =>
  s.phase === "run" && s.choice === null && s.applied === ASK_INDEX + 1;

// ---------- Actions ----------

export const setDraft = (draft: string): void => set({ draft });

export const openIndex = (): void => set({ screen: "index", openTask: null });
export const openGoal = (): void => set({ screen: "goal" });

export const submitGoal = (): void =>
  set({
    screen: "goal",
    phase: "discover",
    found: 0,
    drafted: false,
    draft: state.draft.trim() === "" ? GOAL_TEXT : state.draft,
  });

export const startGoal = (): void =>
  set({ phase: "run", applied: 1, playing: true, openTask: null });

export const decide = (choice: Choice): void =>
  set({ choice, applied: state.applied + 1, playing: true });

export const togglePlaying = (): void => set({ playing: !state.playing });

export const togglePaused = (): void => set({ paused: !state.paused });

export const toggleTask = (id: string): void =>
  set({ openTask: state.openTask === id ? null : id });

export const renameTask = (id: string, title: string): void =>
  set({ plan: state.plan.map((task) => (task.id === id ? { ...task, title } : task)) });

export const removeTask = (id: string): void =>
  set({
    plan: state.plan
      .filter((task) => task.id !== id)
      .map((task) => ({ ...task, deps: task.deps.filter((dep) => dep !== id) })),
  });

export const toggleDep = (id: string, dep: string): void =>
  set({
    plan: state.plan.map((task) =>
      task.id !== id
        ? task
        : {
            ...task,
            deps: task.deps.includes(dep)
              ? task.deps.filter((d) => d !== dep)
              : [...task.deps, dep],
          },
    ),
  });

let added = 0;
export const addTask = (title: string): void => {
  added += 1;
  const task: PlanTask = {
    id: `y${String(added)}`,
    title,
    why: "Added by you",
    deps: ["t3"],
    agent: "proof",
    links: [],
    byYou: true,
  };
  // It goes before the proof, which waits for it.
  const plan = [...state.plan];
  const proof = plan.findIndex((t) => t.id === "t6");
  const at = proof === -1 ? plan.length : proof;
  plan.splice(at, 0, task);
  set({
    plan: plan.map((t) => (t.id === "t6" ? { ...t, deps: [...t.deps, task.id] } : t)),
  });
};

// ---------- Jumping to a step of the story ----------

export type StoryStep =
  | "goal"
  | "found"
  | "plan"
  | "moving"
  | "decision"
  | "glance"
  | "resumed"
  | "delivered";

export const STORY_STEPS: readonly { readonly id: StoryStep; readonly name: string }[] = [
  { id: "goal", name: "Set a goal" },
  { id: "found", name: "Discovery" },
  { id: "plan", name: "Plan" },
  { id: "moving", name: "Moving" },
  { id: "decision", name: "Decision" },
  { id: "glance", name: "Glance" },
  { id: "resumed", name: "Resumed" },
  { id: "delivered", name: "Delivered" },
];

/** The number of events, on the upgrade branch, that make up a marked step of the story. */
const markedAt = (mark: "moving" | "resumed"): number =>
  eventsFor("upgrade").findIndex((event) => event.mark === mark) + 1;

export const jumpTo = (step: StoryStep): void => {
  const base = { ...INITIAL, draft: GOAL_TEXT, playing: false };
  switch (step) {
    case "goal":
      state = { ...base, draft: "" };
      break;
    case "found":
      state = { ...base, screen: "goal", phase: "discover", found: 4, drafted: false };
      break;
    case "plan":
      state = { ...base, screen: "goal", phase: "plan", found: SOURCES.length, drafted: true };
      break;
    case "moving":
      state = {
        ...base,
        screen: "goal",
        phase: "run",
        found: SOURCES.length,
        drafted: true,
        applied: markedAt("moving"),
        openTask: "t3",
      };
      break;
    case "decision":
      state = {
        ...base,
        screen: "goal",
        phase: "run",
        found: SOURCES.length,
        drafted: true,
        applied: ASK_INDEX + 1,
      };
      break;
    case "glance":
      state = {
        ...base,
        screen: "index",
        phase: "run",
        found: SOURCES.length,
        drafted: true,
        applied: ASK_INDEX + 1,
      };
      break;
    case "resumed":
      state = {
        ...base,
        screen: "goal",
        phase: "run",
        found: SOURCES.length,
        drafted: true,
        choice: "upgrade",
        applied: markedAt("resumed"),
        openTask: "t3",
      };
      break;
    case "delivered":
      state = {
        ...base,
        screen: "goal",
        phase: "done",
        found: SOURCES.length,
        drafted: true,
        choice: "upgrade",
        applied: eventsFor("upgrade").length,
      };
      break;
  }
  for (const listener of listeners) listener();
  schedule();
};

/** Which story step the state is at, for the bar. */
export const stepOf = (s: State): StoryStep => {
  if (s.phase === "compose") return "goal";
  if (s.phase === "discover") return "found";
  if (s.phase === "plan") return "plan";
  if (s.phase === "done") return "delivered";
  if (s.choice === null)
    return isAsking(s) ? (s.screen === "index" ? "glance" : "decision") : "moving";
  return "resumed";
};

// ---------- The clock that moves the story ----------

/** Milliseconds between one discovery result and the next, and between events. */
const FOUND_EVERY = 420;
const EVENT_EVERY = 2200;

let timer: ReturnType<typeof setTimeout> | null = null;

/** Arms the one timer for whatever moves next on its own, if anything does. */
function schedule(): void {
  if (timer !== null) clearTimeout(timer);
  timer = null;
  const s = state;
  if (s.phase === "discover") {
    if (!s.playing) return;
    if (s.found < SOURCES.length) {
      timer = setTimeout(() => set({ found: s.found + 1 }), FOUND_EVERY);
    } else if (!s.drafted) {
      timer = setTimeout(() => set({ drafted: true, phase: "plan" }), 900);
    }
    return;
  }
  if (s.phase !== "run" || !s.playing || s.paused || isAsking(s)) return;
  const total = eventsFor(s.choice).length;
  timer = setTimeout(
    () => {
      if (state.applied >= total) set({ phase: "done" });
      else set({ applied: state.applied + 1 });
    },
    s.applied >= total ? 1200 : EVENT_EVERY,
  );
}
