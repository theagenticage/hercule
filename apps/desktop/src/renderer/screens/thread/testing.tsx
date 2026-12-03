/**
 * Test helpers for the parts of the thread screen: the header, the composer,
 * the dock, the queued inputs, the menus and the paragraph being written.
 *
 * A part is rendered alone, so its test does not depend on the rest of the
 * screen. It still runs against the real client and the stubbed controller of
 * `app/testing`, whose cleanup runs after each test.
 */
import type { JSX, ReactNode } from "react";
import { vi } from "vitest";
import { act, render } from "@testing-library/react";
import { QueryClientProvider, useSuspenseQuery, type QueryClient } from "@tanstack/react-query";
import type { HerculeClient } from "@hercule/client-core";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { DoneMovesProvider } from "../../app/done-moves";
import type { PendingSubmissions } from "../../app/pending-submissions";
import { ensureShellData, ensureThreadData, sessionQuery } from "../../app/queries";
import { useKeepRequestDrafts } from "../../app/request-drafts";
import { SessionPresentationProvider } from "../../app/session-presentation";
import {
  buildSidebarHandlers,
  buildTestContext,
  buildThreadHandlers,
  CONTROLLER_URL,
  createFakeBridge,
  SIDEBAR_FIXTURE,
  stubApi,
  type Call,
  type FakeBridge,
  type Handler,
  type LiveStub,
  type ThreadRecords,
} from "../../app/testing";
import { ThreadSplit } from "../side-pane/thread-split";
import { ThreadServersProvider } from "./thread-servers";

/**
 * Renders `children` inside the servers of the thread `sessionId`, as the
 * thread's page does. It reads the session itself, so `children` keep their
 * identity and are not drawn again when the session changes.
 */
function ProvideThreadServers({
  sessionId,
  client,
  children,
}: {
  readonly sessionId: string;
  readonly client: HerculeClient;
  readonly children: ReactNode;
}): JSX.Element {
  const session = useSuspenseQuery(sessionQuery(client, sessionId)).data;
  return (
    <ThreadServersProvider thread={{ kind: "started", session, hasMcpLine: false }}>
      {children}
    </ThreadServersProvider>
  );
}

/** A part of the thread screen, drawn for the thread `sessionId`. */
export type ThreadPart = (props: { readonly sessionId: string }) => JSX.Element;

/** What `renderThreadPart` returns. */
export interface RenderedThreadPart {
  /** The requests the app sent the stubbed controller, oldest first. */
  readonly calls: readonly Call[];
  /** The app's query cache, for a test that waits until no write is running. */
  readonly queryClient: QueryClient;
  /** The client the app reads with, whose query options name the cache's keys. */
  readonly client: HerculeClient;
  /** What each thread's composer holds and has not sent. */
  readonly pendingSubmissions: PendingSubmissions;
  /** The live connection's stub, to push the rows and taps a Thread's agent writes. */
  readonly live: LiveStub;
  /** Sends a menu command, as main does when the user picks the menu item. */
  readonly sendMenuCommand: FakeBridge["sendMenuCommand"];
}

/**
 * Renders `Part` for the thread in `thread`, as the thread screen will, and
 * returns the requests the app sends the stubbed controller, with the app's
 * query cache and pending submissions.
 *
 * The controller holds the sidebar fixture's records, with `thread.session`
 * in place of the fixture's thread of the same id, and answers the thread's
 * own reads from `thread`. `handlers` add or replace answers, such as the
 * answer to `session.respondToApprovalRequest`.
 *
 * The router has the app's `_connected` route id, so the part finds the
 * bridge and the controller in its route context, the app's paths `/`,
 * `/threads/$sessionId` and `/assistants/$assistantId`, so the part's links
 * resolve, and the app's id for
 * the thread's route under `_shell`, so a part that matches that route finds
 * it. The shell route offers the session presentation and the Done moves, as
 * the app's does. It starts at the thread, whose loader makes the reads the shell's and
 * the thread's loaders make. So, as in the app, nothing waits once this
 * returns. The thread's route keeps the thread's Request drafts, as the
 * thread's layout route does in the app, and draws the part in the thread's
 * split when asked to.
 */
export const renderThreadPart = async (
  Part: ThreadPart,
  {
    thread,
    handlers = {},
    withoutServers = false,
    inThreadSplit = false,
  }: {
    readonly thread: ThreadRecords;
    readonly handlers?: Readonly<Record<string, Handler>>;
    /**
     * Leaves out the thread's servers, as where a transcript is drawn outside the thread's page,
     * such as the first moments of a thread in the Inbox.
     */
    readonly withoutServers?: boolean;
    /**
     * Draws the part in the thread's split (`ThreadSplit`), as the thread's layout route does,
     * for a part that opens the side pane or sits beside the header's right end. Without it,
     * the part is drawn as the Office's drawer draws the thread's page.
     */
    readonly inThreadSplit?: boolean;
  },
): Promise<RenderedThreadPart> => {
  const sessionId = thread.session.id;
  const calls = stubApi({
    ...buildSidebarHandlers({
      ...SIDEBAR_FIXTURE,
      threads: SIDEBAR_FIXTURE.threads.map((each) =>
        each.id === sessionId ? thread.session : each,
      ),
    }),
    ...buildThreadHandlers(thread),
    ...handlers,
  });
  const fake = createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" });
  const { bridge, sendMenuCommand } = fake;
  const { context, live } = await buildTestContext(fake);
  const { controller, queryClient } = context;
  if (controller === null) throw new Error("The fake bridge must hold a controller URL.");
  const { client } = controller;

  const rootRoute = createRootRoute({ component: Outlet });
  const connectedRoute = createRoute({
    getParentRoute: () => rootRoute,
    id: "_connected",
    beforeLoad: () => ({ bridge, controller }),
  });
  const shellRoute = createRoute({
    getParentRoute: () => connectedRoute,
    id: "_shell",
    component: function ShellLayout() {
      return (
        <SessionPresentationProvider>
          <DoneMovesProvider client={client}>
            <Outlet />
          </DoneMovesProvider>
        </SessionPresentationProvider>
      );
    },
  });
  const threadRoute = createRoute({
    getParentRoute: () => shellRoute,
    path: "threads/$sessionId",
    loader: () =>
      Promise.all([
        ensureShellData(queryClient, client),
        ensureThreadData(queryClient, client, sessionId),
      ]),
    component: function ThreadRoute() {
      useKeepRequestDrafts(sessionId);
      // The thread's page shares its servers with the composer's `+` and its lines.
      const part = withoutServers ? (
        <Part sessionId={sessionId} />
      ) : (
        <ProvideThreadServers sessionId={sessionId} client={client}>
          <Part sessionId={sessionId} />
        </ProvideThreadServers>
      );
      return inThreadSplit ? <ThreadSplit sessionId={sessionId}>{part}</ThreadSplit> : part;
    },
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([
      connectedRoute.addChildren([
        createRoute({ getParentRoute: () => connectedRoute, path: "/" }),
        createRoute({ getParentRoute: () => connectedRoute, path: "assistants/$assistantId" }),
        shellRoute.addChildren([threadRoute]),
      ]),
    ]),
    history: createMemoryHistory({ initialEntries: [`/threads/${sessionId}`] }),
    Wrap: ({ children }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  });
  await router.load();
  render(<RouterProvider router={router} />);
  return {
    calls,
    queryClient,
    client,
    pendingSubmissions: controller.pendingSubmissions,
    sendMenuCommand,
    live,
  };
};

/** Returns each menu line's text and whether it is marked current, in order. */
export const readMenuLines = (): readonly (readonly [string, boolean])[] =>
  [...document.querySelectorAll(".line")].map((line) => [
    line.textContent,
    line.getAttribute("aria-current") === "true",
  ]);

/** The animation frames `holdAnimationFrames` holds. */
export interface HeldFrames {
  /** Runs every frame requested and not run yet, inside `act`, so the renders they cause are done. */
  readonly run: () => void;
  /** Returns how many frames are requested and not run yet. */
  readonly countWaiting: () => number;
  /** Returns how many frames were requested in all. */
  readonly countRequested: () => number;
}

/**
 * Replaces `requestAnimationFrame` with a stub that holds every frame until
 * the test runs it, and returns the held frames. The paragraph being written
 * is painted in a frame, so a test that holds them decides when it is
 * painted.
 */
export const holdAnimationFrames = (): HeldFrames => {
  let waiting: Array<() => void> = [];
  let requested = 0;
  vi.stubGlobal("requestAnimationFrame", (frame: () => void) => {
    waiting.push(frame);
    requested += 1;
    return requested;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {});
  return {
    run: () => {
      act(() => {
        const due = waiting;
        waiting = [];
        for (const frame of due) frame();
      });
    },
    countWaiting: () => waiting.length,
    countRequested: () => requested,
  };
};
