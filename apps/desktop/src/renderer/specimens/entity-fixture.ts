/**
 * What the sources of the Fix thread's linked things answer, for the Entity
 * surface specimen and the Changes surface's pull request overlay (spec 17
 * §Change views), on the Thread Card's world (thread-card-fixture.ts):
 *
 * - pull request #1291, on the Fix thread's branch: its seven files, the
 *   branch's own diffs; its checks, one failed and one still running; its
 *   description; and four review threads, as GitHub reads them: one open on
 *   the 3-D Secure check, which the user already added to the next message,
 *   one open on two lines by a deleted account (`ghost`), one about a whole
 *   file, which cannot be quoted, one outdated on a line the branch has
 *   since changed, and one resolved; and two comments of the user's own, one
 *   ready to post to GitHub and one already posted;
 * - the Sentry error WEBSHOP-9F2: its stack, its counts and when it was
 *   first seen, or, for the rate-limited state, Sentry asking to wait.
 *
 * Each thread's `diffHunk` is cut from its file's patch as GitHub cuts it:
 * from the hunk's header to the commented line.
 */
import { formatReviewThreadBody } from "@hercule/client-core/changes";
import type {
  EntityBlocks,
  EntityChanges,
  FileDiff,
  ReviewComment,
  ReviewThread,
} from "@hercule/contract";
import { FIX_DIFFS } from "./changes-fixture";
import type { EntitySourceRecords, ThreadScreenRecords } from "./shell-page";
import { SPECIMEN_NOW } from "./sidebar-fixture";
import { CARD_THREAD } from "./thread-card-fixture";
import { FIX_SESSION } from "./thread-fixture";

/** Pull request #1291 and the Sentry error, as the card fixture links them. */
const PULL_REQUEST = CARD_THREAD.linkedEntities!.find((entity) => entity.identifier === "#1291")!;
const SENTRY_ERROR = CARD_THREAD.linkedEntities!.find(
  (entity) => entity.identifier === "WEBSHOP-9F2",
)!;

/** Returns the time `minutes` before the specimen's now, as the contract writes it. */
const minutesAgo = (minutes: number): string =>
  new Date(SPECIMEN_NOW - minutes * 60_000).toISOString();

/**
 * Returns the hunk of `path`'s patch that holds `line` on `side`, from its
 * header to that line, as GitHub gives a review comment's `diff_hunk`.
 */
const cutHunk = (path: string, side: "old" | "new", line: number): string => {
  const patch = FIX_DIFFS.find((diff) => diff.path === path)!.patch!;
  const lines = patch.split("\n");
  let start = -1;
  let oldLine = 0;
  let newLine = 0;
  for (const [index, text] of lines.entries()) {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(text);
    if (header !== null) {
      start = index;
      oldLine = Number(header[1]);
      newLine = Number(header[2]);
      continue;
    }
    if (start === -1) continue;
    const onOld = !text.startsWith("+");
    const onNew = !text.startsWith("-");
    if ((side === "old" ? onOld : onNew) && (side === "old" ? oldLine : newLine) === line) {
      return lines.slice(start, index + 1).join("\n");
    }
    if (onOld) oldLine += 1;
    if (onNew) newLine += 1;
  }
  throw new Error(`${path} has no line ${String(line)} on its ${side} side.`);
};

/** Returns a comment of a thread, written `minutes` ago by `name`. */
const remark = (name: string, body: string, minutes: number, id: number) => ({
  author: { name },
  body,
  createdAt: minutesAgo(minutes),
  url: `https://github.com/acme/webshop/pull/1291#discussion_r${String(id)}`,
});

/** The open thread on the 3-D Secure check, which the user added to the next message. */
const CHECK_THREAD: ReviewThread = {
  id: "PRRT_kwDOcheck",
  path: "src/checkout/payment.ts",
  side: "new",
  startLine: null,
  line: 22,
  originalLine: 22,
  resolved: false,
  outdated: false,
  diffHunk: cutHunk("src/checkout/payment.ts", "new", 22),
  comments: [
    remark(
      "marta-vos",
      "Should a declined 3-D Secure check show **its own error**, rather than the card's?\n\nSee `reportCheckoutError`.\n\n<!-- review-bot: 3ds -->",
      50,
      1,
    ),
    remark(
      "dev-sam",
      "Good point, the bank's message is clearer. Something like:\n```suggestion\n  if (needsThreeDSecure(result) && !result.declined) {\n```",
      44,
      2,
    ),
    remark("marta-vos", "Works for me.", 40, 8),
  ],
};

/** The open thread on the countries, by an account that was deleted since. */
const COUNTRIES_THREAD: ReviewThread = {
  id: "PRRT_kwDOcountries",
  path: "src/checkout/three-ds.ts",
  side: "new",
  startLine: 3,
  line: 4,
  originalLine: 4,
  resolved: false,
  outdated: false,
  diffHunk: cutHunk("src/checkout/three-ds.ts", "new", 4),
  comments: [remark("ghost", "Sweden and Poland need it too. Is this list from Stripe?", 38, 3)],
};

/** A thread on a line the branch has changed since, which GitHub marks outdated. */
const OUTDATED_THREAD: ReviewThread = {
  id: "PRRT_kwDOoutdated",
  path: "src/checkout/card-errors.ts",
  side: "new",
  startLine: null,
  line: null,
  originalLine: 5,
  resolved: false,
  outdated: true,
  diffHunk: [
    "@@ -3,3 +3,3 @@",
    " /** Shows `error` under the card field, in the shopper's language. */",
    " export function reportCheckoutError(error: StripeError): void {",
    '+  showFieldError("card", translate(error.code));',
  ].join("\n"),
  comments: [remark("marta-vos", "`translate` throws on an unknown code.", 70, 4)],
};

/** A thread about the whole module, which quotes no lines, so it can be read but not quoted. */
const WHOLE_FILE_THREAD: ReviewThread = {
  id: "PRRT_kwDOwhole",
  path: "src/checkout/three-ds.ts",
  side: "new",
  startLine: null,
  line: null,
  originalLine: null,
  resolved: false,
  outdated: false,
  diffHunk: "",
  comments: [remark("dev-sam", "Could this module live under payments/?", 30, 7)],
};

/** A resolved thread on the stylesheet, folded. */
const RESOLVED_THREAD: ReviewThread = {
  id: "PRRT_kwDOresolved",
  path: "src/styles/checkout.css",
  side: "new",
  startLine: null,
  line: 14,
  originalLine: 14,
  resolved: true,
  outdated: false,
  diffHunk: cutHunk("src/styles/checkout.css", "new", 14),
  comments: [
    remark("dev-sam", "Use the field edge token here.", 90, 5),
    remark("marta-vos", "Done.", 80, 6),
  ],
};

/** The pull request's threads, as GitHub answers them: the open ones, newest first, then the resolved. */
const PULL_REQUEST_THREADS: readonly ReviewThread[] = [
  WHOLE_FILE_THREAD,
  COUNTRIES_THREAD,
  CHECK_THREAD,
  OUTDATED_THREAD,
  RESOLVED_THREAD,
];

/** The pull request's files: the branch's, in one page. */
const PULL_REQUEST_FILES: readonly FileDiff[] = FIX_DIFFS.toSorted((a, b) =>
  a.path < b.path ? -1 : 1,
);

/** The commit the pull request's branch is at, which a comment posted to GitHub names. */
const PULL_REQUEST_HEAD = "9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d";

const PULL_REQUEST_CHANGES: EntityChanges = {
  base: "4f1c2a9e0b7d3c5a6e8f9b0a1c2d3e4f5a6b7c8d",
  head: PULL_REQUEST_HEAD,
  additions: PULL_REQUEST_FILES.reduce((sum, file) => sum + file.additions, 0),
  deletions: PULL_REQUEST_FILES.reduce((sum, file) => sum + file.deletions, 0),
  files: PULL_REQUEST_FILES,
  truncated: false,
};

/** What GitHub shows of the pull request: the change, the checks not passing, the description. */
const PULL_REQUEST_BLOCKS: EntityBlocks = {
  blocks: [
    {
      type: "change",
      from: "fix/3ds-eu-cards",
      to: "main",
      files: PULL_REQUEST_FILES.length,
      additions: PULL_REQUEST_CHANGES.additions,
      deletions: PULL_REQUEST_CHANGES.deletions,
      commits: 2,
      checks: { passed: 14, failed: 1, pending: 1 },
    },
    {
      type: "checks",
      rows: [
        {
          name: "e2e (chromium)",
          state: "failed",
          url: "https://github.com/acme/webshop/actions/runs/1",
          log: "✗ checkout › asks an EU card for 3-D Secure\n  Expected handleNextAction to be called once.",
        },
        { name: "deploy preview", state: "pending" },
      ],
      passed: 14,
      omitted: 0,
    },
    {
      type: "text",
      title: "Description",
      markdown:
        "Cards from the EU now go through the bank's 3-D Secure check before the payment is confirmed.\n\nCloses #1289.",
    },
  ],
};

/** What Sentry shows of the error: its stack, its counts and when it was first seen. */
const SENTRY_BLOCKS: EntityBlocks = {
  blocks: [
    {
      type: "fields",
      rows: [
        { label: "Events", value: "1,204 in 24 hours" },
        { label: "Users", value: "318" },
        { label: "First seen", value: "Release 4.12.0" },
      ],
    },
    {
      type: "code",
      title: "Stack",
      text: [
        "PaymentError: card_declined",
        "  at handlePaymentResult (src/checkout/payment.ts:12)",
        "  at confirmCheckout (src/checkout/payment.ts:21)",
      ].join("\n"),
    },
  ],
};

/** The user's comment quoting the check thread, in the next message: both tabs show it so. */
const QUOTED_CHECK: ReviewComment = {
  id: "01a23c00-0000-7000-8000-000000000101",
  sessionId: FIX_SESSION.id,
  anchor: {
    kind: "entityDiff",
    entityId: PULL_REQUEST.id,
    path: CHECK_THREAD.path,
    side: "new",
    startLine: 22,
    endLine: 22,
    excerpt: "  if (needsThreeDSecure(result)) {",
  },
  body: formatReviewThreadBody(CHECK_THREAD),
  origin: {
    entityId: PULL_REQUEST.id,
    entityRef: PULL_REQUEST.ref,
    externalThreadId: CHECK_THREAD.id,
    author: CHECK_THREAD.comments[0]!.author,
    url: CHECK_THREAD.comments[0]!.url,
  },
  state: "included",
  createdAt: minutesAgo(4),
  createdBy: "user",
  updatedAt: minutesAgo(4),
};

/** The user's own comment on a line of the pull request, kept on the diff, ready to post to GitHub. */
const OWN_COMMENT: ReviewComment = {
  id: "01a23c00-0000-7000-8000-000000000102",
  sessionId: FIX_SESSION.id,
  anchor: {
    kind: "entityDiff",
    entityId: PULL_REQUEST.id,
    commit: PULL_REQUEST_HEAD,
    path: "src/checkout/three-ds.ts",
    side: "new",
    startLine: 7,
    endLine: 7,
    excerpt: "export const needsThreeDSecure = (result: PaymentIntentResult): boolean =>",
  },
  body: "Can this return the reason too, so the checkout can log why it asked for the check?",
  state: "open",
  createdAt: minutesAgo(6),
  createdBy: "user",
  updatedAt: minutesAgo(6),
};

/** The user's comment already posted to GitHub: its thread is not in the list, so only its link shows. */
const POSTED_COMMENT: ReviewComment = {
  id: "01a23c00-0000-7000-8000-000000000103",
  sessionId: FIX_SESSION.id,
  anchor: {
    kind: "entityDiff",
    entityId: PULL_REQUEST.id,
    commit: PULL_REQUEST_HEAD,
    path: "src/checkout/three-ds.ts",
    side: "new",
    startLine: 12,
    endLine: 12,
    excerpt: "export async function confirmThreeDSecure(",
  },
  body: "The name says what it does. Keep it.",
  publication: {
    url: "https://github.com/acme/webshop/pull/1291#discussion_r9",
    publishedAt: minutesAgo(2),
  },
  state: "open",
  createdAt: minutesAgo(5),
  createdBy: "user",
  updatedAt: minutesAgo(2),
};

/** The sources' answers, by entity id: Sentry's blocks are given by the state. */
const buildEntityReads = (
  sentryBlocks: NonNullable<EntitySourceRecords["blocks"]>,
): ReadonlyMap<string, EntitySourceRecords> =>
  new Map<string, EntitySourceRecords>([
    [
      PULL_REQUEST.id,
      {
        blocks: PULL_REQUEST_BLOCKS,
        changes: PULL_REQUEST_CHANGES,
        threads: { threads: PULL_REQUEST_THREADS, truncated: false },
      },
    ],
    [SENTRY_ERROR.id, { blocks: sentryBlocks }],
  ]);

/** The Card thread whose linked things' sources answer, with the check thread in the next message. */
export const ENTITY_THREAD: ThreadScreenRecords = {
  ...CARD_THREAD,
  reviewComments: [
    ...(CARD_THREAD.reviewComments ?? []),
    QUOTED_CHECK,
    OWN_COMMENT,
    POSTED_COMMENT,
  ],
  entityReads: buildEntityReads(SENTRY_BLOCKS),
};

/** The same thread, while Sentry asks Hercule to wait before it is read again. */
export const ENTITY_THREAD_RATE_LIMITED: ThreadScreenRecords = {
  ...ENTITY_THREAD,
  entityReads: buildEntityReads("rate-limited"),
};
