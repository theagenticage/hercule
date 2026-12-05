/**
 * Snoozing a row (`session.snooze`, `session.unsnooze`, spec 17 section
 * Sidebar, "The Snoozed shelf"), from the sidebar row's context menu and from
 * the thread's More menu, and the clock that wakes a snoozed row.
 */
import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { nextSnoozeWakeAt, readErrorMessage, type GroupRow } from "@hercule/client-core";
import { useDoneMoves } from "./done-moves";
import { ageClock, NEVER } from "./age-clock";
import { retireAfterOrderedRead } from "./retire-after-read";

/** What the snooze a user asks for is: `"end"` to end it, else when it ends, `null` until news. */
type SnoozeRequest = { readonly until: Date | null } | "end";

/**
 * Returns the two functions that snooze and unsnooze `row`: every counted
 * session of the row, as one call. `snooze(until)` hides the row until
 * `until`, or until it has news when `until` is `null`.
 *
 * The change shows at once, as a pending change of each member over what the
 * controller last sent (`PendingSessionChanges`): the three snooze fields,
 * with one shared `snoozeId` so the row reads as snoozed together. An
 * unsnooze patches them to absent. The members' changes are one (one token),
 * so they end together once the controller has answered and the caches have
 * been read again (`retireAfterOrderedRead`). When the call fails, the change
 * ends and the sidebar's toast says why.
 */
export function useSnooze(row: GroupRow): {
  readonly snooze: (until: Date | null) => void;
  readonly unsnooze: () => void;
} {
  const { client, pendingSessionChanges } = useRouteContext({ from: "/_connected" }).controller;
  const queryClient = useQueryClient();
  const { toasts } = useDoneMoves();
  const counted = row.members.filter((member) => member.counted);
  const sessionIds = counted.map((member) => member.sessionId);
  const { mutate } = useMutation({
    // One row's requests go in the order they were made: a quick Unsnooze must not overtake its Snooze.
    scope: { id: `snooze:${row.key}` },
    mutationFn: (request: SnoozeRequest) =>
      request === "end"
        ? client.session.unsnooze({ payload: { sessionIds } })
        : client.session.snooze({
            payload: {
              sessionIds,
              ...(request.until === null ? {} : { until: request.until.toISOString() }),
            },
          }),
    onMutate: (request) =>
      pendingSessionChanges.add(
        sessionIds,
        request === "end"
          ? { snoozedAt: undefined, snoozeId: undefined, snoozedUntil: undefined }
          : {
              snoozedAt: new Date().toISOString(),
              // One shared id, so the row reads as snoozed together; the controller's replaces it.
              snoozeId: `pending-${crypto.randomUUID()}`,
              snoozedUntil: request.until?.toISOString(),
            },
      ),
    onSuccess: (_answer, _request, token) => {
      void retireAfterOrderedRead(queryClient, pendingSessionChanges, client, sessionIds, token);
    },
    onError: (error, request, token) => {
      if (token !== undefined) pendingSessionChanges.remove(token);
      toasts.showFailure(
        `Couldn't ${request === "end" ? "unsnooze" : "snooze"}: ${readErrorMessage(error)}`,
        null,
      );
    },
  });
  return {
    snooze: (until) => {
      mutate({ until });
    },
    unsnooze: () => {
      mutate("end");
    },
  };
}

/** Returns the first local midnight after `at`, in milliseconds. */
const nextLocalMidnight = (at: number): number => {
  const day = new Date(at);
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1).getTime();
};

/**
 * Returns the time the sidebar selects its rows at, in milliseconds since the
 * epoch, so a snoozed row wakes when its time passes and a wake time written
 * as "Tomorrow 09:00" is written again at midnight. It moves only at the
 * first wake among `rows` or the next local midnight, whichever comes first,
 * and when the window is shown or gets focus after either has passed, which
 * follows a wake of the machine. The timer is the age clock's (`ageClock`),
 * which keeps one for every label on screen; its ticks in between, such as a
 * live turn's seconds, find nothing to do here and draw nothing. With no
 * timed snooze, nothing is watched.
 */
export function useSnoozeNow(rows: readonly GroupRow[]): number {
  const [now, setNow] = useState(Date.now);
  const wakeAt = nextSnoozeWakeAt(rows, now);
  const target = wakeAt === null ? null : Math.min(wakeAt, nextLocalMidnight(now));
  useEffect(() => {
    if (target === null) return undefined;
    // Another label's timer may have moved the clock past `target` already.
    // The clock then finds a moment that has passed and fires at once, so the
    // sidebar moves on without this effect setting state itself.
    let reached = false;
    return ageClock.watch(
      (at) => (at.getTime() < target || !reached ? new Date(target) : NEVER),
      () => {
        const time = ageClock.readNow().getTime();
        if (time < target) return;
        reached = true;
        setNow(time);
      },
    );
  }, [target]);
  return now;
}
