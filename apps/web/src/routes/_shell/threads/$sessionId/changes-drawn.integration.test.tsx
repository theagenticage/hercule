/**
 * Tests which diffs the Changes surface draws and reads as its list scrolls:
 * only the files on screen and 2 past each edge are drawn and read, the 2
 * files after those and the 1 before are read ahead, a read still queued
 * when its file leaves that window is never sent, and nothing is sent once
 * the tab closes, and a read that failed is sent again only once a newer
 * list arrives, never as its file leaves and comes back. A comment form open
 * in a file keeps its diff drawn.
 *
 * Lines picked in a diff keep it drawn too, and one pick at a time.
 *
 * jsdom does no layout, so an IntersectionObserver stand-in lets the test say
 * which files show. jsdom draws no shadow root the diff library could fill,
 * so its `FileDiff` is replaced by a stand-in that marks a drawn diff, keeps
 * the props the app's adapter draws it with, and offers the gutter's "+":
 * the tests call the handlers the library would.
 */
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { buildFileDiffsHandler, buildFileDiffHandler } from "@hercule/client-core/testing";
import { buildCheckout, buildWorkspace } from "@hercule/client-core/threads/testing";
import type { QueryClient } from "@tanstack/react-query";
import type { FileDiff } from "@hercule/contract";
import { renderApp, stubApi, type Call } from "../../../../app/testing";
import type { DiffSelectionHandlers } from "../../../../screens/changes/diff-view";
import {
  ACCOUNT_STARTED,
  PROFILE_STARTED,
  RUNNER_STARTED,
  SESSION_ID,
  buildController,
  buildReviewCommentHandlers,
  buildSession,
} from "./-fixtures";

vi.mock("../../../../screens/changes/diff-view", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../screens/changes/diff-view")>()),
  preloadDiffHighlighter: () => Promise.resolve(),
}));

/** What the stand-in for the library's `FileDiff` keeps of the props it is drawn with. */
interface DrawnDiff {
  readonly fileDiff: { readonly name: string };
  readonly options: Partial<DiffSelectionHandlers>;
  readonly selectedLines: unknown;
  readonly lineAnnotations: readonly { readonly metadata: { readonly key: string } }[];
  readonly renderAnnotation: (annotation: unknown) => ReactNode;
}

const library = vi.hoisted(() => ({
  /** The props each file's diff is drawn with, by path, while it is in the page. */
  drawn: new Map<string, DrawnDiff>(),
  /** How many times each file's diff was put in the page, by path. */
  mounts: new Map<string, number>(),
}));

/** A range of lines as the library reports it. */
type SelectedLineRange = NonNullable<Parameters<DiffSelectionHandlers["onLineSelectionStart"]>[0]>;

/** Line 1 of a file's new side, as the library reports it. */
const LINE_1: SelectedLineRange = { start: 1, end: 1, side: "additions" };

vi.mock("@pierre/diffs/react", async (importOriginal) => {
  const { useEffect } = await import("react");
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    FileDiff: function FileDiff(props: DrawnDiff) {
      const path = props.fileDiff.name;
      library.drawn.set(path, props);
      useEffect(() => {
        library.drawn.set(path, props);
      });
      useEffect(() => {
        library.mounts.set(path, (library.mounts.get(path) ?? 0) + 1);
        return () => {
          library.drawn.delete(path);
        };
      }, [path]);
      const { options } = props;
      return (
        <div data-stub-diff="">
          {props.lineAnnotations.map((annotation) => (
            <div key={annotation.metadata.key}>{props.renderAnnotation(annotation)}</div>
          ))}
          {/* A press and release on the gutter's "+", as the library reports one. */}
          <button
            type="button"
            onClick={() => {
              options.onLineSelectionStart?.(LINE_1);
              options.onGutterUtilityClick?.(LINE_1);
              options.onLineSelectionEnd?.(null);
            }}
          >
            Comment on line 1
          </button>
        </div>
      );
    },
  };
});

/** The files' elements the stand-in observer watches, and the callback that reports on them. */
const watched = new Set<Element>();
let report: IntersectionObserverCallback = () => undefined;

beforeEach(() => {
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: IntersectionObserverCallback) {
        report = callback;
      }
      observe(element: Element): void {
        watched.add(element);
      }
      unobserve(element: Element): void {
        watched.delete(element);
      }
      disconnect(): void {
        watched.clear();
      }
    },
  );
});

afterEach(() => {
  library.mounts.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  sessionStorage.clear();
});

const WORKSPACE_ID = "01a06d02-7200-7000-8000-000000000002";
const CHECKOUT = {
  ...buildCheckout("01a06d02-7100-7000-8000-000000000001", "hercule/thread-3f1"),
  checkoutId: "01a06d02-7300-7000-8000-000000000002",
};
const WORKSPACE = buildWorkspace({
  id: WORKSPACE_ID,
  runnerId: RUNNER_STARTED.id,
  checkouts: [CHECKOUT],
  sessionIds: [SESSION_ID],
});

/** Returns the path of the `index`th file of the list, in the list's order. */
const pathOf = (index: number): string => `src/file-${String(index).padStart(2, "0")}.ts`;

/** 40 small files, each one changed line. */
const FILES: readonly FileDiff[] = Array.from({ length: 40 }, (_, index) => {
  const path = pathOf(index);
  return {
    path,
    previousPath: null,
    change: "modified",
    additions: 1,
    deletions: 0,
    binary: false,
    revision: `r${String(index)}`,
    patch: [
      `diff --git a/${path} b/${path}`,
      `--- a/${path}`,
      `+++ b/${path}`,
      "@@ -1 +1,2 @@",
      " const a = 1;",
      "+const b = 2;",
      "",
    ].join("\n"),
  };
});

/** Returns the paths of `indexes`, in order. */
const pathsOf = (indexes: readonly number[]): string[] => indexes.map(pathOf);

/** Returns the indexes from `first` to `last`. */
const span = (first: number, last: number): number[] =>
  Array.from({ length: last - first + 1 }, (_, index) => first + index);

/** Returns every file path named by the diff reads sent so far, in the order sent. */
const listFileDiffReads = (calls: readonly Call[]): string[] =>
  calls.flatMap((call) => {
    if (call.path.endsWith("/file-diff")) return [new URLSearchParams(call.search).get("path")!];
    if (call.path.endsWith("/file-diffs")) return (call.body as { paths: string[] }).paths;
    return [];
  });

/** Reports the files `indexes` as the ones that show in the list, as the browser would. */
const showFiles = (indexes: readonly number[]): void => {
  const showing = new Set(pathsOf(indexes));
  act(() => {
    report(
      [...watched].map(
        (target) =>
          ({
            target,
            isIntersecting: showing.has((target as HTMLElement).dataset.filePath!),
          }) as IntersectionObserverEntry,
      ),
      {} as IntersectionObserver,
    );
  });
};

/** Returns the paths of the files whose diff is drawn, in list order. */
const readDrawn = (): string[] =>
  [...document.querySelectorAll<HTMLElement>("[data-file-path]")]
    .filter((section) => section.querySelector("[data-stub-diff]") !== null)
    .map((section) => section.dataset.filePath!);

/**
 * Opens the thread with its Changes tab showing the 40 files. Every diff read
 * waits until `answerReads` is called, when `hold` is set, and the read of a
 * path in `failing` fails while it is there.
 */
const openChanges = async ({
  hold = false,
  failing = new Set<string>(),
}: { readonly hold?: boolean; readonly failing?: ReadonlySet<string> } = {}) => {
  let answerReads!: () => void;
  const held = new Promise<void>((resolve) => {
    answerReads = resolve;
  });
  const find = (path: string) =>
    failing.has(path) ? undefined : FILES.find((each) => each.path === path);
  const after = async <T,>(answer: () => T): Promise<T> => {
    if (hold) await held;
    return answer();
  };
  const session = buildSession({ status: "idle", workspaceId: WORKSPACE_ID });
  const tab = { kind: "changes", workspaceId: WORKSPACE_ID, checkoutId: CHECKOUT.checkoutId };
  sessionStorage.setItem(
    "hercule.side-pane.works",
    JSON.stringify([[WORKSPACE_ID, { open: true, tabs: [tab], shown: tab, maximized: false }]]),
  );
  const api = stubApi(
    buildController(
      { session, subagents: [] },
      {
        "GET /api/v1/provider-accounts": { body: [ACCOUNT_STARTED] },
        "GET /api/v1/runners": { body: { items: [RUNNER_STARTED] } },
        "GET /api/v1/profiles": { body: { items: [PROFILE_STARTED] } },
        "GET /api/v1/workspaces": { body: { items: [WORKSPACE] } },
        "GET /api/v1/resources": { body: { items: [] } },
        "GET /api/v1/projects": { body: { items: [] } },
        "GET /api/v1/sessions": { body: { items: [session] } },
        [`GET /api/v1/workspaces/${WORKSPACE_ID}/changes`]: {
          body: {
            checkoutId: CHECKOUT.checkoutId,
            scope: { kind: "branch" },
            base: null,
            head: "9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d",
            files: FILES,
            additions: FILES.length,
            deletions: 0,
            truncated: false,
            commits: [],
          },
        },
        [`GET /api/v1/workspaces/${WORKSPACE_ID}/file-diff`]: (call) =>
          after(() => buildFileDiffHandler(find)(call)),
        [`POST /api/v1/workspaces/${WORKSPACE_ID}/file-diffs`]: (call) =>
          after(() => buildFileDiffsHandler(find)(call)),
        ...buildReviewCommentHandlers(SESSION_ID, []),
      },
    ),
  );
  const { queryClient } = await renderApp({
    path: `/threads/${SESSION_ID}`,
    api: api.fetch,
    token: "held",
  });
  await screen.findByRole("region", { name: "Changes" });
  await waitFor(() => {
    expect(watched.size).toBe(FILES.length);
  });
  return { calls: api.calls, answerReads, queryClient };
};

it("draws and reads the files on screen and 2 past each edge, and reads 2 after and 1 before", async () => {
  const { calls } = await openChanges();
  showFiles([10, 11]);
  await waitFor(() => {
    expect(readDrawn()).toEqual(pathsOf(span(8, 13)));
  });
  // Before the observer reported, the list started at its top: files 0 to 2, and 3 and 4 ahead.
  expect(listFileDiffReads(calls).toSorted()).toEqual(
    pathsOf([...span(0, 4), ...span(7, 15)]).toSorted(),
  );

  showFiles([30]);
  await waitFor(() => {
    expect(readDrawn()).toEqual(pathsOf(span(28, 32)));
  });
  await waitFor(() => {
    expect(listFileDiffReads(calls)).toContain(pathOf(34));
  });
  expect(listFileDiffReads(calls)).toContain(pathOf(27));
  expect(listFileDiffReads(calls)).not.toContain(pathOf(20));
});

/**
 * Waits until no diff read runs: a read still queued counts as running until
 * it is sent and answered, or dropped.
 */
const waitForReadsToSettle = async (queryClient: QueryClient): Promise<void> => {
  await waitFor(() => {
    expect(queryClient.isFetching()).toBe(0);
  });
};

it("never sends a read still queued when its file leaves the window", async () => {
  const { calls, answerReads, queryClient } = await openChanges({ hold: true });
  await waitFor(() => {
    expect(listFileDiffReads(calls).length).toBeGreaterThan(0);
  });
  // The first reads are out and unanswered, so the reads around file 20 queue behind them.
  showFiles([20]);
  showFiles([35]);
  const sentBeforeAnswers = listFileDiffReads(calls);
  answerReads();
  await waitForReadsToSettle(queryClient);
  const sentAfter = listFileDiffReads(calls).slice(sentBeforeAnswers.length);
  // Only the window around file 35 is read from here on: drawn 33 to 37, ahead 38, 39 and 32.
  expect(sentAfter.length).toBeGreaterThan(0);
  expect(pathsOf(span(32, 39))).toEqual(expect.arrayContaining(sentAfter));
  // And some of the files around 20 were queued and dropped, never sent.
  expect(pathsOf(span(17, 23)).some((path) => !listFileDiffReads(calls).includes(path))).toBe(true);
});

it("sends no read after the tab closes", async () => {
  const { calls, answerReads, queryClient } = await openChanges({ hold: true });
  await waitFor(() => {
    expect(listFileDiffReads(calls).length).toBeGreaterThan(0);
  });
  showFiles([20]);
  await userEvent.click(screen.getByRole("button", { name: /^Close Changes/ }));
  const sentBeforeClosing = listFileDiffReads(calls);
  answerReads();
  await waitForReadsToSettle(queryClient);
  expect(listFileDiffReads(calls)).toEqual(sentBeforeClosing);
});

it("keeps a file with an open comment form drawn when the list scrolls far from it", async () => {
  await openChanges();
  showFiles([0]);
  const first = await waitFor(() => {
    const section = document.querySelector<HTMLElement>(`[data-file-path="${pathOf(0)}"]`)!;
    expect(section.querySelector("[data-stub-diff]")).not.toBeNull();
    return section;
  });
  await userEvent.click(within(first).getByRole("button", { name: "Comment on line 1" }));
  await userEvent.type(within(first).getByRole("textbox"), "Keep the retry limit in one place.");
  showFiles([30]);
  await waitFor(() => {
    expect(readDrawn()).toEqual([pathOf(0), ...pathsOf(span(28, 32))]);
  });
  expect(within(first).getByRole("textbox")).toHaveProperty(
    "value",
    "Keep the retry limit in one place.",
  );
});

it("fades in a diff that arrives on screen once, until its animation ends, and no other", async () => {
  // jsdom runs no animations: the arrival's animation is the one this stand-in says plays.
  let playing = true;
  class StubAnimation {}
  vi.stubGlobal("CSSAnimation", StubAnimation);
  vi.spyOn(Element.prototype, "getAnimations").mockImplementation(function (this: Element) {
    return playing && this.querySelector("[data-diff-arriving]") !== null
      ? [new StubAnimation() as Animation]
      : [];
  });
  const { answerReads } = await openChanges({ hold: true });
  showFiles([0, 1]);
  answerReads();
  const section = (index: number) =>
    document.querySelector<HTMLElement>(`[data-file-path="${pathOf(index)}"]`)!;
  await waitFor(() => {
    expect(readDrawn()).toEqual(pathsOf(span(0, 3)));
  });
  // On screen: files 0 and 1 settle in. Drawn past the edge: files 2 and 3 just show.
  expect(section(0).querySelector("[data-diff-arriving]")).not.toBeNull();
  expect(section(1).querySelector("[data-diff-arriving]")).not.toBeNull();
  expect(section(2).querySelector("[data-diff-arriving]")).toBeNull();
  expect(section(3).querySelector("[data-diff-arriving]")).toBeNull();

  playing = false;
  // jsdom has no AnimationEvent, so React listens for the prefixed name there.
  fireEvent(
    section(0).querySelector("[data-diff-arriving]")!,
    new Event("webkitAnimationEnd", { bubbles: true }),
  );
  expect(section(0).querySelector("[data-diff-arriving]")).toBeNull();

  // Folding and unfolding draws the body anew, which plays nothing again.
  const fold = within(section(0)).getByRole("button", { expanded: true });
  await userEvent.click(fold);
  await userEvent.click(within(section(0)).getByRole("button", { expanded: false }));
  expect(section(0).querySelector("[data-stub-diff]")).not.toBeNull();
  expect(section(0).querySelector("[data-diff-arriving]")).toBeNull();
});

/** Calls the handlers the library calls for a press on `range` in the diff of `path`, and for its release. */
const pressLines = (path: string, range: SelectedLineRange, release = true): void => {
  act(() => {
    library.drawn.get(path)!.options.onLineSelectionStart!(range);
  });
  if (!release) return;
  act(() => {
    library.drawn.get(path)!.options.onLineSelectionEnd!(null);
  });
};

it("keeps a picked line, and its diff in the page, however far the list scrolls, one pick at a time", async () => {
  await openChanges();
  showFiles([0]);
  await waitFor(() => {
    expect(readDrawn()).toEqual(pathsOf(span(0, 2)));
  });
  const mounts = library.mounts.get(pathOf(0));
  // A press scrolled away from before its release.
  pressLines(pathOf(0), LINE_1, false);
  showFiles([30]);
  await waitFor(() => {
    expect(readDrawn()).toEqual([pathOf(0), ...pathsOf(span(28, 32))]);
  });
  act(() => {
    library.drawn.get(pathOf(0))!.options.onLineSelectionEnd!(null);
  });
  expect(library.drawn.get(pathOf(0))!.selectedLines).toEqual(LINE_1);
  // Back again, the very diff the line was picked in extends it on a shift-click.
  showFiles([0]);
  expect(library.mounts.get(pathOf(0))).toBe(mounts);
  pressLines(pathOf(0), { start: 1, end: 2, side: "additions", endSide: "additions" });
  const first = document.querySelector<HTMLElement>(`[data-file-path="${pathOf(0)}"]`)!;
  expect(within(first).getByRole("textbox")).toBeDefined();
  // A pick in another file drops the one before, whose diff the list then lets go.
  await userEvent.click(within(first).getByRole("button", { name: "Cancel" }));
  // The focus Cancel held leaves with it, unannounced, so the list keeps its file until it moves.
  await userEvent.click(screen.getByRole("region", { name: "Changed files' diffs" }));
  pressLines(pathOf(1), LINE_1);
  showFiles([30]);
  await waitFor(() => {
    expect(readDrawn()).toEqual([pathOf(1), ...pathsOf(span(28, 32))]);
  });
  pressLines(pathOf(30), LINE_1);
  await waitFor(() => {
    expect(readDrawn()).toEqual(pathsOf(span(28, 32)));
  });
  expect(library.drawn.get(pathOf(30))!.selectedLines).toEqual(LINE_1);
});

it("never sends a failed read again as its file leaves and comes back, and reads it again once after Refresh", async () => {
  const failing = new Set([pathOf(0)]);
  const { calls, queryClient } = await openChanges({ failing });
  const first = () => document.querySelector<HTMLElement>(`[data-file-path="${pathOf(0)}"]`)!;
  const readsOfFirst = () => listFileDiffReads(calls).filter((path) => path === pathOf(0)).length;
  showFiles([0]);
  await within(first()).findByText(/It did not change in this scope/);
  expect(readsOfFirst()).toBe(1);
  // Out of the drawn window and the read-ahead, then back, twice.
  for (let round = 0; round < 2; round++) {
    showFiles([30]);
    await waitForReadsToSettle(queryClient);
    showFiles([0]);
    await waitForReadsToSettle(queryClient);
  }
  expect(readsOfFirst()).toBe(1);
  expect(within(first()).getByText(/It did not change in this scope/)).toBeDefined();
  // The file heals; the list Refresh reads is newer than the failure, which reads it once more.
  failing.clear();
  await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() => {
    expect(first().querySelector("[data-stub-diff]")).not.toBeNull();
  });
  expect(readsOfFirst()).toBe(2);
});
