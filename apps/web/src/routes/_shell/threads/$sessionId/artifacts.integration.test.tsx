/**
 * Tests the artifacts a thread shows (spec 14 §Artifacts) against a stubbed
 * controller: the block inside an answer and its frame, the gate on what a
 * frame sends and opens, the "From" mark on a message a page sent, and the
 * Artifacts surface with its browser.
 *
 * jsdom loads nothing into a frame, so a test plays the page: it posts from
 * the frame's window as the runtime would, and reads what the app posted
 * into it. jsdom has no user activation, so a test sets it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type {
  ArtifactSummary,
  ArtifactWithRevision,
  Session,
  TranscriptRow,
} from "@hercule/contract";
import { formatArtifactFixRequest } from "@hercule/client-core/artifacts";
import { formatArtifactContext } from "@hercule/contract";
import {
  buildErrorBody,
  renderApp,
  stubApi,
  type Call,
  type Handler,
} from "../../../../app/testing";
import { SESSION_ID, buildController, buildSession } from "./-fixtures";

const ARTIFACT_ID = "01a26300-0000-7000-8000-00000000a001";
const OTHER_ARTIFACT_ID = "01a26300-0000-7000-8000-00000000a002";
const OTHER_SESSION_ID = "01a06d02-b100-7000-8000-000000000002";
const WORKSPACE_ID = "01a06d02-7200-7000-8000-000000000002";
const AT = "2026-09-08T10:00:00.000Z";
/** Where the side pane keeps the artifact each work shows. */
const SHOWN_KEY = "hercule.side-pane.artifacts";

/** Builds revision `revision` of an artifact of `SESSION_ID`, whose page does not take input. */
const buildArtifact = (over: {
  readonly id?: string;
  readonly sessionId?: string;
  readonly title?: string;
  readonly revision?: number;
  readonly takesInput?: boolean;
}): ArtifactWithRevision => {
  const { id = ARTIFACT_ID, sessionId = SESSION_ID, title = "Pick a layout" } = over;
  const { revision = 1, takesInput = false } = over;
  const summary = { title, takesInput, hasData: true, at: AT, actor: `session:${sessionId}` };
  return {
    id,
    sessionId,
    kind: "html",
    createdAt: AT,
    createdBy: `session:${sessionId}`,
    revisions: Array.from({ length: revision }, (_, index) => ({
      ...summary,
      revision: revision - index,
    })),
    revision: { ...summary, revision, html: `<p>${title}</p>`, data: { rows: [1, 2] } },
  };
};

/** Returns the listing row of `artifact`. */
const summarize = (artifact: ArtifactWithRevision): ArtifactSummary => ({
  id: artifact.id,
  sessionId: artifact.sessionId,
  kind: artifact.kind,
  createdAt: artifact.createdAt,
  createdBy: artifact.createdBy,
  newest: artifact.revisions[0]!,
});

/**
 * Builds the routes that read `artifacts`: each by id, its newest or the
 * revision asked for (`buildArtifact` with that revision), and the listings
 * of `SESSION_ID` and of its workspace. They answer from the array at the
 * time of the read, so a test can put a revision by replacing an artifact.
 */
const buildArtifactRoutes = (
  artifacts: readonly ArtifactWithRevision[],
): Readonly<Record<string, Handler>> => ({
  ...Object.fromEntries(
    artifacts.map(({ id }, index): [string, Handler] => [
      `GET /api/v1/artifacts/${id}`,
      (call) => {
        const artifact = artifacts[index]!;
        const asked = new URLSearchParams(call.search).get("revision");
        if (asked === null) return { body: artifact };
        return {
          body: {
            ...buildArtifact({ ...artifact, ...artifact.revision, revision: Number(asked) }),
            revisions: artifact.revisions,
          },
        };
      },
    ]),
  ),
  "GET /api/v1/artifacts": (call) => {
    const query = new URLSearchParams(call.search);
    const rows = artifacts
      .filter((artifact) =>
        query.has("sessionId") ? artifact.sessionId === query.get("sessionId") : true,
      )
      .map(summarize);
    return { body: { items: rows } };
  },
});

/** Builds a transcript of one turn: the user's `userText`, then `answer`. */
const buildTurn = (userText: string, answer: string): TranscriptRow[] => {
  const base = { eventId: "", sessionId: SESSION_ID, turnId: "t1" } as const;
  const events: TranscriptRow["event"][] = [
    { ...base, _tag: "turn.started", at: AT },
    ...(["item.started", "item.completed"] as const).map((tag): TranscriptRow["event"] =>
      tag === "item.started"
        ? {
            ...base,
            _tag: tag,
            at: AT,
            itemId: "u1",
            kind: "user_message",
            detail: { text: userText },
          }
        : {
            ...base,
            _tag: tag,
            at: AT,
            itemId: "u1",
            kind: "user_message",
            status: "completed",
            detail: { text: userText },
          },
    ),
    {
      ...base,
      _tag: "content.delta",
      at: AT,
      itemId: "a1",
      streamKind: "assistant_text",
      delta: answer,
    },
    { ...base, _tag: "item.started", at: AT, itemId: "a1", kind: "assistant_message" },
    {
      ...base,
      _tag: "item.completed",
      at: AT,
      itemId: "a1",
      kind: "assistant_message",
      status: "completed",
    },
    { ...base, _tag: "turn.completed", at: AT, state: "completed" },
  ];
  return events.map((event, index) => ({
    position: index,
    at: AT,
    event: { ...event, eventId: `e${index}` },
  }));
};

/** The reference an agent writes in its answer to show `artifact`'s revision. */
const referTo = (artifact: ArtifactWithRevision): string =>
  `![${artifact.revision.title}](artifact:${artifact.id}@${String(artifact.revision.revision)})`;

/**
 * Opens a thread of `session` whose one answer is `answer`, with
 * `artifacts` readable, and sending accepted.
 */
const openThread = async ({
  answer,
  artifacts,
  userText = "Show me",
  session = buildSession({ workspaceId: WORKSPACE_ID }),
  extra = {},
}: {
  readonly answer: string;
  readonly artifacts: readonly ArtifactWithRevision[];
  readonly userText?: string;
  readonly session?: Session;
  readonly extra?: Readonly<Record<string, Handler>>;
}) => {
  const api = stubApi(
    buildController(
      { session, subagents: [] },
      {
        [`GET /api/v1/sessions/${SESSION_ID}/transcript`]: {
          body: { items: buildTurn(userText, answer) },
        },
        [`POST /api/v1/sessions/${SESSION_ID}/input`]: {
          body: { inputId: "01a26300-0000-7000-8000-00000000b001", result: "opened" },
        },
        "GET /api/v1/sessions": {
          body: {
            items: [session, buildSession({ id: OTHER_SESSION_ID, title: "Draft the runbook" })],
          },
        },
        "GET /api/v1/workspaces": { body: { items: [] } },
        ...buildArtifactRoutes(artifacts),
        ...extra,
      },
    ),
  );
  const app = await renderApp({ path: `/threads/${SESSION_ID}`, api: api.fetch, token: "held" });
  return { ...app, api };
};

/** Waits for the frames the app mounted, in document order. */
const findFrames = async (count: number): Promise<HTMLIFrameElement[]> => {
  await waitFor(() => {
    expect(document.querySelectorAll("iframe")).toHaveLength(count);
  });
  return [...document.querySelectorAll("iframe")];
};

/** Posts `data` to the app as the window `source` does, such as a frame's page. */
const post = (data: unknown, source: Window | null): void => {
  act(() => {
    window.dispatchEvent(new MessageEvent("message", { data, source }));
  });
};

/** Sets whether the browser counts a click or a key press as recent. */
const setActivation = (isActive: boolean): void => {
  Object.defineProperty(navigator, "userActivation", { value: { isActive }, configurable: true });
};

/** Returns the revision the side pane's picker shows. */
const readRevision = (pane: HTMLElement): string =>
  within(pane).getByRole<HTMLSelectElement>("combobox", { name: "Revision" }).value;

/** Returns the bodies of the inputs the app sent to `sessionId`. */
const readInputs = (calls: readonly Call[], sessionId = SESSION_ID): readonly unknown[] =>
  calls
    .filter((call) => call.method === "POST" && call.path === `/api/v1/sessions/${sessionId}/input`)
    .map((call) => call.body);

beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  setActivation(false);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  sessionStorage.clear();
});

describe("Artifacts: the block in an answer", () => {
  it("draws the revision in a sandboxed frame, and posts the theme then the page once it is ready", async () => {
    const artifact = buildArtifact({ revision: 2 });
    await openThread({
      answer: `Here it is.\n\n${referTo(artifact)}\n\nPick one.`,
      artifacts: [artifact],
    });

    const block = (
      await screen.findByText("Pick a layout", { selector: "figcaption span" })
    ).closest("figure")!;
    expect(screen.getByText("Here it is.")).toBeDefined();
    expect(screen.getByText("Pick one.")).toBeDefined();
    const [frame] = await findFrames(1);
    expect(block.contains(frame!)).toBe(true);
    expect(frame!.getAttribute("sandbox")).toBe("allow-scripts");
    expect(new URL(frame!.src).pathname).toBe("/artifact-frame/");

    const posted = vi.spyOn(frame!.contentWindow!, "postMessage");
    post({ type: "ready" }, frame!.contentWindow);
    expect(posted.mock.calls.map(([message]) => (message as { type: string }).type)).toEqual([
      "theme",
      "render",
    ]);
    expect(posted.mock.calls[1]![0]).toEqual({
      type: "render",
      html: "<p>Pick a layout</p>",
      data: { rows: [1, 2] },
      input: false,
    });
  });

  it("draws the block in a loose task item's first line, between its text, beside the item's box", async () => {
    const artifact = buildArtifact({});
    await openThread({
      answer: `- [ ] Choose one: ${referTo(artifact)} then reply\n\n- [x] Ship it`,
      artifacts: [artifact],
    });

    const [frame] = await findFrames(1);
    const block = screen.getByRole("button", { name: "Open in the side pane" }).closest("figure")!;
    expect(block.contains(frame!)).toBe(true);
    expect(screen.getByText("Choose one:")).toBeDefined();
    expect(screen.getByText("then reply")).toBeDefined();
    const box = screen.getByRole("checkbox", { name: "Choose one: Pick a layout then reply" });
    expect([box.matches(":disabled"), box.matches(":checked")]).toEqual([true, false]);
  });

  it("takes the height its page reports, and only from its own frame", async () => {
    const artifact = buildArtifact({});
    await openThread({ answer: referTo(artifact), artifacts: [artifact] });
    const [frame] = await findFrames(1);
    const host = frame!.parentElement!;

    post({ type: "height", height: 99 }, window);
    expect(host.style.height).toBe("0px");
    post({ type: "height", height: 312 }, frame!.contentWindow);
    expect(host.style.height).toBe("312px");
  });

  it("shows the page's error under the frame, and Ask agent to fix sends it to the thread", async () => {
    const user = userEvent.setup();
    const artifact = buildArtifact({});
    const { api } = await openThread({ answer: referTo(artifact), artifacts: [artifact] });
    const [frame] = await findFrames(1);

    post({ type: "error", message: "rows is not defined (line 3)" }, frame!.contentWindow);
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("rows is not defined (line 3)");
    await user.click(within(alert).getByRole("button", { name: "Ask agent to fix" }));

    await waitFor(() => {
      expect(readInputs(api.calls)).toHaveLength(1);
    });
    expect(readInputs(api.calls)).toEqual([
      {
        text: formatArtifactFixRequest({
          artifactId: ARTIFACT_ID,
          revision: 1,
          title: "Pick a layout",
          error: "rows is not defined (line 3)",
        }),
      },
    ]);
    expect(await within(alert).findByText("Sent to the agent")).toBeDefined();
  });

  it("says so when Ask agent to fix could not send", async () => {
    const user = userEvent.setup();
    const artifact = buildArtifact({});
    await openThread({
      answer: referTo(artifact),
      artifacts: [artifact],
      extra: {
        [`POST /api/v1/sessions/${SESSION_ID}/input`]: {
          status: 500,
          body: buildErrorBody("internal", "The controller is restarting."),
        },
      },
    });
    const [frame] = await findFrames(1);
    post({ type: "error", message: "rows is not defined (line 3)" }, frame!.contentWindow);
    await user.click(screen.getByRole("button", { name: "Ask agent to fix" }));

    expect(await screen.findByText(/Could not ask: .*restarting/)).toBeDefined();
  });

  it("replaces a frame that loads a second page with an error", async () => {
    const artifact = buildArtifact({});
    await openThread({ answer: referTo(artifact), artifacts: [artifact] });
    const [frame] = await findFrames(1);

    act(() => {
      frame!.dispatchEvent(new Event("load"));
      frame!.dispatchEvent(new Event("load"));
    });
    expect(document.querySelector("iframe")).toBeNull();
    expect(screen.getByRole("alert").textContent).toContain(
      "This artifact tried to open another page",
    );
  });

  it("keeps at most four frames live in a window", async () => {
    const artifacts = [1, 2, 3, 4, 5].map((n) =>
      buildArtifact({
        id: `01a26300-0000-7000-8000-00000000a10${String(n)}`,
        title: `Option ${String(n)}`,
      }),
    );
    await openThread({ answer: artifacts.map(referTo).join("\n\n"), artifacts });

    await screen.findByText("Option 5", { selector: "figcaption span" });
    await findFrames(4);
  });
});

describe("Artifacts: what a frame may send and open", () => {
  it("marks a page that may send, and sends only its own frame's send after a click in it", async () => {
    const artifact = buildArtifact({ takesInput: true });
    const { api } = await openThread({ answer: referTo(artifact), artifacts: [artifact] });
    const [frame] = await findFrames(1);
    expect(screen.getByText("can send to this thread")).toBeDefined();
    const send = { type: "send", text: "Layout B" };

    // From the frame, but with no click or key press in the last few seconds.
    post(send, frame!.contentWindow);
    // During activation, but from another window.
    setActivation(true);
    post(send, window);
    // During activation, from the frame, but the click was elsewhere: opening the thread.
    post(send, frame!.contentWindow);
    expect(readInputs(api.calls)).toEqual([]);

    // A click in the frame gives it the focus.
    frame!.focus();
    post(send, frame!.contentWindow);
    await waitFor(() => {
      expect(readInputs(api.calls)).toEqual([
        { text: "Layout B", context: [{ kind: "artifact", artifactId: ARTIFACT_ID, revision: 1 }] },
      ]);
    });
  });

  it("sends nothing from a page put without input, or from another thread's artifact", async () => {
    const own = buildArtifact({ takesInput: false });
    const foreign = buildArtifact({
      id: OTHER_ARTIFACT_ID,
      sessionId: OTHER_SESSION_ID,
      title: "Their picker",
      takesInput: true,
    });
    const { api } = await openThread({
      answer: `${referTo(own)}\n\n${referTo(foreign)}`,
      artifacts: [own, foreign],
    });
    const frames = await findFrames(2);
    expect(screen.queryByText("can send to this thread")).toBeNull();

    setActivation(true);
    for (const frame of frames) {
      frame.focus();
      post({ type: "send", text: "Layout B" }, frame.contentWindow);
    }
    expect(readInputs(api.calls)).toEqual([]);
    expect(readInputs(api.calls, OTHER_SESSION_ID)).toEqual([]);
  });

  it("opens a link in a new tab only after a click in the frame", async () => {
    const opened = vi.spyOn(window, "open").mockReturnValue(null);
    const artifact = buildArtifact({});
    await openThread({ answer: referTo(artifact), artifacts: [artifact] });
    const [frame] = await findFrames(1);

    frame!.focus();
    post({ type: "open", url: "https://example.com/a" }, frame!.contentWindow);
    setActivation(true);
    post({ type: "open", url: "javascript:alert(1)" }, frame!.contentWindow);
    post({ type: "open", url: "https://example.com/b" }, frame!.contentWindow);
    expect(opened.mock.calls).toEqual([["https://example.com/b", "_blank", "noopener"]]);
  });
});

describe("Artifacts: a message a page sent", () => {
  it(`shows "From" and the artifact's title, and the user's words alone in the bubble`, async () => {
    const line = formatArtifactContext({
      artifactId: ARTIFACT_ID,
      revision: 2,
      title: "Pick a layout",
    });
    await openThread({ answer: "Noted.", artifacts: [], userText: `Layout B\n\n${line}` });

    expect(await screen.findByText("From Pick a layout")).toBeDefined();
    expect(screen.getByText("Layout B")).toBeDefined();
    expect(screen.queryByText(/Sent by the user's click/)).toBeNull();
  });
});

describe("Artifacts: the side pane", () => {
  const OWN = buildArtifact({ revision: 2 });
  const THEIRS = buildArtifact({
    id: OTHER_ARTIFACT_ID,
    sessionId: OTHER_SESSION_ID,
    title: "Retry flow",
  });

  /** Opens the thread, then its pane's Artifacts surface, and returns the pane. */
  const openPane = async (artifacts = [OWN, THEIRS]) => {
    const user = userEvent.setup();
    const app = await openThread({ answer: "Done.", artifacts });
    await user.click(await screen.findByRole("button", { name: "Show the side pane" }));
    const pane = await screen.findByRole("complementary", { name: "Side pane" });
    await user.click(within(pane).getByRole("button", { name: /Artifacts/ }));
    return { ...app, user, pane };
  };

  it("shows the thread's newest artifact at its newest revision, and another revision when picked", async () => {
    const { user, pane, api } = await openPane();

    expect(await within(pane).findByRole("button", { name: /Pick a layout/ })).toBeDefined();
    expect(readRevision(pane)).toBe("2");
    await findFrames(1);

    await user.selectOptions(within(pane).getByRole("combobox", { name: "Revision" }), "1");
    await waitFor(() => {
      expect(
        api.calls.some(
          (call) =>
            call.path === `/api/v1/artifacts/${ARTIFACT_ID}` && call.search === "?revision=1",
        ),
      ).toBe(true);
    });
    await waitFor(() => {
      expect(readRevision(pane)).toBe("1");
    });
  });

  it("browses this thread's artifacts, then the other threads', found by title", async () => {
    const { user, pane } = await openPane();
    await user.click(await within(pane).findByRole("button", { name: /Pick a layout/ }));

    const own = within(pane).getByRole("region", { name: "This thread" });
    const others = within(pane).getByRole("region", { name: "Other threads in this workspace" });
    expect(within(own).getByRole("button").textContent).toContain("Pick a layout");
    expect(within(own).getByRole("button").textContent).toContain("revision 2");
    expect(within(others).getByRole("button").textContent).toContain("Retry flow");
    expect(within(others).getByRole("button").textContent).toContain("Draft the runbook");

    await user.type(within(pane).getByRole("searchbox", { name: "Find an artifact" }), "retry");
    expect(within(own).getByText("None")).toBeDefined();
    await user.click(within(others).getByRole("button"));
    expect(await within(pane).findByRole("button", { name: /Retry flow/ })).toBeDefined();
  });

  it("opens from a block's button on the block's artifact", async () => {
    const user = userEvent.setup();
    await openThread({ answer: referTo(THEIRS), artifacts: [OWN, THEIRS] });
    await user.click(await screen.findByRole("button", { name: "Open in the side pane" }));

    const pane = await screen.findByRole("complementary", { name: "Side pane" });
    expect(await within(pane).findByRole("button", { name: /Retry flow/ })).toBeDefined();
    expect(within(pane).getByRole("tab", { name: "Artifacts" }).getAttribute("aria-selected")).toBe(
      "true",
    );
  });

  it("downloads the revision's HTML as it was put, named by its title", async () => {
    const clicked = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const blobs = vi.spyOn(URL, "createObjectURL");
    const { user, pane } = await openPane();
    await user.click(await within(pane).findByRole("button", { name: "Download HTML" }));

    expect((clicked.mock.contexts[0] as HTMLAnchorElement).download).toBe("Pick a layout.html");
    expect(await (blobs.mock.calls[0]![0] as Blob).text()).toBe("<p>Pick a layout</p>");
  });

  it("shows a revision put while it is open, on the artifact topic's push", async () => {
    const artifacts = [OWN];
    const { pane, live } = await openPane(artifacts);
    await waitFor(() => {
      expect(readRevision(pane)).toBe("2");
    });

    artifacts[0] = buildArtifact({ revision: 3, title: "Pick a layout, v3" });
    await waitFor(() => {
      expect(live.topics()).toContain("artifact");
    });
    act(() => {
      live.push("artifact", { _tag: "invalidate", ids: [SESSION_ID], kind: "updated" });
    });
    expect(await within(pane).findByRole("button", { name: /Pick a layout, v3/ })).toBeDefined();
    expect(readRevision(pane)).toBe("3");
  });

  it("draws a new frame in full screen for a new revision, though its title is the same", async () => {
    const artifacts = [OWN];
    const { user, pane, live } = await openPane(artifacts);
    await user.click(await within(pane).findByRole("button", { name: "Full screen" }));
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => {
      expect(dialog.querySelector("iframe")).not.toBeNull();
    });
    const drawn = dialog.querySelector("iframe")!;

    artifacts[0] = buildArtifact({ revision: 3 });
    await waitFor(() => {
      expect(live.topics()).toContain("artifact");
    });
    act(() => {
      live.push("artifact", { _tag: "invalidate", ids: [SESSION_ID], kind: "updated" });
    });
    expect(await within(dialog).findByText("revision 3")).toBeDefined();
    await waitFor(() => {
      expect(dialog.querySelector("iframe")).not.toBe(drawn);
    });
    expect(drawn.isConnected).toBe(false);
  });

  it("draws a new frame that may not send when the user moves to a sibling thread", async () => {
    const sibling = buildSession({
      id: OTHER_SESSION_ID,
      title: "Draft the runbook",
      workspaceId: WORKSPACE_ID,
    });
    const shared = buildArtifact({ revision: 2, takesInput: true });
    const user = userEvent.setup();
    const { router } = await openThread({
      answer: referTo(shared),
      artifacts: [shared],
      extra: Object.fromEntries(
        Object.entries(buildController({ session: sibling, subagents: [] })).filter(([route]) =>
          route.includes(OTHER_SESSION_ID),
        ),
      ),
    });
    await user.click(await screen.findByRole("button", { name: "Open in the side pane" }));
    const pane = await screen.findByRole("complementary", { name: "Side pane" });
    expect(await within(pane).findByText("can send to this thread")).toBeDefined();
    await waitFor(() => {
      expect(pane.querySelector("iframe")).not.toBeNull();
    });
    const drawn = pane.querySelector("iframe")!;

    await act(() =>
      router.navigate({ to: "/threads/$sessionId", params: { sessionId: OTHER_SESSION_ID } }),
    );
    const moved = await screen.findByRole("complementary", { name: "Side pane" });
    await waitFor(() => {
      expect(within(moved).queryByText("can send to this thread")).toBeNull();
    });
    await waitFor(() => {
      expect(moved.querySelector("iframe")).not.toBeNull();
    });
    const frame = moved.querySelector("iframe")!;
    expect(drawn.isConnected).toBe(false);
    const posted = vi.spyOn(frame.contentWindow!, "postMessage");
    post({ type: "ready" }, frame.contentWindow);
    expect(posted.mock.calls[1]![0]).toMatchObject({ type: "render", input: false });
  });

  it("shows the artifact the user opened when the browser refuses to store it", async () => {
    const store = sessionStorage.setItem.bind(sessionStorage);
    const refused = vi.spyOn(Storage.prototype, "setItem").mockImplementation((key, value) => {
      if (key === SHOWN_KEY) throw new DOMException("The quota is exceeded.", "QuotaExceededError");
      store(key, value);
    });
    const user = userEvent.setup();
    await openThread({ answer: referTo(THEIRS), artifacts: [OWN, THEIRS] });
    await user.click(await screen.findByRole("button", { name: "Open in the side pane" }));

    const pane = await screen.findByRole("complementary", { name: "Side pane" });
    expect(await within(pane).findByRole("button", { name: /Retry flow/ })).toBeDefined();
    expect(sessionStorage.getItem(SHOWN_KEY)).toBeNull();

    // Once the browser allows it again, the next opening is stored.
    refused.mockRestore();
    await user.click(screen.getByRole("button", { name: "Open in the side pane" }));
    expect(sessionStorage.getItem(SHOWN_KEY)).toContain(OTHER_ARTIFACT_ID);
  });

  /** Opens the pane's Artifacts surface of a thread that put `own`, whose workspace listing fails. */
  const openPaneWithoutWorkspace = async (own: readonly ArtifactWithRevision[]) => {
    const user = userEvent.setup();
    await openThread({
      answer: "Done.",
      artifacts: own,
      extra: {
        "GET /api/v1/artifacts": (call) =>
          call.search.includes("workspaceId")
            ? { status: 500, body: buildErrorBody("internal", "The disk is full.") }
            : { body: { items: own.map(summarize) } },
      },
    });
    await user.click(await screen.findByRole("button", { name: "Show the side pane" }));
    const pane = await screen.findByRole("complementary", { name: "Side pane" });
    await user.click(within(pane).getByRole("button", { name: /Artifacts/ }));
    return { user, pane };
  };

  it("says so in the browser when the workspace's artifacts could not be listed", async () => {
    const { user, pane } = await openPaneWithoutWorkspace([OWN]);
    await user.click(await within(pane).findByRole("button", { name: /Pick a layout/ }));

    const others = within(pane).getByRole("region", { name: "Other threads in this workspace" });
    expect((await within(others).findByRole("alert")).textContent).toContain("The disk is full.");
  });

  it("says so, not that there are none, when the thread has none and the workspace's could not be listed", async () => {
    const { pane } = await openPaneWithoutWorkspace([]);

    expect(
      await within(pane).findByText(/Could not list the artifacts: .*disk is full/),
    ).toBeDefined();
    expect(within(pane).queryByText(/No artifacts yet/)).toBeNull();
  });

  it("says so when the workspace has no artifacts", async () => {
    const { pane } = await openPane([]);
    expect(await within(pane).findByText(/No artifacts yet/)).toBeDefined();
  });
});
