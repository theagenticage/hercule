import { useId, useState, type JSX } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import {
  buildBoundActionRows,
  chooseNotificationDestination,
  queryKeys,
  readErrorMessage,
  type BoundActionRow,
} from "@hercule/client-core";
import type { Notification } from "@hercule/contract";
import { NotificationDestinationLink } from "./notification-destination";

/**
 * Renders the answers of an open decision as buttons, the primary answer
 * filled, with what the answer under the pointer or the focus does written
 * under them (the primary's, or the first's, until then). A click takes the
 * answer with `notification.act`, which runs its operation as the user and
 * resolves the decision.
 *
 * A decision takes one answer. Every button is disabled from the click until
 * the notifications read again replace the open decision with the resolved
 * one, so a second click cannot send an answer the controller would refuse.
 * When taking it fails, the error shows under the buttons and the
 * notifications are read again too, because the decision may have been
 * resolved or withdrawn elsewhere; a decision still open can be answered
 * again.
 */
export function NotificationAnswers({
  notification,
}: {
  readonly notification: Notification;
}): JSX.Element {
  const { client } = useRouteContext({ from: "/_connected" }).controller;
  const queryClient = useQueryClient();
  const describeId = useId();
  const take = useMutation({
    mutationFn: (actionId: string) =>
      client.notification.act({ params: { id: notification.id }, payload: { actionId } }),
    // The `notification` topic reads them again too, but may arrive after
    // the answer, so the screen does not wait for it.
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.notifications() }),
  });
  const locked = take.isPending || take.isSuccess;
  const rows = buildBoundActionRows(notification.actions);
  const [shownId, setShownId] = useState<string | null>(null);
  const shown =
    rows.find((row) => row.id === shownId) ?? rows.find((row) => row.primary) ?? rows[0];

  return (
    <div className="notif-answers">
      <div className="notif-buttons" role="group" aria-label="Answers">
        {rows.map((row) => (
          <button
            key={row.id}
            type="button"
            className={[
              "btn btn--sm",
              row.primary ? "btn--accent" : null,
              locked && take.variables === row.id ? "is-pressed" : null,
            ]
              .filter((name) => name !== null)
              .join(" ")}
            disabled={locked}
            aria-describedby={describeId}
            onPointerEnter={() => setShownId(row.id)}
            onFocus={() => setShownId(row.id)}
            onClick={() => take.mutate(row.id)}
          >
            {row.label}
          </button>
        ))}
      </div>
      <p id={describeId} className="notif-desc">
        {shown === undefined ? null : <DescribeLineText row={shown} />}
      </p>
      {take.error === null ? null : (
        <p className="notif-error" role="alert">
          {`The answer was not taken: ${readErrorMessage(take.error)}`}
        </p>
      )}
    </div>
  );
}

/**
 * Renders what taking an answer does, as the core wrote it, with the names
 * and values it marked in bold, so a value an agent wrote cannot pass for the
 * core's words. An answer with no describe line shows its description.
 */
function DescribeLineText({ row }: { readonly row: BoundActionRow }): JSX.Element | null {
  if (row.describeLine.length === 0) {
    return row.description === undefined ? null : <>{row.description}</>;
  }
  return (
    <>
      {row.describeLine.map((part, index) =>
        // The parts hold no id and never change order.
        part.kind === "marked" ? <b key={index}>{part.text}</b> : part.text,
      )}
    </>
  );
}

/**
 * Renders the way into the thread that asks an open decision's question, an
 * approval or a Permission Request. The thread's dock answers it, with the
 * thread's context in view, so the list offers no answers of its own.
 */
export function NotificationThreadAnswer({
  notification,
}: {
  readonly notification: Notification;
}): JSX.Element | null {
  const destination = chooseNotificationDestination(notification);
  if (destination === undefined) return null;
  return (
    <div className="notif-answers">
      <NotificationDestinationLink destination={destination} className="btn btn--sm btn--accent">
        Answer in the thread
      </NotificationDestinationLink>
      <p className="notif-desc">The thread asks this too, with its work in view.</p>
    </div>
  );
}
