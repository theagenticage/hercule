/**
 * The words of Settings > Triage (#1184, ADR 0061): what a triage runs on and
 * reads, shown before the user sets it up, switches its schedule on or starts
 * a run, and what its last run did.
 */
import {
  describeFailureCause,
  type Agent,
  type Connection,
  type DisallowedTool,
  type Harness,
  type ModelProfile,
  type PluginDetail,
  type Provider,
  type ProviderAccount,
  type SettingsState,
  type Triage,
  type TriageLastRun,
  type TriageMove,
  type TriagePart,
} from "@hercule/contract";
import { describeConnectionTypeName } from "./connection-settings";
import { listConnectionTypes } from "./connection-types";
import { buildProviderAccountName, resolveThreadHarnessId } from "./provider-accounts";
import { describeCronInWords } from "./schedule-text";
import { describeAge } from "./threads/age";
import { computeThreadStart } from "./threads/thread-defaults";

/** The account, harness and model a triage's Agent runs on; null for none or the default. */
export interface TriageAgentChoice {
  readonly providerAccountId: string | null;
  readonly harnessId: string | null;
  readonly model: string | null;
}

/**
 * Returns what a triage's Agent runs on: the Agent's own when one exists,
 * else what setting up would make it on, which is what a new Thread starts
 * on (`computeThreadStart`). Settings shows it and sends it to `setUp`, so
 * what the user saw is what is made.
 */
export const chooseTriageAgent = (
  triage: Triage,
  records: {
    readonly settingsUser: SettingsState["user"];
    readonly accounts: ReadonlyArray<ProviderAccount>;
    readonly modelProfiles: ReadonlyArray<ModelProfile>;
  },
): TriageAgentChoice => {
  if (triage.state === "set-up") return triage;
  if (triage.state === "changed" && triage.agent !== undefined) return triage.agent;
  return computeThreadStart(records);
};

/** What a triage runs on and what it reads, each in a line. */
export interface TriageUses {
  /** The provider account, or the words that say there is none. */
  readonly account: string;
  readonly model: string;
  /** Which accounts it reads, and that it may link across them. */
  readonly reads: string;
}

/**
 * Returns what a triage runs on and reads. A triage reads every account the
 * Inbox holds, now and later, so the words name the ones there are, as
 * Settings > Connections names them, say that one connected later is read
 * too, and that it may link things across them.
 */
export const describeTriageUses = (
  agent: TriageAgentChoice,
  records: {
    readonly accounts: ReadonlyArray<ProviderAccount>;
    readonly providers: ReadonlyArray<Provider>;
    readonly connections: ReadonlyArray<Connection>;
    /** The plugins, which declare the Connections' types. */
    readonly plugins: ReadonlyArray<PluginDetail>;
  },
): TriageUses => {
  const account = records.accounts.find((one) => one.id === agent.providerAccountId);
  const types = listConnectionTypes(records.plugins);
  const names = records.connections.map(
    (one) =>
      `${describeConnectionTypeName(
        one,
        types.find((type) => type.type === one.type),
      )} · ${one.label}`,
  );
  return {
    account:
      account === undefined
        ? "No account to run on"
        : buildProviderAccountName(records.providers, account),
    model: agent.model ?? "The account's default model",
    reads:
      names.length === 0
        ? "Everything in your Inbox, from every account you connect. None is connected yet."
        : `Everything in your Inbox from ${formatList(names)}, and from any account you connect later. It may link things across them.`,
  };
};

/** A row of what holds a triage back: its value where a control would sit, and its words. */
export interface TriageHold {
  readonly value: "Enforced" | "Not enforced" | "Changed" | "Missing";
  readonly words: string;
}

/** What an Agent can do with each tool, as the words that follow "The Agent can now". */
const TOOL_WORDS: Readonly<Record<DisallowedTool, string>> = {
  edit: "edit files",
  write: "write files",
  shell: "run shell commands",
  "web-search": "search the web",
  "web-fetch": "fetch web pages",
};

/** How many tools setting up makes a triage's Agent go without. */
const TRIAGE_TOOL_LIMITS = 4;

/**
 * Returns what holds a triage's tools back. Setting up makes its Agent go
 * without file edits, writes and web tools; `missing` names the ones someone
 * has since taken off that list, which a run may then use. Whether its
 * harness enforces the rest a made Agent says itself (`unenforced`); before
 * one is made, the harness it would run in declares it. An Agent someone
 * removed (`"removed"`) is described as the one setting up again makes.
 */
export const describeTriageTools = (
  agent: Pick<Agent, "unenforced"> | "removed" | undefined,
  missing: ReadonlyArray<DisallowedTool>,
  choice: TriageAgentChoice,
  records: {
    readonly accounts: ReadonlyArray<ProviderAccount>;
    readonly harnesses: ReadonlyArray<Harness>;
  },
): TriageHold => {
  const account = records.accounts.find((one) => one.id === choice.providerAccountId);
  const harness =
    account === undefined
      ? undefined
      : records.harnesses.find(
          (one) => one.id === resolveThreadHarnessId(account, choice.harnessId),
        );
  const enforced =
    agent === undefined || agent === "removed"
      ? harness?.declared.disallowedTools !== "unsupported"
      : !agent.unenforced.includes("disallowedTools");
  const name = harness?.displayName ?? "Its harness";
  if (agent === "removed") {
    return {
      value: "Missing",
      words: `Its Agent was removed. Setting up again makes a new one without file edits, writes and web tools, ${enforced ? `and ${name} enforces that.` : `but ${name} does not enforce that: only its instructions hold it back.`}`,
    };
  }
  if (missing.length > 0) {
    const restWords =
      missing.length === TRIAGE_TOOL_LIMITS
        ? ""
        : enforced
          ? ` ${name} still enforces the remaining limits.`
          : ` ${name} does not enforce the remaining limits: only its instructions hold it back.`;
    return {
      value: "Changed",
      words: `The Agent can now ${formatList(missing.map((tool) => TOOL_WORDS[tool]))}.${restWords}`,
    };
  }
  return enforced
    ? {
        value: "Enforced",
        words: `No file edits or writes and no web tools. ${name} enforces this.`,
      }
    : {
        value: "Not enforced",
        words: `It is told to go without file edits, writes and web tools, but ${name} does not enforce that: only its instructions hold it back.`,
      };
};

/**
 * What triage's own grants let a run read. They are account-wide: a run may
 * read any Task, Signal, workflow, run and Connection, while its instructions
 * tell it to read only the Inbox and its own runs.
 */
const TRIAGE_READS =
  "It can read all your Tasks, Signals, workflows, runs and Connections, though its instructions tell it to read only your Inbox and its own runs. It links things only while Link things is on.";

/**
 * Returns what a triage's grants let a run do through Hercule, from what its
 * permission profile holds now: `extra` names the grants someone added
 * beyond triage's reads and `entity.link`. A profile someone removed
 * (`"removed"`) is described as the one setting up again makes.
 */
export const describeTriageGrants = (extra: ReadonlyArray<string> | "removed"): TriageHold =>
  extra === "removed"
    ? {
        value: "Missing",
        words: `Its permission profile was removed. Setting up again makes a new one, with Link things off. ${TRIAGE_READS} Hercule enforces these grants.`,
      }
    : extra.length === 0
      ? { value: "Enforced", words: `${TRIAGE_READS} Hercule enforces these grants.` }
      : {
          value: "Changed",
          words: `${TRIAGE_READS} Its profile also allows ${formatList([...extra])}.`,
        };

const PART_WORDS: Readonly<Record<TriagePart, string>> = {
  agent: "a new Agent with the starting Playbook",
  profile: "a new permission profile with Link things off",
  schedule: "the default schedule",
  step: "the workflow's step",
};

/**
 * Returns what setting a changed triage up again does: what it makes anew,
 * what it keeps, and that it turns the schedule off.
 */
export const describeTriageRepair = (rebuilds: ReadonlyArray<TriagePart>): string =>
  `${
    rebuilds.length === 0
      ? "Its workflow, Agent and profile no longer point at each other. Setting up again joins them, and keeps your Playbook and Link things."
      : `Part of it was changed or removed. Setting up again makes ${formatList(rebuilds.map((part) => PART_WORDS[part]))}, and keeps the rest.`
  } It also turns the schedule off, so turn it on again when you want it to run. A run that is already going keeps the permission profile it started on.`;

/**
 * Returns an External Ref as a person reads it: the source's name and the
 * thing's identity, such as "GitHub acme/web#6244" for
 * `github:pull-request:acme/web#6244`. A ref of no installed plugin, or not
 * of that grammar, stays as it was written.
 */
export const describeTriageRef = (ref: string, plugins: ReadonlyArray<PluginDetail>): string => {
  const [system, kind, ...identity] = ref.split(":");
  const plugin = plugins.find((one) => one.id === system);
  return plugin === undefined || kind === undefined || identity.length === 0
    ? ref
    : `${plugin.displayName} ${identity.join(":")}`;
};

/** Joins names as English does: "A", "A and B", "A, B and C". */
const formatList = (names: ReadonlyArray<string>): string =>
  names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)!}`;

/** Returns a triage's schedule in words, or the cron expression when there are none. */
export const describeTriageSchedule = (schedule: string): string =>
  describeCronInWords(schedule) ?? schedule;

/** One decision of a run, in words. */
export interface TriageDecisionLine {
  readonly move: string;
  readonly refs: string;
  readonly reason: string;
}

/** What the last run of a triage did, in words. */
export interface TriageRunView {
  /** How the run ended and when, such as "Ran 2 hours ago". */
  readonly status: string;
  readonly summary: string | undefined;
  readonly decisions: ReadonlyArray<TriageDecisionLine>;
}

const MOVE_WORDS: Readonly<Record<TriageMove, string>> = {
  linked: "Linked",
  noted: "Not sure",
  left: "Left",
};

/**
 * Returns what the last run of a triage did, its age counted to `now`, with
 * its decisions' refs named by `describeTriageRef`.
 */
export const describeTriageRun = (
  run: TriageLastRun,
  now: Date,
  plugins: ReadonlyArray<PluginDetail>,
): TriageRunView => {
  const age = describeAge(run.createdAt, now);
  const status = {
    pending: "Starting now",
    running: "Running now",
    completed:
      run.record === undefined && run.rejected === undefined
        ? `Ran ${age}, and left no record`
        : `Ran ${age}`,
    failed: `Failed, started ${age}`,
    cancelled: `Cancelled, started ${age}`,
  }[run.status];
  const summary =
    run.rejected !== undefined
      ? `Hercule could not read its record: ${run.rejected}. The next run starts where it stopped, or where the run before stopped when that cannot be read.`
      : run.failure !== undefined
        ? `${describeFailureCause({ reason: run.failure.reason, message: run.failure.message })}. Links it made before it failed stay. The next run starts where the last finished run stopped.`
        : run.record?.summary;
  return {
    status,
    summary,
    decisions: (run.record?.decisions ?? []).map((decision) => ({
      move: MOVE_WORDS[decision.move],
      refs: decision.refs.map((ref) => describeTriageRef(ref, plugins)).join(" · "),
      reason: decision.reason,
    })),
  };
};
