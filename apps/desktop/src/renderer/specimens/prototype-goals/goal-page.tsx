/**
 * PROTOTYPE, throwaway (#1529). A goal's page: the one surface where Rogier
 * sees the outcome, where it stands and why, the one decision when there is
 * one, the plan, and what Hercule found for it.
 */
import type { JSX } from "react";
import { CheckIcon } from "../../icons/check";
import { ChevronLeftIcon } from "../../icons/chevron-left";
import { FlagIcon } from "../../icons/flag";
import { PauseIcon } from "../../icons/pause";
import { ShieldIcon } from "../../icons/shield";
import { AgentFace, poseOf, ProgressRail, SourceMark } from "./parts";
import { Plan } from "./plan";
import {
  currentEvent,
  decide,
  deriveTasks,
  isAsking,
  jumpTo,
  movingTasks,
  openIndex,
  startGoal,
  storyEvents,
  tasksAfter,
  togglePaused,
  type State,
  type TaskView,
} from "./store";
import {
  DECISION,
  GOAL,
  GUARDRAILS,
  OUTCOME,
  READ_ONLY,
  SEARCHED,
  SOURCES,
  type Source,
} from "./world";

export function GoalPage({ s }: { readonly s: State }): JSX.Element {
  const tasks = deriveTasks(s);
  const asking = isAsking(s);
  return (
    <div className="gp-page">
      <div className="desk-toolbar gp-toolbar">
        <div className="pill">
          <button type="button" className="pill-btn gp-crumb" onClick={openIndex}>
            <ChevronLeftIcon size={14} />
            Goals
          </button>
          <span className="gp-crumb-sep">/</span>
          <h1 className="pill-title gp-crumb-title">Wallet payments</h1>
        </div>
        <div className="gp-toolbar-tools">
          {s.phase === "run" && !asking ? (
            <button type="button" className="btn btn--quiet" onClick={togglePaused}>
              <PauseIcon size={14} />
              {s.paused ? "Resume goal" : "Pause goal"}
            </button>
          ) : null}
        </div>
      </div>
      <div className="gp-scroll">
        <div className="gp-col">
          <Hero s={s} tasks={tasks} asking={asking} />
          {asking ? <DecisionCard tasks={tasks} /> : null}
          {s.phase === "done" ? <Delivered tasks={tasks} /> : null}
          <div className="gp-grid">
            <section className="gp-main" aria-label="Plan">
              <header className="gp-sec-head">
                <h2>Plan</h2>
                <span>{planNote(s, tasks)}</span>
              </header>
              {s.drafted ? (
                <Plan tasks={tasks} editing={s.phase === "plan"} openTask={s.openTask} />
              ) : (
                <PlanDrafting />
              )}
            </section>
            <aside className="gp-aside">
              {s.phase === "run" ? <MovingNow tasks={tasks} /> : null}
              <Found s={s} />
              <Guardrails asking={asking} />
            </aside>
          </div>
        </div>
      </div>
    </div>
  );
}

const planNote = (s: State, tasks: readonly TaskView[]): string => {
  if (!s.drafted) return "Drafting from what was found";
  if (s.phase === "plan") return `${String(tasks.length)} tasks · change anything, then start`;
  const done = tasks.filter((task) => task.status === "done").length;
  return `${String(done)} of ${String(tasks.length)} done`;
};

function Hero({
  s,
  tasks,
  asking,
}: {
  readonly s: State;
  readonly tasks: readonly TaskView[];
  readonly asking: boolean;
}): JSX.Element {
  const done = tasks.filter((task) => task.status === "done").length;
  const forecast = storyEvents()
    .slice(0, s.applied)
    .reduce<string>((last, event) => event.forecast ?? last, "Jan 8");
  const headline =
    s.phase === "discover"
      ? "Looking for related work in Linear and GitHub, so nothing is done twice."
      : s.phase === "plan"
        ? "Here is the plan. It covers 3 tickets and builds on Mara’s draft without changing it. Change anything, then start."
        : s.phase === "done"
          ? `Delivered ${OUTCOME.at}, ${OUTCOME.early}.`
          : s.paused
            ? "Paused by you. Running work finishes its current step, nothing new starts."
            : (currentEvent(s)?.headline ?? "");
  return (
    <header
      className={`gp-hero${asking ? " is-asking" : ""}${s.phase === "done" ? " is-done" : ""}`}
    >
      <p className="gp-eyebrow">
        <span className="gp-eyebrow-flag">
          <FlagIcon size={12} />
        </span>
        Goal · {GOAL.project} · due {GOAL.due}, {GOAL.dueNote}
      </p>
      <h1 className="gp-title">{GOAL.title}</h1>
      <p className="gp-headline">
        {s.phase === "done" ? (
          <span className="gp-headline-check">
            <CheckIcon size={14} />
          </span>
        ) : s.phase === "discover" ? (
          <span className="gp-dots" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
        ) : null}
        {headline}
      </p>
      {s.drafted ? (
        <div className="gp-progress">
          <ProgressRail tasks={tasks} />
          <span className="gp-progress-words">
            {s.phase === "plan" ? (
              <b>{tasks.length} tasks</b>
            ) : (
              <b>
                {done} of {tasks.length}
              </b>
            )}{" "}
            {s.phase === "plan"
              ? `· ${String(tasks.filter((t) => t.deps.length === 0).length)} start right away · forecast Jan 8`
              : "done"}
            {s.phase === "run" ? (
              <>
                {" "}
                · forecast <b>{forecast}</b>, {daysBefore(forecast)} days before the due date
              </>
            ) : null}
          </span>
          {s.phase === "plan" ? (
            <span className="gp-hero-actions">
              <button type="button" className="btn btn--quiet" onClick={() => jumpTo("goal")}>
                Discard
              </button>
              <button type="button" className="btn btn--accent" onClick={startGoal}>
                Start · Hercule takes it from here
              </button>
            </span>
          ) : null}
        </div>
      ) : null}
    </header>
  );
}

const daysBefore = (forecast: string): number => 15 - Number(forecast.replace("Jan ", ""));

function DecisionCard({ tasks }: { readonly tasks: readonly TaskView[] }): JSX.Element {
  const held = tasks.filter((task) => task.status === "needs-you");
  const after = tasksAfter(tasks, held);
  const moving = movingTasks(tasks);
  return (
    <section className="gp-decision" aria-label="Decision needed">
      <div className="gp-decision-head">
        <span className="gp-you-pill">Needs you</span>
        <h2>{DECISION.question}</h2>
      </div>
      <p className="gp-decision-context">{DECISION.context}</p>
      <p className="gp-decision-why">
        <ShieldIcon size={14} />
        {DECISION.why}
      </p>
      <div className="gp-options">
        {DECISION.options.map((option) => (
          <div
            key={option.id}
            className={`gp-option${option.recommended ? " is-recommended" : ""}`}
          >
            <div className="gp-option-text">
              <b>
                {option.label}
                {option.recommended ? <span className="gp-rec">Hercule recommends</span> : null}
              </b>
              <span>{option.detail}</span>
              <small>{option.cost}</small>
            </div>
            <button
              type="button"
              className={option.recommended ? "btn btn--answer" : "btn"}
              onClick={() => decide(option.id)}
            >
              {option.button}
            </button>
          </div>
        ))}
      </div>
      <dl className="gp-decision-foot">
        <div>
          <dt>Waiting on your answer</dt>
          <dd>
            {held.map((task) => task.title).join(", ")}
            {after.length > 0
              ? `, and the ${String(after.length)} ${after.length === 1 ? "task" : "tasks"} after it: ${after.map((task) => task.title.toLowerCase()).join(", ")}`
              : ""}
          </dd>
        </div>
        <div>
          <dt>Still moving</dt>
          <dd>
            {moving.length === 0
              ? "Nothing. Every task left waits on your answer."
              : moving.map((task) => `${task.title}, ${lowerFirst(task.now)}`).join(" · ")}
          </dd>
        </div>
        <div>
          <dt>If you wait</dt>
          <dd>{DECISION.ifWait.replace(/^If you wait: /, "")}</dd>
        </div>
      </dl>
    </section>
  );
}

const lowerFirst = (text: string): string => text.charAt(0).toLowerCase() + text.slice(1);

function Delivered({ tasks }: { readonly tasks: readonly TaskView[] }): JSX.Element {
  const proof = tasks.flatMap((task) => task.proof);
  const prs = tasks.filter((task) => task.pr !== null).length;
  return (
    <section className="gp-delivered" aria-label="Outcome">
      <div className="gp-facts">
        {OUTCOME.facts.map((fact) => (
          <div key={fact.label} className="gp-fact">
            <b>{fact.label.startsWith("PRs") ? String(prs) : fact.value}</b>
            <span>{fact.label}</span>
          </div>
        ))}
      </div>
      <div className="gp-proof-list">
        <h3>Proof</h3>
        {proof.map((item) => (
          <div key={item.label} className="gp-proof-row">
            <CheckIcon size={14} />
            <b>{item.label}</b>
            <span>{item.detail}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

function PlanDrafting(): JSX.Element {
  return (
    <div className="gp-drafting" aria-label="Drafting the plan">
      {[0.92, 0.7, 0.84, 0.6, 0.76].map((width) => (
        <div key={width} className="gp-ghost-row">
          <i className="gp-ghost-dot" />
          <i className="gp-ghost-bar" style={{ width: `${String(width * 60)}%` }} />
        </div>
      ))}
    </div>
  );
}

function MovingNow({ tasks }: { readonly tasks: readonly TaskView[] }): JSX.Element {
  const moving = movingTasks(tasks);
  const held = tasks.filter((task) => task.status === "needs-you");
  return (
    <section className="gp-side-sec">
      <h3>
        Moving now
        <small>
          {moving.length} {moving.length === 1 ? "agent" : "agents"}
        </small>
      </h3>
      {moving.length === 0 ? (
        <p className="gp-side-empty">
          {held.length > 0 ? "Nothing can move until you answer." : "Nothing is running."}
        </p>
      ) : (
        <ul className="gp-moving">
          {moving.map((task) => (
            <MovingRow key={task.id} task={task} />
          ))}
        </ul>
      )}
      {held.length > 0 ? (
        <>
          <h4 className="gp-side-sub">Held for you</h4>
          <ul className="gp-moving">
            {held.map((task) => (
              <MovingRow key={task.id} task={task} />
            ))}
          </ul>
        </>
      ) : null}
    </section>
  );
}

function MovingRow({ task }: { readonly task: TaskView }): JSX.Element {
  return (
    <li className={`gp-moving-row gp-moving-row--${task.status}`}>
      <AgentFace agent={task.agent} pose={poseOf(task)} size={24} />
      <span>
        <b>{task.title}</b>
        <small>{task.now}</small>
      </span>
    </li>
  );
}

const VERDICT_LABEL: { readonly [K in Source["verdict"]]: string } = {
  task: "In the plan",
  merged: "Duplicate",
  branch: "Built on",
  "left-out": "Left out",
};

function Found({ s }: { readonly s: State }): JSX.Element {
  const shown = SOURCES.slice(0, s.found);
  const used = SOURCES.filter((src) => src.verdict === "task" || src.verdict === "branch").length;
  const dups = SOURCES.filter((src) => src.verdict === "merged").length;
  const left = SOURCES.filter((src) => src.verdict === "left-out").length;
  const complete = s.found >= SOURCES.length;
  // Once the plan runs, what was found is settled: one line each, the provenance on hover.
  const compact = s.phase === "run" || s.phase === "done";
  return (
    <section className="gp-side-sec">
      <h3>
        Found for this goal
        {complete ? (
          <small>
            {used} used · {dups} duplicate · {left} left out
          </small>
        ) : (
          <small>Searching…</small>
        )}
      </h3>
      {compact ? null : (
        <p className="gp-searched">
          {SEARCHED}. {READ_ONLY}
        </p>
      )}
      <ul className={`gp-sources${compact ? " is-compact" : ""}`}>
        {shown.map((src) => (
          <li
            key={src.id}
            className={`gp-source gp-source--${src.verdict}`}
            title={compact ? `Found: ${src.found}. ${src.verdictText}.` : undefined}
          >
            <SourceMark kind={src.kind} size={14} />
            <span className="gp-source-body">
              <span className="gp-source-title">
                <span className="gp-source-ref">{src.ref}</span> {src.title}
              </span>
              {compact ? null : (
                <>
                  <small>
                    {src.status} · <i>found:</i> {src.found}
                  </small>
                  <small className="gp-source-verdict">
                    <span className={`gp-verdict gp-verdict--${src.verdict}`}>
                      {VERDICT_LABEL[src.verdict]}
                    </span>
                    {src.verdictText}
                  </small>
                </>
              )}
            </span>
            {compact ? (
              <span className={`gp-verdict gp-verdict--${src.verdict}`}>
                {VERDICT_LABEL[src.verdict]}
              </span>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

function Guardrails({ asking }: { readonly asking: boolean }): JSX.Element {
  return (
    <section className="gp-side-sec">
      <h3>Hercule asks you before it</h3>
      <ul className="gp-guards">
        {GUARDRAILS.map((rule, index) => (
          <li key={rule} className={asking && index === 0 ? "is-hit" : undefined}>
            <ShieldIcon size={12} />
            {rule}
          </li>
        ))}
      </ul>
      <p className="gp-side-note">Anything else it decides itself, and says why in the plan.</p>
    </section>
  );
}
