/**
 * The mark an agent row draws for the model it runs: the mark of the model's
 * maker, which the composer draws beside the model (`HarnessLogo`), such as
 * Claude's for a thread in Claude Code. pi runs the models of many makers and
 * has no mark, so a thread in pi takes the mark of the harness its provider
 * is made for, Claude's for Anthropic, and else its provider's own mark,
 * such as OpenRouter's.
 */
import type { JSX } from "react";
import { useSuspenseQuery } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { providersQuery, pluginsQuery } from "../../app/queries";
import { ProviderMark } from "../settings/providers/provider-mark";
import { HarnessLogo, hasHarnessMark } from "./harness-logo";

/** The size of a mark on a row. */
const MARK_SIZE = 16;

/** What `AgentMark` reads of an agent's provider to choose its mark. */
interface MarkProvider {
  readonly pluginId: string;
  readonly defaultHarnessId: string;
}

/**
 * Returns which mark `AgentMark` draws for an agent in the harness
 * `harnessId` on `provider`, as a key two agents share exactly when they draw
 * the same mark, undefined `provider` when the account is gone. The rows'
 * model labels compare agents by it, since pi on Anthropic draws Claude's mark.
 */
export const findAgentMarkKey = (harnessId: string, provider: MarkProvider | undefined): string =>
  hasHarnessMark(harnessId)
    ? `harness:${harnessId}`
    : provider !== undefined && hasHarnessMark(provider.defaultHarnessId)
      ? `harness:${provider.defaultHarnessId}`
      : `plugin:${provider?.pluginId ?? ""}`;

/**
 * Renders the mark of the model an agent runs in the harness `harnessId` on
 * the provider `providerId`, undefined when the account it runs on is gone.
 */
export function AgentMark({
  harnessId,
  providerId,
}: {
  readonly harnessId: string;
  readonly providerId: string | undefined;
}): JSX.Element {
  return hasHarnessMark(harnessId) ? (
    <HarnessLogo harnessId={harnessId} size={MARK_SIZE} />
  ) : (
    <ProviderModelMark providerId={providerId} />
  );
}

/**
 * Renders the mark of the harness the provider `providerId` is made for when
 * that harness has one, else the provider's own mark, from reads the shell
 * keeps, narrowed to what is drawn. A quiet generic one stands in when the
 * provider is gone or `providerId` is undefined.
 */
function ProviderModelMark({
  providerId,
}: {
  readonly providerId: string | undefined;
}): JSX.Element {
  const { client } = useRouteContext({ from: "/_connected" }).controller;
  const provider = useSuspenseQuery({
    ...providersQuery(client),
    select: (providers) => {
      const found = providers.find((each) => each.id === providerId);
      return found === undefined
        ? null
        : { pluginId: found.pluginId, defaultHarnessId: found.defaultHarnessId };
    },
  }).data;
  const pluginId = provider?.pluginId ?? null;
  const plugins = useSuspenseQuery({
    ...pluginsQuery(client),
    select: (all) => all.filter((plugin) => plugin.id === pluginId),
  }).data;
  return provider !== null && hasHarnessMark(provider.defaultHarnessId) ? (
    <HarnessLogo harnessId={provider.defaultHarnessId} size={MARK_SIZE} />
  ) : (
    <ProviderMark pluginId={pluginId} plugins={plugins} size={MARK_SIZE} />
  );
}
