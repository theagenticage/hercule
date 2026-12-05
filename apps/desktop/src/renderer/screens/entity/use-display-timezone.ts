/** The timezone the Entity surface draws times in, as the Inbox draws the same blocks. */
import { useSuspenseQuery } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { resolveDisplayTimezone } from "@hercule/client-core";
import { settingsQuery } from "../../app/queries";

/** Returns the timezone times are drawn in: the user's, or the machine's when they set none. */
export function useDisplayTimezone(): string {
  const { client } = useRouteContext({ from: "/_connected" }).controller;
  return useSuspenseQuery({
    ...settingsQuery(client),
    select: (settings) => resolveDisplayTimezone(settings.user.timezone),
  }).data;
}
