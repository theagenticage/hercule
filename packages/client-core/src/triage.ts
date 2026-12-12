/**
 * The words of Settings > Triage (#1184, ADR 0061): what a triage runs on and
 * reads, shown before the user sets it up, switches its schedule on or starts
 * a run, and what its last run did.
 */
import type {
  Connection,
  PluginDetail,
  Provider,
  ProviderAccount,
  TriageLastRun,
  TriageMove,
} from "@hercule/contract";
import { describeConnectionTypeName } from "./connection-settings";
import { listConnectionTypes } from "./connection-types";
import { buildProviderAccountName } from "./provider-accounts";
import { describeCronInWords } from "./schedule-text";
import { describeAge } from "./threads/age";

/** What a triage runs on and what it reads, each in a line. */
export interface TriageUses {
  /** The provider account, or the words that say none is chosen. */
  readonly account: string;
  readonly model: string;
  /** Which accounts it reads, and that it may link across them. */
  readonly reads: string;
}

/**
 * Returns what a triage runs on and reads. Before it is set up, `agent` is
 * what setting up would take: the account and model new Threads use.
 * A triage reads every account the Inbox holds, so the words name them all,
 * as Settings > Connections names them, and say it may link things across
 * them; nothing mixes accounts unseen.
 */
export const describeTriageUses = (
  agent: { readonly providerAccountId: string | undefined; readonly model: string | null },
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
        ? "No account chosen for new Threads"
        : buildProviderAccountName(records.providers, account),
    model: agent.model ?? "The account's default model",
    reads:
      names.length === 0
        ? "Nothing yet: no account is connected to your Inbox."
        : `Everything in your Inbox from ${formatList(names)}. It may link things across ${names.length === 1 ? "it" : "them"}.`,
  };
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

/** Returns what the last run of a triage did, its age counted to `now`. */
export const describeTriageRun = (run: TriageLastRun, now: Date): TriageRunView => {
  const age = describeAge(run.createdAt, now);
  const status = {
    pending: "Starting now",
    running: "Running now",
    completed: run.record === undefined ? `Ran ${age}, and left no record` : `Ran ${age}`,
    failed: `Failed, started ${age}. Links it made before it failed stay.`,
    cancelled: `Cancelled, started ${age}`,
  }[run.status];
  return {
    status,
    summary: run.record?.summary,
    decisions: (run.record?.decisions ?? []).map((decision) => ({
      move: MOVE_WORDS[decision.move],
      refs: decision.refs.join(" · "),
      reason: decision.reason,
    })),
  };
};
