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
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { buildFileDiffHandler, buildFileDiffsHandler } from "@hercule/client-core/testing";
import {
  formatReviewContext,
  type FileDiff,
  type Input,
  type ReviewComment,
  type Session,
  type TranscriptRow,
  type Workspace,
  type WorkspaceChanges,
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

/** Returns a handler whose answer waits until the test gives it, and the call that gives it. */
const holdAnswer = () => {
  let resolveHeld: ((reply: Answer) => void) | undefined;
  const handler = (): Promise<Answer> =>
    new Promise((resolve) => {
      resolveHeld = resolve;
    });
  return {
    handler,
    answer: (reply: Answer) => {
      act(() => {
        resolveHeld?.(reply);
      });
    },
  };
};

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
}: {
  readonly comments?: readonly ReviewComment[];
  readonly session?: Session;
  readonly transcript?: readonly TranscriptRow[];
  readonly inputs?: readonly Input[];
  readonly handlers?: Readonly<Record<string, Handler>>;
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
  const app = await renderApp({ path: `/threads/${SESSION_ID}`, api: api.fetch, token: "held" });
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

  it("opens from the Thread Card's Changes row", async () => {
    const user = userEvent.setup();
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(1600);
    await openThread({ comments: [FINDING] });
    const card = await screen.findByRole("complementary", { name: "Thread card" });
    const row = within(card).getByRole("button", { name: /^Changes/ });
    expect(
      await within(row).findByRole("img", { name: "1 review comment waits on you" }),
    ).not.toBeNull();

    await user.click(row);
    await findSurface();
    expect(screen.getByRole("tab", { name: /Changes/, selected: true })).not.toBeNull();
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

  it("says why a Refresh failed for the scope shown, and not because the default scope's read failed", async () => {
    const user = userEvent.setup();
    showChangesTab(WORKSPACE_ID, CHECKOUT_ID);
    let fails: "none" | "default" | "uncommitted" = "none";
    await openThread({
      handlers: {
        [`GET /api/v1/workspaces/${WORKSPACE_ID}/changes`]: (call) => {
          const scope = new URLSearchParams(call.search).get("scope") ?? "default";
          return fails === scope
            ? {
                status: 503,
                body: { error: { code: "unavailable", message: "The runner did not answer." } },
              }
            : {
                body: buildChanges(
                  CHECKOUT_ID,
                  scope === "uncommitted" ? { kind: "uncommitted" } : { kind: "branch" },
                ),
              };
        },
      },
    });
    await findSurface();
    await user.click(screen.getByRole("button", { name: "Which changes: Branch" }));
    await user.click(screen.getByRole("menuitemradio", { name: /Uncommitted/ }));
    await screen.findByRole("button", { name: "Which changes: Uncommitted" });

    fails = "default";
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    await screen.findByRole("button", { name: "Refresh" });
    expect(screen.queryByText(/Could not refresh/)).toBeNull();

    fails = "uncommitted";
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Could not refresh:");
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

  it("offers no + on another workspace's Changes, and says why", async () => {
    showChangesTab(OTHER_WORKSPACE_ID, OTHER_CHECKOUT_ID);
    await openThread();
    const surface = await findSurface();
    expect(within(surface).getByText("Open a thread in this workspace to comment.")).not.toBeNull();
    expect(within(surface).queryByRole("button", { name: "Comment on line 2" })).toBeNull();
  });

  it("deletes the quote of an outside review thread when its card's toggle takes it out, and offers it no Edit", async () => {
    const user = userEvent.setup();
    const quote = {
      ...OUTDATED,
      origin: {
        entityId: "01a06d02-7500-7000-8000-000000000002",
        entityRef: "github:pull_request:acme/shop#12",
        externalThreadId: "PRRT_1",
        author: { name: "Ada" },
        url: "https://github.com/acme/shop/pull/12#discussion_r1",
      },
    } as ReviewComment;
    showChangesTab(WORKSPACE_ID, CHECKOUT_ID);
    const { api } = await openThread({ comments: [quote] });
    const surface = await findSurface();
    const toggle = await within(surface).findByRole("button", { name: "✓ In next message" });
    expect(within(surface).queryByRole("button", { name: "Edit" })).toBeNull();

    await user.click(toggle);

    await waitFor(() => {
      expect(readBodies(api.calls, "DELETE", `/api/v1/review-comments/${quote.id}`)).toHaveLength(
        1,
      );
    });
    expect(api.calls.some((call) => call.method === "PATCH")).toBe(false);
  });
});

describe("Changes: the comment form", () => {
  it("closes on Esc before the maximized pane does, then Esc returns the pane to the split", async () => {
    const user = userEvent.setup();
    showChangesTab(WORKSPACE_ID, CHECKOUT_ID, true);
    await openThread();
    const surface = await findSurface();
    const maximize = (): HTMLElement =>
      screen.getByRole("button", { name: "Maximize the side pane" });
    expect(maximize().getAttribute("aria-pressed")).toBe("true");

    await user.click(within(surface).getByRole("button", { name: "Comment on line 2" }));
    // The focus leaves the form, so its own handler cannot hear the key: the page's does.
    within(surface).getByRole("button", { name: "Refresh" }).focus();
    await user.keyboard("{Escape}");
    expect(within(surface).queryByRole("textbox", { name: "Comment" })).toBeNull();
    expect(maximize().getAttribute("aria-pressed")).toBe("true");

    await user.keyboard("{Escape}");
    expect(maximize().getAttribute("aria-pressed")).toBe("false");
  });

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

  it("ends a write on a read of its own, not on the list's first read still on its way", async () => {
    const user = userEvent.setup();
    showChangesTab(WORKSPACE_ID, CHECKOUT_ID);
    const comments: ReviewComment[] = [];
    const handlers = buildCommentHandlers(comments);
    const listComments = handlers[`GET ${COMMENTS_PATH}`] as (call: Call) => Answer;
    let reads = 0;
    await openThread({
      handlers: {
        ...handlers,
        // The list's first read, sent before the write, never answers.
        [`GET ${COMMENTS_PATH}`]: (call) => {
          reads += 1;
          return reads === 1 ? new Promise<Answer>(() => undefined) : listComments(call);
        },
      },
    });
    const surface = await findSurface();
    await user.click(within(surface).getByRole("button", { name: "Comment on line 2" }));
    await user.type(within(surface).getByRole("textbox", { name: "Comment" }), "Why two?");
    await user.click(within(surface).getByRole("button", { name: "Comment" }));

    // The list the write ended on holds the comment, though the first read never answered.
    expect(await within(surface).findByText("Why two?")).not.toBeNull();
    expect(reads).toBe(2);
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

  it("leaves j and v to the scope menu while it is open", async () => {
    const user = userEvent.setup();
    showChangesTab(WORKSPACE_ID, CHECKOUT_ID);
    await openThread();
    const surface = await findSurface();
    const viewed = (): boolean[] =>
      within(surface)
        .getAllByRole<HTMLInputElement>("checkbox")
        .map((box) => box.checked);

    await user.click(within(surface).getByRole("button", { name: "Which changes: Branch" }));
    await screen.findByRole("menu", { name: "Which changes" });
    await user.keyboard("v");
    await user.keyboard("j");
    expect(viewed()).toEqual([false, false]);

    // Once the menu is closed, v marks the current file Viewed.
    await user.keyboard("{Escape}");
    within(surface).getByRole("region", { name: "Changed files' diffs" }).focus();
    await user.keyboard("v");
    expect(viewed()).toContain(true);
  });
});

describe("Changes: the composer's chips", () => {
  /** The user's comment `OUTDATED` after its chip's x: kept, `open`. */
  const KEPT: ReviewComment = { ...OUTDATED, state: "open" };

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

  it("waits to send while a comment's write runs", async () => {
    const user = userEvent.setup();
    const held = holdAnswer();
    const app = await openThread({
      comments: [OUTDATED],
      handlers: {
        // The controller returns the comment to open once the test answers.
        [`PATCH /api/v1/review-comments/${OUTDATED.id}`]: async () => {
          const answer = await held.handler();
          app.held.splice(0, 1, KEPT);
          return answer;
        },
      },
    });
    await screen.findByRole("group", { name: "Review comments in the next message" });
    await user.type(screen.getByRole("textbox"), "Look again");
    const send = screen.getByRole("button", { name: /send/i });
    expect(send).toHaveProperty("disabled", false);

    await user.click(screen.getByRole("button", { name: "Take cart.ts:2 off the message" }));
    await waitFor(() => {
      expect(send).toHaveProperty("disabled", true);
    });
    held.answer({ body: KEPT });
    await waitFor(() => {
      expect(
        screen.queryByRole("group", { name: "Review comments in the next message" }),
      ).toBeNull();
    });
    expect(send).toHaveProperty("disabled", false);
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

  it("deletes the quote of an outside review thread when its chip is taken off", async () => {
    const user = userEvent.setup();
    const quote = {
      ...OUTDATED,
      origin: {
        entityId: "01a06d02-7500-7000-8000-000000000002",
        entityRef: "github:pull_request:acme/shop#12",
        externalThreadId: "PRRT_1",
        author: { name: "Ada" },
        url: "https://github.com/acme/shop/pull/12#discussion_r1",
      },
    } as ReviewComment;
    const { api } = await openThread({ comments: [quote] });
    await screen.findByRole("group", { name: "Review comments in the next message" });

    await user.click(screen.getByRole("button", { name: "Take cart.ts:2 off the message" }));

    await waitFor(() => {
      expect(readBodies(api.calls, "DELETE", `/api/v1/review-comments/${quote.id}`)).toHaveLength(
        1,
      );
    });
    expect(api.calls.some((call) => call.method === "PATCH")).toBe(false);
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
      api.calls.filter((call) => call.method === "PATCH").map((call) => [call.path, call.body]),
    ).toEqual(
      [first, second].map((each) => [`/api/v1/review-comments/${each.id}`, { state: "included" }]),
    );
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

  it("opens the comment's Changes from its chip, and focuses its card", async () => {
    const user = userEvent.setup();
    await openThread({ comments: [{ ...FINDING, state: "included" }] });
    const chips = await screen.findByRole("group", { name: "Review comments in the next message" });
    await user.click(within(chips).getByRole("button", { name: /^cart\.ts:3/ }));

    const surface = await findSurface();
    await waitFor(() => {
      expect(document.activeElement).toBe(within(surface).getByRole("group", { name: "Finding" }));
    });
  });
});

describe("Changes: Send and the thread's comments", () => {
  it("waits to send until the comments are read, so a message never leaves without its chips", async () => {
    const user = userEvent.setup();
    const first = holdAnswer();
    const handlers = buildCommentHandlers([OUTDATED]);
    const listComments = handlers[`GET ${COMMENTS_PATH}`] as (call: Call) => Answer;
    let reads = 0;
    const { api } = await openThread({
      handlers: {
        ...handlers,
        [`GET ${COMMENTS_PATH}`]: (call) => {
          reads += 1;
          return reads === 1 ? first.handler() : listComments(call);
        },
      },
    });
    await user.type(await screen.findByRole("textbox"), "Look again");
    const send = screen.getByRole("button", { name: /send/i });
    expect(send).toHaveProperty("disabled", true);
    await user.click(send);
    expect(readBodies(api.calls, "POST", INPUT_PATH)).toEqual([]);

    first.answer({ body: { items: [OUTDATED] } });
    await screen.findByRole("group", { name: "Review comments in the next message" });
    await user.click(send);
    await waitFor(() => {
      expect(readBodies(api.calls, "POST", INPUT_PATH)).toEqual([
        { text: "Look again", context: [{ kind: "reviewComment", commentId: OUTDATED.id }] },
      ]);
    });
  });

  it("says when the comments could not be read, waits to send, and sends once Retry reads them", async () => {
    const user = userEvent.setup();
    const handlers = buildCommentHandlers([]);
    let fails = true;
    await openThread({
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

  it("takes the sent chips off at once, and waits to send again until the comments are read", async () => {
    const user = userEvent.setup();
    const comments: ReviewComment[] = [OUTDATED];
    const handlers = buildCommentHandlers(comments);
    const listComments = handlers[`GET ${COMMENTS_PATH}`] as (call: Call) => Answer;
    const afterSend = holdAnswer();
    let sent = false;
    const { api } = await openThread({
      handlers: {
        ...handlers,
        // The read after the send is held, and would still list the comment as included.
        [`GET ${COMMENTS_PATH}`]: (call) => (sent ? afterSend.handler() : listComments(call)),
        [`POST ${INPUT_PATH}`]: () => {
          sent = true;
          return { body: { inputId: "01a06d02-5000-7000-8000-000000000001", result: "opened" } };
        },
      },
    });
    await screen.findByRole("group", { name: "Review comments in the next message" });
    await user.click(screen.getByRole("button", { name: /send/i }));

    await waitFor(() => {
      expect(
        screen.queryByRole("group", { name: "Review comments in the next message" }),
      ).toBeNull();
    });
    await user.type(screen.getByRole("textbox"), "And this");
    const send = screen.getByRole("button", { name: /send/i });
    expect(send).toHaveProperty("disabled", true);
    await user.click(send);
    expect(readBodies(api.calls, "POST", INPUT_PATH)).toHaveLength(1);

    afterSend.answer({
      body: {
        items: [
          {
            ...OUTDATED,
            state: "sent",
            sentInputId: "01a06d02-5000-7000-8000-000000000001",
            sentBy: "user",
          },
        ],
      },
    });
    await waitFor(() => {
      expect(send).toHaveProperty("disabled", false);
    });
    expect(screen.queryByRole("group", { name: "Review comments in the next message" })).toBeNull();
  });

  it("finds a send still on its way after the user left the thread and came back, and sends no second", async () => {
    const user = userEvent.setup();
    const held = holdAnswer();
    const { api, router } = await openThread({
      handlers: {
        [`POST ${INPUT_PATH}`]: held.handler,
        "GET /api/v1/tasks": { body: { items: [] } },
      },
    });
    await user.type(await screen.findByRole("textbox"), "Once");
    await user.click(screen.getByRole("button", { name: /send/i }));
    await waitFor(() => {
      expect(readBodies(api.calls, "POST", INPUT_PATH)).toHaveLength(1);
    });

    await act(() => router.navigate({ to: "/sessions" }));
    await act(() =>
      router.navigate({ to: "/threads/$sessionId", params: { sessionId: SESSION_ID } }),
    );
    const box = await screen.findByRole("textbox");
    await user.type(box, " more");
    await user.click(screen.getByRole("button", { name: /send/i }));
    expect(readBodies(api.calls, "POST", INPUT_PATH)).toHaveLength(1);
    held.answer({ body: { inputId: "01a06d02-5000-7000-8000-000000000001", result: "opened" } });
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

  it("folds the comments a later message carried under its bubble", async () => {
    const user = userEvent.setup();
    const review = formatReviewContext(
      "Please fix",
      [
        {
          id: FINDING.id,
          path: PATH,
          side: "new",
          startLine: 3,
          endLine: 3,
          excerpt: "const tax = 3;",
          body: "Read the tax rate from the settings.",
          author: `session:${REVIEWER_ID}`,
        },
      ],
      () => "0a1b2c3d",
    );
    const message = (position: number, itemId: string, text: string): TranscriptRow[] =>
      (["item.started", "item.completed"] as const).map((tag, index) => ({
        position: position + index,
        at: AT,
        event:
          tag === "item.started"
            ? {
                _tag: tag,
                eventId: `e${String(position)}`,
                sessionId: SESSION_ID,
                at: AT,
                turnId: itemId,
                itemId,
                kind: "user_message",
                detail: { text },
              }
            : {
                _tag: tag,
                eventId: `e${String(position + 1)}`,
                sessionId: SESSION_ID,
                at: AT,
                turnId: itemId,
                itemId,
                kind: "user_message",
                status: "completed",
                detail: { text },
              },
      }));
    await openThread({
      transcript: [
        ...message(0, "u1", "Fix the cart"),
        ...message(2, "u2", `Please fix\n\n${review}`),
      ],
    });

    expect(await screen.findByText("Please fix")).not.toBeNull();
    const fold = screen.getByText("Review · 1 comment");
    await user.click(fold);
    const sent = fold.closest("details")!;
    expect(sent.textContent).toContain(`${PATH}:3`);
    expect(sent.textContent).toContain("Finding");
    expect(sent.textContent).toContain("Read the tax rate from the settings.");
    // The block itself never shows as words.
    expect(screen.queryByText(/0a1b2c3d/)).toBeNull();
  });
});
