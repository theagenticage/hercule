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

const buildClient = (): QueryClient =>
  new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });

describe("DiffFile arrival", () => {
  it("marks an on-screen arriving diff until its last animation ends, and does not replay on fold/unfold", async () => {
    read.diff.mockResolvedValue(buildDiff());
    const client = buildClient();
    const { container, rerender } = render(buildElement(client));
    await screen.findByTestId("diff");
    const body = findArrivingBody(container)!;
    expect(body).not.toBeNull();

    // Still marked while another animation is playing; clears once none plays.
    fireEvent.animationEnd(body);
    expect(findArrivingBody(container)).not.toBeNull();
    setAnimationPlaying(false);
    fireEvent.animationEnd(body);
    expect(findArrivingBody(container)).toBeNull();

    // Fold and unfold does not replay arrival.
    setAnimationPlaying(true);
    rerender(buildElement(client, { unfolded: false }));
    rerender(buildElement(client, { unfolded: true }));
    expect(screen.getByTestId("diff")).toBeTruthy();
    expect(findArrivingBody(container)).toBeNull();
  });

  it("skips arrival when no animation plays, off-screen, cached at mount, or under Reduce motion", async () => {
    read.diff.mockResolvedValue(buildDiff());

    // No animation playing.
    setAnimationPlaying(false);
    const noAnim = render(buildElement(buildClient()));
    await screen.findByTestId("diff");
    expect(findArrivingBody(noAnim.container)).toBeNull();
    noAnim.unmount();

    // Off-screen at arrival, then scrolled in.
    setAnimationPlaying(true);
    const offClient = buildClient();
    const offScreen = render(buildElement(offClient, { onScreen: false }));
    await screen.findByTestId("diff");
    expect(findArrivingBody(offScreen.container)).toBeNull();
    offScreen.rerender(buildElement(offClient, { onScreen: true }));
    expect(findArrivingBody(offScreen.container)).toBeNull();
    offScreen.unmount();

    // Cached at mount.
    const cachedClient = buildClient();
    cachedClient.setQueryData(
      workspaceFileDiffQuery(undefined as never, "w", "c", undefined, "a.ts", "drawn").queryKey,
      { ...buildDiff(), requestedAt: 2 },
    );
    const cached = render(buildElement(cachedClient));
    expect(findArrivingBody(cached.container)).toBeNull();
    cached.unmount();

    // Reduce motion on, then turned off.
    setMotionReduced(true);
    const reducedClient = buildClient();
    const reduced = render(buildElement(reducedClient));
    await screen.findByTestId("diff");
    expect(findArrivingBody(reduced.container)).toBeNull();
    setMotionReduced(false);
    reduced.rerender(buildElement(reducedClient));
    expect(findArrivingBody(reduced.container)).toBeNull();
  });
});
