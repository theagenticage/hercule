/**
 * Tests the thread's Entity surface and the Changes surface's pull request
 * overlay against a stubbed controller (spec 14 §Change views on the thread
 * surface): how the pane offers a promoted entity; Reference mode, which
 * says when its source asked to wait, reads it once and again on Refresh;
 * Review mode's Checks, Review Threads and "Add all to message" with its
 * guards, its files and pages; a composer chip of a comment on an entity's
 * diff, on a thread with no workspace; and the overlay of the branch's pull
 * request's threads on the Changes surface.
 *
 * jsdom draws no shadow root the diff library could fill, so the adapter
 * (`DiffView`) is replaced by a stand-in that draws the notes it is given, in
 * order, and a button that stands for the gutter's "+" on line 2. The real
 * library is driven against the compiled binary in a browser.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { buildFileDiffHandler, buildFileDiffsHandler } from "@hercule/client-core/testing";
import type {
  EntityChanges,
  FileDiff,
  Resource,
  ReviewComment,
  ReviewThread,
  Session,
  TaskLinkedEntity,
  Workspace,
  WorkspaceChanges,
} from "@hercule/contract";
import type { SidePaneTab } from "@hercule/client-core";
import {
  buildErrorBody,
  buildMainProfile,
  renderApp,
  stubApi,
  type Call,
  type Handler,
} from "../../../../app/testing";
import type { DiffCommenting, DiffNote } from "../../../../screens/changes/diff-view";
import {
  ACCOUNT_STARTED,
  PROFILE_STARTED,
  RUNNER_STARTED,
  SESSION_ID,
  buildController,
  buildReviewCommentHandlers,
  buildSession,
} from "./-fixtures";

vi.mock("../../../../screens/changes/diff-view", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../../../screens/changes/diff-view")>();
  return {
    ...original,
    preloadDiffHighlighter: () => Promise.resolve(),
    DiffView: ({
      notes,
      commenting,
    }: {
      readonly notes: readonly DiffNote[];
      readonly commenting: DiffCommenting | undefined;
    }) => (
      <div data-stub-diff="">
        {notes.map((note) => (
          <div key={note.key} data-note={`${note.side}:${String(note.line)}`}>
            {note.content}
          </div>
        ))}
        {commenting === undefined ? null : (
          <button
            type="button"
            onClick={() => {
              commenting.onComment({ side: "new", startLine: 2, endLine: 2 });
            }}
          >
            Comment on line 2
          </button>
        )}
      </div>
    ),
  };
});

// Every file is near the screen: jsdom has no IntersectionObserver.
vi.mock("../../../../screens/changes/use-file-diffs", () => ({
  CHANGES_SCROLLER_ATTRIBUTE: "data-changes-scroller",
  useNearViewport: () => true,
}));

afterEach(() => {
  vi.restoreAllMocks();
  sessionStorage.clear();
});

const AT = "2026-09-10T09:10:00.000Z";
const TASK_ID = "01a06d02-7500-7000-8000-000000000001";
const WORKSPACE_ID = "01a06d02-7200-7000-8000-000000000002";
const CHECKOUT_ID = "01a06d02-7300-7000-8000-000000000002";
const RESOURCE_ID = "01a06d02-7100-7000-8000-000000000001";
const BRANCH = "hercule/thread-3f1";
const REMOTE = "github.com/acme/webshop";

const WORKSPACE: Workspace = {
  id: WORKSPACE_ID,
  runnerId: RUNNER_STARTED.id,
  kind: "ephemeral",
  status: "ready",
  ownership: "managed",
  retentionPolicy: "manual",
  path: null,
  observedAt: null,
  warnings: [],
  checkouts: [
    {
      checkoutId: CHECKOUT_ID,
      resourceId: RESOURCE_ID,
      form: "worktree",
      subdirectory: null,
      branch: BRANCH,
      defaultBranch: "main",
      headCommit: null,
      baseCommit: null,
      startingRevision: null,
      baseBranch: null,
      changeTotals: null,
    },
  ],
  designatedConnectionId: null,
  message: null,
  sessionIds: [SESSION_ID],
  keptUntil: null,
  diskUsage: null,
  diskUsageError: null,
  createdAt: AT,
  provisionedAt: AT,
  lastUsedAt: AT,
  disposedAt: null,
};

/** The repository the workspace checks out, on the pull request's remote. */
const RESOURCE: Resource = {
  id: RESOURCE_ID,
  kind: "repo",
  remote: `https://${REMOTE}.git`,
  canonicalRemote: REMOTE,
  label: null,
  connectionId: null,
  setupCommand: null,
  workspaceInclude: false,
  projectIds: [],
  createdAt: AT,
  updatedAt: AT,
};

/** The thread, on the Task, in the workspace; its work key is the Task's id. */
const THREAD: Session = buildSession({ taskId: TASK_ID, workspaceId: WORKSPACE_ID });

const PATH = "src/cart.ts";

/** The new side: 1 `const total`, 2 `const fee = 2;`, 3 `const tax = 3;`, 4 the export. */
const DIFF: FileDiff = {
  path: PATH,
  previousPath: null,
  change: "modified",
  additions: 2,
  deletions: 1,
  binary: false,
  revision: "r1",
  patch: [
    `diff --git a/${PATH} b/${PATH}`,
    `--- a/${PATH}`,
    `+++ b/${PATH}`,
    "@@ -1,3 +1,4 @@",
    " const total = 0;",
    "-const fee = 1;",
    "+const fee = 2;",
    "+const tax = 3;",
    " export { total };",
    "",
  ].join("\n"),
};

/** What the pull request and the error share. */
const LINKED: TaskLinkedEntity = {
  id: "01a06d02-7500-7000-8000-000000000002",
  ref: "github:pr:acme/webshop#87",
  kind: "github/pull-request",
  noun: "Pull request",
  identifier: "#87",
  title: "Charge the fee",
  url: "https://github.com/acme/webshop/pull/87",
  status: { shape: "ring", tone: "active", label: "Open", norm: true },
  facts: [],
  pace: "slow",
  access: "ok",
  hasChangeReview: true,
};

/** The pull request whose head is the thread's branch. */
const PULL_REQUEST: TaskLinkedEntity = {
  ...LINKED,
  repository: { target: { remote: REMOTE }, head: { remote: REMOTE, branch: BRANCH } },
};

/** A Sentry error, which has no change to review. */
const ERROR: TaskLinkedEntity = {
  ...LINKED,
  id: "01a06d02-7500-7000-8000-000000000003",
  ref: "sentry:issue:WEBSHOP-1",
  kind: "sentry/issue",
  noun: "Error",
  identifier: "WEBSHOP-1",
  title: "TypeError: fee is undefined",
  url: "https://sentry.io/issues/1",
  hasChangeReview: false,
};

/** Builds a thread on `PATH` about the new side's `line`, whose hunk ends with `hunkLines`. */
const buildThread = (
  id: string,
  line: number,
  hunkLines: readonly string[],
  over: Partial<ReviewThread> = {},
): ReviewThread => ({
  id,
  path: PATH,
  side: "new",
  startLine: null,
  line,
  originalLine: line,
  resolved: false,
  outdated: false,
  diffHunk: ["@@ -1,3 +1,4 @@", ...hunkLines].join("\n"),
  comments: [
    {
      author: { name: "marta-vos" },
      body: `About ${id}.`,
      createdAt: "2026-09-10T09:00:00.000Z",
      url: `https://github.com/acme/webshop/pull/87#discussion_${id}`,
    },
  ],
  ...over,
});

/** On the tax line, numbered 9 at the source: placed by its text, at line 3. */
const TAX = buildThread("tax", 9, [
  " const total = 0;",
  "-const fee = 1;",
  "+const fee = 2;",
  "+const tax = 3;",
]);
/** On a line the diff no longer holds: in the outdated strip. */
const GONE = buildThread("gone", 2, [" const total = 0;", "+const fee = 5;"], { outdated: true });
/** Resolved: folded in Review mode, left out of the overlay and the counts. */
const DONE = buildThread("done", 2, [" const total = 0;", "-const fee = 1;", "+const fee = 2;"], {
  resolved: true,
});

const ENTITY_CHANGES: EntityChanges = {
  base: "4f1c2a9e0b7d3c5a6e8f9b0a1c2d3e4f5a6b7c8d",
  head: "9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d",
  additions: 2,
  deletions: 1,
  files: [DIFF],
  truncated: false,
};

/** The pull request's blocks: its change with its checks' totals, its checks, its description. */
const PR_BLOCKS = {
  blocks: [
    {
      type: "change",
      from: BRANCH,
      to: "main",
      files: 1,
      additions: 2,
      deletions: 1,
      commits: 2,
      checks: { failed: 1, pending: 0, passed: 3 },
    },
    {
      type: "checks",
      rows: [{ name: "unit tests", state: "failed", log: "expected 2, got 1" }],
      passed: 3,
      omitted: 0,
    },
    { type: "text", title: "Description", markdown: "Charges the fee at checkout." },
  ],
};

const SOURCE = `/api/v1/external-entities/${PULL_REQUEST.id}`;
const ERROR_SOURCE = `/api/v1/external-entities/${ERROR.id}`;
const COMMENTS_PATH = `/api/v1/sessions/${SESSION_ID}/review-comments`;

/** The checkout's own read: the one file the pull request changes too. */
const CHECKOUT_CHANGES: WorkspaceChanges = {
  checkoutId: CHECKOUT_ID,
  scope: { kind: "branch" },
  base: "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b",
  head: "9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d",
  files: [
    {
      path: PATH,
      previousPath: null,
      change: "modified",
      additions: 2,
      deletions: 1,
      binary: false,
      revision: "r1",
    },
  ],
  additions: 2,
  deletions: 1,
  truncated: false,
  commits: [],
};

/** Returns the session's comment, in `state`, that quotes the thread `threadId` of the pull request. */
const buildQuote = (
  id: string,
  threadId: string,
  state: ReviewComment["state"],
  path = PATH,
): ReviewComment => ({
  id,
  sessionId: SESSION_ID,
  anchor: {
    kind: "entityDiff",
    entityId: PULL_REQUEST.id,
    path,
    side: "new",
    startLine: 9,
    endLine: 9,
    excerpt: "const tax = 3;",
  },
  body: `marta-vos: About ${threadId}.`,
  origin: {
    entityId: PULL_REQUEST.id,
    entityRef: PULL_REQUEST.ref,
    externalThreadId: threadId,
    author: { name: "marta-vos" },
    url: `https://github.com/acme/webshop/pull/87#discussion_${threadId}`,
  },
  state,
  createdAt: AT,
  createdBy: "user",
  updatedAt: AT,
});

const QUOTE_ID = "01a23c00-0000-7000-8000-0000000000e2";

/** Stores the work's side pane as open on `tab`, so the thread opens with it shown. */
const showTab = (tab: SidePaneTab, workKey = TASK_ID): void => {
  sessionStorage.setItem(
    "hercule.side-pane.works",
    JSON.stringify([[workKey, { open: true, tabs: [tab], shown: tab, maximized: false }]]),
  );
};

/**
 * Opens the thread `session`, whose Task links `linked` and whose controller
 * holds `comments`, with the composer's account, model, runner and profile.
 * `handlers` answer more reads, over the pull request's and the error's
 * sources.
 */
const openThread = async ({
  session = THREAD,
  linked = [PULL_REQUEST, ERROR],
  comments = [],
  handlers = {},
}: {
  readonly session?: Session;
  readonly linked?: readonly TaskLinkedEntity[];
  readonly comments?: ReviewComment[];
  readonly handlers?: Readonly<Record<string, Handler>>;
} = {}) => {
  const api = stubApi(
    buildController(
      { session, subagents: [] },
      {
        "GET /api/v1/provider-accounts": { body: [ACCOUNT_STARTED] },
        "GET /api/v1/model-profiles": { body: [buildMainProfile([ACCOUNT_STARTED])] },
        "GET /api/v1/runners": { body: { items: [RUNNER_STARTED] } },
        "GET /api/v1/profiles": { body: { items: [PROFILE_STARTED] } },
        "GET /api/v1/workspaces": { body: { items: [WORKSPACE] } },
        "GET /api/v1/resources": { body: { items: [RESOURCE] } },
        "GET /api/v1/projects": { body: { items: [] } },
        "GET /api/v1/sessions": { body: { items: [session] } },
        [`GET /api/v1/tasks/${TASK_ID}`]: {
          body: {
            id: TASK_ID,
            title: "Charge the fee",
            description: "",
            leadSessionId: SESSION_ID,
            status: "open",
            stage: "building",
            priority: "normal",
            labels: [],
            provenance: [],
            createdAt: AT,
            updatedAt: AT,
            statusChangedAt: AT,
            stageChangedAt: AT,
          },
        },
        [`GET /api/v1/tasks/${TASK_ID}/external-entities`]: { body: { items: linked } },
        [`GET ${SOURCE}/blocks`]: { body: PR_BLOCKS },
        [`GET ${SOURCE}/changes`]: { body: ENTITY_CHANGES },
        [`GET ${SOURCE}/review-threads`]: {
          body: { threads: [TAX, GONE, DONE], truncated: false },
        },
        [`GET ${ERROR_SOURCE}/blocks`]: {
          body: { blocks: [{ type: "text", markdown: "TypeError at **cart.ts:3**" }] },
        },
        [`GET /api/v1/workspaces/${WORKSPACE_ID}/changes`]: { body: CHECKOUT_CHANGES },
        [`GET /api/v1/workspaces/${WORKSPACE_ID}/file-diff`]: buildFileDiffHandler(() => DIFF),
        [`POST /api/v1/workspaces/${WORKSPACE_ID}/file-diffs`]: buildFileDiffsHandler(() => DIFF),
        ...buildReviewCommentHandlers(session.id, comments),
        ...handlers,
      },
    ),
  );
  const app = await renderApp({ path: `/threads/${session.id}`, api: api.fetch, token: "held" });
  return { ...app, api, calls: api.calls };
};

/** Returns the requests sent to `method` `path`, oldest first. */
const readCalls = (calls: readonly Call[], method: string, path: string): readonly Call[] =>
  calls.filter((call) => call.method === method && call.path === path);

/** Waits until the element `selector` finds is drawn, and returns it. */
const findDrawn = (selector: string): Promise<HTMLElement> =>
  waitFor(() => {
    const found = document.querySelector<HTMLElement>(selector);
    expect(found).not.toBeNull();
    return found!;
  });

const PR_TAB: SidePaneTab = { kind: "entity", entityId: PULL_REQUEST.id };

describe("Entity: opening it", () => {
  it("offers the promoted pull request with the key P, named by its identifier", async () => {
    const user = userEvent.setup();
    await openThread();
    await user.click(await screen.findByRole("button", { name: "Show the side pane" }));
    const pane = await screen.findByRole("complementary", { name: "Side pane" });
    const chooser = within(pane).getByRole("region", { name: "Open a surface" });
    const row = await within(chooser).findByRole("button", { name: /#87/ });
    expect(row.getAttribute("aria-keyshortcuts")).toBe("P");

    await user.keyboard("p");
    expect(await within(pane).findByRole("tab", { name: "#87", selected: true })).not.toBeNull();
    expect(await within(pane).findByRole("heading", { name: "#87 Charge the fee" })).not.toBeNull();
  });
});

describe("Entity: Reference mode", () => {
  it("says the source asked to wait, reads it once, and draws it once Refresh reads it", async () => {
    const user = userEvent.setup();
    showTab({ kind: "entity", entityId: ERROR.id });
    let limited = true;
    const { calls } = await openThread({
      handlers: {
        [`GET ${ERROR_SOURCE}/blocks`]: () =>
          limited
            ? {
                status: 409,
                body: {
                  error: {
                    code: "invalid_state",
                    message: "Sentry asked to wait 40 seconds before it is read again.",
                    details: { reason: "rate-limited" },
                  },
                },
              }
            : { body: { blocks: [{ type: "text", markdown: "TypeError at **cart.ts:3**" }] } },
      },
    });

    await screen.findByText("The source asked Hercule to wait");
    expect(
      screen.getByText("Sentry asked to wait 40 seconds before it is read again."),
    ).not.toBeNull();
    expect(
      screen.getByRole("heading", { name: "WEBSHOP-1 TypeError: fee is undefined" }),
    ).not.toBeNull();
    expect(readCalls(calls, "GET", `${ERROR_SOURCE}/blocks`)).toHaveLength(1);

    limited = false;
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByText("cart.ts:3")).not.toBeNull();
    expect(screen.queryByText("The source asked Hercule to wait")).toBeNull();
    expect(readCalls(calls, "GET", `${ERROR_SOURCE}/blocks`)).toHaveLength(2);
    // Nothing of the diff's library or a change review's reads.
    expect(calls.filter((call) => call.path.startsWith(SOURCE))).toEqual([]);
  });

  it("reads the source again on a push that names the thing, and not on one that names another", async () => {
    showTab({ kind: "entity", entityId: ERROR.id });
    const { calls, live } = await openThread();
    await screen.findByText("cart.ts:3");
    const reads = (): number => readCalls(calls, "GET", `${ERROR_SOURCE}/blocks`).length;
    expect(reads()).toBe(1);

    act(() => {
      live.push("externalEntity", { _tag: "invalidate", ids: [PULL_REQUEST.id], kind: "updated" });
    });
    act(() => {
      live.push("externalEntity", { _tag: "invalidate", ids: [ERROR.id], kind: "updated" });
    });
    await waitFor(() => {
      expect(reads()).toBe(2);
    });
  });
});

describe("Entity: Review mode", () => {
  it("draws the Checks, the Review Threads and the folded description in that order, then the files", async () => {
    const user = userEvent.setup();
    showTab(PR_TAB);
    await openThread();

    const checks = await screen.findByRole("region", { name: "Checks" });
    expect(checks.textContent).toContain("1 failed · 3 passed");
    expect(within(checks).getByText("unit tests")).not.toBeNull();
    const threads = screen.getByRole("region", { name: "Review threads" });
    const description = screen.getByRole("region", { name: "Description" });
    expect(description.textContent).toContain("Charges the fee at checkout.");
    expect(checks.compareDocumentPosition(threads)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(threads.compareDocumentPosition(description)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);

    // The checks unfold to their logs; the head names the branches and the totals.
    await user.click(within(checks).getByRole("button", { name: /Checks/ }));
    expect(within(checks).getByText("expected 2, got 1")).not.toBeNull();
    expect(screen.getByText(BRANCH, { selector: "code" })).not.toBeNull();

    // Three toggles: the files, the layout and wrap; no Viewed, no whitespace.
    const toolbar = screen.getByRole("toolbar", { name: "Files" });
    expect(within(toolbar).getByRole("button", { name: "1 file, show the list" })).not.toBeNull();
    expect(within(toolbar).getByRole("radio", { name: "Split" })).not.toBeNull();
    expect(within(toolbar).getByRole("button", { name: "Wrap lines" })).not.toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByText(/whitespace/i)).toBeNull();
  });

  it("places each open thread at the lines it quotes, folds a resolved one, and counts the file's open threads", async () => {
    showTab(PR_TAB);
    await openThread();

    const placed = await findDrawn('[data-note="new:3"] [data-thread-id="tax"]');
    expect(within(placed).getByText("About tax.")).not.toBeNull();
    const strip = screen.getByRole("group", { name: "Outdated review threads" });
    expect(strip.textContent).toContain("1 review thread quotes lines this diff does not hold.");
    expect(within(strip).getByText("About gone.")).not.toBeNull();
    // The resolved thread is folded to its head and its first line, cut to one line.
    const resolved = document.querySelector<HTMLElement>('[data-thread-id="done"]')!;
    expect(within(resolved).getByText("About done.").classList.contains("truncate")).toBe(true);
    expect(screen.getByRole("img", { name: "2 open review threads" })).not.toBeNull();
  });

  it("adds a thread to the next message with its origin, and includes the open comment that already quotes it", async () => {
    const user = userEvent.setup();
    showTab(PR_TAB);
    const twin = buildQuote(QUOTE_ID, "gone", "open");
    const { calls } = await openThread({ comments: [twin] });

    const tax = await findDrawn('[data-thread-id="tax"]');
    await user.click(within(tax).getByRole("button", { name: "+ Add to message" }));
    await waitFor(() => {
      expect(readCalls(calls, "POST", COMMENTS_PATH).map((call) => call.body)).toEqual([
        {
          anchor: {
            kind: "entityDiff",
            entityId: PULL_REQUEST.id,
            path: PATH,
            side: "new",
            startLine: 9,
            endLine: 9,
            excerpt: "const tax = 3;",
          },
          body: "marta-vos: About tax.",
          origin: {
            entityId: PULL_REQUEST.id,
            entityRef: PULL_REQUEST.ref,
            externalThreadId: "tax",
            author: { name: "marta-vos" },
            url: "https://github.com/acme/webshop/pull/87#discussion_tax",
          },
        },
      ]);
    });
    await within(tax).findByRole("button", { name: "✓ In next message" });

    const gone = document.querySelector<HTMLElement>('[data-thread-id="gone"]')!;
    await user.click(within(gone).getByRole("button", { name: "+ Add to message" }));
    await within(gone).findByRole("button", { name: "✓ In next message" });
    expect(readCalls(calls, "PATCH", `/api/v1/review-comments/${QUOTE_ID}`)).toHaveLength(1);
    // The quoting comment is the thread's card, never a card of its own.
    expect(screen.queryByText("marta-vos: About gone.", { selector: "p" })).toBeNull();
  });
});

describe("Entity: Review Threads", () => {
  it("lists the open threads newest first, adds all not in the message yet, and folds the resolved", async () => {
    const user = userEvent.setup();
    showTab(PR_TAB);
    // The thread about the whole file can be listed, never quoted. A row shows its text plain.
    const plain = buildThread("whole", 1, []);
    const whole = buildThread("whole", 1, [], {
      line: null,
      originalLine: null,
      comments: [{ ...plain.comments[0]!, body: "**About** `whole`." }],
    });
    const { calls } = await openThread({
      comments: [buildQuote(QUOTE_ID, "gone", "open")],
      handlers: {
        [`GET ${SOURCE}/review-threads`]: {
          body: { threads: [TAX, GONE, whole, DONE], truncated: false },
        },
      },
    });

    const section = await screen.findByRole("region", { name: "Review threads" });
    await within(section).findByText("3 open");
    expect(
      [...section.querySelectorAll("[data-thread-row]")].map((row) => row.textContent),
    ).toEqual([
      "cart.ts:9marta-vosAbout tax.",
      "cart.ts:2marta-vosAbout gone.",
      "cart.tsmarta-vosAbout whole.About the whole file",
    ]);

    await user.click(within(section).getByRole("button", { name: "+ Add all to message" }));
    await waitFor(() => {
      expect(
        readCalls(calls, "POST", COMMENTS_PATH).map(
          (call) => (call.body as ReviewComment).origin?.externalThreadId,
        ),
      ).toEqual(["tax"]);
    });
    await waitFor(() => {
      expect(readCalls(calls, "PATCH", `/api/v1/review-comments/${QUOTE_ID}`)).toHaveLength(1);
    });
    // The rows and the margin's cards say the same, and nothing is left to add.
    await within(section).findByRole("button", {
      name: "Take the thread on cart.ts:9 out of the next message",
    });
    await within(document.querySelector<HTMLElement>('[data-thread-id="tax"]')!).findByRole(
      "button",
      { name: "✓ In next message" },
    );
    expect(within(section).queryByRole("button", { name: "+ Add all to message" })).toBeNull();

    await user.click(within(section).getByRole("button", { name: "1 resolved" }));
    expect(within(section).getByText("About done.")).not.toBeNull();
  });

  it("says why a row's write was refused, on that row", async () => {
    const user = userEvent.setup();
    showTab(PR_TAB);
    await openThread({
      handlers: {
        [`POST ${COMMENTS_PATH}`]: {
          status: 404,
          body: buildErrorBody("not_found", "The thread is gone."),
        },
      },
    });

    const section = await screen.findByRole("region", { name: "Review threads" });
    await user.click(
      await within(section).findByRole("button", {
        name: "Add the thread on cart.ts:9 to the next message",
      }),
    );
    const alert = await within(section).findByRole("alert");
    expect(alert.textContent).toBe("The thread is gone.");
    expect(alert.previousElementSibling?.getAttribute("data-thread-row")).toBe("tax");
  });
});

describe("Entity: Review mode's files", () => {
  it("shows and hides the list of files from the toolbar's N files", async () => {
    const user = userEvent.setup();
    showTab(PR_TAB);
    await openThread();

    await user.click(await screen.findByRole("button", { name: "1 file, show the list" }));
    const list = screen.getByRole("navigation", { name: "Changed files" });
    expect(within(list).getByText("cart.ts")).not.toBeNull();
    await user.click(screen.getByRole("button", { name: "1 file, hide the list" }));
    expect(screen.queryByRole("navigation", { name: "Changed files" })).toBeNull();
  });
});

describe("Entity: a chip of a comment on an entity's diff", () => {
  it("opens the Entity tab on a thread with no workspace, and shows the comment in the strip above the files", async () => {
    const user = userEvent.setup();
    // A Task's thread with no workspace: its work key is the Task's id all the same.
    const session = buildSession({ taskId: TASK_ID, workspaceId: null });
    const later: ReviewComment = {
      id: "01a23c00-0000-7000-8000-0000000000e3",
      sessionId: SESSION_ID,
      anchor: { ...buildQuote(QUOTE_ID, "none", "included", "src/later.ts").anchor },
      body: "Check this file too.",
      state: "included",
      createdAt: AT,
      createdBy: "user",
      updatedAt: AT,
    };
    await openThread({
      session,
      comments: [later],
      handlers: { [`GET ${SOURCE}/changes`]: { body: { ...ENTITY_CHANGES, nextCursor: "2" } } },
    });

    const chips = await screen.findByRole("group", { name: "Review comments in the next message" });
    const chip = within(chips).getByRole("button", { name: /^later\.ts:9/ });
    expect(chip.hasAttribute("disabled")).toBe(false);
    await user.click(chip);

    expect(await screen.findByRole("tab", { name: "#87", selected: true })).not.toBeNull();
    await waitFor(() => {
      expect((document.activeElement as HTMLElement | null)?.getAttribute("data-comment-id")).toBe(
        later.id,
      );
    });
    expect(
      document.activeElement?.closest('[aria-label="Comments on files not listed"]')?.textContent,
    ).toContain("on files not read yet");
  });
});

describe("Changes: the pull request overlay", () => {
  it("overlays the branch's pull request's open threads by their text, counted with the source's mark", async () => {
    showTab({ kind: "changes", workspaceId: WORKSPACE_ID, checkoutId: CHECKOUT_ID });
    await openThread({ comments: [buildQuote(QUOTE_ID, "tax", "sent")] });

    const tax = await findDrawn('[data-note="new:3"] [data-thread-id="tax"]');
    // A thread a message already carried says so, and has no second card.
    expect(within(tax).getByText("Sent")).not.toBeNull();
    expect(screen.queryByText("marta-vos: About tax.", { selector: "p" })).toBeNull();
    // The resolved thread shows folded to its head; the header counts the open ones beside the source's mark.
    const done = document.querySelector<HTMLElement>('[data-thread-id="done"]');
    expect(done).not.toBeNull();
    expect(within(done!).getByText("About done.").classList.contains("truncate")).toBe(true);
    const count = screen.getByRole("img", { name: "2 open review threads" });
    expect(count.querySelector("svg")).not.toBeNull();
    expect(count.className).not.toContain("text-attn");
  });

  it("adds an overlaid thread to the next message from its card", async () => {
    const user = userEvent.setup();
    showTab({ kind: "changes", workspaceId: WORKSPACE_ID, checkoutId: CHECKOUT_ID });
    const { calls } = await openThread();

    const tax = await findDrawn('[data-note="new:3"] [data-thread-id="tax"]');
    await user.click(within(tax).getByRole("button", { name: "+ Add to message" }));
    await within(tax).findByRole("button", { name: "✓ In next message" });
    expect(
      readCalls(calls, "POST", COMMENTS_PATH).map(
        (call) => (call.body as ReviewComment).origin?.externalThreadId,
      ),
    ).toEqual(["tax"]);
    const chips = screen.getByRole("group", { name: "Review comments in the next message" });
    expect(within(chips).getByText("marta-vos: About tax.")).not.toBeNull();
  });
});

/**
 * Pushes that something changed about `entityId`, as the controller does
 * after a poll saw it, and waits until the app has taken it: the live client
 * hands a push on a moment after it arrives.
 */
const pushEntity = async (
  live: { push: (topic: string, message: unknown) => void },
  entityId: string,
): Promise<void> => {
  await act(async () => {
    live.push("externalEntity", { _tag: "invalidate", ids: [entityId], kind: "updated" });
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
};

describe("Entity: a closed tab", () => {
  it("reads nothing while closed, and reads again on opening after a push named the thing", async () => {
    const user = userEvent.setup();
    const subagents: SidePaneTab = { kind: "subagents" };
    sessionStorage.setItem(
      "hercule.side-pane.works",
      JSON.stringify([
        [TASK_ID, { open: true, tabs: [PR_TAB, subagents], shown: PR_TAB, maximized: false }],
      ]),
    );
    const { calls, live } = await openThread();
    await screen.findByRole("region", { name: "Review threads" });
    const reads = (): readonly number[] =>
      ["blocks", "changes", "review-threads"].map(
        (what) => readCalls(calls, "GET", `${SOURCE}/${what}`).length,
      );
    expect(reads()).toEqual([1, 1, 1]);

    // Away and back with nothing pushed reads nothing.
    await user.click(screen.getByRole("tab", { name: "Subagents" }));
    await user.click(screen.getByRole("tab", { name: "#87" }));
    await screen.findByRole("region", { name: "Review threads" });
    expect(reads()).toEqual([1, 1, 1]);

    await user.click(screen.getByRole("tab", { name: "Subagents" }));
    await pushEntity(live, PULL_REQUEST.id);
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(reads()).toEqual([1, 1, 1]);

    await user.click(screen.getByRole("tab", { name: "#87" }));
    await waitFor(() => {
      expect(reads()).toEqual([2, 2, 2]);
    });
  });
});

describe("Entity: what the work links, not read yet", () => {
  it("says why the links could not be read, and draws the thing once Retry reads them", async () => {
    const user = userEvent.setup();
    showTab(PR_TAB);
    let failing = true;
    await openThread({
      handlers: {
        [`GET /api/v1/tasks/${TASK_ID}/external-entities`]: () =>
          failing
            ? { status: 503, body: buildErrorBody("unavailable", "The controller is busy.") }
            : { body: { items: [PULL_REQUEST, ERROR] } },
      },
    });

    const alert = await screen.findByRole("alert", { name: "" });
    expect(alert.textContent).toContain("Could not read what this work links");
    expect(alert.textContent).toContain("is not serving (HTTP 503)");
    expect(screen.queryByText("Not linked to this work")).toBeNull();
    failing = false;
    await user.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("heading", { name: "#87 Charge the fee" })).not.toBeNull();
  });
});
