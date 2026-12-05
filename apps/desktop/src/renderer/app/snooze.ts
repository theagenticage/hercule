/**
 * Snoozing a row (`session.snooze`, `session.unsnooze`, spec 17 section
 * Sidebar, "The Snoozed shelf"), from the sidebar row's context menu and from
 * the thread's More menu, and the clock that wakes a snoozed row.
 */
import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { nextSnoozeWakeAt, readErrorMessage, type GroupRow } from "@hercule/client-core";
import type { Session } from "@hercule/contract";
import { useDoneMoves } from "./done-moves";
import { ageClock, NEVER } from "./age-clock";
import { sessionQuery, threadAndAgentSessionsQuery } from "./queries";

/** What a snooze changes on a session: the three fields, `undefined` for none. */
interface SnoozeFields {
  readonly snoozedAt: string | undefined;
  readonly snoozeId: string | undefined;
  readonly snoozedUntil: string | undefined;
}

/** Returns `session` with `fields`: a field that is `undefined` is left off. */
const withSnooze = (
  session: Session,
  { snoozedAt, snoozeId, snoozedUntil }: SnoozeFields,
): Session => {
  const {
    snoozedAt: droppedAt,
    snoozeId: droppedId,
    snoozedUntil: droppedUntil,
    ...rest
  } = session;
  void droppedAt;
  void droppedId;
  void droppedUntil;
  return {
    ...rest,
    ...(snoozedAt === undefined ? {} : { snoozedAt }),
    ...(snoozeId === undefined ? {} : { snoozeId }),
    ...(snoozedUntil === undefined ? {} : { snoozedUntil }),
  };
};

/** What the snooze a user asks for is: `null` to end it, else when it ends, `null` until news. */
type SnoozeRequest = { readonly until: Date | null } | "end";

/**
 * Returns the two functions that snooze and unsnooze `row`: every counted
 * session of the row, as one call. `snooze(until)` hides the row until
 * `until`, or until it has news when `until` is `null`.
 *
 * The change shows at once: the cached list and each session's own cached
 * record take the fields the controller will write, and the controller's push
 * replaces them. When the call fails, both caches go back to what they held,
 * and the sidebar's toast says why.
 */
export function useSnooze(row: GroupRow): {
  readonly snooze: (until: Date | null) => void;
  readonly unsnooze: () => void;
} {
  const { client } = useRouteContext({ from: "/_connected" }).controller;
  const queryClient = useQueryClient();
  const { toasts } = useDoneMoves();
  const sessionIds = row.members.filter((member) => member.counted).map((m) => m.sessionId);
  const listKey = threadAndAgentSessionsQuery(client).queryKey;
  const { mutate } = useMutation({
    mutationFn: (request: SnoozeRequest) =>
      request === "end"
        ? client.session.unsnooze({ payload: { sessionIds } })
        : client.session.snooze({
            payload: {
              sessionIds,
              ...(request.until === null ? {} : { until: request.until.toISOString() }),
            },
          }),
    onMutate: async (request) => {
      const recordKeys = sessionIds.map((id) => sessionQuery(client, id).queryKey);
      // A read that started before the write would answer without it.
      await Promise.all(
        [listKey, ...recordKeys]
          .filter((queryKey) => queryClient.getQueryData(queryKey) !== undefined)
          .map((queryKey) => queryClient.cancelQueries({ queryKey })),
      );
      const fields: SnoozeFields =
        request === "end"
          ? { snoozedAt: undefined, snoozeId: undefined, snoozedUntil: undefined }
          : {
              snoozedAt: new Date().toISOString(),
              // One shared id, so the row reads as snoozed together; the push brings the controller's.
              snoozeId: `pending-${crypto.randomUUID()}`,
              snoozedUntil: request.until?.toISOString(),
            };
      const apply = (session: Session): Session => withSnooze(session, fields);
      // What each session held, to put back on failure.
      const before = new Map<string, SnoozeFields>();
      queryClient.setQueryData(listKey, (sessions) =>
        sessions?.map((each) => {
          if (!sessionIds.includes(each.id)) return each;
          before.set(each.id, {
            snoozedAt: each.snoozedAt,
            snoozeId: each.snoozeId,
            snoozedUntil: each.snoozedUntil,
          });
          return apply(each);
        }),
      );
      for (const [index, id] of sessionIds.entries()) {
        queryClient.setQueryData(recordKeys[index]!, (cached) => {
          if (cached === undefined) return undefined;
          if (!before.has(id)) {
            before.set(id, {
              snoozedAt: cached.snoozedAt,
              snoozeId: cached.snoozeId,
              snoozedUntil: cached.snoozedUntil,
            });
          }
          return apply(cached);
        });
      }
      return { before, fields };
    },
    onError: (error, request, context) => {
      // Only a record that still holds the guess goes back: a push may have replaced it.
      const undo = (each: Session): Session => {
        const was = context?.before.get(each.id);
        if (context === undefined || was === undefined) return each;
        return each.snoozeId === context.fields.snoozeId &&
          each.snoozedAt === context.fields.snoozedAt &&
          each.snoozedUntil === context.fields.snoozedUntil
          ? withSnooze(each, was)
          : each;
      };
      queryClient.setQueryData(listKey, (sessions) => sessions?.map(undo));
      for (const id of sessionIds) {
        queryClient.setQueryData(sessionQuery(client, id).queryKey, (cached) =>
          cached === undefined ? undefined : undo(cached),
        );
      }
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
