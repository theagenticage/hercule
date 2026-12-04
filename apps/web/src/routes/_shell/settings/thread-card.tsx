import { useId, type JSX } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import {
  changeHiddenKinds,
  listCardKindOwners,
  type CardKindChoice,
} from "@hercule/client-core/thread-card";
import { FormCard, Row, Switch } from "@hercule/ui";
import { settingsQuery } from "../../../app/queries";
import { pluginsQuery } from "../../../app/screen-queries";
import { SaveStatus } from "../../../screens/save-status";
import { useSaveSettings } from "./-form";

export const Route = createFileRoute("/_shell/settings/thread-card")({
  staticData: { title: "Thread card" },
  loader: async ({ context }) => {
    await context.queryClient.ensureQueryData(pluginsQuery(context.client));
  },
  component: ThreadCardSettings,
});

/**
 * The Thread card settings screen: what a thread's card draws (spec 14
 * §Change views on the thread surface), by owner, as the desktop app lists
 * it. Each active plugin lists one switch per kind of thing it declares that
 * a card can draw, then Hercule its two: Linked, and the subagents one by one. Every switch
 * saves its `ui.threadCard.*` key as soon as it is pressed, on the
 * controller, so the choice follows the user to every browser. The choices
 * filter only what the card draws, never a read.
 */
function ThreadCardSettings(): JSX.Element {
  const { client } = Route.useRouteContext();
  const queryClient = useQueryClient();
  const plugins = useSuspenseQuery(pluginsQuery(client)).data;
  const { user } = useSuspenseQuery(settingsQuery(client)).data;
  const { save, saved, failure } = useSaveSettings(client);
  const hidden = user["ui.threadCard.hiddenKinds"] ?? [];

  /**
   * Shows or hides the kind `choice` on the card. The saved list is read when
   * the save runs, after any save before it, so two switches pressed quickly
   * never undo each other.
   */
  const saveKind = (choice: CardKindChoice, shown: boolean): void => {
    save(() => {
      const current =
        queryClient.getQueryData(settingsQuery(client).queryKey)?.user[
          "ui.threadCard.hiddenKinds"
        ] ?? [];
      return {
        user: { "ui.threadCard.hiddenKinds": changeHiddenKinds(current, choice.kind, shown) },
      };
    });
  };

  return (
    <div className="flex flex-col gap-4">
      {listCardKindOwners(plugins).map((owner) => (
        <FormCard
          key={owner.pluginId}
          label={`Thread card · ${owner.name}`}
          fine={`The things ${owner.name} links to a thread's work.`}
        >
          {owner.kinds.map((choice) => (
            <SwitchRow
              key={choice.kind}
              label={choice.label}
              hint={`Show the ${choice.plural} linked to a thread's work.`}
              checked={!hidden.includes(choice.kind)}
              onChange={(checked) => {
                saveKind(choice, checked);
              }}
            />
          ))}
        </FormCard>
      ))}
      <FormCard label="Thread card · Hercule" fine="What Hercule itself shows on a thread's card.">
        <SwitchRow
          label="Linked"
          hint="Show what else the work links, folded under one row."
          checked={user["ui.threadCard.hideLinked"] !== true}
          onChange={(checked) => {
            save({ user: { "ui.threadCard.hideLinked": !checked } });
          }}
        />
        <SwitchRow
          label="Subagents"
          hint="List this thread's subagents one by one when it opens."
          checked={user["ui.threadCard.subagents"] === true}
          onChange={(checked) => {
            save({ user: { "ui.threadCard.subagents": checked } });
          }}
        />
      </FormCard>
      <SaveStatus saved={saved} failure={failure} />
    </div>
  );
}

/** One setting with a switch, named by its label and described by its hint. */
function SwitchRow({
  label,
  hint,
  checked,
  onChange,
}: {
  readonly label: string;
  readonly hint: string;
  readonly checked: boolean;
  readonly onChange: (checked: boolean) => void;
}): JSX.Element {
  const id = useId();
  const hintId = useId();
  return (
    <Row label={label} htmlFor={id}>
      <span className="flex items-center gap-2.5">
        <Switch id={id} aria-describedby={hintId} checked={checked} onCheckedChange={onChange} />
        <span id={hintId} className="text-fine text-muted">
          {hint}
        </span>
      </span>
    </Row>
  );
}
