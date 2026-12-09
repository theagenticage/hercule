/**
 * Tests the Wiki: its list of pages grouped by project, the three widths of
 * the list, an open page with its History and its older revisions, a page or
 * a revision that does not exist, Esc, paging, the actors the screen names,
 * and how the `wikiPage` topic keeps it current while the window is visible.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { WikiPageArchived, WikiPageSummary, WikiRevision } from "@hercule/contract";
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

/** The session of the agent that wrote the newest revision of the release page: "Write the retry runbook". */
const AGENT_ID = FIXTURE_THREAD_IDS.runbook;
const AGENT_ACTOR = `session:${AGENT_ID}`;

/** The run that wrote the first revision of the release page. */
const RUN_ACTOR = "run:01a06d02-7900-7000-8000-000000000001";

const buildPage = (
  over: Partial<WikiPageSummary> & Pick<WikiPageSummary, "id">,
): WikiPageSummary => ({
  resourceId: WEBSHOP_ID,
  repository: "github.com/acme/webshop",
  slug: "page",
  title: "A page",
  summary: "What the page is about.",
  revision: 1,
  updatedAt: "2026-10-01T09:00:00.000Z",
  updatedBy: "user",
  createdAt: "2026-10-01T09:00:00.000Z",
  ...over,
});

const RELEASES = buildPage({
  id: "01a06d02-7e00-7000-8000-000000000001",
  slug: "release-process",
  title: "How releases work",
  summary: "Who cuts a release, and what it takes.",
  revision: 3,
  updatedAt: "2026-10-11T08:15:00.000Z",
  updatedBy: AGENT_ACTOR,
});
const DEPLOY = buildPage({
  id: "01a06d02-7e00-7000-8000-000000000002",
  resourceId: INFRA_ID,
  repository: "github.com/acme/ops-infra",
  slug: "deploy",
  title: "Deploy runbook",
  summary: "How the infrastructure is deployed.",
  updatedAt: "2026-10-10T12:00:00.000Z",
  updatedBy: "user",
});
const ALERTS = buildPage({
  id: "01a06d02-7e00-7000-8000-000000000003",
  resourceId: RUNBOOKS_ID,
  repository: "github.com/acme/ops-runbooks",
  slug: "alert-routing",
  title: "Alert routing",
  summary: "Which alert pages whom.",
  updatedAt: "2026-10-01T09:00:00.000Z",
  updatedBy: RUN_ACTOR,
});
const PAGES = [RELEASES, DEPLOY, ALERTS];

/** The revisions of a page, newest first, as `wikiPage.read` lists them. */
const buildRevision = (
  revision: number,
  title: string,
  actor: string,
  at: string,
): WikiRevision => ({ revision, title, summary: `Summary of revision ${revision}.`, at, actor });

/** The release page's three revisions: the run wrote it, the user renamed it back, an agent renamed it. */
const RELEASE_REVISIONS: readonly WikiRevision[] = [
  buildRevision(3, "How releases work", AGENT_ACTOR, "2026-10-11T08:15:00.000Z"),
  buildRevision(2, "Releases", "user", "2026-10-09T12:00:00.000Z"),
  buildRevision(1, "Releases", RUN_ACTOR, "2026-10-01T09:00:00.000Z"),
];

/**
 * The page 60 revisions long: revisions 60 down to 11 are listed, so the list
 * says ten older revisions are not.
 */
const LONG = buildPage({
  id: "01a06d02-7e00-7000-8000-000000000004",
  slug: "long-history",
  title: "Long history",
  revision: 60,
});
const LONG_REVISIONS: readonly WikiRevision[] = Array.from({ length: 50 }, (_, index) =>
  buildRevision(60 - index, "Long history", "user", "2026-10-01T09:00:00.000Z"),
);

/** A page with 51 revisions, one more than the 50 the list holds. */
const JUST_OVER = buildPage({
  id: "01a06d02-7e00-7000-8000-000000000005",
  slug: "just-over",
  title: "Just over",
  revision: 51,
});
const JUST_OVER_REVISIONS: readonly WikiRevision[] = Array.from({ length: 50 }, (_, index) =>
  buildRevision(51 - index, "Just over", "user", "2026-10-01T09:00:00.000Z"),
);

/**
 * A page the agent archived on Friday 9 October. The list does not hold it,
 * as `wikiPage.query` leaves archived pages out, but it is still read by its id.
 */
const ARCHIVED = buildPage({
  id: "01a06d02-7e00-7000-8000-000000000006",
  slug: "old-deploys",
  title: "Old deploys",
  archived: {
    at: "2026-10-09T12:00:00.000Z",
    by: AGENT_ACTOR,
    reason: "Merged into the page Deploy runbook",
  },
});

/** The id of a page the controller does not have. */
const UNKNOWN_ID = "01a06d02-7e00-7000-8000-0000000000ff";

/** Builds `count` pages of the webshop project, "Page 1" on, newest first. */
const buildLongList = (count: number): WikiPageSummary[] =>
  Array.from({ length: count }, (_, index) =>
    buildPage({
      id: `01a06d02-7e00-7000-8100-${String(index + 1).padStart(12, "0")}`,
      slug: `page-${index + 1}`,
      title: `Page ${index + 1}`,
    }),
  );

/** Every page the controller can read, listed or not. */
const READABLE_PAGES = [...PAGES, LONG, JUST_OVER, ARCHIVED];

/** What `wikiPage.read` answers for each page's id: its revisions, newest first. */
const REVISIONS_BY_PAGE: Readonly<Record<string, readonly WikiRevision[]>> = {
  [RELEASES.id]: RELEASE_REVISIONS,
  [LONG.id]: LONG_REVISIONS,
  [JUST_OVER.id]: JUST_OVER_REVISIONS,
};

const RELEASE_BODY = "Releases are cut from `main`.\n\n- Tag the commit\n- Run the build";

/**
 * Returns the handler that answers `wikiPage.read` for a page, as of
 * `revision` when the query names one. It reads the pages of `READABLE_PAGES`
 * and the pages in `listed`, which have one revision each. A page whose id is
 * in `archivedSince` is answered with that archive mark.
 */
const buildAnswerPageRead =
  (listed: readonly WikiPageSummary[], archivedSince: ReadonlyMap<string, WikiPageArchived>) =>
  (call: Call) => {
    const id = call.path.split("/").at(-1)!;
    const found = [...READABLE_PAGES, ...listed].find((page) => page.id === id);
    const mark = archivedSince.get(id);
    const summary =
      found === undefined || mark === undefined ? found : { ...found, archived: mark };
    const revisions =
      REVISIONS_BY_PAGE[id] ??
      (summary === undefined
        ? undefined
        : [buildRevision(1, summary.title, "user", summary.updatedAt)]);
    const requested = new URLSearchParams(call.search).get("revision");
    const shown =
      requested === null
        ? revisions?.[0]
        : revisions?.find((revision) => revision.revision === Number(requested));
    if (summary === undefined || revisions === undefined || shown === undefined) {
      return { status: 404, body: buildErrorBody("not_found", `no wiki page ${id}`) };
    }
    return {
      body: {
        page: {
          ...summary,
          title: shown.title,
          // The current page keeps its listed summary; an older revision has its own.
          summary: requested === null ? summary.summary : shown.summary,
          revision: shown.revision,
          updatedAt: shown.at,
          updatedBy: shown.actor,
          body: requested === null ? RELEASE_BODY : `The page as of revision ${shown.revision}.`,
        },
        revisions,
      },
    };
  };

/**
 * Opens the app at `path`, the Wiki's list by default, with the wiki pages in
 * `listed`, one array for each page the list is read in, and waits for the
 * floating header to show. While `isNextPageFailing`, the reads of the second
 * page fail; `healNextPage` makes them succeed. `archivePage` makes the
 * controller answer as it does once a page is archived: the page leaves the
 * list, and a read of it carries the mark.
 *
 * With `isNextPageFailing`, every read of the first page after the loader's
 * also answers 20 ms late, as a real controller's answer comes after the
 * list has drawn. The list then reaches its end while a push reads the list
 * again, which is the order in which a failing next page could be read
 * without end.
 */
const openWiki = async (
  path = "/wiki",
  listed: readonly (readonly WikiPageSummary[])[] = [PAGES],
  isNextPageFailing = false,
) => {
  const archivedSince = new Map<string, WikiPageArchived>();
  const answerRead = buildAnswerPageRead(listed.flat(), archivedSince);
  let failing = isNextPageFailing;
  let firstPageReads = 0;
  const handlers: Readonly<Record<string, Handler>> = {
    ...buildSidebarHandlers(SIDEBAR_FIXTURE),
    "GET /api/v1/settings": { body: { controller: {}, user: { timezone: "UTC" } } },
    // A page of the list is named by the number of the page before it.
    "GET /api/v1/wiki-pages": async (call) => {
      const cursor = new URLSearchParams(call.search).get("cursor");
      const index = cursor === null ? 0 : Number(cursor);
      if (index === 0 && isNextPageFailing && firstPageReads++ > 0) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      if (index === 1 && failing) {
        return { status: 500, body: buildErrorBody("internal", "The database is locked.") };
      }
      return {
        body: {
          items: (listed[index] ?? []).filter((page) => !archivedSince.has(page.id)),
          ...(index + 1 < listed.length ? { nextCursor: String(index + 1) } : {}),
        },
      };
    },
    ...Object.fromEntries(
      [...[...READABLE_PAGES, ...listed.flat()].map((page) => page.id), UNKNOWN_ID].map(
        (id): [string, Handler] => [`GET /api/v1/wiki-pages/${id}`, answerRead],
      ),
    ),
    // The agent that wrote the release page's newest revision.
    [`GET /api/v1/sessions/${AGENT_ID}`]: { body: SIDEBAR_FIXTURE.threads[0] },
  };
  const calls = stubApi(handlers);
  const app = await renderApp(
    createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" }),
    { path, retryFailedReads: !isNextPageFailing },
  );
  // The header's pill, which every width draws.
  await screen.findByRole("navigation", { name: "Wiki" });
  return {
    calls,
    healNextPage: () => {
      failing = false;
    },
    archivePage: (id: string, mark: WikiPageArchived) => {
      archivedSince.set(id, mark);
    },
    ...app,
  };
};

const getList = () => screen.getByRole("navigation", { name: "Wiki page list" });
const getHeader = () => screen.getByRole("navigation", { name: "Wiki" });

/** Returns the names of the list's headings and rows, in order. */
const readList = (): string[] =>
  [...getList().querySelectorAll("[data-key]")].map(
    (item) => item.getAttribute("aria-label") ?? item.textContent ?? "",
  );

/** Returns the open page's History list. */
const getHistory = () => screen.getByRole("complementary", { name: "History" });

describe("the wiki list", () => {
  it("groups pages by project and repository, shows actors/times, and opens a page marking it selected", async () => {
    const { router } = await openWiki();

    expect(readList()).toEqual([
      "webshop",
      "How releases work",
      "ops",
      "acme/ops-infra",
      "Deploy runbook",
      "acme/ops-runbooks",
      "Alert routing",
    ]);
    const row = within(getList()).getByRole("link", {
      name: "How releases work",
      description: "Who cuts a release, and what it takes.",
    });
    expect([...row.children].map((cell) => cell.textContent)).toEqual([
      "How releases workWho cuts a release, and what it takes.",
      "Write the retry runbook",
      "08:15",
    ]);

    const deploy = within(getList()).getByRole("link", { name: "Deploy runbook" });
    await userEvent.click(deploy);
    await waitFor(() => expect(router.state.location.pathname).toBe(`/wiki/${DEPLOY.id}`));
    expect(
      within(getList()).getByRole("link", { name: "Deploy runbook" }).getAttribute("aria-current"),
    ).toBe("page");
  });

  it("says when there are no pages", async () => {
    await openWiki("/wiki", [[]]);

    expect(within(getList()).getByText("No wiki pages yet")).toBeTruthy();
  });

  it("pages via cursor, does not auto-retry a failed next page, and recovers on Retry", async () => {
    const { calls, healNextPage, live, context } = await openWiki(
      "/wiki",
      [[RELEASES, DEPLOY], [ALERTS]],
      true,
    );
    const readNextPages = () =>
      calls.filter(
        (call) =>
          call.method === "GET" &&
          call.path === "/api/v1/wiki-pages" &&
          call.search === "?cursor=1",
      );

    await waitFor(() => expect(live.readTopics()).toContain("wikiPage"));
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    await waitFor(() => {
      expect(context.queryClient.isFetching()).toBe(0);
      expect(within(getList()).getByRole("button", { name: "Retry" })).toBeTruthy();
    });
    expect(within(getList()).getByRole("alert").textContent).toContain(
      "Could not read the next page: The database is locked.",
    );
    const readsBefore = readNextPages().length;
    expect(readsBefore).toBeLessThanOrEqual(2);

    healNextPage();
    await userEvent.click(within(getList()).getByRole("button", { name: "Retry" }));

    await waitFor(() =>
      expect(within(getList()).getByRole("link", { name: "Alert routing" })).toBeTruthy(),
    );
    expect(readNextPages()).toHaveLength(readsBefore + 1);
    expect(within(getList()).queryByRole("button", { name: "Retry" })).toBeNull();
  });
});

describe("a page far down a long list", () => {
  const LONG_LIST = buildLongList(80);
  const FAR = LONG_LIST[69]!;

  it("scrolls to and focuses the row when opened beside the list and when Esc closes back to the table", async () => {
    const { router } = await openWiki("/wiki", [LONG_LIST]);
    expect(within(getList()).queryByRole("link", { name: FAR.title })).toBeNull();

    await act(() => router.navigate({ to: "/wiki/$pageId", params: { pageId: FAR.id } }));

    await waitFor(() =>
      expect(document.activeElement).toBe(within(getList()).getByRole("link", { name: FAR.title })),
    );
    expect(getList().scrollTop).toBeGreaterThan(0);

    fireEvent.keyDown(document.body, { key: "Escape" });

    await waitFor(() => expect(router.state.location.pathname).toBe("/wiki"));
    await waitFor(() =>
      expect(document.activeElement).toBe(within(getList()).getByRole("link", { name: FAR.title })),
    );
    expect(getList().scrollTop).toBeGreaterThan(0);
  });
});

describe("the wiki list's widths", () => {
  it("toggles between table, column, and full-width while preserving revision, and returns via the header tab", async () => {
    const { router } = await openWiki(`/wiki/${RELEASES.id}?revision=2`);

    expect(within(getList()).queryByText("Changed by")).toBeNull();
    await userEvent.click(within(getHeader()).getByRole("button", { name: "Hide the list" }));
    await waitFor(() => expect(router.state.location.search).toEqual({ revision: 2, full: true }));
    expect(screen.queryByRole("navigation", { name: "Wiki page list" })).toBeNull();

    await userEvent.click(within(getHeader()).getByRole("button", { name: "Show the list" }));
    await waitFor(() => expect(router.state.location.search).toEqual({ revision: 2 }));
    expect(
      within(getList())
        .getByRole("link", { name: "How releases work" })
        .getAttribute("aria-current"),
    ).toBe("page");

    await userEvent.click(within(getHeader()).getByRole("link", { name: "Wiki" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/wiki"));
    expect(within(getList()).getByText("Changed by")).toBeTruthy();
  });

  it("keeps the focus on the open page's row while the list changes width", async () => {
    const { router } = await openWiki();
    act(() => within(getList()).getByRole("link", { name: "Deploy runbook" }).focus());

    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(router.state.location.pathname).toBe(`/wiki/${DEPLOY.id}`));
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(getList()).getByRole("link", { name: "Deploy runbook" }),
      ),
    );

    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(router.state.location.pathname).toBe("/wiki"));
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(getList()).getByRole("link", { name: "Deploy runbook" }),
      ),
    );
  });
});

describe("an open wiki page", () => {
  it("draws the page body, metadata, and history, and navigates to an older revision and back", async () => {
    const { router } = await openWiki(`/wiki/${RELEASES.id}`);

    const page = await screen.findByRole("region", { name: "How releases work" });
    expect(within(page).getByRole("heading", { level: 1 }).textContent).toBe("How releases work");
    expect(within(page).getByText("Who cuts a release, and what it takes.")).toBeTruthy();
    expect(within(page).getByRole("list", { name: "About this page" }).textContent).toBe(
      "acme/webshop",
    );
    expect(within(page).getByText("main").tagName).toBe("CODE");

    const rows = within(getHistory()).getAllByRole("link");
    expect(rows.map((row) => row.getAttribute("href"))).toEqual([
      `/wiki/${RELEASES.id}`,
      `/wiki/${RELEASES.id}?revision=2`,
      `/wiki/${RELEASES.id}?revision=1`,
    ]);

    await userEvent.click(within(getHistory()).getByRole("link", { name: /^2/ }));
    await waitFor(() => expect(router.state.location.search).toEqual({ revision: 2 }));
    await screen.findByText("The page as of revision 2.");
    expect(screen.getByRole("heading", { level: 1, name: "Releases" })).toBeTruthy();

    await userEvent.click(screen.getByRole("link", { name: "Show the current page" }));
    await waitFor(() => expect(router.state.location.search).toEqual({}));
    await screen.findByRole("heading", { level: 1, name: "How releases work" });
  });

  it("says above an archived page who archived it, when and why", async () => {
    await openWiki(`/wiki/${ARCHIVED.id}`);

    const page = await screen.findByRole("region", { name: "Old deploys" });
    expect(within(page).getByText(/^Archived Fri by/).textContent).toBe(
      "Archived Fri by Write the retry runbook. Merged into the page Deploy runbook",
    );
  });

  it("keeps full=true across history links and drops an invalid revision param", async () => {
    const { router } = await openWiki(`/wiki/${RELEASES.id}?full=true&revision=1`);
    await screen.findByText(/Revision 1 of 3/);
    expect(screen.getByRole("link", { name: "Show the current page" }).getAttribute("href")).toBe(
      `/wiki/${RELEASES.id}?full=true`,
    );

    await act(() =>
      router.navigate({
        to: "/wiki/$pageId",
        params: { pageId: RELEASES.id },
        search: { revision: 0 },
      }),
    );
    await screen.findByRole("heading", { level: 1, name: "How releases work" });
    expect(router.state.location.search).toEqual({});
  });

  it("handles missing pages and missing revisions with navigation back", async () => {
    const { router } = await openWiki(`/wiki/${UNKNOWN_ID}`);
    expect(await screen.findByText("This wiki page was not found.")).toBeTruthy();
    const notFound = screen.getByText("This wiki page was not found.").parentElement!;
    await userEvent.click(within(notFound).getByRole("link", { name: "Wiki" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/wiki"));

    await act(() =>
      router.navigate({
        to: "/wiki/$pageId",
        params: { pageId: RELEASES.id },
        search: { revision: 9 },
      }),
    );
    expect(await screen.findByText("This wiki page has no revision 9.")).toBeTruthy();
    const missingRev = screen.getByText("This wiki page has no revision 9.").parentElement!;
    await userEvent.click(within(missingRev).getByRole("link", { name: "Current revision" }));
    await waitFor(() => expect(router.state.location.search).toEqual({}));
  });

  it("draws another page or revision in a new pane, and keeps the pane through a push and the list's toggle", async () => {
    const { router, live, context } = await openWiki(`/wiki/${RELEASES.id}`);
    const pane = (await screen.findByRole("region", { name: "How releases work" })).closest(
      ".open-pane",
    );
    await waitFor(() => expect(live.readTopics()).toContain("wikiPage"));

    act(() => live.pushInvalidation("wikiPage", [RELEASES.id]));
    await waitFor(() => expect(context.queryClient.isFetching()).toBe(0));
    await act(() =>
      router.navigate({
        to: "/wiki/$pageId",
        params: { pageId: RELEASES.id },
        search: { full: true },
      }),
    );
    expect(screen.getByRole("region", { name: "How releases work" }).closest(".open-pane")).toBe(
      pane,
    );

    await act(() =>
      router.navigate({
        to: "/wiki/$pageId",
        params: { pageId: RELEASES.id },
        search: { revision: 2 },
      }),
    );
    const revisionPane = (await screen.findByRole("region", { name: "Releases" })).closest(
      ".open-pane",
    );
    expect(revisionPane).not.toBe(pane);
  });
});

describe("Esc on an open wiki page", () => {
  it("ignores Esc inside a text field, closes an open page to the table, and is a no-op on the table", async () => {
    const { router } = await openWiki(`/wiki/${DEPLOY.id}?full=true`);
    const field = document.createElement("input");
    document.body.append(field);
    act(() => field.focus());
    fireEvent.keyDown(field, { key: "Escape" });
    expect(router.state.location.pathname).toBe(`/wiki/${DEPLOY.id}`);
    field.remove();

    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => expect(router.state.location.pathname).toBe("/wiki"));
    expect(router.state.location.search).toEqual({});

    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(router.state.location.pathname).toBe("/wiki");
  });
});

describe("the Wiki's live updates", () => {
  const readPaths = (calls: readonly Call[], from: number): string[] =>
    calls
      .slice(from)
      .filter((call) => call.method === "GET")
      .map((call) => call.path);

  it("refetches on wikiPage push and shows archive band while dropping row when archived", async () => {
    const { calls, live, context, archivePage } = await openWiki(`/wiki/${RELEASES.id}`);
    await waitFor(() => expect(live.readTopics()).toContain("wikiPage"));
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    await waitFor(() => expect(context.queryClient.isFetching()).toBe(0));

    const before = calls.length;
    archivePage(RELEASES.id, {
      at: "2026-10-09T12:00:00.000Z",
      by: "user",
      reason: "Merged into the page Deploy runbook",
    });
    act(() => live.pushInvalidation("wikiPage", [RELEASES.id]));

    await waitFor(() => {
      const paths = readPaths(calls, before);
      expect(paths).toContain("/api/v1/wiki-pages");
      expect(paths).toContain(`/api/v1/wiki-pages/${RELEASES.id}`);
    });
    const page = screen.getByRole("region", { name: "How releases work" });
    expect((await within(page).findByText(/^Archived Fri by/)).textContent).toBe(
      "Archived Fri by You. Merged into the page Deploy runbook",
    );
    await waitFor(() => expect(readList()).not.toContain("How releases work"));
  });

  it("drops the topic while hidden, resubscribes and refetches on show, and drops it on leave", async () => {
    const { calls, live, context, router } = await openWiki(`/wiki/${RELEASES.id}`);
    const settle = async () => {
      await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
      await waitFor(() => expect(context.queryClient.isFetching()).toBe(0));
    };
    await waitFor(() => expect(live.readTopics()).toContain("wikiPage"));
    await settle();

    setVisibility("hidden");
    await waitFor(() => expect(live.readTopics()).not.toContain("wikiPage"));
    setVisibility("visible");
    await waitFor(() => expect(live.readTopics()).toContain("wikiPage"));
    await settle();

    const before = calls.length;
    act(() => live.pushInvalidation("wikiPage", []));
    await waitFor(() => {
      const paths = readPaths(calls, before);
      expect(paths).toContain("/api/v1/wiki-pages");
      expect(paths).toContain(`/api/v1/wiki-pages/${RELEASES.id}`);
    });

    await act(() => router.navigate({ to: "/" }));
    await waitFor(() => expect(live.readTopics()).not.toContain("wikiPage"));
  });
});
