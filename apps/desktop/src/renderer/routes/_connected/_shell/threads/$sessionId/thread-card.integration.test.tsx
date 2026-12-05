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
import type { ReviewComment, Session, Subagent, Task, Workspace } from "@hercule/contract";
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

  it("opens the Changes tab from its row, and leaves the chat for the side pane", async () => {
    await openApp(`/threads/${SESSION_ID}`, 1400);
    const card = await screen.findByRole("complementary", { name: "Thread card" });
    const { result } = renderHook(() => useSidePaneLayout(WORK_KEY));

    await userEvent.click(within(card).getByRole("button", { name: /^Changes/ }));

    expect(result.current.layout.shown).toEqual({
      kind: "changes",
      workspaceId: WORKSPACE.id,
      checkoutId: WORKSPACE.checkouts[0]!.checkoutId,
    });
    await waitFor(() => {
      expect(queryInlineCard()).toBeNull();
    });
    // With the pane open, the toggle floats the card as a popover instead.
    expect(findToggle().getAttribute("aria-pressed")).toBe("false");
    expect(findToggle().getAttribute("popovertarget")).not.toBeNull();
  });

  it("hides with its toggle, and stays hidden on this machine", async () => {
    await openApp(`/threads/${SESSION_ID}`, 1400);
    await screen.findByRole("complementary", { name: "Thread card" });

    await userEvent.click(findToggle());

    expect(queryInlineCard()).toBeNull();
    expect(findToggle().getAttribute("aria-pressed")).toBe("false");
    expect(localStorage.getItem("hercule.thread-card.shown")).toBe("false");
    expect(document.querySelector(".thread-split")!.classList.contains("has-inline-card")).toBe(
      false,
    );
  });

  it("floats over a narrow chat, draws its rows while open, and closes when a row opens a surface", async () => {
    await openApp(`/threads/${SESSION_ID}`, 1000);
    await screen.findByRole("textbox");
    expect(queryInlineCard()).toBeNull();
    const popover = document.getElementById(findToggle().getAttribute("popovertarget")!)!;
    expect(popover.childElementCount).toBe(0);
    const hide = vi.spyOn(popover, "hidePopover");

    // jsdom has no popover API: the browser's toggle event is played here.
    fireEvent(
      popover,
      Object.assign(new Event("toggle"), { newState: "open", oldState: "closed" }),
    );
    expect(findToggle().getAttribute("aria-pressed")).toBe("true");
    const changes = within(popover).getByRole("button", { name: /^Changes/, hidden: true });
    await userEvent.click(changes, { pointerEventsCheck: 0 });

    expect(hide).toHaveBeenCalled();
  });

  it("closes when the menu opens the side pane on another surface", async () => {
    const { fake } = await openApp(`/threads/${SESSION_ID}`, 1000);
    await screen.findByRole("textbox");
    const popover = document.getElementById(findToggle().getAttribute("popovertarget")!)!;
    fireEvent(
      popover,
      Object.assign(new Event("toggle"), { newState: "open", oldState: "closed" }),
    );
    const hide = vi.spyOn(popover, "hidePopover");

    // No press outside the card: the menu's accelerator opens Changes.
    act(() => {
      fake.sendMenuCommand("toggleChanges");
    });

    await screen.findByRole("complementary", { name: "Side pane" });
    expect(hide).toHaveBeenCalled();
  });

  describe("its agent rows", () => {
    const WAITING = THREAD_FIXTURES.waiting.session;
    /** A second thread of the work, at rest, in the review role. */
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

    it("shows a thread's title, its role and the mark the composer draws beside its model", async () => {
      await openApp(`/threads/${SESSION_ID}`, 1400, {
        threads: withSiblings(WAITING, { ...SECOND, harnessId: "pi/pi" }),
      });
      const card = await screen.findByRole("complementary", { name: "Thread card" });

      const row = within(card).getByRole("link", { name: /Audit the retry policy/ });

      expect(row.querySelector(".agent-line-name")?.textContent).toBe("Audit the retry policy");
      expect(row.querySelector(".agent-line-mark")?.textContent).toBe("review");
      // The open thread runs in Claude Code, the other runs Claude in pi, which
      // has no mark: the row still draws Claude's mark, as the model pill
      // does, not the mark of the provider, Anthropic.
      const pillMark = document.querySelector(".pick--model svg path")?.getAttribute("d");
      expect(pillMark).toBeTruthy();
      expect(row.querySelector(".agent-line-glyph svg path")?.getAttribute("d")).toBe(pillMark);
      expect(row.querySelector(".agent-line-end")?.textContent).toMatch(/^(now|\d+[mhdw])$/);
    });

    it("says what a thread waits for at its end, with a pip on its mark", async () => {
      await openApp(`/threads/${SESSION_ID}`, 1400, { threads: withSiblings(WAITING, SECOND) });
      const card = await screen.findByRole("complementary", { name: "Thread card" });

      const row = within(card).getByRole("link", { name: /Write the retry runbook/ });

      expect(row.querySelector(".agent-line-end")?.textContent).toBe("Approval");
      expect(row.querySelector(".agent-line-pip")?.getAttribute("data-tone")).toBe("need");
    });

    it("says a working thread by the pip on its mark alone, with no word at its end", async () => {
      const busy: Session = { ...SECOND, status: "busy", openRequests: [] };
      await openApp(`/threads/${SESSION_ID}`, 1400, { threads: withSiblings(WAITING, busy) });
      const card = await screen.findByRole("complementary", { name: "Thread card" });

      const row = within(card).getByRole("link", { name: /Audit the retry policy/ });

      expect(row.querySelector(".agent-line-pip")?.getAttribute("data-tone")).toBe("live");
      expect(row.querySelector(".agent-line-end")).toBeNull();
    });

    it("keeps the rows in their order while the pointer is over the group, and reorders when it leaves", async () => {
      const threads = withSiblings(WAITING, SECOND);
      const { live } = await openApp(`/threads/${SESSION_ID}`, 1400, { threads });
      const card = await screen.findByRole("complementary", { name: "Thread card" });
      expect(names(card)).toEqual(["Write the retry runbook", "Audit the retry policy"]);
      await live.waitForFirstPushes();

      await userEvent.hover(card.querySelector(".thread-card-group:last-child")!);
      // The first thread comes to rest, and the second one asks.
      threads[threads.findIndex((each) => each.id === WAITING.id)] = RESTING_WAITING;
      threads[threads.findIndex((each) => each.id === SECOND.id)] = {
        ...SECOND,
        openRequests: [FIXTURE_APPROVAL_REQUEST],
      };
      act(() => {
        live.pushInvalidation("session", [WAITING.id, SECOND.id]);
      });
      // What a row says is live: the second thread now asks.
      await waitFor(() => {
        expect(
          within(card)
            .getByRole("link", { name: /Audit the retry policy/ })
            .querySelector(".agent-line-end")?.textContent,
        ).toBe("Approval");
      });
      expect(names(card)).toEqual(["Write the retry runbook", "Audit the retry policy"]);

      await userEvent.unhover(card.querySelector(".thread-card-group:last-child")!);
      await waitFor(() => {
        expect(names(card)).toEqual(["Audit the retry policy", "Write the retry runbook"]);
      });
    });

    describe("held still", () => {
      const AT = ["2026-12-05T09:00:00.000Z", "2026-12-05T08:00:00.000Z"] as const;
      /** The two threads at rest with the runbook first; `change` lets the audit ask, which moves it to the top. */
      const startHeld = async () => {
        const threads = withSiblings({ ...RESTING_WAITING, lastActivityAt: AT[0] }, SECOND);
        const { live } = await openApp(`/threads/${SESSION_ID}`, 1400, { threads });
        const card = await screen.findByRole("complementary", { name: "Thread card" });
        await live.waitForFirstPushes();
        expect(names(card)).toEqual(["Write the retry runbook", "Audit the retry policy"]);
        const group = card.querySelector<HTMLElement>(".thread-card-group:last-child")!;
        const change = async (): Promise<void> => {
          threads[threads.findIndex((each) => each.id === SECOND.id)] = {
            ...SECOND,
            openRequests: [FIXTURE_APPROVAL_REQUEST],
          };
          act(() => {
            live.pushInvalidation("session", [SECOND.id]);
          });
          // What a row says is live, so it shows at once, in the old place.
          await waitFor(() => {
            expect(
              within(card)
                .getByRole("link", { name: /Audit the retry policy/ })
                .querySelector(".agent-line-end")?.textContent,
            ).toBe("Approval");
          });
        };
        const link = within(card).getByRole("link", { name: /Write the retry runbook/ });
        return { card, group, change, link };
      };
      const expectReordered = async (card: HTMLElement): Promise<void> => {
        await waitFor(() => {
          expect(names(card)).toEqual(["Audit the retry policy", "Write the retry runbook"]);
        });
      };

      /** Answers `:focus-visible` as a browser would: true for what a key moved, false for a press. */
      const stubFocusVisible = (visible: boolean): void => {
        // oxlint-disable-next-line typescript/unbound-method -- called with `this` below
        const matches = Element.prototype.matches;
        vi.spyOn(Element.prototype, "matches").mockImplementation(function (
          this: Element,
          selector: string,
        ) {
          return selector === ":focus-visible"
            ? visible && this === document.activeElement
            : matches.call(this, selector);
        });
      };

      it("reorders when the window loses the focus, which may leave no pointerleave", async () => {
        const { card, group, change } = await startHeld();
        await userEvent.hover(group);
        await change();
        expect(names(card)).toEqual(["Write the retry runbook", "Audit the retry policy"]);

        fireEvent.blur(window);

        await expectReordered(card);
      });

      it("holds while the keyboard focus is inside the group, and reorders when it leaves", async () => {
        stubFocusVisible(true);
        const { card, change, link } = await startHeld();
        act(() => {
          link.focus();
        });
        await change();
        expect(names(card)).toEqual(["Write the retry runbook", "Audit the retry policy"]);

        act(() => {
          link.blur();
        });

        await expectReordered(card);
      });

      it("ends the focus hold when focus arrives outside the group, though the focused row fired no blur", async () => {
        stubFocusVisible(true);
        const { card, change, link } = await startHeld();
        act(() => {
          link.focus();
        });
        await change();
        expect(names(card)).toEqual(["Write the retry runbook", "Audit the retry policy"]);

        // A removed row's focus is lost with no blur: only the next focus tells.
        fireEvent.focusIn(document.body);

        await expectReordered(card);
      });

      it("does not hold for a press of the secondary button, which may leave no pointerup", async () => {
        const { card, change, link } = await startHeld();
        fireEvent.pointerDown(link, { button: 2 });

        await change();

        await expectReordered(card);
      });

      it("does not hold for the focus a press left on a row", async () => {
        stubFocusVisible(false);
        const { card, change, link } = await startHeld();
        fireEvent.pointerDown(link);
        act(() => {
          link.focus();
        });
        fireEvent.pointerUp(link);
        expect(document.activeElement).toBe(link);

        await change();

        await expectReordered(card);
      });

      it("holds a press that is dragged out of the group until it is released", async () => {
        const { card, group, change, link } = await startHeld();
        await userEvent.hover(link);
        fireEvent.pointerDown(link);
        await userEvent.unhover(group);
        await change();
        expect(names(card)).toEqual(["Write the retry runbook", "Audit the retry policy"]);

        fireEvent.pointerUp(document.body);

        await expectReordered(card);
      });

      it("keeps a thread that leaves a shown place empty instead of folding up the next one", async () => {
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
        expect(within(card).getByRole("button", { name: "1 at rest" })).toBeTruthy();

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
        // Agent 6 stays behind its fold.
        expect(within(card).getByRole("button", { name: "1 at rest" })).toBeTruthy();

        await userEvent.unhover(card.querySelector(".thread-card-group:last-child")!);

        await waitFor(() => {
          expect(agents()).toEqual(["Agent 1", "Agent 3", "Agent 4", "Agent 5", "Agent 6"]);
        });
        expect(within(card).queryByRole("button", { name: /at rest/ })).toBeNull();
      });
    });

    it("opens the page of one of the thread's own subagents, not the Subagents tab", async () => {
      await openApp(`/threads/${SESSION_ID}`, 1400, {
        handlers: {
          "GET /api/v1/settings": {
            body: { controller: {}, user: { "ui.threadCard.subagents": true } },
          },
        },
      });
      const card = await screen.findByRole("complementary", { name: "Thread card" });

      const row = await within(card).findByRole("link", {
        name: new RegExp(nameSubagent(FIXTURE_SUBAGENT)),
      });

      expect(row.getAttribute("href")).toBe(
        `/threads/${SESSION_ID}/subagents/${FIXTURE_SUBAGENT.id}`,
      );
    });
  });

  it("draws a subagent's own mark and the model's name only when its model differs from its thread's", async () => {
    const other: Subagent = {
      ...FIXTURE_SUBAGENT,
      id: "agent-2",
      description: "Audit the retry policy",
      model: "claude-opus-5",
    };
    const same: Subagent = {
      ...FIXTURE_SUBAGENT,
      id: "agent-3",
      description: "Read the webhook logs",
      model: THREAD.session.modelSelection.model,
    };
    await openApp(`/threads/${SESSION_ID}`, 1400, {
      handlers: {
        "GET /api/v1/settings": {
          body: { controller: {}, user: { "ui.threadCard.subagents": true } },
        },
        [`GET /api/v1/sessions/${SESSION_ID}/subagents`]: { body: { items: [other, same] } },
      },
    });
    const card = await screen.findByRole("complementary", { name: "Thread card" });

    const differing = await within(card).findByRole("link", { name: /Audit the retry policy/ });
    const alike = within(card).getByRole("link", { name: /Read the webhook logs/ });

    expect(differing.querySelector(".agent-line-glyph svg")).not.toBeNull();
    expect(differing.title).toContain("Runs Claude Opus 5.");
    expect(alike.querySelector(".agent-line-glyph svg")).toBeNull();
    expect(alike.querySelector(".agent-line-glyph")).not.toBeNull();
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

  it("reads a sibling's subagents as the chevron is reached, draws them open at once, and keeps them drawn, inert, when the fold closes", async () => {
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

    // Nothing is read, and no body is drawn, while the fold has not been reached.
    expect(reads()).toBe(0);
    expect(card.querySelector(".thread-card-fold")).toBeNull();
    await userEvent.hover(chevron);
    await waitFor(() => {
      expect(reads()).toBe(1);
    });
    expect(card.querySelector(".thread-card-fold")).toBeNull();

    await userEvent.click(chevron);
    expect(chevron.getAttribute("aria-expanded")).toBe("true");
    const row = await within(card).findByRole("link", {
      name: new RegExp(nameSubagent(FIXTURE_SUBAGENT)),
    });
    const body = row.closest(".thread-card-fold")!;
    expect(body.hasAttribute("data-open")).toBe(true);
    expect(body.hasAttribute("inert")).toBe(false);
    // Opened by a press, so it grows from 0.
    expect(body.hasAttribute("data-pressed")).toBe(true);

    await userEvent.click(chevron);
    expect(chevron.getAttribute("aria-expanded")).toBe("false");
    // The rows stay drawn so the close can play; the fold is closed to the keyboard at once.
    expect(row.isConnected).toBe(true);
    expect(body.hasAttribute("data-open")).toBe(false);
    expect(body.hasAttribute("inert")).toBe(true);
  });

  it("shows a fold that is open when the card is drawn at once, and never grows that body, pressed or not", async () => {
    await openApp(`/threads/${SESSION_ID}`, 1400, {
      handlers: {
        "GET /api/v1/settings": {
          body: { controller: {}, user: { "ui.threadCard.subagents": true } },
        },
      },
    });
    const card = await screen.findByRole("complementary", { name: "Thread card" });
    const chevron = within(card).getByRole("button", { name: "This thread's subagents" });

    await waitFor(() => {
      expect(chevron.getAttribute("aria-expanded")).toBe("true");
    });
    const body = card.querySelector(".thread-card-fold")!;
    expect(body.hasAttribute("data-open")).toBe(true);
    expect(body.hasAttribute("data-pressed")).toBe(false);

    await userEvent.click(chevron);
    await userEvent.click(chevron);
    expect(card.querySelector(".thread-card-fold")!.hasAttribute("data-pressed")).toBe(false);
  });

  describe("a sibling's subagent fold", () => {
    const sibling: Session = {
      ...THREAD_FIXTURES.waiting.session,
      subagentCounts: { total: 1, running: 0 },
    };
    const openWith = async (answer: Handler) => {
      const threads = SIDEBAR_FIXTURE.threads.map((each) =>
        each.id === sibling.id ? sibling : each,
      );
      const app = await openApp(`/threads/${SESSION_ID}`, 1400, {
        threads,
        retryFailedReads: false,
        handlers: {
          [`GET /api/v1/sessions/${sibling.id}`]: { body: sibling },
          [`GET /api/v1/sessions/${sibling.id}/subagents`]: answer,
        },
      });
      const card = await screen.findByRole("complementary", { name: "Thread card" });
      const chevron = within(card).getByRole("button", { name: /^Subagents of / });
      const reads = (): number =>
        app.calls.filter((call) => call.path === `/api/v1/sessions/${sibling.id}/subagents`).length;
      return { card, chevron, reads };
    };

    it("says so, faintly, when the read fails, and reads again when it opens again", async () => {
      let failing = true;
      const { card, chevron, reads } = await openWith(() =>
        failing
          ? { status: 500, body: buildErrorBody("internal", "The database is locked.") }
          : { body: { items: [FIXTURE_SUBAGENT] } },
      );

      await userEvent.click(chevron);

      expect(await within(card).findByText("Could not read the subagents")).toBeTruthy();
      expect(chevron.getAttribute("aria-expanded")).toBe("true");
      await userEvent.click(chevron);
      expect(chevron.getAttribute("aria-expanded")).toBe("false");
      expect(
        within(card)
          .getByText("Could not read the subagents")
          .closest(".thread-card-fold")!
          .hasAttribute("inert"),
      ).toBe(true);

      failing = false;
      const before = reads();
      await userEvent.click(chevron);

      expect(
        await within(card).findByRole("link", { name: new RegExp(nameSubagent(FIXTURE_SUBAGENT)) }),
      ).toBeTruthy();
      expect(reads()).toBeGreaterThan(before);
    });

    it("says there are none when the read is empty, instead of opening a blank fold", async () => {
      const { card, chevron } = await openWith({ body: { items: [] } });

      await userEvent.click(chevron);

      expect(await within(card).findByText("No subagents")).toBeTruthy();
      expect(chevron.getAttribute("aria-expanded")).toBe("true");
    });

    it("gives the focus back to the chevron when the fold closes around it", async () => {
      const { card, chevron } = await openWith({ body: { items: [FIXTURE_SUBAGENT] } });
      await userEvent.click(chevron);
      const row = await within(card).findByRole("link", {
        name: new RegExp(nameSubagent(FIXTURE_SUBAGENT)),
      });
      act(() => {
        row.focus();
      });
      expect(document.activeElement).toBe(row);

      // A click event only: a pointer press would move the focus to the chevron itself.
      fireEvent.click(chevron);

      expect(chevron.getAttribute("aria-expanded")).toBe("false");
      expect(document.activeElement).toBe(chevron);
    });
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
