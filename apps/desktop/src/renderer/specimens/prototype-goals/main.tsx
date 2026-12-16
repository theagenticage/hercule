/**
 * PROTOTYPE, throwaway (#1529). Goals in the desktop app: Rogier states an
 * outcome and trusts Hercule to deliver it. Start it with
 * `pnpm --filter @hercule/desktop prototype:goals`.
 *
 * One clickable story, end to end, with invented data and no controller:
 * set a goal, see what Hercule found in Linear and GitHub (with where it came
 * from and what was a duplicate), change the drafted plan, start it, watch it
 * move (a PR review, a failed check and its retry, proof), get asked one
 * consequential decision, answer it, see work resume, and see it delivered.
 *
 * `?step=goal|found|plan|moving|decision|glance|resumed|delivered` opens the
 * story at a step, stopped, for a screenshot; `?bar=off` hides the
 * prototype's own step bar. The theme comes from `?theme=`, as on every
 * specimen.
 *
 * The page mounts the real Work specimen for the shell and the sidebar, hides
 * its main pane, draws the prototype there, and adds a Goals row to the
 * sidebar's Work section.
 */
import "../fixed-clock";
import { createRoot } from "react-dom/client";
import type { JSX } from "react";
import { FlagIcon } from "../../icons/flag";
import { WORK_RECORDS, WORK_SIDEBAR_RECORDS } from "../work-fixture";
import { mountWorkSpecimen } from "../shell-page";
import "./prototype.css";
import { GoalPage } from "./goal-page";
import { GoalsIndex } from "./goals-index";
import {
  isAsking,
  jumpTo,
  openIndex,
  STORY_STEPS,
  stepOf,
  togglePlaying,
  useStory,
  type State,
  type StoryStep,
} from "./store";
import { OTHER_GOALS } from "./world";

const params = new URLSearchParams(location.search);
const showsBar = params.get("bar") !== "off";

function App(): JSX.Element {
  const s = useStory();
  return s.screen === "index" ? <GoalsIndex s={s} /> : <GoalPage s={s} />;
}

/** The sidebar's Goals row. Its count turns marigold while a goal waits on Rogier, like Waiting on you. */
function GoalsNav(): JSX.Element {
  const s = useStory();
  const asking = isAsking(s);
  return (
    <button type="button" className="nav-row is-on gp-nav-goals" onClick={openIndex}>
      <FlagIcon />
      <span>Goals</span>
      <b className={`count gp-nav-count${asking ? " count--you" : ""}`}>
        {asking ? 1 : openGoals(s)}
      </b>
    </button>
  );
}

/** Goals not yet delivered: the other goals still open, and this one once it is set. */
const openGoals = (s: State): number =>
  OTHER_GOALS.filter((goal) => goal.status !== "delivered").length +
  (s.phase === "compose" || s.phase === "done" ? 0 : 1);

function Bar(): JSX.Element {
  const s = useStory();
  const at = stepOf(s);
  return (
    <div className="gp-bar" role="toolbar" aria-label="Prototype story">
      <span className="gp-bar-label">Prototype · story</span>
      <div className="gp-bar-steps">
        {STORY_STEPS.map((step, index) => (
          <button
            key={step.id}
            type="button"
            className={step.id === at ? "is-on" : undefined}
            onClick={() => jumpTo(step.id)}
          >
            <small>{index + 1}</small>
            {step.name}
          </button>
        ))}
      </div>
      {s.phase === "run" || s.phase === "discover" ? (
        <button type="button" className="gp-bar-play" onClick={togglePlaying}>
          {s.playing ? "Pause the clock" : "Play the clock"}
        </button>
      ) : null}
    </div>
  );
}

await mountWorkSpecimen(WORK_SIDEBAR_RECORDS, WORK_RECORDS);

const main = document.querySelector<HTMLElement>("main.main");
if (main === null) throw new Error("The Work specimen drew no main pane.");
for (const child of main.children) (child as HTMLElement).style.display = "none";
const host = document.createElement("div");
host.className = "gp-host";
main.appendChild(host);
createRoot(host).render(<App />);

// The sidebar's Work section gets a Goals row, selected, before Overview.
const overview = document.querySelector<HTMLAnchorElement>('a.nav-row[href="/work"]');
if (overview !== null) {
  const navHost = document.createElement("span");
  navHost.className = "gp-nav-host";
  overview.classList.remove("is-on");
  overview.removeAttribute("aria-current");
  overview.before(navHost);
  createRoot(navHost).render(<GoalsNav />);
}

if (showsBar) {
  const barHost = document.createElement("div");
  document.body.appendChild(barHost);
  createRoot(barHost).render(<Bar />);
}

const start = params.get("step");
if (start !== null && STORY_STEPS.some((step) => step.id === start)) jumpTo(start as StoryStep);
document.documentElement.dataset.gpReady = "";
