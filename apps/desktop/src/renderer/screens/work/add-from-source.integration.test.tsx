/**
 * Tests From a source in the Add to Work sheet against a stubbed controller:
 * the suggestions, the search that waits for typing to stop and throws away
 * an older answer, adding a thing (the row turning to a check, Return, the
 * undo), a pasted link moving the tab, and every state of the sheet's table.
 */
import { Suspense, type JSX } from "react";
import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { createClient, queryKeys } from "@hercule/client-core";
import { buildPlace } from "@hercule/client-core/work/testing";
import type {
  EntitySearchReply,
  EntitySearchResult,
  EntitySuggestions,
  PluginDetail,
} from "@hercule/contract";
import { createQueryClient } from "../../app/query-client";
import {
  buildErrorBody,
  CONTROLLER_URL,
  holdAnswer,
  stubApi,
  type Call,
  type Handler,
} from "../../app/testing";
import { createUndoStack } from "../../app/undo-stack";
import { AddFromSource, type AddedThing } from "./add-from-source";
import { AddTaskSheet } from "./add-task-sheet";

const SEARCH_PATH = "GET /api/v1/external-entities/search";
const SUGGESTIONS_PATH = "GET /api/v1/external-entities/suggestions";
const ADD_PATH = "POST /api/v1/external-entities/add-to-work";
const ENTITY_ID = "01a06d02-7e00-7000-8000-000000000a01";
const TASK_ID = "01a06d02-7e00-7000-8000-000000000b01";

const buildSource = (id: string, displayName: string): PluginDetail => ({
  id,
  displayName,
  hostApi: 8,
  capabilities: ["entities"],
  enabled: true,
  status: { _tag: "active" },
  config: {},
  contributions: [],
  intake: { eventKinds: [], signalKinds: [] },
  entityKinds: [
    {
      word: `${id}/issue`,
      noun: "Issue",
      card: "compact",
      refPrefix: `${id}:issue:`,
      pace: "fast",
      patience: 24,
      identifier: "#{number}",
      person: null,
      owner: null,
      status: null,
      facts: [],
      reasons: {},
    },
  ],
});

const PLUGINS = [buildSource("relay", "Relay"), buildSource("acme", "Acme")];

const BASKET = buildPlace("relay:project:basket", "Basket rebuild", {
  kind: "relay/project",
  caption: "Relay project",
  status: { shape: "half", tone: "active", label: "In progress" },
  progress: { fraction: 0.4, done: 9, total: 22 },
});
const PRICING = buildPlace("relay:project:pricing", "Pricing rules", {
  kind: "relay/project",
  caption: "Relay project",
});

const buildResult = (overrides: Partial<EntitySearchResult> = {}): EntitySearchResult => ({
  ref: "relay:issue:301",
  kind: "relay/issue",
  noun: "Issue",
  identifier: "WEB-301",
  title: "Gift message is cut off at 140 characters",
  location: "Gift cards",
  status: { shape: "dashed", tone: "quiet", label: "Backlog" },
  standing: "new",
  ...overrides,
});
const WEB_302 = buildResult({
  ref: "relay:issue:302",
  identifier: "WEB-302",
  title: "Gift wrap option on the basket page",
  location: "Gift cards, Basket rebuild",
});

const buildReply = (overrides: Partial<EntitySearchReply> = {}): EntitySearchReply => ({
  source: "relay",
  outcome: "results",
  results: [buildResult(), WEB_302],
  incomplete: false,
  linkSources: [],
  ...overrides,
});

const SUGGESTIONS: EntitySuggestions = {
  suggestions: [
    {
      ref: "relay:issue:268",
      kind: "relay/issue",
      noun: "Issue",
      identifier: "WEB-268",
      title: "Basket badge does not update after undo",
      url: "https://relay.example/WEB-268",
      status: { shape: "dashed", tone: "quiet", label: "Todo" },
      alsoIn: [BASKET.ref],
    },
    {
      ref: "relay:issue:279",
      kind: "relay/issue",
      noun: "Issue",
      identifier: "WEB-279",
      title: "Multi-buy label wraps on small phones",
      url: "https://relay.example/WEB-279",
      status: { shape: "dashed", tone: "quiet", label: "Todo" },
      alsoIn: [PRICING.ref, BASKET.ref],
    },
  ],
  places: [PRICING],
  truncated: false,
};

const ADDED = {
  id: ENTITY_ID,
  taskId: TASK_ID,
  created: true,
  stage: "exploring",
  followed: true,
};

const readSearchText = (call: Call): string | null => new URLSearchParams(call.search).get("text");
const listSearches = (calls: readonly Call[]): readonly Call[] =>
  calls.filter((call) => `${call.method} ${call.path}` === SEARCH_PATH);

const renderSheet = ({
  handlers = {},
  opening = { sourceId: "relay" },
  isOffline = false,
  projectId = null,
  places = [BASKET, PRICING],
  queryClient = createQueryClient(),
}: {
  readonly handlers?: Readonly<Record<string, Handler>>;
  readonly opening?: { readonly sourceId?: string; readonly scopeRef?: string };
  readonly isOffline?: boolean;
  readonly projectId?: string | null;
  readonly places?: readonly (typeof BASKET)[];
  readonly queryClient?: ReturnType<typeof createQueryClient>;
} = {}) => {
  const calls = stubApi({
    "GET /api/v1/plugins": { body: PLUGINS },
    [SUGGESTIONS_PATH]: { body: SUGGESTIONS },
    [SEARCH_PATH]: (call) => ({
      body: buildReply({ source: new URLSearchParams(call.search).get("source") ?? "relay" }),
    }),
    ...handlers,
  });
  const client = createClient({ baseUrl: CONTROLLER_URL, token: "bearer" });
  const added: AddedThing[] = [];
  const undoStack = createUndoStack<unknown>();
  undoStack.registerFallback({ buildPage: () => undefined, report: () => {} });
  const onFailed = vi.fn<(message: string) => void>();
  const onOpenTask = vi.fn<(taskId: string) => void>();
  const onClose = vi.fn<() => void>();
  const sheet = (): JSX.Element => (
    <QueryClientProvider client={queryClient}>
      <Suspense fallback={null}>
        <AddTaskSheet
          lane={{ id: "no-project", name: "No project", projectId: null }}
          result={null}
          onCreate={() => Promise.resolve()}
          onClose={onClose}
          onNewInitiative={() => {}}
          fromSource={
            <AddFromSource
              client={client}
              places={places}
              opening={opening}
              projectId={projectId}
              isOffline={isOffline}
              reserveGesture={undoStack.reserve}
              onAdded={(thing) => {
                added.push(thing);
              }}
              onFailed={onFailed}
              onOpenTask={onOpenTask}
            />
          }
        />
      </Suspense>
    </QueryClientProvider>
  );
  const view = render(sheet());
  return { calls, added, undoStack, onFailed, onOpenTask, onClose, unmount: view.unmount };
};

const findSearch = (name = "Search Relay, or paste a link"): Promise<HTMLInputElement> =>
  screen.findByRole<HTMLInputElement>("textbox", { name });

const readScopeChoice = (): string | undefined =>
  screen.getByRole<HTMLSelectElement>("combobox", { name: "Narrow the search" }).selectedOptions[0]
    ?.textContent;

const getRow = (identifier: string): HTMLElement =>
  screen.getByText(identifier).closest("button") as HTMLElement;

const searchFor = async (words = "gift"): Promise<ReturnType<typeof userEvent.setup>> => {
  const user = userEvent.setup();
  await user.type(await findSearch(), words);
  await screen.findByText("From Relay");
  return user;
};

describe("AddFromSource", () => {
  it("focuses search, lists source tabs and deduplicated suggestions, and respects opening scopeRef", async () => {
    const first = renderSheet();
    const search = await findSearch();
    expect(document.activeElement).toBe(search);
    expect(screen.getByRole("button", { name: "Relay", pressed: true })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Acme", pressed: false })).toBeTruthy();
    expect(readScopeChoice()).toBe("all of Relay");

    expect(await screen.findByText("Basket rebuild")).toBeTruthy();
    expect(screen.getByText("Suggestions")).toBeTruthy();
    expect(screen.getByText("9 of 22")).toBeTruthy();
    expect(screen.getAllByText("WEB-279")).toHaveLength(1);
    expect(screen.getByText("Also in Basket rebuild")).toBeTruthy();
    first.unmount();

    const scoped = renderSheet({ opening: { sourceId: "relay", scopeRef: BASKET.ref } });
    await findSearch();
    expect(
      screen.getByRole<HTMLSelectElement>("combobox", { name: "Narrow the search" }).value,
    ).toBe(BASKET.ref);
    await screen.findByText("WEB-268");
    const read = scoped.calls.find((call) => call.path === "/api/v1/external-entities/suggestions");
    expect(read?.search).toBe(`?contextRef=${encodeURIComponent(BASKET.ref)}`);
  });

  it("debounces search, shows results with standing, clears back to suggestions, and surfaces search errors", async () => {
    const held = holdAnswer();
    const first = renderSheet({
      handlers: {
        [SEARCH_PATH]: () => held.handler(),
      },
    });
    const user = userEvent.setup();
    const search = await findSearch();
    await user.type(search, "gift");
    expect(listSearches(first.calls)).toHaveLength(0);

    expect(await screen.findByText("Searching Relay…")).toBeTruthy();
    held.answer({
      body: buildReply({
        results: [buildResult(), buildResult({ ...WEB_302, standing: "on-work", taskId: TASK_ID })],
      }),
    });

    expect(await screen.findByText("From Relay")).toBeTruthy();
    expect(listSearches(first.calls)).toHaveLength(1);
    expect(readSearchText(listSearches(first.calls)[0]!)).toBe("gift");
    expect(screen.getByText("2 results")).toBeTruthy();
    expect(within(getRow("WEB-301")).getByText("Gift cards · New to Hercule")).toBeTruthy();
    expect(within(getRow("WEB-302")).getByText("On Work")).toBeTruthy();

    await user.clear(search);
    expect(await screen.findByText("Suggestions")).toBeTruthy();
    first.unmount();

    renderSheet({
      handlers: {
        [SEARCH_PATH]: () => ({
          status: 500,
          body: buildErrorBody("internal", "The source did not answer."),
        }),
      },
    });
    await user.type(await findSearch(), "toaster");
    expect(await screen.findByText(/^Could not search Relay\./)).toBeTruthy();
  });

  it("aborts an older search request and discards its late answer when a newer search runs", async () => {
    const older = holdAnswer();
    const { calls } = renderSheet({
      handlers: {
        [SEARCH_PATH]: (call) =>
          readSearchText(call) === "gi"
            ? older.handler()
            : { body: buildReply({ results: [WEB_302] }) },
      },
    });
    const sentFetch = globalThis.fetch;
    const searchSignals: Array<AbortSignal | null | undefined> = [];
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      if (url.includes("/external-entities/search")) searchSignals.push(init?.signal);
      return sentFetch(url, init);
    });
    const user = userEvent.setup();
    const search = await findSearch();

    await user.type(search, "gi");
    await waitFor(() => {
      expect(listSearches(calls)).toHaveLength(1);
    });
    expect(searchSignals[0]?.aborted).toBe(false);

    await user.type(search, "ft");
    expect(await screen.findByText("WEB-302")).toBeTruthy();
    expect(searchSignals[0]?.aborted).toBe(true);

    older.answer({ body: buildReply({ results: [buildResult()] }) });
    await Promise.resolve();
    expect(screen.queryByText("WEB-301")).toBeNull();
    expect(screen.getByText("WEB-302")).toBeTruthy();
  });

  it("searches a chosen context and widens to the whole source on button click", async () => {
    const { calls } = renderSheet({
      opening: { sourceId: "relay", scopeRef: BASKET.ref },
      handlers: {
        [SEARCH_PATH]: (call) => ({
          body: buildReply({
            ...(new URLSearchParams(call.search).has("scopeRef")
              ? { outcome: "no-match" as const, results: [] }
              : { results: [buildResult()] }),
          }),
        }),
      },
    });
    const user = userEvent.setup();

    await user.type(await findSearch(), "toaster");
    expect(await screen.findByText('Nothing in Basket rebuild matches "toaster".')).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Search all of Relay" }));
    expect(await screen.findByText("WEB-301")).toBeTruthy();
    const last = listSearches(calls).at(-1)!;
    expect(new URLSearchParams(last.search).has("scopeRef")).toBe(false);
    expect(readScopeChoice()).toBe("all of Relay");
  });

  it("handles pasted links: switches tab in one request, reports inaccessible links, and lists supported sources for unknown links", async () => {
    const LINK = "https://acme.example/shop/issues/7";
    const user = userEvent.setup();

    const switched = renderSheet({
      handlers: {
        [SEARCH_PATH]: () => ({
          body: buildReply({
            source: "acme",
            results: [buildResult({ ref: "acme:issue:7", kind: "acme/issue", identifier: "#7" })],
          }),
        }),
      },
    });
    await user.click(await findSearch());
    await user.paste(LINK);
    expect(await screen.findByText("Found from the link")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Acme", pressed: true })).toBeTruthy();
    expect(screen.getByText("Reading this link from Acme.")).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Search Acme, or paste a link" })).toBeTruthy();
    expect(listSearches(switched.calls)).toHaveLength(1);
    switched.unmount();

    const locked = renderSheet({
      handlers: {
        [SEARCH_PATH]: () => ({
          body: buildReply({
            outcome: "inaccessible",
            results: [
              { ref: "relay:issue:301", kind: "relay/issue", noun: "Issue", standing: "new" },
            ],
          }),
        }),
      },
    });
    await user.click(await findSearch());
    await user.paste(LINK);
    expect(await screen.findByText("You cannot open this Relay issue.")).toBeTruthy();
    expect(screen.queryByText("Gift message is cut off at 140 characters")).toBeNull();
    locked.unmount();

    renderSheet({
      handlers: {
        [SEARCH_PATH]: () => ({
          body: buildReply({
            outcome: "unknown-link",
            results: [],
            linkSources: ["relay", "acme"],
          }),
        }),
      },
    });
    await user.click(await findSearch());
    await user.paste("https://nowhere.example/thing/1");
    expect(
      await screen.findByText(
        "This link is not from a connected source. Hercule can read links from Relay, Acme.",
      ),
    ).toBeTruthy();
  });

  it("adds a row optimistically in place with projectId, restores focus, and handles Return (searching first or skipping on-work)", async () => {
    const held = holdAnswer();
    const PROJECT_ID = "01a06d02-7e00-7000-8000-000000000c01";
    const first = renderSheet({ projectId: PROJECT_ID, handlers: { [ADD_PATH]: held.handler } });
    const user = await searchFor();
    const rowsBefore = screen
      .getAllByRole("button")
      .filter((each) => each.dataset.ref !== undefined);

    await user.click(getRow("WEB-301"));
    expect((getRow("WEB-301") as HTMLButtonElement).disabled).toBe(true);
    held.answer({ body: ADDED });

    await waitFor(() => {
      expect(within(getRow("WEB-301")).getByText("Exploring")).toBeTruthy();
    });
    expect(screen.getAllByRole("button").filter((each) => each.dataset.ref !== undefined)).toEqual(
      rowsBefore,
    );
    expect(first.added[0]).toMatchObject({
      taskId: TASK_ID,
      line: "Added to Exploring. Hercule now follows WEB-301.",
    });
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: /^Search Relay/ }));
    expect(first.calls.find((c) => `${c.method} ${c.path}` === ADD_PATH)?.body).toEqual({
      ref: "relay:issue:301",
      projectId: PROJECT_ID,
    });
    first.unmount();

    // Return before debounce finishes searches first without adding; Return on results skips on-work and adds next (with no projectId).
    const second = renderSheet({
      handlers: {
        [SEARCH_PATH]: () => ({
          body: buildReply({
            results: [buildResult({ standing: "on-work", taskId: TASK_ID }), WEB_302],
          }),
        }),
        [ADD_PATH]: { body: { ...ADDED, followed: false } },
      },
    });
    await user.type(await findSearch(), "gift{Enter}");
    await screen.findByText("From Relay");
    expect(second.calls.some((call) => call.path.endsWith("/add-to-work"))).toBe(false);

    await user.keyboard("{Enter}");
    await waitFor(() => {
      expect(second.calls.some((call) => call.path.endsWith("/add-to-work"))).toBe(true);
    });
    expect(second.calls.find((call) => call.path.endsWith("/add-to-work"))?.body).toEqual({
      ref: WEB_302.ref,
    });
  });

  it("opens on-work rows instead of adding, restores row on failure, and skips undo when already on Work", async () => {
    const onWork = renderSheet({
      handlers: {
        [SEARCH_PATH]: () => ({
          body: buildReply({ results: [buildResult({ standing: "on-work", taskId: TASK_ID })] }),
        }),
      },
    });
    const user = await searchFor();
    await user.click(getRow("WEB-301"));
    expect(onWork.onOpenTask).toHaveBeenCalledExactlyOnceWith(TASK_ID);
    expect(onWork.calls.some((call) => call.path.endsWith("/add-to-work"))).toBe(false);
    onWork.unmount();

    const failed = renderSheet({
      handlers: {
        [ADD_PATH]: { status: 409, body: buildErrorBody("conflict", "It changed. Try again.") },
      },
    });
    await searchFor();
    await user.click(getRow("WEB-301"));
    await waitFor(() => {
      expect(failed.onFailed).toHaveBeenCalledOnce();
    });
    expect(failed.onFailed.mock.calls[0]?.[0]).toMatch(/^Could not add WEB-301: /);
    expect((getRow("WEB-301") as HTMLButtonElement).disabled).toBe(false);
    failed.unmount();

    const existing = renderSheet({
      handlers: {
        [ADD_PATH]: { body: { ...ADDED, created: false, stage: "building", followed: false } },
      },
    });
    await searchFor();
    await user.click(getRow("WEB-301"));
    await waitFor(() => {
      expect(existing.added).toHaveLength(1);
    });
    expect(existing.added[0]).toMatchObject({
      line: "WEB-301 is already on Work, in Building.",
      wasCreated: false,
    });
    expect(await existing.undoStack.undo()).toEqual({ kind: "empty" });
  });

  it("undoes an add (including waiting for an in-flight add), and keeps row disabled when undo is refused", async () => {
    const undoPath = `POST /api/v1/external-entities/${ENTITY_ID}/take-on/undo`;

    // Normal undo re-enables the row.
    const normal = renderSheet({
      handlers: { [ADD_PATH]: { body: ADDED }, [undoPath]: { body: { undone: true } } },
    });
    const user = await searchFor();
    await user.click(getRow("WEB-301"));
    await waitFor(() => {
      expect(normal.added).toHaveLength(1);
    });
    expect(await normal.undoStack.undo()).toEqual({
      kind: "reversed",
      words: "Added WEB-301 to Work",
    });
    await waitFor(() => {
      expect((getRow("WEB-301") as HTMLButtonElement).disabled).toBe(false);
    });
    expect(normal.calls.find((call) => call.path.endsWith("/take-on/undo"))?.body).toEqual({
      taskId: TASK_ID,
    });
    normal.unmount();

    // Undo while add is still in flight waits for add, then undoes.
    const held = holdAnswer();
    const inFlight = renderSheet({
      handlers: { [ADD_PATH]: held.handler, [undoPath]: { body: { undone: true } } },
    });
    await searchFor();
    await user.click(getRow("WEB-301"));
    const undone = inFlight.undoStack.undo();
    expect(inFlight.calls.some((call) => call.path.endsWith("/take-on/undo"))).toBe(false);
    held.answer({ body: ADDED });
    expect(await undone).toEqual({ kind: "reversed", words: "Added WEB-301 to Work" });
    inFlight.unmount();

    // Refused undo reports reason and leaves row disabled.
    const refused = renderSheet({
      handlers: {
        [ADD_PATH]: { body: ADDED },
        [undoPath]: { body: { undone: false, reason: "A Thread has started on this Task." } },
      },
    });
    await searchFor();
    await user.click(getRow("WEB-301"));
    await waitFor(() => {
      expect(refused.added).toHaveLength(1);
    });
    expect(await refused.undoStack.undo()).toEqual({
      kind: "failed",
      words: "Added WEB-301 to Work",
      reason: "A Thread has started on this Task.",
    });
    expect((getRow("WEB-301") as HTMLButtonElement).disabled).toBe(true);
  });

  it("keeps added suggestion rows stable across refreshes, and restores live suggestions if add fails", async () => {
    const user = userEvent.setup();

    // Successful add keeps row in place even when an in-flight suggestions read drops it.
    const queryClient = createQueryClient();
    const later = holdAnswer();
    let reads = 0;
    const kept = renderSheet({
      queryClient,
      handlers: {
        [SUGGESTIONS_PATH]: () => (++reads === 1 ? { body: SUGGESTIONS } : later.handler()),
        [ADD_PATH]: { body: ADDED },
      },
    });
    await screen.findByText("WEB-268");
    void queryClient.invalidateQueries({ queryKey: queryKeys.entitySuggestions() });
    await waitFor(() => {
      expect(reads).toBe(2);
    });
    await user.click(getRow("WEB-268"));
    later.answer({ body: { ...SUGGESTIONS, suggestions: [SUGGESTIONS.suggestions[1]!] } });
    await waitFor(() => {
      expect(within(getRow("WEB-268")).getByText("Exploring")).toBeTruthy();
    });
    expect(screen.getByText("WEB-279")).toBeTruthy();
    kept.unmount();

    // Failed add shows the updated live suggestions again.
    const failClient = createQueryClient();
    const failLater = holdAnswer();
    let failReads = 0;
    renderSheet({
      queryClient: failClient,
      handlers: {
        [SUGGESTIONS_PATH]: () => (++failReads === 1 ? { body: SUGGESTIONS } : failLater.handler()),
        [ADD_PATH]: { status: 500, body: buildErrorBody("internal", "The source did not answer.") },
      },
    });
    await screen.findByText("WEB-268");
    void failClient.invalidateQueries({ queryKey: queryKeys.entitySuggestions() });
    await waitFor(() => {
      expect(failReads).toBe(2);
    });
    await user.click(getRow("WEB-268"));
    failLater.answer({ body: { ...SUGGESTIONS, suggestions: [SUGGESTIONS.suggestions[1]!] } });
    await waitFor(() => {
      expect(screen.queryByText("WEB-268")).toBeNull();
    });
    expect(screen.getByText("WEB-279")).toBeTruthy();
  });

  it("in offline mode narrows suggestions locally without searching and reports offline add failure", async () => {
    const { onFailed, calls } = renderSheet({
      isOffline: true,
      handlers: {
        [ADD_PATH]: () => {
          throw new TypeError("Failed to fetch");
        },
      },
    });
    const user = userEvent.setup();

    await user.type(await findSearch(), "badge");
    await screen.findByText("WEB-268");
    expect(screen.queryByText("WEB-279")).toBeNull();
    expect(listSearches(calls)).toHaveLength(0);

    await user.click(screen.getByText("WEB-268"));
    await waitFor(() => {
      expect(onFailed).toHaveBeenCalledExactlyOnceWith(
        "You are offline, so WEB-268 was not added. Try again when you are back.",
      );
    });
    expect((getRow("WEB-268") as HTMLButtonElement).disabled).toBe(false);
  });

  it("switches source tabs to re-search, steps back on Esc (clear then close), and hides when no source plugin exists", async () => {
    const user = userEvent.setup();
    const { calls, onClose, unmount } = renderSheet();
    const search = await findSearch();
    await user.type(search, "gift");
    await screen.findByText("From Relay");

    await user.click(screen.getByRole("button", { name: "Acme" }));
    expect(
      await screen.findByRole("textbox", { name: "Search Acme, or paste a link" }),
    ).toBeTruthy();
    await waitFor(() => {
      expect(
        listSearches(calls).map((call) => new URLSearchParams(call.search).get("source")),
      ).toEqual(["relay", "acme"]);
    });

    await user.click(screen.getByRole("textbox", { name: "Search Acme, or paste a link" }));
    await user.keyboard("{Escape}");
    expect(
      screen.getByRole<HTMLInputElement>("textbox", { name: "Search Acme, or paste a link" }).value,
    ).toBe("");
    expect(onClose).not.toHaveBeenCalled();

    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledOnce();
    unmount();

    renderSheet({ handlers: { "GET /api/v1/plugins": { body: [] } } });
    await screen.findByRole("textbox", { name: "New Task" });
    expect(screen.queryByText("From a source")).toBeNull();
  });
});
