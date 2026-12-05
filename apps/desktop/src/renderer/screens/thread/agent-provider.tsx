/**
 * What an agent row draws of what it runs on: the mark of the model's maker
 * that the composer draws beside the model (`HarnessLogo`), such as Claude's
 * for Claude Code. A harness without a mark of its own, which runs any
 * maker's models, falls back to its provider's mark, from reads the shell
 * keeps, narrowed to what is drawn, so the mark draws again only when it
 * changes.
 */
import type { JSX } from "react";
import { useSuspenseQuery } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { findProviderPluginId } from "@hercule/client-core";
import { providersQuery, pluginsQuery } from "../../app/queries";
import { ProviderMark } from "../settings/providers/provider-mark";
import { HarnessLogo, hasHarnessLogo } from "./harness-logo";

/** The size of a mark on a row. */
const MARK_SIZE = 16;

/**
 * Renders the mark of the harness `harnessId`, or, when it has none, the mark
 * of the provider `providerId` (`AgentProviderMark`).
 */
export function AgentMark({
  harnessId,
  providerId,
}: {
  readonly harnessId: string;
  readonly providerId: string | undefined;
}): JSX.Element {
  return hasHarnessLogo(harnessId) ? (
    <HarnessLogo harnessId={harnessId} size={MARK_SIZE} />
  ) : (
    <AgentProviderMark providerId={providerId} />
  );
}

/**
 * Renders the mark of the provider `providerId`, a quiet generic one when
 * the account it runs on or its provider is gone, so it is undefined.
 */
function AgentProviderMark({
  providerId,
}: {
  readonly providerId: string | undefined;
}): JSX.Element {
  const { client } = useRouteContext({ from: "/_connected" }).controller;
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
