/**
 * Tests the artifact a reply shows: its frame gets the theme and the page
 * when it is ready, and what the page posts reaches the thread only from the
 * frame's own window, during user activation with the focus in the frame, for
 * a revision that takes input.
 */
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { formatArtifactFixRequest } from "@hercule/client-core/artifacts";
import type { ArtifactWithRevision } from "@hercule/contract";
import {
  buildErrorBody,
  stubIntersectionObserver,
  stubResizeObserver,
  THREAD_FIXTURES,
  type Answer,
} from "../../app/testing";
import { Markdown } from "../session/markdown";
import { renderThreadPart } from "../thread/testing";
import { ArtifactHostContext } from "./artifact-host";

const THREAD = THREAD_FIXTURES.finished;
const ARTIFACT_ID = "019b0a4e-7c3d-7a11-8f00-3c2b1a0000a1";
const AT = "2026-12-10T09:00:00.000Z";
const SUMMARY = {
  revision: 2,
  title: "Commits per week",
  takesInput: true,
  hasData: true,
  at: AT,
  actor: `session:${THREAD.session.id}`,
} as const;
const ARTIFACT: ArtifactWithRevision = {
  id: ARTIFACT_ID,
  sessionId: THREAD.session.id,
  kind: "html",
  createdAt: AT,
  createdBy: `session:${THREAD.session.id}`,
  revisions: [SUMMARY],
  revision: { ...SUMMARY, html: "<p>chart</p>", data: { weeks: [3, 5] } },
};
const OTHER_THREAD_ID = THREAD_FIXTURES.waiting.session.id;
const INPUT = `POST /api/v1/sessions/${THREAD.session.id}/input`;

const SENT: Answer = {
  body: { inputId: "01a06d02-7700-7000-8000-000000000099", result: "opened" },
};

/**
 * Renders a reply that shows `artifact`, whose thread answers its input with
 * `input`. `text` is the reply, which refers to the artifact.
 */
const renderBlock = (
  artifact: ArtifactWithRevision,
  input = SENT,
  text = `Here it is:\n\n![Chart](artifact:${ARTIFACT_ID}@2)`,
) =>
  renderThreadPart(
    ({ sessionId }) => (
      <ArtifactHostContext value={{ sessionId, openInPane: () => {} }}>
        <Markdown text={text} />
      </ArtifactHostContext>
    ),
    {
      thread: THREAD,
      handlers: {
        [`GET /api/v1/artifacts/${ARTIFACT_ID}`]: () => ({ body: artifact }),
        [INPUT]: input,
      },
    },
  );

/** Posts `data` to the app as if from `source`, while the user is or is not clicking. */
const postFrom = (source: Window, data: unknown, active: boolean): void => {
  vi.stubGlobal("navigator", { ...navigator, userActivation: { isActive: active } });
  act(() => {
    window.dispatchEvent(new MessageEvent("message", { source, data }));
  });
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("ArtifactBlock", () => {
  it("draws the page in the sandboxed frame and sends only what the user caused, from the frame's own window", async () => {
    stubIntersectionObserver();
    stubResizeObserver();
    const { calls } = await renderBlock(ARTIFACT);

    expect(screen.getByText("Here it is:")).toBeTruthy();
    const iframe = (await screen.findByTitle("Commits per week")) as HTMLIFrameElement;
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframe.src).toBe("http://controller.test/artifact-frame/");
    expect(screen.getByText("can send to this thread")).toBeTruthy();

    const frame = iframe.contentWindow!;
    const posted = vi.spyOn(frame, "postMessage");
    postFrom(frame, { type: "ready" }, false);
    expect(posted.mock.calls.map(([message]) => (message as { type: string }).type)).toEqual([
      "theme",
      "render",
    ]);
    expect(posted.mock.calls[1]![0]).toEqual({
      type: "render",
      html: "<p>chart</p>",
      data: { weeks: [3, 5] },
      input: true,
    });

    postFrom(frame, { type: "height", height: 240 }, false);
    expect(iframe.parentElement!.style.height).toBe("240px");

    // Not the frame's window, no click, or a click elsewhere in the app, such as the one that
    // opened the thread: nothing reaches the thread.
    postFrom(frame, { type: "send", text: "at load" }, true);
    act(() => {
      iframe.focus();
    });
    postFrom(window, { type: "send", text: "forged" }, true);
    postFrom(frame, { type: "send", text: "unasked" }, false);
    postFrom(frame, { type: "send", text: "Show March" }, true);
    await waitFor(() => {
      expect(calls.filter((call) => `${call.method} ${call.path}` === INPUT)).toHaveLength(1);
    });
    expect(calls.find((call) => `${call.method} ${call.path}` === INPUT)!.body).toEqual({
      text: "Show March",
      context: [{ kind: "artifact", artifactId: ARTIFACT_ID, revision: 2 }],
    });

    // The page's error, with a button that sends it to the agent.
    postFrom(frame, { type: "error", message: "data.weeks is undefined" }, false);
    expect(screen.getByRole("alert").textContent).toContain("data.weeks is undefined");
    fireEvent.click(screen.getByRole("button", { name: "Ask agent to fix" }));
    await waitFor(() => {
      expect(calls.filter((call) => `${call.method} ${call.path}` === INPUT)).toHaveLength(2);
    });
    expect(calls.filter((call) => `${call.method} ${call.path}` === INPUT)[1]!.body).toEqual({
      text: formatArtifactFixRequest({
        artifactId: ARTIFACT_ID,
        revision: 2,
        title: "Commits per week",
        error: "data.weeks is undefined",
      }),
    });
  });

  it("draws the page in a loose task item's first line, between its text, beside the item's named box", async () => {
    stubIntersectionObserver();
    stubResizeObserver();
    await renderBlock(
      ARTIFACT,
      SENT,
      `- [ ] Check the chart: ![Chart](artifact:${ARTIFACT_ID}@2) then reply\n\n- [x] Ship it`,
    );

    expect(await screen.findByTitle("Commits per week")).toBeTruthy();
    expect(screen.getByText("Check the chart:")).toBeTruthy();
    expect(screen.getByText("then reply")).toBeTruthy();
    const box = screen.getByRole("checkbox", { name: "Check the chart: Chart then reply" });
    expect([box.matches(":disabled"), box.matches(":checked")]).toEqual([true, false]);
  });

  it("stops the page while the reply is scrolled out of view, and draws it again when it is back", async () => {
    const setOnScreen = stubIntersectionObserver();
    stubResizeObserver();
    await renderBlock(ARTIFACT);
    const box = (await screen.findByTitle("Commits per week")).parentElement!;

    setOnScreen(box, false);
    expect(screen.queryByTitle("Commits per week")).toBeNull();
    expect(box.isConnected).toBe(true);
    setOnScreen(box, true);
    expect(screen.getByTitle("Commits per week")).toBeTruthy();
  });

  it("draws the page again, without input, when the thread it is shown in no longer owns it", async () => {
    stubIntersectionObserver();
    stubResizeObserver();
    // The artifact stays on screen while the host moves to another thread, as a side pane does.
    function MovingHost({ sessionId }: { readonly sessionId: string }) {
      const [hostId, setHostId] = useState(sessionId);
      return (
        <>
          <button type="button" onClick={() => setHostId(OTHER_THREAD_ID)}>
            Move
          </button>
          <ArtifactHostContext value={{ sessionId: hostId, openInPane: () => {} }}>
            <Markdown text={`![Chart](artifact:${ARTIFACT_ID}@2)`} />
          </ArtifactHostContext>
        </>
      );
    }
    await renderThreadPart(MovingHost, {
      thread: THREAD,
      handlers: { [`GET /api/v1/artifacts/${ARTIFACT_ID}`]: () => ({ body: ARTIFACT }) },
    });
    const first = (await screen.findByTitle("Commits per week")) as HTMLIFrameElement;
    expect(screen.getByText("can send to this thread")).toBeTruthy();
    postFrom(first.contentWindow!, { type: "error", message: "boom" }, false);
    expect(screen.getByRole("alert")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Move" }));
    const second = screen.getByTitle("Commits per week") as HTMLIFrameElement;
    expect(second).not.toBe(first);
    expect(screen.queryByText("can send to this thread")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    const posted = vi.spyOn(second.contentWindow!, "postMessage");
    postFrom(second.contentWindow!, { type: "ready" }, false);
    expect(posted.mock.calls[1]![0]).toMatchObject({ type: "render", input: false });
  });

  it("does not send for a revision that takes no input, and says so when the fix request fails", async () => {
    stubIntersectionObserver();
    stubResizeObserver();
    const { calls } = await renderBlock(
      { ...ARTIFACT, revision: { ...ARTIFACT.revision, takesInput: false } },
      { status: 404, body: buildErrorBody("not_found", "no such session") },
    );
    const iframe = (await screen.findByTitle("Commits per week")) as HTMLIFrameElement;
    expect(screen.queryByText("can send to this thread")).toBeNull();
    act(() => {
      iframe.focus();
    });
    postFrom(iframe.contentWindow!, { type: "send", text: "Show March" }, true);
    // A send the app does make, so the refused one has had every chance to arrive.
    postFrom(iframe.contentWindow!, { type: "error", message: "boom" }, false);
    fireEvent.click(screen.getByRole("button", { name: "Ask agent to fix" }));
    const inputs = await waitFor(() => {
      const sent = calls.filter((call) => `${call.method} ${call.path}` === INPUT);
      expect(sent).toHaveLength(1);
      return sent;
    });
    expect((inputs[0]!.body as { text: string }).text).toContain("boom");
    expect((await screen.findByText(/Could not send to the thread/)).textContent).toContain(
      "no such session",
    );
  });
});
