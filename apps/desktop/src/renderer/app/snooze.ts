/**
 * Snoozing a row (`session.snooze`, `session.unsnooze`, spec 17 section
 * Sidebar, "The Snoozed shelf"), from the sidebar row's context menu and from
 * the thread's More menu, and the clock that wakes a snoozed row.
 */
import { useEffect, useState } from "react";
import { hashKey, useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import {
  nextSnoozeWakeAt,
  readErrorMessage,
  type GroupRow,
  type HerculeClient,
} from "@hercule/client-core";
import type { Session } from "@hercule/contract";
import { useDoneMoves } from "./done-moves";
import { ageClock, NEVER } from "./age-clock";
import { readCachedCopies } from "./cached-session-copies";
import { isLater } from "./mark-unread";
import type { PendingSessionChanges, SessionPatch } from "./pending-session-changes";
import { sessionQuery, threadAndAgentSessionsQuery } from "./queries";

/** What the snooze a user asks for is: `"end"` to end it, else when it ends, `null` until news. */
type SnoozeRequest = { readonly until: Date | null } | "end";

/** What a pending snooze remembers of a member: its pending change, and the end of its latest turn when it was made. */
interface PendingMember {
  readonly change: symbol;
  readonly turnEndedAt: string | null;
}

/**
 * Checks whether a cached copy of a session shows news the controller wakes a
 * snoozed session on: a turn ended since the snooze was made (`turnEndedAt` is
 * the end of its latest turn then), or a Request is open.
 */
const showsNews = (turnEndedAt: string | null, copy: Session): boolean =>
  copy.openRequests.length > 0 ||
  (copy.lastTurnEndedAt !== undefined &&
    (turnEndedAt === null || Date.parse(copy.lastTurnEndedAt) > Date.parse(turnEndedAt)));

/**
 * Checks whether a cached copy of a session has heard of the request: for an
 * unsnooze, it holds no snooze; for a snooze, it holds the controller's
 * `snoozedAt` of the call or a later one, not older, since a later snooze of
 * the session has heard of this one too.
 */
const hasHeard = (request: SnoozeRequest, acknowledgedAt: string, copy: Session): boolean =>
  request === "end"
    ? copy.snoozedAt === undefined
    : copy.snoozedAt === acknowledgedAt || isLater(copy.snoozedAt, acknowledgedAt);

/**
 * Retires the pending change of each member once every cached copy of it has
 * heard of the request (`hasHeard`), or the copy is gone, so a read that
 * started before the write, and still shows the old state, keeps the change
 * on screen. For a snooze, news on any member of the call (`showsNews`)
 * retires the change of all of them: the controller ends the snooze of every
 * session of the call on one member's news, so a sibling that shows no snooze
 * and no news of its own has still been woken. It looks at the updates and
 * removals of the list and of the members' records only, and once at the
 * start, since a copy may already hold the answer. The push that announced the
 * change refreshes the list, again after any read in flight; a record no
 * screen reads is only marked stale by that push, so each is read here,
 * without cancelling a read the thread's loader may be waiting on.
 */
const retireWhenAcknowledged = (
  queryClient: QueryClient,
  store: PendingSessionChanges,
  client: HerculeClient,
  members: ReadonlyMap<string, PendingMember>,
  request: SnoozeRequest,
  acknowledgedAt: string,
): void => {
  const recordKeys = [...members.keys()].map((id) => sessionQuery(client, id).queryKey);
  const watchedHashes = new Set(
    [threadAndAgentSessionsQuery(client).queryKey, ...recordKeys].map((queryKey) =>
      hashKey(queryKey),
    ),
  );
  const remaining = new Map(members);
  const copiesOf = (id: string): Session[] => {
    const { list, record } = readCachedCopies(queryClient, client, id);
    return [list, record].filter((copy) => copy !== undefined);
  };
  const retire = (): boolean => {
    const isNews =
      request !== "end" &&
      [...members].some(([id, member]) =>
        copiesOf(id).some((copy) => showsNews(member.turnEndedAt, copy)),
      );
    for (const [id, member] of remaining) {
      if (!isNews && !copiesOf(id).every((copy) => hasHeard(request, acknowledgedAt, copy))) {
        continue;
      }
      store.remove(member.change);
      remaining.delete(id);
    }
    return remaining.size === 0;
  };
  const stopWatching = queryClient.getQueryCache().subscribe((event) => {
    if (watchedHashes.has(event.query.queryHash) && retire()) stopWatching();
  });
  if (retire()) stopWatching();
  for (const queryKey of recordKeys) {
    void queryClient.invalidateQueries({ queryKey, refetchType: "all" }, { cancelRefetch: false });
  }
};

/**
 * Returns the two functions that snooze and unsnooze `row`: every counted
 * session of the row, as one call. `snooze(until)` hides the row until
 * `until`, or until it has news when `until` is `null`.
 *
 * The change shows at once, as a pending change of each member over what the
 * controller last sent (`PendingSessionChanges`): the three snooze fields,
 * with one shared `snoozeId` so the row reads as snoozed together. An
 * unsnooze patches them to absent. It stays until the controller has answered
 * and every cached copy of the member has heard of it
 * (`retireWhenAcknowledged`). When the call fails, the change ends and the
 * sidebar's toast says why.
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
        ? client.session.unsnooze({ payload: { sessionIds } }).then(() => null)
        : client.session
            .snooze({
              payload: {
                sessionIds,
                ...(request.until === null ? {} : { until: request.until.toISOString() }),
              },
            })
            .then(({ snoozedAt }) => snoozedAt),
    onMutate: (request) => {
      const patch: SessionPatch =
        request === "end"
          ? { snoozedAt: undefined, snoozeId: undefined, snoozedUntil: undefined }
          : {
              snoozedAt: new Date().toISOString(),
              // One shared id, so the row reads as snoozed together; the controller's replaces it.
              snoozeId: `pending-${crypto.randomUUID()}`,
              snoozedUntil: request.until?.toISOString(),
            };
      return new Map<string, PendingMember>(
        counted.map((member) => [
          member.sessionId,
          {
            change: pendingSessionChanges.add(member.sessionId, patch),
            turnEndedAt: member.turnEndedAt,
          },
        ]),
      );
    },
    onSuccess: (snoozedAt, request, members) => {
      retireWhenAcknowledged(
        queryClient,
        pendingSessionChanges,
        client,
        members,
        request,
        snoozedAt ?? "",
      );
    },
    onError: (error, request, members) => {
      for (const { change } of members?.values() ?? []) pendingSessionChanges.remove(change);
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
