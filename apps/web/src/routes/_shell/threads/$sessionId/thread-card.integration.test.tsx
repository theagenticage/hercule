/**
 * Tests the Thread Card as the thread's layout draws it (spec 14 §Change
 * views on the thread surface): inline beside the transcript while the main
 * pane has room, floating as the browser's popover otherwise, its rows and
 * what they open, its toggle in the header's dock pill, and no redraw on the
 * session's once-a-second push. The tests drive the app through `renderApp`.
 */
import type { ComponentProps, JSX } from "react";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { buildRunner } from "@hercule/client-core/threads/testing";
import type { Session, Task, TaskLinkedEntity, Workspace } from "@hercule/contract";
import { renderApp, stubApi, type Handler } from "../../../../app/testing";
import { SESSION, SESSION_ID, buildController, buildSession, buildSubagent } from "./-fixtures";

/** How often the card itself has drawn; `ThreadCard` is wrapped below to count. */
const cardRenders = vi.hoisted(() => ({ count: 0 }));

vi.mock("../../../../screens/thread/thread-card", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../../../screens/thread/thread-card")>();
  return {
    ...original,
    ThreadCard: (props: ComponentProps<typeof original.ThreadCard>): JSX.Element => {
      cardRenders.count += 1;
      return <original.ThreadCard {...props} />;
    },
  };
});

const AT = "2026-09-08T09:59:00.000Z";

const RUNNER = buildRunner(SESSION.runnerId, "moss");

const TASK: Task = {
  id: "01a06d02-7900-7000-8000-000000000001",
  title: "Fix the checkout test",
  description: "",
  leadSessionId: SESSION_ID,
  status: "open",
  stage: "building",
  priority: "normal",
  labels: [],
  provenance: [],
  createdAt: AT,
  updatedAt: AT,
  statusChangedAt: AT,
  stageChangedAt: AT,
};

const WORKSPACE: Workspace = {
  id: "01a06d02-7200-7000-8000-000000000002",
  runnerId: RUNNER.id,
  kind: "ephemeral",
  status: "ready",
  ownership: "managed",
  retentionPolicy: "manual",
  path: null,
  observedAt: null,
  warnings: [],
  checkouts: [
    {
      checkoutId: "01a06d02-7300-7000-8000-000000000002",
      resourceId: "01a06d02-7100-7000-8000-000000000001",
      form: "worktree",
      subdirectory: null,
      branch: "hercule/thread-3f1",
      branches: ["hercule/thread-3f1"],
      defaultBranch: "main",
      remoteBranches: [],
      headCommit: null,
      baseCommit: null,
      startingRevision: null,
      baseBranch: null,
      changeTotals: { files: 4, additions: 79, deletions: 5, unpushed: 2 },
    },
  ],
  designatedConnectionId: null,
  message: null,
  sessionIds: [SESSION_ID],
  keptUntil: null,
  diskUsage: null,
  diskUsageError: null,
  createdAt: AT,
  provisionedAt: AT,
  lastUsedAt: AT,
  disposedAt: null,
};

/** The thread: in the Task and the worktree, with one working subagent. */
const THREAD = buildSession({
  taskId: TASK.id,
  workspaceId: WORKSPACE.id,
  subagentCounts: { total: 1, running: 1 },
});

/** Another thread of the Task, at work, with one subagent of its own. */
const SIBLING: Session = buildSession({
  id: "01a06d02-b100-7000-8000-000000000009",
  title: "Write the retry runbook",
  taskId: TASK.id,
  status: "busy",
  subagentCounts: { total: 1, running: 0 },
});

const SUBAGENT = buildSubagent({ id: "toolu_explore", description: "Explore the auth module" });

/** Builds the linked pull request `number`, with `over` applied. */
const buildEntity = (number: string, over: Partial<TaskLinkedEntity> = {}): TaskLinkedEntity => ({
  id: `01a06d02-8000-7000-8000-00000000${number.padStart(4, "0")}`,
  ref: `github:pr:${number}`,
  kind: "github/pull-request",
  noun: "Pull request",
  identifier: `#${number}`,
  title: `Title of ${number}`,
  url: `https://github.com/acme/web/pull/${number}`,
  facts: [],
  pace: "slow",
  access: "ok",
  hasChangeReview: true,
  ...over,
});

/** A failed pull request, which the card promotes, and one whose url is not a web address. */
const ENTITIES: readonly TaskLinkedEntity[] = [
  buildEntity("1291", {
    status: { shape: "cross", tone: "bad", label: "Checks failed", norm: false },
  }),
  buildEntity("1300", {
    url: "javascript:alert(1)",
    status: { shape: "cross", tone: "bad", label: "Checks failed", norm: false },
  }),
];

afterEach(() => {
  cardRenders.count = 0;
  vi.restoreAllMocks();
  sessionStorage.clear();
});

/**
 * Opens `path` with the main pane `width` wide, so it has room for the inline
 * card from 1142px. `session` is the thread's record, which `changeSession`
 * replaces for every read after it; `handlers` answer more reads.
 */
const openApp = async (
  path: string,
  width: number,
  {
    session: first = THREAD,
    runners = [RUNNER],
    handlers = {},
    storage,
  }: {
    readonly session?: Session;
    readonly runners?: readonly ReturnType<typeof buildRunner>[];
    readonly handlers?: Readonly<Record<string, Handler>>;
    readonly storage?: Readonly<Record<string, string>>;
  } = {},
) => {
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(width);
  const state = { session: first, subagents: [SUBAGENT] };
  const api = stubApi(
    buildController(state, {
      "GET /api/v1/runners": { body: { items: runners } },
      "GET /api/v1/workspaces": { body: { items: [WORKSPACE] } },
      "GET /api/v1/resources": { body: { items: [] } },
      "GET /api/v1/projects": { body: { items: [] } },
      "GET /api/v1/sessions": () => ({ body: { items: [state.session, SIBLING] } }),
      [`GET /api/v1/tasks/${TASK.id}`]: { body: TASK },
      [`GET /api/v1/tasks/${TASK.id}/external-entities`]: { body: { items: ENTITIES } },
      [`GET /api/v1/sessions/${SESSION_ID}/review-comments`]: { body: { items: [] } },
      ...handlers,
    }),
  );
  const app = await renderApp({
    path,
    api: api.fetch,
    token: "held",
    ...(storage === undefined ? {} : { storage }),
  });
  return {
    ...app,
    api,
    changeSession: (next: Session) => {
      state.session = next;
    },
  };
};

const queryInlineCard = (): HTMLElement | null =>
  screen.queryByRole("complementary", { name: "Thread card" });

const findToggle = (): HTMLElement => screen.getByRole("button", { name: "Thread card" });

/** Plays the browser's toggle event on the floating card: jsdom has no popover API. */
const openFloatingCard = (): HTMLElement => {
  const popover = document.getElementById(findToggle().getAttribute("popovertarget")!)!;
  fireEvent(popover, Object.assign(new Event("toggle"), { newState: "open", oldState: "closed" }));
  return popover;
};

describe("the Thread Card", () => {
  it("sits inline beside a wide transcript with where the work is, what is active and who works on it", async () => {
    await openApp(`/threads/${SESSION_ID}`, 1400);
    const card = await screen.findByRole("complementary", { name: "Thread card" });

    expect(within(card).getByTitle("This thread works on moss, which is online.")).toBeDefined();
    expect(within(card).getByText("hercule/thread-3f1").closest("[title]")!.textContent).toBe(
      "hercule/thread-3f12 to push",
    );
    expect(within(card).getByText("Changes").closest("[title]")!.textContent).toBe("Changes+79 −5");
    const sibling = within(card).getByRole("link", { name: /Write the retry runbook/ });
    expect(sibling.getAttribute("href")).toBe(`/threads/${SIBLING.id}`);
    expect(sibling.textContent).toContain("working");
    expect(within(card).getByRole("button", { name: /1 subagent/ })).toBeDefined();
    // The column and the composer keep clear of it, and the toggle is pressed.
    expect(card.closest("[data-inline-card]")).not.toBeNull();
    expect(findToggle().getAttribute("aria-pressed")).toBe("true");
  });

  it("opens an entity's tab from its row, and only a web address at the entity's source", async () => {
    const user = userEvent.setup();
    await openApp(`/threads/${SESSION_ID}`, 1400, {
      handlers: {
        [`GET /api/v1/external-entities/${ENTITIES[0]!.id}/blocks`]: { body: { blocks: [] } },
        [`GET /api/v1/external-entities/${ENTITIES[0]!.id}/changes`]: {
          body: { base: "a", head: "b", additions: 0, deletions: 0, files: [], truncated: false },
        },
        [`GET /api/v1/external-entities/${ENTITIES[0]!.id}/review-threads`]: {
          body: { threads: [], truncated: false },
        },
      },
    });
    const card = await screen.findByRole("complementary", { name: "Thread card" });

    const safe = await within(card).findByRole("link", { name: "Open #1291 at its source" });
    expect(safe.getAttribute("href")).toBe("https://github.com/acme/web/pull/1291");
    expect(safe.getAttribute("target")).toBe("_blank");
    expect(safe.getAttribute("rel")).toBe("noreferrer");
    // A plugin's url that is not a web address is drawn, never linked.
    expect(within(card).getByText("#1300").closest("a")).toBeNull();
    expect(within(card).queryByRole("link", { name: "Open #1300 at its source" })).toBeNull();

    await user.click(within(card).getByRole("button", { name: /#1291/ }));
    const pane = await screen.findByRole("complementary", { name: "Side pane" });
    expect(within(pane).getByRole("tab", { name: "#1291", selected: true })).not.toBeNull();
    expect(await within(pane).findByRole("region", { name: "Entity" })).not.toBeNull();
  });

  it("says the machine is not known when no runner record is held, rather than online", async () => {
    await openApp(`/threads/${SESSION_ID}`, 1400, { runners: [] });
    const card = await screen.findByRole("complementary", { name: "Thread card" });

    const runner = within(card).getByText("Unknown machine");
    expect(runner.closest("[title]")!.getAttribute("title")).toBe(
      "This thread works on a machine Hercule has no record of, so whether it is online is not known.",
    );
    // No word at the row's end claims a state it does not know.
    expect(runner.closest("[title]")!.textContent).toBe("Unknown machine");
  });

  it("does not draw again for the session's once-a-second push of usage, tool calls and activity", async () => {
    const { live, api, changeSession } = await openApp(`/threads/${SESSION_ID}`, 1400);
    await screen.findByRole("complementary", { name: "Thread card" });
    await waitFor(() => {
      expect(live.topics()).toContain("session");
    });
    const before = cardRenders.count;
    const countSessionReads = (): number =>
      api.calls.filter((call) => call.path === `/api/v1/sessions/${SESSION_ID}`).length;

    for (const second of [1, 2, 3]) {
      const reads = countSessionReads();
      changeSession({
        ...THREAD,
        toolCalls: second,
        lastActivityAt: `2026-09-08T10:01:0${String(second)}.000Z`,
        usage: { inputTokens: 1000 * second, outputTokens: 10 * second },
      });
      act(() => {
        live.push("session", { _tag: "invalidate", ids: [SESSION_ID], kind: "updated" });
      });
      await waitFor(() => {
        expect(countSessionReads()).toBeGreaterThan(reads);
      });
    }
    // A change the card draws does draw it, so the reads above did answer.
    changeSession({ ...THREAD, subagentCounts: { total: 2, running: 1 } });
    act(() => {
      live.push("session", { _tag: "invalidate", ids: [SESSION_ID], kind: "updated" });
    });
    await screen.findByRole("button", { name: /2 subagents/ });

    expect(cardRenders.count - before).toBe(1);
  });

  it("reads nothing for the card while the page cannot be seen, and catches up when it shows", async () => {
    const { live, api, queryClient } = await openApp(`/threads/${SESSION_ID}`, 1400);
    await screen.findByRole("complementary", { name: "Thread card" });
    await waitFor(() => {
      expect(live.topics()).toEqual(expect.arrayContaining(["task", "reviewComment"]));
    });
    const countCardReads = (): number =>
      api.calls.filter(
        (call) =>
          call.path.startsWith(`/api/v1/tasks/${TASK.id}`) || call.path.endsWith("review-comments"),
      ).length;
    const showPage = (state: DocumentVisibilityState): void => {
      vi.spyOn(Document.prototype, "visibilityState", "get").mockReturnValue(state);
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
    };

    showPage("hidden");
    await waitFor(() => {
      expect(live.topics()).not.toContain("task");
    });
    expect(live.topics()).not.toContain("externalEntity");
    expect(live.topics()).not.toContain("reviewComment");
    const hiddenReads = countCardReads();
    // Whatever goes stale meanwhile, such as through the session's own pushes, waits.
    await act(() => queryClient.invalidateQueries());
    act(() => {
      live.push("session", { _tag: "invalidate", ids: [SESSION_ID], kind: "updated" });
    });
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(countCardReads()).toBe(hiddenReads);
    // The card keeps what it last read.
    expect(within(queryInlineCard()!).getByText("Linked")).toBeDefined();

    showPage("visible");
    await waitFor(() => {
      expect(live.topics()).toEqual(
        expect.arrayContaining(["task", "externalEntity", "reviewComment"]),
      );
    });
    await waitFor(() => {
      expect(countCardReads()).toBeGreaterThan(hiddenReads);
    });
  });

  it("reads nothing for the card when the thread opens in a tab no one sees, and draws it once the tab shows", async () => {
    const visibility = vi
      .spyOn(Document.prototype, "visibilityState", "get")
      .mockReturnValue("hidden");
    const { api } = await openApp(`/threads/${SESSION_ID}`, 1400);
    await screen.findByRole("textbox");
    const countCardReads = (): number =>
      api.calls.filter((call) => call.path.startsWith(`/api/v1/tasks/${TASK.id}`)).length;
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(countCardReads()).toBe(0);

    visibility.mockReturnValue("visible");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });

    const card = await screen.findByRole("complementary", { name: "Thread card" });
    expect(await within(card).findByText("Linked")).toBeDefined();
    expect(countCardReads()).toBeGreaterThan(0);
  });

  it("hides with its toggle, and stays hidden in this browser", async () => {
    await openApp(`/threads/${SESSION_ID}`, 1400);
    await screen.findByRole("complementary", { name: "Thread card" });

    await userEvent.click(findToggle());

    expect(queryInlineCard()).toBeNull();
    expect(findToggle().getAttribute("aria-pressed")).toBe("false");
    expect(localStorage.getItem("hercule.thread-card.shown")).toBe("false");
    expect(document.querySelector("[data-inline-card]")).toBeNull();
  });

  it("floats over a narrow chat, draws its rows only while open, and closes when a row opens a surface", async () => {
    await openApp(`/threads/${SESSION_ID}`, 1000);
    await screen.findByRole("textbox");
    expect(queryInlineCard()).toBeNull();
    const popover = document.getElementById(findToggle().getAttribute("popovertarget")!)!;
    expect(popover.getAttribute("popover")).toBe("auto");
    expect(popover.childElementCount).toBe(0);
    const hide = vi.spyOn(popover, "hidePopover");

    openFloatingCard();
    expect(findToggle().getAttribute("aria-pressed")).toBe("true");
    await userEvent.click(
      within(popover).getByRole("button", { name: /1 subagent/, hidden: true }),
      {
        pointerEventsCheck: 0,
      },
    );

    expect(hide).toHaveBeenCalled();
    expect(await screen.findByRole("tab", { name: "Subagents" })).toBeDefined();
  });

  it("opens inside the window, above a toggle that sits near the window's bottom", async () => {
    await openApp(`/threads/${SESSION_ID}`, 1000);
    await screen.findByRole("textbox");
    const toggle = findToggle();
    vi.spyOn(toggle, "getBoundingClientRect").mockReturnValue(
      DOMRect.fromRect({ x: 980, y: 700, width: 30, height: 27 }),
    );
    const popover = document.getElementById(toggle.getAttribute("popovertarget")!)!;
    // jsdom lays nothing out, so the window's width is given here.
    Object.defineProperty(document.documentElement, "clientWidth", {
      configurable: true,
      value: 1000,
    });
    onTestFinished(() => {
      Reflect.deleteProperty(document.documentElement, "clientWidth");
    });

    // jsdom has no popover API: the browser's beforetoggle event is played here.
    fireEvent(
      popover,
      Object.assign(new Event("beforetoggle"), { newState: "open", oldState: "closed" }),
    );

    expect(popover.style.top).toBe("auto");
    expect(popover.style.bottom).toBe(`${String(window.innerHeight - 700 + 8)}px`);
    expect(Number.parseFloat(popover.style.maxHeight)).toBeGreaterThan(0);
    expect(popover.style.right).toBe("8px");
    expect(popover.style.width).toBe("264px");
  });

  it("floats while the side pane is open, and closes when the pane shows another surface", async () => {
    const user = userEvent.setup();
    await openApp(`/threads/${SESSION_ID}`, 1400);
    await screen.findByRole("complementary", { name: "Thread card" });
    await user.click(screen.getByRole("button", { name: "Show the side pane" }));
    await screen.findByRole("region", { name: "Open a surface" });

    expect(queryInlineCard()).toBeNull();
    const popover = openFloatingCard();
    const hide = vi.spyOn(popover, "hidePopover");

    // No press outside the card: the chooser's key opens Subagents.
    await user.keyboard("s");

    await screen.findByRole("tab", { name: "Subagents" });
    expect(hide).toHaveBeenCalled();
  });

  it("closes before Esc leaves the maximized side pane", async () => {
    const user = userEvent.setup();
    await openApp(`/threads/${SESSION_ID}`, 1400);
    await screen.findByRole("complementary", { name: "Thread card" });
    await user.click(screen.getByRole("button", { name: "Show the side pane" }));
    const pane = await screen.findByRole("complementary", { name: "Side pane" });
    await user.click(within(pane).getByRole("button", { name: "Maximize the side pane" }));
    const maximize = within(pane).getByRole("button", { name: "Maximize the side pane" });
    const popover = document.getElementById(findToggle().getAttribute("popovertarget")!)!;
    // jsdom never matches `:popover-open`: the open card is answered here as a browser would.
    let open = true;
    const querySelector = document.querySelector.bind(document);
    vi.spyOn(document, "querySelector").mockImplementation((selectors: string) =>
      open && selectors.includes(":popover-open") ? popover : querySelector(selectors),
    );

    // The browser closes the open popover on this Esc; the pane stays maximized.
    await user.keyboard("{Escape}");
    expect(maximize.getAttribute("aria-pressed")).toBe("true");

    open = false;
    await user.keyboard("{Escape}");
    expect(maximize.getAttribute("aria-pressed")).toBe("false");
  });

  it("keeps a thread's own subagents folded when its sibling unfolded its own", async () => {
    const sibling = { ...SIBLING, subagentCounts: { total: 0, running: 0 } };
    const siblingOwn = { ...sibling, subagentCounts: { total: 1, running: 1 } };
    await openApp(`/threads/${SESSION_ID}`, 1400, {
      handlers: {
        "GET /api/v1/sessions": { body: { items: [THREAD, siblingOwn] } },
        [`GET /api/v1/sessions/${SIBLING.id}`]: { body: siblingOwn },
        [`GET /api/v1/sessions/${SIBLING.id}/subagents`]: { body: { items: [] } },
        [`GET /api/v1/sessions/${SIBLING.id}/transcript`]: { body: { items: [] } },
        [`GET /api/v1/sessions/${SIBLING.id}/inputs`]: { body: { items: [] } },
        [`GET /api/v1/sessions/${SIBLING.id}/review-comments`]: { body: { items: [] } },
      },
    });
    const own = (): HTMLElement =>
      within(screen.getByRole("complementary", { name: "Thread card" })).getByRole("button", {
        name: "This thread's subagents",
      });
    await screen.findByRole("complementary", { name: "Thread card" });

    await userEvent.click(own());
    expect(own().getAttribute("aria-expanded")).toBe("true");
    await userEvent.click(
      within(screen.getByRole("complementary", { name: "Thread card" })).getByRole("link", {
        name: /Write the retry runbook/,
      }),
    );

    // On the sibling, the card lists the first thread, and its own subagents start folded.
    await within(await screen.findByRole("complementary", { name: "Thread card" })).findByRole(
      "link",
      { name: /Fix the login bug/ },
    );
    expect(own().getAttribute("aria-expanded")).toBe("false");
  });

  it("is left out with its toggle on a subagent's page, which reads nothing for it", async () => {
    const { api } = await openApp(`/threads/${SESSION_ID}/subagents/${SUBAGENT.id}`, 1400);
    await screen.findByRole("button", { name: "Show the side pane" });

    expect(queryInlineCard()).toBeNull();
    expect(screen.queryByRole("button", { name: "Thread card" })).toBeNull();
    // The card's own reads: its Task, what the Task links, and the Review Comments.
    expect(
      api.calls.filter(
        (call) => call.path.includes(`/tasks/${TASK.id}`) || call.path.includes("review-comments"),
      ),
    ).toEqual([]);
  });

  it("is inline at the thread's first paint when its Task answers within the loader's wait", async () => {
    const later =
      <A,>(answer: A) =>
      async (): Promise<A> => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return answer;
      };
    await openApp(`/threads/${SESSION_ID}`, 1400, {
      session: { ...SESSION, taskId: TASK.id },
      handlers: {
        "GET /api/v1/sessions": { body: { items: [] } },
        [`GET /api/v1/tasks/${TASK.id}`]: later({ body: TASK }),
        [`GET /api/v1/tasks/${TASK.id}/external-entities`]: later({ body: { items: [] } }),
      },
    });

    const field = await screen.findByRole("textbox");

    // In the same frame as the composer, never after it.
    expect(queryInlineCard()?.textContent).toContain("Linked");
    expect(field.closest("[data-inline-card]")).not.toBeNull();
  });

  it("is not drawn, and its toggle is disabled, for a thread with nothing to show", async () => {
    await openApp(`/threads/${SESSION_ID}`, 1400, {
      session: SESSION,
      handlers: { "GET /api/v1/sessions": { body: { items: [] } } },
    });
    await screen.findByRole("textbox");

    expect(queryInlineCard()).toBeNull();
    expect((findToggle() as HTMLButtonElement).disabled).toBe(true);
  });
});
