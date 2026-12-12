/**
 * Tests the Thread Card as the thread's layout draws it (spec 14 §Change
 * views on the thread surface): inline beside the transcript while the main
 * pane has room, floating as the browser's popover otherwise, its rows and
 * what they open, its toggle in the header's dock pill, and no redraw on the
 * session's once-a-second push. The tests drive the app through `renderApp`.
 */
import type { ComponentProps, JSX } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { buildRunner } from "@hercule/client-core/threads/testing";
import type { Session, Task, TaskLinkedEntity, Workspace } from "@hercule/contract";
import { renderApp, stubApi, type Handler } from "../../../../app/testing";
import {
  ACCOUNT_STARTED,
  SESSION,
  SESSION_ID,
  buildController,
  buildRequest,
  buildSession,
  buildSubagent,
} from "./-fixtures";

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
      defaultBranch: "main",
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
});

describe("the Thread Card's agent rows", () => {
  /** Another thread of the Task that asks the user for an approval. */
  const ASKING: Session = buildSession({
    id: "01a06d02-b100-7000-8000-00000000000a",
    title: "Audit the retry policy",
    taskId: TASK.id,
    openRequests: [buildRequest("r1")],
    lastActivityAt: "2026-09-08T10:00:00.000Z",
  });
  /** `ASKING` once it was answered and came to rest. */
  const ASKING_RESTED: Session = { ...ASKING, openRequests: [] };
  /** `SIBLING` at rest. */
  const SIBLING_RESTED: Session = { ...SIBLING, status: "idle" };

  /** Opens the app with `siblings` as the Task's other threads, which a test may change before a live nudge. */
  const openWithSiblings = async (siblings: Session[]) => {
    const app = await openApp(`/threads/${SESSION_ID}`, 1400, {
      handlers: {
        "GET /api/v1/sessions": () => ({ body: { items: [THREAD, ...siblings] } }),
        "GET /api/v1/provider-accounts": { body: [ACCOUNT_STARTED] },
      },
    });
    const card = await screen.findByRole("complementary", { name: "Thread card" });
    await waitFor(() => {
      expect(app.live.topics()).toContain("session");
    });
    return { ...app, card };
  };

  /** The names of the sibling rows, top to bottom. */
  const readNames = (card: HTMLElement): string[] =>
    within(card)
      .getAllByRole("link", { name: /Write the retry runbook|Audit the retry policy/ })
      .map((link) => (link.textContent.includes("Audit") ? "Audit" : "Write"));

  /** Swaps who waits: the asking thread comes to rest, and the working one asks, then nudges the card. */
  const swapStates = (
    siblings: Session[],
    live: { push: (topic: string, message: unknown) => void },
  ) => {
    siblings[0] = { ...SIBLING_RESTED, openRequests: [buildRequest("r2")] };
    siblings[1] = ASKING_RESTED;
    act(() => {
      live.push("session", {
        _tag: "invalidate",
        ids: [SIBLING.id, ASKING.id],
        kind: "updated",
      });
    });
  };

  it("names each thread's model in its tooltip", async () => {
    const { card } = await openWithSiblings([SIBLING, ASKING]);

    expect(
      within(card)
        .getByRole("link", { name: /Write the retry runbook/ })
        .getAttribute("title"),
    ).toContain("Runs Claude Sonnet 5.");
  });

  it("holds the rows still while the pointer is on them, and reorders when it leaves", async () => {
    const siblings = [SIBLING, ASKING];
    const { card, live } = await openWithSiblings(siblings);
    // The one that waits on the user first, then the one at work.
    expect(readNames(card)).toEqual(["Audit", "Write"]);
    const group = within(card)
      .getByRole("link", { name: /Audit the retry policy/ })
      .closest("section")!;

    await userEvent.hover(group);
    swapStates(siblings, live);
    // What a row says stays live; its place does not.
    await waitFor(() => {
      expect(
        within(card).getByRole("link", { name: /Write the retry runbook/ }).textContent,
      ).toContain("Approval");
    });
    expect(readNames(card)).toEqual(["Audit", "Write"]);

    await userEvent.unhover(group);
    expect(readNames(card)).toEqual(["Write", "Audit"]);
  });

  it("holds the rows still while the keyboard is in them, and reorders when the focus leaves", async () => {
    const user = userEvent.setup();
    // jsdom never matches `:focus-visible`; a browser does for focus that Tab moved.
    // The stand-in sits on HTMLElement, so Element's own `matches` answers the rest.
    vi.spyOn(HTMLElement.prototype, "matches").mockImplementation(function (
      this: HTMLElement,
      selector: string,
    ) {
      return selector === ":focus-visible"
        ? this === document.activeElement
        : Element.prototype.matches.call(this, selector);
    });
    const siblings = [SIBLING, ASKING];
    const { card, live } = await openWithSiblings(siblings);

    // Tab from the fold above the agents to the first of them.
    act(() => {
      within(card)
        .getByRole("button", { name: /^Linked/ })
        .focus();
    });
    await user.tab();
    expect(document.activeElement?.textContent).toContain("Audit the retry policy");
    swapStates(siblings, live);
    await waitFor(() => {
      expect(
        within(card).getByRole("link", { name: /Write the retry runbook/ }).textContent,
      ).toContain("Approval");
    });
    expect(readNames(card)).toEqual(["Audit", "Write"]);

    act(() => {
      screen.getByRole("textbox").focus();
    });
    expect(readNames(card)).toEqual(["Write", "Audit"]);
  });

  it("unfolds a thread's subagents from its chevron, keeps them inert once folded, and gives the focus back", async () => {
    const user = userEvent.setup();
    await openApp(`/threads/${SESSION_ID}`, 1400, {
      handlers: {
        [`GET /api/v1/sessions/${SIBLING.id}/subagents`]: {
          body: { items: [buildSubagent({ id: "toolu_docs", description: "Read the runbook" })] },
        },
      },
    });
    const card = await screen.findByRole("complementary", { name: "Thread card" });
    const chevron = within(card).getByRole("button", {
      name: "Subagents of Write the retry runbook",
    });

    await user.click(chevron);
    expect(chevron.getAttribute("aria-expanded")).toBe("true");
    const row = await within(card).findByRole("link", { name: /Read the runbook/ });
    expect(row.closest("[inert]")).toBeNull();

    act(() => {
      row.focus();
    });
    await user.click(chevron);
    expect(chevron.getAttribute("aria-expanded")).toBe("false");
    expect(row.closest("[inert]")).not.toBeNull();
    expect(document.activeElement).toBe(chevron);
  });

  it("says so in the fold when a thread's subagents cannot be read", async () => {
    await openApp(`/threads/${SESSION_ID}`, 1400, {
      handlers: {
        [`GET /api/v1/sessions/${SIBLING.id}/subagents`]: {
          status: 500,
          body: { _tag: "InternalError", message: "boom" },
        },
      },
    });
    const card = await screen.findByRole("complementary", { name: "Thread card" });

    await userEvent.click(
      within(card).getByRole("button", { name: "Subagents of Write the retry runbook" }),
    );

    expect(await within(card).findByText("Could not read the subagents")).toBeDefined();
  });
});
