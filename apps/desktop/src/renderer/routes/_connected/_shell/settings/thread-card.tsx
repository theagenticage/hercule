import type { JSX } from "react";
import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import {
  changeHiddenKinds,
  listCardKindOwners,
  type CardKindChoice,
} from "@hercule/client-core/thread-card";
import type { SettingsPatch } from "@hercule/contract";
import { rememberSettingsSection } from "../../../../app/last-settings-section";
import { pluginsQuery, readOnOpen, settingsQuery } from "../../../../app/queries";
import { PluginMark } from "../../../../marks";
import { SettingRow } from "../../../../screens/settings/setting-row";
import { useSavedSetting } from "./-saved-setting";

/**
 * Settings > Thread card: what a thread's card draws (spec 17 §Change
 * views), by owner. Each active plugin lists one switch per kind of thing it
 * declares, and Hercule lists its two: Linked, and the subagents one by one.
 * Every switch saves as soon as it is pressed, on the controller, so the
 * choice follows the user to every device. The choices filter only what the
 * card draws, never a read.
 *
 * The plugins are the shell's read. No live topic covers the settings, so
 * the loader reads them each time the section opens.
 */
export const Route = createFileRoute("/_connected/_shell/settings/thread-card")({
  staticData: { title: "Thread card" },
  loader: ({ context: { controller, queryClient } }) =>
    readOnOpen(queryClient, settingsQuery(controller.client)),
  onEnter: () => {
    rememberSettingsSection("/settings/thread-card");
  },
  component: ThreadCardSettings,
});

function ThreadCardSettings(): JSX.Element {
  const { client } = Route.useRouteContext().controller;
  const plugins = useSuspenseQuery(pluginsQuery(client)).data;
  const { user } = useSuspenseQuery(settingsQuery(client)).data;
  const hideLinked = useSavedSetting(
    client,
    user["ui.threadCard.hideLinked"] ?? false,
    (value: boolean) => ({
      user: { "ui.threadCard.hideLinked": value },
    }),
  );
  const subagents = useSavedSetting(
    client,
    user["ui.threadCard.subagents"] ?? false,
    (value: boolean) => ({
      user: { "ui.threadCard.subagents": value },
    }),
  );
  return (
    <>
      {listCardKindOwners(plugins).map((owner) => (
        <section key={owner.pluginId} className="set-sec">
          <h2>
            <PluginMark pluginId={owner.pluginId} plugins={plugins} size={16} />
            {owner.name}
          </h2>
          {owner.kinds.map((choice) => (
            <KindRow key={choice.kind} choice={choice} />
          ))}
        </section>
      ))}
      <section className="set-sec">
        <h2>Hercule</h2>
        <SwitchRow
          label="Linked"
          hint="Show what else the work links, folded under one row."
          checked={!hideLinked.value}
          error={hideLinked.error}
          onChange={(checked) => {
            hideLinked.save(!checked);
          }}
        />
        <SwitchRow
          label="List subagents one by one"
          hint="Unfold this thread's subagents on its card when it opens."
          checked={subagents.value}
          error={subagents.error}
          onChange={subagents.save}
        />
      </section>
    </>
  );
}

/**
 * The switch of one kind of thing a plugin declares: on while the card
 * shows that kind. The saved list is read when the save runs, after any
 * save before it, so two switches pressed quickly never undo each other.
 */
function KindRow({ choice }: { readonly choice: CardKindChoice }): JSX.Element {
  const { client } = Route.useRouteContext().controller;
  const queryClient = useQueryClient();
  const hidden =
    useSuspenseQuery(settingsQuery(client)).data.user["ui.threadCard.hiddenKinds"] ?? [];
  const shown = useSavedSetting(
    client,
    !hidden.includes(choice.kind),
    (value: boolean): SettingsPatch => {
      const saved =
        queryClient.getQueryData(settingsQuery(client).queryKey)?.user[
          "ui.threadCard.hiddenKinds"
        ] ?? [];
      return {
        user: { "ui.threadCard.hiddenKinds": changeHiddenKinds(saved, choice.kind, value) },
      };
    },
  );
  return (
    <SwitchRow
      label={choice.label}
      hint={`Show the ${choice.plural} linked to a thread's work.`}
      checked={shown.value}
      error={shown.error}
      onChange={shown.save}
    />
  );
}

/** A setting with a switch, named by its label and described by its hint. */
function SwitchRow({
  label,
  hint,
  checked,
  error,
  onChange,
}: {
  readonly label: string;
  readonly hint: string;
  readonly checked: boolean;
  readonly error: string | null;
  readonly onChange: (checked: boolean) => void;
}): JSX.Element {
  return (
    <SettingRow
      label={label}
      hint={hint}
      error={error}
      control={(labels) => (
        <button
          {...labels}
          type="button"
          className="toggle"
          role="switch"
          aria-checked={checked}
          onClick={() => {
            onChange(!checked);
          }}
        />
      )}
    />
  );
}
