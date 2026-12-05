/**
 * Tests when `DiffFile` lets the diff settle in (changes.css): only the first
 * diff to arrive while the file is on screen and Reduce motion is off, and
 * only until its animation ends. It draws the real `DiffFileCard`; only the
 * diff library's adapter is replaced, as in the other Changes tests, because
 * jsdom has no shadow root for the library to fill.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ChangedFile, FileDiff } from "@hercule/contract";
import { stubCssAnimations } from "../../app/testing";
import { workspaceFileDiffQuery } from "./changes-queries";
import { DiffFile } from "./diff-file";

const read = vi.hoisted(() => ({ diff: vi.fn() }));

// The test helpers import the app's router, so only the one hook the file reads from it is replaced.
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useRouteContext: () => ({
    controller: { client: { workspace: { readFileDiff: read.diff } } },
  }),
}));

vi.mock("./diff-view", () => ({
  preloadDiffHighlighter: () => Promise.resolve(),
  DiffView: () => <div data-testid="diff" />,
}));

const FILE: ChangedFile = {
  path: "a.ts",
  previousPath: null,
  change: "modified",
  additions: 1,
  deletions: 1,
  binary: false,
  revision: "r1",
};

const PATCH = "--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n";

const buildDiff = (): FileDiff => ({ ...FILE, patch: PATCH, truncated: false }) as FileDiff;

/** Makes the media query for Reduce motion match, or not, for the next renders. */
const setMotionReduced = (reduced: boolean): void => {
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query) => ({ matches: reduced && query.includes("reduce"), media: query }) as MediaQueryList,
  );
};

let setAnimationPlaying: (isPlaying: boolean) => void;

beforeEach(() => {
  setAnimationPlaying = stubCssAnimations();
  // The body's animation is playing, as the stylesheet makes it, from its first frame.
  setAnimationPlaying(true);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  read.diff.mockReset();
});

const buildElement = (client: QueryClient, { onScreen = true, unfolded = true } = {}) => (
  <QueryClientProvider client={client}>
    <DiffFile
      workspaceId="w"
      checkoutId="c"
      scope={undefined}
      file={FILE}
      listReadAt={1}
      onScreen={onScreen}
      foldOverride={unfolded}
      look={{ layout: "stacked", wrap: true }}
      takeFocus={false}
      isViewedAt={() => false}
      onSetOpen={() => undefined}
      onToggleViewed={() => undefined}
      onFocusTaken={() => undefined}
      sessionId="s"
      comments={[]}
      canComment={false}
      focusCommentId={undefined}
      onCommentFocused={() => undefined}
      threads={[]}
      openThreads={0}
    />
  </QueryClientProvider>
);

const findArrivingBody = (container: HTMLElement): HTMLElement | null =>
  container.querySelector<HTMLElement>(".changes-file-body[data-arriving]");

describe("DiffFile arrival", () => {
  it("marks a diff that arrives on screen, and clears the mark when its animation ends", async () => {
    read.diff.mockResolvedValue(buildDiff());
    const { container } = render(buildElement(new QueryClient()));
    await screen.findByTestId("diff");
    const body = findArrivingBody(container)!;
    expect(body).not.toBeNull();
    setAnimationPlaying(false);
    fireEvent.animationEnd(body);
    expect(findArrivingBody(container)).toBeNull();
  });

  it("keeps the mark while another animation in the file is still playing", async () => {
    read.diff.mockResolvedValue(buildDiff());
    const { container } = render(buildElement(new QueryClient()));
    await screen.findByTestId("diff");
    fireEvent.animationEnd(findArrivingBody(container)!);
    expect(findArrivingBody(container)).not.toBeNull();
  });

  it("clears the mark at once when the body starts no animation", async () => {
    setAnimationPlaying(false);
    read.diff.mockResolvedValue(buildDiff());
    const { container } = render(buildElement(new QueryClient()));
    await screen.findByTestId("diff");
    expect(findArrivingBody(container)).toBeNull();
  });

  it("does not mark a diff that arrives off screen, nor when it scrolls in later", async () => {
    read.diff.mockResolvedValue(buildDiff());
    const client = new QueryClient();
    const { container, rerender } = render(buildElement(client, { onScreen: false }));
    await screen.findByTestId("diff");
    expect(findArrivingBody(container)).toBeNull();
    rerender(buildElement(client, { onScreen: true }));
    expect(findArrivingBody(container)).toBeNull();
  });

  it("does not mark a diff held at mount", () => {
    const client = new QueryClient();
    client.setQueryData(
      workspaceFileDiffQuery(undefined as never, "w", "c", undefined, "a.ts").queryKey,
      {
        ...buildDiff(),
        requestedAt: 2,
      },
    );
    const { container } = render(buildElement(client));
    expect(screen.getByTestId("diff")).toBeTruthy();
    expect(findArrivingBody(container)).toBeNull();
  });

  it("does not mark an arrival while Reduce motion is on, nor play it when motion is turned on", async () => {
    setMotionReduced(true);
    read.diff.mockResolvedValue(buildDiff());
    const client = new QueryClient();
    const { container, rerender } = render(buildElement(client));
    await screen.findByTestId("diff");
    expect(findArrivingBody(container)).toBeNull();
    setMotionReduced(false);
    rerender(buildElement(client));
    expect(findArrivingBody(container)).toBeNull();
  });

  it("does not play again when the file is folded and unfolded", async () => {
    read.diff.mockResolvedValue(buildDiff());
    const client = new QueryClient();
    const { container, rerender } = render(buildElement(client));
    await screen.findByTestId("diff");
    expect(findArrivingBody(container)).not.toBeNull();
    rerender(buildElement(client, { unfolded: false }));
    expect(container.querySelector(".changes-file-body")).toBeNull();
    rerender(buildElement(client, { unfolded: true }));
    expect(screen.getByTestId("diff")).toBeTruthy();
    expect(findArrivingBody(container)).toBeNull();
  });
});
