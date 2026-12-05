/**
 * The records the palette specimen seeds its query cache with: the draft
 * specimen's shell, with more threads and projects for the palette to find.
 *
 * The thread that waits on the user is the sidebar specimen's. The rest are made
 * up, with varied titles, a few roles, and the projects of a small shop. Of the
 * six the palette lists first while the query is empty, one waits on the user,
 * two work and one is Done.
 *
 * `?threads=1000` swaps the made-up threads for that many generated ones, for
 * measuring how the palette ranks a long list.
 */
import type { Session } from "@hercule/contract";
import { buildProject } from "@hercule/client-core/threads/testing";
import { DRAFT_PAGE_RECORDS } from "./draft-fixture";
import type { SidebarRecords } from "./shell-page";
import {
  buildSpecimenSession,
  CLAUDE_OPUS,
  CLAUDE_SONNET,
  GPT,
  SPECIMEN_NOW,
  SPECIMEN_RECORDS,
  type SpecimenModel,
} from "./sidebar-fixture";

/** The state of the palette the page draws, and the text typed into its input. */
export type PaletteState = "closed" | "empty" | "typing" | "long" | "none" | "commands" | "older";

/** The text each state types into the input. */
const QUERIES: Record<PaletteState, string> = {
  closed: "",
  empty: "",
  typing: "work",
  long: "a",
  none: "quarterly tax export",
  commands: ">",
  older: "invoice",
};

/** The projects: the sidebar specimen's three, and six more. */
const PROJECTS = [
  ...SPECIMEN_RECORDS.projects,
  buildProject("p-pallet-tracker", "pallet-tracker"),
  buildProject("p-product-catalog", "product-catalog"),
  buildProject("p-mobile-app", "mobile-app"),
  buildProject("p-docs-site", "docs-site"),
  buildProject("p-data-pipeline", "data-pipeline"),
  buildProject("p-workshop-booking", "workshop-booking"),
];

/** Returns when it was `minutes` before the specimen's clock, as the controller writes a time. */
const buildTimeBefore = (minutes: number): string =>
  new Date(SPECIMEN_NOW - minutes * 60_000).toISOString();

/** A made-up thread: its title, its role, its project's name, its state and how long ago it was last active. */
type MadeUpThread = readonly [
  title: string,
  role: string | null,
  project: string,
  state: "busy" | "idle" | "done",
  minutesAgo: number,
];

const MADE_UP_THREADS: readonly MadeUpThread[] = [
  ["Profile the slow product search query", "performance", "product-catalog", "busy", 18],
  ["Review the refund flow pull request", "reviewer", "payments-api", "idle", 26],
  ["Pallet label printing on the new Zebra printers", null, "pallet-tracker", "busy", 31],
  ["Add dark mode to the order screen", null, "mobile-app", "idle", 40],
  ["Add iDEAL research", "researcher", "payments-api", "done", 44],
  ["Write the migration guide for v3", "writer", "docs-site", "idle", 52],
  ["Backfill missing country codes in orders", null, "data-pipeline", "busy", 64],
  ["Upgrade Postgres to 17 on staging", "migrations", "ops", "idle", 80],
  ["Investigate the duplicate email receipts", null, "webshop", "idle", 95],
  ["Reconcile Adyen settlement files", null, "payments-api", "done", 110],
  ["Rebalance warehouse pallets after the stock count", null, "pallet-tracker", "idle", 130],
  ["Translate the checkout copy to Dutch", "translator", "webshop", "idle", 150],
  ["Set up alerts for failed payouts", null, "ops", "busy", 170],
  ["Speed up the image resizer", "performance", "product-catalog", "idle", 200],
  ["Clean up unused feature flags", null, "webshop", "done", 240],
  ["Push notifications for shipped orders", null, "mobile-app", "idle", 300],
  ["Explain the nightly export job in the docs", "writer", "docs-site", "idle", 360],
  ["Deduplicate customers by email and postcode", null, "data-pipeline", "idle", 420],
  ["Rotate the signing keys for webhooks", "security", "payments-api", "done", 520],
  ["Review the Terraform plan for the new region", "reviewer", "ops", "idle", 600],
  ["Fix the flaky cart end-to-end test", null, "webshop", "idle", 700],
  ["Import the spring catalogue from the supplier file", null, "product-catalog", "idle", 800],
  ["Barcode scanner crashes on Android 14", null, "mobile-app", "done", 950],
  ["Draft the changelog for release 2.8", "writer", "docs-site", "idle", 1100],
  ["Why is the nightly job twice as slow?", null, "data-pipeline", "idle", 1300],
  ["Refactor the VAT rounding helper", null, "payments-api", "idle", 1500],
  ["Compare two label printer vendors", "researcher", "pallet-tracker", "idle", 1800],
  ["Add retry with backoff to the stock sync", null, "pallet-tracker", "idle", 2100],
  ["Show the workflow retry counts on the dashboard", null, "ops", "idle", 2300],
  ["Remove the old banner from the home page", null, "webshop", "done", 2600],
  ["Check the cache headers on product images", null, "product-catalog", "idle", 3100],
  ["Monitor disk usage on the build machines", null, "ops", "idle", 3800],
  ["Draft an incident report for last Friday", "writer", "ops", "done", 4500],
  ["Make the signup form work with a screen reader", null, "webshop", "idle", 5200],
  ["Estimate the cost of moving the build cache to S3", "researcher", "ops", "idle", 6100],
  ["Fix the wrong totals in the weekly stock report", null, "pallet-tracker", "done", 7000],
  ["Add a dry run flag to the catalogue import", null, "product-catalog", "idle", 8200],
  ["Write the quick start for the mobile SDK", "writer", "docs-site", "idle", 9400],
];

/** The two threads the `older` state's query finds in the sidebar's own list. */
const LOCAL_INVOICE_THREADS: readonly MadeUpThread[] = [
  ["Fix the rounding on the invoice template", null, "payments-api", "idle", 75],
  ["Send overdue invoice reminders by email", "writer", "webshop", "busy", 210],
];

/**
 * The Done threads from before the sidebar's 14 days that the `older` state's
 * query finds on the controller, which the specimen answers `session.query`
 * with.
 */
const OLDER_INVOICE_THREADS: readonly MadeUpThread[] = [
  ["Why do invoice totals differ from the ledger?", null, "payments-api", "done", 21 * 1440],
  ["Draft the invoice numbering scheme for 2027", "writer", "docs-site", "done", 34 * 1440],
  ["Export last year's invoices for the accountant", null, "data-pipeline", "done", 62 * 1440],
];

/** The models the threads run, in turn. */
const MODELS: readonly SpecimenModel[] = [CLAUDE_SONNET, CLAUDE_SONNET, GPT, CLAUDE_OPUS];

/** Returns a thread's session from a row of `MADE_UP_THREADS` or of the generated list. */
const buildThread = (
  index: number,
  [title, role, projectName, state, minutesAgo]: MadeUpThread,
): Session => {
  const done = state === "done" ? { done: { at: buildTimeBefore(minutesAgo), by: "user" } } : {};
  return buildSpecimenSession({
    id: `s-palette-${String(index)}`,
    title,
    role,
    projectId: PROJECTS.find((project) => project.name === projectName)!.id,
    status: state === "busy" ? "busy" : "idle",
    minutesAgo,
    model: MODELS[index % MODELS.length]!,
    ...done,
  });
};

const VERBS = [
  "Fix",
  "Review",
  "Add",
  "Refactor",
  "Investigate",
  "Document",
  "Migrate",
  "Speed up",
  "Remove",
  "Test",
  "Clean up",
  "Rename",
  "Update",
  "Check",
  "Draft",
  "Explain",
  "Compare",
  "Replace",
  "Monitor",
  "Split",
];
const OBJECTS = [
  "the cart totals",
  "the order export",
  "the refund flow",
  "the login screen",
  "the invoice template",
  "the stock sync",
  "the image resizer",
  "the search index",
  "the nightly job",
  "the webhook handler",
  "the label printer driver",
  "the product feed",
  "the checkout copy",
  "the shipping rates",
  "the settings page",
  "the audit log",
  "the retry queue",
  "the release notes",
  "the staging database",
  "the discount rules",
  "the address form",
  "the VAT report",
  "the email receipts",
  "the build cache",
  "the onboarding guide",
];

/** Returns `count` generated threads, each with its own title, across the projects and the states. */
const buildGeneratedThreads = (count: number): Session[] =>
  Array.from({ length: count }, (_, index) => {
    const verb = VERBS[index % VERBS.length]!;
    const object = OBJECTS[Math.floor(index / VERBS.length) % OBJECTS.length]!;
    // After one pass over every verb and object, a number keeps the titles apart.
    const pass = Math.floor(index / (VERBS.length * OBJECTS.length));
    return buildThread(index, [
      pass === 0 ? `${verb} ${object}` : `${verb} ${object} (${String(pass + 1)})`,
      index % 7 === 0 ? "reviewer" : null,
      PROJECTS[index % PROJECTS.length]!.name,
      index % 5 === 0 ? "busy" : index % 11 === 0 ? "done" : "idle",
      30 + index,
    ]);
  });

/**
 * Returns what the palette specimen draws for `state`: the shell's records,
 * with the sidebar specimen's threads that wait on the user and the made-up
 * ones, or `generated` threads when it is more than zero, and the text to type
 * into the palette.
 */
export const choosePaletteFixture = (
  state: PaletteState,
  generated: number,
): { readonly records: SidebarRecords; readonly query: string } => {
  const madeUp =
    state === "older" ? [...MADE_UP_THREADS, ...LOCAL_INVOICE_THREADS] : MADE_UP_THREADS;
  const threads =
    generated > 0
      ? buildGeneratedThreads(generated)
      : madeUp.map((thread, index) => buildThread(index, thread));
  return {
    records: {
      ...DRAFT_PAGE_RECORDS,
      projects: PROJECTS,
      // The first thread of the sidebar specimen waits on the user, so the page keeps it.
      threads: [SPECIMEN_RECORDS.threads[0]!, ...threads],
      ...(state === "older"
        ? {
            olderThreads: OLDER_INVOICE_THREADS.map((thread, index) =>
              buildThread(1000 + index, thread),
            ),
          }
        : {}),
    },
    query: QUERIES[state],
  };
};
