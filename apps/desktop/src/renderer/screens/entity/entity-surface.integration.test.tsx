/**
 * Tests the Entity surface and the Changes surface's pull request overlay
 * against the stubbed controller (spec 17 §Change views): Review mode
 * places a pull request's review threads by the lines they quote, counts
 * each file's open threads, and adds a thread to the next message with its
 * origin; Reference mode says when its source asked to wait and reads it
 * only once; a thing no Connection can read is not read; and the Changes
 * surface of the checkout on the pull request's branch overlays the same
 * threads, showing one already in the next message as such.
 *
 * jsdom draws no shadow root the diff library could fill, so the adapter
 * (`DiffView`) is replaced by a stand-in that draws the notes it is given.
 */
import { Suspense, useState, type ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { buildFileDiffHandler, buildFileDiffsHandler } from "@hercule/client-core/testing";
import {
  CHOOSE_A_POSTING_ACCOUNT,
  REPOSITORY_POSTING_ACCOUNT_UNUSABLE,
  MAX_REVIEW_COMMENTS_PER_INPUT,
  type EntityChanges,
  type FileDiff,
  type ReviewComment,
  type ReviewThread,
  type TaskLinkedEntity,
  type WorkspaceChanges,
} from "@hercule/contract";
import {
  buildErrorBody,
  buildCreatedCommentId,
  buildReviewCommentHandlers,
  FIXTURE_GITHUB_CONNECTION,
  holdAnswer,
  SIDEBAR_FIXTURE,
  THREAD_FIXTURES,
  stopRequestTimeLimit,
  stubElementSize,
  type Call,
  type Handler,
  type ThreadRecords,
} from "../../app/testing";
import { buildRepo } from "@hercule/client-core/threads/testing";
import { entitySourceKey } from "../../app/source-staleness";
import { ChangesSurface } from "../changes/changes-surface";
import type { DiffCommenting, DiffNote } from "../changes/diff-view";
import { revealReviewComment } from "../review/reveal-comment";
import { reviewCommentMutationKey } from "../review/use-review-comments";
import { renderThreadPart } from "../thread/testing";
import { EntitySurface } from "./entity-surface";

vi.mock("../changes/diff-view", () => ({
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

const TASK_ID = "01a06d02-7500-7000-8000-000000000001";

/** The idle thread, on a Task, which works in webshop's main workspace, on `main`. */
const THREAD: ThreadRecords = {
  ...THREAD_FIXTURES.finished,
  session: { ...THREAD_FIXTURES.finished.session, taskId: TASK_ID },
};
const WORKSPACE = SIDEBAR_FIXTURE.workspaces.find(
  (each) => each.id === THREAD.session.workspaceId,
)!;
const CHECKOUT_ID = WORKSPACE.checkouts[0]!.checkoutId;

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

/** The pull request whose head is the thread's branch, `main` of webshop. */
const PULL_REQUEST: TaskLinkedEntity = {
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
  repository: {
    target: { remote: "github.com/acme/webshop" },
    head: { remote: "github.com/acme/webshop", branch: "main" },
  },
  access: "ok",
  hasChangeReview: true,
};

/** A Sentry error, which has no change to review. */
const ERROR: TaskLinkedEntity = {
  ...PULL_REQUEST,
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
const thread = (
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
const TAX = thread("tax", 9, [
  " const total = 0;",
  "-const fee = 1;",
  "+const fee = 2;",
  "+const tax = 3;",
]);
/** On a line the diff no longer holds: in the outdated strip. */
const GONE = thread("gone", 2, [" const total = 0;", "+const fee = 5;"], { outdated: true });
/** Resolved, so the overlay folds it and the counts do not count it. */
const DONE = thread("done", 2, [" const total = 0;", "-const fee = 1;", "+const fee = 2;"], {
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

const SOURCE = `/api/v1/external-entities/${PULL_REQUEST.id}`;
const COMMENTS_PATH = `/api/v1/sessions/${THREAD.session.id}/review-comments`;

/** The stubbed controller's answers for the Task's links and the pull request's source. */
const buildSourceHandlers = (): Readonly<Record<string, Handler>> => ({
  [`GET /api/v1/tasks/${TASK_ID}/external-entities`]: {
    body: { items: [PULL_REQUEST, ERROR] },
  },
  [`GET ${SOURCE}/blocks`]: { body: { blocks: [] } },
  [`GET ${SOURCE}/changes`]: { body: ENTITY_CHANGES },
  [`GET ${SOURCE}/review-threads`]: { body: { threads: [TAX, GONE, DONE], truncated: false } },
});

/** Renders the Entity surface of `entity` beside the thread, whose controller holds `comments`. */
const renderEntity = (
  entity: TaskLinkedEntity,
  comments: ReviewComment[],
  handlers: Readonly<Record<string, Handler>> = {},
) => {
  stubElementSize(800, 2000);
  return renderThreadPart(
    ({ sessionId }) => (
      <Suspense fallback={null}>
        <EntitySurface
          entityId={entity.id}
          linked={{ kind: "linked", entity }}
          sessionId={sessionId}
          onClose={() => undefined}
        />
      </Suspense>
    ),
    {
      thread: THREAD,
      handlers: {
        ...buildSourceHandlers(),
        ...buildReviewCommentHandlers(THREAD.session.id, comments),
        ...handlers,
      },
    },
  );
};

/** Returns the requests sent to `method` `path`, oldest first. */
const readCalls = (calls: readonly Call[], method: string, path: string): readonly Call[] =>
  calls.filter((call) => call.method === method && call.path === path);

describe("Review mode", () => {
  it("places each open thread at the lines it quotes, folds a resolved one, and counts the file's open threads", async () => {
    await renderEntity(PULL_REQUEST, []);

    const placed = await waitFor(() => {
      const note = document.querySelector<HTMLElement>('[data-note="new:3"]');
      expect(note).not.toBeNull();
      return note!;
    });
    expect(within(placed).getByText("About tax.")).not.toBeNull();
    const strip = screen.getByRole("group", { name: "Outdated review threads" });
    expect(strip.textContent).toContain("1 review thread quotes lines this diff does not hold.");
    // An outdated thread starts folded to its head and its first line, and unfolds on its chevron.
    expect(within(strip).getByText("1 comment")).not.toBeNull();
    expect(within(strip).getByText("About gone.").className).toBe("changes-thread-preview");
    await userEvent.click(within(strip).getByRole("button", { name: "Unfold the thread" }));
    expect(within(strip).queryByText("1 comment")).toBeNull();
    expect(within(strip).getByText("About gone.").className).not.toBe("changes-thread-preview");
    // The resolved thread is placed, folded to its head and its first line.
    const resolved = document.querySelector<HTMLElement>('[data-thread-id="done"]')!;
    expect(within(resolved).getByText("About done.").className).toBe("changes-thread-preview");
    expect(screen.getByRole("img", { name: "2 open review threads" })).not.toBeNull();
    // The head draws what Hercule stores, and the toolbar offers no Viewed.
    expect(screen.getByRole("heading", { name: "#87 Charge the fee" })).not.toBeNull();
    expect(screen.queryByRole("checkbox", { name: "Viewed" })).toBeNull();
  });

  it("folds a thread the source resolves, whatever the user's fold was", async () => {
    const user = userEvent.setup();
    let resolved = false;
    await renderEntity(PULL_REQUEST, [], {
      [`GET ${SOURCE}/review-threads`]: () => ({
        body: { threads: [{ ...TAX, resolved }], truncated: false },
      }),
    });

    const card = await waitFor(() => {
      const found = document.querySelector<HTMLElement>('[data-thread-id="tax"]');
      expect(found).not.toBeNull();
      return found!;
    });
    expect(within(card).getByText("About tax.").className).not.toBe("changes-thread-preview");
    resolved = true;
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => {
      expect(within(card).getByText("About tax.").className).toBe("changes-thread-preview");
    });
    expect(within(card).getByRole("button", { name: "Unfold the thread" })).not.toBeNull();
  });

  it("says Refreshing only for the user's own Refresh, not for the threads' poll", async () => {
    const user = userEvent.setup();
    const gate = buildGate();
    let reads = 0;
    const rendered = await renderEntity(PULL_REQUEST, [], {
      [`GET ${SOURCE}/review-threads`]: async () => {
        reads += 1;
        if (reads > 1) await gate.passed;
        return { body: { threads: [TAX], truncated: false } };
      },
    });
    await screen.findByRole("button", { name: "Refresh" });
    await waitFor(() => {
      expect(reads).toBe(1);
    });

    // A poll is a background read of the threads: the button stays as it was.
    void rendered.queryClient.refetchQueries({
      queryKey: [...entitySourceKey(PULL_REQUEST.id), "threads"],
    });
    await waitFor(() => {
      expect(reads).toBe(2);
    });
    expect(screen.getByRole("button", { name: "Refresh" })).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Refreshing…" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByRole("button", { name: "Refreshing…" })).not.toBeNull();
    await gate.open();
    expect(await screen.findByRole("button", { name: "Refresh" })).not.toBeNull();
  });

  it("draws a thread's comments as Markdown with a time that links to them, and a suggestion as a suggested change", async () => {
    const [first] = TAX.comments;
    const rich: ReviewThread = {
      ...TAX,
      comments: [
        { ...first!, body: "Use **const** here.\n\n<!-- bot: hidden -->" },
        {
          author: { name: "dev-sam" },
          body: "Try:\n```suggestion\nconst tax = 4;\n```",
          createdAt: "2026-09-10T09:05:00.000Z",
          url: "https://github.com/acme/webshop/pull/87#discussion_reply",
        },
      ],
    };
    await renderEntity(PULL_REQUEST, [], {
      [`GET ${SOURCE}/review-threads`]: { body: { threads: [rich], truncated: false } },
    });

    const card = await waitFor(() => {
      const found = document.querySelector<HTMLElement>('[data-thread-id="tax"]');
      expect(found).not.toBeNull();
      return found!;
    });
    expect(card.querySelector("strong")?.textContent).toBe("const");
    expect(card.textContent).not.toContain("bot: hidden");
    const suggestion = card.querySelector(".changes-suggest")!;
    expect(suggestion.textContent).toContain("Suggested change");
    expect(
      [...suggestion.querySelectorAll("[data-kind]")].map(
        (line) => `${line.getAttribute("data-kind")}:${line.textContent}`,
      ),
    ).toEqual(["removed:-const tax = 3;", "added:+const tax = 4;"]);
    const times = [...card.querySelectorAll<HTMLAnchorElement>("a.changes-thread-time")];
    expect(times.map((link) => link.href)).toEqual([
      first!.url,
      "https://github.com/acme/webshop/pull/87#discussion_reply",
    ]);
  });

  it("adds a thread to the next message with its origin, and includes the open comment that already quotes it", async () => {
    const user = userEvent.setup();
    const open: ReviewComment = {
      id: "01a23c00-0000-7000-8000-0000000000e1",
      sessionId: THREAD.session.id,
      anchor: {
        kind: "entityDiff",
        entityId: PULL_REQUEST.id,
        path: PATH,
        side: "new",
        startLine: 2,
        endLine: 2,
        excerpt: "const fee = 5;",
      },
      body: "marta-vos: About gone.",
      origin: {
        entityId: PULL_REQUEST.id,
        entityRef: PULL_REQUEST.ref,
        externalThreadId: "gone",
        author: { name: "marta-vos" },
        url: "https://github.com/acme/webshop/pull/87#discussion_gone",
      },
      state: "open",
      createdAt: "2026-09-10T09:10:00.000Z",
      createdBy: "user",
      updatedAt: "2026-09-10T09:10:00.000Z",
    };
    const { calls } = await renderEntity(PULL_REQUEST, [open]);

    const tax = await waitFor(() => {
      const card = document.querySelector<HTMLElement>('[data-thread-id="tax"]');
      expect(card).not.toBeNull();
      return card!;
    });
    await user.click(within(tax).getByRole("button", { name: "Add to message" }));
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
    await within(tax).findByRole("button", { name: "In next message" });

    // The thread already quoted by an open comment: the controller answers that comment, which
    // is included, and its card is the thread's own, never a second one.
    const gone = document.querySelector<HTMLElement>('[data-thread-id="gone"]')!;
    await user.click(within(gone).getByRole("button", { name: "Add to message" }));
    await within(gone).findByRole("button", { name: "In next message" });
    expect(readCalls(calls, "PATCH", `/api/v1/review-comments/${open.id}`)).toHaveLength(1);
    expect(screen.queryByText("marta-vos: About gone.")).toBeNull();
  });
});

describe("Posting a Review Comment to GitHub", () => {
  const COMMIT = "9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d";
  const PUBLISH_PATH = "/api/v1/review-comments/01a23c00-0000-7000-8000-0000000000c1/publish";
  const POSTED_URL = "https://github.com/acme/webshop/pull/87#discussion_posted";
  /** The user's personal GitHub account, their default. */
  const PERSONAL = {
    ...FIXTURE_GITHUB_CONNECTION,
    id: "01a06d02-7700-7000-8000-000000000002",
    displayName: "rogier-home",
  };
  /** The Task's links: the pull request, landing in the webshop repository. */
  const READ = {
    [`GET /api/v1/tasks/${TASK_ID}/external-entities`]: { body: { items: [PULL_REQUEST] } },
  };
  /**
   * The user's two GitHub accounts: the work one ("rogier"), which the webshop
   * repository designates, and the personal default. A comment posts as the
   * repository's account.
   */
  const accounts = (work = FIXTURE_GITHUB_CONNECTION) => ({
    ...READ,
    "GET /api/v1/connections": { body: { items: [work, PERSONAL] } },
    "GET /api/v1/settings": {
      body: { controller: {}, user: { "github.defaultConnectionId": PERSONAL.id } },
    },
    "GET /api/v1/resources": {
      body: {
        items: [
          {
            ...buildRepo(
              "01a06d02-7800-7000-8000-000000000001",
              "https://github.com/acme/webshop",
              "github.com/acme/webshop",
            ),
            connectionId: FIXTURE_GITHUB_CONNECTION.id,
          },
        ],
      },
    },
  });
  const ACCOUNT = accounts();
  /** The user's kept comment on the tax line, written against `COMMIT`. */
  const KEPT: ReviewComment = {
    id: "01a23c00-0000-7000-8000-0000000000c1",
    sessionId: THREAD.session.id,
    anchor: {
      kind: "entityDiff",
      entityId: PULL_REQUEST.id,
      path: PATH,
      side: "new",
      startLine: 3,
      endLine: 3,
      excerpt: "const tax = 3;",
      commit: COMMIT,
    },
    body: "Name this rate.",
    state: "open",
    createdAt: "2026-09-10T09:10:00.000Z",
    createdBy: "user",
    updatedAt: "2026-09-10T09:10:00.000Z",
  };
  const PUBLISHED: ReviewComment = {
    ...KEPT,
    publication: { url: POSTED_URL, publishedAt: "2026-09-10T09:30:00.000Z" },
  };
  /** The thread GitHub holds once the comment is posted. */
  const POSTED = thread(
    "posted",
    3,
    [" const total = 0;", "-const fee = 1;", "+const fee = 2;", "+const tax = 3;"],
    {
      comments: [
        {
          author: { name: "you" },
          body: "Name this rate.",
          createdAt: "2026-09-10T09:30:00.000Z",
          url: POSTED_URL,
        },
      ],
    },
  );

  it("posts the comment, shows Posting while it runs, and leaves the GitHub thread's card in its place", async () => {
    const user = userEvent.setup();
    const held = holdAnswer();
    let posted = false;
    const heldComments = [{ ...KEPT }];
    const { calls } = await renderEntity(PULL_REQUEST, heldComments, {
      ...ACCOUNT,
      [`POST ${PUBLISH_PATH}`]: held.handler,
      [`GET ${SOURCE}/review-threads`]: () => ({
        body: { threads: posted ? [TAX, POSTED] : [TAX], truncated: false },
      }),
    });

    const card = await screen.findByRole("group", { name: "Your comment" });
    await user.click(
      await within(card).findByRole("button", { name: "Post to GitHub as @rogier" }),
    );
    const posting = await within(card).findByRole("button", { name: "Posting…" });
    expect(posting.getAttribute("aria-disabled")).toBe("true");
    expect(
      within(card).getByRole("button", { name: "Add to message" }).getAttribute("aria-disabled"),
    ).toBe("true");

    posted = true;
    heldComments[0] = PUBLISHED;
    held.answer({ body: PUBLISHED });
    await waitFor(() => {
      expect(document.querySelector('[data-thread-id="posted"]')).not.toBeNull();
    });
    expect(screen.queryByRole("group", { name: "Your comment" })).toBeNull();
    expect(readCalls(calls, "POST", PUBLISH_PATH)).toHaveLength(1);
  });

  it("shows a posted, included comment as its GitHub thread's own state, and takes that same comment out on a press", async () => {
    const user = userEvent.setup();
    const included: ReviewComment = { ...PUBLISHED, state: "included" };
    const { calls } = await renderEntity(PULL_REQUEST, [included], {
      [`GET ${SOURCE}/review-threads`]: { body: { threads: [TAX, POSTED], truncated: false } },
    });

    const card = await waitFor(() => {
      const found = document.querySelector<HTMLElement>('[data-thread-id="posted"]');
      expect(found).not.toBeNull();
      return found!;
    });
    const pressed = await within(card).findByRole("button", { name: "In next message" });
    expect(pressed.getAttribute("aria-pressed")).toBe("true");
    await user.click(pressed);
    await within(card).findByRole("button", { name: "Add to message" });
    expect(readCalls(calls, "PATCH", `/api/v1/review-comments/${included.id}`)).toHaveLength(1);
    expect(readCalls(calls, "POST", COMMENTS_PATH)).toHaveLength(0);
  });

  it("shows a chip's sent, posted comment by its GitHub thread's card, though the card offers to quote the replies", async () => {
    const sent: ReviewComment = { ...PUBLISHED, state: "sent" };
    const replied: ReviewThread = {
      ...POSTED,
      comments: [
        ...POSTED.comments,
        {
          author: { name: "marta-vos" },
          body: "Agreed.",
          createdAt: "2026-09-10T10:00:00.000Z",
          url: `${POSTED_URL}-reply`,
        },
      ],
    };
    revealReviewComment(sent.id);
    await renderEntity(PULL_REQUEST, [sent], {
      [`GET ${SOURCE}/review-threads`]: { body: { threads: [TAX, replied], truncated: false } },
    });

    await waitFor(() => {
      expect((document.activeElement as HTMLElement | null)?.getAttribute("data-thread-id")).toBe(
        "posted",
      );
    });
    expect(
      within(document.activeElement as HTMLElement).getByRole("button", { name: "Add to message" }),
    ).toBeTruthy();
  });

  it("says why a post failed, offers Retry post when posting again can work, and posts again on it", async () => {
    const user = userEvent.setup();
    let attempts = 0;
    const heldComments = [{ ...KEPT }];
    const { calls } = await renderEntity(PULL_REQUEST, heldComments, {
      ...ACCOUNT,
      [`POST ${PUBLISH_PATH}`]: () => {
        attempts += 1;
        if (attempts === 1) {
          return {
            status: 409,
            body: {
              error: {
                code: "invalid_state",
                message: "GitHub asked to wait 40 seconds.",
                details: { reason: "rate-limited" },
              },
            },
          };
        }
        heldComments[0] = PUBLISHED;
        return { body: PUBLISHED };
      },
    });

    const card = await screen.findByRole("group", { name: "Your comment" });
    await user.click(
      await within(card).findByRole("button", { name: "Post to GitHub as @rogier" }),
    );
    await within(card).findByText("GitHub asked to wait 40 seconds.");
    await user.click(within(card).getByRole("button", { name: "Retry post" }));
    await waitFor(() => {
      expect(readCalls(calls, "POST", PUBLISH_PATH)).toHaveLength(2);
    });
    const link = await within(card).findByRole("link", { name: "On GitHub" });
    expect(link.getAttribute("href")).toBe(POSTED_URL);
    // Editing or deleting it would change only Hercule's copy, never GitHub's.
    expect(within(card).queryByRole("button", { name: "Edit" })).toBeNull();
    expect(within(card).queryByRole("button", { name: "Delete" })).toBeNull();
    expect(within(card).queryByText("GitHub asked to wait 40 seconds.")).toBeNull();
  });

  it("says why a post failed, with no retry, when posting again would fail the same way", async () => {
    const user = userEvent.setup();
    await renderEntity(PULL_REQUEST, [{ ...KEPT }], {
      ...ACCOUNT,
      [`POST ${PUBLISH_PATH}`]: {
        status: 409,
        body: { error: { code: "invalid_state", message: "GitHub refused the comment." } },
      },
    });

    const card = await screen.findByRole("group", { name: "Your comment" });
    await user.click(
      await within(card).findByRole("button", { name: "Post to GitHub as @rogier" }),
    );
    await within(card).findByText("GitHub refused the comment.");
    expect(within(card).queryByRole("button", { name: /Retry|Post to GitHub/ })).toBeNull();
  });

  it("says why no account can post the comment, in place of the act", async () => {
    await renderEntity(PULL_REQUEST, [{ ...KEPT }], READ);

    const card = await screen.findByRole("group", { name: "Your comment" });
    await within(card).findByText(CHOOSE_A_POSTING_ACCOUNT);
    expect(within(card).queryByRole("button", { name: /Post to GitHub/ })).toBeNull();
    expect(within(card).getByRole("button", { name: "Delete" })).not.toBeNull();
  });

  it("says the repository's account cannot post, and never offers the default in its place", async () => {
    await renderEntity(
      PULL_REQUEST,
      [{ ...KEPT }],
      accounts({ ...FIXTURE_GITHUB_CONNECTION, status: "needs-reauth" }),
    );

    const card = await screen.findByRole("group", { name: "Your comment" });
    await within(card).findByText(REPOSITORY_POSTING_ACCOUNT_UNUSABLE);
    expect(within(card).queryByRole("button", { name: /Post to GitHub/ })).toBeNull();
  });

  it("offers no Post button on a comment written without a commit", async () => {
    const { anchor } = KEPT;
    if (anchor.kind !== "entityDiff") throw new Error("the fixture is an entityDiff anchor");
    const { kind, entityId, path, side, startLine, endLine, excerpt } = anchor;
    const bare = { kind, entityId, path, side, startLine, endLine, excerpt };
    await renderEntity(PULL_REQUEST, [{ ...KEPT, anchor: bare }], ACCOUNT);

    const card = await screen.findByRole("group", { name: "Your comment" });
    expect(within(card).queryByRole("button", { name: /Post to GitHub/ })).toBeNull();
    expect(within(card).getByRole("button", { name: "Edit" })).not.toBeNull();
  });
});

describe("Reference mode", () => {
  it("says the source asked to wait, with how long, and reads it once", async () => {
    const { calls } = await renderEntity(ERROR, [], {
      [`GET /api/v1/external-entities/${ERROR.id}/blocks`]: {
        status: 409,
        body: {
          error: {
            code: "invalid_state",
            message: "Sentry asked to wait 40 seconds before it is read again.",
            details: { reason: "rate-limited" },
          },
        },
      },
    });

    await screen.findByText("The source asked Hercule to wait");
    expect(
      screen.getByText("Sentry asked to wait 40 seconds before it is read again."),
    ).not.toBeNull();
    expect(
      screen.getByRole("heading", { name: "WEBSHOP-1 TypeError: fee is undefined" }),
    ).not.toBeNull();
    expect(readCalls(calls, "GET", `/api/v1/external-entities/${ERROR.id}/blocks`)).toHaveLength(1);
  });

  it("reads nothing of a thing no Connection can read, and says so under what Hercule stores", async () => {
    const { calls } = await renderEntity({ ...PULL_REQUEST, access: "inaccessible" }, []);

    await screen.findByText(/No Connection can read it now/);
    expect(screen.getByText("last known")).not.toBeNull();
    expect(calls.filter((call) => call.path.startsWith(SOURCE))).toEqual([]);
  });
});

/** The checkout's own read: the one file the pull request changes too. */
const CHECKOUT_CHANGES: WorkspaceChanges = {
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

const QUOTE_ID = "01a23c00-0000-7000-8000-0000000000e2";
const LATER_ID = "01a23c00-0000-7000-8000-0000000000e3";

/** Returns the session's comment, in `state`, that quotes the thread `threadId` of the pull request. */
const buildQuote = (
  id: string,
  threadId: string,
  state: ReviewComment["state"],
  path = PATH,
): ReviewComment => ({
  id,
  sessionId: THREAD.session.id,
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
  createdAt: "2026-09-10T09:10:00.000Z",
  createdBy: "user",
  updatedAt: "2026-09-10T09:10:00.000Z",
});

/**
 * Renders the Changes surface of the thread's checkout, whose Task links
 * `linked`; `handlers` add or replace answers.
 */
const renderOverlay = (
  linked: readonly TaskLinkedEntity[],
  comments: ReviewComment[],
  handlers: Readonly<Record<string, Handler>> = {},
) => {
  stubElementSize(800, 2000);
  return renderThreadPart(
    ({ sessionId }) => (
      <Suspense fallback={null}>
        <ChangesSurface workspaceId={WORKSPACE.id} checkoutId={CHECKOUT_ID} sessionId={sessionId} />
      </Suspense>
    ),
    {
      thread: THREAD,
      handlers: {
        ...buildSourceHandlers(),
        [`GET /api/v1/tasks/${TASK_ID}/external-entities`]: { body: { items: linked } },
        ...buildReviewCommentHandlers(THREAD.session.id, comments),
        [`GET /api/v1/workspaces/${WORKSPACE.id}/changes`]: { body: CHECKOUT_CHANGES },
        [`GET /api/v1/workspaces/${WORKSPACE.id}/file-diff`]: buildFileDiffHandler(() => DIFF),
        [`POST /api/v1/workspaces/${WORKSPACE.id}/file-diffs`]: buildFileDiffsHandler(() => DIFF),
        ...handlers,
      },
    },
  );
};

describe("the Changes surface's pull request overlay", () => {
  it("overlays the branch's pull request's threads by their text, folds a resolved one, and shows one already in the message", async () => {
    await renderOverlay([PULL_REQUEST, ERROR], [buildQuote(QUOTE_ID, "tax", "included")]);

    const tax = await waitFor(() => {
      const card = document.querySelector<HTMLElement>(
        '[data-note="new:3"] [data-thread-id="tax"]',
      );
      expect(card).not.toBeNull();
      return card!;
    });
    expect(within(tax).getByRole("button", { name: "In next message" })).not.toBeNull();
    // The resolved thread shows folded to its head and is not counted; the quoting comment has no card of its own.
    const done = document.querySelector<HTMLElement>('[data-thread-id="done"]');
    expect(done).not.toBeNull();
    expect(within(done!).getByText("About done.").className).toBe("changes-thread-preview");
    expect(screen.queryByText("marta-vos: About tax.")).toBeNull();
    expect(screen.getByRole("img", { name: "2 open review threads" })).not.toBeNull();
  });

  it("reads nothing of a pull request no Connection can read, and draws none of its threads", async () => {
    const { calls } = await renderOverlay([{ ...PULL_REQUEST, access: "inaccessible" }], []);

    await waitFor(() => {
      expect(document.querySelector(".stub-diff")).not.toBeNull();
    });
    expect(calls.filter((call) => call.path.startsWith(SOURCE))).toEqual([]);
    expect(document.querySelector("[data-thread-id]")).toBeNull();
    expect(screen.queryByRole("img", { name: /open review thread/ })).toBeNull();
  });
});

describe("Review mode's Review Threads", () => {
  it("lists the open threads, adds all that are not in the message yet, and folds the resolved", async () => {
    const user = userEvent.setup();
    // The thread about the whole file can be listed, never quoted. A row shows its text plain.
    const plain = thread("whole", 1, []);
    const whole = thread("whole", 1, [], {
      line: null,
      originalLine: null,
      comments: [{ ...plain.comments[0]!, body: "**About** `whole`." }],
    });
    const twin = buildQuote(QUOTE_ID, "gone", "open");
    const { calls } = await renderEntity(PULL_REQUEST, [twin], {
      [`GET ${SOURCE}/review-threads`]: {
        body: { threads: [TAX, GONE, whole, DONE], truncated: false },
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
    expect(within(section).queryByText("About done.")).toBeNull();

    await user.click(within(section).getByRole("button", { name: "Add all to message" }));
    // A create for the thread no comment quotes; the open twin is included by its id, never created again.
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
      { name: "In next message" },
    );
    expect(within(section).queryByRole("button", { name: "Add all to message" })).toBeNull();

    await user.click(within(section).getByRole("button", { name: "1 resolved" }));
    expect(within(section).getByText("About done.")).not.toBeNull();
  });

  it("shows a thread's card from its row, in the outdated strip of its file", async () => {
    const user = userEvent.setup();
    await renderEntity(PULL_REQUEST, []);

    const section = await screen.findByRole("region", { name: "Review threads" });
    const row = await waitFor(() => {
      const found = section.querySelector<HTMLElement>('[data-thread-row="gone"]');
      expect(found).not.toBeNull();
      return found!;
    });
    await user.click(within(row).getByRole("button", { name: /About gone/ }));
    await waitFor(() => {
      expect(
        (document.activeElement as HTMLElement | null)
          ?.closest("[data-thread-id]")
          ?.getAttribute("data-thread-id"),
      ).toBe("gone");
    });
    expect(
      document.activeElement?.closest('[aria-label="Outdated review threads"]'),
    ).not.toBeNull();
  });
});

/**
 * Returns a gate a stubbed answer waits behind, and the function that opens it
 * inside `act`. The request stays pending while the test clicks and types,
 * which on a busy machine can outlast the app's request time limit and fail
 * the request, so the limit is stopped (`stopRequestTimeLimit`).
 */
const buildGate = (): { readonly passed: Promise<void>; readonly open: () => Promise<void> } => {
  stopRequestTimeLimit();
  let open!: () => void;
  const passed = new Promise<void>((resolve) => {
    open = resolve;
  });
  return {
    passed,
    open: async () => {
      await act(async () => {
        open();
        await passed;
      });
    },
  };
};

/** Returns `handler` answering only once `gate` has passed. */
const behind =
  (gate: Promise<void>, handler: Handler): Handler =>
  async (call) => {
    await gate;
    return typeof handler === "function" ? handler(call) : handler;
  };

/** Returns `count` included comments of the session, each quoting a thread the change does not list. */
const buildIncluded = (count: number): ReviewComment[] =>
  Array.from({ length: count }, (_, index) =>
    buildQuote(
      `01a23c00-0000-7000-8000-${String(1000 + index).padStart(12, "0")}`,
      `elsewhere-${String(index)}`,
      "included",
    ),
  );

describe("Review mode's Add all to message", () => {
  it("keeps every toggle waiting while it writes, so the message never passes 50", async () => {
    const user = userEvent.setup();
    // 49 in the message: Add all has room for one of the two threads.
    const store = buildIncluded(MAX_REVIEW_COMMENTS_PER_INPUT - 1);
    const handlers = buildReviewCommentHandlers(THREAD.session.id, store);
    const gate = buildGate();
    const { calls } = await renderEntity(PULL_REQUEST, [], {
      ...handlers,
      [`POST ${COMMENTS_PATH}`]: behind(gate.passed, handlers[`POST ${COMMENTS_PATH}`]!),
    });

    const section = await screen.findByRole("region", { name: "Review threads" });
    await within(section).findByText(
      "1 thread more does not fit: a message carries at most 50 comments.",
    );
    await user.click(within(section).getByRole("button", { name: "Add all to message" }));
    await waitFor(() => {
      expect(readCalls(calls, "POST", COMMENTS_PATH)).toHaveLength(1);
    });
    // While the write waits, the other thread's toggle waits too.
    const other = within(section).getByRole("button", {
      name: "Add the thread on cart.ts:2 to the next message",
    });
    expect(other.getAttribute("aria-disabled")).toBe("true");
    await user.click(other);
    await gate.open();
    await waitFor(() => {
      expect(store.filter((comment) => comment.state === "included")).toHaveLength(
        MAX_REVIEW_COMMENTS_PER_INPUT,
      );
    });
    expect(readCalls(calls, "POST", COMMENTS_PATH)).toHaveLength(1);
  });

  it("waits until the thread's comments are read before it plans", async () => {
    const user = userEvent.setup();
    const store = [buildQuote(QUOTE_ID, "tax", "included")];
    const handlers = buildReviewCommentHandlers(THREAD.session.id, store);
    const gate = buildGate();
    const { calls } = await renderEntity(PULL_REQUEST, [], {
      ...handlers,
      [`GET ${COMMENTS_PATH}`]: behind(gate.passed, handlers[`GET ${COMMENTS_PATH}`]!),
    });

    const section = await screen.findByRole("region", { name: "Review threads" });
    const addAll = await within(section).findByRole("button", { name: "Add all to message" });
    expect(addAll.getAttribute("aria-disabled")).toBe("true");
    await user.click(addAll);
    expect(readCalls(calls, "POST", COMMENTS_PATH)).toHaveLength(0);

    // Once read, the thread already in the message is not quoted again.
    await gate.open();
    await waitFor(() => {
      expect(
        within(section)
          .getByRole("button", { name: "Add all to message" })
          .getAttribute("aria-disabled"),
      ).toBeNull();
    });
    await user.click(within(section).getByRole("button", { name: "Add all to message" }));
    await waitFor(() => {
      expect(
        readCalls(calls, "POST", COMMENTS_PATH).map(
          (call) => (call.body as ReviewComment).origin?.externalThreadId,
        ),
      ).toEqual(["gone"]);
    });
  });

  it("finishes for the thread it began for when the pane moves to a sibling", async () => {
    const user = userEvent.setup();
    stubElementSize(800, 2000);
    const sibling = {
      ...THREAD.session,
      id: "01a06d02-7400-7000-8000-0000000000aa",
      title: "Sibling",
    };
    const store: ReviewComment[] = [];
    const handlers = buildReviewCommentHandlers(THREAD.session.id, store);
    const gate = buildGate();
    const rendered = await renderThreadPart(
      function MovableEntity({ sessionId }) {
        const [shown, setShown] = useState(sessionId);
        return (
          <>
            <button
              type="button"
              onClick={() => {
                setShown(sibling.id);
              }}
            >
              Open the sibling
            </button>
            <Suspense fallback={null}>
              <EntitySurface
                entityId={PULL_REQUEST.id}
                linked={{ kind: "linked", entity: PULL_REQUEST }}
                sessionId={shown}
                onClose={() => undefined}
              />
            </Suspense>
          </>
        );
      },
      {
        thread: THREAD,
        handlers: {
          ...buildSourceHandlers(),
          ...handlers,
          [`POST ${COMMENTS_PATH}`]: behind(gate.passed, handlers[`POST ${COMMENTS_PATH}`]!),
          [`GET /api/v1/sessions/${sibling.id}`]: { body: sibling },
          [`GET /api/v1/sessions/${sibling.id}/review-comments`]: { body: { items: [] } },
        },
      },
    );
    const { queryClient, calls } = rendered;
    // The key of every write to a thread's comments, as it starts.
    const writeKeys: unknown[] = [];
    queryClient.getMutationCache().subscribe((event) => {
      if (event.type === "added") writeKeys.push(event.mutation.options.mutationKey);
    });

    const section = await screen.findByRole("region", { name: "Review threads" });
    await user.click(await within(section).findByRole("button", { name: "Add all to message" }));
    await waitFor(() => {
      expect(readCalls(calls, "POST", COMMENTS_PATH)).toHaveLength(1);
    });
    await user.click(screen.getByRole("button", { name: "Open the sibling" }));

    // The sibling's list is its own: nothing of the write waits under its key.
    const siblingSection = await screen.findByRole("region", { name: "Review threads" });
    await waitFor(() => {
      expect(
        within(siblingSection)
          .getByRole("button", { name: "Add all to message" })
          .getAttribute("aria-disabled"),
      ).toBeNull();
    });
    expect(queryClient.isMutating({ mutationKey: reviewCommentMutationKey(sibling.id) })).toBe(0);
    expect(
      queryClient.isMutating({ mutationKey: reviewCommentMutationKey(THREAD.session.id) }),
    ).toBe(1);

    await gate.open();
    await waitFor(() => {
      expect(store.map((comment) => comment.origin?.externalThreadId)).toEqual(["tax", "gone"]);
    });
    expect(
      calls.filter(
        (call) =>
          call.path === `/api/v1/sessions/${sibling.id}/review-comments` && call.method === "POST",
      ),
    ).toEqual([]);
    await waitFor(() => {
      expect(
        queryClient.isMutating({ mutationKey: reviewCommentMutationKey(THREAD.session.id) }),
      ).toBe(0);
    });
    // Every write of the batch ran under the first thread's key, so its Send waited for all.
    expect(writeKeys).toEqual([reviewCommentMutationKey(THREAD.session.id)]);
  });

  it("keeps a gutter comment and an open comment's Add to message waiting while it writes", async () => {
    const user = userEvent.setup();
    // 49 in the message, and the user's own comment on the tax line, taken off it.
    const open: ReviewComment = {
      id: "01a23c00-0000-7000-8000-0000000000e4",
      sessionId: THREAD.session.id,
      anchor: {
        kind: "entityDiff",
        entityId: PULL_REQUEST.id,
        path: PATH,
        side: "new",
        startLine: 3,
        endLine: 3,
        excerpt: "const tax = 3;",
      },
      body: "Name the rate.",
      state: "open",
      createdAt: "2026-09-10T09:10:00.000Z",
      createdBy: "user",
      updatedAt: "2026-09-10T09:10:00.000Z",
    };
    const store = [...buildIncluded(MAX_REVIEW_COMMENTS_PER_INPUT - 1), open];
    const handlers = buildReviewCommentHandlers(THREAD.session.id, store);
    const gate = buildGate();
    const { calls } = await renderEntity(PULL_REQUEST, [], {
      ...handlers,
      [`POST ${COMMENTS_PATH}`]: behind(gate.passed, handlers[`POST ${COMMENTS_PATH}`]!),
    });

    const section = await screen.findByRole("region", { name: "Review threads" });
    const card = await waitFor(() => {
      const found = document.querySelector<HTMLElement>(`[data-comment-id="${open.id}"]`);
      expect(found).not.toBeNull();
      return found!;
    });
    await user.click(await within(section).findByRole("button", { name: "Add all to message" }));
    await waitFor(() => {
      expect(readCalls(calls, "POST", COMMENTS_PATH)).toHaveLength(1);
    });

    // While the batch writes, the open comment's Add to message and a gutter comment wait.
    const add = within(card).getByRole("button", { name: "Add to message" });
    expect(add.getAttribute("aria-disabled")).toBe("true");
    await user.click(add);
    await user.click(screen.getByRole("button", { name: "Comment on line 2" }));
    const field = screen.getByRole("textbox", { name: "Comment" });
    await user.type(field, "Why two?");
    await user.keyboard("{Meta>}{Enter}{/Meta}");
    const form = screen.getByRole("group", { name: "line 2" });
    expect(
      within(form).getByRole("button", { name: "Comment" }).getAttribute("aria-disabled"),
    ).toBe("true");

    await gate.open();
    await waitFor(() => {
      expect(store.filter((comment) => comment.state === "included")).toHaveLength(
        MAX_REVIEW_COMMENTS_PER_INPUT,
      );
    });
    // Only the batch's one quote was written: the message holds 50, never 51.
    expect(readCalls(calls, "POST", COMMENTS_PATH)).toHaveLength(1);
    expect(readCalls(calls, "PATCH", `/api/v1/review-comments/${open.id}`)).toHaveLength(0);
    expect((field as HTMLTextAreaElement).value).toBe("Why two?");
  });

  it("says why a row's write was refused, on that row", async () => {
    const user = userEvent.setup();
    await renderEntity(PULL_REQUEST, [], {
      [`POST ${COMMENTS_PATH}`]: {
        status: 404,
        body: buildErrorBody("not_found", "The thread is gone."),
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

  it("keeps a quote whose include failed, says so, and includes that comment on the next press", async () => {
    const user = userEvent.setup();
    const store: ReviewComment[] = [];
    const base = buildReviewCommentHandlers(THREAD.session.id, store);
    const quotePath = `/api/v1/review-comments/${buildCreatedCommentId(1)}`;
    let refused = false;
    const { calls } = await renderEntity(PULL_REQUEST, [], {
      ...base,
      [`PATCH ${quotePath}`]: (call) => {
        if (!refused) {
          refused = true;
          return { status: 503, body: buildErrorBody("unavailable", "Down.") };
        }
        const handler = base[`PATCH ${quotePath}`]!;
        return typeof handler === "function" ? handler(call) : handler;
      },
    });

    const section = await screen.findByRole("region", { name: "Review threads" });
    const add = { name: "Add the thread on cart.ts:9 to the next message" };
    await user.click(await within(section).findByRole("button", add));
    const alert = await within(section).findByRole("alert");
    expect(alert.textContent).toBe("Quote saved. Couldn't add it to the message.");
    expect(store.map((comment) => comment.state)).toEqual(["open"]);

    await user.click(await within(section).findByRole("button", add));
    await waitFor(() => {
      expect(store.map((comment) => comment.state)).toEqual(["included"]);
    });
    // The retry updated the saved comment; it did not create a second one.
    expect(readCalls(calls, "POST", COMMENTS_PATH)).toHaveLength(1);
    // The failure is the latest call's: the retry worked, so the row says nothing of it.
    await waitFor(() => {
      expect(within(section).queryByRole("alert")).toBeNull();
    });
  });
});

describe("Review mode's files", () => {
  it("shows and hides the list of files from the toolbar's N files", async () => {
    const user = userEvent.setup();
    await renderEntity(PULL_REQUEST, []);

    const toggle = await screen.findByRole("button", { name: "1 file, show the list" });
    await user.click(toggle);
    const list = screen.getByRole("navigation", { name: "Changed files" });
    expect(within(list).getByText("cart.ts")).not.toBeNull();
    await user.click(screen.getByRole("button", { name: "1 file, hide the list" }));
    expect(screen.queryByRole("navigation", { name: "Changed files" })).toBeNull();
  });

  it("offers more files after a page that lists none, and stops at a page the source already gave", async () => {
    const user = userEvent.setup();
    const pages: Readonly<Record<string, EntityChanges>> = {
      first: { ...ENTITY_CHANGES, files: [], nextCursor: "2" },
      "2": { ...ENTITY_CHANGES, nextCursor: "3" },
      // The third page names the second again.
      "3": {
        ...ENTITY_CHANGES,
        files: [{ ...DIFF, path: "src/tax.ts" }],
        nextCursor: "2",
      },
    };
    const { calls } = await renderEntity(PULL_REQUEST, [], {
      [`GET ${SOURCE}/changes`]: (call) => ({
        body: pages[new URLSearchParams(call.search).get("cursor") ?? "first"],
      }),
    });

    await screen.findByText("The pages read so far list no file.");
    expect(screen.queryByText("No changes")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Show more files" }));
    await screen.findByRole("button", { name: "1 file, show the list" });
    await user.click(screen.getByRole("button", { name: "Show more files" }));
    await screen.findByText(/named a page of files it had already given/);
    expect(screen.queryByRole("button", { name: "Show more files" })).toBeNull();
    expect(readCalls(calls, "GET", `${SOURCE}/changes`)).toHaveLength(3);
    expect(
      [...document.querySelectorAll("[data-file-path]")].map((each) =>
        each.getAttribute("data-file-path"),
      ),
    ).toEqual([PATH, "src/tax.ts"]);
  });

  it("shows a chip's comment on a file not listed yet in the strip above the files", async () => {
    // The user's own comment on a file of a page not read yet, in the next message.
    const later: ReviewComment = {
      id: LATER_ID,
      sessionId: THREAD.session.id,
      anchor: { ...buildQuote(LATER_ID, "none", "included", "src/later.ts").anchor },
      body: "Check this file too.",
      state: "included",
      createdAt: "2026-09-10T09:10:00.000Z",
      createdBy: "user",
      updatedAt: "2026-09-10T09:10:00.000Z",
    };
    revealReviewComment(later.id);
    await renderEntity(PULL_REQUEST, [later], {
      [`GET ${SOURCE}/changes`]: { body: { ...ENTITY_CHANGES, nextCursor: "2" } },
    });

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

describe("a thread's toggle while the thread's comments are not read", () => {
  it("never adds a thread a message already carried while the comments are still being read", async () => {
    const user = userEvent.setup();
    const store = [buildQuote(QUOTE_ID, "tax", "sent")];
    const handlers = buildReviewCommentHandlers(THREAD.session.id, store);
    const gate = buildGate();
    const { calls } = await renderEntity(PULL_REQUEST, [], {
      ...handlers,
      [`GET ${COMMENTS_PATH}`]: behind(gate.passed, handlers[`GET ${COMMENTS_PATH}`]!),
    });

    // The source answered first: the card and the row cannot tell yet that it was sent.
    const tax = await waitFor(() => {
      const card = document.querySelector<HTMLElement>('[data-thread-id="tax"]');
      expect(card).not.toBeNull();
      return card!;
    });
    const add = within(tax).getByRole("button", { name: "Add to message" });
    expect(add.getAttribute("aria-disabled")).toBe("true");
    await user.click(add);
    const section = screen.getByRole("region", { name: "Review threads" });
    const toggle = within(section).getByRole("button", {
      name: "Add the thread on cart.ts:9 to the next message",
    });
    expect(toggle.getAttribute("aria-disabled")).toBe("true");
    await user.click(toggle);

    await gate.open();
    expect(await within(tax).findByText("Sent")).not.toBeNull();
    expect(readCalls(calls, "POST", COMMENTS_PATH)).toEqual([]);
  });

  it("adds nothing from the Changes overlay while the comments could not be read", async () => {
    const user = userEvent.setup();
    const { calls } = await renderOverlay([PULL_REQUEST], [], {
      [`GET ${COMMENTS_PATH}`]: {
        status: 503,
        body: buildErrorBody("unavailable", "The controller is busy."),
      },
    });

    const tax = await waitFor(() => {
      const card = document.querySelector<HTMLElement>(
        '[data-note="new:3"] [data-thread-id="tax"]',
      );
      expect(card).not.toBeNull();
      return card!;
    });
    const add = within(tax).getByRole("button", { name: "Add to message" });
    expect(add.getAttribute("aria-disabled")).toBe("true");
    await user.click(add);
    expect(readCalls(calls, "POST", COMMENTS_PATH)).toEqual([]);
  });
});

describe("the Changes overlay's failed read", () => {
  it("words why the threads could not be read as the entity's own tab does", async () => {
    await renderOverlay([PULL_REQUEST], [], {
      [`GET ${SOURCE}/review-threads`]: {
        status: 409,
        body: {
          error: {
            code: "invalid_state",
            message: "GitHub asked to wait 40 seconds before it is read again.",
            details: { reason: "rate-limited" },
          },
        },
      },
    });

    const alert = await screen.findByText(/^The review threads of #87/);
    expect(alert.textContent).toBe(
      "The review threads of #87: The source asked Hercule to wait. GitHub asked to wait 40 seconds before it is read again.",
    );
  });
});

describe("a chip of a thread the source moved", () => {
  it("shows the thread's card in the file it is on now, unfolding it", async () => {
    const user = userEvent.setup();
    // Quoted while the thread was on `src/old.ts`; the source now has it on `src/cart.ts`.
    const quote = buildQuote(QUOTE_ID, "tax", "included", "src/old.ts");
    await renderEntity(PULL_REQUEST, [quote]);

    await waitFor(() => {
      expect(document.querySelector('[data-thread-id="tax"]')).not.toBeNull();
    });
    const fold = document.querySelector<HTMLButtonElement>(
      `[data-file-path="${PATH}"] button[aria-expanded]`,
    )!;
    await user.click(fold);
    await waitFor(() => {
      expect(document.querySelector('[data-thread-id="tax"]')).toBeNull();
    });

    act(() => {
      revealReviewComment(quote.id);
    });
    await waitFor(() => {
      expect((document.activeElement as HTMLElement | null)?.getAttribute("data-thread-id")).toBe(
        "tax",
      );
    });
    expect(fold.getAttribute("aria-expanded")).toBe("true");
  });
});
