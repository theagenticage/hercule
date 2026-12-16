/**
 * Tests the thread's Changes surface and its Review Comments against a
 * stubbed controller (spec 14 §Change views on the thread surface): how the
 * pane opens it, its scopes and Refresh, each comment under the lines it
 * quotes or in a strip, the form the gutter opens and Esc in it, the keys n,
 * p and a, a tab pinned to another workspace than the thread's, the
 * composer's chips and what Send sends, a queued input's chips, and the
 * sent message's review fold.
 *
 * jsdom draws no shadow root the diff library could fill, so the adapter
 * (`DiffView`) is replaced by a stand-in that draws the notes it is given, in
 * order, and a button that stands for the gutter's "+" on line 2. The real
 * library is driven against the compiled binary in a browser.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { queryKeys } from "@hercule/client-core";
import { buildFileDiffHandler, buildFileDiffsHandler } from "@hercule/client-core/testing";
import type {
  FileDiff,
  Input,
  ReviewComment,
  Session,
  TranscriptRow,
  Workspace,
  WorkspaceChanges,
} from "@hercule/contract";
import {
  buildMainProfile,
  renderApp,
  stubApi,
  type Answer,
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
const WORKSPACE_ID = "01a06d02-7200-7000-8000-000000000002";
const CHECKOUT_ID = "01a06d02-7300-7000-8000-000000000002";
const OTHER_WORKSPACE_ID = "01a06d02-7200-7000-8000-000000000003";
const OTHER_CHECKOUT_ID = "01a06d02-7300-7000-8000-000000000003";

const buildWorkspace = (id: string, checkoutId: string): Workspace => ({
  id,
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
      checkoutId,
      resourceId: "01a06d02-7100-7000-8000-000000000001",
      form: "worktree",
      subdirectory: null,
      branch: "hercule/thread-3f1",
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
});

/** The thread's workspace, whose one checkout the Changes tab shows. */
const WORKSPACE = buildWorkspace(WORKSPACE_ID, CHECKOUT_ID);
/** Another workspace, whose tab the thread cannot comment on. */
const OTHER_WORKSPACE = buildWorkspace(OTHER_WORKSPACE_ID, OTHER_CHECKOUT_ID);

/** The thread, which works in `WORKSPACE`; its work key is the workspace's id. */
const THREAD: Session = buildSession({ status: "idle", workspaceId: WORKSPACE_ID });

const PATH = "src/cart.ts";
const IMAGE = "assets/logo.png";

/** The new side: 1 `const total`, 2 `const fee = 2;`, 3 `const tax = 3;`, 4 the export. */
const PATCH = [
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
].join("\n");

const DIFF: FileDiff = {
  path: PATH,
  previousPath: null,
  change: "modified",
  additions: 2,
  deletions: 1,
  binary: false,
  revision: "r1",
  patch: PATCH,
};

/** Builds the checkout's changes under `scope`, listing `src/cart.ts` and a binary image. */
const buildChanges = (
  checkoutId: string,
  scope: WorkspaceChanges["scope"] = { kind: "branch" },
): WorkspaceChanges => ({
  checkoutId,
  scope,
  base: scope.kind === "branch" ? "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b" : null,
  head: "9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d",
  files: [
    {
      path: IMAGE,
      previousPath: null,
      change: "added",
      additions: 0,
      deletions: 0,
      binary: true,
      revision: "r9",
    },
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
});

/** The session whose finding the thread holds. */
const REVIEWER_ID = "01a06d02-7400-7000-8000-000000000001";

/** Returns a comment of the thread on `path` of `CHECKOUT_ID`, with `over` applied. */
const buildComment = (
  id: string,
  over: Partial<ReviewComment> & {
    readonly line: number;
    readonly excerpt: string;
    readonly path?: string;
  },
): ReviewComment => {
  const { line, excerpt, path, ...rest } = over;
  return {
    id,
    sessionId: SESSION_ID,
    anchor: {
      kind: "workspaceDiff",
      checkoutId: CHECKOUT_ID,
      path: path ?? PATH,
      side: "new",
      startLine: line,
      endLine: line,
      excerpt,
    },
    body: "A comment.",
    state: "included",
    createdAt: AT,
    createdBy: "user",
    updatedAt: AT,
    ...rest,
  };
};

/** A finding on the new tax line, which waits on the user. */
const FINDING = buildComment("01a23c00-0000-7000-8000-0000000000f1", {
  line: 3,
  excerpt: "const tax = 3;",
  body: "Read the tax rate from the settings.",
  state: "open",
  createdBy: `session:${REVIEWER_ID}`,
});

/** The user's comment on the fee line the agent has since changed: outdated. */
const OUTDATED = buildComment("01a23c00-0000-7000-8000-0000000000f2", {
  line: 2,
  excerpt: "const fee = 1;",
  body: "Keep the fee at one.",
});

/** The user's comment on the binary image, whose diff shows no lines. */
const ON_IMAGE = buildComment("01a23c00-0000-7000-8000-0000000000f3", {
  path: IMAGE,
  line: 1,
  excerpt: "logo",
  body: "Use the new logo.",
});

/** A comment on a file this diff does not change. */
const UNLISTED = buildComment("01a23c00-0000-7000-8000-0000000000f4", {
  path: "src/gone.ts",
  line: 4,
  excerpt: "const gone = true;",
  body: "This file went away.",
});

const COMMENTS_PATH = `/api/v1/sessions/${SESSION_ID}/review-comments`;
const INPUT_PATH = `/api/v1/sessions/${SESSION_ID}/input`;

/** Plays the controller's Review Comments of the thread, which hold `comments`. */
const buildCommentHandlers = (comments: ReviewComment[]): Readonly<Record<string, Handler>> =>
  buildReviewCommentHandlers(SESSION_ID, comments);

/** The side pane's layout, open on the Changes tab of the checkout `checkoutId` of `workspaceId`. */
const showChangesTab = (workspaceId: string, checkoutId: string, maximized = false): void => {
  const tab = { kind: "changes", workspaceId, checkoutId };
  sessionStorage.setItem(
    "hercule.side-pane.works",
    JSON.stringify([[WORKSPACE_ID, { open: true, tabs: [tab], shown: tab, maximized }]]),
  );
};

/**
 * Opens the thread, whose controller holds `comments`, with the composer's
 * account, model, runner and profile. `handlers` answer more reads.
 */
const openThread = async ({
  comments = [],
  session = THREAD,
  transcript = [],
  inputs = [],
  handlers = {},
  withholdFirstPush,
}: {
  readonly comments?: readonly ReviewComment[];
  readonly session?: Session;
  readonly transcript?: readonly TranscriptRow[];
  readonly inputs?: readonly Input[];
  readonly handlers?: Readonly<Record<string, Handler>>;
  readonly withholdFirstPush?: readonly string[];
} = {}) => {
  const held = [...comments];
  const api = stubApi(
    buildController(
      { session, subagents: [] },
      {
        "GET /api/v1/provider-accounts": { body: [ACCOUNT_STARTED] },
        "GET /api/v1/model-profiles": { body: [buildMainProfile([ACCOUNT_STARTED])] },
        "GET /api/v1/runners": { body: { items: [RUNNER_STARTED] } },
        "GET /api/v1/profiles": { body: { items: [PROFILE_STARTED] } },
        "GET /api/v1/workspaces": { body: { items: [WORKSPACE, OTHER_WORKSPACE] } },
        "GET /api/v1/resources": { body: { items: [] } },
        "GET /api/v1/projects": { body: { items: [] } },
        "GET /api/v1/sessions": { body: { items: [session] } },
        [`GET /api/v1/sessions/${SESSION_ID}/transcript`]: { body: { items: transcript } },
        [`GET /api/v1/sessions/${SESSION_ID}/inputs`]: { body: { items: inputs } },
        [`GET /api/v1/sessions/${REVIEWER_ID}`]: {
          body: buildSession({ id: REVIEWER_ID, title: "Review the cart" }),
        },
        [`GET /api/v1/workspaces/${WORKSPACE_ID}/changes`]: (call) => ({
          body: buildChanges(
            CHECKOUT_ID,
            new URLSearchParams(call.search).get("scope") === "uncommitted"
              ? { kind: "uncommitted" }
              : { kind: "branch" },
          ),
        }),
        [`GET /api/v1/workspaces/${OTHER_WORKSPACE_ID}/changes`]: {
          body: buildChanges(OTHER_CHECKOUT_ID),
        },
        [`GET /api/v1/workspaces/${WORKSPACE_ID}/file-diff`]: buildFileDiffHandler(() => DIFF),
        [`POST /api/v1/workspaces/${WORKSPACE_ID}/file-diffs`]: buildFileDiffsHandler(() => DIFF),
        [`GET /api/v1/workspaces/${OTHER_WORKSPACE_ID}/file-diff`]: buildFileDiffHandler(
          () => DIFF,
        ),
        [`POST /api/v1/workspaces/${OTHER_WORKSPACE_ID}/file-diffs`]: buildFileDiffsHandler(
          () => DIFF,
        ),
        [`POST ${INPUT_PATH}`]: {
          body: { inputId: "01a06d02-5000-7000-8000-000000000001", result: "opened" },
        },
        ...buildCommentHandlers(held),
        ...handlers,
      },
    ),
  );
  const app = await renderApp({
    path: `/threads/${SESSION_ID}`,
    api: api.fetch,
    token: "held",
    ...(withholdFirstPush === undefined ? {} : { withholdFirstPush }),
  });
  return { ...app, api, held };
};

/** Waits until the Changes surface has drawn `src/cart.ts`'s diff, and returns the surface. */
const findSurface = async (): Promise<HTMLElement> => {
  const surface = await screen.findByRole("region", { name: "Changes" });
  await waitFor(() => {
    expect(surface.querySelector("[data-stub-diff]")).not.toBeNull();
  });
  return surface;
};

/** Returns the bodies of the requests sent to `method` `path`, oldest first. */
const readBodies = (calls: readonly Call[], method: string, path: string): unknown[] =>
  calls.filter((call) => call.method === method && call.path === path).map((call) => call.body);

describe("Changes: opening the surface", () => {
  it("offers the thread's Changes with the key C, and its tab counts the comments that wait on the user", async () => {
    const user = userEvent.setup();
    await openThread({ comments: [FINDING] });
    await user.click(await screen.findByRole("button", { name: "Show the side pane" }));
    const pane = await screen.findByRole("complementary", { name: "Side pane" });
    const chooser = within(pane).getByRole("region", { name: "Open a surface" });
    expect(
      within(chooser)
        .getByRole("button", { name: /Changes/ })
        .getAttribute("aria-keyshortcuts"),
    ).toBe("C");

    await user.keyboard("c");
    await findSurface();
    const tab = within(pane).getByRole("tab", { name: /Changes/ });
    // The count comes from the comments' own read, which may answer after the surface opens.
    expect(
      await within(tab).findByRole("img", { name: "1 review comment waits on you" }),
    ).not.toBeNull();
  });
});

describe("Changes: scopes and Refresh", () => {
  it("reads the picked scope, and Refresh reads it and the default scope again", async () => {
    const user = userEvent.setup();
    showChangesTab(WORKSPACE_ID, CHECKOUT_ID);
    const { api } = await openThread();
    await findSurface();

    await user.click(screen.getByRole("button", { name: "Which changes: Branch" }));
    await user.click(screen.getByRole("menuitemradio", { name: /Uncommitted/ }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Which changes: Uncommitted" })).not.toBeNull();
    });

    const reads = (): string[] =>
      api.calls
        .filter((call) => call.path === `/api/v1/workspaces/${WORKSPACE_ID}/changes`)
        .map((call) => new URLSearchParams(call.search).get("scope") ?? "default");
    const before = reads().length;
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => {
      expect(reads().slice(before).toSorted()).toEqual(["default", "uncommitted"]);
    });
  });
});

describe("Changes: Review Comments in the margin", () => {
  it("puts each comment under its lines, or in a strip: changed lines, a binary file, a file the diff does not hold", async () => {
    showChangesTab(WORKSPACE_ID, CHECKOUT_ID);
    await openThread({ comments: [FINDING, OUTDATED, ON_IMAGE, UNLISTED] });
    const surface = await findSurface();

    const placed = surface.querySelector<HTMLElement>('[data-note="new:3"]')!;
    expect(within(placed).getByText("Read the tax rate from the settings.")).not.toBeNull();
    expect(within(placed).getByRole("button", { name: "+ Add to message" })).not.toBeNull();

    const strips = within(surface).getAllByRole("group", { name: "Outdated comments" });
    const texts = strips.map((strip) => strip.textContent);
    expect(texts).toEqual(
      expect.arrayContaining([
        expect.stringContaining("1 comment quotes lines that changed."),
        expect.stringContaining("1 comment cannot be shown on this diff."),
      ]),
    );
    expect(texts.join()).toContain("const fee = 1;");
    expect(texts.join()).toContain("Use the new logo.");

    const unlisted = within(surface).getByRole("group", {
      name: "Comments on files not in this diff",
    });
    expect(unlisted.textContent).toContain("1 comment is on a file this diff does not change.");
    expect(unlisted.textContent).toContain("This file went away.");
  });
});

describe("Changes: the comment form", () => {
  it("saves the lines it quotes with the text, and keeps the comment out of the composer until it is added", async () => {
    const user = userEvent.setup();
    showChangesTab(WORKSPACE_ID, CHECKOUT_ID);
    const { api } = await openThread();
    const surface = await findSurface();

    await user.click(within(surface).getByRole("button", { name: "Comment on line 2" }));
    const field = within(surface).getByRole("textbox", { name: "Comment" });
    expect(document.activeElement).toBe(field);
    await user.type(field, "Why two?");
    await user.keyboard("{Meta>}{Enter}{/Meta}");

    await waitFor(() => {
      expect(readBodies(api.calls, "POST", COMMENTS_PATH)).toEqual([
        {
          anchor: {
            kind: "workspaceDiff",
            checkoutId: CHECKOUT_ID,
            path: PATH,
            side: "new",
            startLine: 2,
            endLine: 2,
            excerpt: "const fee = 2;",
          },
          body: "Why two?",
        },
      ]);
    });
    // Kept on the diff: a card, no chip, no update.
    expect(await within(surface).findByText("Why two?")).not.toBeNull();
    expect(screen.queryByRole("group", { name: "Review comments in the next message" })).toBeNull();
    expect(api.calls.some((call) => call.method === "PATCH")).toBe(false);

    await user.click(within(surface).getByRole("button", { name: "+ Add to message" }));
    const chips = await screen.findByRole("group", { name: "Review comments in the next message" });
    expect(chips.textContent).toContain("Review · 1 comment");
    expect(chips.textContent).toContain("cart.ts:2");

    // The chip's x takes it out of the message; the card stays.
    await user.click(within(chips).getByRole("button", { name: "Take cart.ts:2 off the message" }));
    await waitFor(() => {
      expect(
        screen.queryByRole("group", { name: "Review comments in the next message" }),
      ).toBeNull();
    });
    expect(within(surface).getByText("Why two?")).not.toBeNull();
    expect(api.calls.some((call) => call.method === "DELETE")).toBe(false);
  });
});

describe("Changes: keys", () => {
  it("n focuses the next comment not sent, a takes it in or out, and neither acts in a text field", async () => {
    const user = userEvent.setup();
    showChangesTab(WORKSPACE_ID, CHECKOUT_ID);
    const { api } = await openThread({ comments: [FINDING] });
    const surface = await findSurface();
    within(surface).getByRole("region", { name: "Changed files' diffs" }).focus();

    await user.keyboard("n");
    const card = within(surface).getByRole("group", { name: "Finding" });
    await waitFor(() => {
      expect(document.activeElement).toBe(card);
    });
    await user.keyboard("a");
    await waitFor(() => {
      expect(readBodies(api.calls, "PATCH", `/api/v1/review-comments/${FINDING.id}`)).toEqual([
        { state: "included" },
      ]);
    });

    // A key typed into the form writes the letter.
    await user.click(within(surface).getByRole("button", { name: "Comment on line 2" }));
    await user.keyboard("na");
    expect(
      within(surface).getByRole<HTMLTextAreaElement>("textbox", { name: "Comment" }).value,
    ).toBe("na");
    expect(readBodies(api.calls, "PATCH", `/api/v1/review-comments/${FINDING.id}`)).toHaveLength(1);
  });
});

describe("Changes: the composer's chips", () => {
  it("sends a message of comments alone, carrying them as its context", async () => {
    const user = userEvent.setup();
    const { api } = await openThread({ comments: [OUTDATED] });
    await screen.findByRole("group", { name: "Review comments in the next message" });

    await user.click(screen.getByRole("button", { name: /send/i }));
    await waitFor(() => {
      expect(readBodies(api.calls, "POST", INPUT_PATH)).toEqual([
        { text: "", context: [{ kind: "reviewComment", commentId: OUTDATED.id }] },
      ]);
    });
  });

  it("takes a comment off the message by returning it to the margin, the user's own too, and deletes none", async () => {
    const user = userEvent.setup();
    const included = { ...FINDING, state: "included" as const };
    const { api } = await openThread({ comments: [OUTDATED, included] });
    await screen.findByRole("group", { name: "Review comments in the next message" });

    await user.click(screen.getByRole("button", { name: "Take cart.ts:3 off the message" }));
    await waitFor(() => {
      expect(readBodies(api.calls, "PATCH", `/api/v1/review-comments/${FINDING.id}`)).toEqual([
        { state: "open" },
      ]);
    });
    await user.click(screen.getByRole("button", { name: "Take cart.ts:2 off the message" }));
    await waitFor(() => {
      expect(readBodies(api.calls, "PATCH", `/api/v1/review-comments/${OUTDATED.id}`)).toEqual([
        { state: "open" },
      ]);
    });
    expect(api.calls.some((call) => call.method === "DELETE")).toBe(false);
  });

  it("adds the user's kept comments in one press, and draws their chips", async () => {
    const user = userEvent.setup();
    const first = { ...OUTDATED, state: "open" as const };
    const second = buildComment("01a23c00-0000-7000-8000-0000000000f5", {
      line: 3,
      excerpt: "const fee = 2;",
      state: "open",
    });
    const { api } = await openThread({ comments: [first, second] });

    await user.click(await screen.findByRole("button", { name: "Add 2 kept comments" }));

    const chips = await screen.findByRole("group", { name: "Review comments in the next message" });
    await waitFor(() => {
      expect(chips.textContent).toContain("Review · 2 comments");
    });
    expect(
      api.calls
        .filter((call) => call.method !== "GET" && call.path.includes("review-comments"))
        .map((call) => [call.method, call.path, call.body]),
    ).toEqual([["POST", `${COMMENTS_PATH}/include`, { commentIds: [first.id, second.id] }]]);
    expect(within(chips).queryByRole("button", { name: /kept comments/ })).toBeNull();
  });

  it("says how many to take off past 50, and does not send", async () => {
    const many = Array.from({ length: 52 }, (_, index) =>
      buildComment(`01a23c00-0000-7000-8000-0000000d${String(index).padStart(4, "0")}`, {
        line: 1,
        excerpt: "const total = 0;",
        updatedAt: `2026-09-10T09:${String(10 + index).padStart(2, "0")}:00.000Z`,
      }),
    );
    await openThread({ comments: many });
    const chips = await screen.findByRole("group", { name: "Review comments in the next message" });
    expect(within(chips).getByRole("status").textContent).toBe(
      "A message carries at most 50 review comments. Take 2 comments off to send it.",
    );
    expect(screen.getByRole("button", { name: /send/i })).toHaveProperty("disabled", true);
  });
});

describe("Changes: Send and the thread's comments", () => {
  it("says when the comments could not be read, waits to send, and sends once Retry reads them", async () => {
    const user = userEvent.setup();
    const handlers = buildCommentHandlers([]);
    let fails = true;
    const { api } = await openThread({
      handlers: {
        ...handlers,
        [`GET ${COMMENTS_PATH}`]: (call) =>
          fails
            ? {
                status: 503,
                body: { error: { code: "unavailable", message: "The controller is busy." } },
              }
            : (handlers[`GET ${COMMENTS_PATH}`] as (c: Call) => Answer)(call),
      },
    });
    // The controller's first push reads the comments again, and the alert shows again once
    // that read fails too.
    await waitFor(() => {
      expect(readBodies(api.calls, "GET", COMMENTS_PATH)).toHaveLength(2);
    });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Could not read this thread's review comments");
    await user.type(screen.getByRole("textbox"), "Look again");
    expect(screen.getByRole("button", { name: /send/i })).toHaveProperty("disabled", true);

    fails = false;
    await user.click(within(alert).getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /send/i })).toHaveProperty("disabled", false);
    });
  });
});

describe("Changes: Send and comments changed elsewhere", () => {
  /** Returns the composer's Send button. */
  const readSend = (): HTMLButtonElement => screen.getByRole("button", { name: /send/i });

  /**
   * Records Send's state each time the page finishes drawing a change to it,
   * from now on: what the user sees, and what a press of Enter finds.
   */
  const watchSend = (): { readonly seen: string[]; readonly stop: () => void } => {
    const seen: string[] = [];
    const watch = new MutationObserver(() => {
      const button = screen.queryByRole<HTMLButtonElement>("button", { name: /send/i });
      if (button === null) return;
      const shown = button.disabled ? "shut" : "open";
      if (seen.at(-1) !== shown) seen.push(shown);
    });
    watch.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["disabled"],
    });
    return { seen, stop: () => watch.disconnect() };
  };

  it("waits for the controller's first push and the read after it, so a comment included meanwhile goes with the message", async () => {
    const user = userEvent.setup();
    const { api, held, live, queryClient } = await openThread({
      comments: [FINDING],
      withholdFirstPush: ["reviewComment"],
    });
    await waitFor(() => {
      expect(queryClient.getQueryState(queryKeys.reviewComments(SESSION_ID))?.status).toBe(
        "success",
      );
      expect(live.topics()).toContain("reviewComment");
    });
    const send = watchSend();
    await user.type(screen.getByRole("textbox"), "Look again");

    // Another client includes the comment between the thread's read and the push about it.
    held[0] = { ...FINDING, state: "included" };
    expect(readSend().disabled).toBe(true);

    live.push("reviewComment", { _tag: "invalidate", ids: [SESSION_ID], kind: "updated" });
    await screen.findByRole("group", { name: "Review comments in the next message" });
    await waitFor(() => {
      expect(readSend().disabled).toBe(false);
    });
    send.stop();
    expect(send.seen).toEqual(["shut", "open"]);

    await user.click(readSend());
    await waitFor(() => {
      expect(readBodies(api.calls, "POST", INPUT_PATH)).toEqual([
        { text: "Look again", context: [{ kind: "reviewComment", commentId: FINDING.id }] },
      ]);
    });
  });

  it("shuts Send when a later push marks the comments stale, until the read after it answers", async () => {
    const user = userEvent.setup();
    const comments: ReviewComment[] = [OUTDATED];
    const readComments = buildCommentHandlers(comments)[`GET ${COMMENTS_PATH}`] as (
      call: Call,
    ) => Answer;
    // Each read of the comments answers once `released` resolves.
    let released: Promise<void> = Promise.resolve();
    const { api, live } = await openThread({
      handlers: {
        [`GET ${COMMENTS_PATH}`]: async (call) => {
          await released;
          return readComments(call);
        },
      },
    });
    await user.type(screen.getByRole("textbox"), "Look again");
    await waitFor(() => {
      expect(readSend().disabled).toBe(false);
    });

    // Another client includes a second comment, and the read its push starts waits.
    let release = (): void => {};
    released = new Promise((resolve) => {
      release = resolve;
    });
    comments.push({ ...FINDING, state: "included" });
    live.push("reviewComment", { _tag: "invalidate", ids: [SESSION_ID], kind: "updated" });
    await waitFor(() => {
      expect(readSend().disabled).toBe(true);
    });

    release();
    await waitFor(() => {
      expect(readSend().disabled).toBe(false);
    });
    await user.click(readSend());
    await waitFor(() => {
      expect(readBodies(api.calls, "POST", INPUT_PATH)).toEqual([
        {
          text: "Look again",
          context: [OUTDATED, FINDING].map((each) => ({
            kind: "reviewComment",
            commentId: each.id,
          })),
        },
      ]);
    });
  });
});

describe("Changes: what a message carried", () => {
  it("shows a queued input's comments as chips under its row", async () => {
    const input: Input = {
      id: "01a06d02-5000-7000-8000-000000000002",
      sessionId: SESSION_ID,
      source: "user",
      actor: "user",
      text: "Look at these",
      attachments: [],
      context: [{ kind: "reviewComment", commentId: FINDING.id }],
      status: "queued",
      delivery: null,
      createdAt: "2026-09-08T10:02:00.000Z",
      deliveredAt: null,
      sentAt: null,
      reason: null,
    };
    await openThread({
      session: { ...THREAD, status: "busy" },
      comments: [{ ...FINDING, state: "sent", sentInputId: input.id, sentBy: "user" }],
      inputs: [input],
    });
    const carried = await screen.findByRole("group", { name: "Review comments it carries" });
    expect(carried.textContent).toBe("cart.ts:3");
  });
});
