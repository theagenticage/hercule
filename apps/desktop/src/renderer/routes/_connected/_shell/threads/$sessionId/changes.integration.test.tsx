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
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { buildErrorBody } from "@hercule/client-core/testing";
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
const FILE_DIFF_PATH = `/api/v1/workspaces/${WORKSPACE.id}/file-diff`;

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
 * live connection, and the pane.
 */
const openChanges = async (
  answerChanges: () => { readonly status?: number; readonly body: unknown },
  diffs: () => readonly FileDiff[],
  runners = SIDEBAR_FIXTURE.runners,
) => {
  const calls = stubApi({
    ...buildSidebarHandlers({ ...SIDEBAR_FIXTURE, runners, accounts: [FIXTURE_ACCOUNT] }),
    ...buildThreadHandlers(THREAD),
    [`GET ${CHANGES_PATH}`]: answerChanges,
    [`GET ${FILE_DIFF_PATH}`]: (call) => {
      const path = new URLSearchParams(call.search).get("path");
      const diff = diffs().find((each) => each.path === path);
      return diff === undefined
        ? { status: 404, body: buildErrorBody("not_found", `no file ${String(path)}`) }
        : { body: diff };
    },
  });
  const fake = createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" });
  const { live } = await renderApp(fake, { path: `/threads/${SESSION_ID}` });
  await screen.findByRole("textbox");
  act(() => {
    fake.sendMenuCommand("toggleChanges");
  });
  const pane = await screen.findByRole("complementary", { name: "Side pane" });
  return { calls, live, pane };
};

/** Returns the paths of the reads `calls` holds of `path`, in order. */
const listReads = (
  calls: readonly { readonly path: string; readonly search: string }[],
  path: string,
) =>
  calls
    .filter((call) => call.path === path)
    .map((call) => new URLSearchParams(call.search).get("path") ?? "list");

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
    expect(listReads(calls, FILE_DIFF_PATH)).toEqual(["src/retry.ts"]);
    expect(
      within(pane)
        .getByRole("button", { name: "Modified pnpm-lock.yaml" })
        .getAttribute("aria-expanded"),
    ).toBe("false");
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
    expect(await screen.findByText(/^Read /, {}, { timeout: 4000 })).toBeTruthy();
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
    await waitFor(
      () => {
        expect(screen.getByTestId("patch").textContent).toContain("+retry-2");
      },
      { timeout: 4000 },
    );
    expect(listReads(calls, CHANGES_PATH)).toEqual(["list", "list"]);
    expect(listReads(calls, FILE_DIFF_PATH)).toEqual(["src/retry.ts", "src/retry.ts"]);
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
});
