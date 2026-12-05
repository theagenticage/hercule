import { describe, expect, it } from "vitest";
import type { Session, TaskLinkedEntity } from "@hercule/contract";
import { buildSubagent } from "../subagents/subagents.testing";
import {
  DEFAULT_THREAD_CARD_SETTINGS,
  buildThreadCard,
  changeHiddenKinds,
  listCardKindOwners,
  decideThreadCardPlacement,
  describeCardRow,
  findCheckoutChangeReviews,
  hasThreadCardRoom,
  isWebUrl,
  listSiblingSubagents,
  nestSubagents,
  pickCardSession,
  pickWaitingComments,
  signalCardRow,
  type CardWorkspace,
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

  it("orders 25 agents by need, shows five and folds the rest", () => {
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
    expect(agents.siblings.map((row) => [row.label, row.state])).toEqual([
      ["Agent 24", "waiting"],
      ["Agent 25", "waiting"],
      ["Agent 2", "working"],
      ["Agent 3", "working"],
      ["Agent 4", "working"],
    ]);
    expect(agents.siblings.slice(0, 2).map(signalCardRow)).toEqual([
      { text: "Question", tone: "need" },
      { text: "Approval", tone: "need" },
    ]);
    expect(agents.siblings[2]!.subagentCounts).toEqual({ total: 3, running: 1 });
    // Three working threads fold with the 16 at rest, so the fold is not all at rest.
    expect(agents.folded).toHaveLength(19);
    expect(agents.foldedLabel).toBe("19 more");
    expect(agents.subagents).toEqual({
      kind: "subagents",
      sessionId: "s-1",
      total: 4,
      running: 2,
      startsUnfolded: true,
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
    // A thread at rest with findings comes before one at rest without.
    expect(card.agents!.siblings.map((row) => [row.label, row.findings])).toEqual([
      ["Works", 0],
      ["Reviewer", 2],
      ["Rests", 0],
    ]);
    expect(describeCardRow(card.agents!.siblings[1]!)).toBe(
      "Reviewer is at rest. 2 review comments wait on you.",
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
    expect(card.agents!.foldedLabel).toBe("2 at rest");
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
    const later = {
      ...THREAD,
      toolCalls: THREAD.toolCalls + 5,
      lastActivityAt: "2026-12-03T10:00:00.000Z",
      usage: { inputTokens: 1, outputTokens: 2 } as never,
    };
    expect(pickCardSession(later)).toEqual(pickCardSession(THREAD));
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
  it("shows six, the running ones first, and counts the rest", () => {
    const subagents = Array.from({ length: 9 }, (_, index) =>
      buildSubagent({
        id: `a-${String(index)}`,
        status: index % 3 === 2 ? "running" : "completed",
      }),
    );
    const { shown, more } = listSiblingSubagents(subagents);
    expect(shown.map((each) => each.id)).toEqual(["a-2", "a-5", "a-8", "a-0", "a-1", "a-3"]);
    expect(more).toBe(3);
  });
});

describe("nestSubagents", () => {
  it("puts each subagent under the one that started it, one step further in", () => {
    const nested = nestSubagents([
      buildSubagent({ id: "a", startedAt: "2026-10-05T09:00:00.000Z" }),
      buildSubagent({ id: "b", startedAt: "2026-10-05T09:01:00.000Z" }),
      buildSubagent({ id: "a1", parentSubagentId: "a", startedAt: "2026-10-05T09:02:00.000Z" }),
    ]);
    expect(nested.map(({ subagent, depth }) => [subagent.id, depth])).toEqual([
      ["a", 0],
      ["a1", 1],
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
