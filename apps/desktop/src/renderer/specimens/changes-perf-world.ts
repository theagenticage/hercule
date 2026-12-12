/**
 * The world of the Changes benchmark (changes-perf.tsx, scripts/perf-changes.ts):
 * a stubbed controller whose "Fix flaky webhook tests" thread holds a large,
 * realistic change, so the benchmark can time what the Changes tab feels like
 * on a big branch.
 *
 * The change is built in code from a fixed seed, so every run reads the same
 * bytes:
 *
 * - 60 changed files, about 5,000 changed lines in all: TypeScript, TSX, CSS,
 *   JSON and Markdown, each with several hunks and their context lines;
 * - one file renamed, one added, one removed;
 * - one very large file, `LARGE_FILE_PATH`, of about 3,000 changed lines.
 *
 * The world answers the reads that make the diff (`workspace.readChanges`,
 * `workspace.readFileDiff` and `workspace.readFileDiffs`), each after a delay
 * the page takes from its address, to stand in for the runner's latency. Everything the Changes tab
 * reads for a different reason (the thread, its settings) answers at once.
 */
import { buildErrorBody, type Handler } from "@hercule/client-core/testing";
import type { FileDiff, ReviewComment, ReviewCommentSide } from "@hercule/contract";
import { FIXTURE_THREADS, FIXTURE_WORLD } from "../app/fake-controller";
import { buildFixtureChanges, buildFixtureDiff } from "./changes-fixture";

/** The thread whose Changes tab the benchmark opens. */
export const CHANGES_PERF_THREAD = FIXTURE_THREADS.flaky;

/** The one file of about 3,000 changed lines: generated API types, as a code generator rewrites them. */
const LARGE_FILE_PATH = "src/platform/generated/api-types.ts";

/** The renamed, the added and the removed file. */
const RENAMED_FILE_PATH = "src/platform/order-totals.ts";
const ADDED_FILE_PATH = "src/billing/refund-policy.ts";
const REMOVED_FILE_PATH = "src/orders/legacy-cart.ts";

/** How long the stubbed runner takes to answer each read, in milliseconds. */
export interface ChangesPerfDelays {
  /** The delay of `workspace.readChanges`, the list of files. */
  readonly listMs: number;
  /**
   * The delay of `workspace.readFileDiff`, one file's diff: the round trip and
   * the snapshot of the working tree. A `workspace.readFileDiffs` of any size
   * pays it once.
   */
  readonly fileMs: number;
  /**
   * What each path of a `workspace.readFileDiffs` after the first adds to its
   * delay: the runner's patch process for that file. A read of one path costs
   * `fileMs`, as `workspace.readFileDiff` does.
   */
  readonly pathMs: number;
}

const WORKSPACE = FIXTURE_WORLD.THREAD_3F1;
const CHECKOUT_ID = WORKSPACE.checkouts[0]!.checkoutId;

/** Returns a function that yields the same numbers in [0, 1) every run for one `seed` (mulberry32). */
const buildRandom = (seed: number): (() => number) => {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
};

type Random = () => number;

const pick = <Item>(random: Random, items: readonly Item[]): Item =>
  items[Math.floor(random() * items.length)]!;

/** Turns `invoice` into `Invoice`. */
const capitalize = (word: string): string => word.charAt(0).toUpperCase() + word.slice(1);

const NOUNS = [
  "invoice",
  "ledger",
  "webhook",
  "session",
  "cart",
  "checkout",
  "pricing",
  "tax",
  "shipping",
  "inventory",
  "catalog",
  "search",
  "audit",
  "export",
  "import",
  "notification",
  "mailer",
  "queue",
  "scheduler",
  "retry",
  "cache",
  "metrics",
  "auth",
  "token",
  "permission",
  "profile",
  "upload",
  "report",
] as const;

const VERBS = ["load", "fetch", "resolve", "build", "find", "sync", "check"] as const;

const FIELDS = [
  "createdAt",
  "updatedAt",
  "ownerId",
  "currency",
  "amountMinor",
  "status",
  "region",
  "reference",
  "channel",
  "expiresAt",
  "attempts",
  "lastError",
  "labels",
  "revision",
  "source",
  "tenantId",
] as const;

/** The lines of one hunk, each starting with " ", "+" or "-", context included. */
type HunkLines = readonly string[];

/** Writes one hunk of a TypeScript module. */
type HunkWriter = (random: Random) => HunkLines;

const TYPESCRIPT_HUNKS: readonly HunkWriter[] = [
  // A function takes an options object and limits its read.
  (random) => {
    const noun = pick(random, NOUNS);
    const verb = pick(random, VERBS);
    const name = `${verb}${capitalize(noun)}Records`;
    return [
      " ",
      ` /** Reads the ${noun} records of \`ownerId\`, newest first. */`,
      `-export async function ${name}(ownerId: string): Promise<${capitalize(noun)}Record[]> {`,
      `-  const rows = await db.query("select * from ${noun} where owner_id = ?", [ownerId]);`,
      "-  return rows.map(toRecord);",
      `+export async function ${name}(ownerId: string, options: ReadOptions = {}): Promise<${capitalize(noun)}Record[]> {`,
      "+  const { limit = 100, signal } = options;",
      `+  const rows = await db.query("select * from ${noun} where owner_id = ? order by created_at desc limit ?", [ownerId, limit], { signal });`,
      "+  return rows.map(toRecord).filter(isPresent);",
      " }",
      " ",
      ` export const ${noun.toUpperCase()}_PAGE_SIZE = 100;`,
    ];
  },
  // A read gets its failure handled.
  (random) => {
    const noun = pick(random, NOUNS);
    const verb = pick(random, VERBS);
    return [
      ` /** Returns the ${noun} with \`id\`, or fails when there is none. */`,
      `-export async function ${verb}${capitalize(noun)}(id: string): Promise<${capitalize(noun)}Record> {`,
      `-  const record = await ${noun}Store.get(id);`,
      "-  return record;",
      `+export async function ${verb}${capitalize(noun)}(id: string): Promise<${capitalize(noun)}Record> {`,
      "+  try {",
      `+    const record = await ${noun}Store.get(id);`,
      `+    if (record === undefined) throw new NotFoundError("${noun}", id);`,
      "+    return record;",
      "+  } catch (error) {",
      `+    logger.warn("The ${noun} could not be read", { id, error });`,
      "+    throw error;",
      "+  }",
      " }",
      " ",
    ];
  },
  // A type grows fields.
  (random) => {
    const noun = capitalize(pick(random, NOUNS));
    const field = pick(random, FIELDS);
    return [
      ` export interface ${noun}Record {`,
      "   readonly id: string;",
      "-  readonly status: string;",
      `+  readonly status: ${noun}Status;`,
      `+  readonly ${field}: string;`,
      "+  readonly revision: number;",
      " }",
      " ",
      ` export type ${noun}Status = "open" | "settled";`,
    ];
  },
  // A loop becomes a pipeline.
  (random) => {
    const noun = pick(random, NOUNS);
    return [
      ` export function list${capitalize(noun)}Views(items: readonly ${capitalize(noun)}Record[]): ${capitalize(noun)}View[] {`,
      `-  const views: ${capitalize(noun)}View[] = [];`,
      "-  for (const item of items) {",
      "-    if (item.active) views.push(toView(item));",
      "-  }",
      "-  return views;",
      "+  return items.filter((item) => item.active).map(toView);",
      " }",
      " ",
      ` /** Counts the active ${noun} records. */`,
    ];
  },
  // Imports and constants change.
  (random) => {
    const noun = pick(random, NOUNS);
    const other = pick(random, NOUNS);
    return [
      ` import type { Clock } from "../platform/clock";`,
      `-import { ${noun}Store } from "./${noun}-store";`,
      `+import { ${noun}Store, type ${capitalize(noun)}Options } from "./${noun}-store";`,
      `+import { ${other}Store } from "./${other}-store";`,
      " ",
      "-const TIMEOUT_MS = 5_000;",
      "+const TIMEOUT_MS = 10_000;",
      "+const MAX_ATTEMPTS = 4;",
      " ",
      " const logger = createLogger();",
    ];
  },
  // A test is added.
  (random) => {
    const noun = pick(random, NOUNS);
    return [
      `   it("returns the ${noun} that was stored", async () => {`,
      `     expect(await load${capitalize(noun)}Records("owner-1")).toHaveLength(2);`,
      "   });",
      "+",
      `+  it("stops reading ${noun} records at the limit", async () => {`,
      `+    const records = await load${capitalize(noun)}Records("owner-1", { limit: 1 });`,
      "+    expect(records).toHaveLength(1);",
      "+  });",
      "+",
      `+  it("fails the read of a ${noun} that does not exist", async () => {`,
      `+    await expect(fetch${capitalize(noun)}("missing")).rejects.toThrow(NotFoundError);`,
      "+  });",
      " });",
    ];
  },
];

const TSX_HUNKS: readonly HunkWriter[] = [
  // A component takes a new prop.
  (random) => {
    const noun = capitalize(pick(random, NOUNS));
    return [
      ` export function ${noun}Panel({`,
      "   title,",
      "-  items,",
      "+  items,",
      "+  emptyText,",
      "+  onRetry,",
      " }: {",
      "   readonly title: string;",
      `   readonly items: readonly ${noun}Row[];`,
      "+  readonly emptyText: string;",
      "+  readonly onRetry: () => void;",
      " }): JSX.Element {",
    ];
  },
  // A list shows its empty state.
  (random) => {
    const noun = capitalize(pick(random, NOUNS));
    return [
      "   return (",
      `     <section className="${noun.toLowerCase()}-panel" aria-label={title}>`,
      "-      <ul>",
      "-        {items.map((item) => (",
      "-          <li>{item.name}</li>",
      "-        ))}",
      "-      </ul>",
      "+      {items.length === 0 ? (",
      '+        <p className="panel-empty">{emptyText}</p>',
      "+      ) : (",
      "+        <ul>",
      "+          {items.map((item) => (",
      "+            <li key={item.id}>{item.name}</li>",
      "+          ))}",
      "+        </ul>",
      "+      )}",
      "     </section>",
      "   );",
    ];
  },
  // A hook gets a state.
  (random) => {
    const noun = pick(random, NOUNS);
    return [
      " ) {",
      `-  const [open, setOpen] = useState(false);`,
      `+  const [open, setOpen] = useState(false);`,
      `+  const [${noun}Error, set${capitalize(noun)}Error] = useState<string | undefined>(undefined);`,
      "+  const close = useCallback(() => {",
      "+    setOpen(false);",
      `+    set${capitalize(noun)}Error(undefined);`,
      "+  }, []);",
      " ",
      "   useEffect(() => {",
    ];
  },
];

const CSS_HUNKS: readonly HunkWriter[] = [
  // A rule changes its colours.
  (random) => {
    const noun = pick(random, NOUNS);
    return [
      ` .${noun}-card {`,
      "   padding: 10px 12px;",
      "-  border: 1px solid #d0d5dd;",
      "-  background: #ffffff;",
      "+  border: 1px solid var(--edge);",
      "+  background: var(--surface);",
      "   border-radius: 8px;",
      " }",
    ];
  },
  // A rule is added.
  (random) => {
    const noun = pick(random, NOUNS);
    return [
      ` .${noun}-card:hover {`,
      "   background: var(--surface-hover);",
      " }",
      "+",
      `+.${noun}-card[data-state="busy"] {`,
      "+  opacity: 0.6;",
      "+  cursor: progress;",
      "+}",
      "+",
      `+.${noun}-card-title {`,
      "+  font-weight: 600;",
      "+  text-overflow: ellipsis;",
      "+}",
      " ",
    ];
  },
  // A media query changes.
  (random) => {
    const noun = pick(random, NOUNS);
    return [
      " @media (max-width: 720px) {",
      `   .${noun}-card {`,
      "-    padding: 8px;",
      "+    padding: 6px 8px;",
      "+    gap: 4px;",
      "   }",
      " }",
    ];
  },
];

const JSON_HUNKS: readonly HunkWriter[] = [
  // Dependencies move.
  (random) => {
    const first = pick(random, NOUNS);
    const major = 2 + Math.floor(random() * 6);
    return [
      '   "dependencies": {',
      `-    "@acme/${first}": "^${String(major)}.1.0",`,
      `+    "@acme/${first}": "^${String(major)}.4.2",`,
      '-    "left-pad": "^1.3.0",',
      `+    "@acme/${first}-types": "^${String(major)}.4.2",`,
      '     "zod-compat": "^2.0.1"',
      "   }",
    ];
  },
  // Texts change.
  (random) => {
    const noun = pick(random, NOUNS);
    return [
      `   "${noun}.title": "${capitalize(noun)}",`,
      `-  "${noun}.empty": "Nothing here yet.",`,
      `+  "${noun}.empty": "No ${noun} records yet.",`,
      `+  "${noun}.retry": "Try again",`,
      `+  "${noun}.error": "The ${noun} could not be read.",`,
      `   "${noun}.close": "Close"`,
    ];
  },
];

const MARKDOWN_HUNKS: readonly HunkWriter[] = [
  // A paragraph is rewritten.
  (random) => {
    const noun = pick(random, NOUNS);
    return [
      ` ## ${capitalize(noun)}`,
      " ",
      `-The ${noun} service retries a failed call three times.`,
      `+The ${noun} service retries a failed call up to four times, waiting`,
      "+twice as long after each failure.",
      " ",
      " Every retry is logged.",
    ];
  },
  // A list grows.
  (random) => {
    const noun = pick(random, NOUNS);
    return [
      " ### Limits",
      " ",
      " - A call times out after ten seconds.",
      `+- The ${noun} queue holds at most 1,000 entries.`,
      "+- A full queue refuses new entries with a 429.",
      " ",
    ];
  },
];

/** The unchanged lines between two hunks, at least `MIN_GAP` and fewer than `MIN_GAP + GAP_SPREAD`. */
const MIN_GAP = 6;
const GAP_SPREAD = 30;

/** The fewest hunks a file gets, so every file shows several. */
const MIN_HUNKS = 3;

/**
 * Builds the hunks of a file from `writers`, picked in turn by `random`, until
 * they hold `changedLines` changed lines and at least `MIN_HUNKS` hunks. Each
 * hunk starts a seeded number of unchanged lines after the one before, and
 * its line numbers on both sides agree with the lines above it.
 */
const buildHunks = (random: Random, writers: readonly HunkWriter[], changedLines: number) => {
  const hunks: { oldStart: number; newStart: number; lines: HunkLines }[] = [];
  let oldLine = 1;
  let newLine = 1;
  let changed = 0;
  while (changed < changedLines || hunks.length < MIN_HUNKS) {
    const lines = pick(random, writers)(random);
    const gap = MIN_GAP + Math.floor(random() * GAP_SPREAD);
    oldLine += gap;
    newLine += gap;
    hunks.push({ oldStart: oldLine, newStart: newLine, lines });
    oldLine += lines.filter((line) => !line.startsWith("+")).length;
    newLine += lines.filter((line) => !line.startsWith("-")).length;
    changed += lines.filter((line) => line.startsWith("+") || line.startsWith("-")).length;
  }
  return hunks;
};

/**
 * Returns one hunk that rewrites the fields of a generated response type:
 * `fieldCount` fields come out, `fieldCount + 3` go in with their types.
 */
const writeGeneratedTypeHunk = (random: Random, fieldCount: number): HunkLines => {
  const noun = capitalize(pick(random, NOUNS));
  const field = (index: number): string => `${pick(random, FIELDS)}${String(index)}`;
  return [
    ` /** The ${noun.toLowerCase()} the API returns. */`,
    ` export interface ${noun}Response${String(Math.floor(random() * 1000))} {`,
    "   readonly id: string;",
    ...Array.from({ length: fieldCount }, (_, index) => `-  readonly ${field(index)}: string;`),
    ...Array.from(
      { length: fieldCount + 3 },
      (_, index) =>
        `+  readonly ${field(index)}${index % 4 === 0 ? "?" : ""}: ${index % 3 === 0 ? "string | null" : index % 3 === 1 ? "number" : "readonly string[]"};`,
    ),
    " }",
    " ",
  ];
};

/** Writes one hunk of rewritten generated types, with a seeded number of fields. */
const writeLargeFileHunk: HunkWriter = (random) =>
  writeGeneratedTypeHunk(random, 12 + Math.floor(random() * 19));

/** Builds the large file's hunks: `changedLines` changed lines of rewritten generated types. */
const buildLargeFileHunks = (random: Random, changedLines: number) =>
  buildHunks(random, [writeLargeFileHunk], changedLines);

/** Returns the lines of a whole TypeScript module about `noun`, with no marker in front. */
const writeModule = (noun: string): string[] => {
  const type = capitalize(noun);
  return [
    `import { ${noun}Store } from "./${noun}-store";`,
    'import { logger } from "../platform/logger";',
    "",
    `/** How a ${noun} is settled. */`,
    `export interface ${type}Options {`,
    "  readonly dryRun?: boolean;",
    "  readonly reason: string;",
    "}",
    "",
    `/** Settles the ${noun} with \`id\`, and returns how many records changed. */`,
    `export async function settle${type}(id: string, options: ${type}Options): Promise<number> {`,
    `  const record = await ${noun}Store.get(id);`,
    "  if (record === undefined) return 0;",
    `  logger.info("Settling a ${noun}", { id, reason: options.reason });`,
    "  if (options.dryRun === true) return 1;",
    `  await ${noun}Store.put({ ...record, status: "settled" });`,
    "  return 1;",
    "}",
    "",
    `/** Lists the ids of the ${noun} records that wait to be settled. */`,
    `export async function listOpen${type}Ids(): Promise<string[]> {`,
    `  const records = await ${noun}Store.list();`,
    '  return records.filter((record) => record.status === "open").map((record) => record.id);',
    "}",
    "",
    `/** Settles every open ${noun}, one after the other, and returns how many it settled. */`,
    `export async function settleAll${type}(options: ${type}Options): Promise<number> {`,
    "  let settled = 0;",
    `  for (const id of await listOpen${type}Ids()) {`,
    `    settled += await settle${type}(id, options);`,
    "  }",
    "  return settled;",
    "}",
  ];
};

/** One modified file of the world: its path, and the kinds of hunk its language gets. */
interface FileSpec {
  readonly path: string;
  readonly writers: readonly HunkWriter[];
}

const DIRECTORIES = ["billing", "orders", "platform", "accounts", "reports"] as const;

/** The 26 modified TypeScript files, named after the first 26 nouns. */
const TYPESCRIPT_FILES: FileSpec[] = NOUNS.slice(0, 26).map((noun, index) => ({
  path: `src/${DIRECTORIES[index % DIRECTORIES.length]}/${noun}.ts`,
  writers: TYPESCRIPT_HUNKS,
}));

const TSX_FILES: FileSpec[] = NOUNS.slice(0, 14).map((noun) => ({
  path: `src/ui/${capitalize(noun)}Panel.tsx`,
  writers: TSX_HUNKS,
}));

const CSS_FILES: FileSpec[] = NOUNS.slice(14, 22).map((noun) => ({
  path: `src/styles/${noun}.css`,
  writers: CSS_HUNKS,
}));

const JSON_FILES: FileSpec[] = [
  "package.json",
  "tsconfig.json",
  "src/locales/en.json",
  "config/feature-flags.json",
].map((path) => ({ path, writers: JSON_HUNKS }));

const MARKDOWN_FILES: FileSpec[] = [
  "README.md",
  "CHANGELOG.md",
  "docs/billing.md",
  "docs/webhooks.md",
].map((path) => ({ path, writers: MARKDOWN_HUNKS }));

/** How many changed lines the large file holds, about. */
const LARGE_FILE_CHANGED_LINES = 3000;

/** Builds every file's diff of the change, in a fixed order. */
const buildDiffs = (): FileDiff[] => {
  const random = buildRandom(0x5eed1205);
  const diffs: FileDiff[] = [];
  for (const spec of [
    ...TYPESCRIPT_FILES,
    ...TSX_FILES,
    ...CSS_FILES,
    ...JSON_FILES,
    ...MARKDOWN_FILES,
  ]) {
    // Between 18 and 49 changed lines: with the three special files and the large one, about 5,000 in all.
    const changedLines = 18 + Math.floor(random() * 32);
    diffs.push(buildFixtureDiff(spec.path, buildHunks(random, spec.writers, changedLines)));
  }
  diffs.push(
    buildFixtureDiff(RENAMED_FILE_PATH, buildHunks(random, TYPESCRIPT_HUNKS, 12), {
      change: "renamed",
      previousPath: "src/platform/totals.ts",
    }),
    buildFixtureDiff(
      ADDED_FILE_PATH,
      [{ oldStart: 0, newStart: 1, lines: writeModule("refund").map((line) => `+${line}`) }],
      { change: "added" },
    ),
    buildFixtureDiff(
      REMOVED_FILE_PATH,
      [{ oldStart: 1, newStart: 0, lines: writeModule("legacyCart").map((line) => `-${line}`) }],
      { change: "removed" },
    ),
    buildFixtureDiff(LARGE_FILE_PATH, buildLargeFileHunks(random, LARGE_FILE_CHANGED_LINES)),
  );
  return diffs;
};

/** Every file's diff of the change. */
export const CHANGES_PERF_DIFFS: readonly FileDiff[] = buildDiffs();

/** The lines of the large file a Review Comment sits on with `?comments=1`: deep in it, one per side. */
const COMMENTED_LINES: ReadonlyArray<{
  readonly side: ReviewCommentSide;
  readonly atLeast: number;
}> = [
  { side: "new", atLeast: 1400 },
  { side: "old", atLeast: 2600 },
];

/**
 * Returns a Review Comment of the benchmark's thread on each of
 * `COMMENTED_LINES` of the large file: the first changed line of that side at
 * or past its number, quoted as the patch has it, so it is placed there.
 */
export const buildChangesPerfComments = (): readonly ReviewComment[] => {
  const patch = CHANGES_PERF_DIFFS.find((diff) => diff.path === LARGE_FILE_PATH)!.patch!;
  let oldLine = 0;
  let newLine = 0;
  const found = new Map<ReviewCommentSide, { line: number; text: string }>();
  for (const text of patch.split("\n")) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(text);
    if (hunk !== null) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      continue;
    }
    const side = text.startsWith("+") ? "new" : text.startsWith("-") ? "old" : undefined;
    const line = side === "new" ? newLine : oldLine;
    const wanted = COMMENTED_LINES.find((each) => each.side === side);
    if (side !== undefined && wanted !== undefined && !found.has(side) && line >= wanted.atLeast) {
      found.set(side, { line, text: text.slice(1) });
    }
    if (!text.startsWith("-")) newLine += 1;
    if (!text.startsWith("+")) oldLine += 1;
  }
  return COMMENTED_LINES.map(({ side }, index) => {
    const { line, text } = found.get(side)!;
    return {
      id: `01a24410-0000-7000-8000-${String(index + 1).padStart(12, "0")}`,
      sessionId: CHANGES_PERF_THREAD.id,
      anchor: {
        kind: "workspaceDiff",
        checkoutId: CHECKOUT_ID,
        path: LARGE_FILE_PATH,
        side,
        startLine: line,
        endLine: line,
        excerpt: text,
      },
      body:
        side === "new"
          ? "This field is optional in the schema; keep it optional here."
          : "The old name is still read by the mobile client. Keep an alias for one release.",
      state: "open",
      createdAt: "2026-09-10T09:03:40.000Z",
      createdBy: "user",
      updatedAt: "2026-09-10T09:03:40.000Z",
    };
  });
};

/** Answers after `ms` milliseconds, or at once when `ms` is 0. */
const answerAfter = async <Answer>(ms: number, answer: () => Answer): Promise<Answer> => {
  if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
  return answer();
};

/**
 * Returns the handlers of the benchmark's controller. Those that make the
 * diff are `GET .../changes`, the list of files, `GET .../file-diff`, one
 * file's diff, and `POST .../file-diffs`, several files' diffs. The last
 * answers after `fileMs + pathMs * (paths - 1)` milliseconds, and answers
 * every path it is asked, so it never leaves a suffix unanswered. A change of
 * the read API that fetches the diffs another way adds its handler beside
 * them.
 */
export function buildChangesPerfWorld({
  listMs,
  fileMs,
  pathMs,
  comments,
}: ChangesPerfDelays & {
  /** Whether the thread has Review Comments deep in the large file (`buildChangesPerfComments`). */
  readonly comments: boolean;
}): Record<string, Handler> {
  const threadPath = `/api/v1/sessions/${CHANGES_PERF_THREAD.id}`;
  let layout: "stacked" | "split" = "stacked";
  const readSettings = () => ({
    body: { controller: {}, user: layout === "split" ? { "ui.diff.layout": "split" } : {} },
  });
  return {
    [`GET ${threadPath}`]: { body: CHANGES_PERF_THREAD },
    [`GET ${threadPath}/subagents`]: { body: { items: [] } },
    [`GET ${threadPath}/transcript`]: { body: { items: [] } },
    [`GET ${threadPath}/inputs`]: { body: { items: [] } },
    [`GET ${threadPath}/skills`]: { body: { items: [], skipped: [] } },
    [`GET ${threadPath}/review-comments`]: {
      body: { items: comments ? buildChangesPerfComments() : [] },
    },
    "GET /api/v1/settings": readSettings,
    // The layout switch saves its choice, and the next read of the settings shows it.
    "PATCH /api/v1/settings": (call) => {
      const saved = (call.body as { user?: { "ui.diff.layout"?: "stacked" | "split" } }).user?.[
        "ui.diff.layout"
      ];
      if (saved !== undefined) layout = saved;
      return readSettings();
    },
    [`GET /api/v1/workspaces/${WORKSPACE.id}/changes`]: () =>
      answerAfter(listMs, () => ({ body: buildFixtureChanges(CHECKOUT_ID, CHANGES_PERF_DIFFS) })),
    [`GET /api/v1/workspaces/${WORKSPACE.id}/file-diff`]: (call) =>
      answerAfter(fileMs, () => {
        const path = new URLSearchParams(call.search).get("path");
        const diff = CHANGES_PERF_DIFFS.find((each) => each.path === path);
        return diff === undefined
          ? { status: 404, body: buildErrorBody("not_found", `no file ${String(path)}`) }
          : { body: diff };
      }),
    [`POST /api/v1/workspaces/${WORKSPACE.id}/file-diffs`]: (call) => {
      const { paths } = call.body as { readonly paths: readonly string[] };
      return answerAfter(fileMs + pathMs * (paths.length - 1), () => ({
        body: {
          results: paths.map((path) => {
            const diff = CHANGES_PERF_DIFFS.find((each) => each.path === path);
            return diff === undefined
              ? { _tag: "failed", path, message: "It did not change in this scope." }
              : { _tag: "read", file: diff };
          }),
        },
      }));
    },
  };
}
