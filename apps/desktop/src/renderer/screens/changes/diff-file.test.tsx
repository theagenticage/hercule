/**
 * Tests when `DiffFile` lets the diff settle in (changes.css): only the first
 * diff to arrive while the file is drawn and on screen. The card is replaced
 * by a stand-in that shows what `DiffFile` hands it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ChangedFile, FileDiff } from "@hercule/contract";
import { workspaceFileDiffQuery } from "./changes-queries";
import { DiffFile } from "./diff-file";

const read = vi.hoisted(() => ({ diff: vi.fn() }));

vi.mock("@tanstack/react-router", () => ({
  useRouteContext: () => ({
    controller: { client: { workspace: { readFileDiff: read.diff } } },
  }),
}));

vi.mock("./diff-file-card", () => ({
  estimateDiffRows: () => 1,
  DiffFileCard: ({
    sectionRef,
    arriving,
    diff,
    open,
  }: {
    readonly sectionRef: React.Ref<HTMLElement>;
    readonly arriving: boolean;
    readonly diff: FileDiff | undefined;
    readonly open: boolean;
  }) => (
    <section ref={sectionRef}>
      <button type="button">fold</button>
      {open && diff !== undefined ? (
        <div data-testid="body" data-arriving={arriving ? "" : undefined}>
          {diff.patch}
        </div>
      ) : null}
    </section>
  ),
}));

afterEach(() => {
  vi.restoreAllMocks();
  read.diff.mockReset();
});

const FILE = {
  path: "a.ts",
  revision: "r1",
  binary: false,
  status: "modified",
} as unknown as ChangedFile;

const diffOf = (patch: string): FileDiff => ({ ...FILE, patch }) as unknown as FileDiff;

/** Gives every element a 100px box at `top`, as jsdom lays out nothing. */
const placeAt = (top: number): void => {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
    () => ({ top, bottom: top + 100, left: 0, right: 0, width: 0, height: 100 }) as DOMRect,
  );
};

const fileElement = (client: QueryClient, unfolded = true) => (
  <QueryClientProvider client={client}>
    <DiffFile
      workspaceId="w"
      checkoutId="c"
      scope={undefined}
      file={FILE}
      listReadAt={1}
      foldOverride={unfolded}
      look={{} as never}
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

const drawFile = (client: QueryClient) => render(fileElement(client));

describe("DiffFile arrival", () => {
  it("marks a diff that arrives after mount, on screen", async () => {
    placeAt(0);
    read.diff.mockResolvedValue(diffOf("first"));
    drawFile(new QueryClient());
    expect((await screen.findByTestId("body")).dataset.arriving).toBe("");
  });

  it("does not mark a diff that arrives below the scroller's view", async () => {
    // The root element is the view, 100px tall at 0; the file lies far below it.
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      const top = this.tagName === "HTML" ? 0 : 5000;
      return { top, bottom: top + 100 } as DOMRect;
    });
    read.diff.mockResolvedValue(diffOf("first"));
    drawFile(new QueryClient());
    expect((await screen.findByTestId("body")).dataset.arriving).toBeUndefined();
  });

  it("does not mark a diff held at mount", () => {
    placeAt(0);
    const client = new QueryClient();
    client.setQueryData(
      workspaceFileDiffQuery(undefined as never, "w", "c", undefined, "a.ts").queryKey,
      {
        ...diffOf("held"),
        requestedAt: 2,
      },
    );
    drawFile(client);
    expect(screen.queryByTestId("body")?.dataset.arriving).toBeUndefined();
  });

  it("does not play again when the file is folded and unfolded", async () => {
    placeAt(0);
    read.diff.mockResolvedValue(diffOf("first"));
    const client = new QueryClient();
    const { rerender } = drawFile(client);
    expect((await screen.findByTestId("body")).dataset.arriving).toBe("");
    rerender(fileElement(client, false));
    expect(screen.queryByTestId("body")).toBeNull();
    rerender(fileElement(client, true));
    expect((await screen.findByTestId("body")).dataset.arriving).toBeUndefined();
  });
});
