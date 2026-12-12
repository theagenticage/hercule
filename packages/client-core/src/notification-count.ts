/**
 * Reads how many notifications are new since the user last checked, for a
 * count beside the notifications screen's name.
 */
import { NOTIFICATION_COUNT_CAP } from "@hercule/contract";
import type { Operations } from "./client";
import { readValidationIssues } from "./errors";

/** The client calls the count makes. */
export type NotificationCountClient = {
  readonly notification: Pick<Operations["notification"], "count" | "query">;
};

/**
 * Checks whether `error` is an older controller's answer to
 * `notification.count`. Such a controller has no route for
 * `/notifications/count`, so it takes `count` for a notification id and
 * refuses it: a `validation` error on `id`, a field the count does not have.
 */
const isUnknownToController = (error: unknown): boolean =>
  readValidationIssues(error)?.some((issue) => issue.path.join(".") === "id") === true;

/**
 * Returns how many notifications were created at or after `since`, or how many
 * there are without it, up to `NOTIFICATION_COUNT_CAP`, where the sidebar
 * reads "99+". The controller counts them without sending them.
 *
 * An older controller, which has no `notification.count`, is read the way it
 * was before: one page of up to `NOTIFICATION_COUNT_CAP` notifications,
 * counted here. The number is the same; only the bytes differ.
 */
export const readUnseenNotificationCount = async (
  client: NotificationCountClient,
  since: string | undefined,
): Promise<number> => {
  const query = since === undefined ? {} : { since };
  try {
    return (await client.notification.count({ query })).count;
  } catch (error) {
    if (!isUnknownToController(error)) throw error;
    const page = await client.notification.query({
      query: { ...query, limit: NOTIFICATION_COUNT_CAP },
    });
    return page.items.length;
  }
};
