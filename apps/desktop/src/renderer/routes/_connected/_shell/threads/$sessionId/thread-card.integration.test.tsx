/**
 * Tests the Thread Card as the thread's split mounts it (spec 17 §Change
 * views): inline beside the transcript while the main pane has room, its
 * rows and what they open, its toggle in the dock pill, the float over the
 * chat while the side pane is open, and no redraw on the session's
 * once-a-second push.
 */
import type { ComponentProps, JSX } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { nameSubagent, resolveWorkKey } from "@hercule/client-core";
import type { ReviewComment, Session, Task, Workspace } from "@hercule/contract";
import type { Handler } from "@hercule/client-core/testing";
import {
  buildErrorBody,
  buildSidebarHandlers,
  buildThreadHandlers,
  CONTROLLER_URL,
  createFakeBridge,
  FIXTURE_ACCOUNT,
  FIXTURE_SUBAGENT,
  renderApp,
  SIDEBAR_FIXTURE,
  stubApi,
  stubElementSize,
  stubIntersectionObserver,
  THREAD_FIXTURES,
} from "../../../../../app/testing";
import { FIXTURE_APPROVAL_REQUEST, FIXTURE_WORLD } from "../../../../../app/fake-controller";
import {
  forgetSidePaneLayouts,
  useSidePaneLayout,
} from "../../../../../screens/side-pane/use-side-pane";

/** How often the card itself has drawn; `ThreadCard` is wrapped below to count. */
const cardRenders = vi.hoisted(() => ({ count: 0 }));

vi.mock("../../../../../screens/thread/thread-card", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../../../../../screens/thread/thread-card")>();
  return {
    ...original,
    ThreadCard: (props: ComponentProps<typeof original.ThreadCard>): JSX.Element => {
      cardRenders.count += 1;
      return <original.ThreadCard {...props} />;
    },
  };
});

/** The delegating thread, with one working subagent, in the worktree it shares with the runbook thread. */
const THREAD = {
  ...THREAD_FIXTURES.delegating,
  session: { ...THREAD_FIXTURES.delegating.session, subagentCounts: { total: 1, running: 1 } },
};
const SESSION_ID = THREAD.session.id;
const WORK_KEY = resolveWorkKey(THREAD.session);

/** The worktree, whose runner has reported its Change Totals: 4 files, 2 commits to push. */
const WORKSPACE: Workspace = {
  ...FIXTURE_WORLD.THREAD_3F1,
  checkouts: FIXTURE_WORLD.THREAD_3F1.checkouts.map((checkout) => ({
    ...checkout,
    changeTotals: { files: 4, additions: 79, deletions: 5, unpushed: 2 },
  })),
};

beforeEach(() => {
  stubIntersectionObserver();
});

afterEach(() => {
  forgetSidePaneLayouts();
  localStorage.clear();
  cardRenders.count = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/**
 * Starts the app at `path` with every element `width` wide, so the split has
 * room for the inline card from 1102px. `threads` are the sidebar's threads,
 * which a test may change before it pushes; `session` is the delegating
 * thread's record, and `handlers` answer more reads.
 */
const openApp = async (
  path: string,
  width: number,
  {
    threads: threadsOption,
    session: sessionOption,
    handlers,
    retryFailedReads,
  }: {
    readonly threads?: Session[];
    readonly session?: Session;
    readonly handlers?: Readonly<Record<string, Handler>>;
    /** False shows a failed read at once, instead of after the app's retries. */
    readonly retryFailedReads?: boolean;
  } = {},
) => {
  stubElementSize(width, 800);
  const threads = threadsOption ?? [...SIDEBAR_FIXTURE.threads];
  let session: Session = sessionOption ?? THREAD.session;
  threads[threads.findIndex((each) => each.id === SESSION_ID)] = session;
  const calls = stubApi({
    ...buildSidebarHandlers({
      ...SIDEBAR_FIXTURE,
      threads,
      workspaces: [SIDEBAR_FIXTURE.workspaces[0]!, WORKSPACE],
      accounts: [FIXTURE_ACCOUNT],
    }),
    ...buildThreadHandlers(THREAD),
    ...buildThreadHandlers(THREAD_FIXTURES.waiting),
    ...buildThreadHandlers(THREAD_FIXTURES.failed),
    [`GET /api/v1/sessions/${SESSION_ID}`]: () => ({ body: session }),
    ...handlers,
  });
  const fake = createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" });
  const app = await renderApp(fake, {
    path,
    ...(retryFailedReads === undefined ? {} : { retryFailedReads }),
  });
  return {
    ...app,
    calls,
    fake,
    /** Answers the session's reads with `next` from now on, in its own read and the sidebar's. */
    changeSession: (next: Session) => {
      session = next;
      threads[threads.findIndex((each) => each.id === SESSION_ID)] = next;
    },
  };
};

/** Returns the inline card, or null when it is not drawn. */
const queryInlineCard = (): HTMLElement | null =>
  screen.queryByRole("complementary", { name: "Thread card" });

const findToggle = (): HTMLElement => screen.getByRole("button", { name: "Thread card" });

describe("the Thread Card", () => {
  it("sits inline beside the transcript with the runner, the branch, the Changes and the other thread", async () => {
    await openApp(`/threads/${SESSION_ID}`, 1400);
    const card = await screen.findByRole("complementary", { name: "Thread card" });

    expect(within(card).getByRole("button", { name: "moss, workspace details" }).title).toBe(
      "This thread works on moss, which is online.",
    );
    const branch = within(card).getByRole("button", {
      name: "hercule/thread-3f1, workspace details",
    });
    expect(branch.textContent).toBe("hercule/thread-3f1" + "2 to push");
    expect(within(card).getByRole("button", { name: /^Changes/ }).textContent).toBe("Changes+79−5");
    const sibling = within(card).getByRole("link", { name: /Write the retry runbook/ });
    expect(sibling.getAttribute("href")).toBe(`/threads/${THREAD_FIXTURES.waiting.session.id}`);
    expect(sibling.textContent).toContain("Approval");
    expect(within(card).getByRole("button", { name: /1 subagent/ }).title).toBe(
      "This thread has 1 subagent, 1 working.",
    );
    // The transcript and the composer keep clear of it, and the toggle is pressed.
    expect(card.closest(".thread-split")!.classList.contains("has-inline-card")).toBe(true);
    expect(findToggle().getAttribute("aria-pressed")).toBe("true");
  });

  it("does not draw again for the session's once-a-second push of usage, tool calls and activity", async () => {
    const { live, changeSession } = await openApp(`/threads/${SESSION_ID}`, 1400);
    await screen.findByRole("complementary", { name: "Thread card" });
    await live.waitForFirstPushes();
    const before = cardRenders.count;

    for (const second of [1, 2, 3]) {
      changeSession({
        ...THREAD.session,
        toolCalls: THREAD.session.toolCalls + second,
        lastActivityAt: `2026-09-10T09:10:0${String(second)}.000Z`,
        usage: { inputTokens: 1000 * second, outputTokens: 10 * second },
      });
      act(() => {
        live.pushInvalidation("session", [SESSION_ID]);
      });
      await live.waitForFirstPushes();
    }
    // A change the card draws does draw it, so the reads above did answer.
    changeSession({ ...THREAD.session, subagentCounts: { total: 2, running: 1 } });
    act(() => {
      live.pushInvalidation("session", [SESSION_ID]);
    });
    await screen.findByRole("button", { name: /2 subagents/ });

    expect(cardRenders.count - before).toBe(1);
  });

  it("counts the comments that wait on the user on Changes and the sibling that wrote them, and draws nothing for an edit", async () => {
    const reviewer = THREAD_FIXTURES.waiting.session.id;
    const finding = (id: string, body: string): ReviewComment => ({
      id,
      sessionId: SESSION_ID,
      anchor: {
        kind: "workspaceDiff",
        checkoutId: WORKSPACE.checkouts[0]!.checkoutId,
        path: "src/webhooks/retry.ts",
        side: "new",
        startLine: 3,
        endLine: 3,
        excerpt: "retry();",
      },
      body,
      state: "open",
      createdAt: "2026-09-10T09:10:00.000Z",
      createdBy: `session:${reviewer}`,
      updatedAt: "2026-09-10T09:10:00.000Z",
    });
    let comments = [
      finding("01a23c00-0000-7000-8000-0000000000c1", "Back off between retries."),
      finding("01a23c00-0000-7000-8000-0000000000c2", "Cap the retries at five."),
    ];
    const { live } = await openApp(`/threads/${SESSION_ID}`, 1400, {
      handlers: {
        [`GET /api/v1/sessions/${SESSION_ID}/review-comments`]: () => ({
          body: { items: comments },
        }),
      },
    });
    const card = await screen.findByRole("complementary", { name: "Thread card" });

    const changes = await within(card).findByRole("button", { name: /^Changes/ });
    expect(
      within(changes).getByRole("img", { name: "2 review comments wait on you" }),
    ).not.toBeNull();
    expect(changes.title).toContain("2 review comments wait on you.");
    const sibling = within(card).getByRole("link", { name: /Write the retry runbook/ });
    expect(
      within(sibling).getByRole("img", { name: "2 review comments wait on you" }),
    ).not.toBeNull();

    // A comment's new text changes no count, so the card does not draw again.
    await live.waitForFirstPushes();
    const before = cardRenders.count;
    comments = [comments[0]!, { ...comments[1]!, body: "Cap the retries at three." }];
    act(() => {
      live.pushInvalidation("reviewComment", [SESSION_ID]);
    });
    await live.waitForFirstPushes();
    expect(cardRenders.count).toBe(before);

    // Including one leaves one waiting.
    comments = [comments[0]!, { ...comments[1]!, state: "included" }];
    act(() => {
      live.pushInvalidation("reviewComment", [SESSION_ID]);
    });
    await within(changes).findByRole("img", { name: "1 review comment waits on you" });
  });

  it("opens Changes from its row, switches toggle to popover, and persists hiding via toggle", async () => {
    await openApp(`/threads/${SESSION_ID}`, 1400);
    const card = await screen.findByRole("complementary", { name: "Thread card" });
    const { result } = renderHook(() => useSidePaneLayout(WORK_KEY));

    await userEvent.click(findToggle());
    expect(queryInlineCard()).toBeNull();
    expect(localStorage.getItem("hercule.thread-card.shown")).toBe("false");
    await userEvent.click(findToggle());
    const restored = await screen.findByRole("complementary", { name: "Thread card" });

    await userEvent.click(within(restored).getByRole("button", { name: /^Changes/ }));
    expect(result.current.layout.shown).toEqual({
      kind: "changes",
      workspaceId: WORKSPACE.id,
      checkoutId: WORKSPACE.checkouts[0]!.checkoutId,
    });
    await waitFor(() => {
      expect(queryInlineCard()).toBeNull();
    });
    expect(findToggle().getAttribute("aria-pressed")).toBe("false");
    expect(findToggle().getAttribute("popovertarget")).not.toBeNull();
    expect(card).toBeTruthy();
  });

  it("floats over a narrow chat and closes on row click or menu accelerator", async () => {
    const { fake } = await openApp(`/threads/${SESSION_ID}`, 1000);
    await screen.findByRole("textbox");
    expect(queryInlineCard()).toBeNull();
    const popover = document.getElementById(findToggle().getAttribute("popovertarget")!)!;
    expect(popover.childElementCount).toBe(0);
    const hide = vi.spyOn(popover, "hidePopover");

    fireEvent(
      popover,
      Object.assign(new Event("toggle"), { newState: "open", oldState: "closed" }),
    );
    expect(findToggle().getAttribute("aria-pressed")).toBe("true");
    act(() => {
      fake.sendMenuCommand("toggleChanges");
    });
    await screen.findByRole("complementary", { name: "Side pane" });
    expect(hide).toHaveBeenCalled();
  });

  describe("its agent rows", () => {
    const WAITING = THREAD_FIXTURES.waiting.session;
    const SECOND: Session = {
      ...WAITING,
      id: "01a23c00-0000-7000-8000-0000000000b2",
      title: "Audit the retry policy",
      role: "review",
      status: "idle",
      openRequests: [],
      openPermissionRequests: [],
    };
    const RESTING_WAITING: Session = {
      ...WAITING,
      openRequests: [],
      openPermissionRequests: [],
    };
    const withSiblings = (...siblings: Session[]): Session[] => [
      ...SIDEBAR_FIXTURE.threads.filter((each) => each.id !== WAITING.id),
      ...siblings,
    ];
    const names = (card: HTMLElement): (string | null | undefined)[] =>
      within(card)
        .getAllByRole("link", { name: /Write the retry runbook|Audit the retry policy/ })
        .map((link) => link.querySelector(".agent-line-name")?.textContent);

    it("shows agent titles, roles, waiting/busy tones, and links subagents to their page", async () => {
      const busy: Session = { ...SECOND, status: "busy", openRequests: [] };
      await openApp(`/threads/${SESSION_ID}`, 1400, {
        threads: withSiblings(WAITING, busy),
        handlers: {
          "GET /api/v1/settings": {
            body: { controller: {}, user: { "ui.threadCard.subagents": true } },
          },
        },
      });
      const card = await screen.findByRole("complementary", { name: "Thread card" });

      const waitingRow = within(card).getByRole("link", { name: /Write the retry runbook/ });
      expect(waitingRow.querySelector(".agent-line-end")?.textContent).toBe("Approval");
      expect(waitingRow.querySelector(".agent-line-pip")?.getAttribute("data-tone")).toBe("need");

      const busyRow = within(card).getByRole("link", { name: /Audit the retry policy/ });
      expect(busyRow.querySelector(".agent-line-mark")?.textContent).toBe("review");
      expect(busyRow.querySelector(".agent-line-pip")?.getAttribute("data-tone")).toBe("live");
      expect(busyRow.querySelector(".agent-line-end")).toBeNull();
      // Both threads run the same model, so neither row names it.
      expect(within(card).queryByText("Sonnet")).toBeNull();

      const subagentRow = await within(card).findByRole("link", {
        name: new RegExp(nameSubagent(FIXTURE_SUBAGENT)),
      });
      expect(subagentRow.getAttribute("href")).toBe(
        `/threads/${SESSION_ID}/subagents/${FIXTURE_SUBAGENT.id}`,
      );
    });

    const onModel = (session: Session, model: string): Session => ({
      ...session,
      modelSelection: { model, options: {} },
    });

    it("names the model beside the mark where two threads behind one mark run different models", async () => {
      await openApp(`/threads/${SESSION_ID}`, 1400, {
        threads: withSiblings(
          onModel(WAITING, "claude-sonnet-5"),
          onModel(SECOND, "claude-opus-5"),
        ),
      });
      const card = await screen.findByRole("complementary", { name: "Thread card" });
      const rowOf = (name: RegExp): HTMLElement => within(card).getByRole("link", { name });
      expect(within(rowOf(/Write the retry runbook/)).getByText("Sonnet")).toBeTruthy();
      expect(within(rowOf(/Audit the retry policy/)).getByText("Opus")).toBeTruthy();
    });

    it("compares the rows by the mark they draw, so pi on Anthropic is told apart from Claude Code", async () => {
      // pi has no mark of its own, so on the Anthropic account it draws Claude's, as Claude Code does.
      await openApp(`/threads/${SESSION_ID}`, 1400, {
        threads: withSiblings(onModel(WAITING, "claude-sonnet-5"), {
          ...onModel(SECOND, "claude-opus-5"),
          harnessId: "pi/pi",
        }),
      });
      const card = await screen.findByRole("complementary", { name: "Thread card" });
      const rowOf = (name: RegExp): HTMLElement => within(card).getByRole("link", { name });
      expect(within(rowOf(/Write the retry runbook/)).getByText("Sonnet")).toBeTruthy();
      expect(within(rowOf(/Audit the retry policy/)).getByText("Opus")).toBeTruthy();
    });

    it("opens an agent's card after the pointer rests on its row, and a press, Esc or leaving closes it", async () => {
      await openApp(`/threads/${SESSION_ID}`, 1400, { threads: withSiblings(WAITING, SECOND) });
      const card = await screen.findByRole("complementary", { name: "Thread card" });
      const row = within(card).getByRole("link", { name: /Write the retry runbook/ });
      // The card is hidden from assistive technology, so it is found by its text.
      const findCard = (): HTMLElement | null =>
        screen.queryByText("Asks for approval")?.closest<HTMLElement>("[popover]") ?? null;
      // The row keeps its whole story as its description, so the card is not read out twice.
      expect(row.getAttribute("aria-description")).toContain(
        "waits on you (approval): Run git push?",
      );

      await userEvent.hover(row);
      expect(findCard()).toBeNull();
      await waitFor(() => {
        expect(findCard()).not.toBeNull();
      });
      const hover = findCard()!;
      expect(hover.getAttribute("aria-hidden")).toBe("true");
      expect(within(hover).getByText("Write the retry runbook")).toBeTruthy();
      expect(within(hover).getByText(/Claude Sonnet 5/)).toBeTruthy();
      expect(within(hover).getByText("Run git push?")).toBeTruthy();

      // Esc closes a card the pointer opened while the focus is elsewhere, as in the composer,
      // and takes the key, so nothing around the card closes with it.
      const composer = screen.getByRole("textbox");
      composer.focus();
      expect(fireEvent.keyDown(composer, { key: "Escape" })).toBe(false);
      expect(findCard()).toBeNull();

      await userEvent.unhover(row);
      await userEvent.hover(row);
      await waitFor(() => {
        expect(findCard()).not.toBeNull();
      });
      fireEvent.pointerDown(row);
      expect(findCard()).toBeNull();

      await userEvent.unhover(row);
      expect(findCard()).toBeNull();
    });

    it("holds row order while hovered, focused, or pressed, and reorders on release or window blur", async () => {
      const threads = withSiblings(WAITING, SECOND);
      const { live } = await openApp(`/threads/${SESSION_ID}`, 1400, { threads });
      const card = await screen.findByRole("complementary", { name: "Thread card" });
      expect(names(card)).toEqual(["Write the retry runbook", "Audit the retry policy"]);
      await live.waitForFirstPushes();

      const group = card.querySelector<HTMLElement>(".thread-card-group:last-child")!;
      await userEvent.hover(group);
      threads[threads.findIndex((each) => each.id === WAITING.id)] = RESTING_WAITING;
      threads[threads.findIndex((each) => each.id === SECOND.id)] = {
        ...SECOND,
        openRequests: [FIXTURE_APPROVAL_REQUEST],
      };
      act(() => {
        live.pushInvalidation("session", [WAITING.id, SECOND.id]);
      });
      await waitFor(() => {
        expect(
          within(card)
            .getByRole("link", { name: /Audit the retry policy/ })
            .querySelector(".agent-line-end")?.textContent,
        ).toBe("Approval");
      });
      expect(names(card)).toEqual(["Write the retry runbook", "Audit the retry policy"]);

      await userEvent.unhover(group);
      await waitFor(() => {
        expect(names(card)).toEqual(["Audit the retry policy", "Write the retry runbook"]);
      });
    });

    it("keeps a thread that leaves a shown place empty while hovered instead of folding up the next one", async () => {
      const rested = (index: number): Session => ({
        ...SECOND,
        id: `01a23c00-0000-7000-8000-0000000000c${String(index)}`,
        title: `Agent ${String(index)}`,
        role: null,
        lastActivityAt: `2026-12-05T09:0${String(9 - index)}:00.000Z`,
      });
      const six = [1, 2, 3, 4, 5, 6].map(rested);
      const threads = withSiblings(...six);
      const { live } = await openApp(`/threads/${SESSION_ID}`, 1400, { threads });
      const card = await screen.findByRole("complementary", { name: "Thread card" });
      await live.waitForFirstPushes();
      const agents = (): string[] =>
        within(card)
          .queryAllByRole("link", { name: /^Agent \d/ })
          .map((link) => link.querySelector(".agent-line-name")?.textContent ?? "");
      expect(agents()).toEqual(["Agent 1", "Agent 2", "Agent 3", "Agent 4", "Agent 5"]);

      await userEvent.hover(card.querySelector(".thread-card-group:last-child")!);
      threads.splice(
        threads.findIndex((each) => each.id === six[1]!.id),
        1,
      );
      act(() => {
        live.pushInvalidation("session", [six[1]!.id]);
      });

      await waitFor(() => {
        expect(agents()).toEqual(["Agent 1", "Agent 3", "Agent 4", "Agent 5"]);
      });
      expect(within(card).getByRole("button", { name: "1 at rest" })).toBeTruthy();

      await userEvent.unhover(card.querySelector(".thread-card-group:last-child")!);
      await waitFor(() => {
        expect(agents()).toEqual(["Agent 1", "Agent 3", "Agent 4", "Agent 5", "Agent 6"]);
      });
    });
  });

  it("keeps a thread's own subagents folded when its sibling unfolded its own", async () => {
    const sibling: Session = {
      ...THREAD_FIXTURES.waiting.session,
      subagentCounts: { total: 1, running: 0 },
    };
    const threads = SIDEBAR_FIXTURE.threads.map((each) =>
      each.id === sibling.id ? sibling : each,
    );
    await openApp(`/threads/${SESSION_ID}`, 1400, {
      threads,
      handlers: { [`GET /api/v1/sessions/${sibling.id}`]: { body: sibling } },
    });
    const card = await screen.findByRole("complementary", { name: "Thread card" });
    const own = (): HTMLElement =>
      within(screen.getByRole("complementary", { name: "Thread card" })).getByRole("button", {
        name: "This thread's subagents",
      });

    await userEvent.click(own());
    expect(own().getAttribute("aria-expanded")).toBe("true");
    await userEvent.click(within(card).getByRole("link", { name: /Write the retry runbook/ }));

    await within(await screen.findByRole("complementary", { name: "Thread card" })).findByRole(
      "link",
      { name: /Fix flaky webhook tests/ },
    );
    expect(own().getAttribute("aria-expanded")).toBe("false");
  });

  it("prefetches a sibling's subagents on hover, opens fold, restores focus to chevron on close, and keeps closed fold inert", async () => {
    const sibling: Session = {
      ...THREAD_FIXTURES.waiting.session,
      subagentCounts: { total: 1, running: 0 },
    };
    const threads = SIDEBAR_FIXTURE.threads.map((each) =>
      each.id === sibling.id ? sibling : each,
    );
    const { calls } = await openApp(`/threads/${SESSION_ID}`, 1400, {
      threads,
      handlers: {
        [`GET /api/v1/sessions/${sibling.id}`]: { body: sibling },
        [`GET /api/v1/sessions/${sibling.id}/subagents`]: {
          body: { items: [FIXTURE_SUBAGENT] },
        },
      },
    });
    const card = await screen.findByRole("complementary", { name: "Thread card" });
    const chevron = within(card).getByRole("button", { name: /^Subagents of / });
    const reads = (): number =>
      calls.filter((call) => call.path === `/api/v1/sessions/${sibling.id}/subagents`).length;

    expect(reads()).toBe(0);
    await userEvent.hover(chevron);
    await waitFor(() => {
      expect(reads()).toBe(1);
    });

    await userEvent.click(chevron);
    expect(chevron.getAttribute("aria-expanded")).toBe("true");
    const row = await within(card).findByRole("link", {
      name: new RegExp(nameSubagent(FIXTURE_SUBAGENT)),
    });
    const body = row.closest(".thread-card-fold")!;
    expect(body.hasAttribute("data-open")).toBe(true);
    expect(body.hasAttribute("inert")).toBe(false);

    act(() => {
      row.focus();
    });
    fireEvent.click(chevron);
    expect(chevron.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(chevron);
    expect(body.hasAttribute("inert")).toBe(true);
  });

  it("shows read error in sibling subagent fold and retries on reopen", async () => {
    const sibling: Session = {
      ...THREAD_FIXTURES.waiting.session,
      subagentCounts: { total: 1, running: 0 },
    };
    const threads = SIDEBAR_FIXTURE.threads.map((each) =>
      each.id === sibling.id ? sibling : each,
    );
    let failing = true;
    const { calls } = await openApp(`/threads/${SESSION_ID}`, 1400, {
      threads,
      retryFailedReads: false,
      handlers: {
        [`GET /api/v1/sessions/${sibling.id}`]: { body: sibling },
        [`GET /api/v1/sessions/${sibling.id}/subagents`]: () =>
          failing
            ? { status: 500, body: buildErrorBody("internal", "The database is locked.") }
            : { body: { items: [FIXTURE_SUBAGENT] } },
      },
    });
    const card = await screen.findByRole("complementary", { name: "Thread card" });
    const chevron = within(card).getByRole("button", { name: /^Subagents of / });
    const reads = (): number =>
      calls.filter((call) => call.path === `/api/v1/sessions/${sibling.id}/subagents`).length;

    await userEvent.click(chevron);
    expect(await within(card).findByText("Could not read the subagents")).toBeTruthy();
    await userEvent.click(chevron);

    failing = false;
    const before = reads();
    await userEvent.click(chevron);
    expect(
      await within(card).findByRole("link", { name: new RegExp(nameSubagent(FIXTURE_SUBAGENT)) }),
    ).toBeTruthy();
    expect(reads()).toBeGreaterThan(before);
  });

  it("never opens a fold that was closed again before its rows came", async () => {
    const sibling: Session = {
      ...THREAD_FIXTURES.waiting.session,
      subagentCounts: { total: 1, running: 0 },
    };
    const threads = SIDEBAR_FIXTURE.threads.map((each) =>
      each.id === sibling.id ? sibling : each,
    );
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await openApp(`/threads/${SESSION_ID}`, 1400, {
      threads,
      handlers: {
        [`GET /api/v1/sessions/${sibling.id}`]: { body: sibling },
        [`GET /api/v1/sessions/${sibling.id}/subagents`]: async () => {
          await held;
          return { body: { items: [FIXTURE_SUBAGENT] } };
        },
      },
    });
    const card = await screen.findByRole("complementary", { name: "Thread card" });
    const chevron = within(card).getByRole("button", { name: /^Subagents of / });

    await userEvent.click(chevron);
    expect(chevron.getAttribute("aria-expanded")).toBe("true");
    await userEvent.click(chevron);
    expect(chevron.getAttribute("aria-expanded")).toBe("false");
    release();
    await act(async () => {
      await held;
    });

    expect(card.querySelector(".thread-card-fold")).toBeNull();
  });

  it("closes before Esc leaves the maximized side pane", async () => {
    await openApp(`/threads/${SESSION_ID}`, 1400);
    await screen.findByRole("textbox");
    const { result } = renderHook(() => useSidePaneLayout(WORK_KEY));
    act(() => {
      result.current.changeLayout((layout) => ({ ...layout, open: true, maximized: true }));
    });
    const popover = document.getElementById(findToggle().getAttribute("popovertarget")!)!;
    // jsdom never matches `:popover-open`: the open card is answered here as a browser would.
    let open = true;
    const querySelector = document.querySelector.bind(document);
    vi.spyOn(document, "querySelector").mockImplementation((selectors: string) =>
      open && selectors.includes(":popover-open") ? popover : querySelector(selectors),
    );

    // The browser closes the open popover on this Esc; the pane stays maximized.
    await userEvent.keyboard("{Escape}");
    expect(result.current.layout.maximized).toBe(true);

    open = false;
    await userEvent.keyboard("{Escape}");
    expect(result.current.layout.maximized).toBe(false);
  });

  it("is left out with its toggle on a subagent's page, which reads nothing for it", async () => {
    const taskId = "01a06d02-7900-7000-8000-000000000001";
    const { calls } = await openApp(
      `/threads/${SESSION_ID}/subagents/${FIXTURE_SUBAGENT.id}`,
      1400,
      { session: { ...THREAD.session, taskId } },
    );
    await screen.findByRole("button", { name: "Side pane" });

    expect(queryInlineCard()).toBeNull();
    expect(screen.queryByRole("button", { name: "Thread card" })).toBeNull();
    // The card's own reads: its Task, what the Task links, and the settings. The
    // shell read the settings once as it loaded, which is the only read of them.
    expect(calls.filter((call) => call.path.includes(`/tasks/${taskId}`))).toEqual([]);
    expect(calls.filter((call) => call.path === "/api/v1/settings")).toHaveLength(1);
  });

  it("is inline at the thread's first paint when it holds only the Task, so the composer never moves for it", async () => {
    const failed = THREAD_FIXTURES.failed.session;
    const task: Task = {
      id: "01a06d02-7900-7000-8000-000000000002",
      title: "Fix the checkout test",
      description: "",
      leadSessionId: failed.id,
      status: "open",
      stage: "building",
      priority: "normal",
      labels: [],
      provenance: [],
      createdAt: failed.createdAt,
      updatedAt: failed.createdAt,
      statusChangedAt: failed.createdAt,
      stageChangedAt: failed.createdAt,
    };
    const session = { ...failed, taskId: task.id };
    // The Task answers a while after the thread's own reads.
    const later =
      <A,>(answer: A) =>
      async (): Promise<A> => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return answer;
      };
    stubElementSize(1400, 800);
    stubApi({
      ...buildSidebarHandlers({ ...SIDEBAR_FIXTURE, accounts: [FIXTURE_ACCOUNT] }),
      ...buildThreadHandlers({ ...THREAD_FIXTURES.failed, session }),
      [`GET /api/v1/tasks/${task.id}`]: later({ body: task }),
      [`GET /api/v1/tasks/${task.id}/external-entities`]: later({ body: { items: [] } }),
    });
    const fake = createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" });
    await renderApp(fake, { path: `/threads/${session.id}` });

    const field = await screen.findByRole("textbox");

    // In the same frame as the composer, never after it.
    const card = queryInlineCard();
    expect(card?.textContent).toContain("Linked");
    expect(field.closest(".thread-split")!.classList.contains("has-inline-card")).toBe(true);
  });

  it("is not drawn, and its toggle is disabled, for a thread with nothing to show", async () => {
    stubElementSize(1400, 800);
    stubApi({
      ...buildSidebarHandlers({ ...SIDEBAR_FIXTURE, accounts: [FIXTURE_ACCOUNT] }),
      ...buildThreadHandlers(THREAD_FIXTURES.failed),
    });
    const fake = createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" });
    await renderApp(fake, { path: `/threads/${THREAD_FIXTURES.failed.session.id}` });
    await screen.findByRole("textbox");

    expect(queryInlineCard()).toBeNull();
    expect((findToggle() as HTMLButtonElement).disabled).toBe(true);
  });
});
