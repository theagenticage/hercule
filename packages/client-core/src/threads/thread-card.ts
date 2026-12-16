/**
 * The Thread Card (spec 17 §Change views): what sits beside a thread's
 * transcript and answers where the work is, what is active, what else is
 * linked and who works on it. `buildThreadCard` builds it from reads an app
 * already holds and `externalEntity.listForTask`, and holds the whole
 * promotion rule, so the rule can be tuned without the backend.
 *
 * It is the subpath `@hercule/client-core/thread-card`, not part of the
 * library's index, so the first screen's chunk carries only what imports it.
 *
 * Three rules keep the card quiet:
 *
 * 1. A row is one line: an icon, a name, and at its end only a state that is
 *    not the normal one (`signal`). The whole story is `describeCardRow`'s,
 *    for the row's tooltip and accessible description.
 * 2. A normal state says nothing: an online runner, a pushed branch and an
 *    open pull request have no signal.
 * 3. A group with no row is left out, and a card with no group is empty: the
 *    app draws no card and disables its toggle.
 */
import type {
  Checkout,
  PluginDetail,
  Resource,
  ReviewComment,
  Runner,
  Session,
  Subagent,
  Task,
  TaskLinkedEntity,
  Workspace,
} from "@hercule/contract";
import { nameSubagent } from "../subagents/name";
import {
  buildSubagentTree,
  compareIds,
  compareSubagentActivity,
  type SubagentNode,
} from "../subagents/tree";
import { nameTaskStage } from "../work/stage-names";
import { formatRequestQuestion } from "./request-question";
import { labelWorkspaceSessions } from "./siblings";
import { formatRepoName } from "./workspaces";

export { labelModels, labelSiblingModels, shortenModelName } from "./agent-model-label";

/** What a subagent asks of the user: its id and what the open Request is. */
export interface SubagentAsk {
  readonly subagentId: string;
  readonly asks: "question" | "approval";
}

/** What the card reads of a session: the fields it draws, so a push of any other field changes nothing. */
export interface CardSession {
  readonly id: string;
  readonly kind: Session["kind"];
  readonly taskId: string | undefined;
  readonly workspaceId: string | null;
  readonly role: string | null;
  readonly title: string;
  readonly stepId: string | null;
  readonly createdAt: string;
  readonly status: Session["status"];
  readonly providerAccountId: string;
  readonly harnessId: string;
  readonly model: string;
  /**
   * When the session last came to rest: its last activity while it is at rest
   * (nothing asked of the user, not queued, starting or busy, and no running
   * subagent), undefined while it works or waits. A working session's last activity
   * changes every second and a resting one's does not, so the card stays equal
   * while a session works. It can still move while the session rests, when the
   * harness reports something: the session then honestly was active.
   */
  readonly restedAt: string | undefined;
  /** What the session asks of the user, oldest first: a question, an approval, or nothing. */
  readonly asks: "question" | "approval" | null;
  /** The oldest open Request in one line (`formatRequestQuestion`), such as "Run git push?"; null with none, or when only a Permission Request is open. */
  readonly question: string | null;
  /** What its subagents ask of the user, in the order of the Requests; an agent with two Requests appears once, with its first. */
  readonly subagentAsks: readonly SubagentAsk[];
  readonly subagentCounts: Session["subagentCounts"];
  readonly archived: boolean;
}

/**
 * Returns the fields of `session` the card draws. A selector built on it
 * returns an equal value while only the session's usage, tool calls or last
 * activity change, so the once-a-second push of those draws nothing.
 */
export const pickCardSession = (session: Session): CardSession => {
  const request = session.openRequests[0];
  const asks: CardSession["asks"] =
    request !== undefined
      ? request.kind === "question"
        ? "question"
        : "approval"
      : session.openPermissionRequests.length > 0
        ? "approval"
        : null;
  return {
    id: session.id,
    kind: session.kind,
    taskId: session.taskId,
    workspaceId: session.workspaceId,
    role: session.role,
    title: session.title,
    stepId: session.stepId,
    createdAt: session.createdAt,
    status: session.status,
    providerAccountId: session.providerAccountId,
    harnessId: session.harnessId,
    model: session.modelSelection.model,
    restedAt:
      decideSiblingState({
        asks,
        status: session.status,
        subagentCounts: session.subagentCounts,
      }) === "resting"
        ? session.lastActivityAt
        : undefined,
    asks,
    question: request === undefined ? null : formatRequestQuestion(request),
    subagentAsks: session.openRequests.flatMap((open, index, all): SubagentAsk[] =>
      open.subagentId === undefined ||
      all.findIndex((each) => each.subagentId === open.subagentId) !== index
        ? []
        : [
            {
              subagentId: open.subagentId,
              asks: open.kind === "question" ? "question" : "approval",
            },
          ],
    ),
    subagentCounts: session.subagentCounts,
    archived: session.archived !== undefined,
  };
};

/**
 * A Review Comment of the thread that waits on the user, as the card and the
 * side pane's tabs count it: who wrote it, and the checkout or the External
 * Entity whose diff it is on.
 */
export interface CardWaitingComment {
  readonly createdBy: string;
  /** Undefined for a comment on an External Entity's diff. */
  readonly checkoutId: string | undefined;
  /** Undefined for a comment on a checkout's diff. */
  readonly entityId: string | undefined;
}

/**
 * Returns the thread's Review Comments that wait on the user: the findings,
 * comments a session wrote, that are `open`; the user's own `open` comments
 * are kept on the diff and never wait. Each comes with the fields the card
 * counts it by. A selector built on it returns an equal value while no
 * waiting comment comes or goes, so editing a comment's text or sending one
 * draws nothing.
 */
export const pickWaitingComments = (
  comments: readonly ReviewComment[],
): readonly CardWaitingComment[] =>
  comments
    .filter((comment) => comment.state === "open" && comment.createdBy !== "user")
    .map((comment) => ({
      createdBy: comment.createdBy,
      checkoutId: comment.anchor.kind === "workspaceDiff" ? comment.anchor.checkoutId : undefined,
      entityId: comment.anchor.kind === "entityDiff" ? comment.anchor.entityId : undefined,
    }));

/** What the card reads of the thread's workspace. */
export interface CardWorkspace {
  readonly id: string;
  readonly runnerId: string;
  readonly checkouts: readonly Pick<
    Checkout,
    "checkoutId" | "resourceId" | "branch" | "changeTotals"
  >[];
}

/** Everything the card is built from. */
export interface ThreadCardInputs {
  /** The thread the card sits beside. */
  readonly session: CardSession;
  /** The sessions the app holds, the thread's own among them or not; the card keeps its work's. */
  readonly sessions: readonly CardSession[];
  /** The thread's workspace, or undefined when it has none. */
  readonly workspace: CardWorkspace | undefined;
  /** The workspace's runner, when the app holds it. */
  readonly runner: Pick<Runner, "id" | "name" | "connectivity"> | undefined;
  readonly resources: readonly Resource[];
  /** The thread's Task, while it has one and its read has answered. */
  readonly task: Pick<Task, "id" | "title" | "stage"> | undefined;
  /** What the Task links, in link order (`externalEntity.listForTask`); empty with no Task. */
  readonly entities: readonly TaskLinkedEntity[];
  /** The thread's Review Comments that wait on the user (`pickWaitingComments`). */
  readonly waitingComments: readonly CardWaitingComment[];
}

/** The user's choices for the card (`ui.threadCard.*`); they filter only what the card draws. */
export interface ThreadCardSettings {
  /** Qualified entity kinds the card never shows, promoted or under Linked. */
  readonly hiddenKinds: readonly string[];
  readonly hideLinked: boolean;
  /** Whether the thread's own subagents start unfolded. */
  readonly subagents: boolean;
}

/** The settings when the user has saved none. */
export const DEFAULT_THREAD_CARD_SETTINGS: ThreadCardSettings = {
  hiddenKinds: [],
  hideLinked: false,
  subagents: false,
};

/**
 * What a row's end says, only when its state is not the normal one, in the
 * tone of that state: `need` waits on the user (amber), `fail` failed (red),
 * `live` is at work and `quiet` is a fact worth knowing (faint).
 */
export interface CardSignal {
  readonly text: string;
  readonly tone: "need" | "fail" | "live" | "quiet";
}

/** The machine the workspace is on. */
export interface RunnerCardRow {
  readonly kind: "runner";
  readonly workspaceId: string;
  readonly name: string;
  /** False when the app holds no record of the runner, so whether it is online is not known. */
  readonly known: boolean;
  readonly offline: boolean;
}

/** One checkout of the workspace: its branch, and its repository's name when there are several. */
export interface CheckoutCardRow {
  readonly kind: "checkout";
  readonly workspaceId: string;
  readonly checkoutId: string;
  readonly branch: string | null;
  /** Undefined while the workspace has one checkout. */
  readonly repoName: string | undefined;
  /** Commits not pushed yet; 0 when none or unknown. */
  readonly unpushed: number;
}

/** The Changes of one checkout, with its Change Totals once known. */
export interface ChangesCardRow {
  readonly kind: "changes";
  readonly workspaceId: string;
  readonly checkoutId: string;
  readonly repoName: string | undefined;
  /** Undefined until the runner reported totals, and when the checkout has no change. */
  readonly totals:
    | { readonly additions: number; readonly deletions: number; readonly files: number }
    | undefined;
  /** How many of the thread's Review Comments on this checkout's diff wait on the user. */
  readonly waiting: number;
}

/** One External Entity the Task links. */
export interface EntityCardRow {
  readonly kind: "entity";
  readonly entity: TaskLinkedEntity;
}

/** The thread's Task and its stage. */
export interface TaskCardRow {
  readonly kind: "task";
  readonly taskId: string;
  readonly title: string;
  readonly stage: string;
}

/** Another thread of the work. */
export interface SiblingCardRow {
  readonly kind: "sibling";
  readonly sessionId: string;
  /** What it is called: a Thread's title, else its label among the work's sessions (`labelWorkspaceSessions`). */
  readonly name: string;
  /** A Thread's label among the work's sessions, such as "review 2", when it differs from `name`. */
  readonly roleLabel: string | undefined;
  readonly providerAccountId: string;
  readonly harnessId: string;
  readonly model: string;
  /** When it came to rest; undefined while it works or waits. */
  readonly restedAt: string | undefined;
  readonly state: "waiting" | "working" | "resting";
  readonly asks: CardSession["asks"];
  readonly question: CardSession["question"];
  readonly subagentAsks: CardSession["subagentAsks"];
  readonly subagentCounts: Session["subagentCounts"];
  /** How many of the thread's Review Comments it wrote that wait on the user: its findings. */
  readonly findings: number;
}

/** The thread's own subagents, as one row. */
export interface SubagentsCardRow {
  readonly kind: "subagents";
  readonly sessionId: string;
  /** The account, harness and model the thread runs on; its subagents run on its account and harness. */
  readonly providerAccountId: string;
  readonly harnessId: string;
  readonly model: string;
  readonly subagentAsks: CardSession["subagentAsks"];
  readonly total: number;
  readonly running: number;
  /** Whether its rows start unfolded (`ui.threadCard.subagents`). */
  readonly startsUnfolded: boolean;
}

export type ThreadCardRow =
  | RunnerCardRow
  | CheckoutCardRow
  | ChangesCardRow
  | EntityCardRow
  | TaskCardRow
  | SiblingCardRow
  | SubagentsCardRow;

/** The Linked fold: the Task, then the entities not promoted. */
export interface LinkedGroup {
  readonly task: TaskCardRow | undefined;
  /** At most `LINKED_ROWS`. */
  readonly entities: readonly EntityCardRow[];
  /** How many more entities there are than it shows. */
  readonly more: number;
  /** Every row it folds: the Task and every entity not promoted. */
  readonly count: number;
}

/** The agents of the work: the other threads, most recently active first, then the thread's own subagents. */
export interface AgentsGroup {
  /** Every other thread of the work, most recently active first; `splitSiblings` says which the card shows. */
  readonly siblings: readonly SiblingCardRow[];
  readonly subagents: SubagentsCardRow | undefined;
}

/** The card: its four groups, each undefined or empty when it has no row. */
export interface ThreadCard {
  /** The runner and the checkouts; empty without a workspace. */
  readonly where: readonly (RunnerCardRow | CheckoutCardRow)[];
  /** The Changes per checkout, then the promoted entities. */
  readonly active: readonly (ChangesCardRow | EntityCardRow)[];
  readonly linked: LinkedGroup | undefined;
  readonly agents: AgentsGroup | undefined;
  /** The entities promoted into Active work, at most `PROMOTED_ENTITIES`, in their order. */
  readonly promoted: readonly TaskLinkedEntity[];
  /** True when the card has no group: the app draws no card. */
  readonly isEmpty: boolean;
}

/** How many entities Active work promotes. */
export const PROMOTED_ENTITIES = 3;

/** How many entities the fallback promotes when none is on the workspace's branch. */
const FALLBACK_ENTITIES = 2;

/** How many entities Linked shows before "and N more". */
export const LINKED_ROWS = 7;

/** How many other threads have a row of their own before the rest fold. */
export const SIBLING_ROWS = 5;

/** How many of another thread's subagents its unfolded rows show before "and N more". */
export const SIBLING_SUBAGENT_ROWS = 6;

/**
 * The room the inline card takes at the chat's right: its 14px from the
 * edge, its 264px and the 32px the transcript keeps clear of it on either
 * side of the column. The card is inline from the column's width plus this.
 */
export const THREAD_CARD_ROOM = 342;

/**
 * Checks whether a main pane `mainPaneWidth` wide has room for the card
 * inline beside a transcript column `columnWidth` wide: the column's width
 * plus `THREAD_CARD_ROOM`, 1102px for the desktop app's 760px column and
 * 1142px for the web app's 800px one.
 */
export const hasThreadCardRoom = (mainPaneWidth: number, columnWidth: number): boolean =>
  mainPaneWidth >= columnWidth + THREAD_CARD_ROOM;

/**
 * Returns where the card goes: `inline` beside the transcript when the main
 * pane has room for it (`hasThreadCardRoom`) and the side pane is closed,
 * and `floating` over the chat otherwise.
 */
export const decideThreadCardPlacement = (
  hasRoom: boolean,
  sidePaneOpen: boolean,
): "inline" | "floating" => (hasRoom && !sidePaneOpen ? "inline" : "floating");

/**
 * Checks whether `entity`'s head is the branch of `checkout`, on the same
 * remote: the pull request of the work in that checkout. The one rule both
 * the card's promotion and the Changes surface's overlay of review threads
 * (`findCheckoutChangeReviews`) use.
 */
export const isOnCheckoutBranch = (
  entity: Pick<TaskLinkedEntity, "repository">,
  checkout: Pick<Checkout, "resourceId" | "branch">,
  resources: readonly Pick<Resource, "id" | "canonicalRemote">[],
): boolean => {
  const head = entity.repository?.head;
  return (
    head !== undefined &&
    checkout.branch === head.branch &&
    resources.find((resource) => resource.id === checkout.resourceId)?.canonicalRemote ===
      head.remote
  );
};

/** Checks whether `entity`'s head is the branch of a checkout of `workspace`, on the same remote. */
const isOnWorkspaceBranch = (
  entity: TaskLinkedEntity,
  workspace: CardWorkspace | undefined,
  resources: readonly Resource[],
): boolean =>
  workspace?.checkouts.some((checkout) => isOnCheckoutBranch(entity, checkout, resources)) === true;

/**
 * Returns the entities of `entities` with a change review whose head is the
 * branch of `checkout` (`isOnCheckoutBranch`): the pull requests whose
 * review threads the checkout's Changes surface overlays on its diff.
 */
export const findCheckoutChangeReviews = (
  entities: readonly TaskLinkedEntity[],
  checkout: Pick<Checkout, "resourceId" | "branch">,
  resources: readonly Pick<Resource, "id" | "canonicalRemote">[],
): readonly TaskLinkedEntity[] =>
  entities.filter(
    (entity) => entity.hasChangeReview && isOnCheckoutBranch(entity, checkout, resources),
  );

/** Checks whether `entity`'s status asks for attention or says something went wrong. */
const needsAttention = (entity: TaskLinkedEntity): boolean =>
  entity.status?.tone === "attention" || entity.status?.tone === "bad";

/**
 * Returns the entities Active work promotes, from `entities` in link order,
 * at most `PROMOTED_ENTITIES`:
 *
 * 1. each one whose repository head is a checkout's remote and branch;
 * 2. each other one whose status tone is `attention` or `bad`;
 * 3. only when rule 1 matched nothing, up to `FALLBACK_ENTITIES` more:
 *    `pace: "fast"` first, then `lasting` ascending (none last), then link
 *    order.
 */
export const promoteEntities = (
  entities: readonly TaskLinkedEntity[],
  workspace: CardWorkspace | undefined,
  resources: readonly Resource[],
): readonly TaskLinkedEntity[] => {
  const onBranch = entities.filter((entity) => isOnWorkspaceBranch(entity, workspace, resources));
  const attention = entities.filter(
    (entity) => !onBranch.includes(entity) && needsAttention(entity),
  );
  const fallback =
    onBranch.length > 0
      ? []
      : entities
          .filter((entity) => !attention.includes(entity))
          .toSorted(
            (a, b) =>
              Number(b.pace === "fast") - Number(a.pace === "fast") ||
              (a.lasting ?? Infinity) - (b.lasting ?? Infinity),
          )
          .slice(0, FALLBACK_ENTITIES);
  return [...onBranch, ...attention, ...fallback].slice(0, PROMOTED_ENTITIES);
};

/**
 * Compares two sessions of the work by how recently they were active, the
 * most recent first: what waits on the user, then what works (each newest
 * session first), then every one at rest by when it came to rest. Ties break
 * by id. A row moves only when its session changes state, never per token.
 */
const compareSiblingActivity = (a: CardSession, b: CardSession): number => {
  const tier = (session: CardSession): number => {
    const state = decideSiblingState(session);
    return state === "waiting" ? 0 : state === "working" ? 1 : 2;
  };
  const moment = (session: CardSession): number =>
    Date.parse(session.restedAt ?? session.createdAt);
  return tier(a) - tier(b) || moment(b) - moment(a) || compareIds(a.id, b.id);
};

/**
 * Returns what a session is doing, as its row orders and says it. A session
 * whose own agent is idle still works while a background subagent runs.
 */
const decideSiblingState = (
  session: Pick<CardSession, "asks" | "status" | "subagentCounts">,
): SiblingCardRow["state"] =>
  session.asks !== null
    ? "waiting"
    : session.status === "queued" || session.status === "starting" || session.status === "busy"
      ? "working"
      : session.subagentCounts.running > 0
        ? "working"
        : "resting";

/** The fields that tell which work a session belongs to. */
type WorkOf = Pick<CardSession, "id" | "taskId" | "workspaceId">;

/**
 * Checks whether `other` is another session of the work of `session`: of its
 * Task when it has one, else of its workspace. A thread with neither has no
 * other session.
 */
const isOtherOfWork = (
  session: WorkOf,
  other: Pick<Session, "id" | "workspaceId"> & { readonly taskId?: string | undefined },
): boolean =>
  other.id !== session.id &&
  (session.taskId !== undefined
    ? other.taskId === session.taskId
    : session.workspaceId !== null && other.workspaceId === session.workspaceId);

/**
 * Returns the card's fields of the other sessions of the work of `session`
 * (`pickCardSession`), never an archived one. A selector built on it returns
 * an equal value while no session of the work changes a field the card
 * draws, so a push about another work's session, or about usage, draws
 * nothing.
 */
export const selectWorkSessions = (
  sessions: readonly Session[],
  session: WorkOf,
): readonly CardSession[] =>
  sessions
    .filter((each) => each.archived === undefined && isOtherOfWork(session, each))
    .map(pickCardSession);

/** Returns the fields of `workspace` the card draws (`CardWorkspace`). */
export const pickCardWorkspace = (workspace: Workspace): CardWorkspace => ({
  id: workspace.id,
  runnerId: workspace.runnerId,
  checkouts: workspace.checkouts.map(({ checkoutId, resourceId, branch, changeTotals }) => ({
    checkoutId,
    resourceId,
    branch,
    changeTotals,
  })),
});

/** Returns the sessions of the thread's work, its own first, never an archived one. */
const listWorkSessions = (
  session: CardSession,
  sessions: readonly CardSession[],
): readonly CardSession[] => [
  session,
  ...sessions.filter((each) => !each.archived && isOtherOfWork(session, each)),
];

/** Builds the agents group, or undefined when the work has no other thread and the thread no subagent. */
const buildAgents = (
  session: CardSession,
  sessions: readonly CardSession[],
  waitingComments: readonly CardWaitingComment[],
  settings: ThreadCardSettings,
): AgentsGroup | undefined => {
  const work = listWorkSessions(session, sessions);
  const labels = labelWorkspaceSessions(work);
  const siblings = work
    .slice(1)
    .toSorted(compareSiblingActivity)
    .map((each): SiblingCardRow => {
      const label = labels.get(each.id) ?? each.title;
      const name = each.kind === "thread" ? each.title : label;
      return {
        kind: "sibling",
        sessionId: each.id,
        name,
        roleLabel: each.kind === "thread" && label !== name ? label : undefined,
        providerAccountId: each.providerAccountId,
        harnessId: each.harnessId,
        model: each.model,
        restedAt: each.restedAt,
        state: decideSiblingState(each),
        asks: each.asks,
        question: each.question,
        subagentAsks: each.subagentAsks,
        subagentCounts: each.subagentCounts,
        findings: waitingComments.filter((comment) => comment.createdBy === `session:${each.id}`)
          .length,
      };
    });
  const { total, running } = session.subagentCounts;
  const subagents: SubagentsCardRow | undefined =
    total === 0
      ? undefined
      : {
          kind: "subagents",
          sessionId: session.id,
          providerAccountId: session.providerAccountId,
          harnessId: session.harnessId,
          model: session.model,
          subagentAsks: session.subagentAsks,
          total,
          running,
          startsUnfolded: settings.subagents,
        };
  if (siblings.length === 0 && subagents === undefined) return undefined;
  return { siblings, subagents };
};

/** A list split into the rows shown and the rows behind a folded row. */
interface Split<T> {
  /** The items shown. */
  readonly shown: readonly T[];
  /** The items past those. */
  readonly folded: readonly T[];
}

/** The threads of an order, split into the rows the card shows and the ones behind its folded row. */
interface SplitSiblings extends Split<SiblingCardRow> {
  /** The folded row's label, "3 at rest" when every folded thread rests and "3 more" otherwise; undefined with none folded. */
  readonly foldedLabel: string | undefined;
}

/**
 * Returns `items`, in the order given, split into the first `limit` and the
 * rest. With `held`, the split as it was, only its keys count:
 *
 * - a held item that has a live item of its key stays in its list, in its
 *   place, and one with none leaves a gap, so no folded item moves up into
 *   the shown rows;
 * - an item that was not held comes last: in the folded list when anything
 *   is folded, and otherwise in the shown one while it has fewer than
 *   `limit`, so a list never shows more than `limit`.
 *
 * It keeps a list still, and focus inside the folded part where it is,
 * while the user's hand is on it.
 */
const splitList = <T>(
  items: readonly T[],
  readKey: (item: T) => string,
  limit: number,
  held?: Split<T>,
): Split<T> => {
  if (held === undefined) return { shown: items.slice(0, limit), folded: items.slice(limit) };
  const byKey = new Map(items.map((item) => [readKey(item), item]));
  const live = (split: readonly T[]): T[] =>
    split.flatMap((item) => {
      const current = byKey.get(readKey(item));
      return current === undefined ? [] : [current];
    });
  const shown = live(held.shown);
  const folded = live(held.folded);
  const heldKeys = new Set([...held.shown, ...held.folded].map(readKey));
  for (const item of items) {
    if (heldKeys.has(readKey(item))) continue;
    if (folded.length === 0 && shown.length < limit) shown.push(item);
    else folded.push(item);
  }
  return { shown, folded };
};

/**
 * Splits `siblings`, in the order the card shows them, into its rows and its
 * folded ones. `held` is the split to keep (`splitList`).
 */
export const splitSiblings = (
  siblings: readonly SiblingCardRow[],
  held?: Split<SiblingCardRow>,
): SplitSiblings => {
  const { shown, folded } = splitList(siblings, (row) => row.sessionId, SIBLING_ROWS, held);
  return {
    shown,
    folded,
    foldedLabel:
      folded.length === 0
        ? undefined
        : `${String(folded.length)} ${folded.every((each) => each.state === "resting") ? "at rest" : "more"}`,
  };
};

/**
 * Builds the card of the thread `inputs.session` (see the module's comment
 * for its rules and spec 17 §Change views for its groups):
 *
 * - Where: the runner, then one row per checkout; left out without a workspace.
 * - Active work: the Changes per checkout, then the promoted entities
 *   (`promoteEntities`).
 * - Linked: the Task and every entity not promoted; left out when
 *   `hideLinked` is on, and when there is nothing to fold.
 * - Agents: the work's other threads, most recently active first, then the thread's subagents.
 *
 * `hiddenKinds` hides its kinds from Active work and Linked alike.
 */
export const buildThreadCard = (
  inputs: ThreadCardInputs,
  settings: ThreadCardSettings,
): ThreadCard => {
  const { session, workspace, runner, resources, task } = inputs;
  const checkouts = workspace?.checkouts ?? [];
  const nameRepo = (resourceId: string): string | undefined =>
    checkouts.length < 2
      ? undefined
      : formatRepoName(resources.find((resource) => resource.id === resourceId));

  const where: (RunnerCardRow | CheckoutCardRow)[] = [];
  const active: (ChangesCardRow | EntityCardRow)[] = [];
  if (workspace !== undefined) {
    where.push({
      kind: "runner",
      workspaceId: workspace.id,
      name: runner?.name ?? "Unknown machine",
      known: runner !== undefined,
      offline: runner !== undefined && runner.connectivity !== "online",
    });
    for (const checkout of checkouts) {
      const repoName = nameRepo(checkout.resourceId);
      const totals = checkout.changeTotals;
      where.push({
        kind: "checkout",
        workspaceId: workspace.id,
        checkoutId: checkout.checkoutId,
        branch: checkout.branch,
        repoName,
        unpushed: totals?.unpushed ?? 0,
      });
      active.push({
        kind: "changes",
        workspaceId: workspace.id,
        checkoutId: checkout.checkoutId,
        repoName,
        totals:
          totals === null || totals.files === 0
            ? undefined
            : { additions: totals.additions, deletions: totals.deletions, files: totals.files },
        waiting: inputs.waitingComments.filter(
          (comment) => comment.checkoutId === checkout.checkoutId,
        ).length,
      });
    }
  }

  const hidden = new Set(settings.hiddenKinds);
  const shown = inputs.entities.filter((entity) => !hidden.has(entity.kind));
  const promoted = promoteEntities(shown, workspace, resources);
  for (const entity of promoted) active.push({ kind: "entity", entity });

  const rest = shown.filter((entity) => !promoted.includes(entity));
  const taskRow: TaskCardRow | undefined =
    task === undefined
      ? undefined
      : { kind: "task", taskId: task.id, title: task.title, stage: nameTaskStage(task.stage) };
  const linkedCount = (taskRow === undefined ? 0 : 1) + rest.length;
  const linked: LinkedGroup | undefined =
    settings.hideLinked || linkedCount === 0
      ? undefined
      : {
          task: taskRow,
          entities: rest.slice(0, LINKED_ROWS).map((entity) => ({ kind: "entity", entity })),
          more: Math.max(0, rest.length - LINKED_ROWS),
          count: linkedCount,
        };

  const agents = buildAgents(session, inputs.sessions, inputs.waitingComments, settings);
  return {
    where,
    active,
    linked,
    agents,
    promoted,
    isEmpty:
      where.length === 0 && active.length === 0 && linked === undefined && agents === undefined,
  };
};

/** Returns "1 subagent" or "N subagents". */
const countSubagents = (count: number): string =>
  `${String(count)} ${count === 1 ? "subagent" : "subagents"}`;

/** Returns "N lines" for a count of lines. */
const countLines = (count: number): string => `${String(count)} ${count === 1 ? "line" : "lines"}`;

/**
 * Returns what an entity's row ends with: its status when that is not the
 * kind's normal one, in the status's tone, and "last known" when Hercule
 * cannot read the entity now, so a stale state never passes for a fresh one.
 */
const signalEntity = (entity: TaskLinkedEntity): CardSignal | undefined => {
  const status =
    entity.status !== undefined && entity.status.norm !== true ? entity.status : undefined;
  const lastKnown = entity.access !== "ok";
  if (status === undefined && !lastKnown) return undefined;
  const text = [status?.label, lastKnown ? "last known" : undefined]
    .filter((part) => part !== undefined)
    .join(" · ");
  const tone = status?.tone === "bad" ? "fail" : status?.tone === "attention" ? "need" : "quiet";
  return { text, tone };
};

/** Returns what a row ends with, only when its state is not the normal one. */
export const signalCardRow = (row: ThreadCardRow): CardSignal | undefined => {
  switch (row.kind) {
    case "runner":
      return row.offline ? { text: "offline", tone: "fail" } : undefined;
    case "checkout":
      return row.unpushed > 0
        ? { text: `${String(row.unpushed)} to push`, tone: "need" }
        : undefined;
    case "changes":
    case "task":
      return undefined;
    case "entity":
      return signalEntity(row.entity);
    case "sibling":
      return row.state === "waiting"
        ? { text: row.asks === "question" ? "Question" : "Approval", tone: "need" }
        : row.state === "working"
          ? { text: "working", tone: "live" }
          : undefined;
    case "subagents":
      return row.running > 0
        ? { text: `${String(row.running)} working`, tone: "quiet" }
        : undefined;
  }
};

/** What either kind of agent row draws: a Thread of the work or a subagent. */
export interface AgentLine {
  readonly kind: "thread" | "subagent";
  /** A Thread's title, or the subagent's name (`nameSubagent`). */
  readonly name: string;
  /** A Thread's role label, or the agent type of a subagent named by its description; undefined when the name already is it. */
  readonly roleLabel: string | undefined;
  /** What its end says: a question or approval (need), working (live), failed (fail), stopped (quiet); undefined at rest. */
  readonly signal: CardSignal | undefined;
  /** When it came to rest, for an age at the end when there is no signal. */
  readonly restedAt: string | undefined;
  /** What it runs on. A subagent has its session's account and harness; its model is its own and never falls back to the session's. */
  readonly runsOn: {
    readonly providerAccountId: string;
    readonly harnessId: string;
    readonly model: string | undefined;
  };
  /** A running subagent's activity, an ended one's result, or what a waiting Thread asks; undefined for a Thread that asks nothing. */
  readonly summary: string | undefined;
  /** Whether the row draws the mark of its model's maker: a Thread always, a subagent only when its model differs from its thread's (an unknown model counts as the same). */
  readonly drawsMark: boolean;
}

/** Returns the line of another Thread of the work. */
export const buildSiblingLine = (row: SiblingCardRow): AgentLine => ({
  kind: "thread",
  name: row.name,
  roleLabel: row.roleLabel,
  signal: signalCardRow(row),
  restedAt: row.restedAt,
  runsOn: { providerAccountId: row.providerAccountId, harnessId: row.harnessId, model: row.model },
  summary: row.state === "waiting" ? (row.question ?? undefined) : undefined,
  drawsMark: true,
});

/**
 * Returns the line of `subagent`, which runs on the account and harness of
 * its session `parent`, and draws its own mark only when it runs another model. A running subagent that has an open Request of
 * `parent`'s ends with "Question" or "Approval" instead of working.
 */
export const buildSubagentLine = (
  subagent: Subagent,
  parent: Pick<CardSession, "providerAccountId" | "harnessId" | "model" | "subagentAsks">,
): AgentLine => {
  const name = nameSubagent(subagent);
  const running = subagent.status === "running";
  const asks = parent.subagentAsks.find((each) => each.subagentId === subagent.id)?.asks;
  return {
    kind: "subagent",
    name,
    roleLabel: subagent.agentType === name ? undefined : subagent.agentType,
    signal: running
      ? asks === undefined
        ? { text: "working", tone: "live" }
        : { text: asks === "question" ? "Question" : "Approval", tone: "need" }
      : subagent.status === "failed"
        ? { text: "failed", tone: "fail" }
        : subagent.status === "stopped"
          ? { text: "stopped", tone: "quiet" }
          : undefined,
    restedAt: subagent.endedAt,
    runsOn: {
      providerAccountId: parent.providerAccountId,
      harnessId: parent.harnessId,
      model: subagent.model,
    },
    summary: running ? subagent.activity : subagent.result,
    drawsMark: subagent.model !== undefined && subagent.model !== parent.model,
  };
};

/** Returns a sentence with the name and role label of `line`, and what it is doing, did or does (`summary`). */
const describeAgentState = (line: AgentLine): string => {
  const role = line.roleLabel === undefined ? "" : ` (${line.roleLabel})`;
  const summary = line.summary === undefined ? "" : `: ${line.summary}`;
  const doing =
    line.signal?.tone === "need"
      ? `waits on you (${line.signal.text.toLowerCase()})${summary}`
      : line.signal?.tone === "live"
        ? `is working${summary}`
        : line.signal?.tone === "fail"
          ? `failed${summary}`
          : line.signal?.tone === "quiet"
            ? `was stopped${summary}`
            : line.kind === "thread"
              ? "is at rest"
              : `finished${summary}`;
  // A summary that ends a sentence of its own, such as a question, takes no full stop.
  return `${line.name}${role} ${doing}${/[.?!]$/.test(doing) ? "" : "."}`;
};

/**
 * Returns a sentence or two for an agent row's tooltip: its name and role
 * label, what it is doing, what it did or does (`summary`), and the model it
 * runs on. `modelName` is the model's display name; without it the line's raw
 * model id is used, and without that no model is named.
 */
export const describeAgentLine = (line: AgentLine, modelName: string | undefined): string => {
  const model = modelName ?? line.runsOn.model;
  return `${describeAgentState(line)}${model === undefined ? "" : ` Runs ${model}.`}`;
};

/** What an agent's hover card says of where it stands (#1458). */
export interface AgentCardState {
  /** Its state in words: "Working", "Asks a question", "Asks for approval", "Failed", "Stopped", "Finished" or "At rest". */
  readonly words: string;
  /** The colour of its pip: the row's signal tone, or "rest" at rest. */
  readonly tone: CardSignal["tone"] | "rest";
  /** What a subagent's `summary` is: what it is doing now, or its result. Undefined without one, and for a Thread, whose summary is the question its words already announce. */
  readonly summaryLabel: "Now" | "Result" | undefined;
}

/**
 * Returns what the hover card of `line` says of its state: the state in
 * words, the tone of its pip, and what its summary is. The card draws the
 * age since it came to rest beside the words, and the summary under them.
 */
export const describeAgentCardState = (line: AgentLine): AgentCardState => {
  const tone = line.signal?.tone ?? "rest";
  const words =
    tone === "need"
      ? line.signal?.text === "Question"
        ? "Asks a question"
        : "Asks for approval"
      : tone === "live"
        ? "Working"
        : tone === "fail"
          ? "Failed"
          : tone === "quiet"
            ? "Stopped"
            : line.kind === "thread"
              ? "At rest"
              : "Finished";
  const summaryLabel =
    line.summary === undefined || line.kind === "thread"
      ? undefined
      : line.signal?.tone === "live" || line.signal?.tone === "need"
        ? "Now"
        : "Result";
  return { words, tone, summaryLabel };
};

/**
 * Returns what else the hover card of another thread's row says, one fact a
 * line: its subagents, and the Review Comments of its that wait on the user.
 */
export const listSiblingFacts = (row: SiblingCardRow): readonly string[] => [
  ...(row.subagentCounts.total === 0 ? [] : [describeSubagents(row.subagentCounts)]),
  ...(row.findings === 0 ? [] : [countWaiting(row.findings)]),
];

/** Returns `subagentCounts` in words, such as "4 subagents, 2 working". */
const describeSubagents = ({ total, running }: Session["subagentCounts"]): string =>
  `${countSubagents(total)}, ${running === 0 ? "none working" : `${String(running)} working`}`;

/** Returns what Hercule knows of an entity it cannot read now. */
const describeAccess = (access: TaskLinkedEntity["access"]): string =>
  access === "deleted"
    ? " It was deleted: this is how it last looked."
    : access === "inaccessible"
      ? " Hercule cannot read it now: this is how it last looked."
      : "";

/** Returns how many Review Comments wait on the user, such as "2 review comments wait on you". */
const countWaiting = (count: number): string =>
  `${String(count)} review ${count === 1 ? "comment waits" : "comments wait"} on you`;

/** Returns how many Review Comments wait on the user, as the end of a row's story; nothing for none. */
const describeWaiting = (count: number): string => (count === 0 ? "" : ` ${countWaiting(count)}.`);

/**
 * Returns the tooltip of another thread's row: what it is doing, its
 * subagents, the Review Comments of its that wait on the user, and the model
 * it runs on. `modelName` is the model's display name; without it no model
 * is named, because a thread's raw model id means little to the reader.
 */
export const describeSiblingRow = (row: SiblingCardRow, modelName: string | undefined): string => {
  const subagents =
    row.subagentCounts.total === 0 ? "" : ` ${describeSubagents(row.subagentCounts)}.`;
  const model = modelName === undefined ? "" : ` Runs ${modelName}.`;
  return `${describeAgentState(buildSiblingLine(row))}${subagents}${describeWaiting(row.findings)}${model}`;
};

/** Returns the whole story of a row, for its tooltip and accessible description. */
export const describeCardRow = (row: ThreadCardRow): string => {
  switch (row.kind) {
    case "runner":
      return row.known
        ? `This thread works on ${row.name}, which is ${row.offline ? "offline" : "online"}.`
        : "This thread works on a machine Hercule has no record of, so whether it is online is not known.";
    case "checkout": {
      const where = row.repoName === undefined ? "" : ` in ${row.repoName}`;
      const branch =
        row.branch === null
          ? `No branch is known${where} yet.`
          : `On branch ${row.branch}${where}.`;
      return row.unpushed > 0
        ? `${branch} ${String(row.unpushed)} ${row.unpushed === 1 ? "commit" : "commits"} not pushed yet.`
        : branch;
    }
    case "changes": {
      const of = row.repoName === undefined ? "" : ` in ${row.repoName}`;
      const changed =
        row.totals === undefined
          ? `No changes known${of}.`
          : `${String(row.totals.files)} ${row.totals.files === 1 ? "file" : "files"} changed${of}: ${countLines(row.totals.additions)} added, ${countLines(row.totals.deletions)} removed.`;
      return `${changed}${describeWaiting(row.waiting)}`;
    }
    case "entity": {
      const { entity } = row;
      const status = entity.status === undefined ? "" : ` ${entity.status.label}.`;
      return `${entity.noun} ${entity.identifier}: ${entity.title}.${status}${describeAccess(entity.access)}`;
    }
    case "task":
      return `Task: ${row.title}. ${row.stage}.`;
    case "sibling":
      return describeSiblingRow(row, undefined);
    case "subagents":
      return `This thread has ${describeSubagents({ total: row.total, running: row.running })}.`;
  }
};

/** One subagent row of an unfolded agent: the subagent and how many steps deep it is. */
export interface NestedSubagent {
  readonly subagent: Subagent;
  readonly depth: number;
}

/**
 * Returns the thread's own subagents in the order of their rows: each one
 * followed by the ones it started, one step further in. Siblings go most
 * recently active first; with `held` (the ids in the order they showed), the
 * held siblings come first in that order and a new one comes after them, so
 * it stays under its own parent.
 */
export const nestSubagents = (
  subagents: readonly Subagent[],
  held?: readonly string[],
): readonly NestedSubagent[] => {
  const heldAt = new Map(held?.map((id, index) => [id, index]));
  const compare = (a: Subagent, b: Subagent): number => {
    const aAt = heldAt.get(a.id);
    const bAt = heldAt.get(b.id);
    if (aAt !== undefined && bAt !== undefined) return aAt - bAt;
    if (aAt !== undefined || bAt !== undefined) return aAt === undefined ? 1 : -1;
    return compareSubagentActivity(a, b);
  };
  const walk = (nodes: readonly SubagentNode[], depth: number): readonly NestedSubagent[] =>
    nodes.flatMap((node) => [
      { subagent: node.subagent, depth },
      ...walk(node.children, depth + 1),
    ]);
  return walk(buildSubagentTree(subagents, compare), 0);
};

/**
 * Returns the rows another thread's subagents unfold into: at most
 * `SIBLING_SUBAGENT_ROWS` shown, the most recently active first (running
 * ones, then ended ones), and the rest as `folded`, which the row counts as
 * "and N more". `held` is the split to keep (`splitList`).
 */
export const listSiblingSubagents = (
  subagents: readonly Subagent[],
  held?: Split<Subagent>,
): Split<Subagent> =>
  splitList(
    subagents.toSorted(compareSubagentActivity),
    (subagent) => subagent.id,
    SIBLING_SUBAGENT_ROWS,
    held,
  );

/** One entity kind a plugin declares, as Settings › Thread card lists it. */
export interface CardKindChoice {
  /** The qualified kind, such as `github/pull-request`. */
  readonly kind: string;
  /** Its name in the plural, capitalised, such as "Pull requests". */
  readonly label: string;
  /** Its name in the plural, as written in a sentence, such as "pull requests". */
  readonly plural: string;
}

/** The kinds one plugin declares that a card can draw. */
export interface CardKindOwner {
  readonly pluginId: string;
  readonly name: string;
  readonly kinds: readonly CardKindChoice[];
}

/**
 * Returns the owners Settings › Thread card lists, in the plugins' order:
 * each active plugin with one choice per entity kind it declares that a card
 * can draw. A place kind (`pace: "context"`), such as a repository, is never
 * linked to a Task as work, so the card never draws it and it has no switch.
 */
export const listCardKindOwners = (
  plugins: readonly Pick<PluginDetail, "id" | "displayName" | "status" | "entityKinds">[],
): readonly CardKindOwner[] =>
  plugins
    .filter((plugin) => plugin.status._tag === "active")
    .map((plugin) => ({
      pluginId: plugin.id,
      name: plugin.displayName,
      kinds: plugin.entityKinds
        .filter((kind) => kind.pace !== "context")
        .map((kind) => {
          const plural = kind.plural ?? `${kind.noun}s`;
          return {
            kind: kind.word,
            label: `${plural.charAt(0).toUpperCase()}${plural.slice(1)}`,
            plural,
          };
        }),
    }))
    .filter((owner) => owner.kinds.length > 0);

/** Returns `hiddenKinds` with `kind` shown (taken out) or hidden (added once). */
export const changeHiddenKinds = (
  hiddenKinds: readonly string[],
  kind: string,
  shown: boolean,
): readonly string[] => {
  const without = hiddenKinds.filter((each) => each !== kind);
  return shown ? without : [...without, kind];
};

/**
 * Checks whether `url` is a web address, `http:` or `https:`, which a row may
 * open in the browser. An entity's url comes from a plugin, so anything else
 * is never opened.
 */
export const isWebUrl = (url: string): boolean => {
  try {
    const { protocol } = new URL(url);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
};
