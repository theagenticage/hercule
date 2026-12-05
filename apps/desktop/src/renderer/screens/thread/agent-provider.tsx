/**
 * What an agent row draws of the account it runs on: the mark of the
 * account's provider and the display name of its model. Both come from reads
 * the shell keeps, each narrowed to what is drawn, so a row reads nothing of
 * its own and draws again only when its mark or name changes.
 */
import type { JSX } from "react";
import { useSuspenseQuery } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { findModelName, findProviderPluginId } from "@hercule/client-core";
import type { AgentLine } from "@hercule/client-core/thread-card";
import { providerAccountsQuery, providersQuery, pluginsQuery } from "../../app/queries";
import { ProviderMark } from "../settings/providers/provider-mark";

/** The size of a provider's mark on a row. */
const MARK_SIZE = 16;

/**
 * Renders the mark of the provider of the account `providerAccountId`, a
 * quiet generic one when the account or its provider is gone.
 */
export function AgentProviderMark({
  providerAccountId,
}: {
  readonly providerAccountId: string;
}): JSX.Element {
  const { client } = useRouteContext({ from: "/_connected" }).controller;
  const providerId = useSuspenseQuery({
    ...providerAccountsQuery(client),
    select: (accounts) => accounts.find((each) => each.id === providerAccountId)?.providerId,
  }).data;
  const pluginId = useSuspenseQuery({
    ...providersQuery(client),
    select: (providers) =>
      providerId === undefined ? null : findProviderPluginId(providers, { providerId }),
  }).data;
  const plugins = useSuspenseQuery({
    ...pluginsQuery(client),
    select: (all) => all.filter((plugin) => plugin.id === pluginId),
  }).data;
  return <ProviderMark pluginId={pluginId} plugins={plugins} size={MARK_SIZE} />;
}

/**
 * Returns the display name of the model `line` runs: a Thread's from the
 * catalog, and undefined for a subagent, whose own raw model the line holds.
 */
export function useModelName(line: AgentLine): string | undefined {
  const { client } = useRouteContext({ from: "/_connected" }).controller;
  const { providerAccountId, harnessId, model } = line.runsOn;
  return useSuspenseQuery({
    ...providerAccountsQuery(client),
    select: (accounts) =>
      line.kind === "thread" && model !== undefined
        ? findModelName(
            accounts.find((each) => each.id === providerAccountId),
            harnessId,
            model,
          )
        : undefined,
  }).data;
}
