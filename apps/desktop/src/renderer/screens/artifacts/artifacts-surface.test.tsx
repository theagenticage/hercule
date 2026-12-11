/**
 * Tests the side pane's Artifacts surface: it shows the thread's newest
 * artifact at its newest revision, its picker lists the newest read's
 * revisions and reads a picked one, and its browser finds an artifact of
 * another thread of the workspace by title.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type {
  ArtifactRevisionSummary,
  ArtifactSummary,
  ArtifactWithRevision,
} from "@hercule/contract";
import { FIXTURE_THREAD_IDS } from "../../app/fake-controller";
import {
  buildErrorBody,
  stubIntersectionObserver,
  stubResizeObserver,
  THREAD_FIXTURES,
} from "../../app/testing";
import { renderThreadPart } from "../thread/testing";
import { ArtifactsSurface } from "./artifacts-surface";

const THREAD = THREAD_FIXTURES.finished;
const SESSION_ID = THREAD.session.id;
const CHART_ID = "019b0a4e-7c3d-7a11-8f00-3c2b1a0000a1";
const OTHER_ID = "019b0a4e-7c3d-7a11-8f00-3c2b1a0000a2";
const AT = "2026-12-10T09:00:00.000Z";

const buildRevision = (
  revision: number,
  title: string,
  note?: string,
): ArtifactRevisionSummary => ({
  revision,
  title,
  takesInput: false,
  ...(note === undefined ? {} : { note }),
  hasData: false,
  at: AT,
  actor: `session:${SESSION_ID}`,
});

const buildArtifact = (
  id: string,
  sessionId: string,
  revisions: readonly ArtifactRevisionSummary[],
  html: string,
): ArtifactWithRevision => ({
  id,
  sessionId,
  kind: "html",
  createdAt: AT,
  createdBy: `session:${sessionId}`,
  revisions,
  revision: { ...revisions[0]!, html, data: null },
});

const NEWEST = buildArtifact(
  CHART_ID,
  SESSION_ID,
  [buildRevision(2, "Commits per week", "Weeks 34-49"), buildRevision(1, "Commits per week")],
  "<p>two</p>",
);
// A revision read before the newest was put lists only the revisions there were then.
const FIRST = buildArtifact(
  CHART_ID,
  SESSION_ID,
  [buildRevision(1, "Commits per week")],
  "<p>one</p>",
);
const OTHER = buildArtifact(
  OTHER_ID,
  FIXTURE_THREAD_IDS.backupsKey,
  [buildRevision(1, "Migration progress")],
  "<p>other</p>",
);

const summarize = ({
  id,
  sessionId,
  kind,
  createdAt,
  createdBy,
  revisions,
}: ArtifactWithRevision): ArtifactSummary => ({
  id,
  sessionId,
  kind,
  createdAt,
  createdBy,
  newest: revisions[0]!,
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ArtifactsSurface", () => {
  it("shows the newest revision, picks an older one from the newest read's list, and finds another thread's artifact", async () => {
    stubIntersectionObserver();
    stubResizeObserver();
    const onShow = vi.fn();
    const { calls } = await renderThreadPart(
      ({ sessionId }) => (
        <ArtifactsSurface sessionId={sessionId} artifactId={undefined} onShow={onShow} />
      ),
      {
        thread: THREAD,
        handlers: {
          "GET /api/v1/artifacts": (call) => ({
            body: {
              items: call.search.includes("sessionId")
                ? [summarize(NEWEST)]
                : [summarize(NEWEST), summarize(OTHER)],
            },
          }),
          [`GET /api/v1/artifacts/${CHART_ID}`]: (call) => ({
            body: call.search.includes("revision=1") ? FIRST : NEWEST,
          }),
        },
      },
    );

    const picker = (await screen.findByRole("combobox", { name: "Revision" })) as HTMLSelectElement;
    expect(picker.value).toBe("2");
    fireEvent.change(picker, { target: { value: "1" } });
    await waitFor(() => {
      expect(
        calls.some(
          (call) =>
            call.path === `/api/v1/artifacts/${CHART_ID}` && call.search.includes("revision=1"),
        ),
      ).toBe(true);
    });
    const shownPicker = (await screen.findByDisplayValue(/^Revision 1/)) as HTMLSelectElement;
    expect(
      within(shownPicker)
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["Revision 2 · Weeks 34-49", "Revision 1"]);

    // Back on revision 2, read already, its page fails. Revision 1, read already too, is drawn
    // in a frame of its own, without that error.
    fireEvent.change(shownPicker, { target: { value: "2" } });
    const newestFrame = (await screen.findByTitle("Commits per week")) as HTMLIFrameElement;
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: newestFrame.contentWindow,
          data: { type: "error", message: "boom" },
        }),
      );
    });
    expect(screen.getByRole("alert").textContent).toContain("boom");
    fireEvent.change(shownPicker, { target: { value: "1" } });
    const firstFrame = (await screen.findByTitle("Commits per week")) as HTMLIFrameElement;
    expect(firstFrame).not.toBe(newestFrame);
    expect(screen.queryByRole("alert")).toBeNull();
    const posted = vi.spyOn(firstFrame.contentWindow!, "postMessage");
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", { source: firstFrame.contentWindow, data: { type: "ready" } }),
      );
    });
    expect(posted.mock.calls[1]![0]).toMatchObject({ type: "render", html: "<p>one</p>" });

    fireEvent.click(screen.getByRole("button", { name: /Commits per week/ }));
    fireEvent.change(screen.getByRole("searchbox", { name: "Find an artifact" }), {
      target: { value: "migration" },
    });
    expect(screen.queryByRole("region", { name: "This thread" })).toBeNull();
    const others = screen.getByRole("region", { name: "Other threads in this workspace" });
    fireEvent.click(within(others).getByRole("button", { name: /Migration progress/ }));
    expect(onShow).toHaveBeenCalledWith(OTHER_ID);
  });

  it("says why when the artifacts cannot be listed, rather than that there are none", async () => {
    await renderThreadPart(
      ({ sessionId }) => (
        <ArtifactsSurface sessionId={sessionId} artifactId={undefined} onShow={() => {}} />
      ),
      {
        thread: THREAD,
        handlers: {
          "GET /api/v1/artifacts": {
            status: 404,
            body: buildErrorBody("not_found", "no such session"),
          },
        },
      },
    );
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Could not read the artifacts: no such session",
    );
    expect(screen.queryByText("No artifacts yet")).toBeNull();
  });
});
