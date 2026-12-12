/**
 * A visit to the Notifications screen, as the "since you last checked"
 * marker counts it. `@hercule/client-core` decides what the marker means;
 * this hook keeps the previous marker for the visit and writes the new one.
 */
import { useEffect, useState } from "react";
import { useMutation, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { chooseNewSince, choosePinOnOpen, type HerculeClient } from "@hercule/client-core";
import { settingsQuery } from "../../../app/queries";

/** The user setting that holds the marker, shared with the web app's notification center. */
const MARKER = "lastChecked.notifications";

/**
 * Opens a visit, and returns the instant it counts new notifications from
 * (`undefined` when every notification is new), with the error of the
 * marker's write when that write failed.
 *
 * The visit keeps the marker it opened with, so what was new when the screen
 * opened stays new until the user leaves, and writes now as the stored
 * marker once, so the next visit, here or in the web app, counts from this
 * one.
 */
export function useNotificationsVisit(client: HerculeClient): {
  readonly since: string | undefined;
  readonly advanceError: Error | null;
} {
  const queryClient = useQueryClient();
  const stored = useSuspenseQuery(settingsQuery(client)).data.user[MARKER];
  const [pin] = useState(() => choosePinOnOpen(stored));
  const { mutate: advance, error } = useMutation({
    mutationFn: (now: string) => client.settings.update({ payload: { user: { [MARKER]: now } } }),
    onSuccess: (updated) => {
      queryClient.setQueryData(settingsQuery(client).queryKey, updated);
    },
  });
  useEffect(() => {
    advance(new Date().toISOString());
  }, [advance]);
  return { since: chooseNewSince(pin, stored), advanceError: error };
}
