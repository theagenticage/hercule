/**
 * The records the Thread Card specimen seeds its query cache with: the Fix
 * thread of thread-fixture.ts on a Task, "EU cards fail 3-D Secure at
 * checkout", with what the Task links, the Change Totals of its branch, the
 * work's other threads and its own subagents, and two findings the review
 * thread wrote, which wait on the user. The world is the change views prototype's (branch
 * `prototype/change-views`, Variant A).
 */
import {
  GITHUB_CONNECTION_TYPE,
  type Connection,
  type PluginDetail,
  type Resource,
  type ReviewComment,
  type Session,
  type Task,
  type TaskLinkedEntity,
} from "@hercule/contract";
import { buildRepo } from "@hercule/client-core/threads/testing";
import { buildPlugin, GITHUB_PLUGIN, LINEAR_PLUGIN, SENTRY_MARK } from "./plugins-fixture";
import { REVIEW_COMMENTS } from "./review-fixture";
import type { SidebarRecords, ThreadScreenRecords } from "./shell-page";
import {
  buildSpecimenProviderAccount,
  buildSpecimenSession,
  CLAUDE_OPUS,
  CLAUDE_SONNET,
  GPT,
  SPECIMEN_NOW,
  type SpecimenModel,
} from "./sidebar-fixture";
import {
  FIX_SESSION,
  FIX_THREAD_WITH_SUBAGENTS,
  FIX_WORKSPACE,
  THREAD_PAGE_RECORDS,
} from "./thread-fixture";

/** The Task the Fix thread works on. */
const TASK_ID = "01a0ec64-7b00-7000-8000-000000000001";

/**
 * The user's work GitHub Connection, which the webshop repository
 * designates, so a Review Comment on its pull request is posted as it, not as
 * the user's default account (`PERSONAL_ACCOUNT`): its card offers "Post to
 * GitHub as @rogier-acme".
 */
const REVIEW_ACCOUNT: Connection = {
  id: "01a0ec64-7b00-7000-8000-000000000002",
  type: GITHUB_CONNECTION_TYPE,
  label: "acme work",
  displayName: "rogier-acme",
  status: "connected",
  labels: [],
  config: {},
  feedIntervals: {},
  credentials: [],
  createdAt: new Date(SPECIMEN_NOW - 24 * 60 * 60_000).toISOString(),
  updatedAt: new Date(SPECIMEN_NOW - 24 * 60 * 60_000).toISOString(),
};

/** The user's personal GitHub Connection, their default GitHub account. */
const PERSONAL_ACCOUNT: Connection = {
  ...REVIEW_ACCOUNT,
  id: "01a0ec64-7b00-7000-8000-000000000003",
  label: "personal",
  displayName: "rogier",
};

const AT = new Date(SPECIMEN_NOW - 2 * 60 * 60_000).toISOString();

const CARD_TASK: Task = {
  id: TASK_ID,
  title: "EU cards fail 3-D Secure at checkout",
  description: "",
  leadSessionId: FIX_SESSION.id,
  status: "open",
  stage: "building",
  priority: "high",
  labels: [],
  projectId: "p-webshop",
  provenance: [],
  createdAt: AT,
  updatedAt: AT,
  statusChangedAt: AT,
  stageChangedAt: AT,
};

/** webshop's repo, whose canonical remote the pull request's head is on. */
const WEBSHOP_REPO: Resource = {
  ...buildRepo("r-webshop", "https://github.com/acme/webshop", "github.com/acme/webshop", [
    "p-webshop",
  ]),
  connectionId: REVIEW_ACCOUNT.id,
};

/** Returns a linked entity with the fields every one of the fixture's shares. */
const buildLinked = (
  over: Pick<TaskLinkedEntity, "id" | "kind" | "noun" | "identifier" | "title"> &
    Partial<TaskLinkedEntity>,
): TaskLinkedEntity => ({
  // A qualified kind (`github/pull-request`) becomes a valid external ref (`github:pull-request:#1291`).
  ref: `${over.kind.replace("/", ":")}:${over.identifier}`,
  url: `https://example.com/${over.identifier}`,
  facts: [],
  pace: "slow",
  access: "ok",
  hasChangeReview: false,
  ...over,
});

/**
 * What the Task links, in link order: the pull request on the Fix thread's
 * branch, waiting on changes; a Sentry error that regressed; the Linear
 * issue; the GitHub issue it came from; and an earlier pull request, merged.
 */
const CARD_ENTITIES: readonly TaskLinkedEntity[] = [
  buildLinked({
    id: "01a0ec64-7c00-7000-8000-000000000001",
    kind: "linear/issue",
    noun: "Issue",
    identifier: "SHOP-142",
    title: "EU cards fail 3-D Secure",
    status: { shape: "half", tone: "active", label: "In progress", norm: true },
    lasting: 2,
  }),
  buildLinked({
    id: "01a0ec64-7c00-7000-8000-000000000002",
    kind: "github/pull-request",
    noun: "Pull request",
    identifier: "#1291",
    title: "Fix 3-D Secure for EU cards",
    status: { shape: "alert", tone: "attention", label: "Changes requested" },
    repository: {
      target: { remote: "github.com/acme/webshop" },
      head: { remote: "github.com/acme/webshop", branch: "fix/3ds-eu-cards" },
    },
    hasChangeReview: true,
  }),
  buildLinked({
    id: "01a0ec64-7c00-7000-8000-000000000003",
    kind: "sentry/issue",
    noun: "Error",
    identifier: "WEBSHOP-9F2",
    title: "PaymentError: card_declined",
    status: { shape: "cross", tone: "bad", label: "Regressed" },
    pace: "fast",
  }),
  buildLinked({
    id: "01a0ec64-7c00-7000-8000-000000000004",
    kind: "github/issue",
    noun: "Issue",
    identifier: "#1289",
    title: "regression: card declined",
    status: { shape: "ring", tone: "active", label: "Open", norm: true },
  }),
  buildLinked({
    id: "01a0ec64-7c00-7000-8000-000000000005",
    kind: "github/pull-request",
    noun: "Pull request",
    identifier: "#1288",
    title: "Log 3-D Secure challenges",
    status: { shape: "check", tone: "good", label: "Merged" },
    access: "inaccessible",
    hasChangeReview: true,
  }),
];

/**
 * The Fix thread on the Task, with the four subagents of
 * `FIX_THREAD_WITH_SUBAGENTS`, three of them working, so the card's row and
 * the tally pill count the same subagents.
 */
const CARD_SESSION: Session = {
  ...FIX_SESSION,
  taskId: TASK_ID,
  subagentCounts: { total: 4, running: 3 },
};

/** The review thread, which asks the user a question and wrote two findings. */
const REVIEW_THREAD_ID = "s-review";

/** The two findings the review thread wrote on the Fix thread's changes, which wait on the user. */
const CARD_COMMENTS: readonly ReviewComment[] = [
  { ...REVIEW_COMMENTS[0]!, createdBy: `session:${REVIEW_THREAD_ID}` },
  {
    ...REVIEW_COMMENTS[0]!,
    id: "01a23c00-0000-7000-8000-000000000006",
    body: "The stylesheet's new edge colour has no dark value.",
    createdBy: `session:${REVIEW_THREAD_ID}`,
  },
];

/** A Gemini model in Antigravity, on a Google account only the card's records hold. */
const GEMINI: SpecimenModel = {
  providerAccountId: "a-google",
  harnessId: "antigravity/antigravity",
  slug: "gemini-3-pro",
  name: "Gemini 3 Pro",
  imageInput: { maxBytes: null },
  options: [],
};

/**
 * The other threads of the work: one asks the user a question, one works
 * with a title too long for two lines, one rests with its subagents, and one
 * with a short title rests with its role beside it.
 */
const OTHER_THREADS: readonly Session[] = [
  buildSpecimenSession({
    id: REVIEW_THREAD_ID,
    title: "Review the 3-D Secure fix",
    role: "review",
    projectId: "p-webshop",
    taskId: TASK_ID,
    minutesAgo: 6,
    model: CLAUDE_SONNET,
    openRequests: [
      {
        requestId: "rq-review",
        itemId: "it-review",
        kind: "question",
        detail: {
          questions: [
            {
              question: "Check the UK cards too?",
              header: "Question",
              options: [{ label: "Yes" }, { label: "No" }],
              multiSelect: false,
            },
          ],
        },
      },
    ],
  }),
  buildSpecimenSession({
    id: "s-docs",
    title: "Write the 3-D Secure notes",
    role: "docs",
    projectId: "p-webshop",
    taskId: TASK_ID,
    minutesAgo: 30,
    model: CLAUDE_OPUS,
    subagentCounts: { total: 2, running: 0 },
  }),
  buildSpecimenSession({
    id: "s-keys",
    title:
      "Move the Stripe keys to the new config and drop the old environment variables from every deploy script",
    role: "config",
    projectId: "p-webshop",
    taskId: TASK_ID,
    status: "busy",
    minutesAgo: 3,
    model: GPT,
  }),
  buildSpecimenSession({
    id: "s-trace",
    title: "Trace the webhooks",
    role: "checkout",
    projectId: "p-webshop",
    taskId: TASK_ID,
    minutesAgo: 45,
    model: GEMINI,
  }),
];

/** The sidebar's records, with the Fix thread on the Task, its branch's Change Totals and webshop's repo. */
export const CARD_RECORDS: SidebarRecords = {
  ...THREAD_PAGE_RECORDS,
  threads: [
    ...THREAD_PAGE_RECORDS.threads.map((thread) =>
      thread.id === FIX_SESSION.id
        ? CARD_SESSION
        : thread.workspaceId === FIX_WORKSPACE.id
          ? { ...thread, taskId: TASK_ID }
          : thread,
    ),
    ...OTHER_THREADS,
  ],
  workspaces: [
    {
      ...FIX_WORKSPACE,
      checkouts: FIX_WORKSPACE.checkouts.map((checkout) => ({
        ...checkout,
        changeTotals: { files: 4, additions: 79, deletions: 5, unpushed: 2 },
      })),
    },
  ],
  resources: [WEBSHOP_REPO],
  accounts: [
    ...THREAD_PAGE_RECORDS.accounts,
    buildSpecimenProviderAccount(GEMINI.providerAccountId, "google/google", GEMINI.harnessId, [
      GEMINI,
    ]),
  ],
  connections: [REVIEW_ACCOUNT, PERSONAL_ACCOUNT],
  userSettings: { "github.defaultConnectionId": PERSONAL_ACCOUNT.id },
};

/**
 * The Fix thread on the Task, with everything it links. Its finished subagent
 * ran on Haiku, a model its catalog does not list, so its row draws its own
 * mark and names the model.
 */
export const CARD_THREAD: ThreadScreenRecords = {
  ...FIX_THREAD_WITH_SUBAGENTS,
  subagents: (FIX_THREAD_WITH_SUBAGENTS.subagents ?? []).map((subagent, index) =>
    index === 0 ? { ...subagent, model: "claude-haiku-4-5-20251001" } : subagent,
  ),
  session: CARD_SESSION,
  task: CARD_TASK,
  linkedEntities: CARD_ENTITIES,
  reviewComments: CARD_COMMENTS,
};

/** The Fix thread on the Task before anything is linked to it: no pull request yet. */
export const CARD_THREAD_NO_ENTITIES: ThreadScreenRecords = { ...CARD_THREAD, linkedEntities: [] };

/** Returns a kind of thing `pluginId` declares, named `noun`, with the fields every one shares. */
const buildKind = (
  pluginId: string,
  word: string,
  noun: string,
  pace: "fast" | "slow" | "context",
  plural?: string,
): PluginDetail["entityKinds"][number] => ({
  word: `${pluginId}/${word}`,
  noun,
  ...(plural === undefined ? {} : { plural }),
  refPrefix: `${pluginId}:${word}:`,
  pace,
  patience: 24,
  identifier: "#{number}",
  person: null,
  owner: null,
  status: null,
  facts: [],
  reasons: {},
});

/**
 * The plugins Settings > Thread card lists: GitHub's pull requests and
 * issues (its repositories are places, which a card never draws), Linear's
 * issues and projects, and Sentry's errors.
 */
export const CARD_PLUGINS: readonly PluginDetail[] = [
  {
    ...GITHUB_PLUGIN,
    entityKinds: [
      buildKind("github", "pull-request", "pull request", "slow"),
      buildKind("github", "issue", "issue", "slow"),
      buildKind("github", "repository", "repository", "context", "repositories"),
    ],
  },
  {
    ...LINEAR_PLUGIN,
    entityKinds: [
      buildKind("linear", "issue", "issue", "slow"),
      buildKind("linear", "project", "project", "slow"),
    ],
  },
  {
    ...buildPlugin("sentry", "Sentry", SENTRY_MARK),
    entityKinds: [buildKind("sentry", "issue", "error", "fast")],
  },
];
