import { describe, expect, it } from "vitest";
import type { Session, TaskLinkedEntity } from "@hercule/contract";
import { buildSubagent } from "../subagents/subagents.testing";
import {
  DEFAULT_THREAD_CARD_SETTINGS,
  buildThreadCard,
  changeHiddenKinds,
  listCardKindOwners,
  decideThreadCardPlacement,
  buildSiblingLine,
  buildSubagentLine,
  describeAgentLine,
  describeCardRow,
  describeSiblingRow,
  findCheckoutChangeReviews,
  hasThreadCardRoom,
  isWebUrl,
  listSiblingSubagents,
  nestSubagents,
  pickCardSession,
  pickWaitingComments,
  signalCardRow,
  splitSiblings,
  type CardWorkspace,
  type SiblingCardRow,
  type ThreadCardInputs,
  type ThreadCardSettings,
} from "./thread-card";
import { AT, buildRepo, buildRunner, buildSession } from "./workspaces.testing";

const WEB = buildRepo("r-web", "https://github.com/acme/web", "github.com/acme/web");
const API = buildRepo("r-api", "https://github.com/acme/api", "github.com/acme/api");
const RUNNER = buildRunner("runner-1", "studio-mac");

/** Builds a linked entity: a GitHub pull request unless `over` says otherwise. */
const buildEntity = (over: Partial<TaskLinkedEntity> & { id: string }): TaskLinkedEntity => ({
  ref: `github:pr:${over.id}`,
  kind: "github/pull-request",
  noun: "Pull request",
  identifier: `#${over.id}`,
  title: `Title of ${over.id}`,
  url: `https://github.com/acme/web/pull/${over.id}`,
  facts: [],
  pace: "slow",
  access: "ok",
  hasChangeReview: true,
  ...over,
});

const OPEN = { shape: "ring", tone: "active", label: "Open", norm: true } as const;

/** Builds a checkout of `resourceId` on `branch`, with Change Totals when given. */
const buildCardCheckout = (
  resourceId: string,
  branch: string,
  totals?: { additions: number; deletions: number; files: number; unpushed: number | null },
): CardWorkspace["checkouts"][number] => ({
  checkoutId: `co-${resourceId}`,
  resourceId,
  branch,
  changeTotals: totals ?? null,
});

const THREAD = buildSession({
  id: "s-1",
  taskId: "t-1",
  workspaceId: "w-1",
  title: "Fix checkout",
});
/** The same thread, in no Task. */
const THREAD_WITHOUT_TASK = buildSession({ id: "s-1", workspaceId: "w-1", title: "Fix checkout" });

/** Builds the inputs of the thread `THREAD`, which has a Task and one workspace, with `over` applied. */
const buildInputs = (over: Partial<ThreadCardInputs> = {}): ThreadCardInputs => ({
  session: pickCardSession(THREAD),
  sessions: [],
  workspace: {
    id: "w-1",
    runnerId: RUNNER.id,
    checkouts: [
      buildCardCheckout(WEB.id, "fix-checkout", {
        additions: 79,
        deletions: 5,
        files: 4,
        unpushed: 2,
      }),
    ],
  },
  runner: RUNNER,
  resources: [WEB, API],
  task: { id: "t-1", title: "Checkout declines cards", stage: "building" },
  entities: [],
  waitingComments: [],
  ...over,
});

const build = (
  inputs: ThreadCardInputs,
  settings: Partial<ThreadCardSettings> = {},
): ReturnType<typeof buildThreadCard> =>
  buildThreadCard(inputs, { ...DEFAULT_THREAD_CARD_SETTINGS, ...settings });

/** Returns the identifiers of the entity rows of `rows`. */
const identifiers = (rows: readonly { kind: string; entity?: TaskLinkedEntity }[]): string[] =>
  rows.flatMap((row) => (row.entity === undefined ? [] : [row.entity.identifier]));

describe("buildThreadCard", () => {
  it("promotes the pull request on the workspace's branch, and says only what is not normal", () => {
    const pull = buildEntity({
      id: "1291",
      status: OPEN,
      repository: {
        target: { remote: "github.com/acme/web" },
        head: { remote: "github.com/acme/web", branch: "fix-checkout" },
      },
    });
    const card = build(buildInputs({ entities: [pull] }));

    expect(card.where.map((row) => row.kind)).toEqual(["runner", "checkout"]);
    expect(card.where.map(signalCardRow)).toEqual([undefined, { text: "2 to push", tone: "need" }]);
    expect(card.active).toEqual([
      {
        kind: "changes",
        workspaceId: "w-1",
        checkoutId: "co-r-web",
        repoName: undefined,
        totals: { additions: 79, deletions: 5, files: 4 },
        waiting: 0,
      },
      { kind: "entity", entity: pull },
    ]);
    // An open pull request is the normal state, so its row says nothing.
    expect(signalCardRow(card.active[1]!)).toBeUndefined();
    expect(card.linked).toEqual({
      task: { kind: "task", taskId: "t-1", title: "Checkout declines cards", stage: "Building" },
      entities: [],
      more: 0,
      count: 1,
    });
    expect(card.isEmpty).toBe(false);
  });

  it("promotes each checkout's pull request, then one that needs attention, at most three", () => {
    const onWeb = buildEntity({
      id: "10",
      repository: {
        target: { remote: "github.com/acme/web" },
        head: { remote: "github.com/acme/web", branch: "feat" },
      },
    });
    const onApi = buildEntity({
      id: "11",
      repository: {
        target: { remote: "github.com/acme/api" },
        head: { remote: "github.com/acme/api", branch: "feat" },
      },
    });
    // The same branch name on another remote is not the workspace's branch.
    const elsewhere = buildEntity({
      id: "12",
      repository: {
        target: { remote: "github.com/acme/other" },
        head: { remote: "github.com/acme/other", branch: "feat" },
      },
    });
    const failing = buildEntity({
      id: "13",
      status: { shape: "cross", tone: "bad", label: "Checks failed" },
    });
    const reviewed = buildEntity({
      id: "14",
      status: { shape: "alert", tone: "attention", label: "Changes requested" },
    });
    const card = build(
      buildInputs({
        workspace: {
          id: "w-1",
          runnerId: RUNNER.id,
          checkouts: [buildCardCheckout(WEB.id, "feat"), buildCardCheckout(API.id, "feat")],
        },
        entities: [elsewhere, failing, onApi, reviewed, onWeb],
      }),
    );

    expect(identifiers(card.active)).toEqual(["#11", "#10", "#13"]);
    expect(signalCardRow(card.active.at(-1)!)).toEqual({ text: "Checks failed", tone: "fail" });
    // What is not promoted is under Linked, in link order.
    expect(identifiers(card.linked!.entities)).toEqual(["#12", "#14"]);
    expect(card.linked!.count).toBe(3);
    // With several checkouts, each row names its repository.
    expect(card.where.map(describeCardRow)).toEqual([
      "This thread works on studio-mac, which is online.",
      "On branch feat in web.",
      "On branch feat in api.",
    ]);
    expect(
      card.active.slice(0, 2).map((row) => (row.kind === "changes" ? row.repoName : null)),
    ).toEqual(["web", "api"]);
  });

  it("shows the Changes and the Task before a pull request exists", () => {
    const card = build(buildInputs());
    expect(card.active.map((row) => row.kind)).toEqual(["changes"]);
    expect(card.promoted).toEqual([]);
    expect(card.linked?.task?.title).toBe("Checkout declines cards");
  });

  it("promotes the fast and the most lasting entities of work with no workspace and no GitHub", () => {
    const matter = buildEntity({
      id: "m",
      kind: "legal/matter",
      noun: "Matter",
      identifier: "M-7",
      lasting: 2,
    });
    const contract = buildEntity({
      id: "c",
      kind: "legal/contract",
      noun: "Contract",
      identifier: "C-3",
      lasting: 1,
    });
    const memo = buildEntity({ id: "n", kind: "legal/memo", noun: "Memo", identifier: "N-1" });
    const deadline = buildEntity({
      id: "d",
      kind: "legal/deadline",
      noun: "Deadline",
      identifier: "D-1",
      pace: "fast",
    });
    const card = build(
      buildInputs({
        workspace: undefined,
        runner: undefined,
        entities: [matter, contract, memo, deadline],
      }),
    );

    expect(card.where).toEqual([]);
    expect(identifiers(card.active)).toEqual(["D-1", "C-3"]);
    expect(identifiers(card.linked!.entities)).toEqual(["M-7", "N-1"]);
  });

  it("says an entity Hercule cannot read now is only last known", () => {
    const merged = buildEntity({
      id: "9",
      status: { shape: "check", tone: "good", label: "Merged" },
      access: "inaccessible",
    });
    const gone = buildEntity({ id: "8", access: "deleted" });
    const card = build(buildInputs({ entities: [merged, gone] }));

    const [first, second] = card.active.slice(1);
    expect(signalCardRow(first!)).toEqual({ text: "Merged · last known", tone: "quiet" });
    expect(describeCardRow(first!)).toBe(
      "Pull request #9: Title of 9. Merged. Hercule cannot read it now: this is how it last looked.",
    );
    expect(signalCardRow(second!)).toEqual({ text: "last known", tone: "quiet" });
  });

  it("orders 25 agents by how recently they were active, shows five and folds the rest", () => {
    const sessions: Session[] = Array.from({ length: 24 }, (_, index) =>
      buildSession({
        id: `s-${String(index + 2)}`,
        taskId: "t-1",
        title: `Agent ${String(index + 2)}`,
        createdAt: AT,
        status: index < 6 ? "busy" : "idle",
        subagentCounts: { total: index === 0 ? 3 : 0, running: index === 0 ? 1 : 0 },
      }),
    );
    // Two wait on the user, at the end of the list.
    sessions[22] = {
      ...sessions[22]!,
      openRequests: [{ requestId: "q", itemId: "i", kind: "question", questions: [] } as never],
    };
    sessions[23] = { ...sessions[23]!, openPermissionRequests: [{} as never] };
    const card = build(
      buildInputs({
        session: pickCardSession({ ...THREAD, subagentCounts: { total: 4, running: 2 } }),
        sessions: [THREAD, ...sessions].map(pickCardSession),
      }),
      { subagents: true },
    );

    const agents = card.agents!;
    const { shown, folded, foldedLabel } = splitSiblings(agents.siblings);
    expect(shown.map((row) => [row.name, row.state])).toEqual([
      ["Agent 24", "waiting"],
      ["Agent 25", "waiting"],
      ["Agent 2", "working"],
      ["Agent 3", "working"],
      ["Agent 4", "working"],
    ]);
    expect(shown.slice(0, 2).map(signalCardRow)).toEqual([
      { text: "Question", tone: "need" },
      { text: "Approval", tone: "need" },
    ]);
    expect(shown[2]!.subagentCounts).toEqual({ total: 3, running: 1 });
    // Three working threads fold with the 16 at rest, so the fold is not all at rest.
    expect(folded).toHaveLength(19);
    expect(foldedLabel).toBe("19 more");
    expect(agents.subagents).toEqual({
      kind: "subagents",
      sessionId: "s-1",
      providerAccountId: THREAD.providerAccountId,
      harnessId: THREAD.harnessId,
      model: "claude-sonnet-5",
      total: 4,
      running: 2,
      startsUnfolded: true,
      subagentAsks: [],
    });
    expect(describeCardRow(agents.subagents!)).toBe("This thread has 4 subagents, 2 working.");
    expect(signalCardRow(agents.subagents!)).toEqual({ text: "2 working", tone: "quiet" });
  });

  it("counts the Review Comments that wait on the user on Changes, and each thread's findings", () => {
    const resting = buildSession({ id: "s-2", taskId: "t-1", title: "Rests" });
    const reviewer = buildSession({ id: "s-3", taskId: "t-1", title: "Reviewer" });
    const working = buildSession({ id: "s-4", taskId: "t-1", title: "Works", status: "busy" });
    const comment = (
      id: string,
      createdBy: string,
      state: "open" | "included" | "sent",
      checkoutId = `co-${WEB.id}`,
    ) =>
      ({
        id,
        sessionId: "s-1",
        anchor: {
          kind: "workspaceDiff",
          checkoutId,
          path: "src/cart.ts",
          side: "new",
          startLine: 1,
          endLine: 1,
          excerpt: "x",
        },
        body: "Look here.",
        state,
        createdAt: AT,
        createdBy,
        updatedAt: AT,
      }) as const;
    const card = build(
      buildInputs({
        sessions: [resting, reviewer, working].map(pickCardSession),
        waitingComments: pickWaitingComments([
          comment("f1", "session:s-3", "open"),
          comment("f2", "session:s-3", "open"),
          comment("f3", "session:s-3", "included"),
          comment("mine", "user", "open"),
          comment("sent", "user", "sent"),
          comment("elsewhere", "user", "open", "co-other"),
        ]),
      }),
    );

    const changes = card.active[0]!;
    expect(changes).toMatchObject({ kind: "changes", waiting: 3 });
    expect(describeCardRow(changes)).toBe(
      "4 files changed: 79 lines added, 5 lines removed. 3 review comments wait on you.",
    );
    // Findings do not change the order: the working thread comes first, then ties by id.
    expect(card.agents!.siblings.map((row) => [row.name, row.findings])).toEqual([
      ["Works", 0],
      ["Rests", 0],
      ["Reviewer", 2],
    ]);
    expect(describeSiblingRow(card.agents!.siblings[2]!, "Sonnet 5")).toBe(
      "Reviewer is at rest. 2 review comments wait on you. Runs Sonnet 5.",
    );
  });

  it("orders the other threads by how recently they were active", () => {
    const rested = (id: string, lastActivityAt: string) =>
      buildSession({ id, taskId: "t-1", title: id, lastActivityAt });
    const ask = { requestId: "q", itemId: "i", kind: "question", questions: [] } as never;
    const sessions = [
      rested("rested-early", "2026-12-03T09:00:00.000Z"),
      rested("rested-late", "2026-12-03T11:00:00.000Z"),
      buildSession({ id: "working-old", taskId: "t-1", title: "working-old", status: "busy" }),
      buildSession({
        id: "working-new",
        taskId: "t-1",
        title: "working-new",
        status: "busy",
        createdAt: "2026-12-03T08:00:00.000Z",
      }),
      buildSession({
        id: "waiting",
        taskId: "t-1",
        title: "waiting",
        status: "busy",
        openRequests: [ask],
      }),
    ];
    const card = build(buildInputs({ sessions: sessions.map(pickCardSession) }));
    expect(card.agents!.siblings.map((row) => row.name)).toEqual([
      "waiting",
      "working-new",
      "working-old",
      "rested-late",
      "rested-early",
    ]);
  });

  it("counts an idle thread with a running subagent as working", () => {
    const delegating = buildSession({
      id: "s-2",
      taskId: "t-1",
      subagentCounts: { total: 1, running: 1 },
    });
    const [row] = build(buildInputs({ sessions: [pickCardSession(delegating)] })).agents!.siblings;
    expect(row).toMatchObject({ state: "working", restedAt: undefined });
  });

  it("names a Thread by its title with its role as the role label, and any other session by its label", () => {
    const sessions = [
      buildSession({ id: "s-2", taskId: "t-1", title: "Fix the refund flow", role: "review" }),
      buildSession({ id: "s-3", taskId: "t-1", title: "Fix the cart", role: "review" }),
      buildSession({ id: "s-4", taskId: "t-1", title: "No role" }),
      buildSession({
        id: "s-5",
        taskId: "t-1",
        title: "Run step",
        runId: "r-1",
        agentId: "ag-1",
        stepId: "lint",
      }),
    ];
    const rows = build(buildInputs({ sessions: sessions.map(pickCardSession) })).agents!.siblings;
    const byId = (id: string) => rows.find((row) => row.sessionId === id)!;
    expect([byId("s-2").name, byId("s-2").roleLabel]).toEqual(["Fix the refund flow", "review"]);
    expect([byId("s-3").name, byId("s-3").roleLabel]).toEqual(["Fix the cart", "review 2"]);
    expect([byId("s-4").name, byId("s-4").roleLabel]).toEqual(["No role", undefined]);
    expect([byId("s-5").name, byId("s-5").roleLabel]).toEqual(["lint", undefined]);
    expect(describeSiblingRow(byId("s-2"), undefined)).toBe(
      "Fix the refund flow (review) is at rest.",
    );
  });

  it("says the folded threads are at rest when every one of them is", () => {
    const sessions = Array.from({ length: 7 }, (_, index) =>
      buildSession({ id: `s-${String(index + 2)}`, workspaceId: "w-1" }),
    );
    const card = build(
      buildInputs({
        session: pickCardSession(THREAD_WITHOUT_TASK),
        sessions: sessions.map(pickCardSession),
      }),
    );
    expect(splitSiblings(card.agents!.siblings).foldedLabel).toBe("2 at rest");
  });

  it("keeps the work's threads only: the Task's, else the workspace's, never an archived one", () => {
    const sameTask = buildSession({ id: "s-2", taskId: "t-1", workspaceId: "w-9" });
    const sameWorkspace = buildSession({ id: "s-3", workspaceId: "w-1" });
    const archived = buildSession({
      id: "s-4",
      taskId: "t-1",
      archived: { at: AT, by: "user" },
    });
    const sessions = [sameTask, sameWorkspace, archived].map(pickCardSession);

    const ofTask = build(buildInputs({ sessions }));
    expect(ofTask.agents!.siblings.map((row) => row.sessionId)).toEqual(["s-2"]);

    const ofWorkspace = build(
      buildInputs({ session: pickCardSession(THREAD_WITHOUT_TASK), sessions }),
    );
    expect(ofWorkspace.agents!.siblings.map((row) => row.sessionId)).toEqual(["s-3"]);
  });

  it("filters what the card draws by the user's settings", () => {
    const pull = buildEntity({
      id: "1",
      repository: {
        target: { remote: "github.com/acme/web" },
        head: { remote: "github.com/acme/web", branch: "fix-checkout" },
      },
    });
    const issue = buildEntity({ id: "2", kind: "github/issue", noun: "Issue" });
    const inputs = buildInputs({ entities: [pull, issue] });

    const hidden = build(inputs, { hiddenKinds: ["github/pull-request"] });
    expect(identifiers(hidden.active)).toEqual(["#2"]);
    expect(hidden.linked!.entities).toEqual([]);

    expect(build(inputs, { hideLinked: true }).linked).toBeUndefined();
  });

  it("shows seven linked entities, then says how many more", () => {
    const entities = Array.from({ length: 12 }, (_, index) =>
      buildEntity({ id: String(index), status: OPEN }),
    );
    const linked = build(buildInputs({ entities })).linked!;
    // Two were promoted by the fallback, so ten are linked.
    expect(linked.entities).toHaveLength(7);
    expect(linked.more).toBe(3);
    expect(linked.count).toBe(11);
  });

  it("is empty for a thread with no workspace, no Task, no other thread and no subagent", () => {
    const card = build(
      buildInputs({
        session: pickCardSession({ ...THREAD_WITHOUT_TASK, workspaceId: null }),
        workspace: undefined,
        runner: undefined,
        task: undefined,
        sessions: [pickCardSession(buildSession({ id: "s-2" }))],
      }),
    );
    expect(card).toEqual({
      where: [],
      active: [],
      linked: undefined,
      agents: undefined,
      promoted: [],
      isEmpty: true,
    });
  });

  it("does not call a runner it has no record of online", () => {
    const card = build(buildInputs({ runner: undefined }));
    expect(signalCardRow(card.where[0]!)).toBeUndefined();
    expect(describeCardRow(card.where[0]!)).toBe(
      "This thread works on a machine Hercule has no record of, so whether it is online is not known.",
    );
  });

  it("says when the runner is offline", () => {
    const card = build(buildInputs({ runner: { ...RUNNER, connectivity: "offline" } }));
    expect(signalCardRow(card.where[0]!)).toEqual({ text: "offline", tone: "fail" });
  });
});

describe("pickCardSession", () => {
  it("returns an equal value when only the usage, tool calls and last activity change", () => {
    const working = { ...THREAD, status: "busy" } as const;
    const later = {
      ...working,
      toolCalls: THREAD.toolCalls + 5,
      lastActivityAt: "2026-12-03T10:00:00.000Z",
      usage: { inputTokens: 1, outputTokens: 2 } as never,
    };
    expect(pickCardSession(later)).toEqual(pickCardSession(working));
  });

  it("carries what its subagents ask, and stays equal while a push changes nothing else", () => {
    const request = (subagentId: string | undefined, kind: "question" | "approval") =>
      ({
        requestId: `r-${String(subagentId)}-${kind}`,
        itemId: "i",
        kind,
        questions: [],
        ...(subagentId === undefined ? {} : { subagentId }),
      }) as never;
    const asking = {
      ...THREAD,
      status: "busy",
      openRequests: [
        request("a-1", "question"),
        request("a-1", "approval"),
        request(undefined, "approval"),
        request("a-2", "approval"),
      ],
    } as const;
    const picked = pickCardSession(asking);

    expect(picked.subagentAsks).toEqual([
      { subagentId: "a-1", asks: "question" },
      { subagentId: "a-2", asks: "approval" },
    ]);
    expect(
      pickCardSession({ ...asking, toolCalls: 9, lastActivityAt: "2026-12-03T10:00:09.000Z" }),
    ).toEqual(picked);
  });

  it("carries the model and the account, and rests only while the session is at rest", () => {
    const resting = pickCardSession(THREAD);
    expect(resting).toMatchObject({
      providerAccountId: "a-anthropic",
      harnessId: "claude-code/claude-code",
      model: "claude-sonnet-5",
      restedAt: THREAD.lastActivityAt,
    });
    const working = pickCardSession({
      ...THREAD,
      status: "busy",
      lastActivityAt: "2026-12-03T10:00:00.000Z",
    });
    expect(working.restedAt).toBeUndefined();
    expect(
      pickCardSession({ ...THREAD, status: "busy", lastActivityAt: "2026-12-03T10:00:01.000Z" }),
    ).toEqual(working);
    const delegating = pickCardSession({ ...THREAD, subagentCounts: { total: 1, running: 1 } });
    expect(delegating.restedAt).toBeUndefined();
    const asking = { ...THREAD, openPermissionRequests: [{} as never] };
    expect(pickCardSession(asking).restedAt).toBeUndefined();
  });
});

describe("decideThreadCardPlacement", () => {
  it("is inline from the column's width plus 342px while the side pane is closed", () => {
    expect(decideThreadCardPlacement(hasThreadCardRoom(1102, 760), false)).toBe("inline");
    expect(decideThreadCardPlacement(hasThreadCardRoom(1101, 760), false)).toBe("floating");
    expect(decideThreadCardPlacement(hasThreadCardRoom(1141, 800), false)).toBe("floating");
    expect(decideThreadCardPlacement(hasThreadCardRoom(1600, 760), true)).toBe("floating");
  });
});

describe("listSiblingSubagents", () => {
  it("shows six, the most recently active first, and counts the rest", () => {
    const subagents = Array.from({ length: 9 }, (_, index) =>
      buildSubagent({
        id: `a-${String(index)}`,
        status: index % 3 === 2 ? "running" : "completed",
        startedAt: `2026-10-05T09:0${String(index)}:00.000Z`,
      }),
    );
    const { shown, folded } = listSiblingSubagents(subagents);
    expect(shown.map((each) => each.id)).toEqual(["a-8", "a-5", "a-2", "a-7", "a-6", "a-4"]);
    expect(folded).toHaveLength(3);
  });

  it("keeps the held rows while one ends, and puts a new subagent last", () => {
    const at = (index: number): string => `2026-10-05T09:0${String(index)}:00.000Z`;
    const subagents = Array.from({ length: 8 }, (_, index) =>
      buildSubagent({ id: `a-${String(index)}`, status: "completed", startedAt: at(index) }),
    );
    const held = listSiblingSubagents(subagents);
    expect(held.shown.map((each) => each.id)).toEqual(["a-7", "a-6", "a-5", "a-4", "a-3", "a-2"]);

    // A shown one is gone and a new one runs, which would sort first.
    const now = [
      ...subagents.filter((each) => each.id !== "a-6"),
      buildSubagent({ id: "a-new", status: "running", startedAt: "2026-10-05T09:09:00.000Z" }),
    ];
    const { shown, folded } = listSiblingSubagents(now, held);
    // The gap stays: a-1 does not move up, and the new one joins the folded rows.
    expect(shown.map((each) => each.id)).toEqual(["a-7", "a-5", "a-4", "a-3", "a-2"]);
    expect(folded.map((each) => each.id)).toEqual(["a-1", "a-0", "a-new"]);
  });
});

describe("agent lines", () => {
  const parent = {
    providerAccountId: "a-anthropic",
    harnessId: "claude-code/claude-code",
    model: "claude-sonnet-5",
    subagentAsks: [],
  };

  it("draws a sibling Thread and its signal from one source", () => {
    const [row] = build(
      buildInputs({
        sessions: [
          pickCardSession(
            buildSession({
              id: "s-2",
              taskId: "t-1",
              title: "Fix the refund flow",
              role: "review",
              status: "busy",
            }),
          ),
        ],
      }),
    ).agents!.siblings;
    const line = buildSiblingLine(row!);
    expect(line).toMatchObject({
      kind: "thread",
      name: "Fix the refund flow",
      roleLabel: "review",
      signal: signalCardRow(row!),
      runsOn: { providerAccountId: "a-anthropic", model: "claude-sonnet-5" },
    });
    expect(describeAgentLine(line, "Sonnet 5")).toBe(
      "Fix the refund flow (review) is working. Runs Sonnet 5.",
    );
  });

  it("draws a running subagent with its activity, start and own model", () => {
    const line = buildSubagentLine(
      buildSubagent({
        id: "a",
        description: "Explore the auth module",
        agentType: "Explore",
        activity: "Reading auth.ts",
        model: "claude-haiku-4-5",
      }),
      parent,
    );
    expect(line).toMatchObject({
      name: "Explore the auth module",
      roleLabel: "Explore",
      signal: { text: "working", tone: "live" },
      restedAt: undefined,
      runsOn: {
        providerAccountId: parent.providerAccountId,
        harnessId: parent.harnessId,
        model: "claude-haiku-4-5",
      },
      summary: "Reading auth.ts",
    });
  });

  it("draws a subagent's own mark only when its model differs from its thread's", () => {
    const draws = (over: { model?: string }): boolean =>
      buildSubagentLine(buildSubagent({ id: "a", ...over }), parent).drawsMark;
    expect(draws({ model: "claude-haiku-4-5" })).toBe(true);
    expect(draws({ model: "claude-sonnet-5" })).toBe(false);
    expect(draws({})).toBe(false);
  });

  it("ends a running subagent that has an open Request with what it asks, in the amber tone", () => {
    const running = buildSubagent({ id: "a", activity: "Reading auth.ts" });
    const asking = (asks: "question" | "approval") => ({
      ...parent,
      subagentAsks: [{ subagentId: "a", asks }],
    });

    expect(buildSubagentLine(running, asking("question")).signal).toEqual({
      text: "Question",
      tone: "need",
    });
    expect(buildSubagentLine(running, asking("approval")).signal).toEqual({
      text: "Approval",
      tone: "need",
    });
    expect(buildSubagentLine(buildSubagent({ id: "b" }), asking("question")).signal).toEqual({
      text: "working",
      tone: "live",
    });
    const ended = buildSubagent({ id: "a", status: "completed" });
    expect(buildSubagentLine(ended, asking("question")).signal).toBeUndefined();
  });

  it("draws an ended subagent with its result, and no role label when the name is the agent type", () => {
    const done = buildSubagentLine(
      buildSubagent({
        id: "a",
        description: "Explore the auth module",
        agentType: "Explore",
        status: "completed",
        result: "Found 3 call sites",
        endedAt: "2026-10-05T09:05:00.000Z",
      }),
      parent,
    );
    expect(done).toMatchObject({
      signal: undefined,
      restedAt: "2026-10-05T09:05:00.000Z",
      summary: "Found 3 call sites",
      runsOn: { model: undefined },
    });
    expect(describeAgentLine(done, undefined)).toBe(
      "Explore the auth module (Explore) finished: Found 3 call sites.",
    );
    const failed = buildSubagentLine(
      buildSubagent({ id: "b", agentType: "Explore", status: "failed" }),
      parent,
    );
    expect(failed).toMatchObject({
      name: "Explore",
      roleLabel: undefined,
      signal: { tone: "fail" },
    });
    expect(describeAgentLine(failed, "Opus 5.5")).toBe("Explore failed. Runs Opus 5.5.");
    const stopped = buildSubagentLine(buildSubagent({ id: "c", status: "stopped" }), parent);
    expect(stopped.signal).toEqual({ text: "stopped", tone: "quiet" });
  });
});

describe("splitSiblings while held", () => {
  const rows = (...ids: string[]) =>
    ids.map((id) => ({ sessionId: id, state: "resting" }) as SiblingCardRow);
  const ids = (list: readonly SiblingCardRow[]): string[] => list.map((row) => row.sessionId);
  const six = rows("a", "b", "c", "d", "e", "f");
  const held = splitSiblings(six);

  it("splits at the limit while nothing is held", () => {
    expect([ids(held.shown), ids(held.folded)]).toEqual([["a", "b", "c", "d", "e"], ["f"]]);
    expect(splitSiblings(six, undefined).foldedLabel).toBe("1 at rest");
  });

  it("leaves a gap where a shown thread went, and folds the rest as they were", () => {
    const split = splitSiblings(rows("a", "c", "d", "e", "f"), held);
    expect(ids(split.shown)).toEqual(["a", "c", "d", "e"]);
    expect(ids(split.folded)).toEqual(["f"]);
  });

  it("keeps the held order over the live one", () => {
    const split = splitSiblings(rows("f", "e", "d", "c", "b", "a"), held);
    expect(ids(split.shown)).toEqual(["a", "b", "c", "d", "e"]);
    expect(ids(split.folded)).toEqual(["f"]);
  });

  it("puts a new thread last among the folded ones while any is folded", () => {
    const split = splitSiblings(rows("x", ...ids(six)), held);
    expect(ids(split.shown)).toEqual(["a", "b", "c", "d", "e"]);
    expect(ids(split.folded)).toEqual(["f", "x"]);
  });

  it("puts a new thread in the shown ones only while none is folded and there is room", () => {
    const fewer = splitSiblings(rows("a", "b", "c"));
    expect(ids(splitSiblings(rows("x", "a", "b", "c"), fewer).shown)).toEqual(["a", "b", "c", "x"]);
    const full = splitSiblings(rows("a", "b", "c", "d", "e"));
    const split = splitSiblings(rows("x", "a", "b", "c", "d", "e"), full);
    expect(ids(split.shown)).toEqual(["a", "b", "c", "d", "e"]);
    expect(ids(split.folded)).toEqual(["x"]);
  });
});

describe("nestSubagents", () => {
  it("puts each subagent under the one that started it, one step further in", () => {
    const nested = nestSubagents([
      buildSubagent({ id: "a", startedAt: "2026-10-05T09:00:00.000Z" }),
      buildSubagent({ id: "b", startedAt: "2026-10-05T09:01:00.000Z" }),
      buildSubagent({ id: "a1", parentSubagentId: "a", startedAt: "2026-10-05T09:02:00.000Z" }),
    ]);
    // Most recently active first at every level.
    expect(nested.map(({ subagent, depth }) => [subagent.id, depth])).toEqual([
      ["b", 0],
      ["a", 0],
      ["a1", 1],
    ]);
  });
});

describe("nestSubagents while held", () => {
  const a = buildSubagent({ id: "a", startedAt: "2026-10-05T09:00:00.000Z" });
  const b = buildSubagent({ id: "b", startedAt: "2026-10-05T09:01:00.000Z" });
  const a1 = buildSubagent({
    id: "a1",
    parentSubagentId: "a",
    startedAt: "2026-10-05T09:02:00.000Z",
  });
  const read = (nested: ReturnType<typeof nestSubagents>) =>
    nested.map(({ subagent, depth }) => [subagent.id, depth]);

  it("puts a new subagent last among its own parent's children, one step in", () => {
    const a2 = buildSubagent({
      id: "a2",
      parentSubagentId: "a",
      startedAt: "2026-10-05T09:03:00.000Z",
    });
    expect(read(nestSubagents([a, b, a1, a2], ["a", "a1", "b"]))).toEqual([
      ["a", 0],
      ["a1", 1],
      ["a2", 1],
      ["b", 0],
    ]);
  });
});

describe("listCardKindOwners", () => {
  const kind = (word: string, noun: string, pace: "fast" | "slow" | "context", plural?: string) =>
    ({ word, noun, pace, ...(plural === undefined ? {} : { plural }) }) as never;

  it("lists each active plugin's kinds a card can draw, named in the plural", () => {
    const owners = listCardKindOwners([
      {
        id: "github",
        displayName: "GitHub",
        status: { _tag: "active" },
        entityKinds: [
          kind("github/pull-request", "pull request", "slow"),
          kind("github/repository", "repository", "context", "repositories"),
          kind("github/issue", "issue", "slow"),
        ],
      },
      {
        id: "sentry",
        displayName: "Sentry",
        status: { _tag: "inactive" },
        entityKinds: [kind("sentry/error", "error", "fast")],
      },
      { id: "notes", displayName: "Notes", status: { _tag: "active" }, entityKinds: [] },
    ]);
    expect(owners).toEqual([
      {
        pluginId: "github",
        name: "GitHub",
        kinds: [
          { kind: "github/pull-request", label: "Pull requests", plural: "pull requests" },
          { kind: "github/issue", label: "Issues", plural: "issues" },
        ],
      },
    ]);
  });
});

describe("changeHiddenKinds", () => {
  it("hides a kind once, and shows it again", () => {
    expect(changeHiddenKinds(["a/x"], "b/y", false)).toEqual(["a/x", "b/y"]);
    expect(changeHiddenKinds(["a/x", "b/y"], "b/y", false)).toEqual(["a/x", "b/y"]);
    expect(changeHiddenKinds(["a/x", "b/y"], "a/x", true)).toEqual(["b/y"]);
  });
});

describe("isWebUrl", () => {
  it("accepts http and https addresses only", () => {
    expect(isWebUrl("https://github.com/acme/web/pull/1")).toBe(true);
    expect(isWebUrl("http://linear.app/x")).toBe(true);
    expect(isWebUrl("javascript:alert(1)")).toBe(false);
    expect(isWebUrl("file:///etc/passwd")).toBe(false);
    expect(isWebUrl("not a url")).toBe(false);
  });
});

describe("findCheckoutChangeReviews", () => {
  it("finds the change reviews whose head is the checkout's branch on its remote, as the card promotes them", () => {
    const head = (remote: string, branch: string) => ({
      target: { remote },
      head: { remote, branch },
    });
    const pull = buildEntity({ id: "1", repository: head("github.com/acme/web", "feat") });
    // The same branch on another remote, another branch, and an issue on the branch.
    const otherRemote = buildEntity({ id: "2", repository: head("github.com/acme/api", "feat") });
    const otherBranch = buildEntity({ id: "3", repository: head("github.com/acme/web", "main") });
    const issue = buildEntity({
      id: "4",
      hasChangeReview: false,
      repository: head("github.com/acme/web", "feat"),
    });
    const checkout = buildCardCheckout(WEB.id, "feat");

    expect(
      findCheckoutChangeReviews([otherRemote, pull, otherBranch, issue], checkout, [WEB, API]),
    ).toEqual([pull]);
    // The card promotes the same pull request, by the same rule.
    const card = build(
      buildInputs({
        workspace: { id: "w-1", runnerId: RUNNER.id, checkouts: [checkout] },
        entities: [otherRemote, pull, otherBranch],
      }),
    );
    expect(card.promoted[0]).toBe(pull);
    expect(findCheckoutChangeReviews([pull], { ...checkout, branch: null }, [WEB])).toEqual([]);
  });
});
