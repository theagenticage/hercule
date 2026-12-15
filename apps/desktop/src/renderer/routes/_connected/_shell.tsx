import { useCallback, useEffect, useState, type JSX } from "react";
import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, Outlet, redirect, useNavigate } from "@tanstack/react-router";
import { appendToMessage, listTurnResults, listUrgentSignals } from "@hercule/client-core";
import { CleanupProvider } from "../../app/cleanup";
import { DoneMovesProvider, useDoneMoves } from "../../app/done-moves";
import { LOGIN_PATH } from "../../app/entry-guard";
import { useLiveConnection } from "../../app/live";
import { buildProjectDraftKey } from "../../app/pending-submissions";
import { useSendOnChange } from "../../app/send-on-change";
import { SessionPresentationProvider } from "../../app/session-presentation";
import {
  ensureShellData,
  openSignalsQuery,
  pluginsQuery,
  threadAndAgentSessionsQuery,
  userQuery,
} from "../../app/queries";
import type { ThreadPassage } from "../../app/thread-search";
import { useWaiting } from "../../app/waiting";
import { DRAFT_MESSAGE_ID } from "../../screens/new-thread/draft-composer";
import { THREAD_MESSAGE_ID } from "../../screens/thread/composer";
import { Shell, toggleSidebar } from "../../shell";
import {
  buildWaitingRequest,
  useOpenAppLinkDestination,
  useOpenDestination,
} from "./-destinations";
import { AppLinkNavigationProvider } from "../../screens/app-link-navigation";
import { ShellDialogs, type ShellDialog } from "./-shell-dialogs";
import { useUndoAnywhere } from "./-undo-anywhere";

/**
 * The shell's layout route. Every screen inside the app is a child of this
 * route, so the sidebar is mounted once and stays mounted across navigation.
 *
 * Its loader reads everything the sidebar shows before the shell renders, so
 * the first frame holds the whole sidebar and nothing in it waits. It also
 * opens the account scope of the signed-in user (see `AccountScope`). While the
 * shell is mounted, the live connection runs and keeps those reads current.
 *
 * The shell also owns its dialogs, of which one is open at a time: the
 * command palette, which Go > Search… (⌘K) toggles and the sidebar's Search
 * opens, the project picker, which File > New Thread (⌘N) and the sidebar's
 * New thread open, and the New project dialog that the picker's last row
 * opens. A project added there opens a Draft Thread in it. The picker and the
 * New project dialog can carry a prompt from the palette, which the Draft
 * Thread then holds as its message.
 * Go > Office (⌘⇧O) opens the Office, and Settings… (⌘,) opens Settings.
 *
 * The shell listens for Undo (⌘Z) on the screens that have no gestures of
 * their own, so a dismissal or a move is undone from any view
 * (`useUndoAnywhere`).
 *
 * While the user is signed in, the shell sends main the threads and the
 * assistants waiting on the user whenever that list changes, for the dock
 * badge and the notifications. It opens the destination main names when the
 * user chooses it in the Go menu or clicks its notification, as
 * `useOpenDestination` describes.
 */
export const Route = createFileRoute("/_connected/_shell")({
  loader: async ({ context: { controller, queryClient } }) => {
    const { client } = controller;
    try {
      await ensureShellData(queryClient, client);
      // The shell now knows the user, so the window can hold what is theirs.
      // Opening is idempotent: the loader runs again on later navigations.
      const { username } = await queryClient.ensureQueryData(userQuery(client));
      controller.accountScopes.open(username);
    } catch (error) {
      // The entry guard only checks that a token is saved. When the
      // controller rejects it, such as a token revoked from another device,
      // the client removes it (spec 17, Auth and the token), and the user
      // signs in again rather than seeing the failed read. Once the sign-in
      // screen shows, the router empties the caches (see `createAppRouter`).
      // oxlint-disable-next-line typescript/only-throw-error
      if (client.getToken() === null) throw redirect({ to: LOGIN_PATH, replace: true });
      throw error;
    }
  },
  // The app starts on this route, so it is not split into a chunk of its own:
  // a split route costs two more requests (its script and its stylesheet)
  // before the first render.
  codeSplitGroupings: [],
  component: ShellLayout,
});

/**
 * Prepares the session presentation, the Done moves and the cleanup progress
 * for everything in the shell, which reads them with
 * `useSessionPresentation`, `useDoneMoves` and `useCleanupStore`.
 */
function ShellLayout(): JSX.Element {
  const { client } = Route.useRouteContext().controller;
  return (
    <SessionPresentationProvider>
      <DoneMovesProvider client={client}>
        <CleanupProvider client={client}>
          <ShellScreen />
        </CleanupProvider>
      </DoneMovesProvider>
    </SessionPresentationProvider>
  );
}

function ShellScreen(): JSX.Element {
  const { bridge, controller, queryClient } = Route.useRouteContext();
  const navigate = useNavigate();
  useLiveConnection(controller.live, queryClient, controller.client);
  const { toasts } = useDoneMoves();
  useUndoAnywhere({
    client: controller.client,
    queryClient,
    undoStack: controller.accountScopes.read().undoStack,
    toasts,
    platform: bridge.platform,
  });
  const waiting = useWaiting();
  const openDestination = useOpenDestination();
  const openAppLink = useOpenAppLinkDestination();
  const [dialog, setDialog] = useState<ShellDialog | null>(null);

  // Opens the Draft Thread in `projectId`, or in no project when it is
  // `undefined`, with the focus in its message field. A draft that mounts
  // takes the focus itself, but the draft that is already open does not mount
  // again, and the focus would stay on the New thread button the user
  // pressed. A `prompt` is added to the draft's message first, after a blank
  // line when the draft already holds text, so nothing the user wrote is lost.
  const { pendingSubmissions } = controller;
  const openDraft = useCallback(
    (projectId: string | undefined, prompt?: string) => {
      if (prompt !== undefined) {
        const key = buildProjectDraftKey(projectId ?? null);
        pendingSubmissions.writeText(
          key,
          appendToMessage(pendingSubmissions.read(key).message.text, prompt),
        );
      }
      const search = projectId === undefined ? {} : { project: projectId };
      void navigate({ to: "/", search }).then(() => {
        document.getElementById(DRAFT_MESSAGE_ID)?.focus();
      });
    },
    [navigate, pendingSubmissions],
  );

  const openNewThread = useCallback(() => {
    setDialog({ kind: "picker" });
  }, []);
  // Opens the palette unless another dialog is open: replacing it would lose
  // what the user typed there.
  const openPalette = useCallback(() => {
    setDialog((current) => current ?? { kind: "palette" });
  }, []);
  const openThread = useCallback(
    (sessionId: string, passage?: ThreadPassage) => {
      // The palette's thread row puts the focus in the thread's message
      // field, which the sidebar row it was pressed from would keep.
      void openDestination({ kind: "thread", sessionId }, passage).then(() => {
        document.getElementById(THREAD_MESSAGE_ID)?.focus();
      });
    },
    [openDestination],
  );
  const startThreadWith = useCallback((prompt: string) => {
    setDialog({ kind: "picker", prompt });
  }, []);

  // Main shows the badge and the notifications, and keeps which it has
  // shown, but only the page holds the threads and the assistants.
  useSendOnChange(
    waiting.map(buildWaitingRequest),
    bridge.waiting.set,
    "Could not update the dock badge and the notifications:",
  );

  // Main notifies each new urgent signal, but only the page holds the open
  // signals. The shell sends them, so an urgent signal notifies on every
  // screen.
  const signals = useSuspenseQuery(openSignalsQuery(controller.client)).data;
  const plugins = useSuspenseQuery(pluginsQuery(controller.client)).data;
  useSendOnChange(
    listUrgentSignals(signals, plugins),
    bridge.urgentSignals.set,
    "Could not update the urgent signal notifications:",
  );

  // Main notifies each Thread's turn that has just completed or failed, but
  // only the page holds the Threads. The list is the one the sidebar reads,
  // so this adds no read, and its selection keeps its identity until a
  // Thread's turn end, title, seen point or snooze changes.
  const turnResults = useSuspenseQuery({
    ...threadAndAgentSessionsQuery(controller.client),
    select: listTurnResults,
  }).data;
  useSendOnChange(
    turnResults,
    bridge.turnResults.set,
    "Could not update the turn result notifications:",
  );

  // Only a signed-in user can start a thread, search, open the Office, Inbox,
  // Workflows or Settings, so only the shell listens for File > New Thread,
  // Go > Search, Go > Office, Go > Inbox, Go > Workflows and the app menu's
  // Settings. Go > Search closes the palette while it is open, and does
  // nothing while another dialog is. The Office, Inbox, Workflows and
  // Settings, like a thread opened from the menu, replace whatever the user
  // was doing, the project picker included.
  useEffect(
    () =>
      bridge.menu.onCommand((command) => {
        if (command === "newThread") openNewThread();
        if (command === "openPalette") {
          setDialog((current) =>
            current === null ? { kind: "palette" } : current.kind === "palette" ? null : current,
          );
        }
        if (command === "openOffice") {
          setDialog(null);
          void navigate({ to: "/office" });
        }
        if (command === "openInbox") {
          setDialog(null);
          void navigate({ to: "/inbox" });
        }
        if (command === "openWorkflows") {
          setDialog(null);
          void navigate({ to: "/workflows" });
        }
        if (command === "openSettings") {
          setDialog(null);
          void navigate({ to: "/settings" });
        }
      }),
    [bridge, navigate, openNewThread],
  );

  // A thread or an assistant opened from the menu or a notification replaces
  // whatever the user was doing, the project picker included.
  useEffect(
    () =>
      bridge.destination.onOpen((destination) => {
        setDialog(null);
        void openDestination(destination);
      }),
    [bridge, openDestination],
  );

  return (
    <AppLinkNavigationProvider onOpen={openAppLink}>
      <Shell onNewThread={openNewThread} onSearch={openPalette}>
        <Outlet />
      </Shell>
      <ShellDialogs
        dialog={dialog}
        setDialog={setDialog}
        onDraft={openDraft}
        onNewThread={openNewThread}
        onStartThread={startThreadWith}
        onOpenThread={openThread}
        onToggleSidebar={toggleSidebar}
      />
    </AppLinkNavigationProvider>
  );
}
