import type { JSX } from "react";
import type { TriageHold, TriageRunView, TriageUses } from "@hercule/client-core/triage";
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
        hint="Through Hercule, under its own permission profile."
        value={uses.reads}
      />
    </section>
  );
}

/**
 * Renders what holds a triage run back, and whether Hercule enforces each:
 * its grants, from what its profile holds now; its tool limits, which its
 * harness may not enforce and someone may have removed; and its shell on the
 * runner's machine, never. Shown before every button that sets it up or
 * starts a run.
 */
export function TriagePermissionsSection({
  grants,
  tools,
}: {
  readonly grants: TriageHold;
  readonly tools: TriageHold;
}): JSX.Element {
  return (
    <section className="set-sec" aria-label="What holds triage back">
      <h2>Permissions</h2>
      <ValueRow label="Hercule grants" hint={grants.words} value={grants.value} />
      <ValueRow label="Tools" hint={tools.words} value={tools.value} />
      <ValueRow
        label="Shell"
        hint="The Agent can run shell commands on the runner. Only its instructions prevent it from using local logins such as gh."
        value="Not enforced"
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
        <span
          className={`set-value triage-value${value === "Changed" || value === "Missing" ? " triage-value--changed" : ""}`}
          {...labels}
        >
          {value}
        </span>
      )}
    />
  );
}

/**
 * Renders the button that sets triage up, or sets it up again: `first` when
 * there is none, `repair` when some of it changed (`hint` then says what
 * setting up again makes anew), and `refresh` when its instructions are an
 * older release's. `blocked` is the reason it cannot be pressed, such as no
 * account to make its Agent on.
 */
export function TriageSetUpSection({
  mode,
  hint,
  blocked,
  isPending,
  error,
  onSetUp,
}: {
  readonly mode: "first" | "repair" | "refresh";
  readonly hint: string | undefined;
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
      hint: "Part of it was changed or removed.",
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
        hint={blocked ?? hint ?? words.hint}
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
  timezone,
  schedule,
  linking,
}: {
  readonly scheduleWords: string;
  /** The schedule's own time zone, or null when it follows the user's. */
  readonly timezone: string | null;
  readonly schedule: TriageSwitch;
  readonly linking: TriageSwitch;
}): JSX.Element {
  return (
    <section className="set-sec" aria-label="Triage runs">
      <h2>Runs</h2>
      <SwitchRow
        label="Run on a schedule"
        hint={`${scheduleWords}, in ${timezone ?? "your time zone"}. Off: it runs only when you press Run now.`}
        value={schedule}
      />
      <SwitchRow
        label="Link things"
        hint="Turning this off removes linking permission immediately, including for active runs on this profile. Runs started on another profile keep their permissions."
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
