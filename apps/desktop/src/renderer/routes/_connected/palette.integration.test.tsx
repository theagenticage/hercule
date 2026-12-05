/**
 * Tests the command palette as the signed-in app opens it: what opens and
 * closes it, what it lists with no query and for a query, how the keys move
 * through it, and what its rows do.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { focusManager, type QueryClient } from "@tanstack/react-query";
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

  it("opens from the sidebar's Search with the focus in its input", async () => {
    const { search } = await openApp();

    const dialog = await openPalette(search);

    expect(document.activeElement).toBe(within(dialog).getByRole("combobox"));
    expect(within(dialog).getByRole("combobox").getAttribute("placeholder")).toBe(
      "Search threads, projects and commands",
    );
  });

  it("opens from the menu's Search…, and the same command closes it", async () => {
    const { fake } = await openApp();

    fake.sendMenuCommand("openPalette");
    expect(await screen.findByRole("dialog", { name: "Search" })).toBeTruthy();

    fake.sendMenuCommand("openPalette");
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Search" })).toBeNull();
    });
  });

  describe("opened again before the dialog's close event arrives", () => {
    // A browser fires a dialog's `close` event in a later task than the
    // `close()` that caused it, and a menu command from main can arrive in
    // between. The test setup fires it at once, so these tests hold it back
    // until the command has been handled.
    const holdCloseEvents = (): (() => void) => {
      const held: Array<() => void> = [];
      HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
        if (!this.open) return;
        this.open = false;
        held.push(() => this.dispatchEvent(new Event("close")));
      };
      return () => {
        held.splice(0).forEach((fire) => {
          fire();
        });
      };
    };

    it("opens it from the menu's Search… right after a row ran", async () => {
      const { search, fake } = await openApp();
      const fireHeldCloseEvents = holdCloseEvents();
      await openPalette(search);

      await userEvent.keyboard(">inbox{Enter}");
      fake.sendMenuCommand("openPalette");
      fireHeldCloseEvents();

      expect(await screen.findByRole("dialog", { name: "Search" })).toBeTruthy();
    });

    it("opens it from the Search button right after Esc", async () => {
      const { search } = await openApp();
      const fireHeldCloseEvents = holdCloseEvents();
      await openPalette(search);

      await userEvent.keyboard("{Escape}");
      await userEvent.click(search);
      fireHeldCloseEvents();

      expect(await screen.findByRole("dialog", { name: "Search" })).toBeTruthy();
    });
  });

  it("lists the threads opened last with no query, leaving out the open one, then the suggested commands", async () => {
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
  });

  it("selects the best match first as the user types, and ⏎ opens it", async () => {
    const { search, router } = await openApp();
    const dialog = await openPalette(search);

    await userEvent.keyboard("runbook");

    expect(readSelected(dialog).textContent).toContain("Write the retry runbook");
    expect(readSelected(dialog).getAttribute("aria-selected")).toBe("true");
    expect(within(dialog).getByRole("option", { name: /Write the retry runbook/ })).toBeTruthy();
    expect(within(dialog).getByText("runbook").tagName).toBe("MARK");
    await userEvent.keyboard("{Enter}");

    await waitFor(() => {
      expect(router.state.location.pathname).toBe(`/threads/${FIXTURE_THREAD_IDS.runbook}`);
    });
    expect(screen.queryByRole("dialog", { name: "Search" })).toBeNull();
  });

  it("goes round from the first row to the last with ↑", async () => {
    const { search } = await openApp();
    const dialog = await openPalette(search);
    const options = within(dialog).getAllByRole("option");

    await userEvent.keyboard("{ArrowUp}");
    expect(readSelected(dialog)).toBe(options.at(-1));

    await userEvent.keyboard("{ArrowDown}");
    expect(readSelected(dialog)).toBe(options[0]);
  });

  it("names the Search button's shortcut for the platform", async () => {
    const { search } = await openApp({ platform: "linux" });

    expect(search.getAttribute("title")).toBe("Search Ctrl+K");
  });

  it("gives the group of the New thread row its name", async () => {
    const { search } = await openApp();
    const dialog = await openPalette(search);

    await userEvent.keyboard("zzzz no match");

    const group = within(dialog).getByRole("group", { name: "New thread" });
    expect(within(group).getAllByRole("option")).toHaveLength(1);
  });

  it("opens a project's draft from its row", async () => {
    const { search, router } = await openApp();
    const dialog = await openPalette(search);

    await userEvent.keyboard(WEBSHOP!.name);
    // The row's name is "New thread in webshop"; jsdom joins its two spans without the space.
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

  it("finds the Fleet screen by Fleet or by machines, and Settings pages in the Settings list's order", async () => {
    const { search } = await openApp();
    const dialog = await openPalette(search);

    await userEvent.keyboard(">machines");
    expect(readOptions(dialog)).toEqual(["Go to Fleet"]);

    await userEvent.clear(within(dialog).getByRole("combobox"));
    await userEvent.keyboard(">");
    const titles = readOptions(dialog).filter((title) => title.startsWith("Settings: "));
    expect(titles.slice(0, 3)).toEqual([
      "Settings: Profile",
      "Settings: Appearance",
      "Settings: Signals",
    ]);
    expect(titles).not.toContain("Settings: Machines");
  });

  it("runs a row on a click", async () => {
    const { search, router } = await openApp();
    const dialog = await openPalette(search);

    await userEvent.click(within(dialog).getByRole("option", { name: /Go to Inbox/ }));

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/inbox");
    });
    expect(screen.queryByRole("dialog", { name: "Search" })).toBeNull();
  });

  it("keeps the keyboard's selection when the list redraws under a pointer that lies still", async () => {
    const { search } = await openApp();
    const dialog = await openPalette(search);
    const options = within(dialog).getAllByRole("option");
    const at = { clientX: 20, clientY: 30 };

    fireEvent.pointerMove(options[0]!, at);
    await userEvent.keyboard("{ArrowDown}");
    expect(readSelected(dialog)).toBe(options[1]);
    // The browser sends the pointer's place again when the rows move under it.
    fireEvent.pointerMove(options[0]!, at);

    expect(readSelected(dialog)).toBe(options[1]);
    fireEvent.pointerMove(options[0]!, { clientX: 21, clientY: 30 });
    expect(readSelected(dialog)).toBe(options[0]);
  });

  it("scrolls the list to its top when ↑ goes round to the first row, so its heading shows", async () => {
    const { search } = await openApp();
    const dialog = await openPalette(search);
    const list = dialog.querySelector<HTMLElement>(".palette-list")!;
    let scrollTop = 40;
    Object.defineProperty(list, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    });

    await userEvent.keyboard("{ArrowUp}");
    scrollTop = 40;
    await userEvent.keyboard("{ArrowDown}");

    expect(scrollTop).toBe(0);
  });

  it("closes on Esc and gives the focus back to Search", async () => {
    const { search } = await openApp();
    const dialog = await openPalette(search);

    await userEvent.keyboard("{Escape}");

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Search" })).toBeNull();
    });
    expect(dialog.isConnected).toBe(false);
    expect(document.activeElement).toBe(search);
  });

  it("puts the focus in the message field of the thread a row opens", async () => {
    const { search, router } = await openApp({
      handlers: buildThreadHandlers(THREAD_FIXTURES.finished),
    });
    const dialog = await openPalette(search);

    await userEvent.keyboard("bun pin{Enter}");

    await waitFor(() => {
      expect(router.state.location.pathname).toBe(`/threads/${FIXTURE_THREAD_IDS.bunPin}`);
    });
    await waitFor(() => {
      expect(document.activeElement).toBe(document.getElementById("thread-message"));
    });
    expect(dialog.isConnected).toBe(false);
  });

  it("leaves no stale element focused after a row that opens another screen", async () => {
    const { search, router } = await openApp();
    await openPalette(search);

    await userEvent.keyboard(">inbox{Enter}");

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/inbox");
    });
    await waitFor(() => {
      expect(document.activeElement).not.toBe(search);
    });
  });

  it("gives the focus back to Search after a row that leaves the screen as it is", async () => {
    const { search } = await openApp();
    await openPalette(search);

    await userEvent.keyboard(">sidebar{Enter}");

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Search" })).toBeNull();
    });
    expect(document.activeElement).toBe(search);
  });

  it("starts with an empty query each time it opens", async () => {
    const { search } = await openApp();
    const first = await openPalette(search);
    await userEvent.keyboard("runbook");
    await userEvent.keyboard("{Escape}");
    await waitFor(() => {
      expect(first.isConnected).toBe(false);
    });

    const dialog = await openPalette(search);

    expect(within(dialog).getByRole<HTMLInputElement>("combobox").value).toBe("");
  });

  it("starts a thread in the open thread's project from New thread, pinned under the list, and ⌘↵ runs it from any row", async () => {
    const { search, router } = await openApp();
    const dialog = await openPalette(search);

    await userEvent.keyboard("runbook");
    const pinned = within(dialog).getByRole("group", { name: "New thread" });
    expect(pinned.closest(".palette-list")).toBeNull();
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

  it("asks for the project with no current one, and the project picked gets the text in its draft", async () => {
    const { search, router } = await openApp({ path: "/" });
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
    await waitFor(() => {
      expect(document.getElementById(DRAFT_MESSAGE_ID)).not.toBeNull();
    });
    const field = document.getElementById(DRAFT_MESSAGE_ID)!;
    await waitFor(() => {
      expect(readFieldText(field)).toBe("zzzz no match");
    });
    expect(document.activeElement).toBe(field);
  });

  it("keeps what a draft already holds and adds the text after a blank line", async () => {
    const { search, context } = await openApp({ path: "/" });
    const { pendingSubmissions } = context.controller!;
    pendingSubmissions.writeText(`draft:${WEBSHOP!.id}:-`, "First idea");
    const dialog = await openPalette(search);

    await userEvent.keyboard("second idea");
    await userEvent.keyboard("{ArrowUp}{Enter}");
    await userEvent.click(
      within(await screen.findByRole("dialog", { name: "New thread in" })).getByRole("button", {
        name: /webshop/,
      }),
    );

    await waitFor(() => {
      expect(pendingSubmissions.read(`draft:${WEBSHOP!.id}:-`).message.text).toBe(
        "First idea\n\nsecond idea",
      );
    });
    expect(dialog.isConnected).toBe(false);
  });

  it("saves a theme from its command, and stops following the system", async () => {
    const { search, fake } = await openApp();
    await openPalette(search);

    await userEvent.keyboard(">nile{Enter}");

    await waitFor(() => {
      expect(fake.appearanceWrites.at(-1)).toMatchObject({ theme: "nile", followSystem: false });
    });
  });

  it("shows the sidebar's other face from Show Work and Show Threads, as View does, with their shortcuts", async () => {
    const { search, fake } = await openApp();
    const readSelectedSegments = () =>
      screen.getAllByRole("tab", { selected: true }).map((segment) => segment.textContent);
    expect(readSelectedSegments()).toEqual(["Threads"]);

    const dialog = await openPalette(search);
    await userEvent.type(within(dialog).getByRole("combobox"), "sidebar");
    expect(
      within(dialog)
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(expect.arrayContaining(["Show Threads⌥⌘1", "Show Work⌥⌘2"]));
    await userEvent.clear(within(dialog).getByRole("combobox"));
    await userEvent.keyboard(">show work{Enter}");

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Search" })).toBeNull();
    });
    expect(readSelectedSegments()).toEqual(["Work"]);
    // The face is the sidebar's only: the thread stays open.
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
      // The header's Done sends the whole row's open threads, the open one and its sibling.
      expect((request?.body as { sessionIds: string[] }).sessionIds.toSorted()).toEqual(
        [FIXTURE_THREAD_IDS.flaky, FIXTURE_THREAD_IDS.runbook].toSorted(),
      );
    });
  });

  it("swallows the auto-repeats of a held ⏎ that ran a row, so they never reach what takes the focus", async () => {
    const { search, router } = await openApp({ path: "/" });
    const dialog = await openPalette(search);
    await userEvent.keyboard("zzzz no match");

    // ⏎ runs "New thread: …" and the project picker opens while the key is still down.
    fireEvent.keyDown(within(dialog).getByRole("combobox"), { key: "Enter" });
    const picker = await screen.findByRole("dialog", { name: "New thread in" });

    // What a repeat would press is whatever has the focus, so see if one gets there.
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

      // Once the key is released, ⏎ works again.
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

  it("scrolls the list back to its top when the query changes", async () => {
    const { search } = await openApp();
    const dialog = await openPalette(search);
    const list = dialog.querySelector<HTMLElement>(".palette-list")!;
    // jsdom does not scroll, so a stand-in remembers what the palette sets.
    let scrollTop = 40;
    Object.defineProperty(list, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    });

    await userEvent.keyboard("r");

    expect(scrollTop).toBe(0);
  });

  it("shows a theme that could not be saved, as the toast of a failed move does", async () => {
    const { search } = await openApp({
      saveAppearance: () => Promise.resolve({ _tag: "NotSaved", reason: "The disk is full." }),
    });
    await openPalette(search);

    await userEvent.keyboard(">nile{Enter}");

    expect((await screen.findByRole("alert")).textContent).toContain(
      "Couldn't save the theme: The disk is full.",
    );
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
    it("finds a Done older thread by a word of its title after typing pauses, and ⏎ opens it", async () => {
      const { search, router, calls } = await openApp({
        handlers: buildSearchHandlers({ body: { items: [BILLING_THREAD] } }),
      });
      const dialog = await openPalette(search);

      await userEvent.keyboard("billing");
      // Nothing is sent while the user may still be typing.
      expect(readSearches(calls)).toHaveLength(0);

      const older = await within(dialog).findByRole("group", { name: "Older threads" });
      expect(within(older).getByText("billing").tagName).toBe("MARK");
      expect(older.querySelector(".side-check")).not.toBeNull();
      // Nothing local matched, so New thread was selected when the answer came, and the
      // answer's first row takes the selection from it.
      expect(readSelected(dialog).textContent).toContain("Migrate the billing webhooks");
      const params = new URLSearchParams(readSearches(calls)[0]!.search);
      expect(params.getAll("kind")).toEqual(["thread"]);
      expect(params.get("text")).toBe("billing");
      expect(params.get("done")).toBe("true");
      // The sidebar holds the Threads Done since its cutoff; the palette asks for the ones before it.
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

    it("sends one request for a burst of keystrokes, and none for a > query", async () => {
      const { search, live, calls } = await openApp({
        handlers: buildSearchHandlers({ body: { items: [BILLING_THREAD] } }),
      });
      await live.waitForFirstPushes();
      const dialog = await openPalette(search);

      await userEvent.keyboard("billing webh");
      await within(dialog).findByRole("group", { name: "Older threads" });
      expect(readSearches(calls)).toHaveLength(1);

      await userEvent.clear(within(dialog).getByRole("combobox"));
      await userEvent.keyboard(">mark");
      // Fake timers hang the app's own waits here, so this is a real wait: longer than the typing pause.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(readSearches(calls)).toHaveLength(1);
    });

    it("adds the section below the local rows without moving them or the selection, and never shows a thread twice", async () => {
      const localRunbook = SIDEBAR_FIXTURE.threads.find(
        (thread) => thread.id === FIXTURE_THREAD_IDS.runbook,
      )!;
      const older = buildOlderThread("a2", "Runbook for the billing migration");
      const { search } = await openApp({
        handlers: buildSearchHandlers({ body: { items: [localRunbook, older] } }),
      });
      const dialog = await openPalette(search);

      await userEvent.keyboard("runbook");
      const before = readOptions(dialog);
      expect(before).toHaveLength(2);
      expect(before[0]).toContain("Write the retry runbook");
      expect(readSelected(dialog).textContent).toContain("Write the retry runbook");

      await within(dialog).findByRole("group", { name: "Older threads" });

      const after = readOptions(dialog);
      expect(after).toHaveLength(3);
      expect(after[0]).toBe(before[0]);
      expect(after[1]).toContain("Runbook for the billing migration");
      expect(after[2]).toBe(before[1]);
      expect(after.filter((option) => option.includes("Write the retry runbook"))).toHaveLength(1);
      expect(readSelected(dialog).textContent).toContain("Write the retry runbook");
    });

    it("keeps the selection where it was when the answer arrives, and ↑ reaches the last older row", async () => {
      const first = buildOlderThread("a2", "Billing migration, the first");
      const last = buildOlderThread("a3", "Billing migration, the last");
      const { search, router } = await openApp({
        handlers: buildSearchHandlers({ body: { items: [first, last] } }),
      });
      const dialog = await openPalette(search);

      await userEvent.keyboard("billing");
      expect(readSelected(dialog).textContent).toContain("New thread");
      // The user picks the row, which is the only one so far, so the answer leaves it be.
      await userEvent.keyboard("{ArrowUp}");
      await within(dialog).findByRole("group", { name: "Older threads" });
      expect(readSelected(dialog).textContent).toContain("New thread");

      await userEvent.keyboard("{ArrowUp}");
      expect(readSelected(dialog).textContent).toContain("the last");
      await userEvent.keyboard("{Enter}");
      await waitFor(() => {
        expect(router.state.location.pathname).toBe(`/threads/${last.id}`);
      });
    });

    it("does not search again when the window gets the focus back", async () => {
      const { search, calls } = await openApp({
        handlers: buildSearchHandlers({ body: { items: [BILLING_THREAD] } }),
      });
      const dialog = await openPalette(search);
      await userEvent.keyboard("billing");
      await within(dialog).findByRole("group", { name: "Older threads" });

      act(() => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
      });
      await act(async () => {});

      expect(readSearches(calls)).toHaveLength(1);
    });

    it("shows nothing wrong when the controller ignores the text and answers every thread", async () => {
      const unrelated = buildOlderThread("a3", "Rotate the TLS certificates");
      const { search, calls } = await openApp({
        handlers: buildSearchHandlers({ body: { items: [unrelated, BILLING_THREAD] } }),
      });
      const dialog = await openPalette(search);

      await userEvent.keyboard("billing");
      await within(dialog).findByRole("group", { name: "Older threads" });

      expect(readSearches(calls)).toHaveLength(1);
      expect(readOptions(dialog).join()).not.toContain("TLS");
    });

    it("keeps the older rows while the text narrows, and drops them at once for other text", async () => {
      const held = new Map<string, (answer: { body: unknown }) => void>();
      const { search } = await openApp({
        handlers: buildSearchHandlers((call) => {
          const text = new URLSearchParams(call.search).get("text")!;
          if (text === "billing") return { body: { items: [BILLING_THREAD] } };
          return new Promise((resolve) => {
            held.set(text, resolve);
          });
        }),
      });
      const dialog = await openPalette(search);
      await userEvent.keyboard("billing");
      await within(dialog).findByRole("group", { name: "Older threads" });

      await userEvent.keyboard(" web");
      await waitFor(() => {
        expect(held.has("billing web")).toBe(true);
      });
      expect(within(dialog).getByRole("group", { name: "Older threads" })).toBeTruthy();

      await userEvent.clear(within(dialog).getByRole("combobox"));
      await userEvent.keyboard("webhooks");
      expect(within(dialog).queryByRole("group", { name: "Older threads" })).toBeNull();
    });

    it("keeps a row the palette's looser ranker still matches, and its selection, when the answer for longer words leaves it out", async () => {
      const manual = buildOlderThread("a4", "Billing manual");
      const held = new Map<string, (answer: { body: unknown }) => void>();
      const { search, router } = await openApp({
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

      // "mnl" is a subsequence of "Billing manual", which the server's search does not match.
      await userEvent.keyboard(" mnl");
      expect(readSelected(dialog).textContent).toContain("Billing manual");
      await waitFor(() => {
        expect(held.has("billing mnl")).toBe(true);
      });
      held.get("billing mnl")!({ body: { items: [] } });
      await act(async () => {});

      expect(readSelected(dialog).textContent).toContain("Billing manual");
      await userEvent.keyboard("{Enter}");
      await waitFor(() => {
        expect(router.state.location.pathname).toBe(`/threads/${manual.id}`);
      });
    });

    it("adds the rows of an answer that arrives after an edit and removes none", async () => {
      const manual = buildOlderThread("a4", "Billing manual");
      const notes = buildOlderThread("a5", "Billing manual notes");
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
      await waitFor(() => {
        expect(held.has("billing mnl")).toBe(true);
      });

      held.get("billing mnl")!({ body: { items: [notes] } });

      await waitFor(() => {
        expect(readOptions(dialog).join()).toContain("Billing manual notes");
      });
      expect(readOptions(dialog).filter((text) => text.includes("Billing manual"))).toHaveLength(2);
    });

    it("says it is searching when nothing matches and the search is slow, and goes back once the answer is in", async () => {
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
      // The line is one status region that stays in the page, so a screen reader announces each change.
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

    it("keeps the local results and logs when the search fails", async () => {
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
      failure.mockRestore();
    });

    it("says the search failed when nothing else matches, and keeps the New thread row", async () => {
      const failure = vi.spyOn(console, "error").mockImplementation(() => {});
      const { search } = await openApp({
        handlers: buildSearchHandlers({
          status: 500,
          body: buildErrorBody("internal", "search is down"),
        }),
      });
      const dialog = await openPalette(search);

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

    /** Waits a little, in real time, for something that must not happen. */
    const waitQuietly = (ms: number): Promise<void> =>
      new Promise((resolve) => setTimeout(resolve, ms));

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

    /** Returns whether the app has sent a search of Tasks for `text`. */
    const hasAskedTasks = (calls: readonly Call[], text: string): boolean =>
      calls.some(
        (call) => call.path === TASKS_PATH && new URLSearchParams(call.search).get("text") === text,
      );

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

    it("searches Tasks and the Inbox only for a word of 2 letters, and transcripts only for a word of 3", async () => {
      const { search, calls } = await openApp();
      const dialog = await openPalette(search);

      // A single letter is matched whole by the controller and finds little: older threads only.
      await userEvent.keyboard("b");
      await waitFor(() => {
        expect(readSearches(calls)).toHaveLength(1);
      });
      await waitQuietly(100);
      expect(hasAskedTasks(calls, "b")).toBe(false);
      expect(calls.some((call) => call.path === INBOX_QUERY_PATH)).toBe(false);

      await userEvent.keyboard("i");
      await waitFor(() => {
        expect(hasAskedTasks(calls, "bi")).toBe(true);
      });
      expect(calls.some((call) => call.path === INBOX_QUERY_PATH)).toBe(true);
      expect(readRequests(calls, TRANSCRIPTS_PATH)).toHaveLength(0);

      await userEvent.keyboard("l");
      await waitFor(() => {
        expect(readRequests(calls, TRANSCRIPTS_PATH)).toHaveLength(1);
      });
      expect(within(dialog).getByRole("combobox")).toBeTruthy();
    });

    it("counts the letters of a word, not its combining marks, for the search of transcripts", async () => {
      const { search, calls } = await openApp();
      await openPalette(search);

      // "été" with every accent a separate combining mark is 5 characters and 3 letters.
      await userEvent.keyboard("e\u0301te\u0301");

      await waitFor(() => {
        expect(readRequests(calls, TRANSCRIPTS_PATH)).toHaveLength(1);
      });
    });

    it("sends no search for more than 12 words, which the controller refuses, and shows no failure", async () => {
      const failure = vi.spyOn(console, "error").mockImplementation(() => {});
      const { search, calls } = await openApp();
      const dialog = await openPalette(search);

      await userEvent.keyboard(
        "one two three four five six seven eight nine ten eleven twelve thirteen",
      );
      await waitQuietly(400);

      expect(readSearches(calls)).toHaveLength(0);
      expect(readRequests(calls, TRANSCRIPTS_PATH)).toHaveLength(0);
      expect(hasAskedTasks(calls, "one")).toBe(false);
      expect(calls.some((call) => call.path === INBOX_QUERY_PATH)).toBe(false);
      expect(within(dialog).getByRole("status").textContent).toBe("Nothing matches.");
      expect(failure).not.toHaveBeenCalled();
      failure.mockRestore();
    });

    it("sends no search of the Inbox for more than 12 words counted by spaces, which it refuses", async () => {
      const failure = vi.spyOn(console, "error").mockImplementation(() => {});
      const { search, calls } = await openApp();
      const dialog = await openPalette(search);

      // Seven words for the other searches, thirteen for the Inbox, which cuts at spaces.
      const text = "ab - ab - ab - ab - ab - ab - ab";
      await userEvent.keyboard(text);
      await waitFor(() => {
        expect(hasAskedTasks(calls, text)).toBe(true);
      });
      await waitQuietly(100);

      expect(calls.some((call) => call.path === INBOX_QUERY_PATH)).toBe(false);
      expect(within(dialog).getByRole("status").textContent).toBe("Nothing matches.");
      expect(failure).not.toHaveBeenCalled();
      failure.mockRestore();
    });

    it("lists the answers of one pause together, not as each one comes in", async () => {
      const older = buildGate();
      const { search, context } = await openApp({
        handlers: {
          ...buildSearchHandlers(older.handler),
          [`GET ${TASKS_PATH}`]: {
            body: { items: [buildTask(TASK_ID, "Fix the billing export")] },
          },
        },
      });
      const dialog = await openPalette(search);

      await userEvent.keyboard("billing");
      await waitUntilAnswered(context.queryClient, "tasks", "billing");
      await flushQueryNotifications();
      // They wait for the slowest search, which is still inside the 600 ms.
      expect(within(dialog).queryByRole("group", { name: "Tasks" })).toBeNull();

      older.release({ items: [BILLING_THREAD] });

      await within(dialog).findByRole("group", { name: "Tasks" });
      expect(readHeadings(dialog)).toEqual(["Older threads", "Tasks"]);
    });

    it("lists what is in 600 ms after the pause, and puts a section that answers later at the bottom", async () => {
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
      // The transcripts are still out: the Tasks wait for them until the 600 ms are over.
      expect(within(dialog).queryByRole("group", { name: "Tasks" })).toBeNull();
      await within(dialog).findByRole("group", { name: "Tasks" }, { timeout: 2000 });
      const before = readOptions(dialog);
      expect(readHeadings(dialog)).toEqual(["Older threads", "Tasks"]);

      transcripts.release({ items: [buildPassage("…the billing run failed twice…")] });

      await within(dialog).findByRole("group", { name: "In transcripts" });
      expect(readHeadings(dialog)).toEqual(["Older threads", "Tasks", "In transcripts"]);
      const after = readOptions(dialog);
      expect(after.slice(0, 2)).toEqual(before.slice(0, 2));
      // The row that starts a thread stays the last row.
      expect(after[after.length - 1]).toContain("New thread");
      expect(after[2]).toContain("billing run failed");
    });

    it("keeps the rows of the last commit while the next search is pending, then replaces them", async () => {
      const second = buildGate();
      const { search, calls } = await openApp({
        handlers: {
          ...buildSearchHandlers({ body: { items: [] } }),
          [`GET ${TASKS_PATH}`]: (call) =>
            new URLSearchParams(call.search).get("text") === "billing"
              ? { body: { items: [buildTask(TASK_ID, "Fix the billing export")] } }
              : second.handler(),
        },
      });
      const dialog = await openPalette(search);
      await userEvent.keyboard("billing");
      await within(dialog).findByRole("group", { name: "Tasks" });

      await userEvent.keyboard(" run");
      await waitFor(() => {
        expect(hasAskedTasks(calls, "billing run")).toBe(true);
      });
      expect(readOptions(dialog).join()).toContain("Fix the billing export");

      second.release({ items: [buildTask(TASK_ID, "Fix the billing run")] });

      await waitFor(() => {
        expect(readOptions(dialog).join()).toContain("Fix the billing run");
      });
      expect(readOptions(dialog).join()).not.toContain("Fix the billing export");
    });

    it("keeps the selection on its row when a section is added later", async () => {
      const transcripts = buildGate();
      const { search } = await openApp({
        handlers: {
          ...buildSearchHandlers({ body: { items: [] } }),
          [`GET ${TRANSCRIPTS_PATH}`]: transcripts.handler,
          [`GET ${TASKS_PATH}`]: {
            body: { items: [buildTask(TASK_ID, "Fix the billing export")] },
          },
        },
      });
      const dialog = await openPalette(search);
      await userEvent.keyboard("billing");
      await within(dialog).findByRole("group", { name: "Tasks" }, { timeout: 2000 });
      // The first answers took the selection from New thread, which was all there was to select.
      expect(readSelected(dialog).textContent).toContain("Fix the billing export");

      transcripts.release({ items: [buildPassage("…the billing run failed twice…")] });
      await within(dialog).findByRole("group", { name: "In transcripts" });

      expect(readSelected(dialog).textContent).toContain("Fix the billing export");
    });

    it("draws the rows of the earlier words while the new answer is pending, but never selects or runs them", async () => {
      const answers = new Map<string, ReturnType<typeof buildGate>>();
      const { search, router } = await openApp({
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

      // Typing selects the first row again; the Task row is stale, so the New thread row is it.
      await userEvent.keyboard("x");
      expect(readOptions(dialog).join()).toContain("Fix the billing export");
      expect(readSelected(dialog).textContent).toContain("New thread");
      await userEvent.keyboard("{ArrowUp}");
      expect(readSelected(dialog).textContent).toContain("New thread");
      await userEvent.keyboard("{Enter}");

      await waitFor(() => {
        expect(router.state.location.pathname).toBe("/");
      });
    });

    it("lists the answer for the new words in place of the old rows, and selects its first row", async () => {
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
      await userEvent.keyboard("x");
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

    it("says it is searching when only the rows of earlier words are drawn, which nothing can select", async () => {
      const { search } = await openApp({
        handlers: {
          ...buildSearchHandlers({ body: { items: [] } }),
          [`GET ${TASKS_PATH}`]: (call) =>
            new URLSearchParams(call.search).get("text") === "billing"
              ? { body: { items: [buildTask(TASK_ID, "Fix the billing export")] } }
              : buildGate().handler(),
        },
      });
      const dialog = await openPalette(search);
      await userEvent.keyboard("billing");
      await within(dialog).findByRole("group", { name: "Tasks" });

      await userEvent.keyboard("x");

      await waitFor(() => {
        expect(within(dialog).getByRole("status").textContent).toBe("Searching…");
      });
      expect(readOptions(dialog).join()).toContain("Fix the billing export");
    });

    describe("when the user goes back to words already listed", () => {
      it("shows no failure of the words typed past", async () => {
        const failure = vi.spyOn(console, "error").mockImplementation(() => {});
        const { search, context } = await openApp({
          handlers: {
            ...buildSearchHandlers({ body: { items: [] } }),
            // For the longer words one search fails and one stays out, so they never commit.
            [`GET ${TRANSCRIPTS_PATH}`]: (call) =>
              new URLSearchParams(call.search).get("text") === "zzzzx"
                ? buildGate().handler()
                : { body: { items: [] } },
            [`GET ${TASKS_PATH}`]: (call) =>
              new URLSearchParams(call.search).get("text") === "zzzzx"
                ? { status: 500, body: buildErrorBody("internal", "search is down") }
                : { body: { items: [] } },
          },
        });
        const dialog = await openPalette(search);
        await userEvent.keyboard("zzzz");
        // The answers of all four searches are in, so the words have committed.
        for (const source of ["olderThreads", "transcripts", "tasks", "inbox"] as const)
          await waitUntilAnswered(context.queryClient, source, "zzzz");
        await flushQueryNotifications();
        await userEvent.keyboard("x");
        await waitFor(() => {
          expect(
            context.queryClient.getQueryState(["palette-search", "tasks", "zzzzx"])?.status,
          ).toBe("error");
        });

        await userEvent.keyboard("{Backspace}");

        expect(within(dialog).getByRole("status").textContent).toBe("Nothing matches.");
        failure.mockRestore();
      });

      it("lists the answers of the new pause together, not as each one comes in", async () => {
        const transcripts = buildGate();
        let asked = 0;
        const { search, calls, context } = await openApp({
          handlers: {
            ...buildSearchHandlers({ body: { items: [] } }),
            // The first pause for "billing" is answered at once, the second waits for the test.
            [`GET ${TRANSCRIPTS_PATH}`]: (call) => {
              if (new URLSearchParams(call.search).get("text") !== "billing")
                return buildGate().handler();
              asked += 1;
              return asked === 1 ? { body: { items: [] } } : transcripts.handler();
            },
            [`GET ${TASKS_PATH}`]: (call) =>
              new URLSearchParams(call.search).get("text") !== "billing"
                ? buildGate().handler()
                : {
                    body: {
                      items: [
                        buildTask(
                          TASK_ID,
                          asked === 1 ? "Fix the billing export" : "Fix the billing run",
                        ),
                      ],
                    },
                  },
          },
        });
        const dialog = await openPalette(search);
        await userEvent.keyboard("billing");
        await within(dialog).findByText("Fix the billing export");
        await userEvent.keyboard("x");
        await waitFor(() => {
          expect(hasAskedTasks(calls, "billingx")).toBe(true);
        });

        await userEvent.keyboard("{Backspace}");
        await waitUntilAnswered(context.queryClient, "tasks", "billing");
        await flushQueryNotifications();

        // The Tasks have answered the new pause, and wait for the transcripts like any first answer.
        expect(readOptions(dialog).join()).toContain("Fix the billing export");
        transcripts.release({ items: [] });
        await within(dialog).findByText("Fix the billing run");
      });
    });

    it("lists nothing for an answer that arrives while the user has typed on, until the next pause answers", async () => {
      const answers = new Map<string, ReturnType<typeof buildGate>>();
      const { search } = await openApp({
        handlers: {
          ...buildSearchHandlers({ body: { items: [] } }),
          [`GET ${TASKS_PATH}`]: (call) => {
            const gate = buildGate();
            answers.set(new URLSearchParams(call.search).get("text")!, gate);
            return gate.handler();
          },
        },
      });
      const dialog = await openPalette(search);
      await userEvent.keyboard("billing");
      await waitFor(() => {
        expect(answers.has("billing")).toBe(true);
      });

      // The other searches have answered, so this answer completes the commit for "billing"...
      await userEvent.keyboard("x");
      answers.get("billing")!.release({
        items: [buildTask(TASK_ID, "Fix the billing export")],
      });
      // ... which must not list rows for words the user has already typed past (the pause is 180 ms).
      await waitQuietly(60);
      expect(readOptions(dialog).join()).not.toContain("Fix the billing export");

      await waitFor(() => {
        expect(answers.has("billingx")).toBe(true);
      });
      answers.get("billingx")!.release({
        items: [buildTask("01a06d02-7e00-7000-8000-000000000002", "Plan the billing release")],
      });
      await within(dialog).findByText("Plan the billing release");
      expect(readOptions(dialog).join()).not.toContain("Fix the billing export");
    });

    it("adds a section that answers late only while the words are still the ones it was asked for", async () => {
      const transcripts = buildGate();
      const { search } = await openApp({
        handlers: {
          ...buildSearchHandlers({ body: { items: [] } }),
          [`GET ${TRANSCRIPTS_PATH}`]: transcripts.handler,
          [`GET ${TASKS_PATH}`]: (call) =>
            new URLSearchParams(call.search).get("text") === "billing"
              ? { body: { items: [buildTask(TASK_ID, "Fix the billing export")] } }
              : { body: { items: [] } },
        },
      });
      const dialog = await openPalette(search);
      await userEvent.keyboard("billing");
      await within(dialog).findByRole("group", { name: "Tasks" }, { timeout: 2000 });

      await userEvent.keyboard("x");
      transcripts.release({ items: [buildPassage("…the billing run failed twice…")] });
      await waitQuietly(60);

      expect(within(dialog).queryByRole("group", { name: "In transcripts" })).toBeNull();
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

    it("opens the thread at the passage when a transcript row runs", async () => {
      const { search, router } = await openApp({
        handlers: {
          ...buildSearchHandlers({ body: { items: [] } }),
          [`GET ${TRANSCRIPTS_PATH}`]: {
            body: { items: [buildPassage("…the billing run failed twice…")] },
          },
        },
      });
      const opened: unknown[] = [];
      router.subscribe("onBeforeNavigate", (event) => {
        opened.push(event.toLocation.search);
      });
      const dialog = await openPalette(search);
      await userEvent.keyboard("billing");
      const row = await within(dialog).findByRole("option", {
        name: new RegExp(BILLING_THREAD.title),
      });

      await userEvent.click(row);

      await waitFor(() => {
        expect(router.state.location.pathname).toBe(`/threads/${BILLING_THREAD.id}`);
      });
      expect(opened).toContainEqual({ position: 42 });
    });

    it("opens the best passage with ⏎ when the user typed too fast to see the answer, and keeps a row the user picked", async () => {
      const gate = buildGate();
      const { search, router } = await openApp({
        handlers: {
          ...buildSearchHandlers({ body: { items: [] } }),
          [`GET ${TRANSCRIPTS_PATH}`]: gate.handler,
        },
      });
      const dialog = await openPalette(search);
      await userEvent.keyboard("billing");
      expect(readSelected(dialog).textContent).toContain("New thread");

      gate.release({ items: [buildPassage("…the billing run failed twice…")] });
      await within(dialog).findByRole("group", { name: "In transcripts" });

      expect(readSelected(dialog).textContent).toContain(BILLING_THREAD.title);
      await userEvent.keyboard("{Enter}");
      await waitFor(() => {
        expect(router.state.location.pathname).toBe(`/threads/${BILLING_THREAD.id}`);
      });
    });

    it("leaves the selection where the user put it when the answer comes in above it", async () => {
      const gate = buildGate();
      const { search, router } = await openApp({
        handlers: {
          ...buildSearchHandlers({ body: { items: [] } }),
          [`GET ${TRANSCRIPTS_PATH}`]: gate.handler,
        },
      });
      const dialog = await openPalette(search);
      await userEvent.keyboard("billing");
      // New thread is the only row, so ↑ goes round to it: the user has chosen it.
      await userEvent.keyboard("{ArrowUp}");

      gate.release({ items: [buildPassage("…the billing run failed twice…")] });
      await within(dialog).findByRole("group", { name: "In transcripts" });

      expect(readSelected(dialog).textContent).toContain("New thread");
      await userEvent.keyboard("{Enter}");
      await waitFor(() => {
        expect(router.state.location.pathname).toBe("/");
      });
    });

    it("opens a passage of a subagent's transcript on the subagent's page, at the position", async () => {
      const { search, router } = await openApp({
        handlers: {
          ...buildSearchHandlers({ body: { items: [] } }),
          [`GET ${TRANSCRIPTS_PATH}`]: {
            body: {
              items: [
                buildPassage("…the billing run failed twice…", {
                  position: 77,
                  subagentId: FIXTURE_SUBAGENT.id,
                }),
              ],
            },
          },
        },
      });
      const dialog = await openPalette(search);
      await userEvent.keyboard("billing");
      const row = await within(dialog).findByRole("option", {
        name: new RegExp(BILLING_THREAD.title),
      });

      await userEvent.click(row);

      await waitFor(() => {
        expect(router.state.location.pathname).toBe(
          `/threads/${BILLING_THREAD.id}/subagents/${FIXTURE_SUBAGENT.id}`,
        );
      });
      expect(router.state.location.search).toMatchObject({ position: 77 });
    });

    it("opens a Task in Work with its details", async () => {
      const { search, router } = await openApp({
        handlers: {
          ...buildSearchHandlers({ body: { items: [] } }),
          [`GET ${TASKS_PATH}`]: {
            body: { items: [buildTask(TASK_ID, "Fix the billing export")] },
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
    });

    it("opens a pull request in the Inbox, with that thing in its pane", async () => {
      const pullRequest = buildPullRequest(THING_ID, "Retry the billing job");
      const { search, router } = await openApp({
        handlers: {
          ...buildSearchHandlers({ body: { items: [] } }),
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
      await userEvent.click(await within(dialog).findByText("Retry the billing job"));

      await waitFor(() => {
        expect(router.state.location.pathname).toBe("/inbox");
      });
      // The Inbox takes the thing out of the address once its pane shows it.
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
