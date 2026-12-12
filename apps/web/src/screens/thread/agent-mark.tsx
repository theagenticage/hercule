/**
 * The mark an agent row of the Thread Card draws for the model it runs: the
 * mark of the model's maker, which the composer draws beside the model
 * (`HarnessLogo`), such as Claude's for a thread in Claude Code. pi runs the
 * models of many makers and has no mark, so a thread in pi takes the mark of
 * the harness its provider is made for, Claude's for Anthropic, and else its
 * provider's own mark, such as OpenRouter's.
 */
import type { JSX } from "react";
import { useSuspenseQuery } from "@tanstack/react-query";
import type { HerculeClient } from "@hercule/client-core";
import { HarnessLogo, hasHarnessMark } from "@hercule/ui";
import { pluginsQuery, providersQuery } from "../../app/screen-queries";
import { ProviderMark } from "../provider-mark";

/**
 * Renders the mark of the model an agent runs in the harness `harnessId` on
 * the provider `providerId`, which is undefined when the account it runs on
 * is gone. The thread's route loads the providers and the plugins, so the
 * reads never wait.
 */
export function AgentMark({
  client,
  harnessId,
  providerId,
  className,
}: {
  readonly client: HerculeClient;
  readonly harnessId: string;
  readonly providerId: string | undefined;
  readonly className: string;
}): JSX.Element | null {
  return hasHarnessMark(harnessId) ? (
    <HarnessLogo harnessId={harnessId} className={className} />
  ) : (
    <ProviderModelMark client={client} providerId={providerId} className={className} />
  );
}

/**
 * Renders the mark of the harness the provider `providerId` is made for when
 * that harness has one, else the provider's own mark, and nothing when the
 * provider is gone.
 */
function ProviderModelMark({
  client,
  providerId,
  className,
}: {
  readonly client: HerculeClient;
  readonly providerId: string | undefined;
  readonly className: string;
}): JSX.Element | null {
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
    <HarnessLogo harnessId={provider.defaultHarnessId} className={className} />
  ) : (
    <ProviderMark pluginId={pluginId} plugins={plugins} className={className} />
  );
}
