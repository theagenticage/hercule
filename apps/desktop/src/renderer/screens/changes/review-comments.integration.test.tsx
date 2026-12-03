/**
 * Tests the Review Comments of the Changes surface against the stubbed
 * controller (spec 17 §Change views, Review Comments): each comment under the
 * lines its excerpt matches, an outdated one in the file's strip, the form the
 * gutter opens and what it saves, Esc in the form, a finding's actions, the
 * keys n, p and a, and a tab pinned to another workspace than the thread's.
 *
 * jsdom draws no shadow root the diff library could fill, so the adapter
 * (`DiffView`) is replaced by a stand-in that draws the notes it is given, in
 * order, and a button that stands for the gutter's "+" on line 2. The
 * packaged app's end-to-end test drives the real library.
 */
import { Suspense } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { FileDiff, ReviewComment, WorkspaceChanges } from "@hercule/contract";
import {
  SIDEBAR_FIXTURE,
  THREAD_FIXTURES,
  stubElementSize,
  type Call,
  type Handler,
  type ThreadRecords,
} from "../../app/testing";
import { renderThreadPart } from "../thread/testing";
import { ChangesSurface } from "./changes-surface";
import type { DiffCommenting, DiffNote } from "./diff-view";

vi.mock("./diff-view", () => ({
  preloadDiffHighlighter: () => Promise.resolve(),
  DiffView: ({
    notes,
    commenting,
  }: {
    readonly notes: readonly DiffNote[];
    readonly commenting: DiffCommenting | undefined;
  }) => (
    <div className="stub-diff">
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
}));

// Every file is near the screen: jsdom has no IntersectionObserver.
vi.mock("./use-file-diffs", () => ({
  CHANGES_SCROLLER_ATTRIBUTE: "data-changes-scroller",
  useNearViewport: () => true,
}));

afterEach(() => {
  vi.restoreAllMocks();
});

/** The idle thread, which works in webshop's main workspace. */
const THREAD: ThreadRecords = THREAD_FIXTURES.finished;
const WORKSPACE = SIDEBAR_FIXTURE.workspaces.find(
  (each) => each.id === THREAD.session.workspaceId,
)!;
const CHECKOUT_ID = WORKSPACE.checkouts[0]!.checkoutId;
/** The other workspace, a worktree of the same repository. */
const OTHER_WORKSPACE = SIDEBAR_FIXTURE.workspaces.find((each) => each.id !== WORKSPACE.id)!;

const PATH = "src/cart.ts";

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

const CHANGES: WorkspaceChanges = {
  checkoutId: CHECKOUT_ID,
  scope: { kind: "uncommitted" },
  base: null,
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

/** The session whose finding the thread holds. */
const REVIEWER_ID = "01a06d02-7400-7000-8000-000000000001";

/** Returns a comment of the thread on `PATH`, with `over` applied. */
const buildComment = (
  id: string,
  over: Partial<ReviewComment> & { readonly line: number; readonly excerpt: string },
): ReviewComment => {
  const { line, excerpt, ...rest } = over;
  return {
    id,
    sessionId: THREAD.session.id,
    anchor: {
      kind: "workspaceDiff",
      checkoutId: CHECKOUT_ID,
      path: PATH,
      side: "new",
      startLine: line,
      endLine: line,
      excerpt,
    },
    body: "A comment.",
    state: "included",
    createdAt: "2026-09-10T09:10:00.000Z",
    createdBy: "user",
    updatedAt: "2026-09-10T09:10:00.000Z",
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

/** Returns the path of the thread's Review Comments. */
const COMMENTS_PATH = `/api/v1/sessions/${THREAD.session.id}/review-comments`;

/**
 * Renders the Changes surface of the workspace `workspaceId` beside the
 * thread, which holds `comments`, and waits until the file's diff is drawn.
 */
const renderSurface = async ({
  comments,
  workspaceId,
  handlers,
}: {
  readonly comments: readonly ReviewComment[];
  readonly workspaceId?: string;
  readonly handlers?: Readonly<Record<string, Handler>>;
}) => {
  // The virtual list draws what fits in its scroller's height.
  stubElementSize(800, 2000);
  const shown = workspaceId ?? WORKSPACE.id;
  const checkoutId = SIDEBAR_FIXTURE.workspaces.find((each) => each.id === shown)!.checkouts[0]!
    .checkoutId;
  const rendered = await renderThreadPart(
    ({ sessionId }) => (
      <Suspense fallback={null}>
        <ChangesSurface workspaceId={shown} checkoutId={checkoutId} sessionId={sessionId} />
      </Suspense>
    ),
    {
      thread: { ...THREAD, reviewComments: comments },
      handlers: {
        [`GET /api/v1/workspaces/${shown}/changes`]: { body: { ...CHANGES, checkoutId } },
        [`GET /api/v1/workspaces/${shown}/file-diff`]: { body: DIFF },
        ...handlers,
      },
    },
  );
  await screen.findByRole("region", { name: "Changes" });
  await waitFor(() => {
    expect(document.querySelector(".stub-diff")).not.toBeNull();
  });
  return rendered;
};

/** Returns the bodies of the requests sent to `method` `path`, oldest first. */
const readBodies = (calls: readonly Call[], method: string, path: string): unknown[] =>
  calls.filter((call) => call.method === method && call.path === path).map((call) => call.body);

describe("the Changes surface's Review Comments", () => {
  it("puts a comment under the lines it quotes, and one whose lines changed in the outdated strip", async () => {
    await renderSurface({ comments: [FINDING, OUTDATED] });

    const placed = document.querySelector<HTMLElement>('[data-note="new:3"]')!;
    expect(within(placed).getByText("Read the tax rate from the settings.")).not.toBeNull();
    expect(within(placed).getByRole("button", { name: "Add to message" })).not.toBeNull();

    const strip = screen.getByRole("group", { name: "Outdated comments" });
    expect(strip.textContent).toContain("1 comment quotes lines that changed.");
    // The card quotes the lines the diff no longer has.
    expect(strip.querySelector(".review-excerpt")?.textContent).toContain("const fee = 1;");
    expect(within(strip).getByRole("button", { name: "In next message" })).not.toBeNull();
    // The finding waits on the user, so the file's header counts it.
    expect(screen.getByRole("img", { name: "1 review comment waits on you" })).not.toBeNull();
  });

  it("writes a comment on the lines the gutter's + picks, which goes with the next message", async () => {
    const user = userEvent.setup();
    const created = buildComment("01a23c00-0000-7000-8000-0000000000f3", {
      line: 2,
      excerpt: "const fee = 2;",
      body: "Why two?",
    });
    const { calls } = await renderSurface({
      comments: [],
      handlers: { [`POST ${COMMENTS_PATH}`]: { body: created } },
    });

    await user.click(screen.getByRole("button", { name: "Comment on line 2" }));
    const field = screen.getByRole("textbox", { name: "Comment" });
    expect(document.activeElement).toBe(field);
    expect(screen.getByRole("group", { name: "cart.ts:2" })).not.toBeNull();
    await user.type(field, "Why two?");
    await user.keyboard("{Meta>}{Enter}{/Meta}");

    await waitFor(() => {
      expect(readBodies(calls, "POST", COMMENTS_PATH)).toEqual([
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
    // The form closes, and the comment's card takes its place under the line.
    await waitFor(() => {
      expect(screen.queryByRole("textbox", { name: "Comment" })).toBeNull();
    });
    expect(screen.getByText("Why two?")).not.toBeNull();
  });

  it("includes the comment when the controller answers with an open one, as an active twin is", async () => {
    const user = userEvent.setup();
    const twin = buildComment("01a23c00-0000-7000-8000-0000000000f4", {
      line: 2,
      excerpt: "const fee = 2;",
      state: "open",
    });
    const { calls } = await renderSurface({
      comments: [],
      handlers: {
        [`POST ${COMMENTS_PATH}`]: { body: twin },
        [`PATCH /api/v1/review-comments/${twin.id}`]: { body: { ...twin, state: "included" } },
      },
    });

    await user.click(screen.getByRole("button", { name: "Comment on line 2" }));
    await user.type(screen.getByRole("textbox", { name: "Comment" }), "Again");
    await user.click(screen.getByRole("button", { name: "Add to message" }));

    await waitFor(() => {
      expect(readBodies(calls, "PATCH", `/api/v1/review-comments/${twin.id}`)).toEqual([
        { state: "included" },
      ]);
    });
  });

  it("cancels the form on Esc, before anything else hears the key", async () => {
    const user = userEvent.setup();
    await renderSurface({ comments: [] });
    const heard: KeyboardEvent[] = [];
    const listen = (event: KeyboardEvent): void => {
      heard.push(event);
    };
    document.addEventListener("keydown", listen);
    try {
      await user.click(screen.getByRole("button", { name: "Comment on line 2" }));
      const field = screen.getByRole("textbox", { name: "Comment" });
      let escape: KeyboardEvent | undefined;
      field.addEventListener("keydown", (event) => {
        escape = event;
      });
      await user.keyboard("{Escape}");

      expect(screen.queryByRole("textbox", { name: "Comment" })).toBeNull();
      // Neither the floating card nor the maximized pane, both of which listen higher up,
      // hears it; and a popover's own close request is cancelled.
      expect(heard).toEqual([]);
      expect(escape?.defaultPrevented).toBe(true);
    } finally {
      document.removeEventListener("keydown", listen);
    }
  });

  it("adds a finding to the message, and dismisses another", async () => {
    const user = userEvent.setup();
    const { calls } = await renderSurface({
      comments: [FINDING],
      handlers: {
        [`PATCH /api/v1/review-comments/${FINDING.id}`]: (call) => ({
          body: { ...FINDING, ...(call.body as object) },
        }),
      },
    });

    await user.click(screen.getByRole("button", { name: "Add to message" }));
    await screen.findByRole("button", { name: "In next message" });
    await user.click(screen.getByRole("button", { name: "In next message" }));
    await screen.findByRole("button", { name: "Dismiss" });
    await user.click(screen.getByRole("button", { name: "Dismiss" }));

    await waitFor(() => {
      expect(readBodies(calls, "PATCH", `/api/v1/review-comments/${FINDING.id}`)).toEqual([
        { state: "included" },
        { state: "open" },
        { state: "dismissed" },
      ]);
    });
    // A dismissed finding leaves the margin.
    await waitFor(() => {
      expect(screen.queryByText("Read the tax rate from the settings.")).toBeNull();
    });
  });

  it("steps through the comments with n and p, and adds the focused one with a", async () => {
    const user = userEvent.setup();
    const { calls } = await renderSurface({
      comments: [FINDING, OUTDATED],
      handlers: {
        [`PATCH /api/v1/review-comments/${FINDING.id}`]: {
          body: { ...FINDING, state: "included" },
        },
      },
    });
    const focusedComment = (): string | undefined =>
      document.activeElement?.closest<HTMLElement>("[data-comment-id]")?.dataset.commentId;

    act(() => {
      document.querySelector<HTMLElement>(".changes-scroll")!.focus();
    });
    // The outdated comment quotes line 2, so it comes before the finding on line 3.
    await user.keyboard("n");
    await waitFor(() => {
      expect(focusedComment()).toBe(OUTDATED.id);
    });
    await user.keyboard("n");
    await waitFor(() => {
      expect(focusedComment()).toBe(FINDING.id);
    });
    await user.keyboard("p");
    await waitFor(() => {
      expect(focusedComment()).toBe(OUTDATED.id);
    });
    await user.keyboard("n");
    await waitFor(() => {
      expect(focusedComment()).toBe(FINDING.id);
    });
    await user.keyboard("a");

    await waitFor(() => {
      expect(readBodies(calls, "PATCH", `/api/v1/review-comments/${FINDING.id}`)).toEqual([
        { state: "included" },
      ]);
    });
  });

  it("writes n, p and a typed into the form as text, never stepping or including", async () => {
    const user = userEvent.setup();
    const { calls } = await renderSurface({ comments: [FINDING] });

    await user.click(screen.getByRole("button", { name: "Comment on line 2" }));
    const field = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Comment" });
    await user.type(field, "nap");

    expect(field.value).toBe("nap");
    expect(document.activeElement).toBe(field);
    expect(calls.filter((call) => call.method === "PATCH")).toEqual([]);
  });

  it("offers no + and no form on a tab of another workspace than the thread's, and says why", async () => {
    await renderSurface({ comments: [], workspaceId: OTHER_WORKSPACE.id });

    expect(screen.getByText("Open a thread in this workspace to comment.")).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Comment on line 2" })).toBeNull();
  });
});
