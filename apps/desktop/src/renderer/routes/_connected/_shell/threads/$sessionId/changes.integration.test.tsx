/**
 * Tests the Changes surface as the app mounts it in the thread's side pane:
 * opened from View › Toggle Changes, it reads the file list and the diffs of
 * the unfolded files only; a refresh in the background after the thread
 * edits a file never replaces the diff on screen, while Refresh says why it
 * failed; Viewed folds a file and is taken off when the file changes; and a
 * runner that is offline is said in words instead of read.
 *
 * The diff library is replaced by a plain `<pre>` of the patch: what is
 * tested here is which reads the surface makes and what it shows of them,
 * and the library's own drawing is checked by the goldens.
 */
import type { ComponentProps, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  buildErrorBody,
  buildFileDiffHandler,
  buildFileDiffsHandler,
  type Handler,
} from "@hercule/client-core/testing";
import type { FileDiff, WorkspaceChanges } from "@hercule/contract";
import {
  buildNextRows,
  buildSidebarHandlers,
  buildThreadHandlers,
  CONTROLLER_URL,
  createFakeBridge,
  FIXTURE_ACCOUNT,
  renderApp,
  SIDEBAR_FIXTURE,
  stubApi,
  stubElementSize,
  stubIntersectionObserver,
  THREAD_FIXTURES,
} from "../../../../../app/testing";
import { FIXTURE_WORLD } from "../../../../../app/fake-controller";
import { forgetSidePaneLayouts } from "../../../../../screens/side-pane/use-side-pane";
import { forgetViewedFiles } from "../../../../../screens/changes/use-viewed-files";

vi.mock("../../../../../screens/changes/diff-view", () => ({
  DiffList: (props: ComponentProps<"div">) => <div {...props} />,
  revealNote: () => false,
  DiffView: ({ patch }: { readonly patch: string; readonly emptyNotice: ReactNode }) => (
    <pre data-testid="patch">{patch}</pre>
  ),
  preloadDiffHighlighter: () => Promise.resolve(),
}));

const THREAD = THREAD_FIXTURES.delegating;
const SESSION_ID = THREAD.session.id;
const WORKSPACE = FIXTURE_WORLD.THREAD_3F1;
const CHECKOUT_ID = WORKSPACE.checkouts[0]!.checkoutId;
const CHANGES_PATH = `/api/v1/workspaces/${WORKSPACE.id}/changes`;
const FILE_DIFF_PATH = `/api/v1/workspaces/${WORKSPACE.id}/file-diffs`;
const SINGLE_FILE_DIFF_PATH = `/api/v1/workspaces/${WORKSPACE.id}/file-diff`;

/** Returns the File Diff of `path` at `revision`, with a one-line patch that names the revision. */
const buildDiff = (path: string, revision: string): FileDiff => ({
  path,
  previousPath: null,
  change: "modified",
  additions: 1,
  deletions: 1,
  binary: false,
  revision,
  patch: `--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+${revision}\n`,
});

/** Returns the read of the branch with `diffs`, as the runner answers it. */
const buildChanges = (diffs: readonly FileDiff[]): WorkspaceChanges => ({
  checkoutId: CHECKOUT_ID,
  scope: { kind: "branch" },
  base: "a".repeat(40),
  head: "b".repeat(40),
  files: diffs.map(({ path, previousPath, change, additions, deletions, binary, revision }) => ({
    path,
    previousPath,
    change,
    additions,
    deletions,
    binary,
    ...(revision === undefined ? {} : { revision }),
  })),
  additions: diffs.length,
  deletions: diffs.length,
  truncated: false,
  commits: [],
});

const LOCKFILE = buildDiff("pnpm-lock.yaml", "lock-1");
const RETRY = buildDiff("src/retry.ts", "retry-1");

beforeEach(() => {
  stubElementSize(800, 800);
  stubIntersectionObserver();
});

afterEach(() => {
  forgetSidePaneLayouts();
  forgetViewedFiles();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/**
 * Starts the app on the delegating thread, whose workspace's runner answers
 * the changes with `answerChanges` and each file's diff from `diffs`, and
 * opens its Changes tab from the menu. Returns the reads the app made, the
 * live connection, and the pane. A file diff read answers only once the
 * promise `holdDiffs` returns when it is sent, if any, has settled.
 */
const openChanges = async (
  answerChanges: Handler,
  diffs: () => readonly FileDiff[],
  runners = SIDEBAR_FIXTURE.runners,
  more: Readonly<Record<string, Handler>> = {},
  { holdDiffs }: { readonly holdDiffs?: () => Promise<void> | undefined } = {},
) => {
  const calls = stubApi({
    ...buildSidebarHandlers({ ...SIDEBAR_FIXTURE, runners, accounts: [FIXTURE_ACCOUNT] }),
    ...buildThreadHandlers(THREAD),
    ...more,
    [`GET ${CHANGES_PATH}`]: answerChanges,
    [`GET ${SINGLE_FILE_DIFF_PATH}`]: (call) => {
      const answer = () =>
        buildFileDiffHandler((path) => diffs().find((each) => each.path === path))(call);
      const held = holdDiffs?.();
      return held === undefined ? answer() : held.then(answer);
    },
    [`POST ${FILE_DIFF_PATH}`]: (call) => {
      const answer = () =>
        buildFileDiffsHandler((path) => diffs().find((each) => each.path === path))(call);
      const held = holdDiffs?.();
      return held === undefined ? answer() : held.then(answer);
    },
  });
  const fake = createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" });
  const { live } = await renderApp(fake, { path: `/threads/${SESSION_ID}` });
  await screen.findByRole("textbox");
  act(() => {
    fake.sendMenuCommand("toggleChanges");
  });
  const pane = await screen.findByRole("complementary", { name: "Side pane" });
  return { calls, live, pane, fake };
};

/** Returns the paths of the reads `calls` holds of `path`, in order. */
const listReads = (
  calls: readonly { readonly path: string; readonly search: string }[],
  path: string,
) =>
  calls
    .filter((call) => call.path === path)
    .map((call) => new URLSearchParams(call.search).get("path") ?? "list");

/** Returns the paths the app asked file diffs for, in order, across all its reads, alone or batched. */
const listFileDiffReads = (
  calls: readonly {
    readonly path: string;
    readonly search: string;
    readonly body: unknown;
  }[],
) =>
  calls.flatMap((call) =>
    call.path === FILE_DIFF_PATH
      ? (call.body as { readonly paths: readonly string[] }).paths
      : call.path === SINGLE_FILE_DIFF_PATH
        ? [new URLSearchParams(call.search).get("path") ?? ""]
        : [],
  );

/** Returns the scope of each list read in `calls`, in order: `default` when it named none. */
const listScopes = (calls: readonly { readonly path: string; readonly search: string }[]) =>
  calls
    .filter((call) => call.path === CHANGES_PATH)
    .map((call) => new URLSearchParams(call.search).get("scope") ?? "default");

/** Returns the row a completed `file_change` item adds to the delegating thread's transcript. */
const buildFileChangeRows = () =>
  buildNextRows(
    SESSION_ID,
    THREAD.transcript,
    { _tag: "item.started", turnId: "turn-1", itemId: "edit-1", kind: "file_change", detail: {} },
    {
      _tag: "item.completed",
      turnId: "turn-1",
      itemId: "edit-1",
      kind: "file_change",
      status: "completed",
      detail: {},
    },
  );

describe("the Changes surface", () => {
  it("opens from View › Toggle Changes, and reads the list and the diffs of the unfolded files only", async () => {
    const { calls, pane } = await openChanges(
      () => ({ body: buildChanges([LOCKFILE, RETRY]) }),
      () => [LOCKFILE, RETRY],
    );
    expect(within(pane).getByRole("tab", { name: "Changes" }).getAttribute("aria-selected")).toBe(
      "true",
    );
    expect((await screen.findByTestId("patch")).textContent).toContain("+retry-1");
    // The lockfile starts folded, so its diff is never read.
    expect(listReads(calls, CHANGES_PATH)).toEqual(["list"]);
    expect(listFileDiffReads(calls)).toEqual(["src/retry.ts"]);
    expect(
      within(pane)
        .getByRole("button", { name: "Modified pnpm-lock.yaml" })
        .getAttribute("aria-expanded"),
    ).toBe("false");
  });

  it("keeps each Refresh's state to its own scope when an earlier Refresh of another scope answers last", async () => {
    // Each read of a scope's list waits until the test answers it, once holding is on.
    const held = new Map<string, (answer: { status?: number; body: unknown }) => void>();
    let holding = false;
    const { calls } = await openChanges(
      (call) => {
        const scope = new URLSearchParams(call.search).get("scope") ?? "default";
        const answer = {
          body: {
            ...buildChanges([RETRY]),
            ...(scope === "uncommitted" ? { scope: { kind: "uncommitted" } } : {}),
          },
        };
        return holding
          ? new Promise((resolve) => {
              held.set(scope, resolve);
            })
          : answer;
      },
      () => [RETRY],
    );
    await screen.findByTestId("patch");

    holding = true;
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(screen.getByRole("button", { name: "Refreshing…" })).toBeTruthy();

    holding = false;
    // jsdom shows no popover, so the scope menu's item is found while hidden.
    fireEvent.click(screen.getByRole("menuitemradio", { name: /^Uncommitted/, hidden: true }));
    await waitFor(() => {
      expect(listScopes(calls)).toEqual(["default", "default", "uncommitted"]);
    });
    await screen.findByRole("button", { name: "Refresh" });
    holding = true;
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(screen.getByRole("button", { name: "Refreshing…" })).toBeTruthy();

    // The branch's Refresh fails after the uncommitted one began: the uncommitted one still runs.
    await act(async () => {
      held.get("default")!({
        status: 409,
        body: buildErrorBody("invalid_state", "A file changed while its changes were read."),
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(screen.getByRole("button", { name: "Refreshing…" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();

    await act(async () => {
      held.get("uncommitted")!({
        body: { ...buildChanges([RETRY]), scope: { kind: "uncommitted" } },
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(screen.getByRole("button", { name: "Refresh" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the diff on screen when a refresh after a file edit fails, and says why only on Refresh", async () => {
    let failing = false;
    const { live } = await openChanges(
      () =>
        failing
          ? {
              status: 409,
              body: buildErrorBody("invalid_state", "A file changed while its changes were read."),
            }
          : { body: buildChanges([RETRY]) },
      () => [RETRY],
    );
    await screen.findByTestId("patch");

    failing = true;
    act(() => {
      live.pushStreamRows(SESSION_ID, buildFileChangeRows());
    });
    // The refresh waits 2 seconds after the edit, then fails; the last diff stays.
    expect(await screen.findByText(/^Read /)).toBeTruthy();
    expect(screen.getByTestId("patch").textContent).toContain("+retry-1");
    expect(screen.queryByRole("alert")).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Could not refresh: A file changed while its changes were read.",
    );
    expect(screen.getByTestId("patch").textContent).toContain("+retry-1");
  });

  it("reads again after a file edit, and reads again only the diff whose file changed", async () => {
    let diffs = [LOCKFILE, RETRY];
    const { calls, live } = await openChanges(
      () => ({ body: buildChanges(diffs) }),
      () => diffs,
    );
    await screen.findByTestId("patch");

    diffs = [LOCKFILE, buildDiff("src/retry.ts", "retry-2")];
    act(() => {
      live.pushStreamRows(SESSION_ID, buildFileChangeRows());
    });
    await waitFor(() => {
      expect(screen.getByTestId("patch").textContent).toContain("+retry-2");
    });
    expect(listReads(calls, CHANGES_PATH)).toEqual(["list", "list"]);
    expect(listFileDiffReads(calls)).toEqual(["src/retry.ts", "src/retry.ts"]);
  });

  it("folds a file marked Viewed, and takes the mark off when the file changes", async () => {
    let diffs = [RETRY];
    await openChanges(
      () => ({ body: buildChanges(diffs) }),
      () => diffs,
    );
    await screen.findByTestId("patch");
    const viewed = screen.getByRole<HTMLInputElement>("checkbox", { name: "Viewed" });

    await userEvent.click(viewed);
    expect(viewed.checked).toBe(true);
    expect(screen.queryByTestId("patch")).toBeNull();

    diffs = [buildDiff("src/retry.ts", "retry-2")];
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => {
      expect(screen.getByTestId("patch").textContent).toContain("+retry-2");
    });
    expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "Viewed" }).checked).toBe(false);
  });

  it("says the runner is offline instead of reading", async () => {
    const { calls } = await openChanges(
      () => ({ body: buildChanges([RETRY]) }),
      () => [RETRY],
      SIDEBAR_FIXTURE.runners.map((runner) => ({ ...runner, connectivity: "offline" as const })),
    );
    expect(await screen.findByText("Changes cannot be read")).toBeTruthy();
    expect(
      screen.getByText(/is offline\. Its changes show again once it reconnects\.$/),
    ).toBeTruthy();
    expect(listReads(calls, CHANGES_PATH)).toEqual([]);
  });
  it("reads the list again when the tab opens again, and shows the edit made while it was closed", async () => {
    let diffs = [RETRY];
    const { calls, fake } = await openChanges(
      () => ({ body: buildChanges(diffs) }),
      () => diffs,
    );
    await screen.findByTestId("patch");

    act(() => {
      fake.sendMenuCommand("toggleChanges");
    });
    expect(screen.queryByRole("complementary", { name: "Side pane" })).toBeNull();
    diffs = [buildDiff("src/retry.ts", "retry-2")];
    act(() => {
      fake.sendMenuCommand("toggleChanges");
    });
    await waitFor(() => {
      expect(screen.getByTestId("patch").textContent).toContain("+retry-2");
    });
    expect(listReads(calls, CHANGES_PATH)).toEqual(["list", "list"]);
  });

  it("reads the list again once per observation that saw other changes than the list holds, reading only the observed workspace", async () => {
    let diffs = [RETRY];
    let workspace = WORKSPACE;
    const { calls, live } = await openChanges(
      () => ({ body: buildChanges(diffs) }),
      () => diffs,
      SIDEBAR_FIXTURE.runners,
      {
        "GET /api/v1/workspaces": () => ({
          body: {
            items: SIDEBAR_FIXTURE.workspaces.map((each) =>
              each.id === WORKSPACE.id ? workspace : each,
            ),
          },
        }),
        [`GET /api/v1/workspaces/${WORKSPACE.id}`]: () => ({ body: workspace }),
      },
    );
    await screen.findByTestId("patch");
    const countWorkspaceListReads = () =>
      calls.filter((call) => call.path === "/api/v1/workspaces").length;
    const workspaceListReads = countWorkspaceListReads();

    // A formatter rewrote a file at the turn's end: the runner's totals differ from the list.
    diffs = [buildDiff("src/retry.ts", "retry-2")];
    const observe = (at: string, files: number) => {
      workspace = {
        ...WORKSPACE,
        observedAt: at,
        checkouts: WORKSPACE.checkouts.map((checkout) => ({
          ...checkout,
          changeTotals: { files, additions: 9, deletions: 9, unpushed: null },
        })),
      };
      act(() => {
        live.pushInvalidation("workspace", [WORKSPACE.id]);
      });
    };
    observe(new Date(Date.now() + 60_000).toISOString(), 1);
    await waitFor(() => {
      expect(screen.getByTestId("patch").textContent).toContain("+retry-2");
    });
    expect(listReads(calls, CHANGES_PATH)).toEqual(["list", "list"]);

    // The same observation, pushed again, reads nothing more.
    observe(workspace.observedAt!, 1);
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(listReads(calls, CHANGES_PATH)).toEqual(["list", "list"]);
    // Each observation read its workspace, never every workspace again.
    expect(countWorkspaceListReads()).toBe(workspaceListReads);
  });
});

describe("the Changes surface's focus in a long list", () => {
  const MANY = Array.from({ length: 60 }, (_, index) =>
    buildDiff(`src/file-${String(index).padStart(2, "0")}.ts`, `r-${String(index)}`),
  );

  beforeEach(() => {
    // jsdom has no `scrollTo`: here a scroll moves `scrollTop` and tells the list.
    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      configurable: true,
      value(this: HTMLElement, options?: ScrollToOptions | number) {
        this.scrollTop = typeof options === "number" ? options : (options?.top ?? 0);
        fireEvent.scroll(this);
      },
    });
  });

  afterEach(() => {
    Reflect.deleteProperty(HTMLElement.prototype, "scrollTo");
  });

  /** Returns the fold button of the file at `path`, or null when the list does not draw it. */
  const findFold = (path: string): HTMLElement | null =>
    document.querySelector<HTMLElement>(`[data-file-path="${path}"] .changes-file-fold`);

  /** Returns the paths of the files the list draws, and the index in `MANY` of the last of them. */
  const readDrawn = (): { readonly drawn: string[]; readonly last: number } => {
    const drawn = [...document.querySelectorAll<HTMLElement>("[data-file-path]")].map(
      (each) => each.dataset.filePath!,
    );
    return { drawn, last: MANY.findIndex((each) => each.path === drawn.at(-1)) };
  };

  it("draws only the files in view and a few past it, and reads those and the next two ahead", async () => {
    const { calls } = await openChanges(
      () => ({ body: buildChanges(MANY) }),
      () => MANY,
    );
    await screen.findAllByTestId("patch");
    const { drawn, last } = readDrawn();
    // Not the 18 files the default overscan would draw.
    expect(drawn.length).toBeLessThanOrEqual(8);
    const expected = MANY.slice(0, last + 3).map((each) => each.path);
    await waitFor(() => {
      expect(listFileDiffReads(calls).toSorted()).toEqual(expected);
    });
  });

  /**
   * Opens the long list with every file diff read held, so the first read, of
   * the drawn files and the 2 read ahead, is out and unanswered. Returns the
   * paths that read named, and a function that answers every read.
   */
  const openWithFirstReadOut = async () => {
    let answerReads!: () => void;
    const held = new Promise<void>((resolve) => {
      answerReads = resolve;
    });
    const opened = await openChanges(
      () => ({ body: buildChanges(MANY) }),
      () => MANY,
      SIDEBAR_FIXTURE.runners,
      {},
      { holdDiffs: () => held },
    );
    await waitFor(() => {
      expect(listFileDiffReads(opened.calls).length).toBeGreaterThan(0);
    });
    const first = listFileDiffReads(opened.calls);
    expect(first).toEqual(MANY.slice(0, readDrawn().last + 3).map((each) => each.path));
    return { ...opened, first, answerReads };
  };

  /** Scrolls the list to `top` pixels. */
  const scrollListTo = (top: number): void => {
    const scroller = screen.getByLabelText("Changed files' diffs");
    act(() => {
      scroller.scrollTop = top;
      fireEvent.scroll(scroller);
    });
  };

  /** Lets the app act on reads that were answered: the next read is sent by then. */
  const waitForNextReadToRun = (): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, 50));

  it("sends no read after the tab closes", async () => {
    const { calls, fake, answerReads } = await openWithFirstReadOut();

    // Files 7 to 15 are drawn; the first read is still out, and the new ones go out beside it.
    scrollListTo(2000);
    await waitFor(() => {
      expect(findFold("src/file-15.ts")).not.toBeNull();
    });
    await waitFor(() => {
      expect(listFileDiffReads(calls)).toContain("src/file-15.ts");
    });
    act(() => {
      fake.sendMenuCommand("toggleChanges");
    });
    expect(screen.queryByRole("complementary", { name: "Side pane" })).toBeNull();
    const sentBeforeClosing = listFileDiffReads(calls);
    answerReads();
    await waitForNextReadToRun();
    expect(listFileDiffReads(calls)).toEqual(sentBeforeClosing);
  });

  it("reads a failed diff once however often it is drawn again, and again on Refresh, which shows it reading", async () => {
    let failing = true;
    let holding = false;
    let answerReads!: () => void;
    const held = new Promise<void>((resolve) => {
      answerReads = resolve;
    });
    const { calls } = await openChanges(
      () => ({ body: buildChanges(MANY) }),
      () => (failing ? [] : MANY),
      SIDEBAR_FIXTURE.runners,
      {},
      { holdDiffs: () => (holding ? held : undefined) },
    );
    const first = MANY[0]!.path;
    const fileSection = () => document.querySelector(`[data-file-path="${first}"]`)!;
    await waitFor(() => {
      expect(fileSection().textContent).toContain(
        "Could not read this diff: It did not change in this scope.",
      );
    });

    // The first files leave the drawn files and the read-ahead, then come back: drawn again,
    // and read ahead again on the way, none of them is read again.
    scrollListTo(20_000);
    await waitFor(() => {
      expect(findFold(first)).toBeNull();
    });
    await waitForNextReadToRun();
    scrollListTo(0);
    await waitFor(() => {
      expect(findFold(first)).not.toBeNull();
    });
    await waitForNextReadToRun();
    const readsBeforeRefresh = listFileDiffReads(calls);
    expect(readsBeforeRefresh.filter((path) => path === first)).toEqual([first]);
    expect(new Set(readsBeforeRefresh).size).toBe(readsBeforeRefresh.length);
    expect(fileSection().textContent).toContain("Could not read this diff");

    // Refresh reads the list, and the drawn file reads its diff once more: it says it is
    // reading while the read is out, then shows the diff.
    failing = false;
    holding = true;
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => {
      expect(fileSection().textContent).toContain("Reading the diff…");
    });
    expect(fileSection().querySelector('[role="alert"]')).toBeNull();
    answerReads();
    await waitFor(() => {
      expect(fileSection().textContent).toContain(`+${MANY[0]!.revision!}`);
    });
    await waitForNextReadToRun();
    expect(listFileDiffReads(calls).filter((path) => path === first)).toEqual([first, first]);
  });

  it("moves the focus to a far file picked from the file list, once the list draws it", async () => {
    await openChanges(
      () => ({ body: buildChanges(MANY) }),
      () => MANY,
    );
    await screen.findAllByTestId("patch");
    const last = "src/file-59.ts";
    expect(findFold(last)).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: /^60 files/ }));
    await userEvent.click(screen.getByRole("button", { name: /file-59\.ts/ }));
    await waitFor(() => {
      expect(document.activeElement).toBe(findFold(last));
    });
  });

  it("keeps the focused file drawn, and focused, when the list scrolls far away from it", async () => {
    await openChanges(
      () => ({ body: buildChanges(MANY) }),
      () => MANY,
    );
    await screen.findAllByTestId("patch");
    const first = findFold("src/file-00.ts")!;
    act(() => {
      first.focus();
    });

    const scroller = screen.getByLabelText("Changed files' diffs");
    act(() => {
      scroller.scrollTop = 40_000;
      fireEvent.scroll(scroller);
    });
    await waitFor(() => {
      // The scroll passed the end of the list, which now draws its last files only.
      expect(findFold("src/file-59.ts")).not.toBeNull();
      expect(findFold("src/file-20.ts")).toBeNull();
    });
    expect(findFold("src/file-00.ts")).toBe(first);
    expect(document.activeElement).toBe(first);
  });
});
