/**
 * Tests an artifact in the thread's side pane as the app mounts it: the pane
 * shows it in the thread it sits beside, so a page the thread put may send
 * there and its error can be sent to the agent.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, renderHook, screen, within } from "@testing-library/react";
import { ARTIFACTS_TAB, openSidePaneTab, resolveWorkKey } from "@hercule/client-core";
import type { ArtifactWithRevision } from "@hercule/contract";
import {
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
  stubResizeObserver,
  THREAD_FIXTURES,
} from "../../../../../app/testing";
import {
  forgetSidePaneLayouts,
  showPaneArtifact,
  useSidePaneLayout,
} from "../../../../../screens/side-pane/use-side-pane";

const THREAD = THREAD_FIXTURES.finished;
const SESSION_ID = THREAD.session.id;
const WORK_KEY = resolveWorkKey(THREAD.session);
const ARTIFACT_ID = "019b0a4e-7c3d-7a11-8f00-3c2b1a0000a1";
const REVISION = {
  revision: 1,
  title: "Commits per week",
  takesInput: true,
  hasData: false,
  at: "2026-12-10T09:00:00.000Z",
  actor: `session:${SESSION_ID}`,
} as const;
const ARTIFACT: ArtifactWithRevision = {
  id: ARTIFACT_ID,
  sessionId: SESSION_ID,
  kind: "html",
  createdAt: REVISION.at,
  createdBy: `session:${SESSION_ID}`,
  revisions: [REVISION],
  revision: { ...REVISION, html: "<p>chart</p>", data: null },
};

afterEach(() => {
  forgetSidePaneLayouts();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("an artifact in the thread's side pane", () => {
  it("is shown in the thread beside it: it may send there, and its error goes to the agent", async () => {
    stubElementSize(800, 800);
    stubIntersectionObserver();
    stubResizeObserver();
    const calls = stubApi({
      ...buildSidebarHandlers({ ...SIDEBAR_FIXTURE, accounts: [FIXTURE_ACCOUNT] }),
      ...buildThreadHandlers(THREAD),
      [`GET /api/v1/artifacts/${ARTIFACT_ID}`]: { body: ARTIFACT },
      "GET /api/v1/artifacts": {
        body: {
          items: [
            {
              id: ARTIFACT_ID,
              sessionId: SESSION_ID,
              kind: "html",
              createdAt: REVISION.at,
              createdBy: ARTIFACT.createdBy,
              newest: REVISION,
            },
          ],
        },
      },
      [`POST /api/v1/sessions/${SESSION_ID}/input`]: {
        body: { inputId: "01a06d02-7700-7000-8000-000000000099", result: "opened" },
      },
    });
    await renderApp(createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" }), {
      path: `/threads/${SESSION_ID}`,
    });
    await screen.findByRole("textbox");
    const { result } = renderHook(() => useSidePaneLayout(WORK_KEY));
    act(() => {
      showPaneArtifact(WORK_KEY, ARTIFACT_ID);
      result.current.changeLayout((current) => openSidePaneTab(current, ARTIFACTS_TAB));
    });

    const pane = await screen.findByRole("complementary", { name: "Side pane" });
    const frame = (await within(pane).findByTitle("Commits per week")) as HTMLIFrameElement;
    expect(within(pane).getByText("can send to this thread")).toBeTruthy();
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          source: frame.contentWindow,
          data: { type: "error", message: "boom" },
        }),
      );
    });
    fireEvent.click(within(pane).getByRole("button", { name: "Ask agent to fix" }));
    await vi.waitFor(() => {
      expect(calls.some((call) => call.path === `/api/v1/sessions/${SESSION_ID}/input`)).toBe(true);
    });
  });
});
