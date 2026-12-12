/**
 * Tests the last screen through the real router: the screen each launch
 * opens, the fallback when that screen is gone, the screen a sign-in at
 * launch leads to, and the screens stored as the user moves around.
 */
import { describe, expect, it, vi } from "vitest";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DEFAULT_APPEARANCE } from "../../ipc/appearance";
import type { Appearance } from "../../ipc/contract";
import { reloadOnScreen } from "./last-screen";
import {
  buildDiscussionsWikiHandlers,
  DISCUSSION_ID,
  GONE_ID,
  WIKI_PAGE_ID,
} from "./testing-discussions-wiki";
import {
  buildSidebarHandlers,
  FIXTURE_SUBAGENT,
  buildThreadHandlers,
  CONTROLLER_URL,
  createFakeBridge,
  renderApp,
  SIDEBAR_FIXTURE,
  stubApi,
  THREAD_FIXTURES,
} from "./testing";

// The Office's 3D scene needs WebGL, which jsdom does not have.
vi.mock("../office/office-scene", () => ({
  mountOfficeScene: () => ({ setWorld: () => undefined, dispose: () => undefined }),
}));

const thread = THREAD_FIXTURES.finished;
const threadPath = `/threads/${thread.session.id}`;

/** Returns the stored last screen for `controllerUrl`, or `null` when none is stored. */
const readStoredScreen = (controllerUrl = CONTROLLER_URL): string | null =>
  localStorage.getItem(`last-screen:${controllerUrl}`);

/** Stores `path` as the last screen for `controllerUrl`, as an earlier run of the app would. */
const storeScreen = (path: string, controllerUrl = CONTROLLER_URL): void => {
  localStorage.setItem(`last-screen:${controllerUrl}`, path);
};

/**
 * Starts the app with the sidebar fixture and the reads of `threadRecords`,
 * the finished thread unless given, signed in unless `token` is `null`.
 */
const launch = (
  openOn: Appearance["openOn"] = "lastScreen",
  token: string | null = "bearer",
  threadRecords: Parameters<typeof buildThreadHandlers>[0] = thread,
) => {
  stubApi({
    ...buildSidebarHandlers(SIDEBAR_FIXTURE),
    ...buildThreadHandlers(threadRecords),
    ...buildDiscussionsWikiHandlers(),
    "POST /api/v1/auth/login": {
      body: { token: "fresh-bearer", expiresAt: "2026-10-29T12:00:00.000Z" },
    },
  });
  return renderApp(
    createFakeBridge({
      controllerUrl: CONTROLLER_URL,
      ...(token === null ? {} : { token }),
      appearance: { ...DEFAULT_APPEARANCE, openOn },
    }),
  );
};

describe("a launch", () => {
  it("opens stored screens per controller, legacy last-thread, /work, /intake→/inbox, subagent, discussions, and wiki", async () => {
    storeScreen(threadPath);
    storeScreen("/office", "http://another.test");
    expect((await launch()).router.state.location.pathname).toBe(threadPath);
    cleanup();

    localStorage.clear();
    localStorage.setItem(`last-thread:${CONTROLLER_URL}`, thread.session.id);
    expect((await launch()).router.state.location.pathname).toBe(threadPath);
    cleanup();

    for (const [stored, expected] of [
      ["/work", "/work"],
      ["/intake?view=done", "/inbox"],
      ["/discussions", "/discussions"],
      [`/discussions/${DISCUSSION_ID}`, `/discussions/${DISCUSSION_ID}`],
      ["/wiki", "/wiki"],
      [`/wiki/${WIKI_PAGE_ID}`, `/wiki/${WIKI_PAGE_ID}`],
    ] as const) {
      storeScreen(stored);
      expect((await launch()).router.state.location.pathname, stored).toBe(expected);
      cleanup();
    }

    const subagentPath = `/threads/${FIXTURE_SUBAGENT.sessionId}/subagents/${FIXTURE_SUBAGENT.id}`;
    storeScreen(subagentPath);
    expect(
      (await launch("lastScreen", "bearer", THREAD_FIXTURES.delegating)).router.state.location
        .pathname,
    ).toBe(subagentPath);
  });

  it("falls back to / and clears stored path when the stored entity is gone", async () => {
    for (const [path, notFound] of [
      ["/threads/01a06d02-7400-7000-8000-0000000000ff", "This thread was not found."],
      ["/assistants/01a06d02-a000-7000-8000-0000000000ff", "This assistant was not found."],
      [
        `${threadPath}/subagents/01a06d02-5000-7000-8000-0000000000ff`,
        "This thread has no subagent with this id.",
      ],
      [`/discussions/${GONE_ID}`, "This discussion was not found."],
      [`/wiki/${GONE_ID}`, "This wiki page was not found."],
    ] as const) {
      storeScreen(path);
      const { router } = await launch();
      expect(router.state.location.pathname, path).toBe("/");
      expect(screen.queryByText(notFound)).toBeNull();
      expect(readStoredScreen()).toBe("/");
      cleanup();
    }
  });

  it("falls back to / when the stored path is unknown, non-restorable, relative, or has a malformed id", async () => {
    for (const path of [
      "/calendar",
      "/settings/appearance",
      "/login",
      "/office/old",
      "office",
      "../settings",
      "",
      "/threads/not-an-id",
      "/assistants/not-an-id",
      `${threadPath}/subagents/agent:1`,
      "/discussions/not-an-id",
      "/wiki/not-an-id",
    ]) {
      storeScreen(path);
      expect((await launch()).router.state.location.pathname, path).toBe("/");
      cleanup();
    }
  });

  it("opens the Office when Open on is The office, and keeps the stored screen", async () => {
    storeScreen(threadPath);
    const { router } = await launch("office");
    expect(router.state.location.pathname).toBe("/office");
    expect(readStoredScreen()).toBe(threadPath);
    await act(() => router.invalidate());
    expect(readStoredScreen()).toBe(threadPath);
  });

  it("opens the screen a reload asked for once, before Open on, then launches as before", async () => {
    // jsdom does not navigate; the launches below stand for the reloaded window.
    const reload = vi.fn();
    vi.stubGlobal("location", { ...location, reload });
    reloadOnScreen(CONTROLLER_URL, threadPath);
    expect(reload).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();

    expect((await launch("office")).router.state.location.pathname).toBe(threadPath);
    cleanup();
    expect((await launch("office")).router.state.location.pathname).toBe("/office");
  });

  it("forgets the screen a reload asked for when it launches on another controller", async () => {
    vi.stubGlobal("location", { ...location, reload: vi.fn() });
    reloadOnScreen("http://another.test", threadPath);
    vi.unstubAllGlobals();

    expect((await launch("office")).router.state.location.pathname).toBe("/office");
    cleanup();
    expect((await launch("office")).router.state.location.pathname).toBe("/office");
  });
});

describe("a sign-in at launch", () => {
  it("leads to the last screen or the Office per openOn while keeping the stored screen", async () => {
    for (const [openOn, opened] of [
      ["lastScreen", threadPath],
      ["office", "/office"],
    ] as const) {
      storeScreen(threadPath);
      const { router } = await launch(openOn, null);
      expect(router.state.location.pathname).toBe("/login");
      const user = userEvent.setup();
      await user.type(screen.getByRole("textbox", { name: "Username" }), "rogier");
      await user.type(screen.getByLabelText("Password"), "hunter2");
      await user.click(screen.getByRole("button", { name: "Sign in" }));
      await waitFor(() => {
        expect(router.state.location.pathname).toBe(opened);
      });
      expect(readStoredScreen()).toBe(threadPath);
      cleanup();
    }
  });

  it("leads to the screen a reload asked for, when the reload lost the token", async () => {
    vi.stubGlobal("location", { ...location, reload: vi.fn() });
    reloadOnScreen(CONTROLLER_URL, threadPath);
    vi.unstubAllGlobals();

    const { router } = await launch("office", null);
    expect(router.state.location.pathname).toBe("/login");
    const user = userEvent.setup();
    await user.type(screen.getByRole("textbox", { name: "Username" }), "rogier");
    await user.type(screen.getByLabelText("Password"), "hunter2");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(threadPath);
    });
    cleanup();
    expect((await launch("office")).router.state.location.pathname).toBe("/office");
  });
});

describe("moving between screens", () => {
  it("stores navigation without search params, ignores Settings, tracks back/forward, and removes legacy last-thread", async () => {
    localStorage.setItem(`last-thread:${CONTROLLER_URL}`, thread.session.id);
    const { router } = await launch();
    expect(router.state.location.pathname).toBe(threadPath);

    await act(() => router.navigate({ to: "/office", search: { session: thread.session.id } }));
    expect(readStoredScreen()).toBe("/office");
    expect(localStorage.getItem(`last-thread:${CONTROLLER_URL}`)).toBeNull();

    await act(() => router.navigate({ to: "/settings/appearance" }));
    expect(router.state.location.pathname).toBe("/settings/appearance");
    expect(readStoredScreen()).toBe("/office");

    act(() => {
      router.history.back();
    });
    await waitFor(() => {
      expect(readStoredScreen()).toBe("/office");
    });
    act(() => {
      router.history.back();
    });
    await waitFor(() => {
      expect(readStoredScreen()).toBe(threadPath);
    });
    act(() => {
      router.history.forward();
    });
    await waitFor(() => {
      expect(readStoredScreen()).toBe("/office");
    });
  });
});
