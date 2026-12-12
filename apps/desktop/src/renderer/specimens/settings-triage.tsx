/**
 * The Settings > Triage specimen: the app's real shell with Settings open on
 * the Triage section, reading three of the user's accounts. `?state=` picks
 * the scene: `not-set-up` (the default), what triage would use before the
 * user sets it up; `set-up`, the schedule off and the last run's decisions;
 * `edited`, set up and then widened by the user: a grant added to its
 * profile and file edits and writes given back to its Agent; `removed`, its
 * Agent and profile deleted, so setting up again makes both anew.
 *
 * The page takes its theme from `?theme=`.
 */
// The fixed clock comes first: the app's age clock reads the time as soon as
// its module loads, and the sidebar shows ages.
import "./fixed-clock";
import { SETTINGS_ASSISTANTS_RECORDS } from "./settings-assistants-fixture";
import { CONNECTIONS_PLUGINS } from "./settings-connections-fixture";
import { mountTriageSettingsSpecimen } from "./shell-page";
import { markSheetReady } from "./sheet-page";
import { TRIAGE_SCENES } from "./settings-triage-fixture";

const asked = new URLSearchParams(location.search).get("state");
const scene =
  asked === "set-up" || asked === "edited" || asked === "removed" ? asked : "not-set-up";

await mountTriageSettingsSpecimen(
  {
    ...SETTINGS_ASSISTANTS_RECORDS,
    threads: SETTINGS_ASSISTANTS_RECORDS.threads.slice(0, 4),
    plugins: CONNECTIONS_PLUGINS,
  },
  TRIAGE_SCENES[scene],
);
await markSheetReady();
