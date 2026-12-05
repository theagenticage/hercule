/**
 * Resolves what an agent row draws of the account it runs on: the mark of
 * the account's provider and the display name of its model. Both come from
 * reads the shell keeps, each narrowed to what is drawn, so a row reads
 * nothing of its own and draws again only when its mark or name changes.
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
 * Returns the provider mark of `line` (a quiet generic one when the account or
 * its provider is gone) and the display name of its model: a Thread's from
 * the catalog, and none for a subagent, whose own raw model the line holds.
 */
export function useAgentLineView(line: AgentLine): {
  readonly providerMark: JSX.Element;
  readonly modelName: string | undefined;
} {
  const { client } = useRouteContext({ from: "/_connected" }).controller;
  const { providerAccountId, harnessId, model } = line.model;
  const account = useSuspenseQuery({
    ...providerAccountsQuery(client),
    select: (accounts) => {
      const found = accounts.find((each) => each.id === providerAccountId);
      return {
        providerId: found?.providerId,
        modelName:
          line.kind === "thread" && model !== undefined
            ? findModelName(found, harnessId, model)
            : undefined,
      };
    },
  }).data;
  const pluginId = useSuspenseQuery({
    ...providersQuery(client),
    select: (providers) =>
      account.providerId === undefined
        ? null
        : findProviderPluginId(providers, { providerId: account.providerId }),
  }).data;
  const plugins = useSuspenseQuery({
    ...pluginsQuery(client),
    select: (all) => all.filter((plugin) => plugin.id === pluginId),
  }).data;
  return {
    providerMark: <ProviderMark pluginId={pluginId} plugins={plugins} size={MARK_SIZE} />,
    modelName: account.modelName,
  };
}
