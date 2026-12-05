/**
 * The Fix thread's Review Comments, for the Changes specimen's comment
 * states (spec 17 §Change views, Review Comments), placed on the diffs of
 * changes-fixture.ts:
 *
 * - a finding the Stripe changelog thread wrote on the card errors, waiting
 *   on the user;
 * - the user's comment on that file's old line, which the agent has since
 *   changed, so it shows in the file's outdated strip;
 * - the user's comment on the new test, in the next message with the first;
 * - a comment on the 3-D Secure check, sent with the message the user
 *   steered in at 09:31, whose review folds under its bubble;
 * - a comment on the countries, sent with the queued message.
 */
import {
  composePrompt,
  formatReviewContext,
  type ReviewComment,
  type ReviewContextComment,
} from "@hercule/contract";
import { FIX_CHANGES } from "./changes-fixture";
import type { ThreadScreenRecords } from "./shell-page";
import { SPECIMEN_NOW } from "./sidebar-fixture";
import {
  FIX_SESSION,
  FIX_STEPS,
  FIX_THREAD,
  QUEUED_INPUT,
  buildTranscript,
  runItem,
} from "./thread-fixture";

/** The Stripe changelog thread, in the Fix thread's workspace, which wrote the finding. */
const FINDING_AUTHOR = "session:s-read";

/** Returns the time `minutes` before the specimen's now, as the contract writes it. */
const minutesAgo = (minutes: number): string =>
  new Date(SPECIMEN_NOW - minutes * 60_000).toISOString();

/** Returns a comment of the Fix thread on lines of its checkout's diff. */
const buildComment = (
  id: string,
  fields: Pick<ReviewComment, "body" | "state" | "createdBy"> & {
    readonly path: string;
    readonly startLine: number;
    readonly endLine: number;
    readonly excerpt: string;
    readonly minutes: number;
    readonly sentInputId?: string;
  },
): ReviewComment => ({
  id,
  sessionId: FIX_SESSION.id,
  anchor: {
    kind: "workspaceDiff",
    checkoutId: FIX_CHANGES.checkoutId,
    path: fields.path,
    side: "new",
    startLine: fields.startLine,
    endLine: fields.endLine,
    excerpt: fields.excerpt,
  },
  body: fields.body,
  state: fields.state,
  ...(fields.sentInputId === undefined ? {} : { sentInputId: fields.sentInputId, sentBy: "user" }),
  createdAt: minutesAgo(fields.minutes),
  createdBy: fields.createdBy,
  updatedAt: minutesAgo(fields.minutes),
});

/** The comment the steered message carried, and the queued message's. */
const SENT_COMMENT = buildComment("01a23c00-0000-7000-8000-000000000004", {
  path: "src/checkout/payment.ts",
  startLine: 22,
  endLine: 23,
  excerpt: [
    "  if (needsThreeDSecure(result)) {",
    "    const confirmed = await confirmThreeDSecure(stripe, result.paymentIntent.client_secret);",
  ].join("\n"),
  body: "Log the 3-D Secure challenge before it opens, so support can see who saw it.",
  state: "sent",
  createdBy: "user",
  minutes: 14,
  sentInputId: "in-review",
});

export const REVIEW_COMMENTS: readonly ReviewComment[] = [
  buildComment("01a23c00-0000-7000-8000-000000000001", {
    path: "src/checkout/card-errors.ts",
    startLine: 5,
    endLine: 5,
    excerpt: '  showFieldError("card", translateCardError(error.code) ?? error.message);',
    body: "`translateCardError` returns undefined for codes it does not know. Log those, so the missing translations show up.",
    state: "open",
    createdBy: FINDING_AUTHOR,
    minutes: 6,
  }),
  buildComment("01a23c00-0000-7000-8000-000000000002", {
    path: "src/checkout/card-errors.ts",
    startLine: 5,
    endLine: 5,
    excerpt: '  showFieldError("card", error.message);',
    body: "Keep Stripe's message as the fallback.",
    state: "included",
    createdBy: "user",
    minutes: 9,
  }),
  buildComment("01a23c00-0000-7000-8000-000000000003", {
    path: "src/checkout/payment.test.ts",
    startLine: 46,
    endLine: 47,
    excerpt: [
      '  it("asks an EU card for 3-D Secure before it confirms", async () => {',
      '    const stripe = stubStripe({ status: "requires_action", country: "DE" });',
    ].join("\n"),
    body: "Also cover a UK card, which needs no 3-D Secure.",
    state: "included",
    createdBy: "user",
    minutes: 3,
  }),
  SENT_COMMENT,
  buildComment("01a23c00-0000-7000-8000-000000000005", {
    path: "src/checkout/three-ds.ts",
    startLine: 4,
    endLine: 4,
    excerpt:
      'const SCA_COUNTRIES = new Set(["AT", "BE", "DE", "ES", "FR", "IE", "IT", "NL", "PT"]);',
    body: "Read the countries from the Stripe account instead.",
    state: "sent",
    createdBy: "user",
    minutes: 5,
    sentInputId: QUEUED_INPUT.id,
  }),
  // The user's own, kept on the diff and not in the next message.
  buildComment("01a23c00-0000-7000-8000-000000000006", {
    path: "src/checkout/payment.test.ts",
    startLine: 49,
    endLine: 49,
    excerpt: "    expect(stripe.handleNextAction).toHaveBeenCalledOnce();",
    body: "Check it was called with the client secret, not only once.",
    state: "open",
    createdBy: "user",
    minutes: 2,
  }),
];

/** The sent comment as the review block quotes it. */
const SENT_QUOTED: ReviewContextComment = {
  id: SENT_COMMENT.id,
  path: SENT_COMMENT.anchor.path,
  side: SENT_COMMENT.anchor.side,
  startLine: SENT_COMMENT.anchor.startLine,
  endLine: SENT_COMMENT.anchor.endLine,
  excerpt: SENT_COMMENT.anchor.excerpt,
  body: SENT_COMMENT.body,
  author: "user",
};

const STEERED_WORDS = "One more before you push.";

/** The message the user steered in at 09:31 with the sent comment, as the agent got it. */
const STEERED_TEXT = composePrompt(
  STEERED_WORDS,
  formatReviewContext(STEERED_WORDS, [SENT_QUOTED], () => "5e1f0c2a"),
);

/** The Fix thread with its comments: the steered message in its transcript, the queued message's comment. */
export const FIX_THREAD_WITH_COMMENTS: ThreadScreenRecords = {
  ...FIX_THREAD,
  changes: FIX_CHANGES,
  transcript: buildTranscript([
    ...FIX_STEPS.slice(0, -1),
    ...runItem([1700, 1700], "it-review", "user_message", { text: STEERED_TEXT, steered: true }),
    FIX_STEPS.at(-1)!,
  ]),
  queuedInputs: [
    { ...QUEUED_INPUT, context: [{ kind: "reviewComment", commentId: REVIEW_COMMENTS[4]!.id }] },
  ],
  reviewComments: REVIEW_COMMENTS,
};
