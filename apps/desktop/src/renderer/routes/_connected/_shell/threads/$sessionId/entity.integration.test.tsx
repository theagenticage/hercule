/**
 * Tests an Entity tab in the thread's side pane as the app mounts it, with
 * the controller's pushes (spec 17 §Change views): a push or Refresh during
 * a first read waits for it and reads again, "Show more files" and a read
 * again never cancel each other and nothing queued reads after the tab
 * closes, a closed tab reads again on opening only after a push named its
 * thing and never after a failed read, and the tab says it is reading what
 * the work links, or why it could not, before it says "Not linked".
 *
 * jsdom draws no shadow root the diff library could fill, so the adapter
 * (`DiffView`) is replaced by a stand-in that draws the notes it is given.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SUBAGENTS_TAB, resolveWorkKey, type SidePaneTab } from "@hercule/client-core";
import type { EntityChanges, FileDiff, ReviewThread, TaskLinkedEntity } from "@hercule/contract";
import {
  buildErrorBody,
  buildSidebarHandlers,
  buildThreadHandlers,
  CONTROLLER_URL,
  createFakeBridge,
  FIXTURE_ACCOUNT,
  renderApp,
  setVisibility,
  SIDEBAR_FIXTURE,
  stubApi,
  stubElementSize,
  stubIntersectionObserver,
  THREAD_FIXTURES,
  type Call,
  type Handler,
  type LiveStub,
  type ThreadRecords,
} from "../../../../../app/testing";
import type { DiffNote } from "../../../../../screens/changes/diff-view";
import {
  changeSidePaneLayout,
  forgetSidePaneLayouts,
} from "../../../../../screens/side-pane/use-side-pane";
import type { ComponentProps } from "react";

vi.mock("../../../../../screens/changes/diff-view", () => ({
  DiffList: (props: ComponentProps<"div">) => <div {...props} />,
  revealNote: () => false,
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

const TASK_ID = "01a06d02-7500-7000-8000-000000000001";

/** The idle thread, on a Task. */
const THREAD: ThreadRecords = {
  ...THREAD_FIXTURES.finished,
  session: { ...THREAD_FIXTURES.finished.session, taskId: TASK_ID },
};
const SESSION_ID = THREAD.session.id;
const WORK_KEY = resolveWorkKey(THREAD.session);

const PATH = "src/cart.ts";

const DIFF: FileDiff = {
  path: PATH,
  previousPath: null,
  change: "modified",
  additions: 1,
  deletions: 1,
  binary: false,
  revision: "r1",
  patch: [
    `diff --git a/${PATH} b/${PATH}`,
    `--- a/${PATH}`,
    `+++ b/${PATH}`,
    "@@ -1,2 +1,2 @@",
    " const total = 0;",
    "-const fee = 1;",
    "+const fee = 2;",
    "",
  ].join("\n"),
};

/** A pull request, which has a change to review. */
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
    head: { remote: "github.com/acme/webshop", branch: "feature" },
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

/** A resolved thread on the fee line, which the source may open again. */
const DONE: ReviewThread = {
  id: "done",
  path: PATH,
  side: "new",
  startLine: null,
  line: 2,
  originalLine: 2,
  resolved: true,
  outdated: false,
  diffHunk: ["@@ -1,2 +1,2 @@", " const total = 0;", "-const fee = 1;", "+const fee = 2;"].join(
    "\n",
  ),
  comments: [
    {
      author: { name: "marta-vos" },
      body: "About done.",
      createdAt: "2026-09-10T09:00:00.000Z",
      url: "https://github.com/acme/webshop/pull/87#discussion_done",
    },
  ],
};

const ENTITY_CHANGES: EntityChanges = {
  base: "4f1c2a9e0b7d3c5a6e8f9b0a1c2d3e4f5a6b7c8d",
  head: "9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d",
  additions: 1,
  deletions: 1,
  files: [DIFF],
  truncated: false,
};

const SOURCE = `/api/v1/external-entities/${PULL_REQUEST.id}`;
const ERROR_SOURCE = `/api/v1/external-entities/${ERROR.id}`;
const PR_TAB: SidePaneTab = { kind: "entity", entityId: PULL_REQUEST.id };
const ERROR_TAB: SidePaneTab = { kind: "entity", entityId: ERROR.id };

/** The answer of a source that asked Hercule to wait. */
const RATE_LIMITED = {
  status: 409,
  body: {
    error: {
      code: "invalid_state",
      message: "Sentry asked to wait 40 seconds before it is read again.",
      details: { reason: "rate-limited" },
    },
  },
};

beforeEach(() => {
  stubElementSize(1400, 2000);
  stubIntersectionObserver();
});

afterEach(() => {
  setVisibility("visible");
  forgetSidePaneLayouts();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Opens the work's side pane on `tab`, with the Subagents tab beside it to switch to. */
const showTab = (tab: SidePaneTab): void => {
  changeSidePaneLayout(WORK_KEY, () => ({
    open: true,
    tabs: [tab, SUBAGENTS_TAB],
    shown: tab,
    maximized: false,
  }));
};

/**
 * Starts the app signed in at the thread, whose Task links the pull request
 * and the error; `handlers` add or replace answers.
 */
const openThread = async (handlers: Readonly<Record<string, Handler>> = {}) => {
  const calls = stubApi({
    ...buildSidebarHandlers({
      ...SIDEBAR_FIXTURE,
      threads: SIDEBAR_FIXTURE.threads.map((each) =>
        each.id === SESSION_ID ? THREAD.session : each,
      ),
      accounts: [FIXTURE_ACCOUNT],
    }),
    ...buildThreadHandlers(THREAD),
    [`GET /api/v1/tasks/${TASK_ID}/external-entities`]: {
      body: { items: [PULL_REQUEST, ERROR] },
    },
    [`GET ${SOURCE}/blocks`]: { body: { blocks: [] } },
    [`GET ${SOURCE}/changes`]: { body: ENTITY_CHANGES },
    [`GET ${SOURCE}/review-threads`]: { body: { threads: [DONE], truncated: false } },
    [`GET ${ERROR_SOURCE}/blocks`]: {
      body: { blocks: [{ type: "text", markdown: "TypeError at cart.ts" }] },
    },
    ...handlers,
  });
  const fake = createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" });
  const app = await renderApp(fake, { path: `/threads/${SESSION_ID}` });
  return { ...app, calls };
};

/** Returns the requests sent to `method` `path`, oldest first. */
const readCalls = (calls: readonly Call[], method: string, path: string): readonly Call[] =>
  calls.filter((call) => call.method === method && call.path === path);

/** Returns the paging cursor each read of the pull request's files asked for, oldest first. */
const readPageCursors = (calls: readonly Call[]): readonly string[] =>
  readCalls(calls, "GET", `${SOURCE}/changes`).map(
    (call) => new URLSearchParams(call.search).get("cursor") ?? "first",
  );

/**
 * Pushes that something changed about `entityId`, as the controller does
 * after a poll saw it, once the app subscribes to the topic, and waits until
 * the app has taken it: the live client hands a push on a moment after it
 * arrives. It never waits for the app's reads to end, since a test may hold
 * one back.
 */
const pushEntity = async (live: LiveStub, entityId: string): Promise<void> => {
  await waitFor(() => {
    expect(live.readTopics()).toContain("externalEntity");
  });
  await act(async () => {
    live.pushInvalidation("externalEntity", [entityId]);
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
};

/** Lets the app settle, so a read that should not be sent would have been. */
const settle = async (): Promise<void> => {
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
};

/** Returns a gate a stubbed answer waits behind, and the function that opens it inside `act`. */
const buildGate = (): { readonly passed: Promise<void>; readonly open: () => Promise<void> } => {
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

/** Returns the tab of the side pane whose name matches `name`. */
const findTab = (name: RegExp): HTMLElement => screen.getByRole("tab", { name });

describe("an Entity tab reading its source again", () => {
  it("reads again after a first read still on its way when a push names the thing", async () => {
    showTab(ERROR_TAB);
    const gate = buildGate();
    let reads = 0;
    const { live } = await openThread({
      [`GET ${ERROR_SOURCE}/blocks`]: async () => {
        reads += 1;
        if (reads === 1) {
          await gate.passed;
          return { body: { blocks: [{ type: "text", markdown: "Before the push." }] } };
        }
        return { body: { blocks: [{ type: "text", markdown: "After the push." }] } };
      },
    });

    await waitFor(() => {
      expect(reads).toBe(1);
    });
    await pushEntity(live, ERROR.id);
    await gate.open();
    expect(await screen.findByText("After the push.")).not.toBeNull();
    expect(reads).toBe(2);
  });

  it("keeps a page Show more files asked for when a push reads the files again meanwhile", async () => {
    const user = userEvent.setup();
    showTab(PR_TAB);
    const gate = buildGate();
    const { calls, live } = await openThread({
      [`GET ${SOURCE}/changes`]: async (call) => {
        if (new URLSearchParams(call.search).get("cursor") !== "2") {
          return { body: { ...ENTITY_CHANGES, nextCursor: "2" } };
        }
        await gate.passed;
        return { body: { ...ENTITY_CHANGES, files: [{ ...DIFF, path: "src/tax.ts" }] } };
      },
    });

    await user.click(await screen.findByRole("button", { name: "Show more files" }));
    await waitFor(() => {
      expect(readPageCursors(calls)).toEqual(["first", "2"]);
    });
    await pushEntity(live, PULL_REQUEST.id);
    await gate.open();

    // The page landed, then both pages were read again.
    await waitFor(() => {
      expect(readPageCursors(calls)).toEqual(["first", "2", "first", "2"]);
    });
    await waitFor(() => {
      expect(
        [...document.querySelectorAll("[data-file-path]")].map((each) =>
          each.getAttribute("data-file-path"),
        ),
      ).toEqual([PATH, "src/tax.ts"]);
    });
    expect(screen.queryByRole("button", { name: "Show more files" })).toBeNull();
  });

  it("drops a Show more files still queued behind a read again when the tab closes", async () => {
    const user = userEvent.setup();
    showTab(PR_TAB);
    const gate = buildGate();
    let firstPageReads = 0;
    const { calls } = await openThread({
      [`GET ${SOURCE}/changes`]: async (call) => {
        if (new URLSearchParams(call.search).get("cursor") === "2") {
          return { body: { ...ENTITY_CHANGES, files: [{ ...DIFF, path: "src/tax.ts" }] } };
        }
        firstPageReads += 1;
        if (firstPageReads > 1) await gate.passed;
        return { body: { ...ENTITY_CHANGES, nextCursor: "2" } };
      },
    });

    await screen.findByRole("button", { name: "Show more files" });
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => {
      expect(readPageCursors(calls)).toEqual(["first", "first"]);
    });
    await user.click(screen.getByRole("button", { name: "Show more files" }));
    await user.click(findTab(/Subagents/));
    await gate.open();
    await settle();
    expect(readPageCursors(calls)).toEqual(["first", "first"]);
  });

  it("drops a Show more files whose turn comes while the window is hidden, and offers it again", async () => {
    const user = userEvent.setup();
    showTab(PR_TAB);
    const gate = buildGate();
    let firstPageReads = 0;
    const { calls } = await openThread({
      [`GET ${SOURCE}/changes`]: async (call) => {
        if (new URLSearchParams(call.search).get("cursor") === "2") {
          return { body: { ...ENTITY_CHANGES, files: [{ ...DIFF, path: "src/tax.ts" }] } };
        }
        firstPageReads += 1;
        if (firstPageReads > 1) await gate.passed;
        return { body: { ...ENTITY_CHANGES, nextCursor: "2" } };
      },
    });

    await screen.findByRole("button", { name: "Show more files" });
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => {
      expect(readPageCursors(calls)).toEqual(["first", "first"]);
    });
    await user.click(screen.getByRole("button", { name: "Show more files" }));
    setVisibility("hidden");
    await gate.open();
    await settle();
    expect(readPageCursors(calls)).toEqual(["first", "first"]);

    setVisibility("visible");
    await settle();
    expect(readPageCursors(calls)).toEqual(["first", "first"]);
    const more = await screen.findByRole("button", { name: "Show more files" });
    expect(more.getAttribute("aria-disabled")).toBeNull();
  });

  it("shows a reopened thread's comments, though its card was folded while resolved", async () => {
    showTab(PR_TAB);
    let reopened = false;
    const { live } = await openThread({
      [`GET ${SOURCE}/review-threads`]: () => ({
        body: { threads: [{ ...DONE, resolved: !reopened }], truncated: false },
      }),
    });

    const done = await waitFor(() => {
      const card = document.querySelector<HTMLElement>('[data-thread-id="done"]');
      expect(card).not.toBeNull();
      return card!;
    });
    // Folded, it shows its head and its first line only.
    expect(within(done).getByText("1 comment")).not.toBeNull();
    reopened = true;
    await pushEntity(live, PULL_REQUEST.id);
    await waitFor(() => {
      expect(
        within(document.querySelector<HTMLElement>('[data-thread-id="done"]')!).queryByText(
          "1 comment",
        ),
      ).toBeNull();
    });
    expect(
      within(document.querySelector<HTMLElement>('[data-thread-id="done"]')!).getByText(
        "About done.",
      ).className,
    ).not.toBe("changes-thread-preview");
  });
});

describe("a closed Entity tab", () => {
  it("reads nothing while closed, and reads again on opening after a push named the thing", async () => {
    const user = userEvent.setup();
    showTab(PR_TAB);
    const { calls, live } = await openThread();
    await screen.findByRole("region", { name: "Review threads" });
    const reads = (): readonly number[] =>
      ["blocks", "changes", "review-threads"].map(
        (what) => readCalls(calls, "GET", `${SOURCE}/${what}`).length,
      );
    expect(reads()).toEqual([1, 1, 1]);

    // Away and back with nothing pushed reads nothing.
    await user.click(findTab(/Subagents/));
    await user.click(findTab(/#87/));
    await screen.findByRole("region", { name: "Review threads" });
    expect(reads()).toEqual([1, 1, 1]);

    await user.click(findTab(/Subagents/));
    await pushEntity(live, PULL_REQUEST.id);
    await settle();
    expect(reads()).toEqual([1, 1, 1]);

    await user.click(findTab(/#87/));
    await waitFor(() => {
      expect(reads()).toEqual([2, 2, 2]);
    });
  });

  it("never reads again on opening a thing whose source asked to wait", async () => {
    const user = userEvent.setup();
    showTab(ERROR_TAB);
    const { calls, live } = await openThread({ [`GET ${ERROR_SOURCE}/blocks`]: RATE_LIMITED });
    await screen.findByText("The source asked Hercule to wait");

    await user.click(findTab(/Subagents/));
    await pushEntity(live, ERROR.id);
    await user.click(findTab(/WEBSHOP-1/));
    await screen.findByText("The source asked Hercule to wait");
    await settle();
    expect(readCalls(calls, "GET", `${ERROR_SOURCE}/blocks`)).toHaveLength(1);
  });

  it("never reads again on opening a thing whose last read again failed with a wait", async () => {
    const user = userEvent.setup();
    showTab(ERROR_TAB);
    let limited = false;
    const { calls } = await openThread({
      [`GET ${ERROR_SOURCE}/blocks`]: () =>
        limited
          ? RATE_LIMITED
          : { body: { blocks: [{ type: "text", markdown: "TypeError at cart.ts" }] } },
    });
    await screen.findByText("TypeError at cart.ts");

    limited = true;
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    await screen.findByText(/Shows an earlier read/);
    await user.click(findTab(/Subagents/));
    await user.click(findTab(/WEBSHOP-1/));
    await screen.findByText("TypeError at cart.ts");
    await settle();
    expect(readCalls(calls, "GET", `${ERROR_SOURCE}/blocks`)).toHaveLength(2);
  });
});

describe("an Entity tab before what the work links is read", () => {
  it("says it is reading the links, never that the thing is not linked", async () => {
    showTab(PR_TAB);
    const gate = buildGate();
    await openThread({
      [`GET /api/v1/tasks/${TASK_ID}/external-entities`]: async () => {
        await gate.passed;
        return { body: { items: [PULL_REQUEST, ERROR] } };
      },
    });

    expect(await screen.findByText("Reading what this work links…")).not.toBeNull();
    expect(screen.queryByText("Not linked to this work")).toBeNull();
    await gate.open();
    expect(await screen.findByRole("heading", { name: "#87 Charge the fee" })).not.toBeNull();
  });

  it("says why the links could not be read, and draws the thing once Retry reads them", async () => {
    const user = userEvent.setup();
    showTab(PR_TAB);
    let failing = true;
    await openThread({
      [`GET /api/v1/tasks/${TASK_ID}/external-entities`]: () =>
        failing
          ? { status: 404, body: buildErrorBody("not_found", "The Task is gone.") }
          : { body: { items: [PULL_REQUEST, ERROR] } },
    });

    const title = await screen.findByText("Could not read what this work links");
    const alert = title.closest<HTMLElement>('[role="alert"]')!;
    expect(alert.textContent).toContain("The Task is gone.");
    expect(screen.queryByText("Not linked to this work")).toBeNull();
    failing = false;
    await user.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("heading", { name: "#87 Charge the fee" })).not.toBeNull();
  });
});
