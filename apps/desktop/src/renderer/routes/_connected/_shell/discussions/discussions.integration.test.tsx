/**
 * Tests Discussions: the list grouped by project, its three widths, an open
 * Discussion with its shared files and Posts, a Discussion that does not
 * exist, Esc, paging, and how the `discussion` topic keeps the screen current
 * while the window is visible.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { DiscussionSummary, Post, Session, SharedFile } from "@hercule/contract";
import {
  buildErrorBody,
  buildSidebarHandlers,
  CONTROLLER_URL,
  createFakeBridge,
  FIXTURE_THREAD_IDS,
  renderApp,
  setVisibility,
  SIDEBAR_FIXTURE,
  stubApi,
  stubElementSize,
  type Call,
  type Handler,
} from "../../../../app/testing";

// Every element measures as wide as a window that shows every column, and
// the virtualized list draws the rows that fit its height.
beforeEach(() => {
  stubElementSize(1168, 800);
  // Sunday 11 October 2026, 10:00 in UTC, the time zone the settings name.
  vi.useFakeTimers({ now: new Date("2026-10-11T10:00:00.000Z"), toFake: ["Date"] });
});

afterEach(() => {
  vi.useRealTimers();
  setVisibility("visible");
  localStorage.clear();
});

/** The resources of `SIDEBAR_FIXTURE`: webshop alone in its project, and the two repositories of ops. */
const WEBSHOP_ID = SIDEBAR_FIXTURE.resources[0]!.id;
const INFRA_ID = SIDEBAR_FIXTURE.resources[1]!.id;
const RUNBOOKS_ID = SIDEBAR_FIXTURE.resources[2]!.id;

/** The three agents that take part in the open Discussion, by the sessions of the fixture threads. */
const RUNBOOK_ID = FIXTURE_THREAD_IDS.runbook;
const FLAKY_ID = FIXTURE_THREAD_IDS.flaky;
const BUN_PIN_ID = FIXTURE_THREAD_IDS.bunPin;

/** The run that wrote one Post. */
const RUN_ACTOR = "run:01a06d02-7900-7000-8000-000000000001";

const buildDiscussion = (
  over: Partial<DiscussionSummary> & Pick<DiscussionSummary, "id">,
): DiscussionSummary => ({
  resourceId: WEBSHOP_ID,
  repository: "github.com/acme/webshop",
  kind: "general",
  subject: "A subject",
  postCount: 2,
  sharedFileCount: 0,
  participantCount: 2,
  lastPostAt: "2026-10-01T09:00:00.000Z",
  createdAt: "2026-10-01T09:00:00.000Z",
  ...over,
});

const TOTALS = buildDiscussion({
  id: "01a06d02-7f00-7000-8000-000000000001",
  kind: "overlap",
  subject: "Edits overlap in `src/cart/totals.ts`",
  postCount: 6,
  sharedFileCount: 2,
  participantCount: 3,
  lastPostAt: "2026-10-11T09:41:00.000Z",
});
const HELPERS = buildDiscussion({
  id: "01a06d02-7f00-7000-8000-000000000002",
  resourceId: INFRA_ID,
  repository: "github.com/acme/ops-infra",
  subject: "Who owns the price formatting helpers?",
  postCount: 1,
  participantCount: 1,
  lastPostAt: "2026-10-10T12:00:00.000Z",
});
const LEDGER = buildDiscussion({
  id: "01a06d02-7f00-7000-8000-000000000003",
  resourceId: RUNBOOKS_ID,
  repository: "github.com/acme/ops-runbooks",
  kind: "overlap",
  subject: "Edits overlap in `src/ledger/entries.ts`",
  postCount: 3,
  participantCount: 2,
});
const DISCUSSIONS = [TOTALS, HELPERS, LEDGER];

const buildFile = (path: string, sessionIds: string[], sharedAt: string): SharedFile => ({
  path,
  sessionIds,
  sharedAt,
});

const buildPost = (index: number, actor: string, text: string, createdAt: string): Post => ({
  id: `01a06d02-8000-7000-8000-00000000000${index}`,
  discussionId: TOTALS.id,
  actor,
  text,
  createdAt,
});

/** The open Discussion's Posts, oldest first. */
const TOTALS_POSTS: readonly Post[] = [
  buildPost(
    1,
    "system",
    "Shared files: `src/cart/totals.ts` (session 3f9a2c1d, session 8b1e0f47).",
    "2026-10-11T09:12:00.000Z",
  ),
  buildPost(
    2,
    `session:${RUNBOOK_ID}`,
    "I'm moving `computeTotals` out. Are you changing its signature?",
    "2026-10-11T09:14:00.000Z",
  ),
  buildPost(
    3,
    `session:${FLAKY_ID}`,
    "No signature change.\n\n- Round each line\n- Then sum",
    "2026-10-11T09:16:00.000Z",
  ),
  buildPost(4, "user", "Please keep the call where it is.", "2026-10-11T09:20:00.000Z"),
  buildPost(5, RUN_ACTOR, "The build failed on this file.", "2026-10-10T08:00:00.000Z"),
];

/** The first Discussion with the files and the sessions that make it an overlap. */
const TOTALS_FILES: readonly SharedFile[] = [
  buildFile("src/cart/totals.ts", [RUNBOOK_ID, FLAKY_ID], "2026-10-11T09:12:00.000Z"),
  buildFile("src/cart/totals.test.ts", [FLAKY_ID, BUN_PIN_ID], "2026-10-11T09:30:00.000Z"),
];

/** The id of a Discussion the controller does not have. */
const UNKNOWN_ID = "01a06d02-7f00-7000-8000-0000000000ff";

/** Returns the fixture thread `id`. */
const findThread = (id: string): Session => SIDEBAR_FIXTURE.threads.find((t) => t.id === id)!;

/** Returns the handler that answers `discussion.read` for the Discussions in `known`, by id. */
const buildAnswerRead = (known: readonly DiscussionSummary[]) => (call: Call) => {
  const id = call.path.split("/").at(-1)!;
  const summary = known.find((discussion) => discussion.id === id);
  if (summary === undefined) {
    return { status: 404, body: buildErrorBody("not_found", `no discussion ${id}`) };
  }
  const isTotals = id === TOTALS.id;
  return {
    body: {
      discussion: {
        ...summary,
        sharedFiles: isTotals ? TOTALS_FILES : [],
        participantSessionIds: isTotals ? [RUNBOOK_ID, FLAKY_ID, BUN_PIN_ID] : [],
      },
      posts: isTotals ? TOTALS_POSTS : [],
    },
  };
};

/** Builds `count` general Discussions of the webshop project, "Discussion 1" on, newest first. */
const buildLongList = (count: number): DiscussionSummary[] =>
  Array.from({ length: count }, (_, index) =>
    buildDiscussion({
      id: `01a06d02-7f00-7000-8100-${String(index + 1).padStart(12, "0")}`,
      subject: `Discussion ${index + 1}`,
    }),
  );

/**
 * Opens the app at `path`, the Discussions list by default, with the
 * Discussions in `listed`, one array for each page the list is read in, and
 * waits for the floating header to show. While `isNextPageFailing`, the
 * reads of the second page fail; `healNextPage` makes them succeed.
 */
const openDiscussions = async (
  path = "/discussions",
  listed: readonly (readonly DiscussionSummary[])[] = [DISCUSSIONS],
  isNextPageFailing = false,
) => {
  const answerRead = buildAnswerRead([...DISCUSSIONS, ...listed.flat()]);
  let failing = isNextPageFailing;
  const handlers: Readonly<Record<string, Handler>> = {
    ...buildSidebarHandlers(SIDEBAR_FIXTURE),
    "GET /api/v1/settings": { body: { controller: {}, user: { timezone: "UTC" } } },
    // A page of the list is named by the number of the page before it.
    "GET /api/v1/discussions": (call) => {
      const cursor = new URLSearchParams(call.search).get("cursor");
      const index = cursor === null ? 0 : Number(cursor);
      if (index === 1 && failing) {
        return { status: 500, body: buildErrorBody("internal", "The database is locked.") };
      }
      return {
        body: {
          items: listed[index] ?? [],
          ...(index + 1 < listed.length ? { nextCursor: String(index + 1) } : {}),
        },
      };
    },
    ...Object.fromEntries(
      [...[...DISCUSSIONS, ...listed.flat()].map((discussion) => discussion.id), UNKNOWN_ID].map(
        (id): [string, Handler] => [`GET /api/v1/discussions/${id}`, answerRead],
      ),
    ),
    ...Object.fromEntries(
      [RUNBOOK_ID, FLAKY_ID, BUN_PIN_ID].map((id): [string, Handler] => [
        `GET /api/v1/sessions/${id}`,
        { body: findThread(id) },
      ]),
    ),
  };
  const calls = stubApi(handlers);
  const app = await renderApp(
    createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" }),
    { path, retryFailedReads: !isNextPageFailing },
  );
  // The header's pill, which every width draws.
  await screen.findByRole("navigation", { name: "Discussions" });
  return {
    calls,
    healNextPage: () => {
      failing = false;
    },
    ...app,
  };
};

const getList = () => screen.getByRole("navigation", { name: "Discussion list" });
const getHeader = () => screen.getByRole("navigation", { name: "Discussions" });

/** Returns the names of the list's headings and rows, in order. */
const readList = (): string[] =>
  [...getList().querySelectorAll("[data-key]")].map(
    (item) => item.getAttribute("aria-label") ?? item.textContent ?? "",
  );

describe("the Discussion list", () => {
  it("groups Discussions by project/repo, renders counts and times, and opens one marking it selected", async () => {
    const { router } = await openDiscussions();

    expect(readList()).toEqual([
      "webshop",
      "Edits overlap in src/cart/totals.ts",
      "ops",
      "acme/ops-infra",
      "Who owns the price formatting helpers?",
      "acme/ops-runbooks",
      "Edits overlap in src/ledger/entries.ts",
    ]);
    const row = within(getList()).getByRole("link", {
      name: "Who owns the price formatting helpers?",
    });
    expect(row.getAttribute("href")).toBe(`/discussions/${HELPERS.id}`);

    await userEvent.click(row);
    await waitFor(() => expect(router.state.location.pathname).toBe(`/discussions/${HELPERS.id}`));
    expect(
      within(getList())
        .getByRole("link", { name: "Who owns the price formatting helpers?" })
        .getAttribute("aria-current"),
    ).toBe("page");
  });

  it("says when there are no Discussions", async () => {
    await openDiscussions("/discussions", [[]]);

    expect(within(getList()).getByText("No discussions yet")).toBeTruthy();
  });

  it("pages via cursor, does not auto-retry a failed next page, and recovers on Retry", async () => {
    const { calls, healNextPage, live, context } = await openDiscussions(
      "/discussions",
      [[TOTALS, HELPERS], [LEDGER]],
      true,
    );
    const readNextPages = () =>
      calls.filter(
        (call) =>
          call.method === "GET" &&
          call.path === "/api/v1/discussions" &&
          call.search === "?cursor=1",
      );

    await within(getList()).findByRole("button", { name: "Retry" });
    expect(within(getList()).getByRole("alert").textContent).toContain(
      "Could not read the next page: The database is locked.",
    );
    await waitFor(() => expect(live.readTopics()).toContain("discussion"));
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    await waitFor(() => expect(context.queryClient.isFetching()).toBe(0));
    const readsBefore = readNextPages().length;
    expect(readsBefore).toBeLessThanOrEqual(2);

    healNextPage();
    await userEvent.click(within(getList()).getByRole("button", { name: "Retry" }));

    await waitFor(() =>
      expect(
        within(getList()).getByRole("link", { name: "Edits overlap in src/ledger/entries.ts" }),
      ).toBeTruthy(),
    );
    expect(readNextPages()).toHaveLength(readsBefore + 1);
  });
});

describe("the Discussion list's widths", () => {
  it("toggles between table, column, and full-width, and returns via the header tab", async () => {
    const { router } = await openDiscussions(`/discussions/${TOTALS.id}`);

    expect(within(getList()).queryByText("Last post")).toBeNull();
    await userEvent.click(within(getHeader()).getByRole("button", { name: "Hide the list" }));
    await waitFor(() => expect(router.state.location.search).toEqual({ full: true }));
    expect(screen.queryByRole("navigation", { name: "Discussion list" })).toBeNull();

    await userEvent.click(within(getHeader()).getByRole("button", { name: "Show the list" }));
    await waitFor(() => expect(router.state.location.search).toEqual({}));
    expect(
      within(getList())
        .getByRole("link", { name: "Edits overlap in src/cart/totals.ts" })
        .getAttribute("aria-current"),
    ).toBe("page");

    await userEvent.click(within(getHeader()).getByRole("link", { name: "Discussions" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/discussions"));
    expect(within(getList()).getByText("Last post")).toBeTruthy();
  });

  it("keeps the focus on the open Discussion's row while the list changes width", async () => {
    const { router } = await openDiscussions();
    const name = "Who owns the price formatting helpers?";
    act(() => within(getList()).getByRole("link", { name }).focus());

    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(router.state.location.pathname).toBe(`/discussions/${HELPERS.id}`));
    await waitFor(() =>
      expect(document.activeElement).toBe(within(getList()).getByRole("link", { name })),
    );

    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(router.state.location.pathname).toBe("/discussions"));
    await waitFor(() =>
      expect(document.activeElement).toBe(within(getList()).getByRole("link", { name })),
    );
  });
});

describe("a Discussion far down a long list", () => {
  const LONG_LIST = buildLongList(80);
  const FAR = LONG_LIST[69]!;

  it("scrolls to and focuses the row when opened beside the list and when Esc closes back to the table", async () => {
    const { router } = await openDiscussions("/discussions", [LONG_LIST]);
    expect(within(getList()).queryByRole("link", { name: FAR.subject })).toBeNull();

    await act(() =>
      router.navigate({ to: "/discussions/$discussionId", params: { discussionId: FAR.id } }),
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(getList()).getByRole("link", { name: FAR.subject }),
      ),
    );
    expect(getList().scrollTop).toBeGreaterThan(0);

    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => expect(router.state.location.pathname).toBe("/discussions"));
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(getList()).getByRole("link", { name: FAR.subject }),
      ),
    );
    expect(getList().scrollTop).toBeGreaterThan(0);
  });
});

describe("an open Discussion", () => {
  it("draws subject, metadata, shared files, and Posts in order with actor links", async () => {
    await openDiscussions(`/discussions/${TOTALS.id}`);

    const open = await screen.findByRole("region", { name: "Edits overlap in src/cart/totals.ts" });
    expect(within(open).getByRole("heading", { level: 1 }).querySelector("code")?.textContent).toBe(
      "src/cart/totals.ts",
    );
    expect(
      within(within(open).getByRole("list", { name: "About this discussion" }))
        .getAllByRole("listitem")
        .map((chip) => chip.textContent),
    ).toEqual(["acme/webshop", "3 sessions · 6 posts"]);

    const files = await screen.findByRole("list", { name: "Shared files" });
    expect(within(files).getAllByRole("listitem")).toHaveLength(2);

    const posts = [...open.querySelectorAll(".posts > *")];
    expect(posts).toHaveLength(5);
    expect(
      within(posts[1] as HTMLElement)
        .getByRole("link", { name: "Write the retry runbook" })
        .getAttribute("href"),
    ).toBe(`/threads/${RUNBOOK_ID}`);
  });

  it("omits shared files for a general Discussion and shows not-found with link back for unknown id", async () => {
    const { router } = await openDiscussions(`/discussions/${HELPERS.id}`);
    await screen.findByRole("region", { name: "Who owns the price formatting helpers?" });
    expect(screen.queryByRole("list", { name: "Shared files" })).toBeNull();

    await act(() =>
      router.navigate({ to: "/discussions/$discussionId", params: { discussionId: UNKNOWN_ID } }),
    );
    expect(await screen.findByText("This discussion was not found.")).toBeTruthy();
    const notFound = screen.getByText("This discussion was not found.").parentElement!;
    await userEvent.click(within(notFound).getByRole("link", { name: "Discussions" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/discussions"));
  });

  it("draws another Discussion in a new pane, and keeps the pane through a push and the list's toggle", async () => {
    const { router, live, context } = await openDiscussions(`/discussions/${TOTALS.id}`);
    const pane = (
      await screen.findByRole("region", { name: "Edits overlap in src/cart/totals.ts" })
    ).closest(".open-pane");
    await waitFor(() => expect(live.readTopics()).toContain("discussion"));

    act(() => live.pushInvalidation("discussion", [TOTALS.id]));
    await waitFor(() => expect(context.queryClient.isFetching()).toBe(0));
    await act(() =>
      router.navigate({
        to: "/discussions/$discussionId",
        params: { discussionId: TOTALS.id },
        search: { full: true },
      }),
    );
    expect(
      screen
        .getByRole("region", { name: "Edits overlap in src/cart/totals.ts" })
        .closest(".open-pane"),
    ).toBe(pane);

    await act(() =>
      router.navigate({ to: "/discussions/$discussionId", params: { discussionId: HELPERS.id } }),
    );
    const otherPane = (
      await screen.findByRole("region", { name: "Who owns the price formatting helpers?" })
    ).closest(".open-pane");
    expect(otherPane).not.toBe(pane);
  });
});

describe("Esc on an open Discussion", () => {
  it("ignores Esc inside a text field, closes an open Discussion to the table, and is a no-op on the table", async () => {
    const { router } = await openDiscussions(`/discussions/${HELPERS.id}?full=true`);
    const field = document.createElement("input");
    document.body.append(field);
    act(() => field.focus());
    fireEvent.keyDown(field, { key: "Escape" });
    expect(router.state.location.pathname).toBe(`/discussions/${HELPERS.id}`);
    field.remove();

    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => expect(router.state.location.pathname).toBe("/discussions"));
    expect(router.state.location.search).toEqual({});

    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(router.state.location.pathname).toBe("/discussions");
  });
});

describe("the Discussions' live updates", () => {
  const readPaths = (calls: readonly Call[], from: number): string[] =>
    calls
      .slice(from)
      .filter((call) => call.method === "GET")
      .map((call) => call.path);

  it("refetches on discussion push, drops topic while hidden, resubscribes on show, and drops on leave", async () => {
    const { calls, live, context, router } = await openDiscussions(`/discussions/${TOTALS.id}`);
    const settle = async () => {
      await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
      await waitFor(() => expect(context.queryClient.isFetching()).toBe(0));
    };
    await waitFor(() => expect(live.readTopics()).toContain("discussion"));
    await settle();

    const beforePush = calls.length;
    act(() => live.pushInvalidation("discussion", [TOTALS.id]));
    await waitFor(() => {
      const paths = readPaths(calls, beforePush);
      expect(paths).toContain("/api/v1/discussions");
      expect(paths).toContain(`/api/v1/discussions/${TOTALS.id}`);
    });
    await settle();

    setVisibility("hidden");
    await waitFor(() => expect(live.readTopics()).not.toContain("discussion"));
    setVisibility("visible");
    await waitFor(() => expect(live.readTopics()).toContain("discussion"));
    await settle();

    const beforeShow = calls.length;
    act(() => live.pushInvalidation("discussion", []));
    await waitFor(() => {
      const paths = readPaths(calls, beforeShow);
      expect(paths).toContain("/api/v1/discussions");
      expect(paths).toContain(`/api/v1/discussions/${TOTALS.id}`);
    });

    await act(() => router.navigate({ to: "/" }));
    await waitFor(() => expect(live.readTopics()).not.toContain("discussion"));
  });
});
