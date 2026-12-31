/**
 * The hand-built scenarios of the sidebar parity fixture, which
 * `gen-sidebar-parity-fixtures.ts` runs through client-core's sidebar and the
 * Android app's `SidebarParityTest` through its port. Each scenario holds the
 * sessions, projects and runners as the phone's reads return them, and the
 * choices it is shown under besides the default ones.
 *
 * Times are minutes after 09:00 on the fixture's day (`at`), and every
 * scenario's `now` is minute 60.
 */
import type { OpenRequest, Project, Runner, Session } from "../packages/contract/src";
import {
  AT,
  buildProject,
  buildRunner,
  buildSession,
} from "../packages/client-core/src/threads/workspaces.testing";

/** A choice a scenario is shown under, besides the grouping and the Show, which every scenario runs under all of. */
export interface SidebarParityVariant {
  readonly id: string;
  readonly workingOpen?: boolean;
  readonly snoozedOpen?: boolean;
  readonly expandedWaiting?: boolean;
  readonly expandedProjectIds?: readonly (string | null)[];
  readonly doneShelfLimit?: number;
  readonly unfolded?: readonly string[];
  readonly quietShown?: readonly string[];
  readonly lastOpen?: Readonly<Record<string, string>>;
}

export interface SidebarParityScenario {
  readonly id: string;
  readonly now: string;
  readonly sessions: readonly Session[];
  readonly projects: readonly Project[];
  readonly runners: readonly Runner[];
  readonly variants: readonly SidebarParityVariant[];
}

/** Returns the time `minute` minutes after 09:00. */
const at = (minute: number): string => new Date(Date.parse(AT) + minute * 60_000).toISOString();

const NOW = at(60);
const MOSS = buildRunner("r-moss", "moss");
const COVE: Runner = { ...buildRunner("r-cove", "cove"), connectivity: "offline" };
const WEBSHOP = buildProject("p-webshop", "webshop");
const OPS = buildProject("p-ops", "ops");

/** Returns a Thread in webshop on moss, created and last active at `minute`, in no workspace unless `over` gives one. */
const thread = (id: string, minute: number, over: Partial<Session> = {}): Session =>
  buildSession({
    id,
    title: `Thread ${id}`,
    projectId: WEBSHOP.id,
    createdAt: at(minute),
    startedAt: at(minute),
    lastActivityAt: at(minute),
    ...over,
  });

/** Returns an Agent's session in webshop on moss, created and last active at `minute`. */
const agent = (id: string, minute: number, over: Partial<Session> = {}): Session =>
  thread(id, minute, { agentId: "a-review", title: `Agent ${id}`, ...over });

const approval = (requestId: string, command = "git push"): OpenRequest => ({
  requestId,
  itemId: "tool-1",
  kind: "command_approval",
  decisions: ["allow", "deny"],
  detail: { command },
});

const question = (requestId: string, text: string): OpenRequest => ({
  requestId,
  itemId: "tool-2",
  kind: "question",
  detail: { questions: [{ question: text, header: "Choice", options: [], multiSelect: false }] },
});

const done = (minute: number): Pick<Session, "done"> => ({ done: { at: at(minute), by: "user" } });

/** A turn that ended at `minute` and that the user has not seen, having seen the session at minute 0. */
const unseen = (minute: number): Partial<Session> => ({
  lastTurnEndedAt: at(minute),
  seenThroughAt: at(0),
});

/** A turn that ended at `minute` and that the user has seen. */
const seen = (minute: number): Partial<Session> => ({
  lastTurnEndedAt: at(minute),
  seenThroughAt: at(minute),
});

const snoozed = (
  snoozeId: string,
  minute: number,
  untilMinute: number | null,
): Partial<Session> => ({
  snoozeId,
  snoozedAt: at(minute),
  ...(untilMinute === null ? {} : { snoozedUntil: at(untilMinute) }),
});

const pinned = (minute: number): Partial<Session> => ({ pinnedAt: at(minute) });

const scenario = (
  id: string,
  sessions: readonly Session[],
  variants: readonly SidebarParityVariant[] = [],
): SidebarParityScenario => ({
  id,
  now: NOW,
  sessions,
  projects: [WEBSHOP, OPS],
  runners: [MOSS, COVE],
  variants,
});

export const SIDEBAR_PARITY_SCENARIOS: readonly SidebarParityScenario[] = [
  scenario("lone-thread", [thread("s-a", 1)]),

  scenario(
    "reviewer-asks-approval",
    [
      thread("s-lead", 1, { workspaceId: "w-1", status: "busy" }),
      agent("s-review", 2, {
        workspaceId: "w-1",
        role: "review",
        lastActivityAt: at(5),
        openRequests: [approval("r-1")],
      }),
    ],
    [{ id: "unfolded", unfolded: ["workspace:w-1"] }],
  ),

  scenario(
    "reviewer-asks-questions",
    [
      thread("s-lead", 1, { workspaceId: "w-1", ...seen(3) }),
      agent("s-review", 2, {
        workspaceId: "w-1",
        role: "review",
        openRequests: [
          question("r-1", "Which storage?"),
          { ...approval("r-2", "pnpm test"), subagentId: "sub-1", subagentName: "Linter" },
        ],
      }),
      agent("s-review-2", 3, { workspaceId: "w-1", role: "Review", status: "busy" }),
    ],
    [{ id: "unfolded", unfolded: ["workspace:w-1"] }],
  ),

  scenario(
    "done-lead-asks-while-partner-works",
    [
      thread("s-lead", 1, {
        workspaceId: "w-1",
        ...done(4),
        lastActivityAt: at(6),
        openRequests: [question("r-1", "Keep the old folder?")],
      }),
      agent("s-partner", 2, { workspaceId: "w-1", status: "busy" }),
    ],
    [{ id: "unfolded", unfolded: ["workspace:w-1"] }],
  ),

  scenario(
    "tiers",
    [
      thread("s-rest", 1, seen(2)),
      thread("s-unread", 2, unseen(8)),
      thread("s-unread-older", 3, unseen(5)),
      thread("s-waiting", 4, { openRequests: [approval("r-1")] }),
      thread("s-working", 5, { status: "busy" }),
      thread("s-working-unread", 6, { status: "busy", ...unseen(7) }),
      thread("s-waiting-unread", 7, { openRequests: [approval("r-2")], ...unseen(9) }),
      thread("s-never-seen", 8, { lastTurnEndedAt: at(10) }),
    ],
    [{ id: "working-open", workingOpen: true }],
  ),

  scenario(
    "ended-agent-unread",
    [
      thread("s-lead", 1, { workspaceId: "w-1", ...seen(2) }),
      agent("s-ended", 2, { workspaceId: "w-1", status: "exited", exitedAt: at(9), ...unseen(9) }),
      thread("s-done-lead", 3, { workspaceId: "w-2", ...done(10) }),
      agent("s-done-ended", 4, {
        workspaceId: "w-2",
        status: "exited",
        exitedAt: at(9),
        ...unseen(9),
      }),
    ],
    [{ id: "unfolded", unfolded: ["workspace:w-1", "workspace:w-2"], doneShelfLimit: 10 }],
  ),

  scenario(
    "snoozes",
    [
      thread("s-timed", 1, snoozed("z-1", 10, 90)),
      thread("s-timed-sooner", 2, snoozed("z-2", 11, 70)),
      thread("s-expired", 3, snoozed("z-3", 10, 30)),
      thread("s-news", 4, snoozed("z-4", 12, null)),
      thread("s-news-later", 5, snoozed("z-5", 20, null)),
      thread("s-pair-a", 6, { workspaceId: "w-1", ...snoozed("z-6", 15, null) }),
      thread("s-pair-b", 7, { workspaceId: "w-1", ...snoozed("z-7", 16, null) }),
      thread("s-together-a", 8, { workspaceId: "w-2", ...snoozed("z-8", 17, 120) }),
      thread("s-together-b", 9, { workspaceId: "w-2", ...snoozed("z-8", 17, 120) }),
      thread("s-asks", 10, { openRequests: [approval("r-1")], ...snoozed("z-9", 18, null) }),
    ],
    [{ id: "snoozed-open", snoozedOpen: true }],
  ),

  scenario(
    "pins",
    [
      thread("s-newest-pin", 1, pinned(9)),
      thread("s-working", 2, { status: "busy", ...pinned(7) }),
      thread("s-waits", 3, { openRequests: [approval("r-1")], ...pinned(8) }),
      thread("s-snoozed", 4, { ...snoozed("z-1", 10, null), ...pinned(1) }),
      thread("s-done", 5, { ...done(10), ...pinned(2) }),
      thread("s-lead", 6, { workspaceId: "w-1" }),
      thread("s-late", 7, { workspaceId: "w-1", ...pinned(9) }),
      thread("s-early", 8, { workspaceId: "w-1", ...pinned(3) }),
      thread("s-tie-b", 9, pinned(5)),
      thread("s-tie-a", 10, pinned(5)),
      thread("s-ops", 11, { projectId: OPS.id, ...pinned(6) }),
      thread("s-loose", 12),
      thread("s-loose-working", 13, { status: "busy" }),
    ],
    [{ id: "open", workingOpen: true, snoozedOpen: true, doneShelfLimit: 10 }],
  ),

  scenario(
    "done-shelf",
    [
      ...Array.from({ length: 12 }, (_, i) => thread(`s-done-${i}`, i, done(20 + i))),
      thread("s-done-tie-b", 13, done(40)),
      thread("s-done-tie-a", 14, done(40)),
      thread("s-live", 15),
    ],
    [
      { id: "limit-10", doneShelfLimit: 10 },
      { id: "limit-35", doneShelfLimit: 35 },
    ],
  ),

  scenario(
    "big-project",
    [
      ...Array.from({ length: 7 }, (_, i) => thread(`s-web-${i}`, i, i === 6 ? unseen(30) : {})),
      thread("s-web-asks", 7, { openRequests: [approval("r-1")] }),
      thread("s-web-busy", 8, { status: "busy" }),
      thread("s-ops", 9, { projectId: OPS.id, openRequests: [approval("r-2")] }),
    ],
    [{ id: "expanded", expandedProjectIds: [WEBSHOP.id] }],
  ),

  scenario(
    "deleted-and-no-project",
    [
      thread("s-gone", 1, { projectId: "p-gone" }),
      thread("s-none", 2, { projectId: null }),
      ...Array.from({ length: 5 }, (_, i) => thread(`s-none-${i}`, 10 + i, { projectId: null })),
      thread("s-ops", 3, { projectId: OPS.id }),
    ],
    [{ id: "expanded-none", expandedProjectIds: [null] }],
  ),

  scenario("groupless-agent", [
    thread("s-a", 1),
    agent("s-agent", 5, { openRequests: [question("r-1", "Ship it?")] }),
  ]),

  scenario(
    "quiet-sessions",
    [
      thread("s-lead", 1, { workspaceId: "w-1", status: "busy" }),
      thread("s-idle", 2, { workspaceId: "w-1" }),
      thread("s-done", 3, { workspaceId: "w-1", ...done(5) }),
      agent("s-ended", 4, { workspaceId: "w-1", status: "exited", exitedAt: at(6) }),
      thread("s-quiet-lead", 10, { workspaceId: "w-2" }),
      thread("s-quiet-2", 11, { workspaceId: "w-2" }),
      thread("s-quiet-3", 12, { workspaceId: "w-2" }),
    ],
    [
      { id: "unfolded", unfolded: ["workspace:w-1", "workspace:w-2"], workingOpen: true },
      {
        id: "quiet-shown",
        unfolded: ["workspace:w-1"],
        quietShown: ["workspace:w-1"],
        workingOpen: true,
      },
    ],
  ),

  scenario("offline-and-queued", [
    thread("s-offline", 1, { runnerId: COVE.id }),
    thread("s-queued", 2, { status: "queued" }),
    thread("s-exited", 3, { status: "exited", exitedAt: at(4) }),
  ]),

  scenario(
    "waiting-cap",
    Array.from({ length: 5 }, (_, i) =>
      thread(`s-ask-${i}`, i, {
        lastActivityAt: at(i < 2 ? 10 : 20 + i),
        openRequests: [approval(`r-${i}`)],
      }),
    ),
    [{ id: "expanded", expandedWaiting: true }],
  ),

  scenario(
    "last-open",
    [
      thread("s-lead", 1, { workspaceId: "w-1" }),
      agent("s-partner", 2, { workspaceId: "w-1", role: "review" }),
    ],
    [
      { id: "valid", lastOpen: { "workspace:w-1": "s-partner" } },
      { id: "stale", lastOpen: { "workspace:w-1": "s-gone" } },
    ],
  ),

  scenario("time-ties", [
    thread("s-b", 1, seen(5)),
    thread("s-a", 1, seen(5)),
    thread("s-d", 1, unseen(5)),
    thread("s-c", 1, unseen(5)),
  ]),
];
