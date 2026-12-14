import type { JSX } from "react";
import { useInfiniteQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import {
  formatTimeContext,
  isAnsweredInThread,
  readErrorMessage,
  resolveDisplayTimezone,
  splitBySince,
} from "@hercule/client-core";
import type { Notification } from "@hercule/contract";
import { ageClock } from "../../../app/age-clock";
import { NOTIFICATION_TOPICS, useScreenTopicsLive } from "../../../app/live";
import { notificationsQuery, openNotificationsQuery, settingsQuery } from "../../../app/queries";
import { NextPageFailure, type NextPageRead } from "../../../screens/next-page-read";
import {
  NotificationAnswers,
  NotificationThreadAnswer,
} from "../../../screens/notifications/notification-answers";
import { NotificationRow } from "../../../screens/notifications/notification-row";
import "../../../screens/session/floating-header.css";
import { useNotificationsVisit } from "./-notifications-visit";

/**
 * Notifications: everything Hercule asked the user or reported to them,
 * newest first. What waits on the user comes first, under "Needs you": the
 * open decisions, each with its answers, or, for an approval or a Permission
 * Request, the way into the thread whose dock answers it. Then the rest,
 * the notifications created since the user last opened the screen under
 * "New", the older ones under "Earlier". Signals are not here: they are the
 * Inbox's.
 *
 * The screen reads nothing while it is closed. Its loader reads the first
 * page of the open decisions and the first page of every notification, and
 * the `notification` topic keeps both current while it is open. Each list
 * reads its next page when the user asks. The visit reads the marker fresh
 * (see `useNotificationsVisit`); "New" and "Earlier" wait for it, so they
 * never split at a marker another app has already moved.
 */
export const Route = createFileRoute("/_connected/_shell/notifications")({
  staticData: { title: "Notifications" },
  loader: async ({ context: { controller, queryClient } }) => {
    const { client } = controller;
    // A failed read is shown by the screen, with Retry, so it is not thrown here.
    await Promise.all([
      queryClient.prefetchInfiniteQuery(openNotificationsQuery(client)),
      queryClient.prefetchInfiniteQuery(notificationsQuery(client)),
    ]);
  },
  component: NotificationsScreen,
});

/**
 * Draws the screen: the floating header, then "Needs you", "New" and
 * "Earlier", each only when it holds a notification, each list ending in the
 * button that reads its next page while there is one.
 */
function NotificationsScreen(): JSX.Element {
  const { controller } = Route.useRouteContext();
  const { client } = controller;
  const queryClient = useQueryClient();
  useScreenTopicsLive(controller.live, queryClient, NOTIFICATION_TOPICS);
  const visit = useNotificationsVisit(client);
  const { data: settings } = useSuspenseQuery(settingsQuery(client));
  const open = useInfiniteQuery(openNotificationsQuery(client));
  const listing = useInfiniteQuery(notificationsQuery(client));
  // Only a failed-build count reads it, to tell today from another day.
  const now = ageClock.readNow();
  const timezone = resolveDisplayTimezone(settings.user.timezone);

  const failure =
    (open.data === undefined ? open.error : null) ??
    (listing.data === undefined ? listing.error : null);
  const decisions = (open.data?.pages ?? []).flatMap((page) => page.items);
  // An open decision shows under "Needs you" alone, never twice.
  const others = (listing.data?.pages ?? [])
    .flatMap((page) => page.items)
    .filter((notification) => notification.status !== "open");
  const since = visit.status === "open" ? visit.since : undefined;
  const { fresh, seen } =
    visit.status === "open" ? splitBySince(others, since) : { fresh: [], seen: [] };
  const lastChecked =
    since === undefined ? undefined : formatTimeContext(new Date(since), timezone);
  const isEmpty =
    open.data !== undefined && listing.data !== undefined && decisions.length + others.length === 0;

  const renderRows = (items: ReadonlyArray<Notification>): JSX.Element[] =>
    items.map((notification) => (
      <NotificationRow
        key={notification.id}
        notification={notification}
        timezone={timezone}
        now={now}
        answers={
          notification.status !== "open" ? null : isAnsweredInThread(notification) ? (
            <NotificationThreadAnswer notification={notification} />
          ) : (
            <NotificationAnswers notification={notification} />
          )
        }
      />
    ));

  return (
    <div className="notif-page">
      <div className="top">
        <nav className="pill" aria-label="Notifications">
          <h1 className="pill-title">Notifications</h1>
        </nav>
      </div>
      <div className="notif-scroll">
        <div className="notif-col">
          {visit.status !== "open" || visit.error === null ? null : (
            <p className="notif-error" role="alert">
              {`This visit could not be recorded, so the same notifications will show as new next time: ${readErrorMessage(visit.error)}`}
            </p>
          )}
          {failure === null ? null : (
            <div className="notif-empty" role="alert">
              <h2>The notifications could not be read.</h2>
              <p>{readErrorMessage(failure)}</p>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  void open.refetch();
                  void listing.refetch();
                }}
              >
                Retry
              </button>
            </div>
          )}
          {isEmpty ? (
            <div className="notif-empty">
              <h2>Nothing needs you.</h2>
              <p>
                When Hercule asks you to decide something, or a run or a machine fails, it shows
                here. Signals from outside land in the Inbox.
              </p>
            </div>
          ) : null}
          {decisions.length === 0 ? null : (
            <NotificationSection
              title="Needs you"
              count={open.hasNextPage ? `${String(decisions.length)}+` : String(decisions.length)}
              tone="you"
            >
              {renderRows(decisions)}
            </NotificationSection>
          )}
          <NextPageButton read={open}>Show more decisions</NextPageButton>
          <NextPageFailure read={open} />
          {fresh.length === 0 ? null : (
            <NotificationSection title="New" count={String(fresh.length)}>
              {renderRows(fresh)}
            </NotificationSection>
          )}
          {seen.length === 0 ? null : (
            <NotificationSection
              title="Earlier"
              note={
                fresh.length === 0 || lastChecked === undefined
                  ? undefined
                  : `last checked ${lastChecked}`
              }
            >
              {renderRows(seen)}
            </NotificationSection>
          )}
          {visit.status === "open" ? (
            <>
              <NextPageButton read={listing}>Show earlier</NextPageButton>
              <NextPageFailure read={listing} />
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/**
 * Renders the button that reads a list's next page, while there is one and
 * its last read did not fail (`NextPageFailure` then offers Retry).
 */
function NextPageButton({
  read,
  children,
}: {
  readonly read: NextPageRead;
  readonly children: string;
}): JSX.Element | null {
  if (!read.hasNextPage || read.isFetchNextPageError) return null;
  return (
    <button
      type="button"
      className="btn notif-next"
      disabled={read.isFetchingNextPage}
      onClick={() => void read.fetchNextPage()}
    >
      {children}
    </button>
  );
}

/** Renders one section of the screen: its heading, with a count or a note, and its rows. */
function NotificationSection({
  title,
  count,
  note,
  tone,
  children,
}: {
  readonly title: string;
  readonly count?: string;
  readonly note?: string | undefined;
  readonly tone?: "you";
  readonly children: JSX.Element[];
}): JSX.Element {
  return (
    <section className="notif-sec" aria-label={title}>
      <h2 className="notif-sec-h">
        <span>{title}</span>
        {count === undefined ? null : (
          <b className={tone === "you" ? "count count--you" : "count"}>{count}</b>
        )}
        {note === undefined ? null : <small>{note}</small>}
      </h2>
      <ul className="notif-list">{children}</ul>
    </section>
  );
}
