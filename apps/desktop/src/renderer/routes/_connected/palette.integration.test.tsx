/**
 * Tests the command palette as the signed-in app opens it: what opens and
 * closes it, what it lists with no query and for a query, how the keys move
 * through it, and what its rows do.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { recordThreadOpen } from "../../app/recent-threads";
import {
  buildSidebarHandlers,
  buildThreadHandlers,
  CONTROLLER_URL,
  createFakeBridge,
  FIXTURE_THREAD_IDS,
  readFieldText,
  renderApp,
  SIDEBAR_FIXTURE,
  stubApi,
  THREAD_FIXTURES,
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
  const calls = stubApi({ ...buildSidebarHandlers(SIDEBAR_FIXTURE), ...handlers });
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
    expect(within(dialog).getByText("No threads, projects or commands match.")).toBeTruthy();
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
});
