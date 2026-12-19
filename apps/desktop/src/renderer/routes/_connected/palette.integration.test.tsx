/**
 * Tests the command palette as the signed-in app opens it: what opens and
 * closes it, what it lists with no query and for a query, how the keys move
 * through it, and what its rows do.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { QueryClient } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import type { InboxThing, Passage, Session, Task } from "@hercule/contract";
import {
  buildFakeInboxDetail,
  buildInboxOutline,
  buildInboxThing,
} from "@hercule/client-core/inbox/testing";
import { recordThreadOpen } from "../../app/recent-threads";
import {
  buildErrorBody,
  buildSidebarHandlers,
  buildThreadHandlers,
  CONTROLLER_URL,
  createFakeBridge,
  FIXTURE_SUBAGENT,
  FIXTURE_THREAD_IDS,
  readFieldText,
  renderApp,
  SIDEBAR_FIXTURE,
  stubApi,
  THREAD_FIXTURES,
  type Call,
  type Handler,
} from "../../app/testing";
import { DRAFT_MESSAGE_ID } from "../../screens/new-thread/draft-composer";

const [WEBSHOP] = SIDEBAR_FIXTURE.projects;

/** Where the tests start: a thread, so what the palette opens is its doing. */
const THREAD_PATH = `/threads/${FIXTURE_THREAD_IDS.flaky}`;

const MARK_DONE_PATH = "/api/v1/sessions/mark-done";

/**
 * Opens the app signed in at `path`, with the controller holding the sidebar's
 * fixture, and returns it with the calls it made and the fake bridge.
 * `opens` are the threads the user opened before, oldest first.
 */
const openApp = async ({
  path = THREAD_PATH,
  opens = [],
  handlers = {},
  saveAppearance,
  platform,
}: {
  readonly path?: string;
  readonly opens?: readonly string[];
  readonly handlers?: Readonly<Record<string, Handler>>;
  readonly saveAppearance?: NonNullable<Parameters<typeof createFakeBridge>[0]>["saveAppearance"];
  readonly platform?: NonNullable<Parameters<typeof createFakeBridge>[0]>["platform"];
} = {}) => {
  opens.forEach((sessionId, index) => {
    recordThreadOpen(CONTROLLER_URL, sessionId, 1_000 + index);
  });
  const calls = stubApi({
    ...buildSidebarHandlers(SIDEBAR_FIXTURE),
    ...buildEmptySearchHandlers(),
    ...handlers,
  });
  const fake = createFakeBridge({
    controllerUrl: CONTROLLER_URL,
    token: "bearer",
    ...(saveAppearance === undefined ? {} : { saveAppearance }),
    ...(platform === undefined ? {} : { platform }),
  });
  const app = await renderApp(fake, { path });
  const search = await screen.findByRole("button", {
    name: platform === "linux" ? "Search Ctrl+K" : "Search ⌘K",
  });
  return { calls, fake, search, ...app };
};

const TRANSCRIPTS_PATH = "/api/v1/transcripts";
const TASKS_PATH = "/api/v1/tasks";
const INBOX_QUERY_PATH = "/api/v1/external-entities/inbox/query";

/** Returns handlers that answer the palette's searches of transcripts, Tasks and the Inbox with nothing found. */
const buildEmptySearchHandlers = (): Readonly<Record<string, Handler>> => ({
  [`GET ${TRANSCRIPTS_PATH}`]: { body: { items: [] } },
  [`GET ${TASKS_PATH}`]: { body: { items: [] } },
  [`POST ${INBOX_QUERY_PATH}`]: answerInboxQuery([]),
});

/** Returns the Inbox's reply to a `find` read, the palette's, that found `things`. */
const buildInboxFindReply = (things: readonly InboxThing[]) => ({
  mode: "find",
  things,
  offerSets: {},
});

/**
 * Returns the handler of the Inbox's query that answers the palette's `find`
 * reads and the Inbox screen's own first read with `things`.
 */
const answerInboxQuery =
  (things: readonly InboxThing[]) =>
  (call: Call): { body: unknown } => ({
    body:
      (call.body as { readonly mode: string }).mode === "find"
        ? buildInboxFindReply(things)
        : buildInboxFirstPage(things),
  });

/** Returns the Inbox screen's reply to a first read that found `things`. */
const buildInboxFirstPage = (things: readonly InboxThing[]) => ({
  mode: "first",
  things,
  groups: [],
  total: things.length,
  order: "newest",
  facets: [],
  offerSets: {},
});

/** Opens the palette from the sidebar's Search button and returns its dialog. */
const openPalette = async (search: HTMLElement): Promise<HTMLElement> => {
  await userEvent.click(search);
  return screen.findByRole("dialog", { name: "Search" });
};

/** Returns the text of each option of `dialog`, which is its title and what it says at the right. */
const readOptions = (dialog: HTMLElement): string[] =>
  within(dialog)
    .queryAllByRole("option")
    .map((option) => option.textContent);

/** Returns the option `dialog`'s input points at, the one ⏎ runs. */
const readSelected = (dialog: HTMLElement): HTMLElement => {
  const id = within(dialog).getByRole("combobox").getAttribute("aria-activedescendant")!;
  return document.getElementById(id)!;
};

const SESSIONS_PATH = "/api/v1/sessions";

/** Returns a Done thread from before the sidebar's 14 days, which the sidebar does not load. */
const buildOlderThread = (suffix: string, title: string): Session => ({
  ...THREAD_FIXTURES.finished.session,
  id: `01a06d02-7400-7000-8000-0000000000${suffix}`,
  title,
  createdAt: "2026-06-01T09:00:00.000Z",
  lastActivityAt: "2026-06-01T09:00:00.000Z",
  done: { at: "2026-06-01T10:00:00.000Z", by: "user" },
});

/** The Done thread most tests look for. */
const BILLING_THREAD = buildOlderThread("a1", "Migrate the billing webhooks");

/**
 * Returns the controller's handler for the sessions list: the sidebar's own
 * reads as ever, and a search (`text`) answered by `answerSearch`, so a test
 * decides what the controller says to it.
 */
const buildSearchHandlers = (answerSearch: Handler): Readonly<Record<string, Handler>> => {
  const sidebar = buildSidebarHandlers(SIDEBAR_FIXTURE)[`GET ${SESSIONS_PATH}`] as (
    call: Call,
  ) => ReturnType<Extract<Handler, (call: Call) => unknown>>;
  return {
    [`GET ${SESSIONS_PATH}`]: (call) =>
      new URLSearchParams(call.search).has("text")
        ? typeof answerSearch === "function"
          ? answerSearch(call)
          : answerSearch
        : sidebar(call),
    ...buildThreadHandlers({
      ...THREAD_FIXTURES.finished,
      session: BILLING_THREAD,
      transcript: [],
    }),
  };
};

/** Returns the searches (`session.query` with `text`) the app sent. */
const readSearches = (calls: readonly Call[]): Call[] =>
  calls.filter((call) => call.path === SESSIONS_PATH && call.search.includes("text="));

describe("the command palette", () => {
  // A browser's `close()` gives the focus back to the element that had it
  // before `showModal()`, which the test setup's stub does not.
  // oxlint-disable-next-line typescript/unbound-method
  const showModal = HTMLDialogElement.prototype.showModal;
  // oxlint-disable-next-line typescript/unbound-method
  const close = HTMLDialogElement.prototype.close;
  beforeEach(() => {
    const restores = new WeakMap<HTMLDialogElement, Element | null>();
    HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
      restores.set(this, document.activeElement);
      Reflect.apply(showModal, this, []);
    };
    HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
      const wasOpen = this.open;
      Reflect.apply(close, this, []);
      const before = restores.get(this);
      if (wasOpen && before instanceof HTMLElement) before.focus();
    };
  });
  afterEach(() => {
    HTMLDialogElement.prototype.showModal = showModal;
    HTMLDialogElement.prototype.close = close;
  });

  it("opens from Search or menu command, focuses input, resets query on reopen, and restores focus on Esc or non-navigating command", async () => {
    const { search, fake } = await openApp();

    const first = await openPalette(search);
    expect(document.activeElement).toBe(within(first).getByRole("combobox"));
    await userEvent.keyboard("runbook{Escape}");
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Search" })).toBeNull();
    });
    expect(first.isConnected).toBe(false);
    expect(document.activeElement).toBe(search);

    fake.sendMenuCommand("openPalette");
    const second = await screen.findByRole("dialog", { name: "Search" });
    expect(within(second).getByRole<HTMLInputElement>("combobox").value).toBe("");
    fake.sendMenuCommand("openPalette");
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Search" })).toBeNull();
    });

    await openPalette(search);
    await userEvent.keyboard(">sidebar{Enter}");
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Search" })).toBeNull();
    });
    expect(document.activeElement).toBe(search);
  });

  it("reopens cleanly when triggered before the dialog's close event arrives", async () => {
    const { search, fake } = await openApp();
    const held: Array<() => void> = [];
    HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
      if (!this.open) return;
      this.open = false;
      held.push(() => this.dispatchEvent(new Event("close")));
    };
    const fireHeldCloseEvents = () => {
      held.splice(0).forEach((fire) => {
        fire();
      });
    };

    await openPalette(search);
    await userEvent.keyboard(">inbox{Enter}");
    fake.sendMenuCommand("openPalette");
    fireHeldCloseEvents();
    expect(await screen.findByRole("dialog", { name: "Search" })).toBeTruthy();

    await userEvent.keyboard("{Escape}");
    await userEvent.click(search);
    fireHeldCloseEvents();
    expect(await screen.findByRole("dialog", { name: "Search" })).toBeTruthy();
  });

  it("lists recent threads and commands with no query, wraps selection with arrows, and ignores stationary pointer redraws", async () => {
    const { search } = await openApp({
      opens: [FIXTURE_THREAD_IDS.runbook, FIXTURE_THREAD_IDS.bunPin],
    });
    const dialog = await openPalette(search);

    const recent = within(dialog).getByRole("group", { name: "Recent" });
    const titles = within(recent)
      .getAllByRole("option")
      .map((option) => option.textContent);
    expect(titles[0]).toContain("Bump the Bun pin");
    expect(titles[1]).toContain("Write the retry runbook");
    expect(titles.join()).not.toContain("Fix flaky webhook tests");
    const commands = within(within(dialog).getByRole("group", { name: "Commands" }));
    expect(commands.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "Mark done",
      "New thread⌘N",
      "Go to Inbox⇧⌘I",
      "Go to Work",
    ]);
    expect(readSelected(dialog).textContent).toContain("Bump the Bun pin");

    const options = within(dialog).getAllByRole("option");
    await userEvent.keyboard("{ArrowUp}");
    expect(readSelected(dialog)).toBe(options.at(-1));
    await userEvent.keyboard("{ArrowDown}");
    expect(readSelected(dialog)).toBe(options[0]);

    const at = { clientX: 20, clientY: 30 };
    fireEvent.pointerMove(options[0]!, at);
    await userEvent.keyboard("{ArrowDown}");
    expect(readSelected(dialog)).toBe(options[1]);
    fireEvent.pointerMove(options[0]!, at);
    expect(readSelected(dialog)).toBe(options[1]);
    fireEvent.pointerMove(options[0]!, { clientX: 21, clientY: 30 });
    expect(readSelected(dialog)).toBe(options[0]);
  });

  it("selects the best match as the user types, opens the thread on ⏎, and focuses its message field", async () => {
    const { search, router } = await openApp({
      handlers: buildThreadHandlers(THREAD_FIXTURES.finished),
    });
    const dialog = await openPalette(search);

    await userEvent.keyboard("bun pin");
    expect(readSelected(dialog).textContent).toContain("Bump the Bun pin");
    expect(readSelected(dialog).getAttribute("aria-selected")).toBe("true");
    await userEvent.keyboard("{Enter}");

    await waitFor(() => {
      expect(router.state.location.pathname).toBe(`/threads/${FIXTURE_THREAD_IDS.bunPin}`);
    });
    await waitFor(() => {
      expect(document.activeElement).toBe(document.getElementById("thread-message"));
    });
    expect(dialog.isConnected).toBe(false);
  });

  it("runs a navigation row on click or ⏎ without leaving stale focus", async () => {
    const { search, router } = await openApp();
    const dialog = await openPalette(search);

    await userEvent.click(within(dialog).getByRole("option", { name: /Go to Inbox/ }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/inbox");
    });
    await waitFor(() => {
      expect(document.activeElement).not.toBe(search);
    });
    expect(screen.queryByRole("dialog", { name: "Search" })).toBeNull();
  });

  it("opens a project's draft from its row", async () => {
    const { search, router } = await openApp();
    const dialog = await openPalette(search);

    await userEvent.keyboard(WEBSHOP!.name);
    await userEvent.click(
      within(dialog).getByRole("option", {
        name: new RegExp(`^New thread in\\s?${WEBSHOP!.name}$`),
      }),
    );

    await waitFor(() => {
      expect(router.state.location.href).toBe(`/?project=${WEBSHOP!.id}`);
    });
    expect(screen.queryByRole("dialog", { name: "Search" })).toBeNull();
  });

  it("starts a thread in the open thread's project from New thread with ⌘↵ from any row", async () => {
    const { search, router } = await openApp();
    const dialog = await openPalette(search);

    await userEvent.keyboard("runbook");
    const pinned = within(dialog).getByRole("group", { name: "New thread" });
    expect(within(pinned).getByRole("option").textContent).toBe(
      `New thread in ${WEBSHOP!.name}: “runbook”⌘↵`,
    );
    expect(readSelected(dialog).textContent).not.toContain("New thread in");
    await userEvent.keyboard("{Meta>}{Enter}{/Meta}");

    await waitFor(() => {
      expect(router.state.location.href).toBe(`/?project=${WEBSHOP!.id}`);
    });
    const field = await waitFor(() => document.getElementById(DRAFT_MESSAGE_ID)!);
    await waitFor(() => {
      expect(readFieldText(field)).toBe("runbook");
    });
    expect(screen.queryByRole("dialog", { name: "New thread in" })).toBeNull();
  });

  it("asks for a project when none is current, focuses the draft, and appends to an existing draft", async () => {
    const { search, router, context } = await openApp({ path: "/" });
    const { pendingSubmissions } = context.controller!;
    pendingSubmissions.writeText(`draft:${WEBSHOP!.id}:-`, "First idea");
    const dialog = await openPalette(search);

    await userEvent.keyboard("zzzz no match");
    expect(within(dialog).getByText("Nothing matches.")).toBeTruthy();
    expect(readOptions(dialog)).toEqual(["New thread: “zzzz no match”⌘↵"]);
    await userEvent.keyboard("{Enter}");

    const picker = await screen.findByRole("dialog", { name: "New thread in" });
    expect(screen.queryByRole("dialog", { name: "Search" })).toBeNull();
    await userEvent.click(within(picker).getByRole("button", { name: /webshop/ }));

    await waitFor(() => {
      expect(router.state.location.href).toBe(`/?project=${WEBSHOP!.id}`);
    });
    const field = await waitFor(() => document.getElementById(DRAFT_MESSAGE_ID)!);
    await waitFor(() => {
      expect(pendingSubmissions.read(`draft:${WEBSHOP!.id}:-`).message.text).toBe(
        "First idea\n\nzzzz no match",
      );
    });
    expect(document.activeElement).toBe(field);
  });

  it("saves a theme from its command, and shows an alert when saving fails", async () => {
    let fail = false;
    const { search, fake } = await openApp({
      saveAppearance: () =>
        Promise.resolve(
          fail ? { _tag: "NotSaved", reason: "The disk is full." } : { _tag: "Saved" },
        ),
    });
    await openPalette(search);
    await userEvent.keyboard(">nile{Enter}");
    await waitFor(() => {
      expect(fake.appearanceWrites.at(-1)).toMatchObject({ theme: "nile", followSystem: false });
    });

    fail = true;
    await openPalette(search);
    await userEvent.keyboard(">nile{Enter}");
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Couldn't save the theme: The disk is full.",
    );
  });

  it("shows the sidebar's other face from Show Work and Show Threads", async () => {
    const { search, fake } = await openApp();
    const readSelectedSegments = () =>
      within(screen.getByRole("navigation", { name: "Rail" }))
        .getAllByRole("button", { pressed: true })
        .map((tile) => tile.getAttribute("aria-label"));
    expect(readSelectedSegments()).toEqual(["Threads"]);

    await openPalette(search);
    await userEvent.keyboard(">show work{Enter}");
    await waitFor(() => {
      expect(readSelectedSegments()).toEqual(["Work"]);
    });
    expect(screen.getByRole("main")).toBeTruthy();

    fake.sendMenuCommand("openPalette");
    await screen.findByRole("dialog", { name: "Search" });
    await userEvent.keyboard(">show threads{Enter}");
    await waitFor(() => {
      expect(readSelectedSegments()).toEqual(["Threads"]);
    });
  });

  it("marks the open thread done from its command", async () => {
    const { search, calls } = await openApp({
      handlers: { [`POST ${MARK_DONE_PATH}`]: () => ({ body: [] }) },
    });
    await openPalette(search);

    await userEvent.keyboard(">mark done{Enter}");

    await waitFor(() => {
      const request = calls.find((call) => call.method === "POST" && call.path === MARK_DONE_PATH);
      expect((request?.body as { sessionIds: string[] }).sessionIds.toSorted()).toEqual(
        [FIXTURE_THREAD_IDS.flaky, FIXTURE_THREAD_IDS.runbook].toSorted(),
      );
    });
  });

  it("swallows auto-repeats of a held ⏎ that ran a row so they never reach what takes focus", async () => {
    const { search, router } = await openApp({ path: "/" });
    const dialog = await openPalette(search);
    await userEvent.keyboard("zzzz no match");

    fireEvent.keyDown(within(dialog).getByRole("combobox"), { key: "Enter" });
    const picker = await screen.findByRole("dialog", { name: "New thread in" });

    const reached: KeyboardEvent[] = [];
    const record = (event: KeyboardEvent): void => {
      reached.push(event);
    };
    document.addEventListener("keydown", record);
    try {
      fireEvent.keyDown(document.activeElement!, { key: "Enter", repeat: true });
      fireEvent.keyDown(document.activeElement!, { key: "Enter", repeat: true });
      expect(reached).toEqual([]);
      expect(screen.getByRole("dialog", { name: "New thread in" })).toBe(picker);
      expect(router.state.location.pathname).toBe("/");

      fireEvent.keyUp(document.activeElement!, { key: "Enter" });
      fireEvent.keyDown(document.activeElement!, { key: "Enter" });
      expect(reached).toHaveLength(1);
    } finally {
      document.removeEventListener("keydown", record);
    }
    await userEvent.keyboard("{Enter}");
    await waitFor(() => {
      expect(router.state.location.href).toBe(`/?project=${WEBSHOP!.id}`);
    });
  });

  it("leaves the New project dialog and what was typed in it when ⌘K is pressed", async () => {
    const { fake } = await openApp();
    await userEvent.click(await screen.findByRole("button", { name: "New thread ⌘N" }));
    const picker = await screen.findByRole("dialog", { name: "New thread in" });
    await userEvent.click(within(picker).getByRole("button", { name: "New project" }));
    const dialog = await screen.findByRole("dialog", { name: "New project" });
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Project name" }), "Atlas");

    fake.sendMenuCommand("openPalette");

    expect(screen.queryByRole("dialog", { name: "Search" })).toBeNull();
    expect(
      within(screen.getByRole("dialog", { name: "New project" })).getByRole<HTMLInputElement>(
        "textbox",
        { name: "Project name" },
      ).value,
    ).toBe("Atlas");
  });

  describe("for threads the sidebar does not hold", () => {
    it("finds a Done older thread after typing pauses, sends the right filters, and ⏎ opens it", async () => {
      const { search, router, calls } = await openApp({
        handlers: buildSearchHandlers({ body: { items: [BILLING_THREAD] } }),
      });
      const dialog = await openPalette(search);

      await userEvent.keyboard("billing");
      expect(readSearches(calls)).toHaveLength(0);

      const older = await within(dialog).findByRole("group", { name: "Older threads" });
      expect(within(older).getByText("billing").tagName).toBe("MARK");
      expect(readSelected(dialog).textContent).toContain("Migrate the billing webhooks");
      const params = new URLSearchParams(readSearches(calls)[0]!.search);
      expect(params.getAll("kind")).toEqual(["thread"]);
      expect(params.get("text")).toBe("billing");
      expect(params.get("done")).toBe("true");
      const sidebarCutoff = calls
        .map((call) => new URLSearchParams(call.search).get("doneSince"))
        .find((cutoff) => cutoff !== null);
      expect(params.get("doneBefore")).toBe(sidebarCutoff);
      expect(params.get("archived")).toBe("false");
      expect(params.get("limit")).toBe("20");

      await userEvent.keyboard("{Enter}");
      await waitFor(() => {
        expect(router.state.location.pathname).toBe(`/threads/${BILLING_THREAD.id}`);
      });
    });

    it("adds older threads below local rows without duplicating or stealing selection, and ↑ reaches the last older row", async () => {
      const localRunbook = SIDEBAR_FIXTURE.threads.find(
        (thread) => thread.id === FIXTURE_THREAD_IDS.runbook,
      )!;
      const older = buildOlderThread("a2", "Runbook for the billing migration");
      const { search, router } = await openApp({
        handlers: buildSearchHandlers({ body: { items: [localRunbook, older] } }),
      });
      const dialog = await openPalette(search);

      await userEvent.keyboard("runbook");
      const before = readOptions(dialog);
      expect(before).toHaveLength(2);
      expect(readSelected(dialog).textContent).toContain("Write the retry runbook");

      await within(dialog).findByRole("group", { name: "Older threads" });

      const after = readOptions(dialog);
      expect(after).toHaveLength(3);
      expect(after[0]).toBe(before[0]);
      expect(after[1]).toContain("Runbook for the billing migration");
      expect(after[2]).toBe(before[1]);
      expect(after.filter((option) => option.includes("Write the retry runbook"))).toHaveLength(1);
      expect(readSelected(dialog).textContent).toContain("Write the retry runbook");

      await userEvent.keyboard("{ArrowDown}{Enter}");
      await waitFor(() => {
        expect(router.state.location.pathname).toBe(`/threads/${older.id}`);
      });
    });

    it("keeps matching older rows while narrowing and drops them on unrelated text", async () => {
      const manual = buildOlderThread("a4", "Billing manual");
      const held = new Map<string, (answer: { body: unknown }) => void>();
      const { search } = await openApp({
        handlers: buildSearchHandlers((call) => {
          const text = new URLSearchParams(call.search).get("text")!;
          if (text === "billing") return { body: { items: [manual] } };
          return new Promise((resolve) => {
            held.set(text, resolve);
          });
        }),
      });
      const dialog = await openPalette(search);
      await userEvent.keyboard("billing");
      await within(dialog).findByRole("group", { name: "Older threads" });

      await userEvent.keyboard(" mnl");
      expect(readSelected(dialog).textContent).toContain("Billing manual");
      await waitFor(() => {
        expect(held.has("billing mnl")).toBe(true);
      });
      held.get("billing mnl")!({ body: { items: [] } });
      await act(async () => {});
      expect(readSelected(dialog).textContent).toContain("Billing manual");

      await userEvent.clear(within(dialog).getByRole("combobox"));
      await userEvent.keyboard("webhooks");
      expect(within(dialog).queryByRole("group", { name: "Older threads" })).toBeNull();
    });

    it("says it is searching when nothing matches and the search is slow, then goes back once answered", async () => {
      let answer: (() => void) | undefined;
      const { search } = await openApp({
        handlers: buildSearchHandlers(
          () =>
            new Promise((resolve) => {
              answer = () => {
                resolve({ body: { items: [] } });
              };
            }),
        ),
      });
      const dialog = await openPalette(search);

      await userEvent.keyboard("zzzz");
      const status = within(dialog).getByRole("status");
      expect(status.textContent).toBe("Nothing matches.");
      await waitFor(() => {
        expect(status.textContent).toBe("Searching…");
      });

      answer!();
      await waitFor(() => {
        expect(status.textContent).toBe("Nothing matches.");
      });
      expect(within(dialog).getByRole("status")).toBe(status);
    });

    it("keeps local results on failure and shows failure when nothing else matches", async () => {
      const failure = vi.spyOn(console, "error").mockImplementation(() => {});
      const { search } = await openApp({
        handlers: buildSearchHandlers({
          status: 500,
          body: buildErrorBody("internal", "search is down"),
        }),
      });
      const dialog = await openPalette(search);

      await userEvent.keyboard("runbook");
      await waitFor(() => {
        expect(failure).toHaveBeenCalledWith("Could not search olderThreads:", expect.anything());
      });
      expect(readOptions(dialog)[0]).toContain("Write the retry runbook");
      expect(within(dialog).queryByRole("group", { name: "Older threads" })).toBeNull();

      await userEvent.clear(within(dialog).getByRole("combobox"));
      await userEvent.keyboard("zzzz");
      expect(await within(dialog).findByText("Could not search older threads.")).toBeTruthy();
      expect(within(dialog).queryByText("Nothing matches.")).toBeNull();
      expect(readOptions(dialog).some((text) => text.includes("New thread"))).toBe(true);
      failure.mockRestore();
    });
  });

  describe("for what the controller finds in transcripts, Tasks, the Inbox", () => {
    const TASK_ID = "01a06d02-7e00-7000-8000-000000000001";
    const THING_ID = "01a06d02-7f00-7000-8000-000000000001";

    /** Returns a passage of the billing thread's transcript, written three and a half hours ago. */
    const buildPassage = (excerpt: string, overrides: Partial<Passage> = {}): Passage => ({
      sessionId: BILLING_THREAD.id,
      sessionTitle: BILLING_THREAD.title,
      position: 42,
      turnId: "turn-1",
      at: new Date(Date.now() - 3.5 * 3_600_000).toISOString(),
      excerpt,
      ...overrides,
    });

    const buildTask = (id: string, title: string, projectId?: string): Task => ({
      id,
      title,
      description: "",
      status: "open",
      stage: "planned",
      priority: "normal",
      labels: [],
      ...(projectId === undefined ? {} : { projectId }),
      leadSessionId: null,
      provenance: [],
      createdAt: "2026-11-01T09:00:00.000Z",
      updatedAt: "2026-11-01T09:00:00.000Z",
      statusChangedAt: "2026-11-01T09:00:00.000Z",
      stageChangedAt: "2026-11-01T09:00:00.000Z",
    });

    const buildPullRequest = (id: string, title: string): InboxThing =>
      buildInboxThing(id, {
        ref: "github:pr:acme/shop#87",
        source: "github",
        kind: "github/pull-request",
        noun: "Pull request",
        identifier: "#87",
        title,
        status: { shape: "fork", tone: "active", label: "Open" },
      });

    /** Returns a handler that answers when the test calls `release`, and `release`. */
    const buildGate = () => {
      let release: (body: unknown) => void = () => {};
      const waiting = new Promise<{ body: unknown }>((resolve) => {
        release = (body) => {
          resolve({ body });
        };
      });
      return { handler: (): Promise<{ body: unknown }> => waiting, release };
    };

    /** Returns the headings of the palette's list, top to bottom. */
    const readHeadings = (dialog: HTMLElement): string[] =>
      [...dialog.querySelectorAll(".palette-list .q-h")].map((heading) => heading.textContent);

    /** Returns the requests made to `path`. */
    const readRequests = (calls: readonly Call[], path: string): Call[] =>
      calls.filter((call) => call.path === path && !call.search.includes("kind=thread&kind=agent"));

    /**
     * Waits until the app has taken in the answer of the palette's search of
     * `source` for `text`, so a test that says the list has not changed yet
     * knows the answer is in and the list's own rule held it back.
     */
    const waitUntilAnswered = (
      queryClient: QueryClient,
      source: "olderThreads" | "transcripts" | "tasks" | "inbox",
      text: string,
    ): Promise<void> =>
      waitFor(() => {
        expect(queryClient.getQueryState(["palette-search", source, text])?.status).toBe("success");
      });

    /** Lets the query cache tell the components that read it, which it does in the next task. */
    const flushQueryNotifications = (): Promise<void> =>
      act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

    it("asks each section with the right filters, lists them below Older threads in a fixed order, and marks the words in the excerpt", async () => {
      const task = buildTask(TASK_ID, "Fix the billing export", WEBSHOP!.id);
      const { search, calls } = await openApp({
        handlers: {
          ...buildSearchHandlers({ body: { items: [BILLING_THREAD] } }),
          [`GET ${TRANSCRIPTS_PATH}`]: {
            body: {
              items: [
                buildPassage(
                  "…the ledger said one thing, and the billing webhooks said another, so we compared them line by line…",
                ),
              ],
            },
          },
          [`GET ${TASKS_PATH}`]: { body: { items: [task] } },
          [`POST ${INBOX_QUERY_PATH}`]: answerInboxQuery([
            buildPullRequest(THING_ID, "Retry the billing job"),
          ]),
        },
      });
      const dialog = await openPalette(search);

      await userEvent.keyboard("billing");

      const transcripts = await within(dialog).findByRole("group", { name: "In transcripts" });
      expect(readHeadings(dialog)).toEqual(["Older threads", "In transcripts", "Tasks", "Inbox"]);
      const passage = within(transcripts).getByRole("option");
      expect(within(passage).getByText("billing").tagName).toBe("MARK");
      expect(passage.textContent).toContain(BILLING_THREAD.title);
      expect(passage.textContent).toContain("3h");
      const tasks = within(dialog).getByRole("group", { name: "Tasks" });
      expect(tasks.textContent).toContain("Fix the billing export");
      expect(tasks.textContent).toContain(WEBSHOP!.name);
      const things = within(dialog).getByRole("group", { name: "Inbox" });
      expect(things.textContent).toContain("#87");
      expect(things.textContent).toContain("Retry the billing job");

      const [transcriptSearch] = readRequests(calls, TRANSCRIPTS_PATH);
      const transcriptParams = new URLSearchParams(transcriptSearch!.search);
      expect(transcriptParams.get("text")).toBe("billing");
      expect(transcriptParams.getAll("kind")).toEqual(["thread"]);
      expect(transcriptParams.get("archived")).toBe("false");
      expect(transcriptParams.get("bestPerSession")).toBe("true");
      expect(transcriptParams.get("limit")).toBe("5");
      const taskParams = new URLSearchParams(
        calls.find((call) => call.path === TASKS_PATH && call.search.includes("text="))!.search,
      );
      expect(taskParams.get("text")).toBe("billing");
      expect(taskParams.get("limit")).toBe("5");
      const inboxBody = calls.find((call) => call.path === INBOX_QUERY_PATH)!.body as {
        readonly mode: string;
        readonly list: { readonly savedQuery: string };
        readonly text: string;
        readonly limit: number;
      };
      expect(inboxBody).toMatchObject({
        mode: "find",
        list: { savedQuery: "everything" },
        text: "billing",
        limit: 5,
      });
    });

    it("commits answers together within the 600 ms window and appends a late section at the bottom without moving selection", async () => {
      const transcripts = buildGate();
      const { search, context } = await openApp({
        handlers: {
          ...buildSearchHandlers({ body: { items: [BILLING_THREAD] } }),
          [`GET ${TRANSCRIPTS_PATH}`]: transcripts.handler,
          [`GET ${TASKS_PATH}`]: {
            body: { items: [buildTask(TASK_ID, "Fix the billing export")] },
          },
        },
      });
      const dialog = await openPalette(search);

      await userEvent.keyboard("billing");
      await waitUntilAnswered(context.queryClient, "tasks", "billing");
      await flushQueryNotifications();
      expect(within(dialog).queryByRole("group", { name: "Tasks" })).toBeNull();
      await within(dialog).findByRole("group", { name: "Tasks" });
      const before = readOptions(dialog);
      expect(readHeadings(dialog)).toEqual(["Older threads", "Tasks"]);
      expect(readSelected(dialog).textContent).toContain(BILLING_THREAD.title);

      transcripts.release({ items: [buildPassage("…the billing run failed twice…")] });

      await within(dialog).findByRole("group", { name: "In transcripts" });
      expect(readHeadings(dialog)).toEqual(["Older threads", "Tasks", "In transcripts"]);
      const after = readOptions(dialog);
      expect(after.slice(0, 2)).toEqual(before.slice(0, 2));
      expect(after[after.length - 1]).toContain("New thread");
      expect(readSelected(dialog).textContent).toContain(BILLING_THREAD.title);
    });

    it("keeps stale rows unselectable while the next search is pending, then replaces and selects the new answer", async () => {
      const answers = new Map<string, ReturnType<typeof buildGate>>();
      const { search } = await openApp({
        handlers: {
          ...buildSearchHandlers({ body: { items: [] } }),
          [`GET ${TASKS_PATH}`]: (call) => {
            const text = new URLSearchParams(call.search).get("text")!;
            if (text === "billing")
              return { body: { items: [buildTask(TASK_ID, "Fix the billing export")] } };
            const gate = buildGate();
            answers.set(text, gate);
            return gate.handler();
          },
        },
      });
      const dialog = await openPalette(search);
      await userEvent.keyboard("billing");
      await within(dialog).findByRole("group", { name: "Tasks" });
      expect(readSelected(dialog).textContent).toContain("Fix the billing export");

      await userEvent.keyboard("x");
      expect(readOptions(dialog).join()).toContain("Fix the billing export");
      expect(readSelected(dialog).textContent).toContain("New thread");
      await waitFor(() => {
        expect(within(dialog).getByRole("status").textContent).toBe("Searching…");
      });
      await waitFor(() => {
        expect(answers.has("billingx")).toBe(true);
      });

      answers.get("billingx")!.release({
        items: [buildTask("01a06d02-7e00-7000-8000-000000000002", "Plan the billing release")],
      });
      await within(dialog).findByText("Plan the billing release");
      expect(readOptions(dialog).join()).not.toContain("Fix the billing export");
      expect(readSelected(dialog).textContent).toContain("Plan the billing release");
    });

    it("says which searches failed when nothing matches, and logs each once", async () => {
      const failure = vi.spyOn(console, "error").mockImplementation(() => {});
      const { search } = await openApp({
        handlers: {
          ...buildSearchHandlers({ body: { items: [] } }),
          [`GET ${TRANSCRIPTS_PATH}`]: {
            status: 500,
            body: buildErrorBody("internal", "search is down"),
          },
          [`GET ${TASKS_PATH}`]: {
            status: 500,
            body: buildErrorBody("internal", "search is down"),
          },
        },
      });
      const dialog = await openPalette(search);

      await userEvent.keyboard("zzzz");

      expect(
        await within(dialog).findByText("Could not search transcripts and tasks."),
      ).toBeTruthy();
      expect(failure).toHaveBeenCalledWith("Could not search transcripts:", expect.anything());
      expect(failure).toHaveBeenCalledWith("Could not search tasks:", expect.anything());
      expect(failure).toHaveBeenCalledTimes(2);
      failure.mockRestore();
    });

    it("opens a thread or subagent transcript passage at its position", async () => {
      const { search, router } = await openApp({
        handlers: {
          ...buildSearchHandlers({ body: { items: [] } }),
          [`GET ${TRANSCRIPTS_PATH}`]: {
            body: {
              items: [
                buildPassage("…the billing run failed twice…", { position: 42 }),
                buildPassage("…subagent billing check…", {
                  position: 77,
                  subagentId: FIXTURE_SUBAGENT.id,
                  sessionTitle: "Subagent billing thread",
                }),
              ],
            },
          },
        },
      });
      const opened: unknown[] = [];
      router.subscribe("onBeforeNavigate", (event) => {
        opened.push(event.toLocation.search);
      });
      const dialog = await openPalette(search);
      await userEvent.keyboard("billing");
      await userEvent.click(
        await within(dialog).findByRole("option", { name: new RegExp(BILLING_THREAD.title) }),
      );
      await waitFor(() => {
        expect(router.state.location.pathname).toBe(`/threads/${BILLING_THREAD.id}`);
      });
      expect(opened).toContainEqual({ position: 42 });

      const second = await openPalette(search);
      await userEvent.keyboard("billing");
      await userEvent.click(
        await within(second).findByRole("option", { name: /Subagent billing thread/ }),
      );
      await waitFor(() => {
        expect(router.state.location.pathname).toBe(
          `/threads/${BILLING_THREAD.id}/subagents/${FIXTURE_SUBAGENT.id}`,
        );
      });
      expect(router.state.location.search).toMatchObject({ position: 77 });
    });

    it("leaves selection where the user moved it when transcript results arrive above it", async () => {
      const gate = buildGate();
      const { search, router } = await openApp({
        handlers: {
          ...buildSearchHandlers({ body: { items: [] } }),
          [`GET ${TRANSCRIPTS_PATH}`]: gate.handler,
        },
      });
      const dialog = await openPalette(search);
      await userEvent.keyboard("billing");
      await userEvent.keyboard("{ArrowUp}");

      gate.release({ items: [buildPassage("…the billing run failed twice…")] });
      await within(dialog).findByRole("group", { name: "In transcripts" });

      expect(readSelected(dialog).textContent).toContain("New thread");
      await userEvent.keyboard("{Enter}");
      await waitFor(() => {
        expect(router.state.location.pathname).toBe("/");
      });
    });

    it("opens a Task in Work and a pull request in the Inbox with its pane", async () => {
      const pullRequest = buildPullRequest(THING_ID, "Retry the billing job");
      const { search, router } = await openApp({
        handlers: {
          ...buildSearchHandlers({ body: { items: [] } }),
          [`GET ${TASKS_PATH}`]: {
            body: { items: [buildTask(TASK_ID, "Fix the billing export")] },
          },
          [`POST ${INBOX_QUERY_PATH}`]: answerInboxQuery([pullRequest]),
          "GET /api/v1/external-entities/inbox/outline": {
            body: buildInboxOutline({
              savedQueries: [
                {
                  id: "everything",
                  name: "Everything",
                  order: "newest",
                  signalKinds: [],
                  count: 1,
                },
              ],
              fields: [],
            }),
          },
          [`GET /api/v1/external-entities/${pullRequest.id}`]: {
            body: buildFakeInboxDetail(pullRequest),
          },
        },
      });
      const dialog = await openPalette(search);
      await userEvent.keyboard("billing");
      await userEvent.click(await within(dialog).findByText("Fix the billing export"));
      await waitFor(() => {
        expect(router.state.location.pathname).toBe("/work");
      });
      expect(router.state.location.search).toMatchObject({ task: TASK_ID });

      const second = await openPalette(search);
      await userEvent.keyboard("billing");
      await userEvent.click(await within(second).findByText("Retry the billing job"));
      await waitFor(() => {
        expect(router.state.location.pathname).toBe("/inbox");
      });
      await waitFor(() => {
        expect(
          within(document.getElementById("inbox-pane")!).getByRole("heading", {
            name: /^Retry the billing job/,
          }),
        ).toBeTruthy();
      });
    });
  });
});
