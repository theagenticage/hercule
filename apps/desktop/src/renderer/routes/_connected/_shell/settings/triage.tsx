import type { JSX } from "react";
import { useMutation, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, useRouteContext } from "@tanstack/react-router";
import { readErrorMessage, type HerculeClient } from "@hercule/client-core";
import {
  describeTriageRun,
  describeTriageSchedule,
  describeTriageUses,
} from "@hercule/client-core/triage";
import type { Triage, TriageUpdateInput } from "@hercule/contract";
import { rememberSettingsSection } from "../../../../app/last-settings-section";
import {
  connectionsQuery,
  pluginsQuery,
  providerAccountsQuery,
  providersQuery,
  readOnOpen,
  settingsQuery,
  triageQuery,
} from "../../../../app/queries";
import { SettingTextRow } from "../../../../screens/settings/setting-text-row";
import {
  TriageLastRunSection,
  TriageSetUpSection,
  TriageSwitchesSection,
  TriageUsesSection,
  type TriageSwitch,
} from "../../../../screens/settings/triage/triage-sections";

/**
 * Settings > Triage (#1184, ADR 0061): the scheduled agent that reads the
 * Inbox and links what belongs together. What it runs on and reads comes
 * first, above every button that sets it up, turns its schedule on or starts
 * a run. Setting up leaves the schedule off, so nothing runs until the user
 * turns it on or presses Run now.
 *
 * The triage is read each time the section opens, and again on a push on the
 * `run` topic, so the last run shows how it ended. The settings, accounts,
 * providers, Connections and plugins are the shell's reads.
 */
export const Route = createFileRoute("/_connected/_shell/settings/triage")({
  staticData: { title: "Triage" },
  loader: ({ context: { controller, queryClient } }) =>
    readOnOpen(queryClient, triageQuery(controller.client)),
  onEnter: () => {
    rememberSettingsSection("/settings/triage");
  },
  component: TriageSettings,
});

const NO_ACCOUNT =
  "Choose an account for new Threads in Settings > Providers first: triage runs on it.";

function TriageSettings(): JSX.Element {
  const { controller, bridge } = useRouteContext({ from: "/_connected" });
  const { client } = controller;
  const triage = useSuspenseQuery(triageQuery(client)).data;
  const { user } = useSuspenseQuery(settingsQuery(client)).data;
  const uses = describeTriageUses(
    triage.state === "set-up"
      ? triage
      : {
          providerAccountId: user["thread.providerAccountId"],
          model: user["thread.model"] ?? null,
        },
    {
      accounts: useSuspenseQuery(providerAccountsQuery(client)).data,
      providers: useSuspenseQuery(providersQuery(client)).data,
      connections: useSuspenseQuery(connectionsQuery(client)).data,
      plugins: useSuspenseQuery(pluginsQuery(client)).data,
    },
  );
  const setUp = useTriageWrite(client, () => client.triage.setUp());
  const playbook = useTriageWrite(client, (text: string) =>
    client.triage.update({ payload: { playbook: text } }),
  );
  const setUpSection = (mode: "first" | "repair" | "refresh") => (
    <TriageSetUpSection
      mode={mode}
      blocked={
        triage.state === "not-set-up" && user["thread.providerAccountId"] === undefined
          ? NO_ACCOUNT
          : undefined
      }
      isPending={setUp.isPending}
      error={setUp.error}
      onSetUp={() => {
        setUp.write(undefined);
      }}
    />
  );
  return (
    <>
      <p className="triage-lead">
        Triage reads what arrives in your Inbox and links the things that belong together. It never
        acts at a source: it merges, replies to and closes nothing. A pair it links reads “Triage
        linked these”, and you can call it Not related.
      </p>
      <TriageUsesSection uses={uses} />
      {triage.state === "not-set-up" && setUpSection("first")}
      {triage.state === "changed" && setUpSection("repair")}
      {triage.state === "set-up" && (
        <>
          {!triage.instructionsCurrent && setUpSection("refresh")}
          <SetUpTriage triage={triage} client={client} />
          <section className="set-sec" aria-label="Playbook">
            <SettingTextRow
              platform={bridge.platform}
              label="Playbook"
              hint="Your own rules for triage, which it follows where they are stricter than Hercule’s. Hercule never overwrites them."
              value={triage.playbook}
              error={playbook.error}
              onCommit={playbook.write}
            />
          </section>
        </>
      )}
    </>
  );
}

/** The switches and the last run of a set-up triage, each of which saves on its own. */
function SetUpTriage({
  triage,
  client,
}: {
  readonly triage: Extract<Triage, { readonly state: "set-up" }>;
  readonly client: HerculeClient;
}): JSX.Element {
  const queryClient = useQueryClient();
  const schedule = useTriageSwitch(client, triage.enabled, (enabled) => ({ enabled }));
  const linking = useTriageSwitch(client, triage.linking, (on) => ({ linking: on }));
  const runNow = useMutation({
    mutationFn: () => client.run.start({ payload: { workflowId: triage.workflowId } }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: triageQuery(client).queryKey }),
  });
  return (
    <>
      <TriageSwitchesSection
        scheduleWords={describeTriageSchedule(triage.schedule)}
        schedule={schedule}
        linking={linking}
      />
      <TriageLastRunSection
        run={
          triage.lastRun === undefined ? undefined : describeTriageRun(triage.lastRun, new Date())
        }
        isStarting={runNow.isPending}
        error={runNow.error === null ? null : `Could not start: ${readErrorMessage(runNow.error)}`}
        onRunNow={() => {
          runNow.mutate();
        }}
      />
    </>
  );
}

/**
 * Returns a write of the triage that puts the triage it answers in the
 * cache, with the error of the last write, worded for the row that shows it.
 */
function useTriageWrite<Input>(client: HerculeClient, write: (input: Input) => Promise<Triage>) {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    // One scope, so two writes of the triage are stored in the order they were made.
    scope: { id: "triage" },
    mutationFn: write,
    onSuccess: (triage) => {
      queryClient.setQueryData(triageQuery(client).queryKey, triage);
    },
  });
  return {
    write: mutation.mutate,
    isPending: mutation.isPending,
    variables: mutation.variables,
    error: mutation.error === null ? null : `Could not save: ${readErrorMessage(mutation.error)}`,
  };
}

/** Returns a switch of the triage that shows its new value while it saves. */
function useTriageSwitch(
  client: HerculeClient,
  stored: boolean,
  buildPayload: (checked: boolean) => TriageUpdateInput,
): TriageSwitch {
  const saved = useTriageWrite(client, (checked: boolean) =>
    client.triage.update({ payload: buildPayload(checked) }),
  );
  return {
    checked: saved.isPending && saved.variables !== undefined ? saved.variables : stored,
    error: saved.error,
    onChange: saved.write,
  };
}
