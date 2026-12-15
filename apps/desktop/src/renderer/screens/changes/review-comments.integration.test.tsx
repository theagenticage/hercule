/**
 * Tests the Review Comments of the Changes surface against the stubbed
 * controller (spec 17 §Change views, Review Comments): each comment under the
 * lines its excerpt matches, an outdated one in the file's strip, the form the
 * gutter opens and what it saves, Esc in the form, a finding's actions, the
 * keys n, p and a, a tab pinned to another workspace than the thread's, a
 * form and a write that outlive a move to another thread, a late answer, a
 * binary file's comments and a file whose type changed.
 *
 * jsdom draws no shadow root the diff library could fill, so the adapter
 * (`DiffView`) is replaced by a stand-in that draws the notes it is given, in
 * order, and a button that stands for the gutter's "+" on line 2. The
 * packaged app's end-to-end test drives the real library.
 */
import { Suspense, useState, type ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { buildFileDiffHandler, buildFileDiffsHandler } from "@hercule/client-core/testing";
import type { FileDiff, ReviewComment, WorkspaceChanges } from "@hercule/contract";
import {
  buildCreatedCommentId,
  buildReviewCommentHandlers,
  holdAnswer,
  SIDEBAR_FIXTURE,
  THREAD_FIXTURES,
  stubElementSize,
  type Call,
  type Handler,
  type ThreadRecords,
} from "../../app/testing";
import { reviewCommentsQuery, sessionQuery } from "../../app/queries";
import { renderThreadPart } from "../thread/testing";
import { ChangesSurface } from "./changes-surface";
import type { DiffCommenting, DiffNote } from "./diff-view";

vi.mock("./diff-view", () => ({
  DiffList: (props: ComponentProps<"div">) => <div {...props} />,
  revealNote: () => false,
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

/** Another thread of the same workspace, which a tab of the work's side pane can move to. */
const SIBLING = { ...THREAD.session, id: "01a06d02-7400-7000-8000-0000000000aa", title: "Sibling" };
/** A thread of the other workspace, where the tab's thread cannot comment. */
const ELSEWHERE = THREAD_FIXTURES.queued.session;

/**
 * Renders the Changes surface of the workspace `workspaceId` beside the
 * thread, whose controller holds `comments` (`buildReviewCommentHandlers`),
 * and waits until the file's diff is drawn. "Open <title>" buttons move the
 * surface to another thread, as a sibling thread opened beside the work's
 * pane does: the surface stays mounted. `changes` and `diffs` stand in for
 * the checkout's when given.
 */
const renderSurface = async ({
  comments,
  workspaceId,
  handlers,
  changes,
  diffs,
}: {
  readonly comments: readonly ReviewComment[];
  readonly workspaceId?: string;
  readonly handlers?: Readonly<Record<string, Handler>>;
  readonly changes?: WorkspaceChanges;
  readonly diffs?: readonly FileDiff[];
}) => {
  // The virtual list draws what fits in its scroller's height.
  stubElementSize(800, 2000);
  const shown = workspaceId ?? WORKSPACE.id;
  const checkoutId = SIDEBAR_FIXTURE.workspaces.find((each) => each.id === shown)!.checkouts[0]!
    .checkoutId;
  const held = [...comments];
  const rendered = await renderThreadPart(
    function MovableSurface({ sessionId }) {
      const [shownSession, setShownSession] = useState(sessionId);
      return (
        <>
          {[THREAD.session, SIBLING, ELSEWHERE].map((each) => (
            <button
              key={each.id}
              type="button"
              onClick={() => {
                setShownSession(each.id);
              }}
            >
              Open {each.title}
            </button>
          ))}
          <Suspense fallback={null}>
            <ChangesSurface workspaceId={shown} checkoutId={checkoutId} sessionId={shownSession} />
          </Suspense>
        </>
      );
    },
    {
      thread: THREAD,
      handlers: {
        [`GET /api/v1/workspaces/${shown}/changes`]: {
          body: { ...(changes ?? CHANGES), checkoutId },
        },
        [`GET /api/v1/workspaces/${shown}/file-diff`]: buildFileDiffHandler((path) =>
          (diffs ?? [DIFF]).find((each) => each.path === path),
        ),
        [`POST /api/v1/workspaces/${shown}/file-diffs`]: buildFileDiffsHandler((path) =>
          (diffs ?? [DIFF]).find((each) => each.path === path),
        ),
        ...buildReviewCommentHandlers(THREAD.session.id, held),
        [`GET /api/v1/sessions/${SIBLING.id}`]: { body: SIBLING },
        [`GET /api/v1/sessions/${SIBLING.id}/review-comments`]: { body: { items: [] } },
        [`GET /api/v1/sessions/${ELSEWHERE.id}`]: { body: ELSEWHERE },
        [`GET /api/v1/sessions/${ELSEWHERE.id}/review-comments`]: { body: { items: [] } },
        ...handlers,
      },
    },
  );
  // The other threads' sessions are read before a test moves to them, as a thread's loader does.
  await act(async () => {
    await Promise.all(
      [SIBLING.id, ELSEWHERE.id].map((id) =>
        rendered.queryClient.fetchQuery({ ...sessionQuery(rendered.client, id), gcTime: Infinity }),
      ),
    );
  });
  await screen.findByRole("region", { name: "Changes" });
  await waitFor(() => {
    const drawn = document.querySelector(".stub-diff, .changes-file-note");
    expect(drawn).not.toBeNull();
    expect(drawn?.textContent).not.toContain("Reading the diff");
  });
  return { ...rendered, held };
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

  it("keeps a comment written on the lines the gutter's + picks, until the user adds it to the message", async () => {
    const user = userEvent.setup();
    const { calls } = await renderSurface({ comments: [] });

    await user.click(screen.getByRole("button", { name: "Comment on line 2" }));
    const field = screen.getByRole("textbox", { name: "Comment" });
    expect(document.activeElement).toBe(field);
    expect(screen.getByRole("group", { name: "line 2" })).not.toBeNull();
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
    // The form closes, and the kept comment's card takes its place under the line.
    await waitFor(() => {
      expect(screen.queryByRole("textbox", { name: "Comment" })).toBeNull();
    });
    const card = document.querySelector<HTMLElement>('[data-note="new:2"]')!;
    expect(within(card).getByText("Why two?")).not.toBeNull();
    expect(
      readBodies(calls, "PATCH", `/api/v1/review-comments/${buildCreatedCommentId(1)}`),
    ).toEqual([]);

    // Adding it to the message is the user's next act.
    await user.click(within(card).getByRole("button", { name: "Add to message" }));
    await waitFor(() => {
      expect(
        readBodies(calls, "PATCH", `/api/v1/review-comments/${buildCreatedCommentId(1)}`),
      ).toEqual([{ state: "included" }]);
    });
    expect(await within(card).findByRole("button", { name: "In next message" })).not.toBeNull();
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
      // hears it: the page takes it before it reaches the field.
      expect(heard).toEqual([]);
      expect(escape).toBeUndefined();
    } finally {
      document.removeEventListener("keydown", listen);
    }
  });

  it("adds a finding to the message, and dismisses another", async () => {
    const user = userEvent.setup();
    const { calls } = await renderSurface({ comments: [FINDING] });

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

  it("deletes the quote of an outside review thread when its toggle takes it out, and offers it no Edit", async () => {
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
    const { calls } = await renderSurface({ comments: [quote] });
    await screen.findByRole("button", { name: "In next message" });
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "In next message" }));

    await waitFor(() => {
      expect(
        calls.filter((call) => call.method === "DELETE" && call.path.endsWith(quote.id)),
      ).toHaveLength(1);
    });
    expect(calls.some((call) => call.method === "PATCH")).toBe(false);
  });

  it("offers the user's own comment an Edit", async () => {
    await renderSurface({ comments: [OUTDATED] });
    expect(await screen.findByRole("button", { name: "Edit" })).not.toBeNull();
  });

  it("steps through the comments with n and p, and adds the focused one with a", async () => {
    const user = userEvent.setup();
    const { calls } = await renderSurface({ comments: [FINDING, OUTDATED] });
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

  it("cancels the form on Esc pressed on its Cancel button too", async () => {
    const user = userEvent.setup();
    await renderSurface({ comments: [] });
    const heard: KeyboardEvent[] = [];
    const listen = (event: KeyboardEvent): void => {
      heard.push(event);
    };
    document.addEventListener("keydown", listen);
    try {
      await user.click(screen.getByRole("button", { name: "Comment on line 2" }));
      act(() => {
        screen.getByRole("button", { name: "Cancel" }).focus();
      });
      await user.keyboard("{Escape}");

      expect(screen.queryByRole("textbox", { name: "Comment" })).toBeNull();
      expect(heard).toEqual([]);
    } finally {
      document.removeEventListener("keydown", listen);
    }
  });

  it("closes an open form on Esc pressed anywhere, before the maximized pane or the floating card", async () => {
    const user = userEvent.setup();
    await renderSurface({ comments: [] });
    // Stands for the thread's split, which leaves maximize on an Esc nothing took first.
    const heard: KeyboardEvent[] = [];
    const listen = (event: KeyboardEvent): void => {
      heard.push(event);
    };
    document.addEventListener("keydown", listen);
    try {
      await user.click(screen.getByRole("button", { name: "Comment on line 2" }));
      await user.type(screen.getByRole("textbox", { name: "Comment" }), "Half written");
      // The focus moves to the toolbar, outside the form.
      act(() => {
        screen.getByRole("button", { name: /Refresh/ }).focus();
      });
      heard.length = 0;
      let escape: KeyboardEvent | undefined;
      document.activeElement!.addEventListener("keydown", (event) => {
        escape = event as KeyboardEvent;
      });
      await user.keyboard("{Escape}");

      expect(screen.queryByRole("textbox", { name: "Comment" })).toBeNull();
      expect(heard).toEqual([]);
      // Taken before it reached the toolbar: a popover's close request is cancelled too.
      expect(escape).toBeUndefined();
      // With no form open, Esc goes on to the rest of the page again.
      await user.keyboard("{Escape}");
      expect(heard).toHaveLength(1);
    } finally {
      document.removeEventListener("keydown", listen);
    }
  });

  it("closes a form when the pane moves to another thread or to one that cannot comment here", async () => {
    const user = userEvent.setup();
    await renderSurface({ comments: [] });

    await user.click(screen.getByRole("button", { name: "Comment on line 2" }));
    await user.type(screen.getByRole("textbox", { name: "Comment" }), "Only for the Bun pin");
    await user.click(screen.getByRole("button", { name: "Open Sibling" }));
    expect(screen.queryByRole("textbox", { name: "Comment" })).toBeNull();
    // Back on the first thread, the form does not come back with another thread's words.
    await user.click(screen.getByRole("button", { name: `Open ${THREAD.session.title}` }));
    expect(screen.queryByRole("textbox", { name: "Comment" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Comment on line 2" }));
    await user.click(screen.getByRole("button", { name: `Open ${ELSEWHERE.title}` }));
    await screen.findByText("Open a thread in this workspace to comment.");
    expect(screen.queryByRole("textbox", { name: "Comment" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Comment on line 2" })).toBeNull();
  });

  it("keeps a comment saved while the pane moved on with its own thread", async () => {
    const user = userEvent.setup();
    const held = holdAnswer();
    const { queryClient, client } = await renderSurface({
      comments: [],
      handlers: { [`POST ${COMMENTS_PATH}`]: held.handler },
    });

    await user.click(screen.getByRole("button", { name: "Comment on line 2" }));
    await user.type(screen.getByRole("textbox", { name: "Comment" }), "Why two?");
    await user.click(screen.getByRole("button", { name: "Comment" }));
    await user.click(screen.getByRole("button", { name: "Open Sibling" }));
    const saved = buildComment(buildCreatedCommentId(1), {
      line: 2,
      excerpt: "const fee = 2;",
      body: "Why two?",
    });
    held.answer({ body: saved });

    await waitFor(() => {
      expect(
        queryClient.getQueryData(reviewCommentsQuery(client, THREAD.session.id).queryKey),
      ).toContainEqual(saved);
    });
    expect(queryClient.getQueryData(reviewCommentsQuery(client, SIBLING.id).queryKey)).toEqual([]);
  });

  it("keeps a comment the controller sent when an earlier update answers late", async () => {
    const user = userEvent.setup();
    const held = holdAnswer();
    // The list answers what the controller holds, until the test holds its reads, as a read
    // still on its way does.
    let list: readonly ReviewComment[] = [FINDING];
    let readsHeld = false;
    const { queryClient, client } = await renderSurface({
      comments: [FINDING],
      handlers: {
        [`PATCH /api/v1/review-comments/${FINDING.id}`]: held.handler,
        [`GET ${COMMENTS_PATH}`]: () =>
          readsHeld ? new Promise<never>(() => undefined) : { body: { items: list } },
      },
    });
    const readState = () =>
      queryClient
        .getQueryData(reviewCommentsQuery(client, THREAD.session.id).queryKey)
        ?.find((each) => each.id === FINDING.id)?.state;

    await user.click(screen.getByRole("button", { name: "Add to message" }));
    // Meanwhile a message carried it, and the live read saw it sent.
    list = [
      {
        ...FINDING,
        state: "sent",
        sentInputId: "01a06d02-7700-7000-8000-0000000000b1",
        sentBy: "user",
        updatedAt: "2026-09-10T09:30:00.000Z",
      },
    ];
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: reviewCommentsQuery(client, THREAD.session.id).queryKey,
      });
    });
    await screen.findByText("Sent");
    readsHeld = true;
    held.answer({
      body: { ...FINDING, state: "included", updatedAt: "2026-09-10T09:25:00.000Z" },
    });

    // The answer is older than what the list holds, so it changes nothing, before any read.
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });
    expect(readState()).toBe("sent");
    expect(screen.getByText("Sent")).not.toBeNull();
  });

  it("keeps every other card waiting while one write runs, and ends as the controller has it", async () => {
    const user = userEvent.setup();
    const store = [FINDING, OUTDATED];
    const base = buildReviewCommentHandlers(THREAD.session.id, store);
    // The finding's update answers once the test opens the gate.
    let openGate = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    const findingKey = `PATCH /api/v1/review-comments/${FINDING.id}`;
    const { calls, queryClient, client } = await renderSurface({
      comments: [],
      handlers: {
        ...base,
        [findingKey]: async (call) => {
          await gate;
          const handler = base[findingKey]!;
          return typeof handler === "function" ? handler(call) : handler;
        },
      },
    });
    const reads = (): number =>
      calls.filter((call) => call.method === "GET" && call.path === COMMENTS_PATH).length;

    await user.click(await screen.findByRole("button", { name: "Add to message" }));
    // While the finding's write runs, the other card waits: no two writes of a thread at once.
    const other = screen.getByRole("button", { name: "In next message" });
    expect(other.getAttribute("aria-disabled")).toBe("true");
    await user.click(other);
    const readsBefore = reads();
    // The controller also changed the finding's text meanwhile, which no answer carries.
    store[0] = { ...store[0]!, body: "Read the rate from the settings, per country." };
    await act(async () => {
      openGate();
      await gate;
    });

    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });
    expect(reads()).toBeGreaterThan(readsBefore);
    expect(calls.filter((call) => call.path === `/api/v1/review-comments/${OUTDATED.id}`)).toEqual(
      [],
    );
    const list = queryClient.getQueryData(reviewCommentsQuery(client, THREAD.session.id).queryKey);
    expect(list?.map((each) => [each.id, each.state, each.body])).toEqual([
      [FINDING.id, "included", "Read the rate from the settings, per country."],
      [OUTDATED.id, "included", OUTDATED.body],
    ]);
  });

  it("keeps a comment written while the list's first read is still on its way", async () => {
    const user = userEvent.setup();
    const store: ReviewComment[] = [];
    const base = buildReviewCommentHandlers(THREAD.session.id, store);
    const listKey = `GET ${COMMENTS_PATH}`;
    // The first read answers only when the test says, with the list as it was before the write.
    const firstRead = holdAnswer();
    let reads = 0;
    const { queryClient, client } = await renderSurface({
      comments: [],
      handlers: {
        ...base,
        [listKey]: (call) => {
          reads += 1;
          if (reads === 1) return firstRead.handler();
          const handler = base[listKey]!;
          return typeof handler === "function" ? handler(call) : handler;
        },
      },
    });
    const readList = () =>
      queryClient.getQueryData(reviewCommentsQuery(client, THREAD.session.id).queryKey);
    expect(readList()).toBeUndefined();

    await user.click(screen.getByRole("button", { name: "Comment on line 2" }));
    await user.type(screen.getByRole("textbox", { name: "Comment" }), "Why two?");
    await user.click(screen.getByRole("button", { name: "Comment" }));

    // A read after the write answers with it, whatever the first read says later.
    await screen.findByText("Why two?");
    expect(reads).toBe(2);
    firstRead.answer({ body: { items: [] } });
    await waitFor(() => {
      expect(queryClient.isFetching()).toBe(0);
    });
    expect(readList()?.map((each) => each.body)).toEqual(["Why two?"]);
    expect(screen.getByText("Why two?")).not.toBeNull();
  });

  it("lists the comments of a file the list calls binary, which is never read, in its strip", async () => {
    const logo = { ...CHANGES.files[0]!, path: "public/logo.png", binary: true, revision: "r2" };
    const onLogo = buildComment("01a23c00-0000-7000-8000-0000000000f5", {
      line: 1,
      excerpt: "PNG",
      body: "Use the SVG.",
    });
    const { calls } = await renderSurface({
      comments: [{ ...onLogo, anchor: { ...onLogo.anchor, path: logo.path } }],
      changes: { ...CHANGES, files: [logo] },
    });

    const strip = await screen.findByRole("group", { name: "Outdated comments" });
    expect(strip.textContent).toContain("1 comment cannot be shown on this diff.");
    expect(within(strip).getByText("Use the SVG.")).not.toBeNull();
    expect(calls.filter((call) => call.path.includes("/file-diff"))).toEqual([]);
  });

  it("places comments on the section a file whose type changed draws, and the rest in its strip", async () => {
    const twoSections = [
      `diff --git a/${PATH} b/${PATH}`,
      "deleted file mode 100644",
      `--- a/${PATH}`,
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-target.txt",
      `diff --git a/${PATH} b/${PATH}`,
      "new file mode 120000",
      "--- /dev/null",
      `+++ b/${PATH}`,
      "@@ -0,0 +1 @@",
      "+target.txt",
      "",
    ].join("\n");
    const onOld = buildComment("01a23c00-0000-7000-8000-0000000000f6", {
      line: 1,
      excerpt: "target.txt",
      body: "On the regular file.",
    });
    const onNew = buildComment("01a23c00-0000-7000-8000-0000000000f7", {
      line: 1,
      excerpt: "target.txt",
      body: "On the link.",
    });
    await renderSurface({
      comments: [{ ...onOld, anchor: { ...onOld.anchor, side: "old" } }, onNew],
      diffs: [{ ...DIFF, patch: twoSections }],
    });

    const placed = document.querySelector<HTMLElement>('[data-note="old:1"]')!;
    expect(within(placed).getByText("On the regular file.")).not.toBeNull();
    const strip = screen.getByRole("group", { name: "Outdated comments" });
    expect(within(strip).getByText("On the link.")).not.toBeNull();
  });
});
