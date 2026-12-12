/**
 * A visit to the Notifications screen, as the "since you last checked"
 * marker counts it: this hook reads the previous marker for the visit and
 * writes the new one.
 */
import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { HerculeClient } from "@hercule/client-core";
import { settingsQuery } from "../../../app/queries";

/** The user setting that holds the marker, shared with the web app's notification center. */
const MARKER = "lastChecked.notifications";

/** What the visit counts new notifications from, once it knows. */
export type NotificationsVisit =
  | { readonly status: "opening" }
  | {
      readonly status: "open";
      /** The instant new notifications count from; `undefined` when every one is new. */
      readonly since: string | undefined;
      /** Why the visit could not be recorded, when it could not. */
      readonly error: Error | null;
    };

/**
 * Opens a visit: reads the marker from the controller, keeps it for the
 * visit, then writes now as the new marker, so the next visit, here or in
 * another app, counts from this one.
 *
 * The marker is read fresh on every visit, never taken from the cache: the
 * web app or the phone may have moved it since this window last read the
 * settings, and a visit that counted from the cached marker would show what
 * the user already saw there as new. The write waits for that read, and any
 * read of the settings still running when the write is answered is
 * cancelled, so an older answer cannot put the previous marker back. All of
 * that only while the visit lasts: a write answered after the user left
 * changes nothing in the window.
 *
 * When the read fails, the visit counts from the marker the window holds and
 * writes nothing, and says the visit was not recorded.
 */
export function useNotificationsVisit(client: HerculeClient): NotificationsVisit {
  const queryClient = useQueryClient();
  const [visit, setVisit] = useState<NotificationsVisit>({ status: "opening" });
  useEffect(() => {
    let current = true;
    const settings = settingsQuery(client);
    const open = (marker: string | undefined, error: Error | null): void => {
      setVisit({ status: "open", since: marker, error });
    };
    void (async () => {
      let marker: string | undefined;
      try {
        marker = (await queryClient.fetchQuery({ ...settings, staleTime: 0 })).user[MARKER];
      } catch (error) {
        if (current)
          open(queryClient.getQueryData(settings.queryKey)?.user[MARKER], toError(error));
        return;
      }
      if (!current) return;
      open(marker, null);
      try {
        const updated = await client.settings.update({
          payload: { user: { [MARKER]: new Date().toISOString() } },
        });
        // A visit already left touches nothing: the next visit, or another
        // account after a sign-out, has reads of its own that this answer
        // must neither cancel nor overwrite. The next visit reads the marker
        // fresh anyway.
        if (!current) return;
        await queryClient.cancelQueries({ queryKey: settings.queryKey });
        if (!current) return;
        queryClient.setQueryData(settings.queryKey, updated);
      } catch (error) {
        if (current) open(marker, toError(error));
      }
    })();
    return () => {
      current = false;
    };
  }, [client, queryClient]);
  return visit;
}

const toError = (error: unknown): Error =>
  error instanceof Error ? error : new Error(String(error));
