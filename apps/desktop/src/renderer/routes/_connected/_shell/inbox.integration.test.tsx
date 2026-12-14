/**
 * Tests the Inbox screen through the rendered app: the first page of the
 * default list, a push that updates a row in place and holds an arrival
 * behind "N new", the rail changing the list, a typed token narrowing it, the
 * pane showing the current thing's detail, a next page, and the empty states.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { buildInboxOutline } from "@hercule/client-core/inbox/testing";
import {
  buildErrorBody,
  neverAnswer,
  setVisibility,
  stubElementSize,
  stubIntersectionObserver,
  type Call,
} from "../../../app/testing";
import {
  BASKET,
  OUTLINE,
  LOYALTY,
  SLOTS,
  defaultInbox,
  openInbox,
  readQueries,
  readRowTitles,
  request,
  QUERY_PATH,
  answerQuery,
  waitForUndoLine,
} from "./-inbox.testing";

beforeEach(() => {
  stubIntersectionObserver();
  // jsdom lays nothing out, so every element is 400 by 600: room for about eleven rows.
  stubElementSize(400, 600);
});

afterEach(() => {
  cleanup();
  setVisibility("visible");
  localStorage.clear();
});

describe("the Inbox screen", () => {
  it("draws the first page of Someone waits on me, with its count, and opens the first thing in the pane", async () => {
    const { calls } = await openInbox(defaultInbox());

    await screen.findByRole("treeitem", { name: /Cache delivery slot lookups/ });
    expect(readRowTitles()).toEqual([SLOTS.title, LOYALTY.title, BASKET.title]);
    expect(
      screen.getByRole("heading", { name: "Someone waits on me" }).parentElement!.textContent,
    ).toContain("3");
    expect(readQueries(calls)[0]).toMatchObject({ list: { savedQuery: "waits" } });
    // The pane shows the current thing, which is the first row.
    await waitFor(() => {
      expect(
        within(document.getElementById("inbox-pane")!).getByRole("heading", {
          name: new RegExp(`^${SLOTS.title}`),
        }),
      ).toBeTruthy();
    });
  });

  it("updates a held row in place on a push, and holds an arrival behind N new until Show", async () => {
    const inbox = defaultInbox();
    const { live, calls } = await openInbox(inbox);
    await screen.findByRole("treeitem", { name: /Cache delivery slot lookups/ });
    await waitFor(() => {
      expect(live.readTopics()).toContain("externalEntity");
    });

    const arrival = request(4, "Bump the checkout SDK", "Noa");
    inbox.lists.waits = [
      { ...LOYALTY, title: "Round loyalty points down, again" },
      arrival,
      SLOTS,
      BASKET,
    ];
    act(() => {
      live.pushInvalidation("externalEntity", [LOYALTY.id]);
    });

    // The changed row updates where it stands, and the arrival does not move anything.
    await screen.findByRole("treeitem", { name: /Round loyalty points down, again/ });
    expect(readRowTitles()).toEqual([
      SLOTS.title,
      "Round loyalty points down, again",
      BASKET.title,
    ]);
    const readsBeforeShow = readQueries(calls).length;
    await userEvent.click(await screen.findByRole("button", { name: /1 new/ }));
    // Show reads the first page again before it takes the arrivals in.
    await waitFor(() => {
      expect(readRowTitles()).toContain(arrival.title);
    });
    expect(screen.queryByRole("button", { name: /1 new/ })).toBeNull();
    expect(readQueries(calls).length).toBeGreaterThan(readsBeforeShow);
  });

  it("changes the list when a rail entry is picked", async () => {
    const { calls } = await openInbox(defaultInbox());
    await screen.findByRole("treeitem", { name: /Cache delivery slot lookups/ });

    await userEvent.click(
      within(screen.getByRole("navigation", { name: "Inbox lists" })).getByRole("button", {
        name: /Mine/,
      }),
    );

    await screen.findByRole("heading", { name: "Mine" });
    await waitFor(() => {
      expect(readRowTitles()).toEqual([BASKET.title]);
    });
    expect(readQueries(calls).at(-1)).toMatchObject({ list: { savedQuery: "mine" } });
  });

  it("narrows the list when a field token is typed", async () => {
    const { calls } = await openInbox(defaultInbox());
    await screen.findByRole("treeitem", { name: /Cache delivery slot lookups/ });

    await userEvent.type(screen.getByRole("combobox"), "team:basket ");

    await waitFor(() => {
      expect(readRowTitles()).toEqual([BASKET.title]);
    });
    expect(readQueries(calls).at(-1)).toMatchObject({
      list: { savedQuery: "waits" },
      clauses: [{ key: "team", op: "is", value: "basket" }],
    });
  });

  it("shows the detail of the thing a click makes current", async () => {
    const { calls } = await openInbox(defaultInbox());
    await userEvent.click(
      await screen.findByRole("treeitem", { name: /Round loyalty points down/ }),
    );

    await waitFor(() => {
      expect(
        within(document.getElementById("inbox-pane")!).getByRole("heading", {
          name: new RegExp(`^${LOYALTY.title}`),
        }),
      ).toBeTruthy();
    });
    expect(calls.some((call) => call.path === `/api/v1/external-entities/${LOYALTY.id}`)).toBe(
      true,
    );
  });

  it("shows the thing the address names in the pane, as an urgent signal's notification opens it, then drops it from the address", async () => {
    const { router } = await openInbox(
      defaultInbox(),
      {},
      `/inbox?thing=${encodeURIComponent(LOYALTY.ref)}`,
    );

    await waitFor(() => {
      expect(
        within(document.getElementById("inbox-pane")!).getByRole("heading", {
          name: new RegExp(`^${LOYALTY.title}`),
        }),
      ).toBeTruthy();
    });
    await waitFor(() => {
      expect(router.state.location.search).not.toHaveProperty("thing");
    });
  });

  it("says so when the thing the address names is not in the list", async () => {
    await openInbox(defaultInbox(), {}, "/inbox?thing=acme%3Areview%3A999");

    await waitForUndoLine("That thing is not in this list.");
  });

  it("reads each thing for the pane once while walking, and reads none again when walking back", async () => {
    const { calls, live } = await openInbox(defaultInbox());
    await screen.findByRole("treeitem", { name: /Cache delivery slot lookups/ });
    // Let the live connection's own first read of everything pass, so it is not counted as a step.
    await waitFor(() => {
      expect(live.readTopics()).toContain("externalEntity");
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const readsOf = (id: string) =>
      calls.filter((call) => call.path === `/api/v1/external-entities/${id}`).length;
    const stepTo = async (key: string, title: string) => {
      await userEvent.keyboard(key);
      await waitFor(() => {
        expect(
          within(document.getElementById("inbox-pane")!).getByRole("heading", {
            name: new RegExp(`^${title}`),
          }),
        ).toBeTruthy();
      });
    };
    screen.getByRole("treeitem", { name: /Cache delivery slot lookups/ }).focus();
    const slotsBefore = readsOf(SLOTS.id);

    await stepTo("j", LOYALTY.title);
    await stepTo("j", BASKET.title);
    await stepTo("k", LOYALTY.title);
    await stepTo("k", SLOTS.title);

    expect([SLOTS.id, LOYALTY.id, BASKET.id].map(readsOf)).toEqual([slotsBefore, 1, 1]);
  });

  it("keeps the detail of the thing before drawn, inert and busy, while the next thing is read", async () => {
    const { calls } = await openInbox(defaultInbox(), {
      [`GET /api/v1/external-entities/${LOYALTY.id}`]: neverAnswer,
    });
    await screen.findByRole("treeitem", { name: /Cache delivery slot lookups/ });
    const pane = document.getElementById("inbox-pane")!;
    await within(pane).findByRole("heading", { name: new RegExp(`^${SLOTS.title}`) });
    screen.getByRole("treeitem", { name: /Cache delivery slot lookups/ }).focus();

    await userEvent.keyboard("j");

    await waitFor(() => {
      expect(calls.some((call) => call.path === `/api/v1/external-entities/${LOYALTY.id}`)).toBe(
        true,
      );
    });
    // The read of the new thing is out: the old detail stays, with no quiet shapes in its place.
    const card = pane.querySelector<HTMLElement>(".ib-pane-content")!;
    expect(within(card).getByRole("heading", { name: new RegExp(`^${SLOTS.title}`) })).toBeTruthy();
    expect(card.getAttribute("aria-busy")).toBe("true");
    expect(card.hasAttribute("inert")).toBe(true);
    expect(pane.querySelector(".ib-pane-skel")).toBeNull();
  });

  it("reads no thing for a pane that lies over the list and is closed", async () => {
    // Only the frame is told its width: the list's virtualizer measures itself.
    vi.stubGlobal(
      "ResizeObserver",
      class {
        readonly callback: ResizeObserverCallback;
        constructor(callback: ResizeObserverCallback) {
          this.callback = callback;
        }
        observe(element: Element): void {
          if (!element.classList.contains("ib")) return;
          this.callback([{ contentRect: { width: 900 } } as ResizeObserverEntry], this);
        }
        unobserve(): void {}
        disconnect(): void {}
      },
    );
    const { calls } = await openInbox(defaultInbox());
    await screen.findByRole("treeitem", { name: /Cache delivery slot lookups/ });
    screen.getByRole("treeitem", { name: /Cache delivery slot lookups/ }).focus();
    await userEvent.keyboard("j");
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(calls.some((call) => call.path.startsWith("/api/v1/external-entities/ent"))).toBe(false);
  });

  it("reads the next page when the list nears its end, and holds it with the rest", async () => {
    const inbox = defaultInbox();
    inbox.pageSize = 2;
    const { calls } = await openInbox(inbox);

    await screen.findByRole("treeitem", { name: /Fix the basket rounding/ });
    expect(readRowTitles()).toEqual([SLOTS.title, LOYALTY.title, BASKET.title]);
    expect(readQueries(calls).some((query) => query.mode === "next" && query.after === "2")).toBe(
      true,
    );
  });

  it("keeps the rows of a next page that failed, says why, reads it again only from Retry", async () => {
    const inbox = defaultInbox();
    inbox.lists.everything = Array.from({ length: 60 }, (_, index) =>
      request(index + 1, `Thing ${String(index + 1)}`, "Mei", { arrival: 60 - index }),
    );
    inbox.pageSize = 40;
    let isFailing = true;
    const { calls, live } = await openInbox(
      inbox,
      {
        [QUERY_PATH]: (call: Call) =>
          isFailing && (call.body as { mode: string }).mode === "next"
            ? { status: 500, body: buildErrorBody("internal", "The database is locked.") }
            : answerQuery(inbox, call),
      },
      "/inbox?list=everything",
    );
    const countNextReads = (): number =>
      readQueries(calls).filter((query) => query.mode === "next").length;
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("Could not read the next page: The database is locked.Retry");
    expect(screen.getAllByRole("treeitem")[0]!.getAttribute("aria-setsize")).toBe("40");

    // Scrolling away and near the end again, and a push, read nothing more.
    const scroll = document.querySelector<HTMLElement>(".ib-scroll")!;
    for (const top of [0, 2000, 0, 2000]) {
      scroll.scrollTop = top;
      fireEvent.scroll(scroll);
    }
    const countRefreshes = (): number =>
      readQueries(calls).filter((query) => query.mode === "refresh").length;
    const refreshesBefore = countRefreshes();
    act(() => {
      live.pushInvalidation("externalEntity", []);
    });
    await waitFor(() => {
      expect(countRefreshes()).toBe(refreshesBefore + 1);
    });
    expect(countNextReads()).toBe(1);
    expect(screen.getByRole("alert")).toBe(alert);

    isFailing = false;
    await userEvent.click(within(alert).getByRole("button", { name: "Retry" }));

    await waitFor(() => {
      expect(screen.getAllByRole("treeitem")[0]!.getAttribute("aria-setsize")).toBe("60");
    });
    expect(countNextReads()).toBe(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says nobody waits when the list is empty, and all is clear when nothing is anywhere", async () => {
    const inbox = defaultInbox();
    inbox.lists.waits = [];
    await openInbox(inbox);
    expect(await screen.findByRole("heading", { name: "Nobody waits on you" })).toBeTruthy();
    cleanup();

    const clear = defaultInbox();
    clear.lists.waits = [];
    clear.outline = buildInboxOutline({
      savedQueries: OUTLINE.savedQueries.map((query) => ({ ...query, count: 0 })),
    });
    await openInbox(clear);
    expect(await screen.findByRole("heading", { name: "All clear" })).toBeTruthy();
  });

  it("draws the rail's count bars while the first page is on its way", async () => {
    await openInbox(defaultInbox(), { [QUERY_PATH]: neverAnswer });

    await waitFor(() => {
      expect(document.querySelector(".ib-rail-count-skeleton")).not.toBeNull();
    });
  });

  it("writes the time a failing source's Connection last changed as a 24-hour clock time", async () => {
    const inbox = defaultInbox();
    inbox.outline = {
      ...OUTLINE,
      failing: [{ source: "github", updatedAt: "2026-11-11T09:12:00.000Z" }],
    };
    await openInbox(inbox);

    const line = await screen.findByText(/can’t be read; last changed/);

    expect(line.textContent).toMatch(/last changed \d{2}:\d{2}\./);
  });

  it('starts a search in Everything, tied to the facet\'s source and account, from its "Search the other" row', async () => {
    const inbox = defaultInbox();
    const { calls } = await openInbox({
      ...inbox,
      outline: {
        ...OUTLINE,
        sources: [
          {
            source: "acme",
            count: 3,
            folded: false,
            accounts: [],
            facets: [
              {
                source: "acme",
                connectionId: "0199e0e7-0000-7000-8000-00000000000a",
                key: "team",
                label: "Team",
                plural: "teams",
                values: [{ value: "basket", label: "Basket", count: 1 }],
                more: 4,
              },
            ],
          },
        ],
      },
    });
    await screen.findByRole("treeitem", { name: /Cache delivery slot lookups/ });

    await userEvent.click(await screen.findByRole("button", { name: "Search the other 4" }));
    await userEvent.type(screen.getByRole("combobox"), "Payments ");

    await waitFor(() => {
      expect(readQueries(calls).at(-1)).toMatchObject({
        list: { savedQuery: "everything" },
        clauses: [
          {
            key: "team",
            op: "is",
            value: "Payments",
            source: "acme",
            connectionId: "0199e0e7-0000-7000-8000-00000000000a",
          },
        ],
      });
    });
  });

  it("offers the values of the field being typed", async () => {
    const { calls } = await openInbox(defaultInbox(), {
      "POST /api/v1/external-entities/inbox/values": () => ({
        body: { values: [{ value: "Checkout", label: "Checkout", count: 3, source: "github" }] },
      }),
    });
    await screen.findByRole("treeitem", { name: /Cache delivery slot lookups/ });

    await userEvent.type(screen.getByRole("combobox"), "team:");

    expect(await screen.findByRole("option", { name: /team:Checkout/, hidden: true })).toBeTruthy();
    expect(calls.find((call) => call.path.endsWith("/inbox/values"))?.body).toMatchObject({
      key: "team",
      list: { savedQuery: "waits" },
    });
  });
});
