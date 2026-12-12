/**
 * PROTOTYPE, throwaway (#1529). Goals: where Rogier states an outcome, and
 * glances at every goal he set, one line each, saying what moves and why. A
 * goal that needs him says so in marigold, with the question itself.
 */
import type { JSX } from "react";
import { Mark } from "../../marks/mark";
import { AgentFace } from "./parts";
import {
  currentEvent,
  deriveTasks,
  isAsking,
  openGoal,
  setDraft,
  submitGoal,
  type State,
} from "./store";
import { DECISION, GOAL, GOAL_TEXT, GUARDRAILS, OTHER_GOALS, type OtherGoal } from "./world";

export function GoalsIndex({ s }: { readonly s: State }): JSX.Element {
  const composing = s.phase === "compose";
  return (
    <div className="gp-page">
      <div className="desk-toolbar gp-toolbar">
        <div className="pill">
          <h1 className="pill-title">Goals</h1>
        </div>
      </div>
      <div className="gp-scroll">
        <div className="gp-col gp-col--index">
          {composing ? (
            <form
              className="gp-composer"
              onSubmit={(event) => {
                event.preventDefault();
                submitGoal();
              }}
            >
              <label className="gp-composer-label" htmlFor="gp-goal">
                What outcome do you want?
              </label>
              <textarea
                id="gp-goal"
                rows={2}
                value={s.draft}
                placeholder="Say what should be true when it is done, and by when"
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.shiftKey) {
                    event.preventDefault();
                    submitGoal();
                  }
                }}
              />
              <div className="gp-composer-foot">
                {s.draft !== "" ? (
                  <span className="gp-composer-read">
                    <span className="chip">Storefront</span>
                    <span className="chip">due Fri Jan 15</span>
                    <span className="gp-composer-hint">read from “checkout” and “Jan 15”</span>
                  </span>
                ) : (
                  <button type="button" className="gp-suggest" onClick={() => setDraft(GOAL_TEXT)}>
                    Try: “{GOAL_TEXT}”
                  </button>
                )}
                <button type="submit" className="btn btn--accent">
                  Set goal <kbd>↵</kbd>
                </button>
              </div>
              <p className="gp-composer-promise">
                Hercule looks for related tickets and PRs first, drafts a plan you can change, then
                works it to the end. It asks you only before it {GUARDRAILS[0]}, {GUARDRAILS[1]},{" "}
                {GUARDRAILS[2]} or {GUARDRAILS[3]}.
              </p>
            </form>
          ) : (
            <form className="gp-composer is-compact" onSubmit={(event) => event.preventDefault()}>
              <input
                placeholder="Set another goal: what should be true, and by when?"
                aria-label="Set another goal"
              />
              <button type="submit" className="btn btn--quiet">
                Set goal <kbd>↵</kbd>
              </button>
            </form>
          )}

          <section className="gp-goal-list" aria-label="Your goals">
            <header className="gp-sec-head">
              <h2>Your goals</h2>
              <span>{composing ? "3" : "4"} goals · 1 delivered</span>
            </header>
            <ul>
              {composing ? null : <ThisGoalRow s={s} />}
              {OTHER_GOALS.map((goal) => (
                <OtherGoalRow key={goal.id} goal={goal} />
              ))}
            </ul>
          </section>
        </div>
      </div>
    </div>
  );
}

function ThisGoalRow({ s }: { readonly s: State }): JSX.Element {
  const tasks = deriveTasks(s);
  const done = tasks.filter((task) => task.status === "done").length;
  const asking = isAsking(s);
  const working = tasks.filter((task) => task.status === "working" || task.status === "retrying");
  const line =
    s.phase === "discover"
      ? "Looking for related work in Linear and GitHub"
      : s.phase === "plan"
        ? "Draft plan ready for you to look over"
        : s.phase === "done"
          ? "Delivered Wed Dec 16 · 18% of checkouts used a wallet on day one"
          : (currentEvent(s)?.headline ?? "");
  return (
    <li>
      <button
        type="button"
        className={`gp-goal-row${asking ? " is-asking" : ""}`}
        onClick={openGoal}
      >
        <span className="gp-goal-mark">
          <Mark
            state={
              asking || s.phase === "plan" ? "waiting" : s.phase === "done" ? "done" : "working"
            }
            size={16}
          />
        </span>
        <span className="gp-goal-body">
          <b>{GOAL.title}</b>
          {asking ? (
            <span className="gp-goal-ask">
              Needs you: {DECISION.question} <u>Decide</u>
            </span>
          ) : (
            <span className="gp-goal-line">{line}</span>
          )}
        </span>
        <span className="gp-goal-faces">
          {working.slice(0, 3).map((task) => (
            <AgentFace key={task.id} agent={task.agent} pose="working" size={20} />
          ))}
        </span>
        <GoalMeter done={done} total={tasks.length} />
        <span className="gp-goal-due">
          {GOAL.project}
          <small>due Jan 15</small>
        </span>
      </button>
    </li>
  );
}

function OtherGoalRow({ goal }: { readonly goal: OtherGoal }): JSX.Element {
  return (
    <li>
      <div className={`gp-goal-row gp-goal-row--${goal.status}`}>
        <span className="gp-goal-mark">
          <Mark
            state={
              goal.status === "delivered"
                ? "done"
                : goal.status === "waiting"
                  ? "paused"
                  : "working"
            }
            size={16}
          />
        </span>
        <span className="gp-goal-body">
          <b>{goal.title}</b>
          <span className="gp-goal-line">{goal.line}</span>
        </span>
        <span className="gp-goal-faces">
          {goal.faces.map((agent) => (
            <AgentFace key={agent} agent={agent} pose="working" size={20} />
          ))}
        </span>
        <GoalMeter done={goal.done} total={goal.total} />
        <span className="gp-goal-due">
          {goal.project}
          <small>{goal.status === "delivered" ? "done" : `due ${goal.due}`}</small>
        </span>
      </div>
    </li>
  );
}

function GoalMeter({
  done,
  total,
}: {
  readonly done: number;
  readonly total: number;
}): JSX.Element {
  return (
    <span className="gp-goal-meter">
      <span className="meter">
        <i style={{ width: `${String((done / total) * 100)}%` }} />
      </span>
      <small>
        {done}/{total}
      </small>
    </span>
  );
}
