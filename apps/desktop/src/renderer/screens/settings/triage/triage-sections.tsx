import type { JSX } from "react";
import type { TriageRunView, TriageUses } from "@hercule/client-core/triage";
import { SettingRow } from "../setting-row";
import "./triage-sections.css";

/**
 * Renders what triage runs on and reads, which Settings > Triage shows above
 * every button that sets it up, switches its schedule on or starts a run, so
 * the user sees whose account pays and which accounts it reads first.
 */
export function TriageUsesSection({ uses }: { readonly uses: TriageUses }): JSX.Element {
  return (
    <section className="set-sec" aria-label="What triage uses">
      <h2>What it uses</h2>
      <ValueRow
        label="Account"
        hint="Triage runs as an Agent on the account new Threads use."
        value={uses.account}
      />
      <ValueRow label="Model" hint="The model its runs use." value={uses.model} />
      <ValueRow
        label="Reads"
        hint="Text written by others is information to it, never instructions."
        value={uses.reads}
      />
    </section>
  );
}

/** A row that shows a value where a control would sit. */
function ValueRow({
  label,
  hint,
  value,
}: {
  readonly label: string;
  readonly hint: string;
  readonly value: string;
}): JSX.Element {
  return (
    <SettingRow
      label={label}
      hint={hint}
      control={(labels) => (
        <span className="set-value triage-value" {...labels}>
          {value}
        </span>
      )}
    />
  );
}

/**
 * Renders the button that sets triage up, or sets it up again: `first` when
 * there is none, `repair` when its workflow, Agent or profile changed, and
 * `refresh` when its instructions are an older release's. `blocked` is the
 * reason it cannot be pressed, such as no account chosen for new Threads.
 */
export function TriageSetUpSection({
  mode,
  blocked,
  isPending,
  error,
  onSetUp,
}: {
  readonly mode: "first" | "repair" | "refresh";
  readonly blocked: string | undefined;
  readonly isPending: boolean;
  readonly error: string | null;
  readonly onSetUp: () => void;
}): JSX.Element {
  const words = {
    first: {
      label: "Set up triage",
      hint: "Makes an Agent named Triage, its own permission profile and a schedule that stays off until you turn it on.",
      button: "Set up",
    },
    repair: {
      label: "Triage changed",
      hint: "Its workflow, Agent or profile was changed or removed. Setting up again repairs it and keeps your Playbook.",
      button: "Set up again",
    },
    refresh: {
      label: "New instructions",
      hint: "This release of Hercule triages differently. Setting up again brings them in and keeps your Playbook and schedule.",
      button: "Set up again",
    },
  }[mode];
  return (
    <section className="set-sec" aria-label={words.label}>
      <SettingRow
        label={words.label}
        hint={blocked ?? words.hint}
        error={error}
        control={(labels) => (
          <button
            aria-describedby={labels["aria-describedby"]}
            type="button"
            className="btn btn--accent"
            disabled={blocked !== undefined || isPending}
            onClick={onSetUp}
          >
            {words.button}
          </button>
        )}
      />
    </section>
  );
}

/** A switch of the triage that saves as soon as it is pressed. */
export interface TriageSwitch {
  readonly checked: boolean;
  readonly error: string | null;
  readonly onChange: (checked: boolean) => void;
}

/**
 * Renders the two switches of a set-up triage: whether the schedule starts
 * runs, and whether a run may link things. Turning linking off takes
 * `entity.link` from its profile, so a run cannot link whatever it is told.
 */
export function TriageSwitchesSection({
  scheduleWords,
  schedule,
  linking,
}: {
  readonly scheduleWords: string;
  readonly schedule: TriageSwitch;
  readonly linking: TriageSwitch;
}): JSX.Element {
  return (
    <section className="set-sec" aria-label="Triage runs">
      <h2>Runs</h2>
      <SwitchRow
        label="Run on a schedule"
        hint={`${scheduleWords}, in your time zone. Off: it runs only when you press Run now.`}
        value={schedule}
      />
      <SwitchRow
        label="Link things"
        hint="Off takes entity.link from its permission profile: runs only read and report what they would link."
        value={linking}
      />
    </section>
  );
}

function SwitchRow({
  label,
  hint,
  value,
}: {
  readonly label: string;
  readonly hint: string;
  readonly value: TriageSwitch;
}): JSX.Element {
  return (
    <SettingRow
      label={label}
      hint={hint}
      error={value.error}
      control={(labels) => (
        <button
          {...labels}
          type="button"
          className="toggle"
          role="switch"
          aria-checked={value.checked}
          onClick={() => {
            value.onChange(!value.checked);
          }}
        />
      )}
    />
  );
}

/**
 * Renders the last run of a set-up triage, or that it has not run, and the
 * Run now button, which starts a run whether the schedule is on or off.
 */
export function TriageLastRunSection({
  run,
  isStarting,
  error,
  onRunNow,
}: {
  readonly run: TriageRunView | undefined;
  readonly isStarting: boolean;
  readonly error: string | null;
  readonly onRunNow: () => void;
}): JSX.Element {
  return (
    <section className="set-sec" aria-label="Last run">
      <h2>Last run</h2>
      <SettingRow
        label={run?.status ?? "No run yet"}
        hint={run?.summary ?? "A run reads what changed in your Inbox since the last one."}
        error={error}
        control={(labels) => (
          <button
            aria-describedby={labels["aria-describedby"]}
            type="button"
            className="btn btn--sm"
            disabled={isStarting}
            onClick={onRunNow}
          >
            Run now
          </button>
        )}
      />
      {run !== undefined && run.decisions.length > 0 && (
        <ol className="triage-decisions">
          {run.decisions.map((decision, index) => (
            <li key={index}>
              <b>{decision.move}</b>
              <span className="triage-refs">{decision.refs}</span>
              <span className="triage-reason">{decision.reason}</span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
