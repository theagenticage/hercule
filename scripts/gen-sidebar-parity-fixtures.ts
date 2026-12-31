/**
 * Writes what client-core's sidebar makes of each scenario of
 * `scripts/sidebar-parity-scenarios.ts`, as the fixture that the Android
 * app's sidebar port is tested against. A supplement to the test cases
 * the port copied, not a replacement.
 *
 * Run it with `pnpm gen:sidebar-parity` after a change to client-core's
 * sidebar or to the scenarios. The fixture is checked in because Gradle does
 * not run TypeScript, and `gen-sidebar-parity-fixtures.test.ts` fails when
 * the checked-in fixture is stale. Never edit the fixture by hand.
 *
 * Each case, one per line, holds a scenario's inputs, the presentation
 * `prepareSessionPresentation` and `listWaiting` make of them, and one view
 * of `selectSidebar` per choice: both groupings times all three Shows, for
 * the default choices and for each of the scenario's variants. The phone has
 * no open session and no draft, so those are left out.
 *
 * The output is a projection: only the fields the phone ports, with times in
 * epoch milliseconds and without the second line's `place` part, which the
 * phone does not draw. The projection only copies fields; every rule stays in
 * client-core.
 */
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { SidebarGrouping, SidebarShow } from "../packages/contract/src";
import {
  buildRowSecondLine,
  type GroupRow,
  type RowLinePart,
} from "../packages/client-core/src/threads/group-row";
import { prepareSessionPresentation } from "../packages/client-core/src/threads/session-presentation";
import {
  selectSidebar,
  type SidebarRow,
  type SidebarView,
} from "../packages/client-core/src/threads/sidebar-sections";
import { listWaiting, type WaitingSession } from "../packages/client-core/src/waiting";
import { SIDEBAR_PARITY_SCENARIOS, type SidebarParityScenario } from "./sidebar-parity-scenarios";

/** The generated fixture, relative to the repository root. */
export const SIDEBAR_PARITY_FIXTURE_PATH =
  "apps/android/app/src/test/resources/threads/sidebar-parity.json";

const GROUPINGS: readonly SidebarGrouping[] = ["state", "project"];
const SHOWS: readonly SidebarShow[] = ["all", "hideWorking", "needsMe"];

/** The name the second line gives a row in no project, as the sidebar passes it. */
const NO_PROJECT = "No project";

const ms = (time: string): number => Date.parse(time);
const msOrNull = (time: string | null): number | null => (time === null ? null : ms(time));

const projectParts = (parts: readonly RowLinePart[]) =>
  parts.flatMap((part): readonly object[] => {
    switch (part.kind) {
      case "state":
        return [{ kind: "state", status: part.state, word: part.word }];
      case "ask":
        return [{ kind: "ask", askerLabel: part.ask.askerLabel, question: part.ask.question }];
      case "project":
        return [{ kind: "project", name: part.name }];
      case "place":
        return [];
      case "age":
        return [{ kind: "age", at: ms(part.at) }];
      case "wake":
        return [{ kind: "wake", until: msOrNull(part.until) }];
    }
  });

const projectGroupRow = (row: GroupRow, projectName: string) => ({
  key: row.key,
  projectId: row.projectId,
  workspaceId: row.workspaceId,
  leadId: row.leadId,
  title: row.title,
  pose: row.pose,
  status: row.status,
  activityAt: ms(row.activityAt),
  unread: row.unread,
  attention: row.attention,
  ask: row.ask,
  snooze: row.snooze === null ? null : { until: msOrNull(row.snooze.until), at: ms(row.snooze.at) },
  pinnedAt: msOrNull(row.pinnedAt),
  summary:
    row.summary === null
      ? null
      : { dots: row.summary.dots, hiddenCount: row.summary.hiddenCount, label: row.summary.label },
  threadIds: row.threadIds,
  doneIds: row.doneIds,
  lastStartedAt: ms(row.lastStartedAt),
  doneAt: msOrNull(row.doneAt),
  members: row.members.map((member) => ({
    sessionId: member.sessionId,
    kind: member.kind,
    label: member.label,
    title: member.title,
    hasRoleLabel: member.hasRoleLabel,
    accessibleName: member.accessibleName,
    pose: member.pose,
    status: member.status,
    activityAt: ms(member.activityAt),
    done: member.done,
    askerLabel: member.askerLabel,
    counted: member.counted,
    working: member.working,
    dot: member.dot,
    unread: member.unread,
    canMarkUnread: member.canMarkUnread,
    turnEndedAt: msOrNull(member.turnEndedAt),
    question: member.question,
  })),
  secondLine: projectParts(buildRowSecondLine(row)),
  secondLineWithProject: projectParts(buildRowSecondLine(row, projectName)),
  snoozedLine:
    row.snooze === null ? null : projectParts(buildRowSecondLine(row, undefined, row.snooze)),
  snoozedLineWithProject:
    row.snooze === null ? null : projectParts(buildRowSecondLine(row, projectName, row.snooze)),
});

const projectWaitingSession = (waiting: WaitingSession) => ({
  sessionId: waiting.sessionId,
  requestId: waiting.requestId,
  title: waiting.title,
  groupName: waiting.groupName,
  groupKey: waiting.groupKey,
  askerLabel: waiting.askerLabel,
  question: waiting.question,
  newestRequestId: waiting.newestRequestId,
  openRequestIds: waiting.openRequestIds,
  alertBody: waiting.notificationBody,
  activityAt: ms(waiting.activityAt),
});

const projectSidebarRow = (row: SidebarRow) => ({
  key: row.row.key,
  openId: row.openId,
  unfolded: row.unfolded,
  lines: row.lines.map((line) =>
    line.kind === "member" ? { sessionId: line.member.sessionId } : { quiet: line.count },
  ),
});

const projectView = (view: SidebarView) => ({
  waiting:
    view.waiting === null
      ? null
      : {
          sessionIds: view.waiting.rows.map((entry) => entry.sessionId),
          hiddenCount: view.waiting.hiddenCount,
          canCollapse: view.waiting.canCollapse,
        },
  pinned: view.pinned.map(projectSidebarRow),
  body:
    view.body.grouping === "state"
      ? {
          grouping: "state",
          threads: view.body.threads.rows.map(projectSidebarRow),
          working:
            view.body.working === null
              ? null
              : {
                  count: view.body.working.count,
                  open: view.body.working.open,
                  rows: view.body.working.rows.map(projectSidebarRow),
                },
        }
      : {
          grouping: "project",
          projects: view.body.projects.map((section) => ({
            projectId: section.projectId,
            rows: section.rows.map(projectSidebarRow),
            hiddenCount: section.hiddenCount,
            canCollapse: section.canCollapse,
            waitingCount: section.waitingCount,
          })),
        },
  snoozed:
    view.snoozed === null
      ? null
      : {
          count: view.snoozed.count,
          open: view.snoozed.open,
          rows: view.snoozed.rows.map(projectSidebarRow),
        },
  doneShelf: {
    count: view.doneShelf.count,
    open: view.doneShelf.open,
    rows: view.doneShelf.rows.map(projectSidebarRow),
    hiddenCount: view.doneShelf.hiddenCount,
  },
});

/** Returns the fixture's case for `scenario`. */
const buildCase = (scenario: SidebarParityScenario) => {
  const { id, now, sessions, projects, runners, variants } = scenario;
  const presentation = prepareSessionPresentation({
    listedSessions: sessions,
    openSession: null,
    projects,
    workspaces: [],
    resources: [],
    runners,
    accounts: [],
  });
  const waiting = listWaiting(presentation.waitingSessions, []);
  const projectNames = new Map(projects.map((project) => [project.id, project.name]));
  const views = [{ id: "default" }, ...variants].flatMap((variant) =>
    GROUPINGS.flatMap((grouping) =>
      SHOWS.map((show) => {
        const choices = {
          grouping,
          show,
          workingOpen: variant.workingOpen ?? false,
          snoozedOpen: variant.snoozedOpen ?? false,
          expandedWaiting: variant.expandedWaiting ?? false,
          expandedProjectIds: variant.expandedProjectIds ?? [],
          doneShelfLimit: variant.doneShelfLimit ?? null,
          unfolded: variant.unfolded ?? [],
          quietShown: variant.quietShown ?? [],
          lastOpen: variant.lastOpen ?? {},
        };
        const view = selectSidebar(presentation, {
          now: ms(now),
          waiting,
          selectedId: null,
          unreadLatchId: null,
          draft: null,
          expanded: {
            waiting: choices.expandedWaiting,
            projectIds: new Set(choices.expandedProjectIds),
          },
          doneShelfLimit: choices.doneShelfLimit,
          unfolded: new Set(choices.unfolded),
          quietShown: new Set(choices.quietShown),
          lastOpen: new Map(Object.entries(choices.lastOpen)),
          preferences: {
            grouping,
            show,
            workingOpen: choices.workingOpen,
            snoozedOpen: choices.snoozedOpen,
            projects: [],
          },
          // The phone has no Projects filter.
          shownProjects: null,
        });
        return { id: `${variant.id}/${grouping}/${show}`, choices, view: projectView(view) };
      }),
    ),
  );
  return {
    id,
    now,
    sessions,
    projects,
    runners,
    groupRows: presentation.groupRows.map((row) =>
      projectGroupRow(
        row,
        (row.projectId === null ? undefined : projectNames.get(row.projectId)) ?? NO_PROJECT,
      ),
    ),
    waitingSessions: presentation.waitingSessions.map(projectWaitingSession),
    waiting: waiting.map((entry) => entry.sessionId),
    views,
  };
};

/**
 * Builds the fixture's text for `scenarios`: a JSON array with one case per
 * line, so that a change to the sidebar shows in a diff as the cases it
 * changes. Fails when two scenarios share an id.
 */
export const buildSidebarParityFixture = (scenarios: readonly SidebarParityScenario[]): string => {
  const ids = new Set<string>();
  const lines = scenarios.map((scenario) => {
    if (ids.has(scenario.id))
      throw new Error(`The scenarios hold the id ${scenario.id} twice; give each its own.`);
    ids.add(scenario.id);
    return JSON.stringify(buildCase(scenario));
  });
  return `[\n${lines.join(",\n")}\n]\n`;
};

if (import.meta.main) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  await writeFile(
    `${root}${SIDEBAR_PARITY_FIXTURE_PATH}`,
    buildSidebarParityFixture(SIDEBAR_PARITY_SCENARIOS),
  );
  console.log(`Wrote ${SIDEBAR_PARITY_SCENARIOS.length} cases to ${SIDEBAR_PARITY_FIXTURE_PATH}`);
}
