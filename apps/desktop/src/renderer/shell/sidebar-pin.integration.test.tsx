/**
 * Tests pinning as the signed-in app renders it: Pin in a row's context menu,
 * also of a waiting thread's row, Unpin in the open thread's More menu, and a
 * pin the controller refuses.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  buildErrorBody,
  buildSidebarHandlers,
  buildThreadHandlers,
  CONTROLLER_URL,
  createFakeBridge,
  FIXTURE_THREAD_IDS,
  type Handler,
  holdAnswer,
  renderApp,
  SIDEBAR_FIXTURE,
  stubApi,
  stubElementSize,
  THREAD_FIXTURES,
} from "../app/testing";

beforeEach(() => {
  stubElementSize(272, 800);
});

const PIN_PATH = "/api/v1/sessions/pin";
const UNPIN_PATH = "/api/v1/sessions/unpin";
const BUN = FIXTURE_THREAD_IDS.bunPin;
const BUN_ROW = /^Bump the Bun pin/;
const WAITING_ROW = /^Fix flaky webhook tests/;

/** Starts the app on `path` with the Bun pin thread pinned at `pinnedAt`, and `handlers` answering the pin calls. */
const start = async (
  handlers: Readonly<Record<string, Handler>>,
  { pinnedAt, path }: { readonly pinnedAt?: string; readonly path?: string } = {},
) => {
  const threads = SIDEBAR_FIXTURE.threads.map((thread) =>
    thread.id === BUN && pinnedAt !== undefined ? { ...thread, pinnedAt } : thread,
  );
  const calls = stubApi({
    ...buildSidebarHandlers({ ...SIDEBAR_FIXTURE, threads }),
    ...buildThreadHandlers({
      ...THREAD_FIXTURES.finished,
      session: threads.find((thread) => thread.id === THREAD_FIXTURES.finished.session.id)!,
    }),
    ...handlers,
  });
  await renderApp(
    createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" }),
    path === undefined ? {} : { path },
  );
  const nav = await screen.findByRole("navigation", { name: "Threads" });
  return { calls, nav };
};

const findPinnedHeading = (nav: HTMLElement): HTMLElement | null =>
  within(nav).queryByRole("heading", { name: "Pinned" });

/** Right-clicks the row named `name`, the only one with that name, and presses Pin. */
const pinFromRowMenu = async (nav: HTMLElement, name = BUN_ROW): Promise<void> => {
  fireEvent.contextMenu(within(nav).getByRole("link", { name }));
  await userEvent.click(await screen.findByRole("menuitem", { name: "Pin", hidden: true }));
};

describe("pinning a thread", () => {
  it("moves the row under Pinned at once from its context menu", async () => {
    const held = holdAnswer();
    const { calls, nav } = await start({ [`POST ${PIN_PATH}`]: held.handler });
    expect(findPinnedHeading(nav)).toBeNull();

    await pinFromRowMenu(nav);

    // The controller has not answered yet.
    await waitFor(() => {
      expect(findPinnedHeading(nav)).not.toBeNull();
    });
    expect(within(nav).getAllByRole("link", { name: BUN_ROW })).toHaveLength(1);
    await waitFor(() => {
      expect(calls.filter((call) => call.path === PIN_PATH).map((call) => call.body)).toEqual([
        { sessionIds: [BUN] },
      ]);
    });
    held.answer({ body: {} });
  });

  it("pins a waiting thread from its row in Waiting on you, the only row it has", async () => {
    const { nav } = await start({ [`POST ${PIN_PATH}`]: holdAnswer().handler });

    await pinFromRowMenu(nav, WAITING_ROW);

    // It still waits, so Waiting on you keeps it.
    await waitFor(() => {
      expect(within(nav).getAllByRole("link", { name: WAITING_ROW })).toHaveLength(2);
    });
    expect(findPinnedHeading(nav)).not.toBeNull();
  });

  it("unpins the open thread from its More menu", async () => {
    const held = holdAnswer();
    const { calls, nav } = await start(
      { [`POST ${UNPIN_PATH}`]: held.handler },
      { pinnedAt: "2026-09-10T09:00:00.000Z", path: `/threads/${BUN}` },
    );
    expect(findPinnedHeading(nav)).not.toBeNull();

    const end = await screen.findByRole("group", { name: "Thread actions" });
    await userEvent.click(within(end).getByRole("button", { name: "More" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Unpin", hidden: true }));

    await waitFor(() => {
      expect(findPinnedHeading(nav)).toBeNull();
    });
    expect(within(nav).getByRole("link", { name: BUN_ROW })).toBeTruthy();
    await waitFor(() => {
      expect(calls.filter((call) => call.path === UNPIN_PATH).map((call) => call.body)).toEqual([
        { sessionIds: [BUN] },
      ]);
    });
    held.answer({ body: {} });
  });

  it("puts the row back and says why when the controller refuses", async () => {
    const { nav } = await start({
      [`POST ${PIN_PATH}`]: () => ({
        status: 404,
        body: buildErrorBody("not_found", "There is no such session."),
      }),
    });

    await pinFromRowMenu(nav);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't pin: There is no such session.");
    await waitFor(() => {
      expect(findPinnedHeading(nav)).toBeNull();
    });
    expect(within(nav).getByRole("link", { name: BUN_ROW })).toBeTruthy();
  });
});
