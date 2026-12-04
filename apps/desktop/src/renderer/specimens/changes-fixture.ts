/**
 * The changes the Fix thread's Changes tab reads, as a runner returns them
 * (spec 11 "Changes of a workspace, read on demand"): its branch against
 * `main`, with each file's diff. The thread fixes 3-D Secure for EU cards,
 * so it changes the checkout's payment code, adds a 3-D Secure module and
 * its test, renames the card errors, touches a stylesheet, adds a badge
 * image and moves the lockfile, which starts folded.
 *
 * Each patch is built from its lines, so its hunk headers and the file's
 * counts always agree with them.
 */
import type { ChangedFile, FileDiff, WorkspaceChanges } from "@hercule/contract";
import type { ThreadChangesRecords } from "./shell-page";
import { FIX_WORKSPACE } from "./thread-fixture";

/** One hunk: where it starts on each side, and its lines, each starting with " ", "+" or "-". */
interface FixtureHunk {
  readonly oldStart: number;
  readonly newStart: number;
  readonly lines: readonly string[];
}

/** Returns the unified patch of `path` with `hunks`, as `git diff` prints it. */
const buildPatch = (
  path: string,
  previousPath: string | null,
  change: ChangedFile["change"],
  hunks: readonly FixtureHunk[],
): string => {
  const from = previousPath ?? path;
  const header = [
    `diff --git a/${from} b/${path}`,
    ...(change === "added" ? ["new file mode 100644"] : []),
    ...(change === "renamed" ? [`rename from ${from}`, `rename to ${path}`] : []),
    `--- ${change === "added" ? "/dev/null" : `a/${from}`}`,
    `+++ b/${path}`,
  ];
  const body = hunks.flatMap(({ oldStart, newStart, lines }) => {
    const oldCount = lines.filter((line) => !line.startsWith("+")).length;
    const newCount = lines.filter((line) => !line.startsWith("-")).length;
    return [
      `@@ -${String(oldCount === 0 ? 0 : oldStart)},${String(oldCount)} +${String(newStart)},${String(newCount)} @@`,
      ...lines,
    ];
  });
  return `${[...header, ...body].join("\n")}\n`;
};

/**
 * Returns the File Diff of `path` built from `hunks`, with its counts worked
 * out from the hunks' lines and a revision named after the path.
 */
export const buildFixtureDiff = (
  path: string,
  hunks: readonly FixtureHunk[],
  options: { readonly change?: ChangedFile["change"]; readonly previousPath?: string } = {},
): FileDiff => {
  const change = options.change ?? "modified";
  const previousPath = options.previousPath ?? null;
  const lines = hunks.flatMap((hunk) => hunk.lines);
  return {
    path,
    previousPath,
    change,
    additions: lines.filter((line) => line.startsWith("+")).length,
    deletions: lines.filter((line) => line.startsWith("-")).length,
    binary: false,
    revision: `r1-${path}`,
    patch: buildPatch(path, previousPath, change, hunks),
  };
};

/** Returns the Changed File a list holds for `diff`: its fields without the patch. */
export const listChangedFile = ({
  path,
  previousPath,
  change,
  additions,
  deletions,
  binary,
  revision,
}: FileDiff): ChangedFile => ({
  path,
  previousPath,
  change,
  additions,
  deletions,
  binary,
  ...(revision === undefined ? {} : { revision }),
});

/**
 * Returns the default scope's read of the files of `diffs`, ordered by
 * path, with the lines summed, as the runner answers `workspace.readChanges`.
 */
export const buildFixtureChanges = (
  checkoutId: string,
  diffs: readonly FileDiff[],
): WorkspaceChanges => {
  const files = diffs.map(listChangedFile).toSorted((a, b) => (a.path < b.path ? -1 : 1));
  return {
    checkoutId,
    scope: { kind: "branch" },
    base: "4f1c2a9e0b7d3c5a6e8f9b0a1c2d3e4f5a6b7c8d",
    head: "9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d",
    files,
    additions: files.reduce((sum, file) => sum + file.additions, 0),
    deletions: files.reduce((sum, file) => sum + file.deletions, 0),
    truncated: false,
    commits: [
      {
        sha: "9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d",
        subject: "Ask EU cards for 3-D Secure before confirming",
        authoredAt: "2026-09-29T09:28:00.000Z",
      },
      {
        sha: "2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e",
        subject: "Rename the card errors",
        authoredAt: "2026-09-29T09:12:00.000Z",
      },
    ],
  };
};

const PAYMENT = buildFixtureDiff("src/checkout/payment.ts", [
  {
    oldStart: 1,
    newStart: 1,
    lines: [
      ' import type { PaymentIntentResult, Stripe, StripeElements } from "@stripe/stripe-js";',
      '-import { reportCheckoutError } from "./errors";',
      '+import { reportCheckoutError } from "./card-errors";',
      '+import { needsThreeDSecure, confirmThreeDSecure } from "./three-ds";',
      " ",
      " /** Handles the result of `confirmPayment`, and shows the card error when the payment did not succeed. */",
    ],
  },
  {
    oldStart: 18,
    newStart: 19,
    lines: [
      " export async function confirmCheckout(stripe: Stripe, elements: StripeElements): Promise<CheckoutOutcome> {",
      '-  const result = await stripe.confirmPayment({ elements, redirect: "if_required" });',
      "-  return handlePaymentResult(result);",
      '+  const result = await stripe.confirmPayment({ elements, redirect: "if_required" });',
      "+  // An EU card can need the bank's own check before the payment completes.",
      "+  if (needsThreeDSecure(result)) {",
      "+    const confirmed = await confirmThreeDSecure(stripe, result.paymentIntent.client_secret);",
      "+    return handlePaymentResult(confirmed);",
      "+  }",
      "+  return handlePaymentResult(result);",
      " }",
    ],
  },
]);

const THREE_DS = buildFixtureDiff(
  "src/checkout/three-ds.ts",
  [
    {
      oldStart: 0,
      newStart: 1,
      lines: [
        '+import type { PaymentIntentResult, Stripe } from "@stripe/stripe-js";',
        "+",
        "+/** The countries whose cards need Strong Customer Authentication. */",
        '+const SCA_COUNTRIES = new Set(["AT", "BE", "DE", "ES", "FR", "IE", "IT", "NL", "PT"]);',
        "+",
        "+/** Checks whether `result` waits on the bank's 3-D Secure check. */",
        "+export const needsThreeDSecure = (result: PaymentIntentResult): boolean =>",
        '+  result.paymentIntent?.status === "requires_action" &&',
        '+  SCA_COUNTRIES.has(result.paymentIntent.payment_method?.card?.country ?? "");',
        "+",
        "+/** Opens the bank's 3-D Secure check and returns its result. */",
        "+export async function confirmThreeDSecure(",
        "+  stripe: Stripe,",
        "+  clientSecret: string | null,",
        "+): Promise<PaymentIntentResult> {",
        '+  if (clientSecret === null) throw new Error("The payment has no client secret.");',
        "+  return stripe.handleNextAction({ clientSecret });",
        "+}",
      ],
    },
  ],
  { change: "added" },
);

const PAYMENT_TEST = buildFixtureDiff("src/checkout/payment.test.ts", [
  {
    oldStart: 42,
    newStart: 42,
    lines: [
      '   it("shows the card error when the payment is declined", async () => {',
      '     expect(await handlePaymentResult(DECLINED)).toEqual({ kind: "declined", message: "Card declined" });',
      "   });",
      "+",
      '+  it("asks an EU card for 3-D Secure before it confirms", async () => {',
      '+    const stripe = stubStripe({ status: "requires_action", country: "DE" });',
      "+    await confirmCheckout(stripe, ELEMENTS);",
      "+    expect(stripe.handleNextAction).toHaveBeenCalledOnce();",
      "+  });",
      " });",
    ],
  },
]);

const CARD_ERRORS = buildFixtureDiff(
  "src/checkout/card-errors.ts",
  [
    {
      oldStart: 3,
      newStart: 3,
      lines: [
        " /** Shows `error` under the card field, in the shopper's language. */",
        " export function reportCheckoutError(error: StripeError): void {",
        '-  showFieldError("card", error.message);',
        '+  showFieldError("card", translateCardError(error.code) ?? error.message);',
        " }",
      ],
    },
  ],
  { change: "renamed", previousPath: "src/checkout/errors.ts" },
);

const CHECKOUT_CSS = buildFixtureDiff("src/styles/checkout.css", [
  {
    oldStart: 12,
    newStart: 12,
    lines: [
      " .card-field {",
      "   padding: 10px 12px;",
      "-  border: 1px solid #d0d5dd;",
      "+  border: 1px solid var(--field-edge);",
      "   border-radius: 8px;",
      " }",
    ],
  },
]);

const LOCKFILE = buildFixtureDiff("pnpm-lock.yaml", [
  {
    oldStart: 210,
    newStart: 210,
    lines: [
      "   '@stripe/stripe-js@4.8.0':",
      "-    resolution: {integrity: sha512-old}",
      "+    resolution: {integrity: sha512-new}",
    ],
  },
]);

/** The badge the checkout shows beside a card that passed 3-D Secure: a binary file, whose diff is left out. */
const BADGE: FileDiff = {
  path: "public/badges/3ds.png",
  previousPath: null,
  change: "added",
  additions: 0,
  deletions: 0,
  binary: true,
  revision: "r1-public/badges/3ds.png",
  patch: null,
  patchOmitted: "binary",
};

/** The Fix thread's workspace and its one checkout, from thread-fixture.ts. */
const FIX_WORKSPACE_ID = FIX_WORKSPACE.id;
const FIX_CHECKOUT_ID = FIX_WORKSPACE.checkouts[0]!.checkoutId;

/** The seven files of the Fix thread's branch, which its pull request changes too. */
export const FIX_DIFFS = [
  PAYMENT,
  THREE_DS,
  PAYMENT_TEST,
  CARD_ERRORS,
  CHECKOUT_CSS,
  LOCKFILE,
  BADGE,
];

/** What the Fix thread's Changes tab reads: its branch's seven files, drawn stacked. */
export const FIX_CHANGES: ThreadChangesRecords = {
  workspaceId: FIX_WORKSPACE_ID,
  checkoutId: FIX_CHECKOUT_ID,
  changes: buildFixtureChanges(FIX_CHECKOUT_ID, FIX_DIFFS),
  diffs: FIX_DIFFS,
};

/** The same changes, drawn side by side, as `ui.diff.layout: split` saves it. */
export const FIX_CHANGES_SPLIT: ThreadChangesRecords = { ...FIX_CHANGES, layout: "split" };

/** A branch with nothing changed against its base yet. */
export const FIX_CHANGES_EMPTY: ThreadChangesRecords = {
  ...FIX_CHANGES,
  changes: { ...buildFixtureChanges(FIX_CHECKOUT_ID, []), commits: [] },
  diffs: [],
};
