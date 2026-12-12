/**
 * The records the Notifications specimen draws: three decisions that wait on
 * the user (one an approval, which the thread answers), reports since the
 * user last checked, and older ones, at the specimens' clock, Tuesday
 * 29 September 2026, 09:41 UTC.
 */
import type { Notification } from "@hercule/contract";
import { FIX_THREAD_ID, MIGRATE_THREAD_ID, STUDIO_MAC } from "./sidebar-fixture";

/** What the Notifications specimen shows: the open decisions, every notification, and the marker. */
export interface NotificationsRecords {
  readonly open: ReadonlyArray<Notification>;
  readonly listed: ReadonlyArray<Notification>;
  readonly lastChecked: string;
  /** When set, every notification read fails with this message. */
  readonly failure?: string;
}

/** Returns the id of notification `number`. */
const buildId = (number: number): string =>
  `01a06d02-a100-7000-8000-${String(number).padStart(12, "0")}`;

const BUGFIX_WORKFLOW_ID = "01a06d02-a200-7000-8000-000000000001";
const NIGHTLY_RUN_ID = "01a06d02-a300-7000-8000-000000000001";
const DIGEST_RUN_ID = "01a06d02-a300-7000-8000-000000000002";
const TRIAGE_RUN_ID = "01a06d02-a300-7000-8000-000000000003";

/** Returns the instant at `time`, "HH:MM", on `date`, "YYYY-MM-DD", UTC. */
const at = (date: string, time: string): string => `${date}T${time}:00.000Z`;

const BREAKER = {
  id: buildId(1),
  kind: "core.breaker-tripped",
  title: "Trigger push of Bugfix was paused",
  body: "The trigger matched more events than its spawn bound of 10 runs an hour allows, so it was paused. It holds every event it matches until you resume it.",
  producer: { type: "core" },
  subject: [
    { kind: "trigger", workflowId: BUGFIX_WORKFLOW_ID, triggerId: "push" },
    { kind: "workflow", id: BUGFIX_WORKFLOW_ID },
  ],
  actions: [
    {
      id: "resume",
      label: "Resume",
      primary: true,
      operation: { op: "trigger.resume", input: {} },
      describeLine: [
        { kind: "text", text: "Resume the trigger " },
        { kind: "marked", text: "push" },
        { kind: "text", text: " of " },
        { kind: "marked", text: "Bugfix" },
        { kind: "text", text: "; its 14 held events start runs" },
      ],
    },
    {
      id: "dismiss",
      label: "Keep paused",
      operation: null,
      describeLine: [{ kind: "text", text: "Does nothing" }],
    },
  ],
  status: "open",
  createdAt: at("2026-09-29", "09:28"),
} satisfies Notification;

const APPROVAL = {
  id: buildId(2),
  kind: "core.approval",
  title: "Fix 3-D Secure checkout wants to run pnpm test --filter checkout",
  body: "The agent waits for your approval to run a command.",
  producer: { type: "core" },
  subject: [
    { kind: "session", id: FIX_THREAD_ID },
    { kind: "request", sessionId: FIX_THREAD_ID, requestId: "req-7" },
  ],
  actions: [{ id: "allow", label: "Allow", operation: null }],
  status: "open",
  createdAt: at("2026-09-29", "09:36"),
} satisfies Notification;

const PROPOSAL = {
  id: buildId(3),
  kind: "triage.proposal",
  title: "Start Bugfix for 3 new issues in acme/webshop?",
  body: "Three issues opened overnight all point at the gift card total: #412, #415 and #418.",
  producer: { type: "run", runId: TRIAGE_RUN_ID, stepId: "propose" },
  muteKey: `workflow:${BUGFIX_WORKFLOW_ID}`,
  subject: [{ kind: "workflow", id: BUGFIX_WORKFLOW_ID }],
  actions: [
    {
      id: "start",
      label: "Start Bugfix",
      primary: true,
      operation: { op: "workflow.run", input: {} },
      describeLine: [
        { kind: "text", text: "Start a run of " },
        { kind: "marked", text: "Bugfix" },
        { kind: "text", text: " with " },
        { kind: "marked", text: "#412, #415, #418" },
      ],
    },
    {
      id: "not-now",
      label: "Not now",
      operation: null,
      describeLine: [{ kind: "text", text: "Does nothing" }],
    },
  ],
  status: "open",
  createdAt: at("2026-09-29", "09:12"),
} satisfies Notification;

const RUN_FAILED = {
  id: buildId(4),
  kind: "core.run-failed",
  title: "Run of Nightly e2e failed",
  body: "Step `e2e` exited with code 1 after 14 minutes: `checkout.spec.ts › applies a gift card` timed out after 30 s.",
  producer: { type: "core" },
  subject: [{ kind: "run", id: NIGHTLY_RUN_ID }],
  actions: [],
  status: "resolved",
  createdAt: at("2026-09-29", "09:05"),
} satisfies Notification;

const RUNNER_AWAY = {
  id: buildId(5),
  kind: "core.runner-unreachable",
  title: "studio-mac stopped answering",
  body: "The machine has not answered for 5 minutes. Its sessions wait until it is back.",
  producer: { type: "core" },
  subject: [{ kind: "runner", id: STUDIO_MAC.id }],
  actions: [],
  status: "resolved",
  createdAt: at("2026-09-29", "08:40"),
} satisfies Notification;

const MCP_FAILED = {
  id: buildId(6),
  kind: "core.mcp-server-failed",
  title: "MCP server Linear is unreachable",
  producer: { type: "core" },
  subject: [{ kind: "mcpServer", id: "01a06d02-a400-7000-8000-000000000001" }],
  actions: [],
  status: "resolved",
  createdAt: at("2026-09-29", "08:15"),
} satisfies Notification;

const DIGEST = {
  id: buildId(7),
  kind: "digest.weekly",
  title: "Weekly digest: 12 pull requests merged",
  body: [
    "Merged this week in **acme/webshop** and **acme/payments-api**:",
    "",
    "- Gift card totals round per line (#401)",
    "- Retry payouts on a 502 from the bank (#388)",
    "- Faster checkout page: 1.2 s less to first paint (#395)",
    "- Nine smaller fixes",
  ].join("\n"),
  producer: { type: "run", runId: DIGEST_RUN_ID, stepId: "digest" },
  muteKey: "workflow:01a06d02-a200-7000-8000-000000000002",
  subject: [],
  actions: [],
  status: "resolved",
  createdAt: at("2026-09-28", "17:00"),
} satisfies Notification;

const RESUMED = {
  ...BREAKER,
  id: buildId(8),
  title: "Trigger issue-opened of Triage was paused",
  body: "The trigger matched more events than its spawn bound allows, so it was paused.",
  actions: [],
  status: "resolved",
  resolution: {
    kind: "decided",
    actionId: "resume",
    actor: "user",
    origin: "web",
    at: at("2026-09-28", "11:02"),
  },
  createdAt: at("2026-09-28", "10:47"),
} satisfies Notification;

const PERMISSION_WITHDRAWN = {
  id: buildId(9),
  kind: "core.permission-request",
  title: "Migrate ops dashboards asks for network access",
  producer: { type: "core" },
  subject: [{ kind: "session", id: MIGRATE_THREAD_ID }],
  actions: [],
  status: "resolved",
  resolution: {
    kind: "withdrawn",
    actor: "user",
    origin: "core",
    reason: "the session ended",
    at: at("2026-09-27", "16:30"),
  },
  createdAt: at("2026-09-27", "16:12"),
} satisfies Notification;

/** The open decisions, newest first. */
const OPEN = [APPROVAL, BREAKER, PROPOSAL];

/** The populated screen: three decisions, three reports since 08:00, and older ones. */
export const NOTIFICATIONS_RECORDS: NotificationsRecords = {
  open: OPEN,
  listed: [
    APPROVAL,
    BREAKER,
    PROPOSAL,
    RUN_FAILED,
    RUNNER_AWAY,
    MCP_FAILED,
    DIGEST,
    RESUMED,
    PERMISSION_WITHDRAWN,
  ],
  lastChecked: at("2026-09-29", "08:00"),
};

/** The screen with no notification at all. */
export const NO_NOTIFICATIONS_RECORDS: NotificationsRecords = {
  open: [],
  listed: [],
  lastChecked: at("2026-09-29", "08:00"),
};

/** The screen whose reads fail. */
export const FAILED_NOTIFICATIONS_RECORDS: NotificationsRecords = {
  ...NO_NOTIFICATIONS_RECORDS,
  failure: "The database is locked by another write. Try again in a moment.",
};
