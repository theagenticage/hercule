/**
 * The records of the Settings > Triage specimen: the user's GitHub, Sentry
 * and Linear accounts, the Anthropic account new Threads use, and the
 * triage before it is set up and after a run.
 */
import type { Triage } from "@hercule/contract";
import { CONNECTIONS } from "./settings-connections-fixture";
import type { TriageSettingsRecords } from "./shell-page";
import { CLAUDE_SONNET, SPECIMEN_NOW } from "./sidebar-fixture";

/** The three accounts triage reads, as Settings > Connections names them. */
const READ_CONNECTIONS = CONNECTIONS.filter((connection) =>
  ["c-github", "c-sentry", "c-linear"].includes(connection.id),
);

const SET_UP: Triage = {
  state: "set-up",
  workflowId: "01a26840-0000-7000-8000-0000000000a1",
  agentId: "01a26840-0000-7000-8000-0000000000a2",
  profileId: "01a26840-0000-7000-8000-0000000000a3",
  providerAccountId: CLAUDE_SONNET.providerAccountId,
  harnessId: null,
  model: CLAUDE_SONNET.slug,
  enabled: false,
  schedule: "0 8-18/2 * * 1-5",
  timezone: null,
  playbook:
    "Never link a customer's support ticket to a pull request: the ticket stays with support.",
  linking: true,
  instructionsCurrent: true,
  missingDisallowedTools: [],
  extraGrants: [],
  lastRun: {
    runId: "01a26840-0000-7000-8000-0000000000b0",
    status: "completed",
    createdAt: new Date(SPECIMEN_NOW - 40 * 60 * 1000).toISOString(),
    record: {
      summary:
        "Judged 14 things that arrived since the last run: linked one pair, left one unsure.",
      judgedThrough: "131:github:pull-request:acme/storefront-web#6271",
      decisions: [
        {
          move: "linked",
          refs: ["github:pull-request:acme/storefront-web#6244", "sentry:issue:storefront-1z9"],
          reason: "The pull request's fix names the null cart total the Sentry issue reports.",
        },
        {
          move: "noted",
          refs: ["github:issue:acme/storefront-web#6255", "linear:issue:ACME-412"],
          reason: "Both mention checkout timeouts, but on different payment providers.",
        },
        {
          move: "left",
          refs: ["github:pull-request:acme/storefront-web#6271"],
          reason: "A dependency bump that nothing else in the Inbox mentions.",
        },
      ],
    },
  },
};

/** The scenes `?state=` picks. */
export const TRIAGE_SCENES: Readonly<
  Record<"not-set-up" | "set-up" | "edited" | "removed", TriageSettingsRecords>
> = {
  "not-set-up": {
    connections: READ_CONNECTIONS,
    providerAccountId: CLAUDE_SONNET.providerAccountId,
    triage: { state: "not-set-up" },
  },
  "set-up": {
    connections: READ_CONNECTIONS,
    providerAccountId: CLAUDE_SONNET.providerAccountId,
    triage: SET_UP,
  },
  edited: {
    connections: READ_CONNECTIONS,
    providerAccountId: CLAUDE_SONNET.providerAccountId,
    triage: { ...SET_UP, missingDisallowedTools: ["edit", "write"], extraGrants: ["task.create"] },
  },
  removed: {
    connections: READ_CONNECTIONS,
    providerAccountId: CLAUDE_SONNET.providerAccountId,
    triage: { state: "changed", workflowId: SET_UP.workflowId, rebuilds: ["agent", "profile"] },
  },
};
