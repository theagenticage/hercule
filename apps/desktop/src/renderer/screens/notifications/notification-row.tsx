import { useId, useLayoutEffect, useRef, useState, type JSX, type ReactNode } from "react";
import {
  chooseNotificationDestination,
  chooseNotificationMark,
  describeFailedBuildCount,
  describeProducer,
  describeResolution,
  isAnsweredInThread,
  type NotificationMark,
} from "@hercule/client-core";
import type { Notification } from "@hercule/contract";
import { Mark, type MarkState } from "../../marks";
import { AgeLabel } from "../age-label";
import { Markdown } from "../session/markdown";
import { labelDestination, NotificationDestinationLink } from "./notification-destination";
import "./notifications.css";

/** The state mark each notification mark draws as, or `null` for none. */
const MARK_STATES: { readonly [Kind in NotificationMark]: MarkState | null } = {
  decision: "waiting",
  failed: "failed",
  done: "done",
  withdrawn: null,
  none: null,
};

/**
 * Renders one notification: its mark, its title and age, who produced it,
 * how a resolved decision was resolved and how often a signal's build has
 * failed, then its body as markdown, and the link to what it is about, which
 * an open approval leaves to its answer.
 *
 * `answers` goes under the body: an open decision's answers, or the way into
 * the thread that asks its question, and `null` for anything else. A row with
 * answers shows its whole body, because the body frames the question. Any
 * other row shows the first three lines, with "Show all" when there is more.
 */
export function NotificationRow({
  notification,
  timezone,
  now,
  answers,
}: {
  readonly notification: Notification;
  /** The user's timezone, which the time in a failed-build count is shown in. */
  readonly timezone: string;
  /** The time a failed-build count's day is decided by. */
  readonly now: Date;
  readonly answers: ReactNode;
}): JSX.Element {
  const ageId = useId();
  // The core is who produces most notifications, so only another producer is named.
  const facts =
    notification.producer.type === "core" ? [] : [describeProducer(notification.producer)];
  if (notification.resolution !== undefined) {
    facts.push(describeResolution(notification.resolution));
  }
  const failedBuilds = describeFailedBuildCount(notification, timezone, now);
  if (failedBuilds !== undefined) facts.push(failedBuilds);
  const state = MARK_STATES[chooseNotificationMark(notification)];
  // An open approval's answer is the way into its thread, so it needs no second link there.
  const destination =
    notification.status === "open" && isAnsweredInThread(notification)
      ? undefined
      : chooseNotificationDestination(notification);

  return (
    <li className="notif-row" aria-describedby={ageId}>
      <span className="notif-mark">{state === null ? null : <Mark state={state} />}</span>
      <div className="notif-main">
        <div className="notif-head">
          <h3 className="notif-title">{notification.title}</h3>
          <AgeLabel
            at={notification.createdAt}
            onScreen
            descriptionId={ageId}
            as="small"
            className="notif-age"
          />
        </div>
        {facts.length === 0 ? null : <p className="notif-facts">{facts.join(" · ")}</p>}
        {notification.body === undefined ? null : (
          <NotificationBody text={notification.body} whole={answers !== null} />
        )}
        {answers}
      </div>
      {destination === undefined ? null : (
        <NotificationDestinationLink destination={destination} className="btn btn--sm notif-open">
          {labelDestination(destination)}
        </NotificationDestinationLink>
      )}
    </li>
  );
}

/**
 * Renders a notification's body as markdown: whole when `whole`, and
 * otherwise its first three lines, with a "Show all" button only when the
 * body is longer than that.
 *
 * Whether it is longer depends on the width, so it is measured again on
 * every resize while the body is cut: a narrower window, or the sidebar
 * opened, can push a body that fit past three lines. An opened body is not
 * measured, so its "Show less" stays.
 */
function NotificationBody({
  text,
  whole,
}: {
  readonly text: string;
  readonly whole: boolean;
}): JSX.Element {
  const body = useRef<HTMLDivElement>(null);
  const [isLong, setIsLong] = useState(false);
  const [isOpen, setIsOpen] = useState(false);
  useLayoutEffect(() => {
    const element = body.current;
    if (whole || isOpen || element === null) return;
    const measure = (): void => {
      setIsLong(element.scrollHeight > element.clientHeight + 1);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [text, whole, isOpen]);
  const clamped = !whole && !isOpen;
  return (
    <>
      <div ref={body} className="notif-body" data-clamped={clamped ? "" : undefined}>
        <Markdown text={text} />
      </div>
      {whole || !isLong ? null : (
        <button
          type="button"
          className="notif-more"
          aria-expanded={isOpen}
          onClick={() => setIsOpen(!isOpen)}
        >
          {isOpen ? "Show less" : "Show all"}
        </button>
      )}
    </>
  );
}
