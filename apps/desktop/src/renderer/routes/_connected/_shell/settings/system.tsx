import { Fragment, type JSX } from "react";
import { useMutation, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import {
  buildAutoCompactionField,
  buildTextGenerationField,
  describeTextGenerationProblem,
  formatAccessMode,
  formatRunnerLabel,
  readErrorMessage,
} from "@hercule/client-core";
import { ACCESS_MODE_CHAIN, type TextGenerationModel } from "@hercule/contract";
import { rememberSettingsSection } from "../../../../app/last-settings-section";
import {
  controllerQuery,
  harnessesQuery,
  modelProfilesQuery,
  providerAccountsQuery,
  providersQuery,
  readOnOpen,
  runnersQuery,
  settingsQuery,
  turnResultNotificationsQuery,
} from "../../../../app/queries";
import { SettingRow } from "../../../../screens/settings/setting-row";
import { useSavedSetting } from "./-saved-setting";

/**
 * Settings > System: the controller's record, the model that makes text
 * generations, the context cap of new sessions, and the access-mode fallback
 * policy, which is read-only (spec 17 §Settings, System). The text generation
 * model and the context cap save as soon as they are picked. Below them, apart
 * from what the controller holds, the notifications of this device.
 *
 * The loader reads the controller's record and the settings each time the
 * section opens, because no live topic keeps them current: its default
 * runner can change from the CLI while the app runs, and so can the model
 * Automatic resolves to. The runners and the providers are the shell's
 * reads, which the live connection keeps current. The notifications switch
 * is read from main once, and kept.
 */
export const Route = createFileRoute("/_connected/_shell/settings/system")({
  staticData: { title: "System" },
  loader: ({ context: { bridge, controller, queryClient } }) =>
    Promise.all([
      readOnOpen(queryClient, controllerQuery(controller.client)),
      readOnOpen(queryClient, settingsQuery(controller.client)),
      queryClient.ensureQueryData(turnResultNotificationsQuery(bridge)),
    ]),
  onEnter: () => {
    rememberSettingsSection("/settings/system");
  },
  component: System,
});

function System(): JSX.Element {
  const { client } = Route.useRouteContext().controller;
  const controllerRecord = useSuspenseQuery(controllerQuery(client)).data;
  const runners = useSuspenseQuery(runnersQuery(client)).data;
  return (
    <>
      <section className="set-sec">
        <h2>Controller</h2>
        <ValueRow label="Version" hint="The version of Hercule the controller runs.">
          {controllerRecord.version}
        </ValueRow>
        <ValueRow
          label="Controller id"
          hint="The id runners know the controller by. It stays the same when the controller moves to another machine."
          mono
        >
          {controllerRecord.id}
        </ValueRow>
        <ValueRow label="Default runner" hint="Where work runs when it names no runner.">
          {formatRunnerLabel(controllerRecord.defaultRunnerId, runners)}
        </ValueRow>
        <ValueRow label="Local runner" hint="The runner the controller started on its own machine.">
          {formatRunnerLabel(controllerRecord.localRunnerId, runners)}
        </ValueRow>
        <TextGenerationRow />
      </section>
      <section className="set-sec">
        <h2>Sessions</h2>
        <AutoCompactionRow />
      </section>
      <section className="set-sec">
        <h2>Access-mode fallback</h2>
        <p>It is fixed: nothing on this screen or anywhere else changes it.</p>
        <p>The four access modes run from least to most permissive:</p>
        <p className="set-chain">
          {ACCESS_MODE_CHAIN.map((mode, index) => (
            <Fragment key={mode}>
              <span>{formatAccessMode(mode)}</span>
              {index < ACCESS_MODE_CHAIN.length - 1 && " < "}
            </Fragment>
          ))}
        </p>
        <p>
          A thread asking for a mode its harness does not support runs at the nearest less
          permissive mode that harness does support. The substitution never goes the other way: a
          thread never runs more permissively than it asked for.
        </p>
      </section>
      <section className="set-sec">
        <h2>Notifications on this device</h2>
        <TurnResultNotificationsRow />
      </section>
    </>
  );
}

/**
 * Renders the row that picks the model that makes text generations, such as
 * a thread's title. Under it, a quiet line says why text generation does not
 * work (it cannot run now, or its last call failed), and is left out when
 * text generation is off or works.
 */
function TextGenerationRow(): JSX.Element {
  const { client } = Route.useRouteContext().controller;
  const { textGeneration } = useSuspenseQuery(controllerQuery(client)).data;
  const settings = useSuspenseQuery(settingsQuery(client)).data;
  const providers = useSuspenseQuery(providersQuery(client)).data;
  const accounts = useSuspenseQuery(providerAccountsQuery(client)).data;
  const harnesses = useSuspenseQuery(harnessesQuery(client)).data;
  const modelProfiles = useSuspenseQuery(modelProfilesQuery(client)).data;
  const model = useSavedSetting(
    client,
    settings.controller["textGeneration.model"] ?? "automatic",
    (value: TextGenerationModel) => ({ controller: { "textGeneration.model": value } }),
  );
  const { choices, selectedKey } = buildTextGenerationField(
    model.value,
    providers,
    accounts,
    harnesses,
    modelProfiles,
    textGeneration,
  );
  const problem = describeTextGenerationProblem(model.value, textGeneration, new Date());
  return (
    <>
      <SettingRow
        label="Text generation"
        hint="The model that does short jobs for Hercule, such as naming a thread."
        error={model.error}
        control={(labels) => (
          <span className="field field--select">
            <select
              {...labels}
              value={selectedKey}
              onChange={(event) => {
                const choice = choices.find(({ key }) => key === event.target.value);
                if (choice !== undefined) model.save(choice.setting);
              }}
            >
              {choices.map(({ key, label }) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
          </span>
        )}
      />
      {problem === null ? null : <p className="set-note">{problem}</p>}
    </>
  );
}

/**
 * Renders the row that picks the context size at which a new session
 * compacts, which caps its context. Under it, a quiet line names the
 * harnesses that ignore the cap, and is left out when every harness takes it.
 */
function AutoCompactionRow(): JSX.Element {
  const { client } = Route.useRouteContext().controller;
  const settings = useSuspenseQuery(settingsQuery(client)).data;
  const harnesses = useSuspenseQuery(harnessesQuery(client)).data;
  const limit = useSavedSetting(
    client,
    settings.controller["session.autoCompactTokenLimit"] ?? null,
    (value: number | null) => ({ controller: { "session.autoCompactTokenLimit": value } }),
  );
  const { choices, selectedKey, unsupportedNote } = buildAutoCompactionField(
    limit.value,
    harnesses,
  );
  return (
    <>
      <SettingRow
        label="Auto-compact token cap"
        hint="The context size at which a new session compacts its context. Running sessions keep the cap they started with."
        error={limit.error}
        control={(labels) => (
          <span className="field field--select">
            <select
              {...labels}
              value={selectedKey}
              onChange={(event) => {
                const choice = choices.find(({ key }) => key === event.target.value);
                if (choice !== undefined) limit.save(choice.limit);
              }}
            >
              {choices.map(({ key, label }) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
          </span>
        )}
      />
      {unsupportedNote === null ? null : <p className="set-note">{unsupportedNote}</p>}
    </>
  );
}

/**
 * Renders the switch that turns off, on this device only, the notification
 * of a Thread's turn that finishes or fails while the window is in the
 * background. It saves as soon as it is pressed, in main's settings file:
 * while the save runs the switch shows the new choice, and a failed save
 * puts it back and says why under the row. Saves run one after another, so
 * two quick presses end as the second one.
 */
function TurnResultNotificationsRow(): JSX.Element {
  const { bridge } = Route.useRouteContext();
  const queryClient = useQueryClient();
  const query = turnResultNotificationsQuery(bridge);
  const saved = useSuspenseQuery(query).data;
  const mutation = useMutation({
    scope: { id: "turn-result-notifications" },
    mutationFn: async (on: boolean) => {
      const outcome = await bridge.turnResultNotifications.save(on);
      if (outcome._tag === "NotSaved") throw new Error(outcome.reason);
      return on;
    },
    onSuccess: (on) => {
      queryClient.setQueryData(query.queryKey, on);
    },
  });
  const on = mutation.isPending ? mutation.variables : saved;
  return (
    <SettingRow
      label="Notify when a thread finishes or fails"
      hint="Only while Hercule is in the background. Requests waiting on you and urgent signals notify either way."
      error={mutation.error === null ? null : `Could not save: ${readErrorMessage(mutation.error)}`}
      control={(labels) => (
        <button
          {...labels}
          type="button"
          className="toggle"
          role="switch"
          aria-checked={on}
          onClick={() => {
            mutation.mutate(!on);
          }}
        />
      )}
    />
  );
}

/**
 * Renders a read-only row: a label and its hint, and a value the user can
 * select and copy.
 *
 * The value is plain text, not a control, so it takes none of the row's
 * labelling attributes: ARIA does not let a plain element be named by them.
 * A screen reader reads the label, the hint and the value in the row's order.
 */
function ValueRow({
  label,
  hint,
  mono: monoProp,
  children,
}: {
  readonly label: string;
  readonly hint: string;
  readonly mono?: boolean;
  readonly children: string;
}): JSX.Element {
  const mono = monoProp ?? false;
  return (
    <SettingRow
      label={label}
      hint={hint}
      control={() => <span className={mono ? "set-value mono" : "set-value"}>{children}</span>}
    />
  );
}
