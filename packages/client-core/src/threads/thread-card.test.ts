import { describe, expect, it } from "vitest";
import type { Session, TaskLinkedEntity } from "@hercule/contract";
import { buildRequest, buildSubagent } from "../subagents/subagents.testing";
import { buildQuestion, buildQuestionRequest } from "../work/task-detail.testing";
import {
  DEFAULT_THREAD_CARD_SETTINGS,
  buildThreadCard,
  changeHiddenKinds,
  listCardKindOwners,
  decideThreadCardPlacement,
  buildSiblingLine,
  buildSubagentLine,
  describeAgentCardState,
  describeAgentLine,
  describeCardRow,
  describeSiblingRow,
  findCheckoutChangeReviews,
  hasThreadCardRoom,
  isWebUrl,
  listSiblingFacts,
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
  it("promotes branch PRs and attention/fast/lasting entities, caps at three, and handles inaccessible/empty/runner states", () => {
    const pull = buildEntity({
      id: "1291",
      status: OPEN,
      repository: {
        target: { remote: "github.com/acme/web" },
        head: { remote: "github.com/acme/web", branch: "fix-checkout" },
      },
    });
    const single = build(buildInputs({ entities: [pull] }));
    expect(single.where.map((row) => row.kind)).toEqual(["runner", "checkout"]);
    expect(single.where.map(signalCardRow)).toEqual([
      undefined,
      { text: "2 to push", tone: "need" },
    ]);
    expect(single.active).toEqual([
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
    expect(signalCardRow(single.active[1]!)).toBeUndefined();
    expect(single.linked).toEqual({
      task: { kind: "task", taskId: "t-1", title: "Checkout declines cards", stage: "Building" },
      entities: [],
      more: 0,
      count: 1,
    });
    expect(single.isEmpty).toBe(false);

    // Multiple checkouts + attention cap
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
    const multi = build(
      buildInputs({
        workspace: {
          id: "w-1",
          runnerId: RUNNER.id,
          checkouts: [buildCardCheckout(WEB.id, "feat"), buildCardCheckout(API.id, "feat")],
        },
        entities: [elsewhere, failing, onApi, reviewed, onWeb],
      }),
    );
    expect(identifiers(multi.active)).toEqual(["#11", "#10", "#13"]);
    expect(signalCardRow(multi.active.at(-1)!)).toEqual({ text: "Checks failed", tone: "fail" });
    expect(identifiers(multi.linked!.entities)).toEqual(["#12", "#14"]);
    expect(multi.linked!.count).toBe(3);
    expect(multi.where.map(describeCardRow)).toEqual([
      "This thread works on studio-mac, which is online.",
      "On branch feat in web.",
      "On branch feat in api.",
    ]);
    expect(
      multi.active.slice(0, 2).map((row) => (row.kind === "changes" ? row.repoName : null)),
    ).toEqual(["web", "api"]);

    // Before PR exists
    const noPr = build(buildInputs());
    expect(noPr.active.map((row) => row.kind)).toEqual(["changes"]);
    expect(noPr.promoted).toEqual([]);
    expect(noPr.linked?.task?.title).toBe("Checkout declines cards");

    // Non-GitHub fast + lasting entities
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
    const nonGit = build(
      buildInputs({
        workspace: undefined,
        runner: undefined,
        entities: [matter, contract, memo, deadline],
      }),
    );
    expect(nonGit.where).toEqual([]);
    expect(identifiers(nonGit.active)).toEqual(["D-1", "C-3"]);
    expect(identifiers(nonGit.linked!.entities)).toEqual(["M-7", "N-1"]);

    // Inaccessible / deleted entities
    const merged = buildEntity({
      id: "9",
      status: { shape: "check", tone: "good", label: "Merged" },
      access: "inaccessible",
    });
    const gone = buildEntity({ id: "8", access: "deleted" });
    const [first, second] = build(buildInputs({ entities: [merged, gone] })).active.slice(1);
    expect(signalCardRow(first!)).toEqual({ text: "Merged · last known", tone: "quiet" });
    expect(describeCardRow(first!)).toBe(
      "Pull request #9: Title of 9. Merged. Hercule cannot read it now: this is how it last looked.",
    );
    expect(signalCardRow(second!)).toEqual({ text: "last known", tone: "quiet" });

    // Empty card & unknown/offline runners
    expect(
      build(
        buildInputs({
          session: pickCardSession({ ...THREAD_WITHOUT_TASK, workspaceId: null }),
          workspace: undefined,
          runner: undefined,
          task: undefined,
          sessions: [pickCardSession(buildSession({ id: "s-2" }))],
        }),
      ),
    ).toEqual({
      where: [],
      active: [],
      linked: undefined,
      agents: undefined,
      promoted: [],
      isEmpty: true,
    });

    const unknownRunner = build(buildInputs({ runner: undefined }));
    expect(signalCardRow(unknownRunner.where[0]!)).toBeUndefined();
    expect(describeCardRow(unknownRunner.where[0]!)).toBe(
      "This thread works on a machine Hercule has no record of, so whether it is online is not known.",
    );

    const offlineRunner = build(buildInputs({ runner: { ...RUNNER, connectivity: "offline" } }));
    expect(signalCardRow(offlineRunner.where[0]!)).toEqual({ text: "offline", tone: "fail" });
  });

  it("filters hidden kinds and linked section by settings, and caps linked entities at seven", () => {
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

    const twelve = Array.from({ length: 12 }, (_, index) =>
      buildEntity({ id: String(index), status: OPEN }),
    );
    const linked = build(buildInputs({ entities: twelve })).linked!;
    expect(linked.entities).toHaveLength(7);
    expect(linked.more).toBe(3);
    expect(linked.count).toBe(11);
  });

  it("orders and folds sibling threads, counts waiting review comments, labels roles, and scopes by task or workspace", () => {
    // 25 agents: waiting -> working -> resting, 5 shown + 19 folded
    const many: Session[] = Array.from({ length: 24 }, (_, index) =>
      buildSession({
        id: `s-${String(index + 2)}`,
        taskId: "t-1",
        title: `Agent ${String(index + 2)}`,
        createdAt: AT,
        status: index < 6 ? "busy" : "idle",
        subagentCounts: { total: index === 0 ? 3 : 0, running: index === 0 ? 1 : 0 },
      }),
    );
    many[22] = {
      ...many[22]!,
      openRequests: [buildQuestionRequest("q", [buildQuestion("Cards")])],
    };
    many[23] = { ...many[23]!, openPermissionRequests: [{} as never] };
    const card = build(
      buildInputs({
        session: pickCardSession({ ...THREAD, subagentCounts: { total: 4, running: 2 } }),
        sessions: [THREAD, ...many].map(pickCardSession),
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

    // Review comments & findings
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
    const withComments = build(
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
    expect(withComments.active[0]).toMatchObject({ kind: "changes", waiting: 2 });
    expect(describeCardRow(withComments.active[0]!)).toBe(
      "4 files changed: 79 lines added, 5 lines removed. 2 review comments wait on you.",
    );
    expect(withComments.agents!.siblings.map((row) => [row.name, row.findings])).toEqual([
      ["Works", 0],
      ["Rests", 0],
      ["Reviewer", 2],
    ]);
    expect(describeSiblingRow(withComments.agents!.siblings[2]!, "Sonnet 5")).toBe(
      "Reviewer is at rest. 2 review comments wait on you. Runs Sonnet 5.",
    );

    // Recency ordering & delegating idle threads
    const rested = (id: string, lastActivityAt: string) =>
      buildSession({ id, taskId: "t-1", title: id, lastActivityAt });
    const ask = buildQuestionRequest("q", [buildQuestion("Cards")]);
    const recencyCard = build(
      buildInputs({
        sessions: [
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
        ].map(pickCardSession),
      }),
    );
    expect(recencyCard.agents!.siblings.map((row) => row.name)).toEqual([
      "waiting",
      "working-new",
      "working-old",
      "rested-late",
      "rested-early",
    ]);

    const [delegatingRow] = build(
      buildInputs({
        sessions: [
          pickCardSession(
            buildSession({ id: "s-2", taskId: "t-1", subagentCounts: { total: 1, running: 1 } }),
          ),
        ],
      }),
    ).agents!.siblings;
    expect(delegatingRow).toMatchObject({ state: "working", restedAt: undefined });

    // Role labels, all-at-rest fold label, and task vs workspace scoping
    const roleRows = build(
      buildInputs({
        sessions: [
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
        ].map(pickCardSession),
      }),
    ).agents!.siblings;
    const byId = (id: string) => roleRows.find((row) => row.sessionId === id)!;
    expect([byId("s-2").name, byId("s-2").roleLabel]).toEqual(["Fix the refund flow", "review"]);
    expect([byId("s-3").name, byId("s-3").roleLabel]).toEqual(["Fix the cart", "review 2"]);
    expect([byId("s-4").name, byId("s-4").roleLabel]).toEqual(["No role", undefined]);
    expect([byId("s-5").name, byId("s-5").roleLabel]).toEqual(["lint", undefined]);
    expect(describeSiblingRow(byId("s-2"), undefined)).toBe(
      "Fix the refund flow (review) is at rest.",
    );

    const sevenResting = Array.from({ length: 7 }, (_, index) =>
      buildSession({ id: `s-${String(index + 2)}`, workspaceId: "w-1" }),
    );
    expect(
      splitSiblings(
        build(
          buildInputs({
            session: pickCardSession(THREAD_WITHOUT_TASK),
            sessions: sevenResting.map(pickCardSession),
          }),
        ).agents!.siblings,
      ).foldedLabel,
    ).toBe("2 at rest");

    const scopedSessions = [
      buildSession({ id: "s-2", taskId: "t-1", workspaceId: "w-9" }),
      buildSession({ id: "s-3", workspaceId: "w-1" }),
      buildSession({ id: "s-4", taskId: "t-1", archived: { at: AT, by: "user" } }),
    ].map(pickCardSession);
    expect(
      build(buildInputs({ sessions: scopedSessions })).agents!.siblings.map((r) => r.sessionId),
    ).toEqual(["s-2"]);
    expect(
      build(
        buildInputs({ session: pickCardSession(THREAD_WITHOUT_TASK), sessions: scopedSessions }),
      ).agents!.siblings.map((r) => r.sessionId),
    ).toEqual(["s-3"]);
  });

  it("extracts stable pickCardSession snapshots, subagent asks, and restedAt state", () => {
    const working = { ...THREAD, status: "busy" } as const;
    const later = {
      ...working,
      toolCalls: THREAD.toolCalls + 5,
      lastActivityAt: "2026-12-03T10:00:00.000Z",
      usage: { inputTokens: 1, outputTokens: 2 } as never,
    };
    expect(pickCardSession(later)).toEqual(pickCardSession(working));

    const request = (subagentId: string | undefined, kind: "question" | "approval") => {
      const requestId = `r-${String(subagentId)}-${kind}`;
      const sub = subagentId === undefined ? {} : { subagentId };
      return kind === "question"
        ? buildQuestionRequest(requestId, [buildQuestion("Cards")], sub)
        : { ...buildRequest(requestId), ...sub };
    };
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

    expect(pickCardSession(THREAD)).toMatchObject({
      providerAccountId: "a-anthropic",
      harnessId: "claude-code/claude-code",
      model: "claude-sonnet-5",
      restedAt: THREAD.lastActivityAt,
    });
    const busySnap = pickCardSession({
      ...THREAD,
      status: "busy",
      lastActivityAt: "2026-12-03T10:00:00.000Z",
    });
    expect(busySnap.restedAt).toBeUndefined();
    expect(
      pickCardSession({ ...THREAD, status: "busy", lastActivityAt: "2026-12-03T10:00:01.000Z" }),
    ).toEqual(busySnap);
    expect(
      pickCardSession({ ...THREAD, subagentCounts: { total: 1, running: 1 } }).restedAt,
    ).toBeUndefined();
    expect(
      pickCardSession({ ...THREAD, openPermissionRequests: [{} as never] }).restedAt,
    ).toBeUndefined();
  });

  it("builds sibling and subagent agent lines across running, asking, completed, failed, and stopped states", () => {
    const parent = {
      providerAccountId: "a-anthropic",
      harnessId: "claude-code/claude-code",
      model: "claude-sonnet-5",
      subagentAsks: [],
    };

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
    const siblingLine = buildSiblingLine(row!);
    expect(siblingLine).toMatchObject({
      kind: "thread",
      name: "Fix the refund flow",
      roleLabel: "review",
      signal: signalCardRow(row!),
      runsOn: { providerAccountId: "a-anthropic", model: "claude-sonnet-5" },
    });
    expect(describeAgentLine(siblingLine, "Sonnet 5")).toBe(
      "Fix the refund flow (review) is working. Runs Sonnet 5.",
    );

    const running = buildSubagent({
      id: "a",
      description: "Explore the auth module",
      agentType: "Explore",
      activity: "Reading auth.ts",
      model: "claude-haiku-4-5",
    });
    expect(buildSubagentLine(running, parent)).toMatchObject({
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

    const draws = (over: { model?: string }): boolean =>
      buildSubagentLine(buildSubagent({ id: "a", ...over }), parent).drawsMark;
    expect(draws({ model: "claude-haiku-4-5" })).toBe(true);
    expect(draws({ model: "claude-sonnet-5" })).toBe(false);
    expect(draws({})).toBe(false);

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
    expect(
      buildSubagentLine(buildSubagent({ id: "a", status: "completed" }), asking("question")).signal,
    ).toBeUndefined();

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
    expect(buildSubagentLine(buildSubagent({ id: "c", status: "stopped" }), parent).signal).toEqual(
      { text: "stopped", tone: "quiet" },
    );
  });

  it("says what a waiting thread asks, and what an agent's hover card says of its state", () => {
    const [asking] = build(
      buildInputs({
        sessions: [
          pickCardSession(
            buildSession({
              id: "s-2",
              taskId: "t-1",
              title: "Review the refund flow",
              subagentCounts: { total: 2, running: 1 },
              openRequests: [
                buildQuestionRequest("q", [
                  buildQuestion("Cards", { question: "Check the UK cards too?" }),
                ]),
              ],
            }),
          ),
        ],
      }),
    ).agents!.siblings;
    const line = buildSiblingLine(asking!);
    expect(line.summary).toBe("Check the UK cards too?");
    expect(describeAgentLine(line, "Sonnet 5")).toBe(
      "Review the refund flow waits on you (question): Check the UK cards too? Runs Sonnet 5.",
    );
    expect(describeAgentCardState(line)).toEqual({
      words: "Asks a question",
      tone: "need",
      summaryLabel: undefined,
    });
    expect(listSiblingFacts({ ...asking!, findings: 1 })).toEqual([
      "2 subagents, 1 working",
      "1 review comment waits on you",
    ]);
    expect(listSiblingFacts({ ...asking!, subagentCounts: { total: 0, running: 0 } })).toEqual([]);

    const parent = {
      providerAccountId: "a-anthropic",
      harnessId: "claude-code/claude-code",
      model: "claude-sonnet-5",
      subagentAsks: [],
    };
    const state = (over: Parameters<typeof buildSubagent>[0]) =>
      describeAgentCardState(buildSubagentLine(buildSubagent(over), parent));
    expect(state({ id: "a", activity: "Reading auth.ts" })).toEqual({
      words: "Working",
      tone: "live",
      summaryLabel: "Now",
    });
    expect(state({ id: "a", status: "completed", result: "Found 3 call sites" })).toEqual({
      words: "Finished",
      tone: "rest",
      summaryLabel: "Result",
    });
    expect(state({ id: "a", status: "failed" })).toEqual({
      words: "Failed",
      tone: "fail",
      summaryLabel: undefined,
    });
  });

  it("holds sibling and subagent list order stable across live updates and nests subagents by parent", () => {
    // splitSiblings while held
    const rows = (...ids: string[]) =>
      ids.map((id) => ({ sessionId: id, state: "resting" }) as SiblingCardRow);
    const ids = (list: readonly SiblingCardRow[]): string[] => list.map((row) => row.sessionId);
    const six = rows("a", "b", "c", "d", "e", "f");
    const held = splitSiblings(six);
    expect([ids(held.shown), ids(held.folded)]).toEqual([["a", "b", "c", "d", "e"], ["f"]]);
    expect(splitSiblings(six, undefined).foldedLabel).toBe("1 at rest");

    const withGap = splitSiblings(rows("a", "c", "d", "e", "f"), held);
    expect([ids(withGap.shown), ids(withGap.folded)]).toEqual([["a", "c", "d", "e"], ["f"]]);

    const reordered = splitSiblings(rows("f", "e", "d", "c", "b", "a"), held);
    expect([ids(reordered.shown), ids(reordered.folded)]).toEqual([
      ["a", "b", "c", "d", "e"],
      ["f"],
    ]);

    const addedFolded = splitSiblings(rows("x", ...ids(six)), held);
    expect([ids(addedFolded.shown), ids(addedFolded.folded)]).toEqual([
      ["a", "b", "c", "d", "e"],
      ["f", "x"],
    ]);

    const fewer = splitSiblings(rows("a", "b", "c"));
    expect(ids(splitSiblings(rows("x", "a", "b", "c"), fewer).shown)).toEqual(["a", "b", "c", "x"]);
    const full = splitSiblings(rows("a", "b", "c", "d", "e"));
    const overflow = splitSiblings(rows("x", "a", "b", "c", "d", "e"), full);
    expect([ids(overflow.shown), ids(overflow.folded)]).toEqual([["a", "b", "c", "d", "e"], ["x"]]);

    // listSiblingSubagents fresh + held
    const nine = Array.from({ length: 9 }, (_, index) =>
      buildSubagent({
        id: `a-${String(index)}`,
        status: index % 3 === 2 ? "running" : "completed",
        startedAt: `2026-10-05T09:0${String(index)}:00.000Z`,
      }),
    );
    const listed = listSiblingSubagents(nine);
    expect(listed.shown.map((each) => each.id)).toEqual(["a-8", "a-5", "a-2", "a-7", "a-6", "a-4"]);
    expect(listed.folded).toHaveLength(3);

    const eight = Array.from({ length: 8 }, (_, index) =>
      buildSubagent({
        id: `a-${String(index)}`,
        status: "completed",
        startedAt: `2026-10-05T09:0${String(index)}:00.000Z`,
      }),
    );
    const heldSubs = listSiblingSubagents(eight);
    const updatedSubs = listSiblingSubagents(
      [
        ...eight.filter((each) => each.id !== "a-6"),
        buildSubagent({ id: "a-new", status: "running", startedAt: "2026-10-05T09:09:00.000Z" }),
      ],
      heldSubs,
    );
    expect(updatedSubs.shown.map((each) => each.id)).toEqual(["a-7", "a-5", "a-4", "a-3", "a-2"]);
    expect(updatedSubs.folded.map((each) => each.id)).toEqual(["a-1", "a-0", "a-new"]);

    // nestSubagents fresh + held
    const a = buildSubagent({ id: "a", startedAt: "2026-10-05T09:00:00.000Z" });
    const b = buildSubagent({ id: "b", startedAt: "2026-10-05T09:01:00.000Z" });
    const a1 = buildSubagent({
      id: "a1",
      parentSubagentId: "a",
      startedAt: "2026-10-05T09:02:00.000Z",
    });
    const a2 = buildSubagent({
      id: "a2",
      parentSubagentId: "a",
      startedAt: "2026-10-05T09:03:00.000Z",
    });
    const readDepths = (nested: ReturnType<typeof nestSubagents>) =>
      nested.map(({ subagent, depth }) => [subagent.id, depth]);
    expect(readDepths(nestSubagents([a, b, a1]))).toEqual([
      ["b", 0],
      ["a", 0],
      ["a1", 1],
    ]);
    expect(readDepths(nestSubagents([a, b, a1, a2], ["a", "a1", "b"]))).toEqual([
      ["a", 0],
      ["a1", 1],
      ["a2", 1],
      ["b", 0],
    ]);
  });

  it("handles placement, plugin kind owners, hidden kind toggles, URL validation, and checkout change reviews", () => {
    expect(decideThreadCardPlacement(hasThreadCardRoom(1102, 760), false)).toBe("inline");
    expect(decideThreadCardPlacement(hasThreadCardRoom(1101, 760), false)).toBe("floating");
    expect(decideThreadCardPlacement(hasThreadCardRoom(1141, 800), false)).toBe("floating");
    expect(decideThreadCardPlacement(hasThreadCardRoom(1600, 760), true)).toBe("floating");

    const kind = (word: string, noun: string, pace: "fast" | "slow" | "context", plural?: string) =>
      ({ word, noun, pace, ...(plural === undefined ? {} : { plural }) }) as never;
    expect(
      listCardKindOwners([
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
      ]),
    ).toEqual([
      {
        pluginId: "github",
        name: "GitHub",
        kinds: [
          { kind: "github/pull-request", label: "Pull requests", plural: "pull requests" },
          { kind: "github/issue", label: "Issues", plural: "issues" },
        ],
      },
    ]);

    expect(changeHiddenKinds(["a/x"], "b/y", false)).toEqual(["a/x", "b/y"]);
    expect(changeHiddenKinds(["a/x", "b/y"], "b/y", false)).toEqual(["a/x", "b/y"]);
    expect(changeHiddenKinds(["a/x", "b/y"], "a/x", true)).toEqual(["b/y"]);

    expect(isWebUrl("https://github.com/acme/web/pull/1")).toBe(true);
    expect(isWebUrl("http://linear.app/x")).toBe(true);
    expect(isWebUrl("javascript:alert(1)")).toBe(false);
    expect(isWebUrl("file:///etc/passwd")).toBe(false);
    expect(isWebUrl("not a url")).toBe(false);

    const head = (remote: string, branch: string) => ({
      target: { remote },
      head: { remote, branch },
    });
    const pull = buildEntity({ id: "1", repository: head("github.com/acme/web", "feat") });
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
    expect(
      build(
        buildInputs({
          workspace: { id: "w-1", runnerId: RUNNER.id, checkouts: [checkout] },
          entities: [otherRemote, pull, otherBranch],
        }),
      ).promoted[0],
    ).toBe(pull);
    expect(findCheckoutChangeReviews([pull], { ...checkout, branch: null }, [WEB])).toEqual([]);
  });
});
