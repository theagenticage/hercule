import { describe, expect, it } from "vitest";
import {
  planArchiveAll,
  listWaiting,
  listWaitingRunSessions,
  prepareSessionPresentation,
  type AssistantRow,
  type DraftPlace,
  type SidebarPreferences,
} from "@hercule/client-core";
import {
  buildProject,
  buildSession,
  INFRA,
  MOSS,
  OPS_PROJECT,
  PRIMARY,
  RUNBOOKS,
  THREAD_3F1,
  WEBSHOP,
  WEBSHOP_PROJECT,
} from "@hercule/client-core/threads/testing";
import type { OpenRequest, Project, Session, Workspace } from "@hercule/contract";
import type { GoMenuItem } from "../../ipc/contract";
import {
  buildSidebar,
  holdSidebarItems,
  listGoMenuItems,
  pickFocusFallback,
  type SectionKey,
  type Sidebar,
  type SidebarItem,
} from "./sidebar-items";

const APPROVAL: OpenRequest = {
  requestId: "req-1",
  itemId: "tool-1",
  kind: "command_approval",
  decisions: ["allow", "deny"],
  detail: { command: "git push" },
};

/** Returns a time `minutes` after 09:00, so a larger number is a newer thread. */
const at = (minutes: number): string => new Date(Date.UTC(2026, 8, 10, 9, minutes)).toISOString();

/** Returns a thread in no project, idle on moss, created and last active at 09:`minutes`. */
const thread = (id: string, minutes: number, over: Partial<Session> = {}): Session =>
  buildSession({ id, title: id, createdAt: at(minutes), lastActivityAt: at(minutes), ...over });

/** Returns a thread waiting on a command approval. */
const waiting = (id: string, minutes: number, over: Partial<Session> = {}): Session =>
  thread(id, minutes, { status: "busy", openRequests: [APPROVAL], ...over });

/**
 * Returns the row of an assistant whose session waits on a command approval,
 * named and identified `id`, its session last active at 09:`minutes`.
 */
const waitingAssistant = (id: string, minutes: number): AssistantRow => ({
  id,
  name: id,
  pose: "waiting",
  session: waiting(`${id}-session`, minutes),
});

/**
 * Returns the session of a run's step waiting on a command approval, titled
 * "Deploy · <id>", last active at 09:`minutes`.
 */
const waitingRunSession = (id: string, minutes: number): Session =>
  waiting(id, minutes, {
    title: `Deploy · ${id}`,
    kind: "run",
    agentId: "agent-1",
    runId: "run-1",
    stepId: id,
  });

/** The choices most tests here draw under: By project, nothing hidden, the Working shelf folded. */
const BY_PROJECT: SidebarPreferences = {
  grouping: "project",
  show: "all",
  workingOpen: false,
  snoozedOpen: false,
  projects: [],
};

/** The default choices: By state. */
const BY_STATE: SidebarPreferences = { ...BY_PROJECT, grouping: "state" };

/** Returns the key of the row of the group of the lone thread `id`, which has no workspace. */
const rowOf = (id: string): string => `group:session:${id}`;

/**
 * Returns the sidebar for `threads`, `assistantRows` and the runs'
 * sessions `runSessions`, in the fixture's
 * projects, workspaces and resources. With a `draft`, its row's second line
 * is "draft workspace · draft machine". The Done shelf is closed unless
 * `doneShelfLimit` says how many it shows. The rows are grouped by project
 * unless `preferences` says otherwise.
 */
const buildFixtureSidebar = ({
  threads,
  assistantRows = [],
  runSessions = [],
  projects = [WEBSHOP_PROJECT, OPS_PROJECT],
  workspaces = [PRIMARY, THREAD_3F1],
  expanded = new Set(),
  selectedId = null,
  draft = null,
  unsentKeys = new Set(),
  doneShelfLimit = null,
  unfolded = new Set(),
  quietShown = new Set(),
  lastOpen = new Map(),
  preferences = BY_PROJECT,
}: {
  readonly threads: readonly Session[];
  readonly assistantRows?: readonly AssistantRow[];
  readonly runSessions?: readonly Session[];
  readonly projects?: readonly Project[];
  readonly workspaces?: readonly Workspace[];
  readonly expanded?: ReadonlySet<SectionKey>;
  readonly selectedId?: string | null;
  readonly draft?: DraftPlace | null;
  readonly unsentKeys?: ReadonlySet<string>;
  readonly doneShelfLimit?: number | null;
  readonly unfolded?: ReadonlySet<string>;
  readonly quietShown?: ReadonlySet<string>;
  readonly lastOpen?: ReadonlyMap<string, string>;
  readonly preferences?: SidebarPreferences;
}): Sidebar => {
  const presentation = prepareSessionPresentation({
    listedSessions: threads,
    openSession: null,
    projects,
    workspaces,
    resources: [WEBSHOP, INFRA, RUNBOOKS],
    runners: [MOSS],
    accounts: [],
  });
  return buildSidebar({
    now: Date.parse("2026-12-05T12:00:00Z"),
    presentation,
    archiveAll: planArchiveAll(presentation.groupRows),
    unfolded,
    quietShown,
    lastOpen,
    waiting: listWaiting(presentation.waitingSessions, assistantRows),
    waitingRunSessions: listWaitingRunSessions(runSessions),
    projects,
    draft:
      draft === null
        ? null
        : {
            place: draft,
            rowPlaceLabel: { clip: "draft workspace", keep: " · draft machine" },
          },
    unsentKeys,
    expanded,
    doneShelfLimit,
    selectedId,
    unreadLatchId: null,
    preferences,
    shownProjects: null,
  });
};

/** Returns the sidebar's items for `threads`, as `buildFixtureSidebar` builds them. */
const buildItems = (sources: Parameters<typeof buildFixtureSidebar>[0]): readonly SidebarItem[] =>
  buildFixtureSidebar(sources).items;

/** Returns the keys of `items`, in order. */
const listKeys = (items: readonly SidebarItem[]): readonly string[] =>
  items.map((item) => item.key);

/** Returns the item with `key`, and fails the test when there is none. */
const findItem = (items: readonly SidebarItem[], key: string): SidebarItem => {
  const item = items.find((each) => each.key === key);
  if (item === undefined) throw new Error(`no item ${key} in ${listKeys(items).join(", ")}`);
  return item;
};

/** A sidebar with something in every place, like the book's. */
const WORLD_THREADS = [
  waiting("s-runbook", 5, { projectId: WEBSHOP_PROJECT.id }),
  thread("s-flaky", 4, { status: "busy", projectId: WEBSHOP_PROJECT.id }),
  thread("s-bun", 3, { projectId: WEBSHOP_PROJECT.id }),
  thread("s-keys", 2, { status: "exited", resumable: true, projectId: OPS_PROJECT.id }),
  thread("s-price", 1),
];

/** The key of the row of the group working in webshop's main workspace. */
const PRIMARY_ROW = "group:workspace:ws-primary";

/** The key of that group, as the sidebar keeps it for what the user unfolded. */
const PRIMARY_GROUP = "workspace:ws-primary";

/** Returns a Thread in webshop's main workspace, which leads the group when it is the oldest. */
const lead = (id: string, minutes: number, over: Partial<Session> = {}): Session =>
  thread(id, minutes, { workspaceId: PRIMARY.id, projectId: WEBSHOP_PROJECT.id, ...over });

/** Returns an Agent's session working beside the lead in webshop's main workspace. */
const partner = (id: string, minutes: number, over: Partial<Session> = {}): Session =>
  thread(id, minutes, {
    agentId: "agent-1",
    role: id.replace("s-", ""),
    workspaceId: PRIMARY.id,
    projectId: WEBSHOP_PROJECT.id,
    ...over,
  });

/** A lead with a working reviewer and two idle partners: 3 sessions are quiet, 1 works. */
const CREW = [
  lead("s-lead", 1),
  partner("s-review", 2, { status: "busy" }),
  partner("s-lint", 3),
  partner("s-docs", 4),
];

describe("buildSidebar", () => {
  it("lays out Waiting on you, projects with tints/details/unsent, and No project", () => {
    const items = buildItems({ threads: WORLD_THREADS, unsentKeys: new Set(["s-bun"]) });

    expect(items.map(({ kind, key, section, leading }) => [kind, key, section, leading])).toEqual([
      ["waiting-header", "header:waiting", "waiting", 8],
      ["waiting-thread-row", "waiting:thread:s-runbook", "waiting", 1],
      ["project-header", "header:project:p-webshop", "project:p-webshop", 8],
      ["group-row", "group:session:s-runbook", "project:p-webshop", 1],
      ["group-row", "group:session:s-bun", "project:p-webshop", 2],
      ["group-row", "group:session:s-flaky", "project:p-webshop", 2],
      ["project-header", "header:project:p-ops", "project:p-ops", 8],
      ["group-row", "group:session:s-keys", "project:p-ops", 1],
      ["project-header", "header:project:none", "project:none", 8],
      ["group-row", "group:session:s-price", "project:none", 1],
    ]);
    expect(findItem(items, "header:waiting")).toMatchObject({ count: 1 });
    expect(findItem(items, "waiting:thread:s-runbook")).toMatchObject({
      sessionId: "s-runbook",
      title: "s-runbook",
      askerLabel: null,
      question: "Run git push?",
    });
    expect(findItem(items, "header:project:p-webshop")).toMatchObject({ waitingCount: 1 });
    expect(findItem(items, "group:session:s-bun")).toMatchObject({ unsent: true });
    expect(findItem(items, "group:session:s-flaky")).toMatchObject({ unsent: false });
    expect(findItem(items, "header:project:none")).toMatchObject({
      projectId: null,
      name: "No project",
      tint: null,
      waitingCount: 0,
    });

    // Project tints follow the project list index; row details carry project, machine, and branch.
    const third = buildProject("p-docs", "docs");
    const tinted = buildItems({
      threads: [
        thread("s-a", 3, { projectId: third.id }),
        thread("s-b", 2, { projectId: OPS_PROJECT.id }),
        thread("s-c", 1, { projectId: WEBSHOP_PROJECT.id, workspaceId: PRIMARY.id }),
      ],
      projects: [WEBSHOP_PROJECT, OPS_PROJECT, third],
    });
    expect(
      tinted.flatMap((item) => (item.kind === "project-header" ? [[item.name, item.tint]] : [])),
    ).toEqual([
      ["docs", "ops"],
      ["ops", "payments"],
      ["webshop", "webshop"],
    ]);
    expect(findItem(tinted, "group:workspace:ws-primary")).toMatchObject({
      details: { projectName: "webshop", machine: "moss", branch: "main" },
    });
  });

  it("puts the draft's row first in the project that holds it", () => {
    const threads = [
      thread("s-worktree", 3, { projectId: WEBSHOP_PROJECT.id, workspaceId: THREAD_3F1.id }),
      // ops has the newest thread, so it would come first without the draft.
      thread("s-ops", 4, { projectId: OPS_PROJECT.id }),
    ];

    const items = buildItems({
      threads,
      draft: { projectId: WEBSHOP_PROJECT.id, workspaceId: PRIMARY.id, createsWorkspace: false },
    });

    expect(listKeys(items)).toEqual([
      "header:project:p-webshop",
      "draft",
      "group:workspace:ws-thread-3f1",
      "header:project:p-ops",
      "group:session:s-ops",
    ]);
    expect(findItem(items, "draft")).toMatchObject({
      kind: "draft-row",
      placeClip: "draft workspace",
      placeKeep: " · draft machine",
    });
  });

  it("lays out Waiting on you for threads, assistants, and runs with 3-item caps and expansion", () => {
    // Waiting assistant alone.
    const assistantOnly = buildItems({ threads: [], assistantRows: [waitingAssistant("ada", 3)] });
    expect(listKeys(assistantOnly)).toEqual(["header:waiting", "waiting:assistant:ada"]);
    expect(findItem(assistantOnly, "waiting:assistant:ada")).toMatchObject({
      kind: "waiting-assistant-row",
      assistantId: "ada",
      name: "ada",
      question: "Run git push?",
      leading: 1,
    });

    // Run session alone still shows header + 7px gap before "From runs".
    const runOnly = buildItems({
      threads: [],
      workspaces: [],
      runSessions: [waitingRunSession("approve", 2)],
    });
    expect(listKeys(runOnly)).toEqual([
      "header:waiting",
      "label:waiting-runs",
      "waiting-run:approve",
    ]);
    expect(findItem(runOnly, "header:waiting")).toMatchObject({ count: 1 });
    expect(findItem(runOnly, "label:waiting-runs")).toMatchObject({ leading: 7 });
    expect(findItem(runOnly, "waiting-run:approve")).toMatchObject({
      kind: "waiting-run-row",
      sessionId: "approve",
      title: "Deploy · approve",
      question: "Run git push?",
      leading: 1,
    });

    // Threads and runs cap independently at 3 each, count hidden items on more:waiting, and expand.
    const threads = [1, 2, 3, 4].map((minutes) => waiting(`s-${String(minutes)}`, minutes));
    const runSessions = [11, 12, 13, 14, 15].map((minutes) =>
      waitingRunSession(`step-${String(minutes)}`, minutes),
    );
    const capped = buildItems({ threads, runSessions }).filter(
      (item) => item.section === "waiting",
    );
    expect(listKeys(capped)).toEqual([
      "header:waiting",
      "waiting:thread:s-4",
      "waiting:thread:s-3",
      "waiting:thread:s-2",
      "label:waiting-runs",
      "waiting-run:step-15",
      "waiting-run:step-14",
      "waiting-run:step-13",
      "more:waiting",
    ]);
    expect(findItem(capped, "header:waiting")).toMatchObject({ count: 9 });
    expect(findItem(capped, "more:waiting")).toMatchObject({ label: "3 more waiting on you" });

    const expanded = buildItems({ threads, runSessions, expanded: new Set(["waiting"]) }).filter(
      (item) => item.section === "waiting",
    );
    expect(expanded.filter((item) => item.kind === "waiting-thread-row")).toHaveLength(4);
    expect(expanded.filter((item) => item.kind === "waiting-run-row")).toHaveLength(5);
    expect(listKeys(expanded)).not.toContain("more:waiting");
  });

  it("caps project and No project sections at 5 groups and shows all once expanded", () => {
    const opsThreads = [1, 2, 3, 4, 5, 6, 7].map((minutes) =>
      thread(`s-${String(minutes)}`, minutes, { projectId: OPS_PROJECT.id }),
    );
    const capped = buildItems({ threads: opsThreads });
    expect(capped.filter((item) => item.kind === "group-row")).toHaveLength(5);
    expect(findItem(capped, "more:project:p-ops")).toMatchObject({ label: "2 more" });

    const expandedOps = buildItems({ threads: opsThreads, expanded: new Set(["project:p-ops"]) });
    expect(expandedOps.filter((item) => item.kind === "group-row")).toHaveLength(7);
    expect(listKeys(expandedOps)).not.toContain("more:project:p-ops");

    const noneThreads = [1, 2, 3, 4, 5, 6, 7].map((minutes) =>
      thread(`n-${String(minutes)}`, minutes),
    );
    const expandedNone = buildItems({
      threads: noneThreads,
      expanded: new Set(["project:none"]),
    });
    expect(expandedNone.filter((item) => item.kind === "group-row")).toHaveLength(7);
    expect(listKeys(expandedNone)).not.toContain("more:project:none");
  });

  it("moves done threads to the Done shelf, showing count when closed and capped rows when open", () => {
    const threads = [
      thread("s-open", 4, { projectId: OPS_PROJECT.id }),
      ...[1, 2, 3].map((minutes) =>
        thread(`s-done-${String(minutes)}`, minutes, {
          projectId: OPS_PROJECT.id,
          done: { at: at(minutes + 10), by: "user" },
        }),
      ),
    ];

    expect(listKeys(buildItems({ threads }))).toEqual([
      "header:project:p-ops",
      "group:session:s-open",
      "header:done",
    ]);

    const open = buildItems({ threads, doneShelfLimit: 2 });
    expect(listKeys(open)).toEqual([
      "header:project:p-ops",
      "group:session:s-open",
      "header:done",
      "done:session:s-done-3",
      "done:session:s-done-2",
      "more:done",
    ]);
    expect(findItem(open, "header:done")).toMatchObject({ count: 3, open: true, section: "done" });
    expect(findItem(open, "done:session:s-done-3")).toMatchObject({ doneAt: at(13), leading: 1 });
    expect(findItem(open, "more:done")).toMatchObject({ label: "Show 1 more" });
  });

  it("recedes working and queued rows, but never the open group or an unread row", () => {
    const UNREAD: Partial<Session> = { seenThroughAt: at(0), lastTurnEndedAt: at(5) };
    const threads = [
      ...WORLD_THREADS,
      thread("s-queued", 6, { status: "queued" }),
      thread("s-unread-busy", 7, { status: "busy", ...UNREAD }),
      lead("s-lead", 8),
      partner("s-review", 9, { status: "busy" }),
    ];
    const readRow = (key: string, selectedId: string | null = null) => {
      const item = findItem(buildItems({ threads, selectedId }), key);
      if (item.kind !== "group-row") throw new Error(`${key} is not a group row`);
      return item;
    };

    expect(readRow("group:session:s-flaky").receded).toBe(true);
    expect(readRow("group:session:s-queued").receded).toBe(true);
    expect(readRow("group:session:s-bun")).toMatchObject({ receded: false, unread: false });
    expect(readRow("group:session:s-flaky", "s-flaky").receded).toBe(false);
    expect(readRow("group:session:s-unread-busy")).toMatchObject({ unread: true, receded: false });
    // The open session may be a partner in a working group.
    expect(readRow(PRIMARY_ROW).receded).toBe(true);
    expect(readRow(PRIMARY_ROW, "s-lead").receded).toBe(false);
    expect(buildFixtureSidebar({ threads, selectedId: "s-lead" }).openGroupKey).toBe(PRIMARY_GROUP);
  });
});

describe("buildSidebar groups", () => {
  it("builds group rows with members, menu availability, and Done shelf reopening", () => {
    const crew = [
      lead("s-lead", 1),
      lead("s-second", 2),
      partner("s-review", 3, { status: "busy" }),
    ];
    const items = buildItems({ threads: crew });
    expect(listKeys(items)).toEqual(["header:project:p-webshop", PRIMARY_ROW]);
    const row = findItem(items, PRIMARY_ROW);
    expect(row).toMatchObject({
      kind: "group-row",
      row: { key: PRIMARY_GROUP, title: "s-lead", doneIds: ["s-lead", "s-second"] },
      openId: "s-lead",
      unfolded: false,
    });
    expect(row.kind === "group-row" && row.details.members.map((m) => m.sessionId)).toEqual([
      "s-review",
      "s-lead",
      "s-second",
    ]);
    expect(findItem(buildItems({ threads: [lead("s-solo", 1)] }), PRIMARY_ROW)).toMatchObject({
      details: { members: [] },
    });

    // Done group row carries threadIds to reopen.
    const done = { at: at(5), by: "user" } as const;
    const doneGroup = buildItems({
      threads: [lead("s-lead", 1, { done }), partner("s-review", 2, { status: "exited" })],
      doneShelfLimit: 10,
    });
    expect(listKeys(doneGroup)).toEqual(["header:done", "done:workspace:ws-primary"]);
    expect(findItem(doneGroup, "done:workspace:ws-primary")).toMatchObject({
      kind: "done-group-row",
      row: { key: PRIMARY_GROUP, title: "s-lead", threadIds: ["s-lead"] },
      openId: "s-lead",
      doneAt: at(5),
      details: { projectName: "webshop", members: [expect.anything(), expect.anything()] },
    });
  });

  it("draws unfolded group lines, quiet-line folding, and 4px trailing gap", () => {
    const folded = buildItems({
      threads: [...CREW, thread("s-other", 0, { projectId: WEBSHOP_PROJECT.id, status: "busy" })],
      unfolded: new Set([PRIMARY_GROUP]),
    });

    expect(folded.map(({ key, leading }) => [key, leading])).toEqual([
      ["header:project:p-webshop", 8],
      [PRIMARY_ROW, 1],
      ["line:s-review", 1],
      ["quiet:workspace:ws-primary", 1],
      [rowOf("s-other"), 6],
    ]);
    expect(findItem(folded, PRIMARY_ROW)).toMatchObject({ unfolded: true });
    expect(findItem(folded, "line:s-review")).toMatchObject({
      kind: "group-line",
      groupKey: PRIMARY_GROUP,
      groupTitle: "s-lead",
      member: { sessionId: "s-review", label: "review", dot: "working" },
      last: false,
    });
    expect(findItem(folded, "quiet:workspace:ws-primary")).toMatchObject({
      kind: "quiet-line",
      groupTitle: "s-lead",
      count: 3,
      last: true,
    });

    const shown = buildItems({
      threads: CREW,
      unfolded: new Set([PRIMARY_GROUP]),
      quietShown: new Set([PRIMARY_GROUP]),
    });
    expect(listKeys(shown).slice(2)).toEqual([
      "line:s-lead",
      "line:s-review",
      "line:s-lint",
      "line:s-docs",
    ]);
    expect(shown.flatMap((item) => (item.kind === "group-line" ? [item.last] : []))).toEqual([
      false,
      false,
      false,
      true,
    ]);
  });

  it("draws every line of an unfolded Done-shelf group with the same trailing gap", () => {
    const done = { at: at(5), by: "user" } as const;
    const other = thread("s-other", 0, { done: { at: at(4), by: "user" } });
    const items = buildItems({
      threads: [
        lead("s-lead", 1, { done }),
        lead("s-second", 2, { done }),
        partner("s-review", 3, { status: "exited" }),
        other,
      ],
      doneShelfLimit: 10,
      unfolded: new Set([PRIMARY_GROUP]),
    });

    expect(items.map(({ key, leading }) => [key, leading])).toEqual([
      ["header:done", 8],
      ["done:workspace:ws-primary", 1],
      ["line:s-lead", 1],
      ["line:s-second", 1],
      ["line:s-review", 1],
      ["done:session:s-other", 6],
    ]);
    expect(findItem(items, "done:workspace:ws-primary")).toMatchObject({ unfolded: true });
    expect(findItem(items, "line:s-lead")).toMatchObject({ section: "done" });
  });
});

describe("buildSidebar with a pinned row", () => {
  it("lays Pinned out below Waiting on you in both groupings, and names each row's project", () => {
    const threads = [
      waiting("s-waits", 1),
      thread("s-pin", 2, { projectId: WEBSHOP_PROJECT.id, pinnedAt: at(9) }),
    ];
    for (const preferences of [BY_STATE, BY_PROJECT]) {
      const items = buildItems({ threads, preferences });
      expect(items.slice(2, 4), preferences.grouping).toMatchObject([
        { kind: "list-header", section: "pinned", label: "Pinned", leading: 8 },
        { key: rowOf("s-pin"), section: "pinned", projectOnLine: "webshop", leading: 1 },
      ]);
    }
  });
});

describe("buildSidebar by state", () => {
  it("lays out Waiting, Threads, Working, and Done with projectOnLine and Archive all rules", () => {
    const done = { at: at(9), by: "user" } as const;
    const threads = [...WORLD_THREADS, thread("s-gone", 0, { done })];
    const items = buildItems({
      threads,
      preferences: { ...BY_STATE, workingOpen: true },
      doneShelfLimit: 10,
    });

    expect(items.map(({ kind, key, section, leading }) => [kind, key, section, leading])).toEqual([
      ["waiting-header", "header:waiting", "waiting", 8],
      ["waiting-thread-row", "waiting:thread:s-runbook", "waiting", 1],
      ["list-header", "header:threads", "threads", 8],
      ["group-row", "group:session:s-bun", "threads", 1],
      ["group-row", "group:session:s-keys", "threads", 2],
      ["group-row", "group:session:s-price", "threads", 2],
      ["shelf-header", "header:working", "working", 8],
      ["group-row", "group:session:s-flaky", "working", 1],
      ["done-header", "header:done", "done", 8],
      ["done-group-row", "done:session:s-gone", "done", 1],
    ]);
    expect(findItem(items, "group:session:s-bun")).toMatchObject({ projectOnLine: "webshop" });
    expect(findItem(items, "group:session:s-price")).toMatchObject({ projectOnLine: "No project" });
    expect(findItem(items, "header:done")).toMatchObject({
      open: true,
      archiveAllBlockReason: null,
    });

    // Project mode clears projectOnLine; needsMe closes the Done shelf, which
    // then draws no Archive all and so has no reason for it.
    expect(findItem(buildItems({ threads }), "group:session:s-bun")).toMatchObject({
      projectOnLine: null,
    });
    expect(
      findItem(
        buildItems({
          threads,
          preferences: { ...BY_STATE, show: "needsMe" },
          doneShelfLimit: 10,
          selectedId: "s-gone",
        }),
        "header:done",
      ),
    ).toMatchObject({ open: false, archiveAllBlockReason: null });
  });

  it("folds Working shelf to count only (or open row only) and omits empty Threads heading unless draft exists", () => {
    const busy = [thread("s-a", 1, { status: "busy" }), thread("s-b", 2, { status: "busy" })];
    const folded = buildItems({ threads: busy, preferences: BY_STATE });
    expect(folded.map(({ kind, key }) => [kind, key])).toEqual([
      ["shelf-header", "header:working"],
    ]);
    expect(folded[0]).toMatchObject({ count: 2, open: false, leading: 8 });

    const withSelected = buildItems({ threads: busy, preferences: BY_STATE, selectedId: "s-a" });
    expect(listKeys(withSelected)).toEqual(["header:working", rowOf("s-a")]);

    const draftOnly = buildItems({
      threads: [],
      preferences: BY_STATE,
      draft: { projectId: null, workspaceId: null, createsWorkspace: false },
    });
    expect(listKeys(draftOnly)).toEqual(["header:threads", "draft"]);

    const draftFirst = buildItems({
      threads: [thread("s-a", 1)],
      preferences: BY_STATE,
      draft: { projectId: null, workspaceId: null, createsWorkspace: false },
    });
    expect(listKeys(draftFirst)).toEqual(["header:threads", "draft", rowOf("s-a")]);
  });
});

/** Returns the session ids of the thread items among `items`, in order. */
const listThreadSessionIds = (items: readonly GoMenuItem[]): readonly string[] =>
  items.flatMap(({ destination }) =>
    destination.kind === "thread" ? [destination.sessionId] : [],
  );

describe("listGoMenuItems", () => {
  it("lists visible threads and waiting assistants top to bottom, deduplicated and capped at 9", () => {
    const entry = (sessionId: string): GoMenuItem => ({
      destination: { kind: "thread", sessionId },
      title: sessionId,
    });
    expect(listGoMenuItems(buildItems({ threads: WORLD_THREADS }))).toEqual([
      entry("s-runbook"),
      entry("s-bun"),
      entry("s-flaky"),
      entry("s-keys"),
      entry("s-price"),
    ]);

    // State mode follows Waiting -> Threads -> Working (only when unfolded).
    const stateIds = (workingOpen: boolean) =>
      listThreadSessionIds(
        listGoMenuItems(
          buildItems({ threads: WORLD_THREADS, preferences: { ...BY_STATE, workingOpen } }),
        ),
      );
    expect(stateIds(false)).toEqual(["s-runbook", "s-bun", "s-keys", "s-price"]);
    expect(stateIds(true)).toEqual(["s-runbook", "s-bun", "s-keys", "s-price", "s-flaky"]);

    // Waiting assistants appear when visible, omitted when hidden behind more:waiting.
    const withAssistant = buildItems({
      threads: [waiting("s-new", 5)],
      assistantRows: [waitingAssistant("ada", 3)],
    });
    expect(listGoMenuItems(withAssistant)).toEqual([
      entry("s-new"),
      { destination: { kind: "assistant", assistantId: "ada" }, title: "ada" },
    ]);
    const hiddenAssistant = buildItems({
      threads: [1, 2, 3].map((minutes) => waiting(`s-${String(minutes)}`, minutes + 10)),
      assistantRows: [waitingAssistant("ada", 1)],
    });
    expect(
      listGoMenuItems(hiddenAssistant).some(({ destination }) => destination.kind === "assistant"),
    ).toBe(false);

    // Respects section more-row cap and 9-shortcut cap.
    const twelve = Array.from({ length: 12 }, (_, index) =>
      thread(`s-${String(12 - index)}`, 12 - index, { projectId: OPS_PROJECT.id }),
    );
    expect(listThreadSessionIds(listGoMenuItems(buildItems({ threads: twelve })))).toEqual([
      "s-12",
      "s-11",
      "s-10",
      "s-9",
      "s-8",
    ]);
    expect(
      listThreadSessionIds(
        listGoMenuItems(buildItems({ threads: twelve, expanded: new Set(["project:p-ops"]) })),
      ),
    ).toEqual(["12", "11", "10", "9", "8", "7", "6", "5", "4"].map((n) => `s-${n}`));
  });

  it("omits run sessions, Done shelf rows, drafts, and unfolded group lines, while targeting a group's open or waiting session", () => {
    const skipped = buildItems({
      threads: [waiting("s-new", 5), thread("s-done", 1, { done: { at: at(2), by: "user" } })],
      runSessions: [waitingRunSession("approve", 6)],
      draft: { projectId: WEBSHOP_PROJECT.id, workspaceId: null, createsWorkspace: true },
      doneShelfLimit: 10,
    });
    expect(skipped.some((item) => item.kind === "waiting-run-row")).toBe(true);
    expect(skipped.some((item) => item.kind === "draft-row")).toBe(true);
    expect(listKeys(skipped)).toContain("done:session:s-done");
    expect(listGoMenuItems(skipped)).toEqual([
      { destination: { kind: "thread", sessionId: "s-new" }, title: "s-new" },
    ]);

    // Unfolded group lists once, opening lastOpen session.
    const unfoldedGroup = buildItems({
      threads: CREW,
      unfolded: new Set([PRIMARY_GROUP]),
      lastOpen: new Map([["workspace:ws-primary", "s-review"]]),
    });
    expect(unfoldedGroup.some((item) => item.kind === "group-line")).toBe(true);
    expect(listGoMenuItems(unfoldedGroup)).toEqual([
      { destination: { kind: "thread", sessionId: "s-review" }, title: "s-lead" },
    ]);

    // Group with waiting partner lists once, opening the waiting partner.
    const waitingPartner = buildItems({
      threads: [
        lead("s-lead", 1),
        partner("s-review", 2, { status: "busy", openRequests: [APPROVAL] }),
      ],
      selectedId: "s-lead",
    });
    expect(listGoMenuItems(waitingPartner)).toEqual([
      { destination: { kind: "thread", sessionId: "s-review" }, title: "s-lead" },
    ]);
  });
});

describe("pickFocusFallback", () => {
  const FIVE_WAITING = [1, 2, 3, 4, 5].map((minutes) => waiting(`s-${String(minutes)}`, minutes));

  it("moves focus to newly revealed rows on expansion and back to the group row on fold", () => {
    // Expanding more:waiting for threads and for run sessions.
    expect(
      pickFocusFallback(
        "more:waiting",
        buildItems({ threads: FIVE_WAITING }),
        buildItems({ threads: FIVE_WAITING, expanded: new Set(["waiting"]) }),
      ),
    ).toBe("waiting:thread:s-2");

    const runSessions = [1, 2, 3, 4].map((m) => waitingRunSession(`step-${String(m)}`, m));
    expect(
      pickFocusFallback(
        "more:waiting",
        buildItems({ threads: [], runSessions }),
        buildItems({ threads: [], runSessions, expanded: new Set(["waiting"]) }),
      ),
    ).toBe("waiting-run:step-1");

    // Expanding quiet line.
    const unfolded = new Set([PRIMARY_GROUP]);
    expect(
      pickFocusFallback(
        "quiet:workspace:ws-primary",
        buildItems({ threads: CREW, unfolded }),
        buildItems({ threads: CREW, unfolded, quietShown: new Set([PRIMARY_GROUP]) }),
      ),
    ).toBe("line:s-lead");

    // Folding group lines (project and Done shelf).
    expect(
      pickFocusFallback(
        "line:s-review",
        buildItems({ threads: CREW, unfolded }),
        buildItems({ threads: CREW }),
      ),
    ).toBe(PRIMARY_ROW);
    expect(
      pickFocusFallback(
        "quiet:workspace:ws-primary",
        buildItems({ threads: CREW, unfolded }),
        buildItems({ threads: CREW }),
      ),
    ).toBe(PRIMARY_ROW);

    const done = { at: at(5), by: "user" } as const;
    const doneCrew = [
      lead("s-lead", 1, { done }),
      lead("s-second", 2, { done }),
      partner("s-review", 3, { status: "exited" }),
    ];
    expect(
      pickFocusFallback(
        "line:s-review",
        buildItems({ threads: doneCrew, doneShelfLimit: 10, unfolded }),
        buildItems({ threads: doneCrew, doneShelfLimit: 10 }),
      ),
    ).toBe("done:workspace:ws-primary");
  });

  it("falls back to more row, section header, replacement item, or null when items leave", () => {
    // Row leaves capped section -> more row.
    const answered = FIVE_WAITING.map((s) => (s.id === "s-5" ? { ...s, openRequests: [] } : s));
    expect(
      pickFocusFallback(
        "waiting:thread:s-5",
        buildItems({ threads: FIVE_WAITING }),
        buildItems({ threads: answered }),
      ),
    ).toBe("more:waiting");

    // Row leaves uncapped section -> header.
    const twoWaiting = [waiting("s-a", 2), waiting("s-b", 1)];
    expect(
      pickFocusFallback(
        "waiting:thread:s-b",
        buildItems({ threads: twoWaiting }),
        buildItems({ threads: [twoWaiting[0]!, { ...twoWaiting[1]!, openRequests: [] }] }),
      ),
    ).toBe("header:waiting");

    // Group leaves section for Done shelf -> section header.
    const other = thread("s-other", 0, { projectId: WEBSHOP_PROJECT.id });
    expect(
      pickFocusFallback(
        PRIMARY_ROW,
        buildItems({ threads: [lead("s-lead", 1), other] }),
        buildItems({ threads: [lead("s-lead", 1, { done: { at: at(5), by: "user" } }), other] }),
      ),
    ).toBe("header:project:p-webshop");

    // Whole section gone -> item now in its place.
    const opsAndNone = [thread("s-ops", 2, { projectId: OPS_PROJECT.id }), thread("s-last", 1)];
    expect(
      pickFocusFallback(
        "group:session:s-ops",
        buildItems({ threads: opsAndNone, workspaces: [] }),
        buildItems({ threads: [opsAndNone[1]!], workspaces: [] }),
      ),
    ).toBe("group:session:s-last");

    // Empty list -> null.
    expect(
      pickFocusFallback("group:session:s-a", buildItems({ threads: [thread("s-a", 1)] }), []),
    ).toBeNull();
  });
});

describe("holdSidebarItems", () => {
  const threadKeys = (items: readonly SidebarItem[]): readonly string[] =>
    listKeys(items.filter((item) => item.kind === "group-row"));

  it("preserves held order with updated content, keeps group lines attached, and returns next when unchanged", () => {
    const held = buildItems({
      threads: [thread("s-a", 1), thread("s-b", 2)],
      preferences: BY_STATE,
    });
    const reordered = buildItems({
      threads: [thread("s-a", 3, { title: "renamed" }), thread("s-b", 2)],
      preferences: BY_STATE,
    });
    const shown = holdSidebarItems(held, reordered);
    expect(threadKeys(shown)).toEqual([rowOf("s-b"), rowOf("s-a")]);
    expect(findItem(shown, rowOf("s-a"))).toMatchObject({ row: { title: "renamed" } });

    const sameOrder = buildItems({
      threads: [thread("s-a", 1, { title: "renamed" }), thread("s-b", 2)],
      preferences: BY_STATE,
    });
    expect(holdSidebarItems(held, sameOrder)).toBe(sameOrder);

    // Moves a group with its unfolded lines and recomputes leading gaps.
    const unfolded = new Set([PRIMARY_GROUP]);
    const crew = [lead("s-lead", 5), partner("s-lint", 6), partner("s-docs", 7)];
    const heldGroup = buildItems({
      threads: [...crew, thread("s-solo", 1)],
      unfolded,
      preferences: BY_STATE,
    });
    const nextGroup = buildItems({
      threads: [...crew, thread("s-solo", 20)],
      unfolded,
      preferences: BY_STATE,
    });
    expect(
      holdSidebarItems(heldGroup, nextGroup).map(({ key, leading }) => [key, leading]),
    ).toEqual(heldGroup.map(({ key, leading }) => [key, leading]));
  });

  it("drops disappeared rows, inserts new rows in place, and lets section-changing rows move", () => {
    const held = buildItems({
      threads: [thread("s-a", 1), thread("s-b", 2), thread("s-c", 3)],
      preferences: BY_STATE,
    });
    const next = buildItems({
      threads: [thread("s-b", 2), thread("s-c", 3), thread("s-new", 4)],
      preferences: BY_STATE,
    });
    expect(threadKeys(holdSidebarItems(held, next))).toEqual([
      rowOf("s-new"),
      rowOf("s-c"),
      rowOf("s-b"),
    ]);

    const preferences = { ...BY_STATE, workingOpen: true };
    const heldWorking = buildItems({
      threads: [thread("s-a", 1), thread("s-b", 2, { status: "busy" })],
      preferences,
    });
    const nextIdle = buildItems({ threads: [thread("s-a", 1), thread("s-b", 2)], preferences });
    const moved = holdSidebarItems(heldWorking, nextIdle);
    expect(findItem(moved, rowOf("s-b")).section).toBe("threads");
    expect(listKeys(moved)).toEqual(listKeys(nextIdle));
  });
});
