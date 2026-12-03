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
import { Suspense } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type {
  EntityChanges,
  FileDiff,
  ReviewComment,
  ReviewThread,
  TaskLinkedEntity,
  WorkspaceChanges,
} from "@hercule/contract";
import {
  buildReviewCommentHandlers,
  SIDEBAR_FIXTURE,
  THREAD_FIXTURES,
  stubElementSize,
  type Call,
  type Handler,
  type ThreadRecords,
} from "../../app/testing";
import { ChangesSurface } from "../changes/changes-surface";
import type { DiffNote } from "../changes/diff-view";
import { renderThreadPart } from "../thread/testing";
import { EntitySurface } from "./entity-surface";

vi.mock("../changes/diff-view", () => ({
  preloadDiffHighlighter: () => Promise.resolve(),
  DiffView: ({ notes }: { readonly notes: readonly DiffNote[] }) => (
    <div className="stub-diff">
      {notes.map((note) => (
        <div key={note.key} data-note={`${note.side}:${String(note.line)}`}>
          {note.content}
        </div>
      ))}
    </div>
  ),
}));

// Every file is near the screen: jsdom has no IntersectionObserver.
vi.mock("../changes/use-file-diffs", () => ({
  CHANGES_SCROLLER_ATTRIBUTE: "data-changes-scroller",
  useNearViewport: () => true,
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
/** Resolved, so the overlay leaves it out and the counts do not count it. */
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
        <EntitySurface entityId={entity.id} entity={entity} sessionId={sessionId} />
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
    expect(within(strip).getByText("About gone.")).not.toBeNull();
    // The resolved thread is placed, folded to its head.
    const resolved = document.querySelector<HTMLElement>('[data-thread-id="done"]')!;
    expect(within(resolved).queryByText("About done.")).toBeNull();
    expect(screen.getByRole("img", { name: "2 open review threads" })).not.toBeNull();
    // The head draws what Hercule stores, and the toolbar offers no Viewed.
    expect(screen.getByRole("heading", { name: "#87 Charge the fee" })).not.toBeNull();
    expect(screen.queryByRole("checkbox", { name: "Viewed" })).toBeNull();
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

describe("the Changes surface's pull request overlay", () => {
  it("overlays the branch's pull request's open threads by their text, and shows one already in the message", async () => {
    stubElementSize(800, 2000);
    const included: ReviewComment = {
      id: "01a23c00-0000-7000-8000-0000000000e2",
      sessionId: THREAD.session.id,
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
      state: "included",
      createdAt: "2026-09-10T09:10:00.000Z",
      createdBy: "user",
      updatedAt: "2026-09-10T09:10:00.000Z",
    };
    const changes: WorkspaceChanges = {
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
    await renderThreadPart(
      ({ sessionId }) => (
        <Suspense fallback={null}>
          <ChangesSurface
            workspaceId={WORKSPACE.id}
            checkoutId={CHECKOUT_ID}
            sessionId={sessionId}
          />
        </Suspense>
      ),
      {
        thread: THREAD,
        handlers: {
          ...buildSourceHandlers(),
          ...buildReviewCommentHandlers(THREAD.session.id, [included]),
          [`GET /api/v1/workspaces/${WORKSPACE.id}/changes`]: { body: changes },
          [`GET /api/v1/workspaces/${WORKSPACE.id}/file-diff`]: { body: DIFF },
        },
      },
    );

    const tax = await waitFor(() => {
      const card = document.querySelector<HTMLElement>(
        '[data-note="new:3"] [data-thread-id="tax"]',
      );
      expect(card).not.toBeNull();
      return card!;
    });
    expect(within(tax).getByRole("button", { name: "In next message" })).not.toBeNull();
    // The resolved thread is left out, and the quoting comment has no card of its own.
    expect(document.querySelector('[data-thread-id="done"]')).toBeNull();
    expect(screen.queryByText("marta-vos: About tax.")).toBeNull();
    expect(screen.getByRole("img", { name: "2 open review threads" })).not.toBeNull();
  });
});
